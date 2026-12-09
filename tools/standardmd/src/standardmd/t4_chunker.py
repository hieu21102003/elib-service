"""T4: Clause-aware standards chunker (no PDF re-read, 1600 estimated-token limit)."""

from __future__ import annotations

import math
import re
from typing import Any

from standardmd import SCHEMA_VERSION
from standardmd.t2_extract import _rows_to_markdown

MAX_ESTIMATED_TOKENS = 1600
TOKEN_ALPHA_CHARS_PER_TOKEN = 2.2
TOKEN_DIGIT_WEIGHT = 1.0
TOKEN_SYMBOL_WEIGHT = 1.0
TOKEN_WHITESPACE_WEIGHT = 0.4
TOKEN_SAFETY_MARGIN = 1.1
TOKEN_ESTIMATION_RULE = "ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace))"

_SUBITEM_RE = re.compile(r"^(?:[a-zđ]\)|\-|\u2022|\d+\))\s+", re.IGNORECASE)
_CONDITION_LEAD_RE = re.compile(
    r"^(?:Khi\b|Nếu\b|Trong trường hợp\b|Trừ khi\b|Với điều kiện\b|Where\b|If\b|Unless\b|Provided that\b|When\b)",
    re.IGNORECASE,
)
_TERM_ITEM_RE = re.compile(
    r"^(?:[1-9]\d*|[A-Z])(?:\.\d+){1,4}(?:$|\s+(?!(?:mm|cm|m|km|kg|g|mg|s|ms|min|h|Hz|kHz|MHz|kN|N|Pa|kPa|MPa|GPa|V|kV|A|mA|W|kW|J|kJ|K|dB|°C|%|lần|ngày|giờ|phút|giây)\b)[A-ZÀ-ỸĐ])"
)


def estimate_tokens(heading_path: str, content: str) -> int:
    """Weighted token estimate over `heading_path + content`.

    Bảng dày chữ số/ký hiệu (kể cả dấu `|` markdown) tokenize nặng hơn hẳn
    văn bản thường: ba chunk bảng pilot có token thật 2217/2071/2165 trong khi
    công thức chars/2.2 cũ ước lượng 2032/1655/1468. Đếm có trọng số theo
    loại ký tự (chữ cái /2.2, chữ số và ký hiệu 1.0/ký tự, khoảng trắng
    0.4/ký tự, biên an toàn 1.1) cho ước lượng 2561/2375/2321 trên đúng ba
    chunk đó — đều trên token thật — trong khi văn bản thường chỉ tăng ~5%.
    """
    text = f"{heading_path}\n{content}" if heading_path else content
    alpha = digits = symbols = whitespace = 0
    for ch in text:
        if ch.isalpha():
            alpha += 1
        elif ch.isdigit():
            digits += 1
        elif ch.isspace():
            whitespace += 1
        else:
            symbols += 1
    weighted = (
        alpha / TOKEN_ALPHA_CHARS_PER_TOKEN
        + digits * TOKEN_DIGIT_WEIGHT
        + symbols * TOKEN_SYMBOL_WEIGHT
        + whitespace * TOKEN_WHITESPACE_WEIGHT
    )
    return math.ceil(weighted * TOKEN_SAFETY_MARGIN)


def _split_oversized_paragraphs(
    heading_path: str,
    paragraphs: list[str],
    max_tokens: int = MAX_ESTIMATED_TOKENS,
) -> list[tuple[str, list[str]]]:
    """Split oversized clause content along paragraph/sub-item boundaries without dropping conditions."""
    chunks_out: list[tuple[str, list[str]]] = []
    buf: list[str] = []

    def flush() -> None:
        nonlocal buf
        if not buf:
            return
        joined = "\n".join(buf).strip()
        flags: list[str] = []
        if estimate_tokens(heading_path, joined) > max_tokens:
            flags.append("exceeds_token_limit")
        chunks_out.append((joined, flags))
        buf = []

    i = 0
    while i < len(paragraphs):
        para = paragraphs[i].strip()
        if not para:
            i += 1
            continue

        # Giữ đoạn điều kiện áp dụng gắn với đoạn liền trước hoặc ngay sau nó để không cắt dở
        if _CONDITION_LEAD_RE.match(para) and buf:
            candidate = "\n".join(buf + [para])
            if estimate_tokens(heading_path, candidate) <= max_tokens:
                buf.append(para)
                i += 1
                continue

        candidate = "\n".join(buf + [para]) if buf else para
        if estimate_tokens(heading_path, candidate) <= max_tokens:
            buf.append(para)
            i += 1
            continue

        if buf:
            flush()
            # Sau khi flush, thử lại chính `para` vào buffer mới
            if estimate_tokens(heading_path, para) <= max_tokens:
                buf.append(para)
                i += 1
                continue

        # Bản thân một đơn vị duy nhất vượt trần 1600 token -> không cắt lặng, giữ nguyên kèm cờ báo lỗi
        chunks_out.append((para, ["exceeds_token_limit", "indivisible_oversized_unit"]))
        i += 1

    flush()
    return chunks_out


def _split_oversized_table_rows(
    heading_path: str,
    title_line: str | None,
    rows: list[list[str]],
    row_pages: list[int] | None,
    notes: list[str],
    fallback_page_start: int,
    fallback_page_end: int,
    max_tokens: int = MAX_ESTIMATED_TOKENS,
) -> list[tuple[str, int, int, list[str]]]:
    """Split an oversized Markdown table along row boundaries, repeating table title and header row."""
    header_row = rows[0]
    body_rows = rows[1:]
    has_row_pages = isinstance(row_pages, list) and len(row_pages) == len(rows)
    body_pages = [int(p) for p in row_pages[1:]] if has_row_pages else [fallback_page_start] * len(body_rows)

    def format_part(part_rows: list[list[str]], extra_notes: list[str] | None = None) -> str:
        pieces: list[str] = []
        if title_line:
            pieces.append(title_line)
        pieces.append(_rows_to_markdown([header_row, *part_rows]))
        if extra_notes:
            pieces.extend(extra_notes)
        return "\n".join(pieces).strip()

    packed: list[tuple[list[list[str]], int, int]] = []
    curr_rows: list[list[str]] = []
    curr_pages: list[int] = []

    for r, pg in zip(body_rows, body_pages):
        cand_rows = curr_rows + [r]
        if curr_rows and estimate_tokens(heading_path, format_part(cand_rows)) > max_tokens:
            p_s = min(curr_pages) if has_row_pages else fallback_page_start
            p_e = max(curr_pages) if has_row_pages else fallback_page_end
            packed.append((curr_rows, p_s, p_e))
            curr_rows = [r]
            curr_pages = [pg]
        else:
            curr_rows = cand_rows
            curr_pages.append(pg)

    if curr_rows:
        p_s = min(curr_pages) if has_row_pages else fallback_page_start
        p_e = max(curr_pages) if has_row_pages else fallback_page_end
        packed.append((curr_rows, p_s, p_e))

    out: list[tuple[str, int, int, list[str]]] = []
    clean_notes = [str(n) for n in notes if str(n).strip()]

    for idx, (p_rows, p_s, p_e) in enumerate(packed):
        is_last = idx == len(packed) - 1
        if is_last and clean_notes:
            with_notes = format_part(p_rows, clean_notes)
            if estimate_tokens(heading_path, with_notes) <= max_tokens:
                txt = with_notes
                clean_notes = []
            else:
                txt = format_part(p_rows)
        else:
            txt = format_part(p_rows)

        part_flags = ["split_table_rows"]
        if estimate_tokens(heading_path, txt) > max_tokens:
            part_flags.extend(["exceeds_token_limit", "indivisible_oversized_unit"])
        out.append((txt, p_s, p_e, part_flags))

    if clean_notes:
        note_body = "\n".join(([title_line] if title_line else []) + clean_notes).strip()
        last_page = out[-1][2] if out else fallback_page_end
        note_flags = ["split_table_rows"]
        if estimate_tokens(heading_path, note_body) > max_tokens:
            note_flags.append("exceeds_token_limit")
        out.append((note_body, last_page, last_page, note_flags))

    return out


def build_t4_chunks(t2_data: dict[str, Any], t3_data: dict[str, Any]) -> dict[str, Any]:
    """Chunk standard sections, tables, formulas and figures solely from t2-raw.json + t3-structure.json."""
    pages = t2_data.get("pages", [])
    sections = t3_data.get("sections", [])
    sec_by_key = {s["section_key"]: s for s in sections}
    line_sec_map = {
        (int(m["pdf_page_index"]), int(m["line_index"])): (m["section_key"], bool(m.get("is_heading", False)))
        for m in t3_data.get("line_section_map", [])
    }
    toc_pages = set(t3_data.get("toc_reconciliation", {}).get("toc_page_indices", []))

    # Gom dòng văn bản (ngoài bảng/công thức/hình) theo section_key (hoặc preamble nếu trước mục đầu tiên)
    lines_by_section: dict[str, list[tuple[int, str | None, dict[str, Any], bool]]] = {}
    preamble_lines: list[tuple[int, str | None, dict[str, Any], bool]] = []

    for p in pages:
        p_idx = int(p["pdf_page_index"])
        if p_idx in toc_pages:
            continue
        p_label = p.get("printed_page_label")
        for ln in p.get("body_lines", []):
            if ln.get("in_table") or ln.get("artifact_key"):
                continue
            l_idx = int(ln["line_index"])
            mapped = line_sec_map.get((p_idx, l_idx))
            sec_key = mapped[0] if mapped else None
            is_heading = mapped[1] if mapped else False
            item = (p_idx, p_label, ln, is_heading)
            if sec_key and sec_key in sec_by_key:
                lines_by_section.setdefault(sec_key, []).append(item)
            else:
                preamble_lines.append(item)

    chunks: list[dict[str, Any]] = []

    def append_chunk(
        *,
        section_key: str | None,
        chunk_type: str,
        section_role: str,
        heading_path: str,
        content: str,
        pdf_page_start: int,
        pdf_page_end: int,
        printed_page_label: str | None,
        bbox: list[float] | None,
        confidence: float | None,
        flags: list[str],
        artifact_key: str | None = None,
    ) -> None:
        cleaned = content.strip()
        if not cleaned:
            return
        pos = len(chunks)
        tok = estimate_tokens(heading_path, cleaned)
        out_flags = list(flags)
        if tok > MAX_ESTIMATED_TOKENS and "exceeds_token_limit" not in out_flags:
            out_flags.append("exceeds_token_limit")
        if tok < 12 and "short_standalone" not in out_flags:
            out_flags.append("short_standalone")

        key_sec = section_key or "preamble"
        chunk_key = f"c:{pos:04d}:{key_sec}:{chunk_type}"
        chunks.append(
            {
                "chunk_key": chunk_key,
                "section_key": section_key,
                "position": pos,
                "chunk_type": chunk_type,
                "section_role": section_role,
                "heading_path": heading_path,
                "content": cleaned,
                "token_count": tok,
                "pdf_page_start": pdf_page_start,
                "pdf_page_end": pdf_page_end,
                "printed_page_label": printed_page_label,
                "bbox": bbox,
                "extraction_confidence": confidence,
                "flags": out_flags,
                "artifact_key": artifact_key,
            }
        )

    def emit_text_lines(
        sec: dict[str, Any] | None,
        sec_lines: list[tuple[int, str | None, dict[str, Any], bool]],
    ) -> None:
        if not sec_lines:
            return
        body_only = [item for item in sec_lines if not item[3]]
        effective_lines = body_only if body_only else sec_lines
        heading_path = sec["heading_path"] if sec else "Thông tin chung"
        sec_key = sec["section_key"] if sec else None
        role = sec["section_role"] if sec else "other"

        # Ghép các dòng thành đoạn theo khoảng cách, sub-item (a), b), -) hoặc mục thuật ngữ đánh số (3.4, 3.10)
        paragraphs: list[str] = []
        curr_para: list[str] = []
        prev_bottom: float | None = None
        prev_page: int | None = None
        for p_idx, _, ln, _ in effective_lines:
            txt = ln["text"].strip()
            if not txt:
                continue
            gap = (ln["bbox"][1] - prev_bottom) if (prev_bottom is not None and prev_page == p_idx) else 0.0
            if curr_para and (
                _SUBITEM_RE.match(txt)
                or _CONDITION_LEAD_RE.match(txt)
                or _TERM_ITEM_RE.match(txt)
                or gap > 12.0
            ):
                paragraphs.append(" ".join(curr_para))
                curr_para = [txt]
            else:
                curr_para.append(txt)
            prev_bottom = ln["bbox"][3]
            prev_page = p_idx
        if curr_para:
            paragraphs.append(" ".join(curr_para))

        p_start = min(item[0] for item in effective_lines)
        p_end = max(item[0] for item in effective_lines)
        p_lbl = next((item[1] for item in effective_lines if item[1] is not None), None)
        merged_bbox = [
            round(min(item[2]["bbox"][0] for item in effective_lines), 2),
            round(min(item[2]["bbox"][1] for item in effective_lines), 2),
            round(max(item[2]["bbox"][2] for item in effective_lines), 2),
            round(max(item[2]["bbox"][3] for item in effective_lines), 2),
        ]

        full_text = "\n".join(paragraphs).strip()
        if estimate_tokens(heading_path, full_text) <= MAX_ESTIMATED_TOKENS:
            append_chunk(
                section_key=sec_key,
                chunk_type="text",
                section_role=role,
                heading_path=heading_path,
                content=full_text,
                pdf_page_start=p_start,
                pdf_page_end=p_end,
                printed_page_label=p_lbl,
                bbox=merged_bbox,
                confidence=0.95,
                flags=[],
            )
        else:
            split_parts = _split_oversized_paragraphs(heading_path, paragraphs, MAX_ESTIMATED_TOKENS)
            for idx_part, (part_txt, part_flags) in enumerate(split_parts):
                append_chunk(
                    section_key=sec_key,
                    chunk_type="text",
                    section_role=role,
                    heading_path=heading_path,
                    content=part_txt,
                    pdf_page_start=p_start,
                    pdf_page_end=p_end,
                    printed_page_label=p_lbl,
                    bbox=merged_bbox,
                    confidence=0.95,
                    flags=["split_clause_subpart", *part_flags] if idx_part >= 0 else part_flags,
                )

    if preamble_lines:
        emit_text_lines(None, preamble_lines)

    for sec in sections:
        emit_text_lines(sec, lines_by_section.get(sec["section_key"], []))

    def section_for_page(page_num: int) -> dict[str, Any] | None:
        for s in reversed(sections):
            if int(s["pdf_page_start"]) <= page_num <= int(s["pdf_page_end"]):
                return s
        return sections[0] if sections else None

    printed_label_by_page: dict[int, str | None] = {
        int(p["pdf_page_index"]): p.get("printed_page_label") for p in pages
    }

    # Bảng: luôn đi kèm tiêu đề/caption và chú thích; nếu vượt trần token thì tách theo hàng
    for tb in t2_data.get("tables", []):
        title_line = str(tb["caption"]) if tb.get("caption") else (str(tb["label"]) if tb.get("label") else None)
        parts: list[str] = []
        if title_line:
            parts.append(title_line)
        if tb.get("representation"):
            parts.append(str(tb["representation"]))
        if tb.get("notes"):
            parts.extend(str(n) for n in tb["notes"])
        content = "\n".join(parts).strip()
        flags = ["multipage_table"] if tb.get("is_multipage") else []
        if tb.get("extraction_method") == "borderless_text":
            flags.append("borderless_table")

        tb_rows = tb.get("rows") or []
        tb_page_start = int(tb["pdf_page_start"])
        tb_page_end = int(tb["pdf_page_end"])
        sec = section_for_page(tb_page_start)
        heading_path = sec["heading_path"] if sec else "Bảng"

        if estimate_tokens(heading_path, content) <= MAX_ESTIMATED_TOKENS or len(tb_rows) < 2:
            append_chunk(
                section_key=sec["section_key"] if sec else None,
                chunk_type="table",
                section_role=sec["section_role"] if sec else "main",
                heading_path=heading_path,
                content=content,
                pdf_page_start=tb_page_start,
                pdf_page_end=tb_page_end,
                printed_page_label=tb.get("printed_page_label"),
                bbox=tb.get("bbox"),
                confidence=tb.get("extraction_confidence"),
                flags=flags,
                artifact_key=tb["artifact_key"],
            )
        else:
            split_tables = _split_oversized_table_rows(
                heading_path=heading_path,
                title_line=title_line,
                rows=tb_rows,
                row_pages=tb.get("row_pages"),
                notes=tb.get("notes") or [],
                fallback_page_start=tb_page_start,
                fallback_page_end=tb_page_end,
                max_tokens=MAX_ESTIMATED_TOKENS,
            )
            for part_txt, part_p_start, part_p_end, part_flags in split_tables:
                part_sec = section_for_page(part_p_start) or sec
                part_hp = part_sec["heading_path"] if part_sec else heading_path
                append_chunk(
                    section_key=part_sec["section_key"] if part_sec else None,
                    chunk_type="table",
                    section_role=part_sec["section_role"] if part_sec else "main",
                    heading_path=part_hp,
                    content=part_txt,
                    pdf_page_start=part_p_start,
                    pdf_page_end=part_p_end,
                    printed_page_label=printed_label_by_page.get(part_p_start, tb.get("printed_page_label")),
                    bbox=tb.get("bbox"),
                    confidence=tb.get("extraction_confidence"),
                    flags=[*flags, *part_flags],
                    artifact_key=tb["artifact_key"],
                )

    # Công thức: giữ ngữ cảnh tối thiểu và tham chiếu ảnh gốc nếu cần
    for fm in t2_data.get("formulas", []):
        sec = section_for_page(int(fm["pdf_page_start"]))
        parts = []
        if fm.get("context_text"):
            parts.append(str(fm["context_text"]))
        if fm.get("representation"):
            parts.append(str(fm["representation"]))
        elif fm.get("crop_image_ref"):
            parts.append(f"[Công thức dùng ảnh gốc: {fm['crop_image_ref']}]")
        content = "\n".join(parts).strip()
        flags = ["formula_use_original_image"] if fm.get("use_original_image") else []
        append_chunk(
            section_key=sec["section_key"] if sec else None,
            chunk_type="formula",
            section_role=sec["section_role"] if sec else "main",
            heading_path=sec["heading_path"] if sec else "Công thức",
            content=content,
            pdf_page_start=int(fm["pdf_page_start"]),
            pdf_page_end=int(fm["pdf_page_end"]),
            printed_page_label=fm.get("printed_page_label"),
            bbox=fm.get("bbox"),
            confidence=fm.get("extraction_confidence"),
            flags=flags,
            artifact_key=fm["artifact_key"],
        )

    # Chú thích hình
    for fg in t2_data.get("figures", []):
        sec = section_for_page(int(fg["pdf_page_start"]))
        append_chunk(
            section_key=sec["section_key"] if sec else None,
            chunk_type="figure_caption",
            section_role=sec["section_role"] if sec else "main",
            heading_path=sec["heading_path"] if sec else "Hình",
            content=str(fg["caption"]),
            pdf_page_start=int(fg["pdf_page_start"]),
            pdf_page_end=int(fg["pdf_page_end"]),
            printed_page_label=fg.get("printed_page_label"),
            bbox=fg.get("bbox"),
            confidence=0.9,
            flags=[],
            artifact_key=fg["artifact_key"],
        )

    return {
        "schema_version": SCHEMA_VERSION,
        "token_estimation_rule": TOKEN_ESTIMATION_RULE,
        "max_estimated_tokens": MAX_ESTIMATED_TOKENS,
        "chunk_count": len(chunks),
        "chunks": chunks,
    }
