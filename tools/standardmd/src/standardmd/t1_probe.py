"""T1: Page-level probing for character counts, printed page labels, blank/image pages and garbled fonts."""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from typing import Any

import pdfplumber

from standardmd import SCHEMA_VERSION

RE_CID = re.compile(r"\(cid:\d+\)")
OCR_GARBAGE_CHARS = set("~\\{}^|`µ<>")
RE_WEIRD_OCR_WORD = re.compile(r"[A-Za-z][0-9~\\{}<>][A-Za-z]|[a-z][A-Z][a-z]")

# Nhãn trang in cô lập ở lề trên hoặc lề dưới (chỉ nhận khi có bằng chứng rõ ràng)
RE_PRINTED_PAGE_ARABIC = re.compile(r"^(?:[-–—]\s*)?(\d{1,4})(?:\s*[-–—])?$")
RE_PRINTED_PAGE_PREFIXED = re.compile(r"^(?:trang|page|tr\.|p\.)\s*(\d{1,4}|[ivxlcdm]+)$", re.IGNORECASE)
RE_PRINTED_PAGE_ROMAN = re.compile(r"^(?:[-–—]\s*)?([ivxlcdm]{1,6})(?:\s*[-–—])?$", re.IGNORECASE)
RE_PRINTED_PAGE_ANNEX = re.compile(r"^([A-Z]-\d{1,3})$")

_VALID_ROMAN = {
    "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x",
    "xi", "xii", "xiii", "xiv", "xv", "xvi", "xvii", "xviii", "xix", "xx",
}


def count_garbled_and_broken_diacritics(text: str) -> tuple[int, int, int]:
    """Return `(cid_count, garbled_char_count, broken_diacritic_count)` for page text."""
    cid_matches = RE_CID.findall(text)
    cid_count = len(cid_matches)
    stripped = RE_CID.sub("", text)

    garbled_chars = 0
    broken_diacritics = 0

    for ch in stripped:
        if ch in OCR_GARBAGE_CHARS or ("\ue000" <= ch <= "\uf8ff"):
            garbled_chars += 1
        elif unicodedata.category(ch) == "Mn":
            # Dấu tổ hợp (combining mark) đứng rời trong PDF thường là dấu hiệu font/NFD vỡ
            broken_diacritics += 1

    # Các từ có chữ cái kẹp ký tự lạ hoặc hoa-thường bất thường (vd "Tiêu ch4ẩn", "dNộ")
    weird_words = RE_WEIRD_OCR_WORD.findall(stripped)
    garbled_chars += len(weird_words)

    # Ký tự '?' nằm giữa 2 chữ cái (vd "Ti?ng Vi?t") là lỗi mất dấu/encoding cổ điển
    mid_q = re.findall(r"[A-Za-zÀ-ỹĐđ]\?[A-Za-zÀ-ỹĐđ]", stripped)
    broken_diacritics += len(mid_q)

    return cid_count, garbled_chars, broken_diacritics


def _detect_printed_page_label(page: pdfplumber.page.Page) -> str | None:
    """Detect printed page label ONLY from isolated top/bottom margin lines (never guesses)."""
    words = page.extract_words(extra_attrs=[]) or []
    if not words:
        return None
    height = float(page.height or 0)
    if height <= 0:
        return None

    top_band = height * 0.12
    bottom_band = height * 0.88

    # Gom word ở vùng lề trên & dưới theo dòng gần nhất (lệch <= 4pt)
    margin_words = [w for w in words if float(w["top"]) <= top_band or float(w["bottom"]) >= bottom_band]
    if not margin_words:
        return None

    lines: list[list[dict[str, Any]]] = []
    for w in sorted(margin_words, key=lambda x: (round(float(x["top"]) / 4.0), float(x["x0"]))):
        if not lines or abs(float(w["top"]) - float(lines[-1][0]["top"])) > 4.0:
            lines.append([w])
        else:
            lines[-1].append(w)

    # Ưu tiên lề dưới rồi lề trên; chỉ nhận nếu cả dòng ngắn (< 24 ký tự) khớp pattern nhãn trang
    candidates = sorted(
        lines,
        key=lambda ln: (0 if float(ln[0]["bottom"]) >= bottom_band else 1, -float(ln[0]["bottom"])),
    )
    for ln in candidates:
        text = " ".join(str(w["text"]) for w in sorted(ln, key=lambda x: float(x["x0"]))).strip()
        if not text or len(text) > 24:
            continue
        m_pref = RE_PRINTED_PAGE_PREFIXED.match(text)
        if m_pref:
            return m_pref.group(1)
        m_annex = RE_PRINTED_PAGE_ANNEX.match(text)
        if m_annex:
            return m_annex.group(1)
        m_ar = RE_PRINTED_PAGE_ARABIC.match(text)
        if m_ar:
            val = int(m_ar.group(1))
            if 1 <= val <= 2000:
                return str(val)
        m_rom = RE_PRINTED_PAGE_ROMAN.match(text)
        if m_rom and m_rom.group(1).lower() in _VALID_ROMAN:
            return m_rom.group(1).lower()
    return None


def probe_pdf_pages(pdf_path: Path) -> dict[str, Any]:
    """Run T1 page-by-page probing on `pdf_path` (flags & metrics only, never drops pages)."""
    pages_out: list[dict[str, Any]] = []
    total_chars = 0
    total_garbled = 0
    total_broken = 0

    with pdfplumber.open(pdf_path) as pdf:
        total_pages = len(pdf.pages)
        for idx, page in enumerate(pdf.pages):
            pdf_page_index = idx + 1
            raw_text = page.extract_text() or ""
            non_ws_chars = sum(1 for ch in raw_text if not ch.isspace())
            words = page.extract_words() or []
            word_count = len(words)
            image_count = len(page.images or [])

            cid_count, garbled_char_count, broken_diacritic_count = count_garbled_and_broken_diacritics(raw_text)
            printed_label = _detect_printed_page_label(page)

            flags: list[str] = []
            if non_ws_chars == 0 and image_count == 0:
                flags.append("blank")
            elif non_ws_chars < 20 and image_count > 0:
                flags.append("image_only")
            elif 0 < non_ws_chars < 80:
                flags.append("low_char_coverage")

            denom = max(non_ws_chars, 1)
            if cid_count >= 3 or (non_ws_chars > 0 and (garbled_char_count + cid_count) / denom >= 0.03):
                flags.append("garbled_font")
            if broken_diacritic_count >= 3 or (non_ws_chars > 0 and broken_diacritic_count / denom >= 0.02):
                flags.append("broken_vietnamese_diacritics")

            total_chars += non_ws_chars
            total_garbled += garbled_char_count + cid_count * 5
            total_broken += broken_diacritic_count

            pages_out.append(
                {
                    "pdf_page_index": pdf_page_index,
                    "printed_page_label": printed_label,
                    "char_count": non_ws_chars,
                    "word_count": word_count,
                    "image_count": image_count,
                    "cid_count": cid_count,
                    "garbled_char_count": garbled_char_count,
                    "broken_diacritic_count": broken_diacritic_count,
                    "flags": flags,
                    "is_anomalous": len(flags) > 0,
                }
            )

    anomalous_pages = sum(1 for p in pages_out if p["is_anomalous"])
    blank_pages = sum(1 for p in pages_out if "blank" in p["flags"])
    image_only_pages = sum(1 for p in pages_out if "image_only" in p["flags"])
    garbled_pages = sum(1 for p in pages_out if "garbled_font" in p["flags"])
    broken_diacritic_pages = sum(1 for p in pages_out if "broken_vietnamese_diacritics" in p["flags"])
    low_char_coverage_pages = sum(1 for p in pages_out if "low_char_coverage" in p["flags"])

    text_pages = sum(1 for p in pages_out if p["char_count"] >= 80)
    text_coverage_ratio = round(text_pages / total_pages, 4) if total_pages > 0 else 0.0
    garbled_ratio = round(total_garbled / max(total_chars, 1), 4)
    broken_diacritic_ratio = round(total_broken / max(total_chars, 1), 4)

    return {
        "schema_version": SCHEMA_VERSION,
        "total_pages": total_pages,
        "pages": pages_out,
        "summary": {
            "total_pages": total_pages,
            "anomalous_pages": anomalous_pages,
            "blank_pages": blank_pages,
            "image_only_pages": image_only_pages,
            "garbled_pages": garbled_pages,
            "broken_diacritic_pages": broken_diacritic_pages,
            "low_char_coverage_pages": low_char_coverage_pages,
            "total_chars": total_chars,
            "garbled_ratio": garbled_ratio,
            "broken_diacritic_ratio": broken_diacritic_ratio,
            "text_coverage_ratio": text_coverage_ratio,
        },
    }
