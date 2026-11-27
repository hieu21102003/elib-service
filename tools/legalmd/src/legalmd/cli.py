"""Command-line interface for legalmd (probe, convert, validate, review, promote)."""

from __future__ import annotations

import argparse
import datetime
import glob
import html
import json
import random
import re
import shutil
import sys
from pathlib import Path
from typing import Any

import yaml

from legalmd.clean import clean_blocks, normalize_unicode, so_hieu_to_slug
from legalmd.classify import classify_blocks
from legalmd.extract_docx import ExtractedDoc, extract_docx
from legalmd.extract_pdf import (
    PdfExtractionError,
    extract_pdf,
    probe_pdf,
    render_pdf_page_png,
)
from legalmd.render_md import RenderConfig, render_markdown
from legalmd.tables import _render_html_table_single, render_table_markdown
from legalmd.tree import ArticleNode, ClauseNode, DocumentTree, PointNode, build_tree
from legalmd.validate import is_dev_only_allowed_failure, parse_frontmatter, validate_markdown


def load_metadata_entries(meta_path: str | Path) -> list[dict[str, Any]]:
    path = Path(meta_path)
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if isinstance(data, dict) and "documents" in data:
        entries = data["documents"] or []
    elif isinstance(data, list):
        entries = data
    else:
        raise ValueError(f"Unsupported metadata structure in {path}; expected 'documents:' list")
    if not isinstance(entries, list):
        raise ValueError(f"'documents' in {path} must be a list")
    return [e for e in entries if isinstance(e, dict)]


def match_metadata(
    source_path: Path,
    entries: list[dict[str, Any]],
    detected_so_hieu: str | None = None,
    override_so_hieu: str | None = None,
) -> dict[str, Any] | None:
    """Find matching metadata entry for a .docx or .pdf file."""
    if override_so_hieu:
        ov_norm = normalize_unicode(override_so_hieu).lower()
        ov_slug = so_hieu_to_slug(override_so_hieu).lower()
        for e in entries:
            sh = normalize_unicode(str(e.get("so_hieu", "")))
            if sh.lower() == ov_norm or so_hieu_to_slug(sh).lower() == ov_slug:
                return e
        return None

    fname_lower = source_path.name.lower()
    stem_lower = source_path.stem.lower()

    # 1. Explicit file_nguon / raw_file / file match
    for e in entries:
        for key in ("file_nguon", "raw_file", "file"):
            rf = e.get(key)
            if rf and Path(str(rf)).name.lower() == fname_lower:
                return e

    # 2. Slug match against filename stem (check so_hieu and ban_hop_nhat)
    for e in entries:
        for key in ("so_hieu", "ban_hop_nhat"):
            sh = str(e.get(key, "") or "")
            if sh and so_hieu_to_slug(sh).lower() == stem_lower:
                return e

    # 3. Detected so_hieu inside document text
    if detected_so_hieu:
        det_norm = normalize_unicode(detected_so_hieu).lower()
        det_slug = so_hieu_to_slug(detected_so_hieu).lower()
        for e in entries:
            for key in ("so_hieu", "ban_hop_nhat"):
                sh = normalize_unicode(str(e.get(key, "") or ""))
                if sh and (sh.lower() == det_norm or so_hieu_to_slug(sh).lower() == det_slug):
                    return e

    return None


def _find_meta_entry_for_so_hieu(
    so_hieu: str,
    meta_entries: list[dict[str, Any]] | None,
) -> dict[str, Any] | None:
    if not meta_entries:
        return None
    slug = so_hieu_to_slug(so_hieu).lower()
    norm = normalize_unicode(so_hieu).lower()
    for e in meta_entries:
        for key in ("so_hieu", "ban_hop_nhat"):
            sh = normalize_unicode(str(e.get(key, "") or ""))
            if sh and (sh.lower() == norm or so_hieu_to_slug(sh).lower() == slug):
                return e
    return None


def find_source_for_so_hieu(
    so_hieu: str,
    raw_dir: Path | None,
    meta_entries: list[dict[str, Any]] | None = None,
) -> tuple[Path | None, str | None]:
    """Find matching .docx or .pdf in raw_dir for so_hieu; prioritizes .docx if both exist.

    Returns (source_path, note_or_none).
    """
    if raw_dir is None or not raw_dir.exists():
        return None, None
    slug = so_hieu_to_slug(so_hieu)

    docx_cand: Path | None = None
    pdf_cand: Path | None = None

    meta_entry = _find_meta_entry_for_so_hieu(so_hieu, meta_entries)
    if meta_entry:
        for key in ("file_nguon", "raw_file", "file"):
            rf = meta_entry.get(key)
            if rf:
                cand = raw_dir / Path(str(rf)).name
                if cand.exists():
                    if cand.suffix.lower() == ".docx" and docx_cand is None:
                        docx_cand = cand
                    elif cand.suffix.lower() == ".pdf" and pdf_cand is None:
                        pdf_cand = cand

    # Slug-based lookup for .docx and .pdf
    for ext in (".docx", ".pdf"):
        direct = raw_dir / f"{slug}{ext}"
        found: Path | None = direct if direct.exists() else None
        if found is None:
            for p in raw_dir.glob(f"*{ext}"):
                if p.stem.lower() == slug.lower():
                    found = p
                    break
        if found is not None:
            if ext == ".docx" and docx_cand is None:
                docx_cand = found
            elif ext == ".pdf" and pdf_cand is None:
                pdf_cand = found

    if docx_cand and pdf_cand:
        note = f"Both .docx ({docx_cand.name}) and .pdf ({pdf_cand.name}) exist for {so_hieu}; prioritizing .docx"
        return docx_cand, note
    if docx_cand:
        return docx_cand, None
    if pdf_cand:
        return pdf_cand, None
    return None, None


def find_docx_for_so_hieu(
    so_hieu: str,
    raw_dir: Path | None,
    meta_entries: list[dict[str, Any]] | None = None,
) -> Path | None:
    """Backwards-compatible helper returning source file (.docx preferred, else .pdf)."""
    src, _ = find_source_for_so_hieu(so_hieu, raw_dir, meta_entries)
    return src


def extract_document(source_path: Path, exclude_pages: Any = None) -> ExtractedDoc:
    ext = source_path.suffix.lower()
    if ext == ".pdf":
        return extract_pdf(source_path, exclude_pages=exclude_pages)
    if ext == ".docx":
        return extract_docx(source_path)
    raise ValueError(f"Unsupported input file extension '{ext}' (expected .docx or .pdf)")


def convert_single_source(
    source_path: Path,
    meta_entries: list[dict[str, Any]],
    out_dir: Path,
    config: RenderConfig,
    override_so_hieu: str | None = None,
    exclude_pages: Any = None,
) -> tuple[Path, dict[str, Any], list[Any], ExtractedDoc]:
    """Run full convert pipeline on a single .docx or .pdf file."""
    pre_meta = match_metadata(source_path, meta_entries, override_so_hieu=override_so_hieu)
    effective_exclude = exclude_pages if exclude_pages is not None else (pre_meta.get("exclude_pages") if pre_meta else None)
    extracted = extract_document(source_path, exclude_pages=effective_exclude)
    meta = match_metadata(
        source_path,
        meta_entries,
        detected_so_hieu=extracted.detected_so_hieu,
        override_so_hieu=override_so_hieu,
    )
    if meta is None:
        avail = [e.get("so_hieu") for e in meta_entries]
        raise ValueError(
            f"No metadata match in documents.yaml for '{source_path.name}' "
            f"(detected so_hieu={extracted.detected_so_hieu!r}). Available: {avail}"
        )

    cleaned_blocks, dropped_clean = clean_blocks(extracted.blocks, extracted.header_footer_texts)
    for d in dropped_clean:
        reason = d.get("reason", "clean_dropped")
        extracted.dropped_line_stats[reason] = extracted.dropped_line_stats.get(reason, 0) + 1

    classified, cls_warnings = classify_blocks(
        cleaned_blocks, allowed_article_gaps=meta.get("allowed_article_gaps")
    )
    tree = build_tree(classified)
    md_text = render_markdown(tree, meta, config=config)

    slug = so_hieu_to_slug(str(meta["so_hieu"]))
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{slug}.md"
    out_path.write_text(md_text, encoding="utf-8")

    all_warnings = list(extracted.warnings) + list(cls_warnings)
    return out_path, meta, all_warnings, extracted


# Backwards-compatible alias
def convert_single_docx(
    docx_path: Path,
    meta_entries: list[dict[str, Any]],
    out_dir: Path,
    config: RenderConfig,
    override_so_hieu: str | None = None,
) -> tuple[Path, dict[str, Any], list[Any]]:
    out_path, meta, warnings, _ = convert_single_source(
        docx_path, meta_entries, out_dir, config, override_so_hieu
    )
    return out_path, meta, warnings


def _expand_input_files(raw_args: list[str]) -> list[Path]:
    paths: list[Path] = []
    for arg in raw_args:
        if any(ch in arg for ch in ("*", "?", "[")):
            matches = sorted(glob.glob(arg))
            paths.extend(Path(m) for m in matches)
        else:
            paths.append(Path(arg))
    return paths


def cmd_probe(args: argparse.Namespace) -> int:
    pdf_path = Path(args.file)
    if not pdf_path.exists():
        print(f"ERROR: File not found: {pdf_path}", file=sys.stderr)
        return 1

    report = probe_pdf(pdf_path, scan_char_threshold=args.scan_threshold)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"=== legalmd probe: {report['file']} ===")
        print(f"Status:                  {report['status']}" + (f" ({report['fail_code']})" if report["fail_code"] else ""))
        print(f"Pages:                   {report['num_pages']}")
        print(f"Has text layer:          {report['has_text_layer']} (total non-ws chars: {report['total_non_ws_chars']})")
        print(f"Valid Vietnamese ratio:  {report['valid_vietnamese_ratio']:.2%} (diacritic/alpha: {report['viet_diacritic_letter_ratio']:.2%})")
        print(f"U+FFFD count:            {report['replacement_char_count']}")
        print(f"(cid:...) count:         {report['cid_pattern_count']}")
        print(f"PUA char count:          {report['pua_char_count']}")
        print(f"Diacritic encoding:      {report['diacritic_encoding']} (precomposed={report['precomposed_viet_count']}, combining={report['combining_mark_count']})")
        print(f"Suspected scan pages:    {report['suspected_scan_pages']} (< {args.scan_threshold} chars)")
        print(f"Garbled OCR pages:       {report['suspected_garbled_ocr_pages']}")
        print(f"Outline / bookmarks:     {report['has_outline']} ({report['outline_count']} entries)")
        print(f"Embedded fonts ({len(report['embedded_fonts'])}): {', '.join(report['embedded_fonts'])}")
        print("Per-page chars:")
        for p in report["per_page_chars"]:
            flags: list[str] = []
            if p["suspected_scan"]:
                flags.append("SUSPECTED_SCAN")
            if p["suspected_garbled_ocr"]:
                flags.append("GARBLED_OCR")
            flag_str = f" [{' '.join(flags)}]" if flags else ""
            print(
                f"  Page {p['page']:2d}: {p['chars']:4d} chars (raw={p['raw_chars']:4d}, "
                f"viet_diac={p['viet_diac_ratio']:.1%}, imgs={p['images']}){flag_str}"
            )
        if report["fail_reasons"]:
            print("Fail reasons:")
            for r in report["fail_reasons"]:
                print(f"  - {r}")
        print("--- First 20 lines of Page 1 ---")
        for idx, line in enumerate(report["first_20_lines_page_1"], start=1):
            print(f"{idx:2d}: {line}")

    return 1 if report["fail_code"] == "can_ocr_hoac_loi_font" else 0


def cmd_convert(args: argparse.Namespace) -> int:
    entries = load_metadata_entries(args.meta)
    input_files = _expand_input_files(args.files)
    if not input_files:
        print("ERROR: No input .docx/.pdf files found.", file=sys.stderr)
        return 1

    if args.so_hieu and len(input_files) > 1:
        print("ERROR: --so-hieu can only be used with a single input file.", file=sys.stderr)
        return 1

    config = RenderConfig(
        max_tokens=args.max_tokens,
        chars_per_token=args.chars_per_token,
        max_table_rows=args.max_table_rows,
    )
    out_dir = Path(args.out)

    # Deduplicate when both .docx and .pdf are passed for the same so_hieu (prefer .docx)
    by_so_hieu: dict[str, list[Path]] = {}
    unmatched_pre: list[Path] = []
    for fpath in input_files:
        if not fpath.exists():
            print(f"ERROR: File not found: {fpath}", file=sys.stderr)
            return 1
        meta_pre = match_metadata(fpath, entries, override_so_hieu=args.so_hieu)
        if meta_pre is not None:
            sh = str(meta_pre["so_hieu"])
            by_so_hieu.setdefault(sh, []).append(fpath)
        else:
            unmatched_pre.append(fpath)

    selected_files: list[Path] = []
    for sh, fpaths in by_so_hieu.items():
        docx_list = [p for p in fpaths if p.suffix.lower() == ".docx"]
        pdf_list = [p for p in fpaths if p.suffix.lower() == ".pdf"]
        if docx_list and pdf_list:
            print(
                f"[INFO] Both .docx ({docx_list[0].name}) and .pdf ({pdf_list[0].name}) provided "
                f"for {sh}; prioritizing .docx"
            )
            selected_files.append(docx_list[0])
        else:
            selected_files.extend(fpaths)
    selected_files.extend(unmatched_pre)

    exit_code = 0
    for fpath in selected_files:
        try:
            out_path, meta, warnings, extracted = convert_single_source(
                fpath,
                entries,
                out_dir,
                config=config,
                override_so_hieu=args.so_hieu,
                exclude_pages=getattr(args, "exclude_pages", None),
            )
            print(
                f"[OK] {fpath.name} -> {out_path} "
                f"(so_hieu={meta['so_hieu']}, source={extracted.source_type}, warnings={len(warnings)})"
            )
            if meta.get("phu_luc_khong_nap"):
                print(f"  [PHU_LUC_KHONG_NAP] {meta['phu_luc_khong_nap']}")
            if extracted.dropped_line_stats:
                stats_str = ", ".join(f"{k}={v}" for k, v in sorted(extracted.dropped_line_stats.items()))
                print(f"  [DROPPED] {stats_str}")
            for w in warnings:
                print(f"  [WARN:{w.code}] {w.location}: {w.message}")
        except PdfExtractionError as exc:
            print(f"[FAIL:{exc.code}] {fpath}: {exc}", file=sys.stderr)
            exit_code = 1
        except Exception as exc:
            print(f"[ERROR] {fpath}: {exc}", file=sys.stderr)
            exit_code = 1
    return exit_code


def cmd_validate(args: argparse.Namespace) -> int:
    target = Path(args.path)
    if not target.exists():
        print(f"ERROR: Path not found: {target}", file=sys.stderr)
        return 1

    md_files = sorted(target.glob("*.md")) if target.is_dir() else [target]
    if not md_files:
        print(f"WARN: No .md files found in {target}")
        return 0

    raw_dir = Path(args.raw_dir) if args.raw_dir else None
    report_dir = Path(args.report_dir)
    meta_entries: list[dict[str, Any]] = []
    if args.meta and Path(args.meta).exists():
        meta_entries = load_metadata_entries(args.meta)

    any_fail = False
    for md_file in md_files:
        md_text = md_file.read_text(encoding="utf-8")
        fm, _, _ = parse_frontmatter(md_text)
        so_hieu = str(fm.get("so_hieu", md_file.stem)) if isinstance(fm, dict) else md_file.stem
        source_path, priority_note = find_source_for_so_hieu(so_hieu, raw_dir, meta_entries)
        meta_entry = _find_meta_entry_for_so_hieu(so_hieu, meta_entries)
        allowed_gaps = meta_entry.get("allowed_article_gaps") if meta_entry else None
        exclude_pages = getattr(args, "exclude_pages", None) or (
            meta_entry.get("exclude_pages") if meta_entry else None
        )

        report = validate_markdown(
            md_file,
            source_path=source_path,
            max_tokens=args.max_tokens,
            chars_per_token=args.chars_per_token,
            allowed_article_gaps=allowed_gaps,
            exclude_pages=exclude_pages,
        )
        if priority_note:
            report.metrics["source_priority_note"] = priority_note
        slug = so_hieu_to_slug(report.so_hieu) if report.so_hieu else md_file.stem
        report_path = report.save_json(report_dir / f"{slug}.json")

        pres = report.metrics.get("content_preservation", {})
        pres_str = f"pres={pres['min_ratio']:.2%}" if "min_ratio" in pres else "pres=N/A"
        src_kind = report.metrics.get("source_type", "none")
        print(
            f"[{report.status}] {md_file.name} (so_hieu={report.so_hieu}, src={src_kind}) | "
            f"articles={report.metrics.get('md_article_count', 0)} | "
            f"tables={report.metrics.get('md_table_count', 0)} | "
            f"{pres_str} | fails={len(report.failures)} warns={len(report.warnings)} | "
            f"report={report_path}"
        )
        if priority_note:
            print(f"  [INFO] {priority_note}")
        for f in report.failures:
            print(f"  [FAIL] {f['name']}: {f['message']}")
        for w in report.warnings:
            print(f"  [WARN] {w['name']}: {w['message']}")

        if report.status == "FAIL":
            any_fail = True

    return 1 if any_fail else 0


def _extract_md_articles_map(body: str) -> dict[str, str]:
    articles: dict[str, str] = {}
    cur_num: str | None = None
    cur_lines: list[str] = []

    for line in body.splitlines():
        if line.startswith("## PHỤ LỤC") or line.startswith("### Phụ lục"):
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
                cur_num = None
                cur_lines = []
            continue
        m = re.match(r"^###\s+Điều\s+(\d+[a-zđ]?)(?:\.|\s|$)", line)
        if m:
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
            cur_num = m.group(1)
            cur_lines = [line]
            continue
        if line.startswith("## "):
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
                cur_num = None
                cur_lines = []
            continue
        if cur_num is not None:
            cur_lines.append(line)

    if cur_num is not None:
        articles[cur_num] = "\n".join(cur_lines).strip()
    return articles


def _article_node_to_plain_text(article: ArticleNode) -> str:
    lines: list[str] = []
    hdr = f"Điều {article.num}. {article.title}".strip() if article.title else f"Điều {article.num}"
    lines.append(hdr)
    for item in article.ordered_items:
        if isinstance(item, ClauseNode):
            lines.append(item.lead_block.text)
            for c_item in item.ordered_items:
                if isinstance(c_item, PointNode):
                    lines.append(c_item.lead_block.text)
                    for ch in c_item.children:
                        lines.append(ch.text if ch.table is None else f"[TABLE #{ch.table.index + 1}]")
                else:
                    lines.append(c_item.text if c_item.table is None else f"[TABLE #{c_item.table.index + 1}]")
        else:
            lines.append(item.text if item.table is None else f"[TABLE #{item.table.index + 1}]")
    for fn in article.footnotes:
        lines.append(f"[Footnote] {fn}")
    return "\n\n".join(ln for ln in lines if ln)


def generate_review_html(
    so_hieu: str,
    md_path: Path,
    docx_path: Path | None,
    out_path: Path,
    sample_size: int = 10,
    seed: int | None = None,
    max_tokens: int = 1100,
    chars_per_token: float = 3.5,
    allowed_article_gaps: Any = None,
) -> Path:
    """Generate side-by-side HTML review (for PDF: rendered PDF page images vs Markdown)."""
    md_text = md_path.read_text(encoding="utf-8")
    fm, body, _ = parse_frontmatter(md_text)
    source_path = docx_path
    is_pdf = source_path is not None and source_path.exists() and source_path.suffix.lower() == ".pdf"

    report = validate_markdown(
        md_path,
        source_path=source_path,
        max_tokens=max_tokens,
        chars_per_token=chars_per_token,
        allowed_article_gaps=allowed_article_gaps,
    )
    md_articles = _extract_md_articles_map(body)

    src_articles: dict[str, str] = {}
    article_pages: dict[str, list[int]] = {}
    tree: DocumentTree | None = None
    extracted: ExtractedDoc | None = None

    if source_path and source_path.exists():
        extracted = extract_document(source_path)
        cleaned, _ = clean_blocks(extracted.blocks, extracted.header_footer_texts)
        classified, _ = classify_blocks(cleaned, allowed_article_gaps=allowed_article_gaps)
        tree = build_tree(classified)
        for art in tree.iter_articles():
            src_articles[art.num] = _article_node_to_plain_text(art)
            article_pages[art.num] = list(art.pages)

    slug = so_hieu_to_slug(so_hieu)
    pages_img_dir = out_path.parent / f"{slug}_pages"
    rendered_page_cache: dict[int, str] = {}

    def get_page_img_html(page_nums: list[int]) -> str:
        if not is_pdf or source_path is None:
            return ""
        imgs: list[str] = []
        for pno in page_nums:
            if pno not in rendered_page_cache:
                img_file = pages_img_dir / f"page_{pno:03d}.png"
                render_pdf_page_png(source_path, pno, img_file, scale=1.4)
                rendered_page_cache[pno] = f"{pages_img_dir.name}/{img_file.name}"
            rel_src = rendered_page_cache[pno]
            imgs.append(
                f'<div class="page-img"><div class="img-cap">Trang PDF {pno}</div>'
                f'<img src="{html.escape(rel_src)}" alt="PDF Page {pno}"></div>'
            )
        return "".join(imgs)

    all_art_nums = list(md_articles.keys())
    rng = random.Random(seed)
    if len(all_art_nums) > sample_size:
        sampled_nums = rng.sample(all_art_nums, sample_size)
        sampled_set = set(sampled_nums)
        sampled_nums = [n for n in all_art_nums if n in sampled_set]
    else:
        sampled_nums = all_art_nums

    # 1. Sampled articles
    article_cards: list[str] = []
    for anum in sampled_nums:
        right_txt = md_articles.get(anum, "")
        pages = article_pages.get(anum, [])
        if is_pdf and pages:
            left_pane_html = (
                f'<div class="pane-title">PDF Page(s): {", ".join(str(p) for p in pages)}</div>'
                + get_page_img_html(pages)
            )
        else:
            left_txt = src_articles.get(anum, "(Source file not available)")
            left_pane_html = f'<div class="pane-title">Source (Extracted)</div><pre>{html.escape(left_txt)}</pre>'

        page_badge = f' <span class="badge">Trang {", ".join(str(p) for p in pages)}</span>' if pages else ""
        article_cards.append(
            f"""
            <div class="card">
              <div class="card-header">Điều {html.escape(anum)}{page_badge}</div>
              <div class="grid">
                <div class="pane">{left_pane_html}</div>
                <div class="pane">
                  <div class="pane-title">Markdown (Rendered)</div>
                  <pre>{html.escape(right_txt)}</pre>
                </div>
              </div>
            </div>
            """
        )

    # 2. ALL content tables
    table_cards: list[str] = []
    table_blocks = list(tree.iter_table_blocks()) if tree is not None else []
    for idx, tb in enumerate(table_blocks, start=1):
        tbl = tb.table
        if tbl is None:
            continue
        md_tbl_raw = render_table_markdown(tbl, max_tokens=max_tokens, chars_per_token=chars_per_token)
        badge = "HTML Fallback (" + ", ".join(tbl.complexity_reasons) + ")" if tbl.is_complex else "GFM Table"
        if is_pdf and tb.page is not None:
            left_tbl_html = (
                f'<div class="pane-title">PDF Page {tb.page}</div>'
                + get_page_img_html([tb.page])
            )
        else:
            docx_tbl_html = _render_html_table_single(tbl)
            left_tbl_html = f'<div class="pane-title">Source Table Structure</div><div class="table-wrap">{docx_tbl_html}</div>'

        table_cards.append(
            f"""
            <div class="card">
              <div class="card-header">Bảng #{idx} — {tbl.num_rows}×{tbl.num_cols} — <span class="badge">{html.escape(badge)}</span></div>
              <div class="grid">
                <div class="pane">{left_tbl_html}</div>
                <div class="pane">
                  <div class="pane-title">Rendered Markdown / HTML Output</div>
                  <pre>{html.escape(md_tbl_raw)}</pre>
                </div>
              </div>
            </div>
            """
        )

    # 3. PDF-only: first 3 pages with footnotes
    footnote_page_cards: list[str] = []
    if is_pdf and extracted is not None and extracted.footnote_pages:
        fn_md_lines = [ln for ln in body.splitlines() if ln.strip().startswith("Chú thích:")]
        for pno in extracted.footnote_pages[:3]:
            footnote_page_cards.append(
                f"""
                <div class="card">
                  <div class="card-header">Trang có chú thích — Trang PDF {pno}</div>
                  <div class="grid">
                    <div class="pane">
                      <div class="pane-title">PDF Page {pno}</div>
                      {get_page_img_html([pno])}
                    </div>
                    <div class="pane">
                      <div class="pane-title">Danh sách Chú thích trích xuất trong văn bản</div>
                      <pre>{html.escape(chr(10).join(fn_md_lines))}</pre>
                    </div>
                  </div>
                </div>
                """
            )

    # 4. PDF-only: 2 random pages with Appendix (if any)
    appendix_page_cards: list[str] = []
    if is_pdf and extracted is not None and extracted.appendix_pages:
        app_pages = extracted.appendix_pages
        picked_app = rng.sample(app_pages, min(2, len(app_pages)))
        for pno in sorted(picked_app):
            appendix_page_cards.append(
                f"""
                <div class="card">
                  <div class="card-header">Trang Phụ lục — Trang PDF {pno}</div>
                  <div class="grid">
                    <div class="pane">
                      <div class="pane-title">PDF Page {pno}</div>
                      {get_page_img_html([pno])}
                    </div>
                    <div class="pane">
                      <div class="pane-title">Markdown Phụ lục</div>
                      <pre>{html.escape(body[body.find("## PHỤ LỤC"):] if "## PHỤ LỤC" in body else "(Không tìm thấy PHỤ LỤC)")}</pre>
                    </div>
                  </div>
                </div>
                """
            )

    status_cls = report.status.lower()
    pres = report.metrics.get("content_preservation", {})
    pres_display = f"{pres['min_ratio']:.2%}" if "min_ratio" in pres else "N/A"
    tok = report.metrics.get("token_distribution", {})

    warn_items = "".join(
        f"<li><strong>[{html.escape(w['name'])}]</strong> {html.escape(w['message'])}</li>"
        for w in report.warnings
    )
    fail_items = "".join(
        f"<li><strong>[{html.escape(f['name'])}]</strong> {html.escape(f['message'])}</li>"
        for f in report.failures
    )

    fn_section = (
        f"<h2>3 trang đầu có Chú thích ({len(footnote_page_cards)})</h2>" + "".join(footnote_page_cards)
        if footnote_page_cards
        else ""
    )
    app_section = (
        f"<h2>Trang có Phụ lục ({len(appendix_page_cards)})</h2>" + "".join(appendix_page_cards)
        if appendix_page_cards
        else ""
    )

    html_doc = f"""<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<title>legalmd Review — {html.escape(so_hieu)}</title>
<style>
  body {{ font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }}
  h1, h2 {{ margin-top: 0; }}
  .summary {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 24px; }}
  .status {{ display: inline-block; padding: 3px 10px; border-radius: 999px; font-weight: 700; font-size: 13px; }}
  .status.pass {{ background: #dcfce7; color: #166534; }}
  .status.warn {{ background: #fef9c3; color: #854d0e; }}
  .status.fail {{ background: #fee2e2; color: #991b1b; }}
  .metrics {{ display: flex; flex-wrap: wrap; gap: 16px; margin-top: 10px; font-size: 14px; }}
  .metric {{ background: #f1f5f9; padding: 6px 12px; border-radius: 6px; }}
  .card {{ background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; margin-bottom: 20px; overflow: hidden; }}
  .card-header {{ background: #1e293b; color: #fff; padding: 10px 14px; font-weight: 600; }}
  .badge {{ background: #334155; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 500; }}
  .grid {{ display: grid; grid-template-columns: 1fr 1fr; gap: 0; }}
  .pane {{ padding: 12px 14px; border-right: 1px solid #e2e8f0; overflow-x: auto; }}
  .pane:last-child {{ border-right: none; }}
  .pane-title {{ font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 8px; font-weight: 600; }}
  pre {{ white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; line-height: 1.5; margin: 0; }}
  .page-img {{ margin-bottom: 12px; }}
  .page-img img {{ max-width: 100%; border: 1px solid #cbd5e1; border-radius: 4px; }}
  .img-cap {{ font-size: 12px; color: #475569; margin-bottom: 4px; font-weight: 600; }}
  .table-wrap table {{ border-collapse: collapse; width: 100%; font-size: 13px; }}
  .table-wrap th, .table-wrap td {{ border: 1px solid #94a3b8; padding: 5px 8px; text-align: left; vertical-align: top; }}
  .table-wrap th {{ background: #f1f5f9; }}
  ul.alerts {{ margin: 8px 0 0; padding-left: 20px; font-size: 13px; }}
</style>
</head>
<body>
  <div class="summary">
    <h1>Review: {html.escape(so_hieu)} <span class="status {status_cls}">{report.status}</span></h1>
    <div><strong>Văn bản:</strong> {html.escape(str((fm or {}).get('ten_van_ban', '')))}</div>
    <div class="metrics">
      <div class="metric">Nguồn: <strong>{html.escape(str(report.metrics.get('source_type', 'N/A')))}</strong></div>
      <div class="metric">Số Điều: <strong>{report.metrics.get('md_article_count', 0)}</strong></div>
      <div class="metric">Số bảng nội dung: <strong>{report.metrics.get('md_table_count', 0)}</strong></div>
      <div class="metric">Bảo toàn nội dung: <strong>{pres_display}</strong></div>
      <div class="metric">Token/Điều (min/med/max): <strong>{tok.get('min', 0)} / {tok.get('median', 0)} / {tok.get('max', 0)}</strong></div>
      <div class="metric">FAIL: <strong>{len(report.failures)}</strong> | WARN: <strong>{len(report.warnings)}</strong></div>
    </div>
    {f'<h3>Failures</h3><ul class="alerts">{fail_items}</ul>' if fail_items else ''}
    {f'<h3>Warnings</h3><ul class="alerts">{warn_items}</ul>' if warn_items else ''}
  </div>

  <h2>Mẫu {len(sampled_nums)} Điều (ngẫu nhiên / toàn bộ)</h2>
  {"".join(article_cards) if article_cards else "<p>Không có Điều nào.</p>"}

  <h2>Toàn bộ Bảng nội dung ({len(table_cards)})</h2>
  {"".join(table_cards) if table_cards else "<p>Không có bảng nội dung nào.</p>"}

  {fn_section}
  {app_section}
</body>
</html>
"""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(html_doc, encoding="utf-8")
    return out_path


def cmd_review(args: argparse.Namespace) -> int:
    slug = so_hieu_to_slug(args.so_hieu)
    norm_dir = Path(args.normalized_dir)
    md_path = norm_dir / f"{slug}.md"
    if not md_path.exists():
        matches = [p for p in norm_dir.glob("*.md") if p.stem.lower() == slug.lower()]
        if matches:
            md_path = matches[0]
        else:
            print(f"ERROR: Normalized markdown not found for '{args.so_hieu}' in {norm_dir}", file=sys.stderr)
            return 1

    meta_entries: list[dict[str, Any]] = []
    if args.meta and Path(args.meta).exists():
        meta_entries = load_metadata_entries(args.meta)

    raw_dir = Path(args.raw_dir) if args.raw_dir else None
    source_path, _ = find_source_for_so_hieu(args.so_hieu, raw_dir, meta_entries)
    meta_entry = _find_meta_entry_for_so_hieu(args.so_hieu, meta_entries)
    allowed_gaps = meta_entry.get("allowed_article_gaps") if meta_entry else None

    out_path = Path(args.out) if args.out else Path(args.report_dir) / f"{slug}.review.html"
    generated = generate_review_html(
        so_hieu=args.so_hieu,
        md_path=md_path,
        docx_path=source_path,
        out_path=out_path,
        sample_size=args.sample,
        seed=args.seed,
        max_tokens=args.max_tokens,
        chars_per_token=args.chars_per_token,
        allowed_article_gaps=allowed_gaps,
    )
    print(f"[OK] Generated review HTML: {generated}")
    return 0


def _inject_dev_only_frontmatter(md_text: str, reasons: list[str]) -> str:
    """Add dev_only: true and dev_only_ly_do to YAML frontmatter without altering Markdown body."""
    fm, body, err = parse_frontmatter(md_text)
    if err or fm is None:
        raise ValueError(f"Cannot inject dev_only frontmatter: {err}")

    updated_fm: dict[str, Any] = {}
    for k, v in fm.items():
        if isinstance(v, datetime.datetime):
            updated_fm[k] = v.date().isoformat()
        elif isinstance(v, datetime.date):
            updated_fm[k] = v.isoformat()
        else:
            updated_fm[k] = v
    updated_fm["dev_only"] = True
    updated_fm["dev_only_ly_do"] = list(reasons)

    dumped = yaml.safe_dump(
        updated_fm,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=1000,
    ).strip()
    trailing = "\n" if md_text.endswith("\n") else ""
    return f"---\n{dumped}\n---\n{body}{trailing}"


def cmd_promote(args: argparse.Namespace) -> int:
    slug = so_hieu_to_slug(args.so_hieu)
    if args.from_file:
        src_md = Path(args.from_file)
    else:
        draft_dir = Path(args.draft_dir)
        src_md = draft_dir / f"{slug}.md"
        if not src_md.exists() and draft_dir.exists():
            matches = [p for p in draft_dir.glob("*.md") if p.stem.lower() == slug.lower()]
            if matches:
                src_md = matches[0]

    if not src_md.exists():
        print(
            f"ERROR: Draft markdown not found for '{args.so_hieu}' (checked {src_md}). "
            f"Use --draft-dir or --from to specify source.",
            file=sys.stderr,
        )
        return 1

    meta_entries: list[dict[str, Any]] = []
    if args.meta and Path(args.meta).exists():
        meta_entries = load_metadata_entries(args.meta)

    md_text = src_md.read_text(encoding="utf-8")
    fm, _, _ = parse_frontmatter(md_text)
    doc_so_hieu = str(fm.get("so_hieu", args.so_hieu)).strip() if isinstance(fm, dict) else args.so_hieu
    doc_slug = so_hieu_to_slug(doc_so_hieu)

    raw_dir = Path(args.raw_dir) if args.raw_dir else None
    source_path, priority_note = find_source_for_so_hieu(doc_so_hieu, raw_dir, meta_entries)
    meta_entry = _find_meta_entry_for_so_hieu(doc_so_hieu, meta_entries)
    allowed_gaps = meta_entry.get("allowed_article_gaps") if meta_entry else None
    exclude_pages = getattr(args, "exclude_pages", None) or (
        meta_entry.get("exclude_pages") if meta_entry else None
    )

    report = validate_markdown(
        src_md,
        source_path=source_path,
        max_tokens=args.max_tokens,
        chars_per_token=args.chars_per_token,
        allowed_article_gaps=allowed_gaps,
        exclude_pages=exclude_pages,
    )
    if priority_note:
        report.metrics["source_priority_note"] = priority_note

    report_dir = Path(args.report_dir)
    report_path = report.save_json(report_dir / f"{doc_slug}.json")

    if not args.dev:
        if report.failures:
            print(
                f"[REJECTED] Cannot promote '{doc_so_hieu}' to {args.out_dir}: "
                f"{len(report.failures)} FAIL(s) (report={report_path})",
                file=sys.stderr,
            )
            for f in report.failures:
                print(f"  [FAIL] {f['name']}: {f['message']}", file=sys.stderr)
            return 1

        out_dir = Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        dest = out_dir / f"{doc_slug}.md"
        if src_md.resolve() != dest.resolve():
            shutil.copy2(src_md, dest)
        print(
            f"[PROMOTED] {src_md} -> {dest} "
            f"(so_hieu={doc_so_hieu}, fails=0, warns={len(report.warnings)}, report={report_path})"
        )
        return 0

    # --dev promotion: allowed ONLY when all FAILs belong to pdf_quality_check / garbled_ocr_page
    disallowed = [f for f in report.failures if not is_dev_only_allowed_failure(f)]
    if disallowed:
        print(
            f"[REJECTED] Cannot promote '{doc_so_hieu}' with --dev: "
            f"{len(disallowed)} blocking FAIL(s) outside pdf_quality_check/garbled_ocr_page (report={report_path})",
            file=sys.stderr,
        )
        for f in report.failures:
            tag = "ALLOWED_DEV" if is_dev_only_allowed_failure(f) else "BLOCKING"
            print(f"  [FAIL:{tag}] {f['name']}: {f['message']}", file=sys.stderr)
        return 1

    reasons = [f"{f['name']}: {f['message']}" for f in report.failures]
    dev_md = _inject_dev_only_frontmatter(md_text, reasons)
    dev_out_dir = Path(args.dev_out_dir)
    dev_out_dir.mkdir(parents=True, exist_ok=True)
    dest = dev_out_dir / f"{doc_slug}.md"
    dest.write_text(dev_md, encoding="utf-8")
    print(
        f"[PROMOTED:DEV] {src_md} -> {dest} "
        f"(so_hieu={doc_so_hieu}, dev_only=true, dev_fails={len(report.failures)}, warns={len(report.warnings)}, report={report_path})"
    )
    for r in reasons:
        print(f"  [DEV_ONLY_LY_DO] {r}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="legalmd",
        description="Pipeline chuyển văn bản pháp luật Việt Nam (.docx/.pdf -> Markdown chuẩn RAG)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # probe
    p_probe = sub.add_parser("probe", help="Inspect PDF quality, text layer, fonts, and outline (NO conversion)")
    p_probe.add_argument("file", help="Path to PDF file")
    p_probe.add_argument("--scan-threshold", type=int, default=50, help="Min non-ws chars/page before suspected scan (default: 50)")
    p_probe.add_argument("--json", action="store_true", help="Output probe report as JSON")
    p_probe.set_defaults(func=cmd_probe)

    # convert
    p_conv = sub.add_parser("convert", help="Convert .docx/.pdf file(s) to structured Markdown")
    p_conv.add_argument("files", nargs="+", help="Input .docx or .pdf file path(s)")
    p_conv.add_argument("--meta", required=True, help="Path to metadata/documents.yaml")
    p_conv.add_argument("--out", required=True, help="Output directory (e.g. data/normalized/)")
    p_conv.add_argument("--so-hieu", default=None, help="Explicit so_hieu override for single file")
    p_conv.add_argument("--max-tokens", type=int, default=1100, help="Token threshold for splitting long Điều (default: 1100; ~1450 real tokens on long/table chunks)")
    p_conv.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate (default: 3.5)")
    p_conv.add_argument("--max-table-rows", type=int, default=30, help="Max data rows per table chunk (default: 30)")
    p_conv.add_argument("--exclude-pages", default=None, help="Explicit 1-based PDF page ranges to exclude (e.g. '196-201')")
    p_conv.set_defaults(func=cmd_convert)

    # validate
    p_val = sub.add_parser("validate", help="Validate normalized Markdown file(s) and write JSON reports")
    p_val.add_argument("path", help="Normalized .md file or directory (e.g. data/normalized/)")
    p_val.add_argument("--raw-dir", default="data/raw", help="Directory containing source .docx/.pdf files")
    p_val.add_argument("--report-dir", default="data/reports", help="Directory to write JSON validation reports")
    p_val.add_argument("--meta", default="metadata/documents.yaml", help="Optional metadata YAML for file_nguon & allowed_article_gaps")
    p_val.add_argument("--max-tokens", type=int, default=1100, help="Token threshold for WARN check (default: 1100)")
    p_val.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate")
    p_val.add_argument("--exclude-pages", default=None, help="Explicit 1-based PDF page ranges to exclude (e.g. '196-201')")
    p_val.set_defaults(func=cmd_validate)

    # review
    p_rev = sub.add_parser("review", help="Generate side-by-side HTML review (10 random Điều + all tables + PDF page images)")
    p_rev.add_argument("so_hieu", help="Document number (e.g. 'TEST/0000/NĐ-CP' or '95/2025/QH15') or slug")
    p_rev.add_argument("--normalized-dir", default="data/normalized", help="Directory containing normalized .md files")
    p_rev.add_argument("--raw-dir", default="data/raw", help="Directory containing source .docx/.pdf files")
    p_rev.add_argument("--report-dir", default="data/reports", help="Directory to write review HTML")
    p_rev.add_argument("--meta", default="metadata/documents.yaml", help="Optional metadata YAML")
    p_rev.add_argument("--sample", type=int, default=10, help="Number of random Điều to sample (default: 10)")
    p_rev.add_argument("--seed", type=int, default=None, help="Random seed for reproducible sampling")
    p_rev.add_argument("--out", default=None, help="Explicit output HTML file path")
    p_rev.add_argument("--max-tokens", type=int, default=1100, help="Token threshold (default: 1100)")
    p_rev.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate")
    p_rev.set_defaults(func=cmd_review)

    # promote
    p_prom = sub.add_parser(
        "promote",
        help="Validate and promote a draft .md to data/normalized/ (or data/dev_normalized/ with --dev)",
    )
    p_prom.add_argument("so_hieu", help="Document number (e.g. '95/2025/QH15') or slug")
    p_prom.add_argument(
        "--dev",
        action="store_true",
        help="Allow promotion to data/dev_normalized/ with dev_only: true when ONLY pdf_quality_check/garbled_ocr_page FAILs remain",
    )
    p_prom.add_argument(
        "--draft-dir",
        default="data/reports/draft_normalized",
        help="Directory containing converted draft .md files (default: data/reports/draft_normalized)",
    )
    p_prom.add_argument(
        "--from",
        dest="from_file",
        default=None,
        help="Explicit path to source draft .md file (overrides --draft-dir)",
    )
    p_prom.add_argument(
        "--out-dir",
        default="data/normalized",
        help="Target directory for clean promoted .md files (default: data/normalized)",
    )
    p_prom.add_argument(
        "--dev-out-dir",
        default="data/dev_normalized",
        help="Target directory for --dev promoted .md files (default: data/dev_normalized)",
    )
    p_prom.add_argument("--raw-dir", default="data/raw", help="Directory containing source .docx/.pdf files")
    p_prom.add_argument("--report-dir", default="data/reports", help="Directory to write JSON validation report")
    p_prom.add_argument("--meta", default="metadata/documents.yaml", help="Path to metadata/documents.yaml")
    p_prom.add_argument("--max-tokens", type=int, default=1100, help="Token threshold (default: 1100)")
    p_prom.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate")
    p_prom.add_argument("--exclude-pages", default=None, help="Explicit 1-based PDF page ranges to exclude (e.g. '196-201')")
    p_prom.set_defaults(func=cmd_promote)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
