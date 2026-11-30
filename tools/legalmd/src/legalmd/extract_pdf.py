"""PDF probing, line/paragraph/footnote/table extraction (pdfplumber), and independent second extraction & rendering (pypdfium2)."""

from __future__ import annotations

import re
import statistics
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pdfplumber
import pypdfium2 as pdfium

from legalmd.clean import (
    RE_CONG_BAO,
    RE_CONSOLIDATED_INTRO,
    RE_PREAMBLE_OR_BODY_START,
    is_digital_signature_line,
    is_national_motto_or_separator,
    is_page_number_or_cong_bao,
    is_signature_start_line,
    normalize_unicode,
)
from legalmd.classify import (
    RE_APPENDIX,
    RE_ARTICLE,
    RE_BULLET,
    RE_CHAPTER,
    RE_CLAUSE,
    RE_POINT,
    RE_PREAMBLE_START,
    RE_SECTION,
)
from legalmd.extract_docx import (
    ConversionWarning,
    ExtractedDoc,
    FootnoteRef,
    ParagraphBlock,
    TableBlock,
)
from legalmd.tables import build_parsed_table_from_matrix

# Vietnamese precomposed accented characters
VIET_PRECOMPOSED = set(
    "àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
    "ÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ"
)
# Characters commonly produced by broken ASCII OCR on Vietnamese text
OCR_GARBAGE_CHARS = set("~\\{}^|`µ<>")
# Valid punctuation/symbols in Vietnamese legal PDFs
VALID_EXTRA_SYMBOLS = set(
    "–—-‐‑•▪◦●·…“”‘’«»„‟‰°²³§©®™±×÷≤≥≠≈½¼¾€£¥₫"
    " !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
)
RE_CID_PATTERN = re.compile(r"\(cid:\d+\)")
RE_WEIRD_OCR_WORD = re.compile(r"[A-Za-z][0-9~\\{}<>][A-Za-z]|[a-z][A-Z][a-z]")
RE_BOLD_FONT = re.compile(r"(?:bold|black|heavy|demi|semibold|\-bd\b|,bold)", re.IGNORECASE)
RE_ITALIC_FONT = re.compile(r"(?:italic|oblique|\-it\b|,italic)", re.IGNORECASE)
RE_PAGE_NUM_ONLY = re.compile(r"^\s*[-–—]?\s*\d{1,4}\s*[-–—]?\s*$")
RE_END_OF_LINE_HYPHEN = re.compile(r"[A-Za-zÀ-ỹĐđ]-$")

# Measurement-unit superscript exponent mapping (avoid mistaking m², km², cm², m³... for footnotes)
_UNIT_SUPERSCRIPT_MAP = {"2": "²", "3": "³"}
_RE_UNIT_BEFORE_SUP = re.compile(r"(km|cm|mm|dm|dam|hm|ha|m)$")
_RE_PER_SEC_BEFORE_SUP = re.compile(r"/\s*s$")


def _is_measurement_unit_before_sup(preceding_text: str, sup_text: str) -> bool:
    """Return True when sup_text ('2' or '3') is an exponent on a preceding measurement unit."""
    if sup_text not in _UNIT_SUPERSCRIPT_MAP:
        return False
    s = preceding_text.rstrip(" \t")
    if not s:
        return False
    if _RE_PER_SEC_BEFORE_SUP.search(s):
        return True
    m = _RE_UNIT_BEFORE_SUP.search(s)
    if not m:
        return False
    start_idx = m.start()
    if start_idx > 0 and s[start_idx - 1].isalpha():
        return False
    return True


def parse_page_ranges(spec: str | list[int] | set[int] | None) -> set[int]:
    """Parse 1-based page exclusion specs like '196-201', '10,12-15', or [196, 197]."""
    if not spec:
        return set()
    if isinstance(spec, (set, list, tuple)):
        out: set[int] = set()
        for item in spec:
            if isinstance(item, int) and item >= 1:
                out.add(item)
            elif isinstance(item, str):
                out.update(parse_page_ranges(item))
        return out
    out_set: set[int] = set()
    for part in str(spec).split(","):
        p = part.strip()
        if not p:
            continue
        if "-" in p:
            a_str, b_str = p.split("-", 1)
            a, b = int(a_str.strip()), int(b_str.strip())
            if a < 1 or b < a:
                raise ValueError(f"Invalid page range '{p}' in exclude_pages='{spec}'")
            out_set.update(range(a, b + 1))
        else:
            v = int(p)
            if v < 1:
                raise ValueError(f"Invalid page number '{p}' in exclude_pages='{spec}'")
            out_set.add(v)
    return out_set


class PdfExtractionError(ValueError):
    """Raised when a PDF fails quality gating (e.g. scan or font encoding error)."""

    def __init__(self, code: str, message: str, probe_report: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.probe_report = probe_report


def _is_pua_char(ch: str) -> bool:
    cp = ord(ch)
    return (
        (0xE000 <= cp <= 0xF8FF)
        or (0xF0000 <= cp <= 0xFFFFD)
        or (0x100000 <= cp <= 0x10FFFD)
    )


def _is_valid_viet_char(ch: str) -> bool:
    if ch.isspace():
        return True
    if ch in VIET_PRECOMPOSED:
        return True
    if ch in VALID_EXTRA_SYMBOLS:
        return True
    cp = ord(ch)
    if 0x20 <= cp <= 0x7E:
        return True
    # Allow Unicode combining diacritical marks (used in NFD Vietnamese)
    if 0x0300 <= cp <= 0x036F:
        return True
    # Allow Ð/ð which clean.py fixes
    if ch in ("\u00d0", "\u00f0", "\u00a0", "\u202f", "\u00ad", "\u200b", "\u200c", "\u200d", "\ufeff"):
        return True
    return False


def _is_white_color(color: Any) -> bool:
    if color is None:
        return False
    if isinstance(color, (int, float)):
        return color >= 0.98
    if isinstance(color, (list, tuple)):
        if len(color) == 1:
            return color[0] >= 0.98
        if len(color) == 3:
            return all(v >= 0.98 for v in color)
        if len(color) == 4:  # CMYK white = (0,0,0,0)
            return all(v <= 0.02 for v in color)
    return False


def _is_font_bold(fontname: str) -> bool:
    return bool(RE_BOLD_FONT.search(fontname or ""))


def _is_font_italic(fontname: str) -> bool:
    return bool(RE_ITALIC_FONT.search(fontname or ""))


@dataclass
class _PdfLine:
    page: int
    top: float
    bottom: float
    x0: float
    x1: float
    text: str
    font_size: float
    font_name: str
    is_bold: bool
    leading_bold: bool
    bold_prefix_text: str
    is_italic: bool
    alignment: str | None = None
    sup_refs: list[str] = field(default_factory=list)
    leading_footnote_num: str | None = None
    column_chunks: list[tuple[float, float, str]] = field(default_factory=list)


def _group_chars_into_lines(
    chars: list[dict[str, Any]],
    page_num: int,
    page_width: float,
    body_size: float,
) -> list[_PdfLine]:
    """Group pdfplumber chars into visual lines, attaching superscripts cleanly without splitting lines."""
    if not chars:
        return []

    # Separate candidate superscript digits from normal chars
    normal_chars: list[dict[str, Any]] = []
    sup_chars: list[dict[str, Any]] = []
    sup_size_limit = 0.78 * body_size

    for c in chars:
        txt = c.get("text", "")
        if not txt:
            continue
        s_strip = txt.strip()
        if s_strip and s_strip.isascii() and s_strip.isdigit() and c.get("size", body_size) <= sup_size_limit:
            sup_chars.append(c)
        else:
            normal_chars.append(c)

    # Cluster normal chars into visual lines by vertical coordinate (bottom/top)
    normal_chars.sort(key=lambda c: (round(c["top"], 1), c["x0"]))
    raw_lines: list[dict[str, Any]] = []

    for c in normal_chars:
        if not c["text"].strip() and not raw_lines:
            continue
        placed = False
        c_size = float(c.get("size", body_size) or body_size)
        tol = max(2.5, 0.35 * min(c_size, body_size))
        for ln in reversed(raw_lines[-8:]):
            # Match if bottoms or tops align within tolerance
            if abs(c["bottom"] - ln["bottom"]) <= tol or abs(c["top"] - ln["top"]) <= tol:
                ln["chars"].append(c)
                if c["text"].strip():
                    ln["top"] = min(ln["top"], c["top"])
                    ln["bottom"] = max(ln["bottom"], c["bottom"])
                placed = True
                break
        if not placed:
            raw_lines.append(
                {
                    "top": c["top"],
                    "bottom": c["bottom"],
                    "chars": [c],
                    "sup_clusters": [],
                }
            )

    # Cluster adjacent superscript digits into multi-digit numbers (e.g. "10")
    sup_chars.sort(key=lambda c: (round(c["top"], 1), c["x0"]))
    sup_clusters: list[list[dict[str, Any]]] = []
    for sc in sup_chars:
        if (
            sup_clusters
            and abs(sc["top"] - sup_clusters[-1][-1]["top"]) <= 2.5
            and 0 <= sc["x0"] - sup_clusters[-1][-1]["x1"] <= 4.0
        ):
            sup_clusters[-1].append(sc)
        else:
            sup_clusters.append([sc])

    # Attach each superscript cluster to its host visual line
    orphan_sup_clusters: list[list[dict[str, Any]]] = []
    for cl in sup_clusters:
        cl_top = min(c["top"] for c in cl)
        cl_bot = max(c["bottom"] for c in cl)
        cl_x0 = min(c["x0"] for c in cl)
        cl_sz = statistics.median([float(c.get("size", 8.0)) for c in cl])

        best_ln = None
        best_dist = 999.0
        for ln in raw_lines:
            # Superscript overlaps host line vertically (slightly above top or in upper portion)
            if ln["top"] - 6.0 <= cl_top <= ln["bottom"] - 1.5 and cl_bot <= ln["bottom"] + 1.5:
                non_ws = [c for c in ln["chars"] if c["text"].strip()]
                if not non_ws:
                    continue
                ln_sz = statistics.median([float(c.get("size", body_size)) for c in non_ws])
                if cl_sz <= 0.82 * ln_sz:
                    dist = abs(cl_top - ln["top"])
                    if dist < best_dist:
                        best_dist = dist
                        best_ln = ln
        if best_ln is not None:
            best_ln["sup_clusters"].append(cl)
        else:
            orphan_sup_clusters.append(cl)

    # Any unattached small digit cluster (e.g. a small page number) becomes its own line
    for cl in orphan_sup_clusters:
        raw_lines.append(
            {
                "top": min(c["top"] for c in cl),
                "bottom": max(c["bottom"] for c in cl),
                "chars": cl,
                "sup_clusters": [],
            }
        )

    raw_lines.sort(key=lambda ln: (ln["top"], min(c["x0"] for c in ln["chars"])))

    result: list[_PdfLine] = []
    for ln in raw_lines:
        # Build unified horizontal token stream (normal chars + attached superscript clusters)
        tokens: list[dict[str, Any]] = []
        for c in ln["chars"]:
            tokens.append(
                {
                    "kind": "char",
                    "x0": float(c["x0"]),
                    "x1": float(c["x1"]),
                    "top": float(c["top"]),
                    "bottom": float(c["bottom"]),
                    "size": float(c.get("size", body_size) or body_size),
                    "fontname": str(c.get("fontname", "")),
                    "text": c["text"],
                }
            )
        for cl in ln["sup_clusters"]:
            num_str = "".join(c["text"].strip() for c in cl)
            tokens.append(
                {
                    "kind": "sup",
                    "x0": min(float(c["x0"]) for c in cl),
                    "x1": max(float(c["x1"]) for c in cl),
                    "top": min(float(c["top"]) for c in cl),
                    "bottom": max(float(c["bottom"]) for c in cl),
                    "size": statistics.median([float(c.get("size", 8.0)) for c in cl]),
                    "fontname": str(cl[0].get("fontname", "")),
                    "text": num_str,
                }
            )
        tokens.sort(key=lambda t: t["x0"])

        non_ws_normal = [t for t in tokens if t["kind"] == "char" and t["text"].strip()]
        if not non_ws_normal and not any(t["kind"] == "sup" for t in tokens):
            continue

        line_size = (
            statistics.median([t["size"] for t in non_ws_normal])
            if non_ws_normal
            else statistics.median([t["size"] for t in tokens])
        )
        font_counts = Counter(t["fontname"] for t in (non_ws_normal or tokens))
        dom_font = font_counts.most_common(1)[0][0] if font_counts else ""

        # Check if first token is a leading superscript footnote number on a smaller-font footnote line
        leading_fn_num: str | None = None
        is_smaller_line = line_size <= body_size - 1.2
        first_non_ws_idx = next(
            (idx for idx, t in enumerate(tokens) if t["text"].strip()),
            None,
        )
        if (
            is_smaller_line
            and first_non_ws_idx is not None
            and tokens[first_non_ws_idx]["kind"] == "sup"
            and len(non_ws_normal) >= 2
        ):
            leading_fn_num = tokens[first_non_ws_idx]["text"]
            tokens = tokens[first_non_ws_idx + 1 :]

        # Reconstruct text, bold metadata, superscript refs, and wide-gap column chunks
        parts: list[str] = []
        sup_refs: list[str] = []
        all_bold = True
        all_italic = True
        seen_non_ws = False
        leading_bold = False
        still_leading_bold = True
        bold_prefix_parts: list[str] = []

        col_chunks: list[tuple[float, float, str]] = []
        cur_chunk_parts: list[str] = []
        cur_chunk_x0: float | None = None
        cur_chunk_x1: float = 0.0

        prev_tok: dict[str, Any] | None = None
        for tok in tokens:
            if prev_tok is not None:
                gap = tok["x0"] - prev_tok["x1"]
                space_thresh = max(1.0, 0.16 * min(prev_tok["size"], tok["size"], line_size))
                # Wide gap (>= 28pt) indicates a separate visual column for unparsed table detection
                if gap >= 28.0 and cur_chunk_parts:
                    col_chunks.append((cur_chunk_x0 or 0.0, cur_chunk_x1, normalize_unicode("".join(cur_chunk_parts))))
                    cur_chunk_parts = []
                    cur_chunk_x0 = None
                if (
                    tok["kind"] == "char"
                    and prev_tok["kind"] == "char"
                    and gap > space_thresh
                    and not (parts and parts[-1].endswith(" "))
                    and not tok["text"].startswith(" ")
                ):
                    parts.append(" ")
                    cur_chunk_parts.append(" ")
                elif (
                    tok["kind"] == "char"
                    and prev_tok["kind"] == "sup"
                    and gap > max(2.2, 0.25 * line_size)
                    and tok["text"] not in (".", ",", ";", ":", ")", "”", '"', "]")
                ):
                    parts.append(" ")
                    cur_chunk_parts.append(" ")

            if tok["kind"] == "sup":
                if _is_measurement_unit_before_sup("".join(parts), tok["text"]):
                    sup_char = _UNIT_SUPERSCRIPT_MAP[tok["text"]]
                    # Strip stray space between unit and exponent (e.g. "m ²" -> "m²")
                    while parts and not parts[-1].strip():
                        parts.pop()
                    if parts and parts[-1].endswith(" "):
                        parts[-1] = parts[-1].rstrip(" ")
                    while cur_chunk_parts and not cur_chunk_parts[-1].strip():
                        cur_chunk_parts.pop()
                    if cur_chunk_parts and cur_chunk_parts[-1].endswith(" "):
                        cur_chunk_parts[-1] = cur_chunk_parts[-1].rstrip(" ")
                    parts.append(sup_char)
                    cur_chunk_parts.append(sup_char)
                    if cur_chunk_x0 is None:
                        cur_chunk_x0 = tok["x0"]
                    cur_chunk_x1 = max(cur_chunk_x1, tok["x1"])
                    if still_leading_bold and bold_prefix_parts:
                        bold_prefix_parts.append(sup_char)
                else:
                    ref_label = f"[{tok['text']}]"
                    parts.append(ref_label)
                    cur_chunk_parts.append(ref_label)
                    sup_refs.append(tok["text"])
                    if cur_chunk_x0 is None:
                        cur_chunk_x0 = tok["x0"]
                    cur_chunk_x1 = max(cur_chunk_x1, tok["x1"])
                    if still_leading_bold and bold_prefix_parts:
                        bold_prefix_parts.append(ref_label)
            else:
                ch_txt = tok["text"]
                parts.append(ch_txt)
                if ch_txt.strip():
                    if cur_chunk_x0 is None:
                        cur_chunk_x0 = tok["x0"]
                    cur_chunk_x1 = max(cur_chunk_x1, tok["x1"])
                    cur_chunk_parts.append(ch_txt)
                    ch_bold = _is_font_bold(tok["fontname"])
                    ch_italic = _is_font_italic(tok["fontname"])
                    if not seen_non_ws:
                        seen_non_ws = True
                        leading_bold = ch_bold
                    if not ch_bold:
                        all_bold = False
                        still_leading_bold = False
                    elif still_leading_bold:
                        bold_prefix_parts.append(ch_txt)
                    if not ch_italic:
                        all_italic = False
                else:
                    if cur_chunk_parts:
                        cur_chunk_parts.append(" ")
                    if still_leading_bold and bold_prefix_parts:
                        bold_prefix_parts.append(" ")
            prev_tok = tok

        if cur_chunk_parts:
            col_chunks.append((cur_chunk_x0 or 0.0, cur_chunk_x1, normalize_unicode("".join(cur_chunk_parts))))

        text = normalize_unicode("".join(parts))
        if not text and leading_fn_num is None:
            continue
        if not seen_non_ws:
            all_bold = False
            all_italic = False

        x0 = min(t["x0"] for t in tokens if t["text"].strip()) if any(t["text"].strip() for t in tokens) else 0.0
        x1 = max(t["x1"] for t in tokens if t["text"].strip()) if any(t["text"].strip() for t in tokens) else 0.0
        center_x = (x0 + x1) / 2.0
        # A genuinely centered line starts noticeably past the left margin (x0 > 20% of page width)
        # and is horizontally balanced around the page center.
        alignment = (
            "center"
            if (
                x0 > page_width * 0.20
                and (x1 - x0) < page_width * 0.65
                and abs(center_x - page_width / 2.0) < page_width * 0.08
            )
            else None
        )

        result.append(
            _PdfLine(
                page=page_num,
                top=float(ln["top"]),
                bottom=float(ln["bottom"]),
                x0=x0,
                x1=x1,
                text=text,
                font_size=round(line_size, 2),
                font_name=dom_font,
                is_bold=all_bold,
                leading_bold=leading_bold,
                bold_prefix_text=normalize_unicode("".join(bold_prefix_parts)),
                is_italic=all_italic,
                alignment=alignment,
                sup_refs=sup_refs,
                leading_footnote_num=leading_fn_num,
                column_chunks=[c for c in col_chunks if c[2]],
            )
        )

    return result


def extract_text_pypdfium2(
    path: str | Path,
    exclude_pages: str | list[int] | set[int] | None = None,
) -> tuple[str, list[str], list[dict[str, Any]]]:
    """Independent second PDF text & outline extractor via pypdfium2."""
    excluded_set = parse_page_ranges(exclude_pages)
    doc = pdfium.PdfDocument(str(path))
    try:
        page_texts: list[str] = []
        for idx in range(len(doc)):
            p_num = idx + 1
            if p_num in excluded_set:
                continue
            page = doc[idx]
            tp = page.get_textpage()
            txt = tp.get_text_bounded() or ""
            page_texts.append(txt)
            tp.close()
            page.close()

        outline: list[dict[str, Any]] = []
        try:
            for item in doc.get_toc():
                outline.append(
                    {
                        "level": item.level,
                        "title": normalize_unicode(item.title or ""),
                        "page": (item.page_index + 1) if item.page_index is not None else None,
                    }
                )
        except Exception:
            pass
        return "\n".join(page_texts), page_texts, outline
    finally:
        doc.close()


def render_pdf_page_png(
    pdf_path: str | Path,
    page_num: int,
    out_path: str | Path,
    scale: float = 1.5,
) -> Path:
    """Render a 1-based PDF page to PNG using pypdfium2."""
    doc = pdfium.PdfDocument(str(pdf_path))
    try:
        idx = max(0, min(len(doc) - 1, page_num - 1))
        page = doc[idx]
        bitmap = page.render(scale=scale)
        pil_img = bitmap.to_pil()
        target = Path(out_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        pil_img.save(str(target), format="PNG")
        bitmap.close()
        page.close()
        return target
    finally:
        doc.close()


def probe_pdf(
    path: str | Path,
    scan_char_threshold: int = 50,
    exclude_pages: str | list[int] | set[int] | None = None,
) -> dict[str, Any]:
    """Probe PDF text layer quality, encoding health, fonts, outline, and page 1 preview (NO conversion)."""
    pdf_path = Path(path)
    excluded_set = parse_page_ranges(exclude_pages)
    _, _, outline = extract_text_pypdfium2(pdf_path, exclude_pages=excluded_set)

    per_page: list[dict[str, Any]] = []
    suspected_scan_pages: list[int] = []
    suspected_garbled_ocr_pages: list[int] = []
    embedded_fonts: set[str] = set()

    total_non_ws = 0
    total_valid_viet = 0
    total_letters = 0
    total_viet_diac = 0
    replacement_count = 0
    cid_count = 0
    pua_count = 0
    combining_count = 0
    precomposed_count = 0
    first_20_lines: list[str] = []

    with pdfplumber.open(str(pdf_path)) as pdf:
        num_pages = len(pdf.pages)
        included_page_count = 0
        for p_idx, page in enumerate(pdf.pages, start=1):
            if p_idx in excluded_set:
                per_page.append(
                    {
                        "page": p_idx,
                        "chars": 0,
                        "raw_chars": 0,
                        "images": 0,
                        "viet_diac_ratio": 0.0,
                        "ocr_garbage_chars": 0,
                        "suspected_scan": False,
                        "suspected_garbled_ocr": False,
                        "excluded": True,
                    }
                )
                continue
            included_page_count += 1
            raw_txt = page.extract_text() or ""
            chars_list = page.chars or []
            for c in chars_list:
                fn = c.get("fontname")
                if fn:
                    embedded_fonts.add(str(fn))

            non_ws = re.sub(r"\s+", "", raw_txt)
            char_count = len(non_ws)
            total_non_ws += char_count

            p_repl = raw_txt.count("\ufffd")
            p_cid = len(RE_CID_PATTERN.findall(raw_txt))
            p_pua = sum(1 for ch in raw_txt if _is_pua_char(ch))
            p_comb = sum(1 for ch in raw_txt if unicodedata.category(ch) == "Mn")
            p_precomp = sum(1 for ch in raw_txt if ch in VIET_PRECOMPOSED)
            p_valid = sum(1 for ch in non_ws if _is_valid_viet_char(ch))
            p_letters = [ch for ch in non_ws if ch.isalpha()]
            p_viet_diac = sum(1 for ch in p_letters if ch in VIET_PRECOMPOSED)
            p_garbage = sum(1 for ch in non_ws if ch in OCR_GARBAGE_CHARS)
            p_weird_words = len(RE_WEIRD_OCR_WORD.findall(raw_txt))
            p_imgs = len(page.images or [])

            replacement_count += p_repl
            cid_count += p_cid
            pua_count += p_pua
            combining_count += p_comb
            precomposed_count += p_precomp
            total_valid_viet += p_valid
            total_letters += len(p_letters)
            total_viet_diac += p_viet_diac

            is_scan = char_count < scan_char_threshold
            if is_scan:
                suspected_scan_pages.append(p_idx)

            viet_diac_ratio = (p_viet_diac / len(p_letters)) if p_letters else 0.0
            is_garbled_ocr = (
                char_count >= 100
                and len(p_letters) >= 60
                and viet_diac_ratio < 0.03
                and (p_garbage >= 10 or p_weird_words >= 10)
            )
            if is_garbled_ocr:
                suspected_garbled_ocr_pages.append(p_idx)

            per_page.append(
                {
                    "page": p_idx,
                    "chars": char_count,
                    "raw_chars": len(raw_txt),
                    "images": p_imgs,
                    "viet_diac_ratio": round(viet_diac_ratio, 4),
                    "ocr_garbage_chars": p_garbage,
                    "suspected_scan": is_scan,
                    "suspected_garbled_ocr": is_garbled_ocr,
                }
            )

            if p_idx == 1:
                body_sz = (
                    statistics.median([float(c["size"]) for c in chars_list if c.get("text", "").strip().isalpha()])
                    if any(c.get("text", "").strip().isalpha() for c in chars_list)
                    else 12.0
                )
                p1_lines = _group_chars_into_lines(chars_list, 1, float(page.width), body_sz)
                first_20_lines = [ln.text for ln in p1_lines[:20] if ln.text]

    has_text_layer = total_non_ws > 0 and len(suspected_scan_pages) < max(1, included_page_count)
    valid_viet_ratio = (total_valid_viet / total_non_ws) if total_non_ws > 0 else 0.0
    viet_diac_letter_ratio = (total_viet_diac / total_letters) if total_letters > 0 else 0.0

    fail_reasons: list[str] = []
    if not has_text_layer:
        fail_reasons.append("PDF has no extractable text layer (all/most pages empty)")
    if suspected_scan_pages:
        fail_reasons.append(
            f"{len(suspected_scan_pages)} page(s) have < {scan_char_threshold} chars (suspected scan): {suspected_scan_pages}"
        )
    if replacement_count > 0:
        fail_reasons.append(f"Found {replacement_count} replacement character(s) U+FFFD")
    if cid_count > 0:
        fail_reasons.append(f"Found {cid_count} unresolved '(cid:...)' token(s)")
    if pua_count > 0:
        fail_reasons.append(f"Found {pua_count} Private Use Area (PUA) character(s)")
    if total_non_ws > 0 and valid_viet_ratio < 0.85:
        fail_reasons.append(f"Valid Vietnamese/printable char ratio too low ({valid_viet_ratio:.2%} < 85%)")

    fail_code: str | None = "can_ocr_hoac_loi_font" if fail_reasons else None
    if fail_code:
        status = "FAIL"
    elif suspected_garbled_ocr_pages:
        status = "WARN_GARBLED_OCR"
    else:
        status = "OK"

    return {
        "file": str(pdf_path),
        "num_pages": num_pages,
        "has_text_layer": has_text_layer,
        "total_non_ws_chars": total_non_ws,
        "valid_vietnamese_ratio": round(valid_viet_ratio, 5),
        "viet_diacritic_letter_ratio": round(viet_diac_letter_ratio, 5),
        "replacement_char_count": replacement_count,
        "cid_pattern_count": cid_count,
        "pua_char_count": pua_count,
        "combining_mark_count": combining_count,
        "precomposed_viet_count": precomposed_count,
        "diacritic_encoding": (
            "precomposed_nfc"
            if precomposed_count >= combining_count
            else "combining_nfd"
        ),
        "suspected_scan_pages": suspected_scan_pages,
        "suspected_garbled_ocr_pages": suspected_garbled_ocr_pages,
        "excluded_pages": sorted(excluded_set),
        "has_outline": len(outline) > 0,
        "outline_count": len(outline),
        "outline_titles": [o["title"] for o in outline[:50]],
        "embedded_fonts": sorted(embedded_fonts),
        "per_page_chars": per_page,
        "first_20_lines_page_1": first_20_lines,
        "status": status,
        "fail_code": fail_code,
        "fail_reasons": fail_reasons,
    }


def _find_footnote_separator_y(page: Any, page_height: float, page_width: float) -> float | None:
    """Locate a left-aligned horizontal footnote separator bar (thin line or dark thin rect)."""
    candidates: list[float] = []
    for ln in page.lines or []:
        w = abs(float(ln["x1"]) - float(ln["x0"]))
        h = abs(float(ln["bottom"]) - float(ln["top"]))
        if h <= 2.5 and 30.0 <= w <= 300.0 and float(ln["x0"]) < page_width * 0.28 and float(ln["top"]) > page_height * 0.15:
            candidates.append(float(ln["top"]))
    for r in page.rects or []:
        if _is_white_color(r.get("non_stroking_color")) and not r.get("stroke"):
            continue
        w = abs(float(r["x1"]) - float(r["x0"]))
        h = abs(float(r["bottom"]) - float(r["top"]))
        if h <= 2.5 and 30.0 <= w <= 300.0 and float(r["x0"]) < page_width * 0.28 and float(r["top"]) > page_height * 0.15:
            candidates.append(float(r["top"]))
    return min(candidates) if candidates else None


def _extract_table_matrix_from_cells(
    page: Any,
    table_obj: Any,
    page_num: int,
) -> list[list[str | None]]:
    """Extract a 2D cell matrix using char bboxes so hard-wrapped lines join with spaces and only true paragraph gaps keep '\\n'."""
    page_chars = page.chars or []
    rows_obj = getattr(table_obj, "rows", None)
    if not rows_obj:
        return table_obj.extract() or []

    cell_line_grid: list[list[tuple[list[_PdfLine], float] | None]] = []
    all_cell_sizes: list[float] = []
    all_gaps: list[float] = []

    for row in rows_obj:
        row_entries: list[tuple[list[_PdfLine], float] | None] = []
        for cell_bbox in row.cells:
            if cell_bbox is None:
                row_entries.append(None)
                continue
            cx0, ctop, cx1, cbot = (float(v) for v in cell_bbox)
            cchars = [
                c
                for c in page_chars
                if cx0 - 1.0 <= (float(c["x0"]) + float(c["x1"])) / 2.0 <= cx1 + 1.0
                and ctop - 1.0 <= (float(c["top"]) + float(c["bottom"])) / 2.0 <= cbot + 1.0
            ]
            non_ws_sizes = [float(c["size"]) for c in cchars if c.get("text", "").strip()]
            cell_sz = statistics.median(non_ws_sizes) if non_ws_sizes else 12.0
            if non_ws_sizes:
                all_cell_sizes.append(cell_sz)
            clines = _group_chars_into_lines(cchars, page_num, max(1.0, cx1 - cx0), cell_sz)
            for k in range(1, len(clines)):
                g = clines[k].top - clines[k - 1].bottom
                if 0.0 <= g <= 25.0:
                    all_gaps.append(g)
            row_entries.append((clines, cell_sz))
        cell_line_grid.append(row_entries)

    table_font_size = statistics.median(all_cell_sizes) if all_cell_sizes else 12.0
    wrapped_gaps = [g for g in all_gaps if 0.0 <= g <= 0.42 * table_font_size]
    normal_gap = statistics.median(wrapped_gaps) if wrapped_gaps else 0.25 * table_font_size

    matrix: list[list[str | None]] = []
    for row_entries in cell_line_grid:
        row_texts: list[str | None] = []
        for entry in row_entries:
            if entry is None:
                row_texts.append(None)
                continue
            clines, cell_sz = entry
            if not clines:
                row_texts.append("")
                continue
            para_thresh = max(normal_gap * 1.6, normal_gap + 2.5, 0.45 * cell_sz)
            paragraphs: list[str] = []
            cur_para: list[str] = [clines[0].text]
            for k in range(1, len(clines)):
                vgap = clines[k].top - clines[k - 1].bottom
                if vgap > para_thresh:
                    paragraphs.append(normalize_unicode(" ".join(cur_para)))
                    cur_para = [clines[k].text]
                else:
                    cur_para.append(clines[k].text)
            if cur_para:
                paragraphs.append(normalize_unicode(" ".join(cur_para)))
            row_texts.append("\n".join(p for p in paragraphs if p))
        matrix.append(row_texts)
    return matrix


def _detect_tables_on_page(
    page: Any,
    table_index_start: int,
    page_num: int = 1,
) -> list[tuple[tuple[float, float, float, float], list[list[str | None]]]]:
    """Detect real bordered tables on a PDF page, ignoring white-filled unstroked paragraph rects."""
    def _keep_visible(obj: dict[str, Any]) -> bool:
        if obj.get("object_type") == "rect":
            if not obj.get("stroke") and _is_white_color(obj.get("non_stroking_color")):
                return False
        return True

    filtered = page.filter(_keep_visible)
    found = filtered.find_tables()
    accepted: list[tuple[tuple[float, float, float, float], list[list[str | None]]]] = []
    for t in found:
        matrix = _extract_table_matrix_from_cells(page, t, page_num=page_num)
        if not matrix:
            continue
        num_cols = max((len(r) for r in matrix), default=0)
        # Require >= 2 columns so single-column decorative boxes aren't mistaken for tables
        if num_cols < 2:
            continue
        # Ensure at least 2 non-empty cells across the table
        non_empty = sum(1 for r in matrix for c in r if c and c.strip())
        if non_empty < 2:
            continue
        bbox = tuple(float(v) for v in t.bbox)
        accepted.append((bbox, matrix))
    accepted.sort(key=lambda item: item[0][1])
    return accepted


def _char_in_bboxes(c: dict[str, Any], bboxes: list[tuple[float, float, float, float]]) -> bool:
    cx = (float(c["x0"]) + float(c["x1"])) / 2.0
    cy = (float(c["top"]) + float(c["bottom"])) / 2.0
    for x0, top, x1, bottom in bboxes:
        if x0 - 2.0 <= cx <= x1 + 2.0 and top - 2.0 <= cy <= bottom + 2.0:
            return True
    return False


RE_CHAPTER_SECTION_REF = re.compile(
    r"^(?:Chương|Mục)\s+(?:[IVXLCDM]+|\d+)\s+(?:của|quy\s+định|nêu\s+tại|tại|Luật|Nghị\s+định|Thông\s+tư)",
    re.IGNORECASE,
)


def _line_starts_structural(text: str) -> bool:
    s = text.strip()
    if not s:
        return False
    if RE_CHAPTER_SECTION_REF.match(s):
        return False
    return bool(
        RE_CHAPTER.match(s)
        or RE_SECTION.match(s)
        or RE_ARTICLE.match(s)
        or RE_CLAUSE.match(s)
        or RE_POINT.match(s)
        or RE_BULLET.match(s)
        or RE_APPENDIX.match(s)
        or RE_PREAMBLE_START.match(s)
        or s.startswith("“")
        or s.startswith('"')
    )


def _detect_unparsed_table_spans(lines: list[_PdfLine]) -> list[tuple[int, int]]:
    """Find contiguous spans (>= 3 lines) with multi-column wide-gap alignment not captured by find_tables."""
    spans: list[tuple[int, int]] = []
    n = len(lines)
    i = 0
    while i < n:
        if len(lines[i].column_chunks) >= 2 and not _line_starts_structural(lines[i].text):
            j = i + 1
            col2_x0s = [lines[i].column_chunks[1][0]]
            while j < n and len(lines[j].column_chunks) >= 2:
                # Check vertical proximity and column 2 alignment
                if lines[j].top - lines[j - 1].bottom > 30.0:
                    break
                c2x = lines[j].column_chunks[1][0]
                if abs(c2x - statistics.median(col2_x0s)) > 25.0:
                    break
                col2_x0s.append(c2x)
                j += 1
            if j - i >= 3:
                spans.append((i, j))
                i = j
                continue
        i += 1
    return spans


def _mask_digits(text: str) -> str:
    return re.sub(r"\d+", "#", text.strip())


def extract_pdf(
    path: str | Path,
    *,
    header_margin_ratio: float = 0.08,
    footer_margin_ratio: float = 0.07,
    scan_char_threshold: int = 50,
    max_gfm_cols: int = 12,
    exclude_pages: str | list[int] | set[int] | None = None,
) -> ExtractedDoc:
    """Extract PDF into the exact same ExtractedDoc intermediate representation as extract_docx."""
    pdf_path = Path(path)
    excluded_set = parse_page_ranges(exclude_pages)
    probe = probe_pdf(pdf_path, scan_char_threshold=scan_char_threshold, exclude_pages=excluded_set)
    if probe["fail_code"] == "can_ocr_hoac_loi_font":
        raise PdfExtractionError(
            "can_ocr_hoac_loi_font",
            "PDF failed quality probe (suspected scan or font encoding error): "
            + "; ".join(probe["fail_reasons"]),
            probe_report=probe,
        )

    warnings: list[ConversionWarning] = []
    if excluded_set:
        excluded_sorted = sorted(excluded_set)
        warnings.append(
            ConversionWarning(
                code="excluded_pages",
                message=f"Explicitly excluded {len(excluded_sorted)} page(s) from PDF extraction: {excluded_sorted}",
                location=f"page{excluded_sorted}",
                snippet="",
            )
        )
    if probe["suspected_garbled_ocr_pages"]:
        warnings.append(
            ConversionWarning(
                code="garbled_ocr_page",
                message=(
                    f"Page(s) {probe['suspected_garbled_ocr_pages']} appear to be scanned with broken ASCII OCR "
                    f"(0% Vietnamese diacritics + high OCR noise); manual OCR or DOCX source required"
                ),
                location=f"page{probe['suspected_garbled_ocr_pages']}",
                snippet="",
            )
        )

    dropped_stats: Counter[str] = Counter()
    if excluded_set:
        dropped_stats["excluded_pages"] = len(excluded_set)
    dropped_texts: list[str] = []

    def record_drop(category: str, text: str) -> None:
        dropped_stats[category] += 1
        t = normalize_unicode(text)
        if t:
            dropped_texts.append(t)

    # Pass 1a: compute document-wide body font size from body chars (above footnote separators!)
    raw_pages_info: list[dict[str, Any]] = []
    body_alpha_sizes: list[float] = []
    all_alpha_sizes: list[float] = []

    with pdfplumber.open(str(pdf_path)) as pdf:
        num_pages = len(pdf.pages)
        for p_idx, page in enumerate(pdf.pages, start=1):
            if p_idx in excluded_set:
                continue
            pw = float(page.width)
            ph = float(page.height)
            chars = page.chars or []
            tables_raw = _detect_tables_on_page(page, table_index_start=0, page_num=p_idx)
            table_bboxes = [tb[0] for tb in tables_raw]
            non_table_chars = [c for c in chars if not _char_in_bboxes(c, table_bboxes)]
            fn_sep_y = _find_footnote_separator_y(page, ph, pw)

            for c in non_table_chars:
                if c.get("text", "").strip().isalpha():
                    sz = float(c["size"])
                    all_alpha_sizes.append(sz)
                    if fn_sep_y is None or float(c["top"]) < fn_sep_y - 2.0:
                        body_alpha_sizes.append(sz)

            raw_pages_info.append(
                {
                    "page": p_idx,
                    "width": pw,
                    "height": ph,
                    "non_table_chars": non_table_chars,
                    "tables": tables_raw,
                    "fn_sep_y": fn_sep_y,
                }
            )

    doc_body_size = (
        statistics.median(body_alpha_sizes)
        if body_alpha_sizes
        else (statistics.median(all_alpha_sizes) if all_alpha_sizes else 12.0)
    )

    # Pass 1b: group chars into visual lines using document-wide doc_body_size
    page_data: list[dict[str, Any]] = []
    for info in raw_pages_info:
        lines = _group_chars_into_lines(
            info["non_table_chars"], info["page"], info["width"], doc_body_size
        )
        page_data.append(
            {
                "page": info["page"],
                "width": info["width"],
                "height": info["height"],
                "body_size": doc_body_size,
                "lines": lines,
                "tables": info["tables"],
                "fn_sep_y": info["fn_sep_y"],
            }
        )

    def _is_in_footnote_zone(ln: _PdfLine, fn_sep_y: float | None) -> bool:
        return fn_sep_y is not None and ln.top >= fn_sep_y - 2.0 and ln.font_size <= doc_body_size - 1.0

    # Pass 2: detect repeating margin header/footer patterns across pages (excluding footnote blocks!)
    margin_pattern_pages: dict[str, set[int]] = {}
    for pd in page_data:
        pno = pd["page"]
        ph = pd["height"]
        fn_sep_y = pd["fn_sep_y"]
        hdr_lim = ph * header_margin_ratio
        ftr_lim = ph * (1.0 - footer_margin_ratio)
        for ln in pd["lines"]:
            if _is_in_footnote_zone(ln, fn_sep_y):
                continue
            if ln.top < hdr_lim or ln.bottom > ftr_lim:
                masked = _mask_digits(ln.text)
                if masked:
                    margin_pattern_pages.setdefault(masked, set()).add(pno)

    repeating_margin_patterns = {
        pat
        for pat, pages_set in margin_pattern_pages.items()
        if len(pages_set) >= (2 if num_pages >= 2 else 999)
    }

    # Pass 3: per-page filtering (headers/footers/page_num/cong_bao/digital_sig) & footnote extraction
    footnotes_by_num: dict[str, str] = {}
    footnote_pages_set: set[int] = set()
    active_fn_num: str | None = None

    filtered_pages: list[dict[str, Any]] = []
    seen_any_article = False
    in_end_signature = False

    for pd in page_data:
        pno = pd["page"]
        ph = pd["height"]
        pw = pd["width"]
        fn_sep_y = pd["fn_sep_y"]
        hdr_lim = ph * header_margin_ratio
        ftr_lim = ph * (1.0 - footer_margin_ratio)
        lines: list[_PdfLine] = pd["lines"]
        total_lines_on_page = len(lines)
        dropped_on_page = 0

        # Step 3a: Drop margin headers/footers, page numbers, Công báo, digital signature stamps
        kept_lines: list[_PdfLine] = []
        for ln in lines:
            txt = ln.text.strip()
            if not txt and ln.leading_footnote_num is None:
                continue
            in_fn_zone = _is_in_footnote_zone(ln, fn_sep_y)
            in_margin = (ln.top < hdr_lim) or (ln.bottom > ftr_lim)

            if in_margin and (RE_PAGE_NUM_ONLY.match(txt) or is_page_number_or_cong_bao(txt)):
                cat = "cong_bao" if RE_CONG_BAO.match(txt) else "page_number"
                record_drop(cat, txt)
                dropped_on_page += 1
                continue
            if (
                in_margin
                and not in_fn_zone
                and _mask_digits(txt) in repeating_margin_patterns
                and not _line_starts_structural(txt)
            ):
                record_drop("header_footer", txt)
                dropped_on_page += 1
                continue
            if RE_CONG_BAO.match(txt):
                record_drop("cong_bao", txt)
                dropped_on_page += 1
                continue
            if is_digital_signature_line(txt):
                record_drop("digital_signature", txt)
                dropped_on_page += 1
                continue
            if is_national_motto_or_separator(txt):
                record_drop("national_motto", txt)
                dropped_on_page += 1
                continue
            kept_lines.append(ln)

        # Warn if a page dropped unusually many lines (excluding end-of-doc signature block)
        if total_lines_on_page >= 8 and dropped_on_page >= 6 and (dropped_on_page / total_lines_on_page) > 0.25:
            warnings.append(
                ConversionWarning(
                    code="excessive_dropped_lines",
                    message=f"Page {pno} dropped {dropped_on_page}/{total_lines_on_page} lines as header/footer/noise",
                    location=f"page[{pno}]",
                    snippet="",
                )
            )

        # Step 3b: Separate footnote lines on this page
        fn_sep_y = pd["fn_sep_y"]
        fn_lines: list[_PdfLine] = []
        body_lines: list[_PdfLine] = []

        if fn_sep_y is not None:
            for ln in kept_lines:
                if ln.top >= fn_sep_y - 2.0 and ln.font_size <= doc_body_size - 1.0:
                    fn_lines.append(ln)
                else:
                    body_lines.append(ln)
        else:
            # Fallback: scan bottom-up for smaller-font footnote block (including cross-page footnote continuation)
            split_idx = len(kept_lines)
            for idx in range(len(kept_lines) - 1, -1, -1):
                ln = kept_lines[idx]
                if ln.font_size <= doc_body_size - 1.2 and ln.top > ph * 0.45:
                    split_idx = idx
                else:
                    break
            cand_fn = kept_lines[split_idx:]
            if cand_fn and (
                any(ln.leading_footnote_num is not None for ln in cand_fn)
                or any(re.match(r"^\d+\s+\S", ln.text) for ln in cand_fn[:2])
                or active_fn_num is not None
            ):
                body_lines = kept_lines[:split_idx]
                fn_lines = cand_fn
            else:
                body_lines = kept_lines

        # Parse footnote entries (preserving cross-page continuations!)
        if fn_lines:
            footnote_pages_set.add(pno)
            for fln in fn_lines:
                if fln.leading_footnote_num is not None:
                    active_fn_num = fln.leading_footnote_num
                    footnotes_by_num[active_fn_num] = fln.text
                else:
                    # Check bare leading digit only when no active footnote or non-clause footnote line
                    m_bare = re.match(r"^(\d{1,3})\s+(.+)$", fln.text)
                    if m_bare and active_fn_num is None:
                        active_fn_num = m_bare.group(1)
                        footnotes_by_num[active_fn_num] = m_bare.group(2).strip()
                    elif active_fn_num is not None:
                        prev_txt = footnotes_by_num.get(active_fn_num, "")
                        footnotes_by_num[active_fn_num] = (
                            f"{prev_txt} {fln.text}".strip() if prev_txt else fln.text
                        )
                    else:
                        # Orphan footnote text without number
                        key = f"p{pno}"
                        footnotes_by_num[key] = (
                            f"{footnotes_by_num.get(key, '')} {fln.text}".strip()
                        )
        else:
            # No footnote block on this page -> reset cross-page continuation
            active_fn_num = None

        # Step 3c: Filter end-of-document verification / signature block (preserving PHỤ LỤC after!)
        post_sig_lines: list[_PdfLine] = []
        for ln in body_lines:
            txt = ln.text.strip()
            if RE_ARTICLE.match(txt):
                seen_any_article = True
            if in_end_signature and RE_APPENDIX.match(txt) and len(txt) <= 200:
                in_end_signature = False
            if in_end_signature:
                record_drop("verification_signature", txt)
                continue
            if seen_any_article and is_signature_start_line(txt):
                in_end_signature = True
                record_drop("verification_signature", txt)
                continue
            post_sig_lines.append(ln)

        filtered_pages.append(
            {
                "page": pno,
                "width": pw,
                "height": ph,
                "lines": post_sig_lines,
                "tables": pd["tables"],
            }
        )

    # Pass 4: Compute typical body left margin and median line gap across document
    all_x0s = [
        round(ln.x0, 0)
        for fp in filtered_pages
        for ln in fp["lines"]
        if len(ln.text) > 35
    ]
    body_left_x0 = min(Counter(all_x0s).most_common(3), key=lambda kv: kv[0])[0] if all_x0s else 72.0

    line_gaps: list[float] = []
    for fp in filtered_pages:
        ls = fp["lines"]
        for k in range(1, len(ls)):
            g = ls[k].top - ls[k - 1].bottom
            if 0.0 <= g <= 20.0:
                line_gaps.append(g)
    median_gap = statistics.median(line_gaps) if line_gaps else 4.0

    # Pass 5: Build ordered ParagraphBlocks and TableBlocks per page, detecting unparsed tables & hyphens
    raw_blocks: list[ParagraphBlock | TableBlock] = []
    block_idx = 0
    table_idx = 0
    boilerplate_tables = 0
    content_tables = 0
    hyphen_locs: list[str] = []
    pending_quote_for_merge = False

    def flush_para_group(grp: list[_PdfLine]) -> None:
        nonlocal block_idx, pending_quote_for_merge
        if not grp:
            return
        joined_parts: list[str] = []
        all_sup_refs: list[str] = []
        for idx_g, g in enumerate(grp):
            all_sup_refs.extend(g.sup_refs)
            if idx_g == 0:
                joined_parts.append(g.text)
            else:
                prev_s = joined_parts[-1]
                if RE_END_OF_LINE_HYPHEN.search(prev_s):
                    # Requirement 4: do NOT remove end-of-line hyphen; keep verbatim and record WARN
                    hyphen_locs.append(f"page[{g.page}]: {prev_s[-20:]} / {g.text[:20]}")
                    joined_parts.append(g.text)
                else:
                    joined_parts.append(g.text)

        full_text = normalize_unicode(" ".join(joined_parts))
        first = grp[0]
        last = grp[-1]
        all_bold = all(g.is_bold for g in grp)
        all_italic = all(g.is_italic for g in grp)
        leading_bold = first.leading_bold
        bold_prefix = first.bold_prefix_text
        if all_bold:
            bold_prefix = full_text
        elif leading_bold and len(grp) > 1 and grp[1].leading_bold and first.is_bold:
            bold_prefix = normalize_unicode(f"{first.text} {grp[1].bold_prefix_text}")

        bbox = (
            min(g.x0 for g in grp),
            min(g.top for g in grp),
            max(g.x1 for g in grp),
            max(g.bottom for g in grp),
        )
        pblk = ParagraphBlock(
            index=block_idx,
            text=full_text,
            raw_text=full_text,
            is_bold=all_bold,
            leading_bold=leading_bold,
            bold_prefix_text=bold_prefix,
            is_italic=all_italic,
            alignment=first.alignment,
            font_size=first.font_size,
            font_name=first.font_name,
            page=first.page,
            page_end=last.page,
            bbox=bbox,
        )
        # Store referenced footnote numbers temporarily in style_name/attr via dict below
        pblk._pdf_sup_refs = all_sup_refs  # type: ignore[attr-defined]
        raw_blocks.append(pblk)
        block_idx += 1
        pending_quote_for_merge = bool(re.search(r"như\s+sau\s*:\s*$", full_text, re.IGNORECASE))

    for fp in filtered_pages:
        pno = fp["page"]
        lines: list[_PdfLine] = fp["lines"]
        tables_on_page = fp["tables"]

        # Detect suspicious unparsed table regions among non-table lines
        unparsed_spans = _detect_unparsed_table_spans(lines)
        unparsed_map: dict[int, int] = {s: e for s, e in unparsed_spans}

        # Interleave lines and tables in strict vertical top order
        events: list[tuple[float, str, Any]] = []
        i = 0
        while i < len(lines):
            if i in unparsed_map:
                end_i = unparsed_map[i]
                span_lines = lines[i:end_i]
                events.append((span_lines[0].top, "unparsed_table", span_lines))
                i = end_i
            else:
                events.append((lines[i].top, "line", lines[i]))
                i += 1
        for bbox, matrix in tables_on_page:
            events.append((bbox[1], "table", (bbox, matrix)))
        events.sort(key=lambda ev: ev[0])

        cur_grp: list[_PdfLine] = []
        for _, ev_kind, payload in events:
            if ev_kind == "table":
                flush_para_group(cur_grp)
                cur_grp = []
                bbox, matrix = payload
                # Check cross-page table continuation: previous block was a TableBlock ending on page pno-1 with same column count
                if (
                    raw_blocks
                    and isinstance(raw_blocks[-1], TableBlock)
                    and (raw_blocks[-1].page_end or raw_blocks[-1].page) == pno - 1
                    and raw_blocks[-1].table.num_cols == max((len(r) for r in matrix), default=0)
                    and raw_blocks[-1].bbox is not None
                    and abs(raw_blocks[-1].bbox[0] - bbox[0]) < 25.0
                ):
                    prev_tb = raw_blocks[-1]
                    prev_raw_matrix: list[list[str | None]] = getattr(
                        prev_tb,
                        "_pdf_raw_matrix",
                        [[c.text for c in r] for r in prev_tb.table.rows],
                    )
                    append_rows = list(matrix)
                    # Deduplicate repeating table header row across page break when table has a real header
                    if prev_tb.table.has_header and prev_tb.table.grid and append_rows:
                        prev_hdr = [normalize_unicode(c).lower() for c in prev_tb.table.grid[0]]
                        cur_first = [normalize_unicode(c or "").lower() for c in append_rows[0]]
                        if len(cur_first) == len(prev_hdr) and cur_first == prev_hdr:
                            record_drop(
                                "repeated_table_header",
                                " ".join(c for c in append_rows[0] if c),
                            )
                            append_rows = append_rows[1:]
                    merged_matrix = prev_raw_matrix + append_rows
                    prev_tb.table = build_parsed_table_from_matrix(
                        merged_matrix,
                        table_index=prev_tb.table.index,
                        max_gfm_cols=max_gfm_cols,
                        check_boilerplate=True,
                        page=prev_tb.page,
                    )
                    prev_tb.page_end = pno
                    prev_tb._pdf_raw_matrix = merged_matrix  # type: ignore[attr-defined]
                    continue

                parsed_tbl = build_parsed_table_from_matrix(
                    matrix,
                    table_index=table_idx,
                    max_gfm_cols=max_gfm_cols,
                    check_boilerplate=True,
                    page=pno,
                )
                if parsed_tbl.is_boilerplate:
                    boilerplate_tables += 1
                    record_drop("boilerplate_table", parsed_tbl.raw_text)
                else:
                    content_tables += 1
                tb_obj = TableBlock(
                    index=block_idx,
                    table=parsed_tbl,
                    page=pno,
                    page_end=pno,
                    bbox=bbox,
                )
                tb_obj._pdf_raw_matrix = list(matrix)  # type: ignore[attr-defined]
                raw_blocks.append(tb_obj)
                table_idx += 1
                block_idx += 1
                continue

            if ev_kind == "unparsed_table":
                flush_para_group(cur_grp)
                cur_grp = []
                span_lines: list[_PdfLine] = payload
                raw_txt = "\n".join(ln.text for ln in span_lines)
                marker = f"<!-- bang-can-ra-soat trang {pno} -->\n{raw_txt}"
                warnings.append(
                    ConversionWarning(
                        code="unparsed_table_region",
                        message=f"Suspected tabular region on page {pno} ({len(span_lines)} rows) could not be parsed into structured table",
                        location=f"page[{pno}]",
                        snippet=span_lines[0].text[:100],
                    )
                )
                pblk = ParagraphBlock(
                    index=block_idx,
                    text=marker,
                    raw_text=raw_txt,
                    page=pno,
                    page_end=pno,
                )
                pblk._pdf_sup_refs = [r for ln in span_lines for r in ln.sup_refs]  # type: ignore[attr-defined]
                raw_blocks.append(pblk)
                block_idx += 1
                continue

            # Regular visual line: decide whether to continue cur_grp or start a new paragraph
            ln: _PdfLine = payload
            if not cur_grp:
                cur_grp = [ln]
                continue

            prev = cur_grp[-1]
            vgap = ln.top - prev.bottom
            starts_new = False

            if _line_starts_structural(ln.text):
                starts_new = True
            elif ln.alignment == "center" and prev.alignment != "center":
                starts_new = True
            elif prev.alignment == "center" and ln.alignment != "center":
                starts_new = True
            elif prev.alignment == "center" and ln.alignment == "center":
                # Keep "Chương I" and "NHỮNG QUY ĐỊNH CHUNG" as 2 lines so classify merges them cleanly
                if RE_CHAPTER.match(prev.text) or RE_SECTION.match(prev.text) or RE_APPENDIX.match(prev.text):
                    starts_new = True
                elif vgap > max(8.0, 1.8 * median_gap):
                    starts_new = True
            elif prev.is_bold and not ln.is_bold:
                # Heading (bold) followed by normal body text -> new paragraph
                starts_new = True
            elif not prev.is_bold and ln.is_bold and len(ln.text) <= 200:
                starts_new = True
            elif vgap > max(7.5, 1.55 * median_gap):
                starts_new = True
            elif ln.x0 > body_left_x0 + 12.0 and not (prev.is_bold and ln.is_bold and RE_ARTICLE.match(cur_grp[0].text)):
                # First-line paragraph indent (except wrapped bold Điều title!)
                starts_new = True

            # Special case: wrapped bold Điều title (e.g. "Điều 56. Sửa đổi ... có" + "liên quan")
            if (
                starts_new
                and prev.is_bold
                and ln.is_bold
                and RE_ARTICLE.match(cur_grp[0].text)
                and not _line_starts_structural(ln.text)
                and vgap <= max(10.0, 2.0 * median_gap)
            ):
                starts_new = False

            if starts_new:
                flush_para_group(cur_grp)
                cur_grp = [ln]
            else:
                cur_grp.append(ln)

        flush_para_group(cur_grp)

    # Pass 6: Cross-page paragraph joining (e.g. paragraph/Điều split across page break)
    merged_blocks: list[ParagraphBlock | TableBlock] = []
    for blk in raw_blocks:
        if (
            merged_blocks
            and isinstance(merged_blocks[-1], ParagraphBlock)
            and isinstance(blk, ParagraphBlock)
            and merged_blocks[-1].page_end is not None
            and blk.page is not None
            and blk.page == merged_blocks[-1].page_end + 1
            and not _line_starts_structural(blk.text)
            and not blk.text.startswith("<!-- bang-can-ra-soat")
            and not merged_blocks[-1].text.startswith("<!-- bang-can-ra-soat")
            and not merged_blocks[-1].is_bold
            and not blk.is_bold
            and (blk.bbox is None or blk.bbox[0] <= body_left_x0 + 10.0)
            and not re.search(r"[\.;:?!\”\"]\s*$", merged_blocks[-1].text)
        ):
            prev_b = merged_blocks[-1]
            if RE_END_OF_LINE_HYPHEN.search(prev_b.text):
                hyphen_locs.append(f"page[{prev_b.page_end}->{blk.page}]: {prev_b.text[-20:]} / {blk.text[:20]}")
            prev_b.text = normalize_unicode(f"{prev_b.text} {blk.text}")
            prev_b.raw_text = prev_b.text
            prev_b.page_end = blk.page_end or blk.page
            prev_refs = getattr(prev_b, "_pdf_sup_refs", [])
            cur_refs = getattr(blk, "_pdf_sup_refs", [])
            prev_b._pdf_sup_refs = prev_refs + cur_refs  # type: ignore[attr-defined]
        else:
            merged_blocks.append(blk)

    # Re-index blocks & attach FootnoteRef objects + check footnote reference/orphan integrity & headerless tables
    referenced_fn_nums: set[str] = set()
    appendix_pages_set: set[int] = set()
    in_app_scan = False
    for idx_m, blk in enumerate(merged_blocks):
        blk.index = idx_m
        if isinstance(blk, TableBlock):
            if not blk.table.is_boilerplate and not blk.table.has_header and blk.table.grid:
                warnings.append(
                    ConversionWarning(
                        code="bang_khong_co_tieu_de",
                        message=(
                            f"Table #{blk.table.index + 1} on page {blk.page} has no detected header row "
                            f"(row 0 appears to be data); emitted empty GFM header row"
                        ),
                        location=f"page[{blk.page}].table[{blk.table.index}]",
                        snippet=" | ".join(blk.table.grid[0])[:100],
                    )
                )
            continue
        if isinstance(blk, ParagraphBlock):
            if RE_APPENDIX.match(blk.text) and len(blk.text) <= 200:
                in_app_scan = True
            if in_app_scan and blk.page is not None:
                appendix_pages_set.add(blk.page)
            sup_refs: list[str] = getattr(blk, "_pdf_sup_refs", [])
            for ref_num in sup_refs:
                referenced_fn_nums.add(ref_num)
                if ref_num in footnotes_by_num:
                    blk.footnotes.append(
                        FootnoteRef(
                            fn_id=ref_num,
                            label=f"[{ref_num}]",
                            text=footnotes_by_num[ref_num],
                        )
                    )
                else:
                    warnings.append(
                        ConversionWarning(
                            code="missing_footnote_body",
                            message=f"Superscript reference [{ref_num}] has no matching footnote body",
                            location=f"page[{blk.page}].paragraph[{idx_m}]",
                            snippet=blk.text[:100],
                        )
                    )

    for fn_num, fn_txt in footnotes_by_num.items():
        if fn_num not in referenced_fn_nums:
            warnings.append(
                ConversionWarning(
                    code="orphan_footnote",
                    message=f"Footnote [{fn_num}] has no matching inline superscript reference",
                    location=f"footnote[{fn_num}]",
                    snippet=fn_txt[:100],
                )
            )

    if hyphen_locs:
        warnings.append(
            ConversionWarning(
                code="end_of_line_hyphen",
                message=f"Preserved {len(hyphen_locs)} end-of-line hyphen(s) without auto-dehyphenating",
                location=", ".join(hyphen_locs[:5]) + (" ..." if len(hyphen_locs) > 5 else ""),
                snippet="",
            )
        )

    # Detect so_hieu from initial blocks
    detected_so_hieu: str | None = None
    pat_sh = re.compile(
        r"(?:Số|Luật\s+số|Nghị\s+định\s+số|Thông\s+tư\s+số|Quyết\s+định\s+số)\s*[:\s]\s*([A-Z0-9]+/[0-9]{4}/[A-ZĐ0-9\-]+)",
        re.IGNORECASE,
    )
    for blk in merged_blocks[:15]:
        t = blk.text if isinstance(blk, ParagraphBlock) else blk.table.raw_text
        m = pat_sh.search(t)
        if m:
            detected_so_hieu = normalize_unicode(m.group(1))
            break

    return ExtractedDoc(
        source_path=pdf_path,
        blocks=merged_blocks,
        header_footer_texts=set(),
        warnings=warnings,
        total_tables=table_idx,
        boilerplate_tables=boilerplate_tables,
        content_tables=content_tables,
        detected_so_hieu=detected_so_hieu,
        source_type="pdf",
        dropped_line_stats=dict(dropped_stats),
        dropped_texts=dropped_texts,
        probe_report=probe,
        footnote_pages=sorted(footnote_pages_set),
        appendix_pages=sorted(appendix_pages_set),
    )
