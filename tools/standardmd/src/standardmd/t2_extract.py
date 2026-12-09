"""T2: Immutable raw extraction (lines with bbox/font/two-column, header/footer/watermark removal, tables, formulas, figures)."""

from __future__ import annotations

import io
import re
from collections import Counter
from pathlib import Path
from typing import Any

import pdfplumber
import pypdfium2 as pdfium
from PIL import Image

from standardmd import SCHEMA_VERSION
from standardmd.io_utils import atomic_write_bytes

RE_TABLE_CAPTION = re.compile(r"^(?:Bảng|Table)\s+([A-Z]?\d+(?:\.\d+)*)\b(.*)$", re.IGNORECASE)
RE_TABLE_CONT = re.compile(r"\((?:tiếp theo|tiếp|continued)\)", re.IGNORECASE)
RE_TABLE_NOTE = re.compile(r"^(?:CHÚ THÍCH|NOTE|GHI CHÚ)\b", re.IGNORECASE)
RE_FIGURE_CAPTION = re.compile(r"^(?:Hình|Figure|Fig\.)\s+([A-Z]?\d+(?:\.\d+)*)\b(.*)$", re.IGNORECASE)
RE_FORMULA_NUM = re.compile(r"\(([A-Z]?\d+(?:\.\d+)?)\)\s*$")
RE_MATH_CHARS = re.compile(r"[=∑∫√≤≥≠±×÷Δαβγδσλπμ∞∂∇]")
RE_CID_OR_BAD = re.compile(r"\(cid:\d+\)|\ufffd")
RE_WATERMARK_TEXT = re.compile(
    r"(?:WATERMARK|CONFIDENTIAL|DO NOT COPY|BẢN NHÁP|KHÔNG SAO CHÉP|DỰ THẢO|DRAFT)",
    re.IGNORECASE,
)


def _normalize_margin_key(text: str) -> str:
    s = re.sub(r"\d+", "#", text.strip().lower())
    return re.sub(r"\s+", " ", s)


def _bbox_intersects(a: tuple[float, float, float, float], b: tuple[float, float, float, float], pad: float = 1.5) -> bool:
    return not (a[2] < b[0] - pad or a[0] > b[2] + pad or a[3] < b[1] - pad or a[1] > b[3] + pad)


def _extract_raw_lines(page: pdfplumber.page.Page) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract ordered visual lines with font metadata and separate rotated/diagonal watermarks."""
    words = page.extract_words(extra_attrs=["fontname", "size", "upright"]) or []
    watermarks: list[dict[str, Any]] = []
    normal_words: list[dict[str, Any]] = []

    for w in words:
        text = str(w.get("text", "")).strip()
        if not text:
            continue
        is_upright = w.get("upright", True)
        font_size = float(w.get("size") or 0.0)
        if is_upright is False or (font_size >= 28.0 and RE_WATERMARK_TEXT.search(text)):
            watermarks.append(
                {
                    "text": text,
                    "bbox": [round(float(w["x0"]), 2), round(float(w["top"]), 2), round(float(w["x1"]), 2), round(float(w["bottom"]), 2)],
                    "font_name": str(w.get("fontname") or ""),
                    "font_size": round(font_size, 2),
                }
            )
        else:
            normal_words.append(w)

    # Nhóm word thành dòng dựa theo trục top (lệch <= 3.5pt)
    lines_words: list[list[dict[str, Any]]] = []
    for w in sorted(normal_words, key=lambda x: (round(float(x["top"]) / 3.5), float(x["x0"]))):
        if not lines_words or abs(float(w["top"]) - float(lines_words[-1][0]["top"])) > 3.5:
            lines_words.append([w])
        else:
            lines_words[-1].append(w)

    lines: list[dict[str, Any]] = []
    for lw in lines_words:
        lw_sorted = sorted(lw, key=lambda x: float(x["x0"]))
        text = " ".join(str(w["text"]) for w in lw_sorted).strip()
        if not text:
            continue
        if RE_WATERMARK_TEXT.search(text) and float(lw_sorted[0].get("size") or 0) >= 24.0:
            watermarks.append(
                {
                    "text": text,
                    "bbox": [
                        round(min(float(w["x0"]) for w in lw_sorted), 2),
                        round(min(float(w["top"]) for w in lw_sorted), 2),
                        round(max(float(w["x1"]) for w in lw_sorted), 2),
                        round(max(float(w["bottom"]) for w in lw_sorted), 2),
                    ],
                    "font_name": str(lw_sorted[0].get("fontname") or ""),
                    "font_size": round(float(lw_sorted[0].get("size") or 0), 2),
                }
            )
            continue

        font_names = [str(w.get("fontname") or "") for w in lw_sorted]
        dominant_font = Counter(font_names).most_common(1)[0][0]
        sizes = [float(w.get("size") or 0.0) for w in lw_sorted if w.get("size") is not None]
        avg_size = round(sum(sizes) / len(sizes), 2) if sizes else 0.0
        is_bold = bool(re.search(r"(?:bold|black|heavy|semibold|\-bd\b|,bold)", dominant_font, re.IGNORECASE))
        lines.append(
            {
                "text": text,
                "bbox": [
                    round(min(float(w["x0"]) for w in lw_sorted), 2),
                    round(min(float(w["top"]) for w in lw_sorted), 2),
                    round(max(float(w["x1"]) for w in lw_sorted), 2),
                    round(max(float(w["bottom"]) for w in lw_sorted), 2),
                ],
                "font_name": dominant_font,
                "font_size": avg_size,
                "is_bold": is_bold,
                "words": lw_sorted,
            }
        )

    return lines, watermarks


def _split_line_at_gutter(ln: dict[str, Any], gutter_x: float) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """If words on `ln` fall cleanly on both sides of `gutter_x` with a wide horizontal gap, split into left/right lines."""
    words = ln.get("words") or []
    left_w = [w for w in words if float(w["x1"]) <= gutter_x - 4.0]
    right_w = [w for w in words if float(w["x0"]) >= gutter_x + 4.0]
    mid_w = [w for w in words if float(w["x1"]) > gutter_x - 4.0 and float(w["x0"]) < gutter_x + 4.0]
    if not left_w or not right_w or mid_w:
        return None
    gap = float(min(float(w["x0"]) for w in right_w)) - float(max(float(w["x1"]) for w in left_w))
    if gap < 18.0:
        return None

    def make_sub(sub_words: list[dict[str, Any]], col_idx: int) -> dict[str, Any]:
        sw = sorted(sub_words, key=lambda w: float(w["x0"]))
        font_names = [str(w.get("fontname") or "") for w in sw]
        dom_font = Counter(font_names).most_common(1)[0][0]
        sizes = [float(w.get("size") or 0.0) for w in sw if w.get("size") is not None]
        avg_sz = round(sum(sizes) / len(sizes), 2) if sizes else ln["font_size"]
        return {
            "text": " ".join(str(w["text"]) for w in sw).strip(),
            "bbox": [
                round(min(float(w["x0"]) for w in sw), 2),
                round(min(float(w["top"]) for w in sw), 2),
                round(max(float(w["x1"]) for w in sw), 2),
                round(max(float(w["bottom"]) for w in sw), 2),
            ],
            "font_name": dom_font,
            "font_size": avg_sz,
            "is_bold": bool(re.search(r"(?:bold|black|heavy|semibold|\-bd\b|,bold)", dom_font, re.IGNORECASE)),
            "words": sw,
            "column_index": col_idx,
        }

    return make_sub(left_w, 1), make_sub(right_w, 2)


def _order_two_column_lines(
    lines: list[dict[str, Any]],
    page_width: float,
    ruled_bboxes: list[tuple[float, float, float, float]],
) -> tuple[list[dict[str, Any]], bool]:
    """Detect two-column text flow and reorder lines left-column-first then right-column."""
    if page_width <= 0 or len(lines) < 4:
        for ln in lines:
            ln["column_index"] = 0
        return lines, False

    candidate_lines = [
        ln
        for ln in lines
        if not any(_bbox_intersects(tuple(ln["bbox"]), tb) for tb in ruled_bboxes)
    ]
    if len(candidate_lines) < 4:
        for ln in lines:
            ln["column_index"] = 0
        return lines, False

    best_gutter: float | None = None
    best_score = 0
    for frac in (0.45, 0.48, 0.50, 0.52, 0.55):
        gx = page_width * frac
        left: list[dict[str, Any]] = []
        right: list[dict[str, Any]] = []
        spanning: list[dict[str, Any]] = []
        for ln in candidate_lines:
            if ln["bbox"][2] <= gx - 4.0:
                left.append(ln)
            elif ln["bbox"][0] >= gx + 4.0:
                right.append(ln)
            else:
                split = _split_line_at_gutter(ln, gx)
                if split is not None:
                    left.append(split[0])
                    right.append(split[1])
                else:
                    spanning.append(ln)
        if len(left) >= 3 and len(right) >= 3:
            avg_left_words = sum(len(l["text"].split()) for l in left) / len(left)
            avg_right_words = sum(len(l["text"].split()) for l in right) / len(right)
            # Chỉ coi là bố cục 2 cột khi mỗi cột là dòng văn bản nhiều từ (tránh nhầm bảng 2 cột ngắn)
            if avg_left_words >= 3.0 and avg_right_words >= 3.0 and len(spanning) <= max(3, len(candidate_lines) // 3):
                score = min(len(left), len(right)) * 2 - len(spanning)
                if score > best_score:
                    best_score = score
                    best_gutter = gx

    if best_gutter is None:
        for ln in lines:
            ln["column_index"] = 0
        return lines, False

    left_lines: list[dict[str, Any]] = []
    right_lines: list[dict[str, Any]] = []
    spanning_lines: list[dict[str, Any]] = []
    for ln in lines:
        x0, _, x1, _ = ln["bbox"]
        if x1 <= best_gutter - 4.0:
            ln["column_index"] = 1
            left_lines.append(ln)
        elif x0 >= best_gutter + 4.0:
            ln["column_index"] = 2
            right_lines.append(ln)
        else:
            split = _split_line_at_gutter(ln, best_gutter)
            if split is not None and not any(_bbox_intersects(tuple(ln["bbox"]), tb) for tb in ruled_bboxes):
                left_lines.append(split[0])
                right_lines.append(split[1])
            else:
                ln["column_index"] = 0
                spanning_lines.append(ln)

    col_min_top = min(ln["bbox"][1] for ln in left_lines + right_lines)
    col_max_bottom = max(ln["bbox"][3] for ln in left_lines + right_lines)

    top_spanning = sorted([ln for ln in spanning_lines if ln["bbox"][3] <= col_min_top + 4.0], key=lambda l: l["bbox"][1])
    mid_spanning = [ln for ln in spanning_lines if col_min_top + 4.0 < ln["bbox"][3] and ln["bbox"][1] < col_max_bottom - 4.0]
    bottom_spanning = sorted([ln for ln in spanning_lines if ln["bbox"][1] >= col_max_bottom - 4.0], key=lambda l: l["bbox"][1])

    if len(mid_spanning) > 2:
        for ln in lines:
            ln["column_index"] = 0
        return lines, False

    left_sorted = sorted(left_lines, key=lambda l: (l["bbox"][1], l["bbox"][0]))
    right_sorted = sorted(right_lines, key=lambda l: (l["bbox"][1], l["bbox"][0]))
    ordered = top_spanning + left_sorted + right_sorted + sorted(mid_spanning, key=lambda l: l["bbox"][1]) + bottom_spanning
    return ordered, True


def _clean_cell(val: Any) -> str:
    if val is None:
        return ""
    return re.sub(r"\s+", " ", str(val)).strip()


def _rows_to_markdown(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    col_count = max(len(r) for r in rows)
    norm_rows = [r + [""] * (col_count - len(r)) for r in rows]
    esc = lambda s: s.replace("|", "\\|")
    header = "| " + " | ".join(esc(c) for c in norm_rows[0]) + " |"
    sep = "| " + " | ".join("---" for _ in range(col_count)) + " |"
    body = ["| " + " | ".join(esc(c) for c in r) + " |" for r in norm_rows[1:]]
    return "\n".join([header, sep, *body])


def _split_line_into_word_clusters(words: list[dict[str, Any]], gap_pt: float = 18.0) -> list[tuple[float, float, str]]:
    """Group words on a single visual line into column clusters separated by >= `gap_pt`."""
    sorted_w = sorted(words, key=lambda w: float(w["x0"]))
    if not sorted_w:
        return []
    clusters: list[list[dict[str, Any]]] = [[sorted_w[0]]]
    for w in sorted_w[1:]:
        prev_x1 = float(clusters[-1][-1]["x1"])
        if float(w["x0"]) - prev_x1 >= gap_pt:
            clusters.append([w])
        else:
            clusters[-1].append(w)
    return [
        (
            float(c[0]["x0"]),
            float(c[-1]["x1"]),
            " ".join(str(w["text"]) for w in c).strip(),
        )
        for c in clusters
    ]


def _detect_borderless_tables(
    body_lines: list[dict[str, Any]],
    ruled_bboxes: list[tuple[float, float, float, float]],
) -> list[dict[str, Any]]:
    """Detect borderless multi-column tables from horizontally separated aligned word clusters."""
    # Chỉ xét các dòng nằm ngoài bảng có khung
    eligible = [
        ln
        for ln in body_lines
        if ln.get("column_index", 0) == 0
        and not any(_bbox_intersects(tuple(ln["bbox"]), rb) for rb in ruled_bboxes)
    ]

    groups: list[list[tuple[dict[str, Any], list[tuple[float, float, str]]]]] = []
    current: list[tuple[dict[str, Any], list[tuple[float, float, str]]]] = []

    for ln in eligible:
        clusters = _split_line_into_word_clusters(ln.get("words") or [], gap_pt=18.0)
        if len(clusters) >= 2:
            if not current:
                current.append((ln, clusters))
            else:
                prev_ln, prev_clusters = current[-1]
                v_gap = float(ln["bbox"][1]) - float(prev_ln["bbox"][3])
                if v_gap <= 22.0 and abs(len(clusters) - len(prev_clusters)) <= 1:
                    current.append((ln, clusters))
                else:
                    if len(current) >= 2:
                        groups.append(current)
                    current = [(ln, clusters)]
        else:
            if len(current) >= 2:
                groups.append(current)
            current = []

    if len(current) >= 2:
        groups.append(current)

    results: list[dict[str, Any]] = []
    for grp in groups:
        # Xác định biên cột x0 chuẩn từ tất cả cluster trong nhóm
        col_anchors: list[float] = []
        for _, clusters in grp:
            for cx0, _, _ in clusters:
                matched = False
                for i, anchor in enumerate(col_anchors):
                    if abs(cx0 - anchor) <= 22.0:
                        col_anchors[i] = (anchor + cx0) / 2.0
                        matched = True
                        break
                if not matched:
                    col_anchors.append(cx0)
        col_anchors.sort()
        if len(col_anchors) < 2:
            continue

        rows: list[list[str]] = []
        for _, clusters in grp:
            row = [""] * len(col_anchors)
            for cx0, _, txt in clusters:
                col_idx = min(range(len(col_anchors)), key=lambda i: abs(cx0 - col_anchors[i]))
                row[col_idx] = (row[col_idx] + " " + txt).strip() if row[col_idx] else txt
            rows.append(row)

        # Kiểm tra mật độ ô thực (> 50% ô không rỗng và ít nhất 2 dòng)
        non_empty = sum(1 for r in rows for c in r if c)
        if len(rows) >= 2 and non_empty >= len(rows) * 1.5:
            bbox = [
                round(min(float(ln["bbox"][0]) for ln, _ in grp), 2),
                round(min(float(ln["bbox"][1]) for ln, _ in grp), 2),
                round(max(float(ln["bbox"][2]) for ln, _ in grp), 2),
                round(max(float(ln["bbox"][3]) for ln, _ in grp), 2),
            ]
            results.append(
                {
                    "bbox": bbox,
                    "rows": rows,
                    "col_count": len(col_anchors),
                    "extraction_method": "borderless_text",
                }
            )
    return results


def _render_crop_png(
    pdfium_doc: pdfium.PdfDocument,
    page_index_0: int,
    bbox: list[float],
    page_width: float,
    page_height: float,
    out_path: Path,
    scale: float = 2.0,
) -> str:
    """Render page region with pypdfium2 + Pillow and save atomically as PNG."""
    page = pdfium_doc[page_index_0]
    bitmap = page.render(scale=scale)
    pil_image: Image.Image = bitmap.to_pil()
    img_w, img_h = pil_image.size
    sx = img_w / max(page_width, 1.0)
    sy = img_h / max(page_height, 1.0)

    pad = 8.0
    left = max(0, int((bbox[0] - pad) * sx))
    top = max(0, int((bbox[1] - pad) * sy))
    right = min(img_w, int((bbox[2] + pad) * sx))
    bottom = min(img_h, int((bbox[3] + pad) * sy))
    if right <= left:
        right = min(img_w, left + 16)
    if bottom <= top:
        bottom = min(img_h, top + 16)

    cropped = pil_image.crop((left, top, right, bottom))
    buf = io.BytesIO()
    cropped.save(buf, format="PNG")
    atomic_write_bytes(out_path, buf.getvalue())
    return f"crops/{out_path.name}"


def _detect_formula_candidate(line: dict[str, Any], page_images: list[dict[str, Any]]) -> dict[str, Any] | None:
    text = line["text"].strip()
    if len(text) < 3 or len(text) > 180:
        return None
    if RE_TABLE_CAPTION.match(text) or RE_FIGURE_CAPTION.match(text):
        return None

    has_eq_num = bool(RE_FORMULA_NUM.search(text))
    math_chars = len(RE_MATH_CHARS.findall(text))
    has_equals = "=" in text
    has_bad_glyphs = bool(RE_CID_OR_BAD.search(text))
    overlaps_image = any(
        _bbox_intersects(
            tuple(line["bbox"]),
            (float(im.get("x0", 0)), float(im.get("top", 0)), float(im.get("x1", 0)), float(im.get("bottom", 0))),
            pad=2.0,
        )
        for im in page_images
    )

    is_formula = False
    if has_eq_num and (has_equals or math_chars >= 1 or has_bad_glyphs):
        is_formula = True
    elif has_equals and math_chars >= 2 and len(text.split()) <= 16:
        is_formula = True
    elif has_eq_num and re.search(r"[A-Za-z0-9_]+\s*[+\-*/^=]", text):
        is_formula = True

    if not is_formula:
        return None

    m_num = RE_FORMULA_NUM.search(text)
    label = f"({m_num.group(1)})" if m_num else None

    if has_bad_glyphs or overlaps_image:
        confidence = 0.35
    elif has_equals and math_chars >= 1:
        confidence = 0.88
    else:
        confidence = 0.78

    return {
        "label": label,
        "text": text,
        "confidence": round(confidence, 3),
        "needs_crop": confidence < 0.75,
    }


def extract_t2_raw(
    pdf_path: Path,
    job_dir: Path,
    t1_data: dict[str, Any],
) -> dict[str, Any]:
    """Run T2 immutable raw extraction and save local crops if formulas lack reliable representation."""
    t1_by_page = {int(p["pdf_page_index"]): p for p in t1_data.get("pages", [])}

    page_raw_records: list[dict[str, Any]] = []
    pdfium_doc = pdfium.PdfDocument(str(pdf_path))
    try:
        with pdfplumber.open(pdf_path) as pdf:
            total_pages = len(pdf.pages)
            margin_freq: Counter[str] = Counter()

            # Pass 1: đọc raw lines & thống kê dòng lề lặp trên toàn tài liệu
            for idx, page in enumerate(pdf.pages):
                pdf_page_index = idx + 1
                width = float(page.width or 0)
                height = float(page.height or 0)
                raw_lines, watermarks = _extract_raw_lines(page)

                top_limit = height * 0.12
                bot_limit = height * 0.88
                seen_on_page: set[str] = set()
                for ln in raw_lines:
                    if ln["bbox"][1] <= top_limit or ln["bbox"][3] >= bot_limit:
                        k = _normalize_margin_key(ln["text"])
                        if k and k not in seen_on_page:
                            seen_on_page.add(k)
                            margin_freq[k] += 1

                # Bảng có khung bằng pdfplumber
                ruled_found = page.find_tables(
                    table_settings={"vertical_strategy": "lines", "horizontal_strategy": "lines"}
                ) or []
                ruled_tables: list[dict[str, Any]] = []
                ruled_bboxes: list[tuple[float, float, float, float]] = []
                for tb in ruled_found:
                    extracted = tb.extract() or []
                    rows = [[_clean_cell(c) for c in r] for r in extracted if any(_clean_cell(c) for c in r)]
                    if not rows:
                        continue
                    col_count = max(len(r) for r in rows)
                    if col_count < 2 and len(rows) < 2:
                        continue
                    bbox_tuple = tuple(round(float(v), 2) for v in tb.bbox)
                    ruled_bboxes.append(bbox_tuple)
                    ruled_tables.append(
                        {
                            "bbox": list(bbox_tuple),
                            "rows": rows,
                            "col_count": col_count,
                            "extraction_method": "lines",
                        }
                    )

                page_raw_records.append(
                    {
                        "pdf_page_index": pdf_page_index,
                        "width": width,
                        "height": height,
                        "raw_lines": raw_lines,
                        "watermarks": watermarks,
                        "ruled_tables": ruled_tables,
                        "ruled_bboxes": ruled_bboxes,
                        "images": list(page.images or []),
                    }
                )

            repeated_margin_keys = {
                k
                for k, cnt in margin_freq.items()
                if total_pages >= 3 and cnt >= max(2, int(total_pages * 0.4))
            }

            pages_out: list[dict[str, Any]] = []
            raw_tables_with_pos: list[dict[str, Any]] = []
            formulas_out: list[dict[str, Any]] = []
            figures_out: list[dict[str, Any]] = []

            for rec in page_raw_records:
                p_idx = rec["pdf_page_index"]
                height = rec["height"]
                width = rec["width"]
                top_limit = height * 0.12
                bot_limit = height * 0.88
                printed_label = t1_by_page.get(p_idx, {}).get("printed_page_label")

                removed_hf: list[dict[str, Any]] = []
                kept_lines: list[dict[str, Any]] = []

                for ln in rec["raw_lines"]:
                    in_margin = ln["bbox"][1] <= top_limit or ln["bbox"][3] >= bot_limit
                    key = _normalize_margin_key(ln["text"])
                    is_printed_num = (
                        in_margin
                        and printed_label is not None
                        and ln["text"].strip(" -–—") == str(printed_label)
                    )
                    if (in_margin and key in repeated_margin_keys) or is_printed_num:
                        removed_hf.append(
                            {
                                "text": ln["text"],
                                "bbox": ln["bbox"],
                                "reason": "printed_page_label" if is_printed_num else "repeated_header_footer",
                            }
                        )
                    else:
                        kept_lines.append(ln)

                ordered_lines, is_two_col = _order_two_column_lines(
                    kept_lines, width, rec["ruled_bboxes"]
                )

                # Bảng không kẻ khung
                borderless_tables = _detect_borderless_tables(ordered_lines, rec["ruled_bboxes"])
                page_tables = sorted(
                    rec["ruled_tables"] + borderless_tables,
                    key=lambda t: (t["bbox"][1], t["bbox"][0]),
                )

                all_table_bboxes = [tuple(t["bbox"]) for t in page_tables]

                # Gắn caption/note và tạo sơ bộ record bảng theo trang
                for t_i, tb in enumerate(page_tables):
                    tb_box = tuple(tb["bbox"])
                    caption = None
                    label = None
                    notes: list[str] = []
                    for ln in ordered_lines:
                        if any(_bbox_intersects(tuple(ln["bbox"]), rb) for rb in all_table_bboxes):
                            continue
                        # Caption ngay phía trên (hoặc dưới) bảng trong khoảng 45pt
                        dist_above = tb_box[1] - ln["bbox"][3]
                        if -5.0 <= dist_above <= 45.0:
                            m_cap = RE_TABLE_CAPTION.match(ln["text"])
                            if m_cap:
                                caption = ln["text"]
                                label = f"Bảng {m_cap.group(1)}"
                        dist_below = ln["bbox"][1] - tb_box[3]
                        if -5.0 <= dist_below <= 55.0 and RE_TABLE_NOTE.match(ln["text"]):
                            notes.append(ln["text"])

                    raw_tables_with_pos.append(
                        {
                            "pdf_page_index": p_idx,
                            "printed_page_label": printed_label,
                            "page_height": height,
                            "page_table_index": t_i,
                            "label": label,
                            "caption": caption,
                            "notes": notes,
                            "bbox": tb["bbox"],
                            "rows": tb["rows"],
                            "col_count": tb["col_count"],
                            "extraction_method": tb["extraction_method"],
                        }
                    )

                # Phát hiện công thức & chú thích hình ngoài vùng bảng
                formula_idx = 0
                figure_idx = 0
                body_lines_out: list[dict[str, Any]] = []

                for l_idx, ln in enumerate(ordered_lines):
                    in_table = any(_bbox_intersects(tuple(ln["bbox"]), tb) for tb in all_table_bboxes)
                    artifact_ref: str | None = None

                    if not in_table:
                        m_fig = RE_FIGURE_CAPTION.match(ln["text"])
                        if m_fig:
                            art_key = f"figure:p{p_idx}:{figure_idx}"
                            figure_idx += 1
                            artifact_ref = art_key
                            figures_out.append(
                                {
                                    "artifact_key": art_key,
                                    "label": f"Hình {m_fig.group(1)}",
                                    "caption": ln["text"],
                                    "pdf_page_start": p_idx,
                                    "pdf_page_end": p_idx,
                                    "printed_page_label": printed_label,
                                    "bbox": ln["bbox"],
                                }
                            )
                        else:
                            cand = _detect_formula_candidate(ln, rec["images"])
                            if cand is not None:
                                art_key = f"formula:p{p_idx}:{formula_idx}"
                                artifact_ref = art_key
                                crop_ref: str | None = None
                                if cand["needs_crop"]:
                                    crop_path = job_dir / "crops" / f"formula-p{p_idx}-{formula_idx}.png"
                                    crop_ref = _render_crop_png(
                                        pdfium_doc,
                                        p_idx - 1,
                                        ln["bbox"],
                                        width,
                                        height,
                                        crop_path,
                                    )
                                formula_idx += 1
                                prev_ctx = ordered_lines[l_idx - 1]["text"] if l_idx > 0 else ""
                                formulas_out.append(
                                    {
                                        "artifact_key": art_key,
                                        "label": cand["label"],
                                        "pdf_page_start": p_idx,
                                        "pdf_page_end": p_idx,
                                        "printed_page_label": printed_label,
                                        "bbox": ln["bbox"],
                                        "representation_format": None if cand["needs_crop"] else "plain_text",
                                        "representation": None if cand["needs_crop"] else cand["text"],
                                        "extraction_confidence": cand["confidence"],
                                        "use_original_image": cand["needs_crop"],
                                        "crop_image_ref": crop_ref,
                                        "context_text": prev_ctx[:200],
                                    }
                                )

                    body_lines_out.append(
                        {
                            "line_index": l_idx,
                            "text": ln["text"],
                            "bbox": ln["bbox"],
                            "font_name": ln["font_name"],
                            "font_size": ln["font_size"],
                            "is_bold": ln["is_bold"],
                            "column_index": ln.get("column_index", 0),
                            "in_table": in_table,
                            "artifact_key": artifact_ref,
                        }
                    )

                pages_out.append(
                    {
                        "pdf_page_index": p_idx,
                        "printed_page_label": printed_label,
                        "width": round(width, 2),
                        "height": round(height, 2),
                        "is_two_column": is_two_col,
                        "body_lines": body_lines_out,
                        "removed_headers_footers": removed_hf,
                        "removed_watermarks": rec["watermarks"],
                    }
                )
    finally:
        pdfium_doc.close()

    # Ghép bảng nhiều trang (cuối trang N nối tiếp đầu trang N+1)
    tables_out: list[dict[str, Any]] = []
    for raw_tb in raw_tables_with_pos:
        merged = False
        if tables_out:
            prev = tables_out[-1]
            same_next_page = raw_tb["pdf_page_index"] == prev["pdf_page_end"] + 1
            same_cols = raw_tb["col_count"] == prev["col_count"]
            prev_near_bottom = prev["_last_bbox_bottom"] >= prev["_last_page_height"] * 0.60
            curr_near_top = raw_tb["bbox"][1] <= raw_tb["page_height"] * 0.35
            has_cont_hint = bool(raw_tb["caption"] and RE_TABLE_CONT.search(raw_tb["caption"]))
            repeated_header = bool(
                prev["rows"] and raw_tb["rows"] and prev["rows"][0] == raw_tb["rows"][0]
            )
            if same_next_page and same_cols and ((prev_near_bottom and curr_near_top) or has_cont_hint or repeated_header):
                rows_to_add = raw_tb["rows"][1:] if repeated_header else raw_tb["rows"]
                prev["rows"].extend(rows_to_add)
                prev["row_pages"].extend([raw_tb["pdf_page_index"]] * len(rows_to_add))
                prev["row_count"] = len(prev["rows"])
                prev["pdf_page_end"] = raw_tb["pdf_page_index"]
                prev["is_multipage"] = True
                prev["notes"].extend(raw_tb["notes"])
                prev["representation"] = _rows_to_markdown(prev["rows"])
                prev["_last_bbox_bottom"] = raw_tb["bbox"][3]
                prev["_last_page_height"] = raw_tb["page_height"]
                merged = True

        if not merged:
            art_key = f"table:p{raw_tb['pdf_page_index']}:{raw_tb['page_table_index']}"
            rows = raw_tb["rows"]
            tables_out.append(
                {
                    "artifact_key": art_key,
                    "label": raw_tb["label"],
                    "caption": raw_tb["caption"],
                    "notes": list(raw_tb["notes"]),
                    "pdf_page_start": raw_tb["pdf_page_index"],
                    "pdf_page_end": raw_tb["pdf_page_index"],
                    "printed_page_label": raw_tb["printed_page_label"],
                    "bbox": raw_tb["bbox"],
                    "extraction_method": raw_tb["extraction_method"],
                    "is_multipage": False,
                    "row_count": len(rows),
                    "col_count": raw_tb["col_count"],
                    "rows": rows,
                    "row_pages": [raw_tb["pdf_page_index"]] * len(rows),
                    "representation_format": "markdown",
                    "representation": _rows_to_markdown(rows),
                    "extraction_confidence": 0.9 if raw_tb["extraction_method"] == "lines" else 0.78,
                    "use_original_image": False,
                    "crop_image_ref": None,
                    "_last_bbox_bottom": raw_tb["bbox"][3],
                    "_last_page_height": raw_tb["page_height"],
                }
            )

    for t in tables_out:
        t.pop("_last_bbox_bottom", None)
        t.pop("_last_page_height", None)

    return {
        "schema_version": SCHEMA_VERSION,
        "total_pages": len(pages_out),
        "pages": pages_out,
        "tables": tables_out,
        "formulas": formulas_out,
        "figures": figures_out,
    }
