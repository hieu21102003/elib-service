"""Validation engine for SPEC-compliant legal Markdown files and JSON report generation."""

from __future__ import annotations

import datetime
import json
import math
import re
import statistics
from collections import Counter
from dataclasses import dataclass, field
from html import unescape
from pathlib import Path
from typing import Any

import yaml

from legalmd.clean import (
    clean_blocks,
    estimate_tokens,
    find_forbidden_chars,
    normalize_unicode,
    so_hieu_to_slug,
)
from legalmd.classify import (
    BlockKind,
    classify_article_progression,
    classify_blocks,
    missing_articles_between,
    normalize_allowed_gaps,
    parse_article_num,
)
from legalmd.extract_docx import ConversionWarning, ParagraphBlock, TableBlock, extract_docx
from legalmd.extract_pdf import (
    PdfExtractionError,
    extract_pdf,
    extract_text_pypdfium2,
    probe_pdf,
)
from legalmd.render_md import VALID_TRANG_THAI

# Official Vietnamese legal point sequence (Decree 30/2020/NĐ-CP)
LEGAL_POINT_ORDER = [
    "a", "b", "c", "d", "đ", "e", "g", "h", "i", "k", "l", "m",
    "n", "o", "p", "q", "r", "s", "t", "u", "v", "x", "y",
]
# Extended sequence allowing Word auto-numbering 'f' and Vietnamese 'ô/ơ/ư'
EXTENDED_POINT_ORDER = [
    "a", "b", "c", "d", "đ", "e", "f", "g", "h", "i", "k", "l", "m",
    "n", "o", "ô", "ơ", "p", "q", "r", "s", "t", "u", "ư", "v", "x", "y",
]


@dataclass
class CheckResult:
    name: str
    level: str  # "PASS", "WARN", "FAIL", "INFO"
    message: str
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "level": self.level,
            "message": self.message,
            "details": self.details,
        }


@dataclass
class ValidationReport:
    so_hieu: str
    md_file: str
    docx_file: str | None = None
    status: str = "PASS"  # "PASS", "WARN", "FAIL"
    checks: list[CheckResult] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)
    warnings: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "so_hieu": self.so_hieu,
            "md_file": self.md_file,
            "docx_file": self.docx_file,
            "status": self.status,
            "summary": {
                "fail_count": len(self.failures),
                "warn_count": len(self.warnings),
                "total_checks": len(self.checks),
            },
            "metrics": self.metrics,
            "failures": self.failures,
            "warnings": self.warnings,
            "checks": [c.to_dict() for c in self.checks],
        }

    def save_json(self, output_path: Path) -> Path:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(self.to_dict(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return output_path


def parse_frontmatter(md_text: str) -> tuple[dict[str, Any] | None, str, str | None]:
    """Parse YAML frontmatter from Markdown text. Returns (fm_dict, body, error_msg)."""
    if not md_text.startswith("---\n") and not md_text.startswith("---\r\n"):
        return None, md_text, "Missing opening '---' YAML frontmatter delimiter"
    lines = md_text.splitlines()
    end_idx: int | None = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return None, md_text, "Missing closing '---' YAML frontmatter delimiter"
    fm_raw = "\n".join(lines[1:end_idx])
    body = "\n".join(lines[end_idx + 1 :])
    try:
        parsed = yaml.safe_load(fm_raw)
    except yaml.YAMLError as exc:
        return None, body, f"Invalid YAML frontmatter: {exc}"
    if not isinstance(parsed, dict):
        return None, body, "YAML frontmatter must be a mapping"
    return parsed, body, None


def _is_valid_iso_date(val: Any) -> bool:
    if isinstance(val, (datetime.date, datetime.datetime)):
        return True
    if not isinstance(val, str):
        return False
    s = val.strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        return False
    try:
        datetime.date.fromisoformat(s)
        return True
    except ValueError:
        return False


def _check_frontmatter(fm: dict[str, Any] | None, err: str | None) -> CheckResult:
    if err or fm is None:
        return CheckResult("frontmatter_schema", "FAIL", err or "Missing frontmatter")

    errors: list[str] = []
    required = ["so_hieu", "loai_van_ban", "ten_van_ban", "ngay_ban_hanh", "trang_thai"]
    for req in required:
        val = fm.get(req)
        if val is None or (isinstance(val, str) and not val.strip()):
            errors.append(f"Missing or empty required field '{req}'")

    trang_thai = fm.get("trang_thai")
    if trang_thai is not None and str(trang_thai) not in VALID_TRANG_THAI:
        errors.append(
            f"Invalid trang_thai '{trang_thai}'; must be one of {sorted(VALID_TRANG_THAI)}"
        )

    if fm.get("ngay_ban_hanh") is not None and not _is_valid_iso_date(fm["ngay_ban_hanh"]):
        errors.append(f"Invalid ngay_ban_hanh date '{fm['ngay_ban_hanh']}' (expected YYYY-MM-DD)")

    if fm.get("ngay_hieu_luc") is not None and not _is_valid_iso_date(fm["ngay_hieu_luc"]):
        errors.append(f"Invalid ngay_hieu_luc date '{fm['ngay_hieu_luc']}' (expected YYYY-MM-DD)")

    for list_field in ("sua_doi_van_ban", "bi_danh", "phu_luc_khong_nap"):
        if list_field in fm and fm[list_field] is not None:
            if not isinstance(fm[list_field], list) or not all(
                isinstance(x, str) for x in fm[list_field]
            ):
                errors.append(f"Field '{list_field}' must be a list of strings")

    if "fixture" in fm and fm["fixture"] is not None and not isinstance(fm["fixture"], bool):
        errors.append("Field 'fixture' must be a boolean")

    if "ten_ngan" in fm and fm["ten_ngan"] is not None:
        if not isinstance(fm["ten_ngan"], str) or not fm["ten_ngan"].strip():
            errors.append("Field 'ten_ngan' must be a non-empty string")

    if "dev_only" in fm and fm["dev_only"] is not None and not isinstance(fm["dev_only"], bool):
        errors.append("Field 'dev_only' must be a boolean")

    if "dev_only_ly_do" in fm and fm["dev_only_ly_do"] is not None:
        val = fm["dev_only_ly_do"]
        if not (isinstance(val, str) or (isinstance(val, list) and all(isinstance(x, str) for x in val))):
            errors.append("Field 'dev_only_ly_do' must be a string or list of strings")

    if errors:
        return CheckResult(
            "frontmatter_schema",
            "FAIL",
            "; ".join(errors),
            {"errors": errors},
        )
    return CheckResult("frontmatter_schema", "PASS", "Frontmatter schema is valid")


def _check_headings_and_context(body: str, so_hieu: str) -> CheckResult:
    lines = body.splitlines()
    suffix = f"[{so_hieu}]"
    errors: list[dict[str, Any]] = []
    h3_count = 0
    h4_count = 0
    h5_count = 0

    for idx, line in enumerate(lines):
        m = re.match(r"^(#{3,5})\s+(.*)$", line)
        if not m:
            continue
        hashes = m.group(1)
        if hashes == "###":
            h3_count += 1
        elif hashes == "####":
            h4_count += 1
        else:
            h5_count += 1

        if not line.rstrip().endswith(suffix):
            errors.append(
                {
                    "line": idx + 1,
                    "issue": f"Heading does not end with '{suffix}'",
                    "text": line,
                }
            )
        next_line = lines[idx + 1] if idx + 1 < len(lines) else ""
        if not next_line.startswith("Ngữ cảnh: "):
            errors.append(
                {
                    "line": idx + 1,
                    "issue": "Missing 'Ngữ cảnh: ...' line immediately below heading",
                    "text": line,
                    "next_line": next_line,
                }
            )

    if errors:
        return CheckResult(
            "heading_suffix_and_context",
            "FAIL",
            f"Found {len(errors)} heading suffix/context violation(s)",
            {"errors": errors, "h3_count": h3_count, "h4_count": h4_count, "h5_count": h5_count},
        )
    return CheckResult(
        "heading_suffix_and_context",
        "PASS",
        f"All {h3_count} H3, {h4_count} H4, {h5_count} H5 headings end with {suffix} and have Ngữ cảnh",
        {"h3_count": h3_count, "h4_count": h4_count, "h5_count": h5_count},
    )


def _check_article_sequence(
    body: str,
    allowed_article_gaps: Any = None,
) -> tuple[CheckResult, list[str], list[dict[str, Any]]]:
    article_nums: list[str] = []
    seen: set[str] = set()
    errors: list[dict[str, Any]] = []
    allowed_gaps_applied: list[dict[str, Any]] = []
    allowed_set = normalize_allowed_gaps(allowed_article_gaps)
    prev: tuple[int, str] | None = None

    for line_no, line in enumerate(body.splitlines(), start=1):
        m = re.match(r"^###\s+Điều\s+(\d+[a-zđ]?)(?:\.|\s|$)", line)
        if not m:
            continue
        num_str = m.group(1)
        article_nums.append(num_str)
        if num_str in seen:
            errors.append(
                {"line": line_no, "article": num_str, "issue": f"Duplicate article Điều {num_str}"}
            )
        seen.add(num_str)
        parsed = parse_article_num(num_str)
        prog = classify_article_progression(prev, parsed)
        if prog == "gap":
            missing = missing_articles_between(prev, parsed)
            unallowed = [x for x in missing if x not in allowed_set]
            if missing and not unallowed:
                allowed_gaps_applied.append(
                    {
                        "line": line_no,
                        "prev": f"{prev[0]}{prev[1]}" if prev else None,
                        "next": num_str,
                        "skipped_articles": missing,
                    }
                )
            else:
                errors.append(
                    {
                        "line": line_no,
                        "article": num_str,
                        "prev": f"{prev[0]}{prev[1]}" if prev else None,
                        "missing": missing,
                        "unallowed_missing": unallowed,
                        "issue": f"Non-sequential article number Điều {num_str} (gap; unallowed missing: {unallowed})",
                    }
                )
        elif prog != "sequential":
            errors.append(
                {
                    "line": line_no,
                    "article": num_str,
                    "prev": f"{prev[0]}{prev[1]}" if prev else None,
                    "issue": f"Non-sequential article number Điều {num_str} ({prog})",
                }
            )
        prev = parsed

    if errors:
        return (
            CheckResult(
                "article_sequence",
                "FAIL",
                f"Found {len(errors)} article numbering issue(s) across {len(article_nums)} articles",
                {
                    "article_count": len(article_nums),
                    "errors": errors,
                    "allowed_gaps_applied": allowed_gaps_applied,
                },
            ),
            article_nums,
            allowed_gaps_applied,
        )

    if allowed_gaps_applied:
        skipped_flat = [x for g in allowed_gaps_applied for x in g["skipped_articles"]]
        msg = (
            f"All {len(article_nums)} articles are sequential with no duplicates "
            f"(allowed_article_gaps applied: {skipped_flat})"
        )
    else:
        msg = f"All {len(article_nums)} articles are sequential with no duplicates"

    return (
        CheckResult(
            "article_sequence",
            "PASS",
            msg,
            {
                "article_count": len(article_nums),
                "allowed_gaps_applied": allowed_gaps_applied,
            },
        ),
        article_nums,
        allowed_gaps_applied,
    )


def _check_clause_and_point_sequences(body: str) -> tuple[CheckResult, CheckResult]:
    clause_errors: list[dict[str, Any]] = []
    point_errors: list[dict[str, Any]] = []
    point_warnings: list[dict[str, Any]] = []

    current_article: str | None = None
    in_appendix = False
    in_html_table = False
    clauses_in_article: list[tuple[int, str, int]] = []  # (base, suffix, line_no)
    points_in_scope: list[tuple[str, int]] = []  # (letter, line_no)
    current_clause_label: str = "intro"

    def flush_points() -> None:
        nonlocal points_in_scope
        if not points_in_scope or current_article is None:
            points_in_scope = []
            return
        first_letter, first_line = points_in_scope[0]
        if first_letter != "a":
            point_errors.append(
                {
                    "article": current_article,
                    "clause": current_clause_label,
                    "line": first_line,
                    "issue": f"Points start at '{first_letter})' instead of 'a)'",
                }
            )
        for idx in range(1, len(points_in_scope)):
            prev_ch, _ = points_in_scope[idx - 1]
            cur_ch, cur_line = points_in_scope[idx]
            if prev_ch == cur_ch:
                point_errors.append(
                    {
                        "article": current_article,
                        "clause": current_clause_label,
                        "line": cur_line,
                        "issue": f"Duplicate point '{cur_ch})'",
                    }
                )
                continue
            if prev_ch == "d" and cur_ch == "e":
                point_warnings.append(
                    {
                        "article": current_article,
                        "clause": current_clause_label,
                        "line": cur_line,
                        "issue": "Point sequence skipped 'đ)' between 'd)' and 'e)'",
                    }
                )
                continue
            # Check valid progression in legal order or extended order (e->f->g or e->g)
            valid_step = False
            if prev_ch in LEGAL_POINT_ORDER and cur_ch in LEGAL_POINT_ORDER:
                if LEGAL_POINT_ORDER.index(cur_ch) == LEGAL_POINT_ORDER.index(prev_ch) + 1:
                    valid_step = True
            if not valid_step and prev_ch in EXTENDED_POINT_ORDER and cur_ch in EXTENDED_POINT_ORDER:
                if EXTENDED_POINT_ORDER.index(cur_ch) == EXTENDED_POINT_ORDER.index(prev_ch) + 1:
                    valid_step = True
            if not valid_step:
                point_errors.append(
                    {
                        "article": current_article,
                        "clause": current_clause_label,
                        "line": cur_line,
                        "issue": f"Out-of-sequence point '{cur_ch})' after '{prev_ch})'",
                    }
                )
        points_in_scope = []

    def flush_clauses() -> None:
        nonlocal clauses_in_article
        flush_points()
        if not clauses_in_article or current_article is None:
            clauses_in_article = []
            return
        first_base, first_suf, first_line = clauses_in_article[0]
        if first_base != 1 or first_suf != "":
            clause_errors.append(
                {
                    "article": current_article,
                    "line": first_line,
                    "issue": f"Clauses start at '{first_base}{first_suf}.' instead of '1.'",
                }
            )
        prev: tuple[int, str] | None = None
        for base, suf, lno in clauses_in_article:
            prog = classify_article_progression(prev, (base, suf))
            if prev is not None and prog != "sequential":
                clause_errors.append(
                    {
                        "article": current_article,
                        "line": lno,
                        "issue": f"Non-sequential clause '{base}{suf}.' after '{prev[0]}{prev[1]}.' ({prog})",
                    }
                )
            prev = (base, suf)
        clauses_in_article = []

    for line_no, raw_line in enumerate(body.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("<table"):
            in_html_table = True
        if "</table>" in line:
            in_html_table = False
            continue
        if in_html_table:
            continue
        if line.startswith("## PHỤ LỤC") or line.startswith("### Phụ lục"):
            flush_clauses()
            in_appendix = True
            current_article = None
            continue
        if in_appendix:
            continue
        m_art = re.match(r"^###\s+Điều\s+(\d+[a-zđ]?)(?:\.|\s|$)", line)
        if m_art:
            flush_clauses()
            current_article = m_art.group(1)
            current_clause_label = "intro"
            continue
        if current_article is None:
            continue
        # Skip headings, context, blockquotes, GFM tables, footnotes
        if (
            line.startswith("#")
            or line.startswith("Ngữ cảnh:")
            or line.startswith(">")
            or line.startswith("|")
            or line.startswith("Chú thích:")
            or line.startswith("<!--")
        ):
            continue

        m_cl = re.match(r"^(\d+[a-zđ]?)\.(?:\[\d+\])?\s+", line)
        if m_cl:
            flush_points()
            c_num = m_cl.group(1)
            base, suf = parse_article_num(c_num)
            clauses_in_article.append((base, suf, line_no))
            current_clause_label = c_num
            continue

        m_pt = re.match(r"^([a-zđ])\)(?:\[\d+\])?\s+", line)
        if m_pt:
            points_in_scope.append((m_pt.group(1), line_no))

    flush_clauses()

    clause_res = (
        CheckResult(
            "clause_sequence",
            "FAIL",
            f"Found {len(clause_errors)} clause numbering violation(s)",
            {"errors": clause_errors},
        )
        if clause_errors
        else CheckResult("clause_sequence", "PASS", "All numbered clauses start from 1 and are sequential")
    )

    if point_errors:
        point_res = CheckResult(
            "point_sequence",
            "FAIL",
            f"Found {len(point_errors)} point sequence error(s) and {len(point_warnings)} warning(s)",
            {"errors": point_errors, "warnings": point_warnings},
        )
    elif point_warnings:
        point_res = CheckResult(
            "point_sequence",
            "WARN",
            f"Found {len(point_warnings)} point sequence warning(s) (e.g. skipped 'đ)')",
            {"warnings": point_warnings},
        )
    else:
        point_res = CheckResult("point_sequence", "PASS", "All point sequences (a, b, c, d, đ, e...) are valid")

    return clause_res, point_res


def _count_md_logical_tables(body: str) -> int:
    """Count logical tables in Markdown (GFM + top-level HTML <table>), merging continuations."""
    lines = body.splitlines()
    count = 0
    i = 0
    n = len(lines)
    pending_continuation = False

    while i < n:
        s = lines[i].strip()
        if s == "<!-- table-continuation -->":
            pending_continuation = True
            i += 1
            continue
        if not s:
            i += 1
            continue

        # HTML table block (track nesting depth so nested <table> inside <td> isn't counted twice)
        if s.startswith("<table"):
            if not pending_continuation:
                count += 1
            pending_continuation = False
            depth = 0
            while i < n:
                line_s = lines[i]
                depth += len(re.findall(r"<table\b", line_s, re.IGNORECASE))
                depth -= len(re.findall(r"</table>", line_s, re.IGNORECASE))
                i += 1
                if depth <= 0:
                    break
            continue

        # GFM table block: line starts with '|' and next line is separator '| --- |'
        if s.startswith("|") and s.endswith("|") and i + 1 < n:
            nxt = lines[i + 1].strip()
            if re.match(r"^\|[\s:\-\|]+\|$", nxt) and "-" in nxt:
                if not pending_continuation:
                    count += 1
                pending_continuation = False
                i += 2
                while i < n and lines[i].strip().startswith("|") and lines[i].strip().endswith("|"):
                    i += 1
                continue

        pending_continuation = False
        i += 1

    return count


def _check_quote_mode_integrity(
    body: str,
    conversion_warnings: list[ConversionWarning] | None = None,
) -> CheckResult:
    errors: list[dict[str, Any]] = []
    lines = body.splitlines()

    # 1. Check no heading inside any blockquote line
    for idx, line in enumerate(lines, start=1):
        if re.match(r"^>\s*#{1,6}\s+", line):
            errors.append(
                {
                    "line": idx,
                    "issue": "Markdown heading found inside blockquote",
                    "text": line[:100],
                }
            )

    # 2. Check quote balance per contiguous blockquote block
    block_start = -1
    cur_block: list[str] = []

    def check_block(start_line: int, blines: list[str]) -> None:
        if not blines:
            return
        joined = "\n".join(blines)
        if "“" in joined or "”" in joined:
            opens = joined.count("“")
            closes = joined.count("”")
            if opens != closes:
                errors.append(
                    {
                        "line": start_line,
                        "issue": f"Unbalanced curly quotes in blockquote (open={opens}, close={closes})",
                        "text": blines[0][:100],
                    }
                )
        elif '"' in joined:
            cnt = joined.count('"')
            if cnt % 2 != 0:
                errors.append(
                    {
                        "line": start_line,
                        "issue": f"Unbalanced straight quotes in blockquote (count={cnt})",
                        "text": blines[0][:100],
                    }
                )

    for idx, line in enumerate(lines, start=1):
        if line.startswith(">"):
            if block_start == -1:
                block_start = idx
            cur_block.append(line[1:].strip())
        else:
            if cur_block:
                check_block(block_start, cur_block)
                cur_block = []
                block_start = -1
    if cur_block:
        check_block(block_start, cur_block)

    # 3. Check conversion warnings for unclosed_quote_mode
    for w in (conversion_warnings or []):
        if w.code == "unclosed_quote_mode":
            errors.append(
                {"line": 0, "issue": w.message, "location": w.location, "text": w.snippet}
            )

    if errors:
        return CheckResult(
            "quote_mode_integrity",
            "FAIL",
            f"Found {len(errors)} quote_mode integrity issue(s)",
            {"errors": errors},
        )
    return CheckResult(
        "quote_mode_integrity",
        "PASS",
        "Quote mode is properly closed and contains no headings inside blockquotes",
    )


def _check_token_distribution(
    body: str,
    max_tokens: int = 1100,
    chars_per_token: float = 3.5,
) -> tuple[CheckResult, dict[str, Any]]:
    """Compute token stats per Article and warn on oversized unsplit chunks."""
    lines = body.splitlines()

    # Group lines into Article chunks (### Điều ...)
    articles: list[tuple[str, list[str]]] = []
    cur_label: str | None = None
    cur_lines: list[str] = []

    for line in lines:
        if line.startswith("## PHỤ LỤC") or line.startswith("### Phụ lục"):
            if cur_label is not None:
                articles.append((cur_label, cur_lines))
                cur_label = None
                cur_lines = []
            continue
        m = re.match(r"^###\s+(Điều\s+\d+[a-zđ]?)\b", line)
        if m:
            if cur_label is not None:
                articles.append((cur_label, cur_lines))
            cur_label = m.group(1)
            cur_lines = [line]
            continue
        if line.startswith("## "):
            if cur_label is not None:
                articles.append((cur_label, cur_lines))
                cur_label = None
                cur_lines = []
            continue
        if cur_label is not None:
            cur_lines.append(line)

    if cur_label is not None:
        articles.append((cur_label, cur_lines))

    article_tokens: dict[str, int] = {}
    oversized_unsplit: list[dict[str, Any]] = []

    for label, alines in articles:
        full_text = "\n".join(alines).strip()
        tok = estimate_tokens(full_text, chars_per_token)
        article_tokens[label] = tok

        has_h4 = any(ln.startswith("#### ") for ln in alines)
        if not has_h4:
            if tok > max_tokens:
                oversized_unsplit.append(
                    {"scope": label, "tokens": tok, "max_tokens": max_tokens, "reason": "unsplit_article"}
                )
        else:
            # Check each H4 clause chunk if it wasn't split into H5
            sub_label: str | None = None
            sub_lines: list[str] = []

            def eval_sub() -> None:
                if sub_label is None:
                    return
                has_h5 = any(ln.startswith("##### ") for ln in sub_lines)
                if not has_h5:
                    stok = estimate_tokens("\n".join(sub_lines).strip(), chars_per_token)
                    if stok > max_tokens:
                        oversized_unsplit.append(
                            {
                                "scope": sub_label,
                                "tokens": stok,
                                "max_tokens": max_tokens,
                                "reason": "unsplit_clause",
                            }
                        )

            for ln in alines:
                if ln.startswith("#### "):
                    eval_sub()
                    sub_label = ln[5:].strip()
                    sub_lines = [ln]
                elif sub_label is not None:
                    sub_lines.append(ln)
            eval_sub()

    vals = list(article_tokens.values())
    if vals:
        sorted_vals = sorted(vals)
        p95_idx = min(len(sorted_vals) - 1, math.ceil(0.95 * len(sorted_vals)) - 1)
        stats = {
            "article_count": len(vals),
            "min": min(vals),
            "max": max(vals),
            "mean": round(statistics.mean(vals), 1),
            "median": round(statistics.median(vals), 1),
            "p95": sorted_vals[p95_idx],
            "max_tokens_threshold": max_tokens,
            "chars_per_token": chars_per_token,
            "oversized_unsplit_count": len(oversized_unsplit),
            "per_article": article_tokens,
        }
    else:
        stats = {
            "article_count": 0,
            "min": 0,
            "max": 0,
            "mean": 0,
            "median": 0,
            "p95": 0,
            "max_tokens_threshold": max_tokens,
            "chars_per_token": chars_per_token,
            "oversized_unsplit_count": 0,
            "per_article": {},
        }

    if oversized_unsplit:
        res = CheckResult(
            "token_distribution",
            "WARN",
            f"{len(oversized_unsplit)} article/clause chunk(s) exceed {max_tokens} tokens without further splitting",
            {"oversized": oversized_unsplit, "stats": {k: v for k, v in stats.items() if k != "per_article"}},
        )
    else:
        res = CheckResult(
            "token_distribution",
            "PASS",
            f"Token distribution across {stats['article_count']} articles: min={stats['min']}, median={stats['median']}, max={stats['max']} (threshold={max_tokens})",
            {"stats": {k: v for k, v in stats.items() if k != "per_article"}},
        )
    return res, stats


def _extract_md_khoan_numbers_by_article(body: str) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Extract per-article clause numbers literally appearing as 'N. ' at start of line (and '> N. ' in quotes)."""
    direct: dict[str, list[str]] = {}
    quoted: dict[str, list[str]] = {}
    cur_art: str | None = None
    in_appendix = False
    in_html_table = False

    re_direct_khoan = re.compile(r"^(\d+[a-zđ]?)\.(?:\[\d+\])?\s+")
    re_quote_khoan = re.compile(r"^>\s*(?:[“\"])?(\d+[a-zđ]?)\.(?:\[\d+\])?\s+")

    for raw_line in body.splitlines():
        s = raw_line.strip()
        if not s:
            continue
        if s.startswith("<table"):
            in_html_table = True
        if "</table>" in s:
            in_html_table = False
            continue
        if in_html_table:
            continue
        if s.startswith("## PHỤ LỤC") or s.startswith("### Phụ lục"):
            in_appendix = True
            cur_art = None
            continue
        if in_appendix:
            continue
        m_art = re.match(r"^###\s+Điều\s+(\d+[a-zđ]?)(?:\.|\s|$)", s)
        if m_art:
            cur_art = m_art.group(1)
            direct.setdefault(cur_art, [])
            quoted.setdefault(cur_art, [])
            continue
        if s.startswith("## "):
            cur_art = None
            continue
        if cur_art is None:
            continue
        if s.startswith("#") or s.startswith("Ngữ cảnh:") or s.startswith("|") or s.startswith("Chú thích:") or s.startswith("<!--"):
            continue

        if raw_line.startswith(">"):
            mq = re_quote_khoan.match(raw_line)
            if mq:
                quoted[cur_art].append(mq.group(1))
        else:
            # Must literally begin at column 0 as "N. " (no leading spaces!)
            md = re_direct_khoan.match(raw_line)
            if md:
                direct[cur_art].append(md.group(1))

    return direct, quoted


def _extract_docx_khoan_numbers_by_article(
    classified_blocks: list[Any],
) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Extract per-article clause numbers from classified docx blocks (after auto-numbering resolution)."""
    direct: dict[str, list[str]] = {}
    quoted: dict[str, list[str]] = {}
    cur_art: str | None = None
    re_quote_khoan = re.compile(r"^(?:[“\"])?(\d+[a-zđ]?)\.\s+")

    for blk in classified_blocks:
        if blk.kind == BlockKind.APPENDIX:
            cur_art = None
            continue
        if blk.kind == BlockKind.ARTICLE:
            cur_art = blk.num
            direct.setdefault(cur_art, [])
            quoted.setdefault(cur_art, [])
            continue
        if cur_art is None:
            continue
        if blk.kind == BlockKind.CLAUSE:
            direct[cur_art].append(blk.num)
        elif blk.kind == BlockKind.QUOTE:
            mq = re_quote_khoan.match(blk.text.strip())
            if mq:
                quoted[cur_art].append(mq.group(1))

    return direct, quoted


def _check_khoan_numbers_preserved(
    body: str,
    classified_blocks: list[Any],
) -> CheckResult:
    md_direct, md_quoted = _extract_md_khoan_numbers_by_article(body)
    docx_direct, docx_quoted = _extract_docx_khoan_numbers_by_article(classified_blocks)

    all_articles = list(dict.fromkeys(list(docx_direct.keys()) + list(md_direct.keys())))
    mismatches: list[dict[str, Any]] = []
    total_direct = 0
    total_quoted = 0

    for art in all_articles:
        d_list = docx_direct.get(art, [])
        m_list = md_direct.get(art, [])
        dq_list = docx_quoted.get(art, [])
        mq_list = md_quoted.get(art, [])
        total_direct += len(d_list)
        total_quoted += len(dq_list)

        if d_list != m_list:
            mismatches.append(
                {
                    "article": f"Điều {art}",
                    "scope": "direct",
                    "docx_khoan": d_list,
                    "md_khoan": m_list,
                }
            )
        if dq_list != mq_list:
            mismatches.append(
                {
                    "article": f"Điều {art}",
                    "scope": "quote_mode",
                    "docx_khoan": dq_list,
                    "md_khoan": mq_list,
                }
            )

    if mismatches:
        return CheckResult(
            "khoan_numbers_preserved",
            "FAIL",
            f"Khoản numbers mismatch in {len(mismatches)} article scope(s) between docx and md",
            {"mismatches": mismatches, "total_direct_khoan": total_direct, "total_quoted_khoan": total_quoted},
        )
    return CheckResult(
        "khoan_numbers_preserved",
        "PASS",
        f"All {total_direct} direct Khoản and {total_quoted} quoted Khoản numbers preserved verbatim as 'N. ' across {len(all_articles)} articles",
        {"total_direct_khoan": total_direct, "total_quoted_khoan": total_quoted, "article_count": len(all_articles)},
    )


def _independent_count_docx_articles(
    cleaned_blocks: list[Any],
    allowed_article_gaps: Any = None,
) -> list[str]:
    """Independently count real Điều headings in cleaned docx text using raw regex + quote/appendix guards."""
    found: list[str] = []
    allowed_set = normalize_allowed_gaps(allowed_article_gaps)
    in_quote = False
    quote_style = "curly"
    quote_depth = 0
    pending_quote = False
    prev: tuple[int, str] | None = None

    pat_art = re.compile(r"^Điều\s+(\d+[a-zđ]?)(?:(\.|:|–|-)(?!\d)\s*(.*)|\s*)$")
    pat_ref = re.compile(r"^(?:của\s+|quy\s+định|áp\s+dụng|nêu\s+tại|tại\s+)")
    pat_app = re.compile(r"^PHỤ\s+LỤC\b", re.IGNORECASE)
    pat_trigger = re.compile(r"như\s+sau\s*:\s*$", re.IGNORECASE)
    pat_inline_q = re.compile(r"như\s+sau\s*:\s*([“\"].*)$", re.IGNORECASE | re.DOTALL)

    for blk in cleaned_blocks:
        if getattr(blk, "block_type", None) != "paragraph":
            pending_quote = False
            continue
        txt = normalize_unicode(blk.text)
        if not txt:
            continue

        if in_quote:
            if quote_style == "curly":
                quote_depth += txt.count("“") - txt.count("”")
                if quote_depth <= 0:
                    in_quote = False
                    quote_depth = 0
            else:
                quote_depth = (quote_depth + txt.count('"')) % 2
                if quote_depth == 0:
                    in_quote = False
            continue

        if pending_quote:
            pending_quote = False
            if txt.startswith("“"):
                quote_style = "curly"
                quote_depth = txt.count("“") - txt.count("”")
                in_quote = quote_depth > 0
                continue
            elif txt.startswith('"'):
                quote_style = "straight"
                quote_depth = txt.count('"') % 2
                in_quote = quote_depth > 0
                continue

        if found and pat_app.match(txt) and len(txt) <= 200:
            # Stop counting articles once Appendix begins
            break

        m_inl = pat_inline_q.search(txt)
        if m_inl:
            qpart = m_inl.group(1)
            if qpart.startswith("“"):
                quote_style = "curly"
                quote_depth = qpart.count("“") - qpart.count("”")
                in_quote = quote_depth > 0
            else:
                quote_style = "straight"
                quote_depth = qpart.count('"') % 2
                in_quote = quote_depth > 0

        m = pat_art.match(txt)
        if m:
            num_str = m.group(1)
            punct = m.group(2)
            rest = (m.group(3) or "").strip()
            if not pat_ref.match(rest) and (punct in (".", ":") or (punct is None and not rest) or (punct in ("–", "-") and blk.leading_bold)):
                parsed = parse_article_num(num_str)
                prog = classify_article_progression(prev, parsed)
                if prog == "sequential" and (len(txt) <= 260 or blk.leading_bold or blk.is_bold):
                    found.append(num_str)
                    prev = parsed
                elif prog == "gap":
                    missing = missing_articles_between(prev, parsed)
                    all_allowed = bool(missing) and all(x in allowed_set for x in missing)
                    if (all_allowed and (len(txt) <= 260 or blk.leading_bold or blk.is_bold)) or (
                        (blk.leading_bold or blk.is_bold) and len(txt) <= 200
                    ):
                        found.append(num_str)
                        prev = parsed
                elif prog == "backward_or_dup" and blk.is_bold and len(txt) <= 150 and punct in (".", ":"):
                    found.append(num_str)
                    prev = parsed

        if pat_trigger.search(txt):
            pending_quote = True

    return found


_SUP_TO_ASCII_DIGITS = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789")


def _tokenize_for_preservation(text: str) -> list[str]:
    """Normalize text to a list of lowercase alphanumeric/Vietnamese word tokens."""
    norm = normalize_unicode(text).translate(_SUP_TO_ASCII_DIGITS).lower()
    return re.findall(r"[0-9a-zà-ỹđ]+", norm)


def _strip_markdown_for_preservation(body: str, so_hieu: str) -> str:
    """Strip Markdown syntax, synthetic headings/context, and repeated continuation headers."""
    lines = body.splitlines()
    out_lines: list[str] = []
    i = 0
    n = len(lines)
    skip_next_gfm_header = False
    skip_next_html_thead = False
    in_skipped_thead = False
    suffix_escaped = re.escape(f"[{so_hieu}]")

    while i < n:
        line = lines[i]
        s = line.strip()

        if s == "<!-- table-continuation -->":
            skip_next_gfm_header = True
            skip_next_html_thead = True
            i += 1
            continue

        # Skip H1 (generated from metadata) and synthetic H2 preamble headings
        if s.startswith("# ") or s in ("## Căn cứ ban hành", "## Văn bản hợp nhất – nguồn sửa đổi"):
            i += 1
            continue

        # Skip PDF/table review HTML comment markers
        if s.startswith("<!-- bang-can-ra-soat") or s.startswith("<!-- bang-khong-co-tieu-de"):
            i += 1
            continue

        # Skip synthetic Ngữ cảnh line
        if s.startswith("Ngữ cảnh: "):
            i += 1
            continue

        # Skip synthetic H4/H5 split headings and synthetic H3 Phụ lục (which duplicates H2 PHỤ LỤC)
        if re.match(r"^#{4,5}\s+", s) or re.match(r"^###\s+Phụ\s+lục\b", s):
            i += 1
            continue

        # Skip repeated GFM header row right after <!-- table-continuation -->
        if skip_next_gfm_header and s.startswith("|") and s.endswith("|"):
            skip_next_gfm_header = False
            skip_next_html_thead = False
            # Skip header row and separator row
            i += 2
            continue

        # Skip repeated <thead>...</thead> right after <!-- table-continuation -->
        if skip_next_html_thead and s.startswith("<table"):
            skip_next_gfm_header = False
            i += 1
            continue
        if skip_next_html_thead and s == "<thead>":
            in_skipped_thead = True
            skip_next_html_thead = False
            i += 1
            continue
        if in_skipped_thead:
            if s == "</thead>":
                in_skipped_thead = False
            i += 1
            continue

        if s.startswith("## Chương ") and " – Mục " in s:
            # Strip synthetic "Chương X – " prefix on Mục H2 so only "Mục Y. Title" remains
            s = re.sub(r"^##\s+Chương\s+[IVXLCDM\d]+\s*–\s*", "", s)
        elif re.match(r"^#{2,3}\s+", s):
            # Keep actual Chương / Điều / PHỤ LỤC text, strip heading hashes & [so_hieu] suffix
            s = re.sub(r"^#{2,3}\s+", "", s)
            s = re.sub(rf"\s*{suffix_escaped}\s*$", "", s)
        elif s.startswith(">"):
            s = s.lstrip(">").strip()
        elif s.startswith("Chú thích:"):
            s = s[len("Chú thích:") :].strip()

        # Skip GFM separator lines like | --- | --- |
        if re.match(r"^\|[\s:\-\|]+\|$", s) and "-" in s:
            i += 1
            continue

        # Strip GFM pipes and HTML tags
        s = s.replace(r"\|", " ").replace("|", " ")
        s = re.sub(r"<br\s*/?>", " ", s, flags=re.IGNORECASE)
        s = re.sub(r"</?[a-zA-Z][^>]*>", " ", s)
        s = unescape(s)

        if s.strip():
            out_lines.append(s)
        i += 1

    return "\n".join(out_lines)


def _extract_expected_docx_text(cleaned_blocks: list[Any]) -> str:
    """Build expected text from cleaned docx blocks matching SPEC table semantics."""
    parts: list[str] = []
    seen_fn: set[str] = set()
    for blk in cleaned_blocks:
        if isinstance(blk, ParagraphBlock):
            txt = normalize_unicode(blk.text)
            if txt.lower().startswith("chú thích:") or txt.lower().startswith("ghi chú:"):
                txt = re.sub(r"^(?:Chú\s+thích|Ghi\s+chú)\s*:\s*", "", txt, flags=re.IGNORECASE)
            if txt:
                parts.append(txt)
            for fn in blk.footnotes:
                if fn.fn_id not in seen_fn:
                    seen_fn.add(fn.fn_id)
                    parts.append(f"{fn.label} {fn.text}")
        elif isinstance(blk, TableBlock):
            tbl = blk.table
            if tbl.is_complex:
                if tbl.raw_text:
                    parts.append(tbl.raw_text)
            else:
                # For GFM tables, SPEC unmerges cells and repeats merged values across grid
                for row in tbl.grid:
                    row_txt = " ".join(c for c in row if c)
                    if row_txt:
                        parts.append(row_txt)
    return "\n".join(parts)


def _check_content_preservation(
    body: str,
    so_hieu: str,
    cleaned_blocks: list[Any],
    threshold: float = 0.99,
) -> tuple[CheckResult, dict[str, Any]]:
    src_text = _extract_expected_docx_text(cleaned_blocks)
    md_stripped = _strip_markdown_for_preservation(body, so_hieu)

    src_tokens = _tokenize_for_preservation(src_text)
    md_tokens = _tokenize_for_preservation(md_stripped)

    if not src_tokens and not md_tokens:
        metrics = {"recall": 1.0, "precision": 1.0, "f1": 1.0, "src_words": 0, "md_words": 0}
        return CheckResult("content_preservation", "PASS", "Both source and output are empty", metrics), metrics

    src_counts = Counter(src_tokens)
    md_counts = Counter(md_tokens)
    matched = sum((src_counts & md_counts).values())

    recall = matched / len(src_tokens) if src_tokens else 1.0
    precision = matched / len(md_tokens) if md_tokens else 1.0
    f1 = (2 * recall * precision / (recall + precision)) if (recall + precision) > 0 else 0.0
    score = min(recall, precision)

    missing_sample = list((src_counts - md_counts).elements())[:20]
    extra_sample = list((md_counts - src_counts).elements())[:20]

    metrics = {
        "recall": round(recall, 5),
        "precision": round(precision, 5),
        "f1": round(f1, 5),
        "min_ratio": round(score, 5),
        "threshold": threshold,
        "src_words": len(src_tokens),
        "md_words": len(md_tokens),
        "matched_words": matched,
        "missing_sample": missing_sample,
        "extra_sample": extra_sample,
    }

    if score < threshold:
        return (
            CheckResult(
                "content_preservation",
                "FAIL",
                f"Content preservation ratio {score:.2%} < {threshold:.0%} (recall={recall:.2%}, precision={precision:.2%})",
                metrics,
            ),
            metrics,
        )
    return (
        CheckResult(
            "content_preservation",
            "PASS",
            f"Content preservation passed: recall={recall:.2%}, precision={precision:.2%} (threshold >= {threshold:.0%})",
            metrics,
        ),
        metrics,
    )


def _check_footnote_integrity(body: str, so_hieu: str) -> CheckResult:
    """Verify 1-to-1 matching between inline [n] footnote references and 'Chú thích: [n] ...'."""
    suffix = f"[{so_hieu}]"
    refs: list[str] = []
    defs: list[str] = []
    re_ref = re.compile(r"\[(\d{1,3})\]")
    re_def = re.compile(r"^Chú\s+thích\s*:\s*\[(\d{1,3})\]")

    for raw_line in body.splitlines():
        s = raw_line.strip()
        if not s or s.startswith("Ngữ cảnh:") or s.startswith("<!--"):
            continue
        m_def = re_def.match(s)
        if m_def:
            defs.append(m_def.group(1))
            continue
        if s.startswith("Chú thích:"):
            continue
        # Remove [so_hieu] suffix from headings before scanning inline [n]
        scan_line = s[:-len(suffix)] if s.endswith(suffix) else s
        for m in re_ref.finditer(scan_line):
            refs.append(m.group(1))

    ref_set = set(refs)
    def_set = set(defs)
    missing_defs = sorted(ref_set - def_set, key=lambda x: int(x))
    orphan_defs = sorted(def_set - ref_set, key=lambda x: int(x))

    if missing_defs or orphan_defs:
        return CheckResult(
            "footnote_integrity",
            "WARN",
            f"Footnote mismatch: missing definitions={missing_defs}, orphan footnotes={orphan_defs}",
            {
                "referenced_count": len(ref_set),
                "defined_count": len(def_set),
                "missing_definitions": missing_defs,
                "orphan_footnotes": orphan_defs,
            },
        )
    return CheckResult(
        "footnote_integrity",
        "PASS",
        f"All {len(ref_set)} footnote reference(s) match their 'Chú thích: [n]' definitions",
        {"referenced_count": len(ref_set), "defined_count": len(def_set)},
    )


def _independent_count_articles_from_raw_text(
    page_texts: list[str],
    allowed_article_gaps: Any = None,
) -> list[str]:
    """Independently count Điều headings from raw second-extractor per-page text (pypdfium2)."""
    allowed_set = normalize_allowed_gaps(allowed_article_gaps)
    found: list[str] = []
    prev: tuple[int, str] | None = None
    in_quote = False
    quote_style = "curly"
    quote_depth = 0
    pending_quote = False
    quote_opened_on_page = -1

    pat_art = re.compile(r"^Điều\s+(\d+[a-zđ]?)(?:(\.|:|–|-)(?!\d)\s*(.*)|\s*)$")
    pat_ref = re.compile(r"^(?:của\s+|quy\s+định|áp\s+dụng|nêu\s+tại|tại\s+)")
    pat_app = re.compile(r"^PHỤ\s+LỤC(?:\s+(?:[IVXLCDM]+|\d+|[A-Z]))?(?:\s*[\.:–-].*|\s*)$", re.IGNORECASE)
    pat_trigger = re.compile(r"như\s+sau\s*:\s*$", re.IGNORECASE)

    for page_idx, page_text in enumerate(page_texts):
        for raw_line in page_text.splitlines():
            txt = normalize_unicode(raw_line)
            if not txt:
                continue

            if in_quote:
                # If a quote opened at bottom of an earlier page (e.g. a cross-page footnote quote),
                # do not let it swallow a real top-level sequential Điều N. at the top of a new page!
                if page_idx > quote_opened_on_page and not txt.startswith(("“", '"')):
                    m_chk = pat_art.match(txt)
                    if m_chk and m_chk.group(2) in (".", ":") and not pat_ref.match((m_chk.group(3) or "").strip()):
                        cand_p = parse_article_num(m_chk.group(1))
                        prog_chk = classify_article_progression(prev, cand_p)
                        if prog_chk == "sequential" or (
                            prog_chk == "gap"
                            and all(x in allowed_set for x in missing_articles_between(prev, cand_p))
                        ):
                            in_quote = False
                            quote_depth = 0
                if in_quote:
                    if quote_style == "curly":
                        quote_depth += txt.count("“") - txt.count("”")
                        if quote_depth <= 0:
                            in_quote = False
                            quote_depth = 0
                    else:
                        quote_depth = (quote_depth + txt.count('"')) % 2
                        if quote_depth == 0:
                            in_quote = False
                    continue

            if pending_quote:
                pending_quote = False
                if txt.startswith("“"):
                    quote_style = "curly"
                    quote_depth = txt.count("“") - txt.count("”")
                    in_quote = quote_depth > 0
                    quote_opened_on_page = page_idx
                    continue
                if txt.startswith('"'):
                    quote_style = "straight"
                    quote_depth = txt.count('"') % 2
                    in_quote = quote_depth > 0
                    quote_opened_on_page = page_idx
                    continue

            if found and pat_app.match(txt) and len(txt) <= 180 and txt.startswith("PHỤ LỤC"):
                return found

            m = pat_art.match(txt)
            if m:
                num_str = m.group(1)
                punct = m.group(2)
                rest = (m.group(3) or "").strip()
                if not pat_ref.match(rest) and punct in (".", ":") and len(txt) <= 260:
                    parsed = parse_article_num(num_str)
                    prog = classify_article_progression(prev, parsed)
                    if prog == "sequential":
                        found.append(num_str)
                        prev = parsed
                    elif prog == "gap":
                        missing = missing_articles_between(prev, parsed)
                        if missing and all(x in allowed_set for x in missing):
                            found.append(num_str)
                            prev = parsed

            if pat_trigger.search(txt):
                pending_quote = True

    return found


def _check_pdf_content_preservation(
    body: str,
    so_hieu: str,
    pypdfium_raw_text: str,
    dropped_texts: list[str],
    dropped_stats: dict[str, int],
    cleaned_blocks: list[Any],
    threshold: float = 0.99,
) -> tuple[CheckResult, dict[str, Any]]:
    """Compare rendered Markdown against independent pypdfium2 extraction minus explicitly logged dropped lines."""
    pdfium_tokens = _tokenize_for_preservation(pypdfium_raw_text)
    dropped_tokens = _tokenize_for_preservation("\n".join(dropped_texts))
    md_stripped = _strip_markdown_for_preservation(body, so_hieu)
    md_tokens = _tokenize_for_preservation(md_stripped)

    # Subtract dropped boilerplate/header/footer/signature tokens from pypdfium2 multiset
    expected_counts = Counter(pdfium_tokens) - Counter(dropped_tokens)

    # Account for SPEC-required GFM unmerged cell repetitions so precision isn't penalized
    for blk in cleaned_blocks:
        if isinstance(blk, TableBlock) and not blk.table.is_complex and blk.table.has_merges:
            grid_toks = _tokenize_for_preservation(
                " ".join(c for row in blk.table.grid for c in row if c)
            )
            raw_toks = _tokenize_for_preservation(blk.table.raw_text)
            extra_unmerge = Counter(grid_toks) - Counter(raw_toks)
            expected_counts += extra_unmerge

    md_counts = Counter(md_tokens)
    total_expected = sum(expected_counts.values())
    total_md = sum(md_counts.values())
    matched = sum((expected_counts & md_counts).values())

    recall = matched / total_expected if total_expected else 1.0
    precision = matched / total_md if total_md else 1.0
    f1 = (2 * recall * precision / (recall + precision)) if (recall + precision) > 0 else 0.0
    score = min(recall, precision)

    missing_sample = list((expected_counts - md_counts).elements())[:25]
    extra_sample = list((md_counts - expected_counts).elements())[:25]

    metrics = {
        "extractor": "pypdfium2",
        "recall": round(recall, 5),
        "precision": round(precision, 5),
        "f1": round(f1, 5),
        "min_ratio": round(score, 5),
        "threshold": threshold,
        "pdfium_raw_words": len(pdfium_tokens),
        "subtracted_words": len(dropped_tokens),
        "expected_words": total_expected,
        "md_words": total_md,
        "matched_words": matched,
        "subtracted_by_category": dropped_stats,
        "subtracted_sample": dropped_texts[:20],
        "missing_sample": missing_sample,
        "extra_sample": extra_sample,
    }

    if score < threshold:
        return (
            CheckResult(
                "pdf_content_preservation",
                "FAIL",
                f"PDF content preservation vs pypdfium2 is {score:.2%} < {threshold:.0%} (recall={recall:.2%}, precision={precision:.2%})",
                metrics,
            ),
            metrics,
        )
    return (
        CheckResult(
            "pdf_content_preservation",
            "PASS",
            f"PDF content preservation vs pypdfium2 passed: recall={recall:.2%}, precision={precision:.2%} (threshold >= {threshold:.0%})",
            metrics,
        ),
        metrics,
    )


def _check_pdf_outline_match(md_articles: list[str], outline: list[dict[str, Any]]) -> CheckResult:
    """Compare Điều list from PDF outline/bookmarks (if present) against Markdown."""
    if not outline:
        return CheckResult(
            "pdf_outline_match",
            "INFO",
            "PDF has no outline/bookmarks; skipped outline cross-check",
            {"outline_count": 0},
        )
    outline_articles: list[str] = []
    for item in outline:
        m = re.match(r"^Điều\s+(\d+[a-zđ]?)\b", item.get("title", "").strip())
        if m:
            outline_articles.append(m.group(1))
    if not outline_articles:
        return CheckResult(
            "pdf_outline_match",
            "INFO",
            f"PDF outline has {len(outline)} entries but no 'Điều' bookmarks",
            {"outline_count": len(outline)},
        )
    if outline_articles != md_articles:
        return CheckResult(
            "pdf_outline_match",
            "WARN",
            f"PDF outline Điều list ({len(outline_articles)}) differs from Markdown ({len(md_articles)})",
            {
                "outline_articles": outline_articles,
                "md_articles": md_articles,
                "only_in_outline": [x for x in outline_articles if x not in md_articles],
                "only_in_md": [x for x in md_articles if x not in outline_articles],
            },
        )
    return CheckResult(
        "pdf_outline_match",
        "PASS",
        f"PDF outline Điều list matches Markdown ({len(outline_articles)} articles)",
        {"count": len(outline_articles)},
    )


def is_dev_only_allowed_failure(failure: dict[str, Any]) -> bool:
    """Return True ONLY if a validation FAIL belongs to the pdf_quality_check / garbled_ocr_page group."""
    if failure.get("name") != "pdf_quality_check":
        return False
    msg = str(failure.get("message", ""))
    details = failure.get("details") or {}
    return "garbled_ocr_page" in msg or bool(details.get("garbled_ocr_pages"))


def validate_markdown(
    md_path: str | Path,
    docx_path: str | Path | None = None,
    max_tokens: int = 1100,
    chars_per_token: float = 3.5,
    preservation_threshold: float = 0.99,
    allowed_article_gaps: Any = None,
    source_path: str | Path | None = None,
    exclude_pages: Any = None,
) -> ValidationReport:
    """Validate a rendered legal Markdown file (cross-checking against source .docx or .pdf)."""
    md_file = Path(md_path)
    md_text = md_file.read_text(encoding="utf-8")
    src_file = Path(source_path) if source_path is not None else (Path(docx_path) if docx_path is not None else None)

    fm, body, fm_err = parse_frontmatter(md_text)
    so_hieu = str(fm.get("so_hieu", "")).strip() if isinstance(fm, dict) else md_file.stem

    checks: list[CheckResult] = []
    metrics: dict[str, Any] = {}

    # 1. Frontmatter schema
    checks.append(_check_frontmatter(fm, fm_err))

    # 2. Headings suffix & Ngữ cảnh
    if so_hieu:
        checks.append(_check_headings_and_context(body, so_hieu))
    else:
        checks.append(
            CheckResult("heading_suffix_and_context", "FAIL", "Cannot verify heading suffix without so_hieu")
        )

    # 3. Article sequence (respecting allowed_article_gaps)
    art_check, md_articles, allowed_gaps_applied = _check_article_sequence(
        body, allowed_article_gaps=allowed_article_gaps
    )
    checks.append(art_check)
    metrics["md_article_count"] = len(md_articles)
    if allowed_gaps_applied:
        metrics["allowed_article_gaps_applied"] = allowed_gaps_applied

    # 4 & 5. Clause & Point sequences
    clause_check, point_check = _check_clause_and_point_sequences(body)
    checks.append(clause_check)
    checks.append(point_check)

    # 6. Unicode cleanliness
    forbidden = find_forbidden_chars(md_text)
    if forbidden:
        checks.append(
            CheckResult(
                "unicode_cleanliness",
                "FAIL",
                f"Found {len(forbidden)} forbidden character / non-NFC issue(s)",
                {"issues": forbidden[:25], "total_issues": len(forbidden)},
            )
        )
    else:
        checks.append(
            CheckResult("unicode_cleanliness", "PASS", "No Ð/ð/NBSP/zero-width/control chars; valid NFC")
        )

    # 7. Token distribution
    tok_check, tok_stats = _check_token_distribution(body, max_tokens, chars_per_token)
    checks.append(tok_check)
    metrics["token_distribution"] = tok_stats

    # 8. Logical table count in Markdown
    md_tables = _count_md_logical_tables(body)
    metrics["md_table_count"] = md_tables

    # 8b. Footnote reference/definition 1-to-1 integrity
    checks.append(_check_footnote_integrity(body, so_hieu))

    # 9. Cross-checks against source .docx or .pdf if available
    conv_warnings: list[ConversionWarning] = []
    if src_file is not None and src_file.exists():
        ext = src_file.suffix.lower()
        if ext == ".pdf":
            probe = probe_pdf(src_file, exclude_pages=exclude_pages)
            metrics["source_type"] = "pdf"
            metrics["pdf_num_pages"] = probe["num_pages"]
            if probe.get("excluded_pages"):
                metrics["excluded_pages"] = probe["excluded_pages"]
            if probe["fail_code"] == "can_ocr_hoac_loi_font":
                checks.append(
                    CheckResult(
                        "pdf_quality_check",
                        "FAIL",
                        "can_ocr_hoac_loi_font: " + "; ".join(probe["fail_reasons"]),
                        {"fail_code": "can_ocr_hoac_loi_font", "probe": probe},
                    )
                )
            else:
                if probe["suspected_garbled_ocr_pages"]:
                    checks.append(
                        CheckResult(
                            "pdf_quality_check",
                            "FAIL",
                            (
                                f"garbled_ocr_page: page(s) {probe['suspected_garbled_ocr_pages']} contain scanned "
                                f"broken ASCII OCR text (0% Vietnamese diacritics); requires OCR or DOCX source"
                            ),
                            {
                                "garbled_ocr_pages": probe["suspected_garbled_ocr_pages"],
                                "suspected_scan_pages": probe["suspected_scan_pages"],
                            },
                        )
                    )
                else:
                    checks.append(
                        CheckResult(
                            "pdf_quality_check",
                            "PASS",
                            f"PDF quality probe OK ({probe['num_pages']} pages, valid_viet={probe['valid_vietnamese_ratio']:.2%})",
                        )
                    )

                extracted = extract_pdf(src_file, exclude_pages=exclude_pages)
                cleaned_blocks, dropped_clean = clean_blocks(
                    extracted.blocks, extracted.header_footer_texts
                )
                classified_blocks, cls_warnings = classify_blocks(
                    cleaned_blocks, allowed_article_gaps=allowed_article_gaps
                )
                conv_warnings = list(extracted.warnings) + list(cls_warnings)

                # Merge dropped texts & stats from both extract_pdf and clean_blocks
                all_dropped_texts = list(extracted.dropped_texts)
                merged_dropped_stats = dict(extracted.dropped_line_stats)
                for d in dropped_clean:
                    reason = d.get("reason", "clean_dropped")
                    merged_dropped_stats[reason] = merged_dropped_stats.get(reason, 0) + 1
                    ft = d.get("full_text") or d.get("text")
                    if ft:
                        all_dropped_texts.append(str(ft))
                metrics["dropped_line_stats"] = merged_dropped_stats

                # Independent second extractor (pypdfium2)
                pdfium_raw, pdfium_pages, outline = extract_text_pypdfium2(
                    src_file, exclude_pages=exclude_pages
                )

                # Independent article count on pypdfium2 raw text
                pdfium_articles = _independent_count_articles_from_raw_text(
                    pdfium_pages, allowed_article_gaps=allowed_article_gaps
                )
                metrics["source_article_count"] = len(pdfium_articles)
                metrics["docx_article_count"] = len(pdfium_articles)
                if len(md_articles) != len(pdfium_articles):
                    checks.append(
                        CheckResult(
                            "article_count_match",
                            "FAIL",
                            f"Article count mismatch: md={len(md_articles)} vs pypdfium2(independent regex)={len(pdfium_articles)}",
                            {"md_articles": md_articles, "pypdfium2_articles": pdfium_articles},
                        )
                    )
                else:
                    checks.append(
                        CheckResult(
                            "article_count_match",
                            "PASS",
                            f"Article count matches independent pypdfium2 regex ({len(md_articles)} articles)",
                            {"count": len(md_articles)},
                        )
                    )

                # Khoản numbers preserved
                checks.append(_check_khoan_numbers_preserved(body, classified_blocks))

                # Table count match
                metrics["source_total_tables"] = extracted.total_tables
                metrics["source_boilerplate_tables"] = extracted.boilerplate_tables
                metrics["source_content_tables"] = extracted.content_tables
                if md_tables != extracted.content_tables:
                    checks.append(
                        CheckResult(
                            "table_count_match",
                            "FAIL",
                            f"Table count mismatch: md={md_tables} vs pdf_content={extracted.content_tables}",
                            {"md_tables": md_tables, "pdf_content_tables": extracted.content_tables},
                        )
                    )
                else:
                    checks.append(
                        CheckResult(
                            "table_count_match",
                            "PASS",
                            f"Table count matches PDF ({md_tables} content tables; {extracted.boilerplate_tables} boilerplate skipped)",
                            {"md_tables": md_tables, "pdf_content_tables": extracted.content_tables},
                        )
                    )

                # PDF content preservation against pypdfium2 >= 99%
                pdf_pres_chk, pdf_pres_metrics = _check_pdf_content_preservation(
                    body,
                    so_hieu,
                    pdfium_raw,
                    all_dropped_texts,
                    merged_dropped_stats,
                    cleaned_blocks,
                    threshold=preservation_threshold,
                )
                checks.append(pdf_pres_chk)
                metrics["content_preservation"] = pdf_pres_metrics

                # PDF outline cross-check
                checks.append(_check_pdf_outline_match(md_articles, outline))

                # Conversion warnings (excluding unclosed_quote_mode and garbled_ocr_page which is already FAIL above)
                non_quote_warns = [
                    w for w in conv_warnings if w.code not in ("unclosed_quote_mode", "garbled_ocr_page")
                ]
                if non_quote_warns:
                    checks.append(
                        CheckResult(
                            "conversion_warnings",
                            "WARN",
                            f"{len(non_quote_warns)} conversion warning(s) emitted from PDF extraction/classification",
                            {"warnings": [w.to_dict() for w in non_quote_warns]},
                        )
                    )
                else:
                    checks.append(
                        CheckResult("conversion_warnings", "PASS", "No extraction or classification warnings")
                    )
        else:
            # DOCX cross-check
            metrics["source_type"] = "docx"
            extracted = extract_docx(src_file)
            cleaned_blocks, _ = clean_blocks(extracted.blocks, extracted.header_footer_texts)
            classified_blocks, cls_warnings = classify_blocks(
                cleaned_blocks, allowed_article_gaps=allowed_article_gaps
            )
            conv_warnings = list(extracted.warnings) + list(cls_warnings)

            # Independent article count match
            docx_articles = _independent_count_docx_articles(
                cleaned_blocks, allowed_article_gaps=allowed_article_gaps
            )
            metrics["docx_article_count"] = len(docx_articles)
            if len(md_articles) != len(docx_articles):
                checks.append(
                    CheckResult(
                        "article_count_match",
                        "FAIL",
                        f"Article count mismatch: md={len(md_articles)} vs docx(independent regex)={len(docx_articles)}",
                        {"md_articles": md_articles, "docx_articles": docx_articles},
                    )
                )
            else:
                checks.append(
                    CheckResult(
                        "article_count_match",
                        "PASS",
                        f"Article count matches source docx ({len(md_articles)} articles)",
                        {"count": len(md_articles)},
                    )
                )

            # Khoản numbers preserved verbatim ("N. " at start of line) per article
            checks.append(_check_khoan_numbers_preserved(body, classified_blocks))

            # Table count match
            metrics["docx_total_tables"] = extracted.total_tables
            metrics["docx_boilerplate_tables"] = extracted.boilerplate_tables
            metrics["docx_content_tables"] = extracted.content_tables
            if md_tables != extracted.content_tables:
                checks.append(
                    CheckResult(
                        "table_count_match",
                        "FAIL",
                        f"Table count mismatch: md={md_tables} vs docx_content={extracted.content_tables} (boilerplate={extracted.boilerplate_tables})",
                        {
                            "md_tables": md_tables,
                            "docx_content_tables": extracted.content_tables,
                            "docx_boilerplate_tables": extracted.boilerplate_tables,
                        },
                    )
                )
            else:
                checks.append(
                    CheckResult(
                        "table_count_match",
                        "PASS",
                        f"Table count matches source docx ({md_tables} content tables; {extracted.boilerplate_tables} boilerplate skipped)",
                        {
                            "md_tables": md_tables,
                            "docx_content_tables": extracted.content_tables,
                            "docx_boilerplate_tables": extracted.boilerplate_tables,
                        },
                    )
                )

            # Content preservation >= 99%
            pres_check, pres_metrics = _check_content_preservation(
                body, so_hieu, cleaned_blocks, threshold=preservation_threshold
            )
            checks.append(pres_check)
            metrics["content_preservation"] = pres_metrics

            # Unresolved numbering / conversion warnings
            non_quote_warns = [w for w in conv_warnings if w.code != "unclosed_quote_mode"]
            if non_quote_warns:
                checks.append(
                    CheckResult(
                        "conversion_warnings",
                        "WARN",
                        f"{len(non_quote_warns)} conversion warning(s) emitted from docx extraction/classification",
                        {"warnings": [w.to_dict() for w in non_quote_warns]},
                    )
                )
            else:
                checks.append(
                    CheckResult("conversion_warnings", "PASS", "No unresolved numbering or extraction warnings")
                )
    else:
        checks.append(
            CheckResult(
                "docx_cross_check",
                "WARN",
                "Source .docx/.pdf not provided or not found; skipped source article count, table count, and content preservation checks",
            )
        )

    # 10. Quote mode integrity (also incorporates unclosed_quote_mode warnings from source)
    checks.append(_check_quote_mode_integrity(body, conv_warnings))

    failures = [c.to_dict() for c in checks if c.level == "FAIL"]
    warnings = [c.to_dict() for c in checks if c.level == "WARN"]
    status = "FAIL" if failures else ("WARN" if warnings else "PASS")

    return ValidationReport(
        so_hieu=so_hieu,
        md_file=str(md_file),
        docx_file=str(src_file) if src_file else None,
        status=status,
        checks=checks,
        metrics=metrics,
        warnings=warnings,
        failures=failures,
    )
