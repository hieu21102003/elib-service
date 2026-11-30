"""Text normalization, Unicode cleaning, slug generation, and boilerplate detection."""

from __future__ import annotations

import math
import re
import unicodedata
from collections import Counter
from typing import Any

# Forbidden characters that must not survive normalization
FORBIDDEN_ZERO_WIDTH = ("\u200b", "\u200c", "\u200d", "\ufeff", "\u2060")
FORBIDDEN_NBSP = ("\u00a0", "\u202f")
SOFT_HYPHEN = "\u00ad"

# Vietnamese transliteration table for filename slugs
_VIET_BASE_MAP = str.maketrans(
    {
        "Đ": "D",
        "đ": "d",
        "Ð": "D",
        "ð": "d",
    }
)

# Regex patterns for boilerplate lines
RE_NATIONAL_HEADER = re.compile(
    r"^CỘNG\s+H[ÒO][ÀA]\s+XÃ\s+HỘI\s+CHỦ\s+NGHĨA\s+VIỆT\s+NAM$",
    re.IGNORECASE,
)
RE_NATIONAL_MOTTO = re.compile(
    r"^Độc\s+lập\s*[-–—]\s*Tự\s+do\s*[-–—]\s*Hạnh\s+phúc$",
    re.IGNORECASE,
)
RE_DECORATIVE_LINE = re.compile(r"^[\s\-–—_=*·•\.]{3,}$")
RE_PAGE_NUMBER = re.compile(
    r"^(?:[-–—]?\s*\d{1,4}\s*[-–—]?|(?:Trang|Page)\s+\d+(?:\s*/\s*\d+|\s+of\s+\d+)?)$",
    re.IGNORECASE,
)
RE_CONG_BAO = re.compile(
    r"^(?:CÔNG\s+BÁO\s*/\s*Số\s+.*|Số\s+\d+(?:\s*\+\s*\d+)?.*CÔNG\s+BÁO.*)$",
    re.IGNORECASE,
)
RE_DOC_NUMBER_LINE = re.compile(
    r"^(?:Số|Luật\s+số|Nghị\s+định\s+số|Thông\s+tư\s+số|Quyết\s+định\s+số)\s*[:\s]\s*[\w/\-–Đđ]+$",
    re.IGNORECASE,
)
RE_PLACE_DATE_LINE = re.compile(
    r"^[A-ZĐÀ-Ỹ][^\n,]{1,40},\s*ngày\s+\d{1,2}\s+tháng\s+\d{1,2}\s+năm\s+\d{4}\.?$",
    re.IGNORECASE,
)
RE_SIGNATURE_START = re.compile(
    r"^(?:(?i:Nơi\s+nhận\s*:)|"
    r"XÁC\s+THỰC\s+VĂN\s+BẢN\s+HỢP\s+NHẤT(?:\s+.*)?|"
    r"VĂN\s+PHÒNG\s+QUỐC\s+HỘI(?:\s+CỘNG\s+H[ÒO][ÀA].*)?|"
    r"VAN\s+PHONG\s+QUOC\s+H.*|"
    r"TM\.\s*(?:CHÍNH\s+PHỦ|ỦY\s+BAN|QUỐC\s+HỘI|BỘ|HỘI\s+ĐỒNG)|"
    r"KT\.\s*(?:THỦ\s+TƯỚNG|BỘ\s+TRƯỞNG|CHỦ\s+TỊCH)|"
    r"CHỦ\s+TỊCH\s+QUỐC\s+HỘI|"
    r"CHỦ\s+NHIỆM|"
    r"THỦ\s+TƯỚNG|"
    r"PHÓ\s+THỦ\s+TƯỚNG|"
    r"BỘ\s+TRƯỞNG|"
    r"THỨ\s+TRƯỞNG|"
    r"CHÁNH\s+ÁN|"
    r"VIỆN\s+TRƯỞNG|"
    r"(?i:\(Đã\s+ký(?:\s+và\s+đóng\s+dấu)?\)))$"
)
RE_ARTICLE_HEADING_START = re.compile(r"^Điều\s+\d+[a-zđ]?(?:\.|:|\s|$)")
RE_DIGITAL_SIGNATURE = re.compile(
    r"(?:^Ký\s+bởi\s*:|^Người\s+ký\s*:|^Ngày\s+ký\s*:|^Thời\s+gian\s+ký\s*:|"
    r"^Đơn\s+vị\s+ký\s*:|^Cơ\s+quan\s+ký\s*:|"
    r"\bSignature\s+Valid\b|\bDigitally\s+signed\s+by\b|\bSigned\s+by\s*:|"
    r"^Chữ\s+ký\s+số\b)",
    re.IGNORECASE,
)
RE_APPENDIX_START = re.compile(
    r"^PHỤ\s+LỤC(?:\s+(?:[IVXLCDM]+|\d+|[A-Z]))?(?:\s*[\.:–-]?\s*.*)?$",
    re.IGNORECASE,
)
RE_CONSOLIDATED_INTRO = re.compile(
    r"được\s+sửa\s+đổi,\s*bổ\s+sung\s+bởi\s*:",
    re.IGNORECASE,
)
RE_PREAMBLE_OR_BODY_START = re.compile(
    r"^(?:Căn\s+cứ\s+|Theo\s+đề\s+nghị\s+của\s+|"
    r"Quốc\s+hội\s+ban\s+hành\s+|Chính\s+phủ\s+ban\s+hành\s+|"
    r"Chương\s+(?:[IVXLCDM]+|\d+)\b|"
    r"Mục\s+(?:[IVXLCDM]+|\d+)\b|"
    r"Điều\s+1\b)",
    re.IGNORECASE,
)
RE_PROTECTED_REPEAT = re.compile(
    r"^(?:Chương\s+|Mục\s+|Điều\s+\d|Phụ\s+lục\b|Chú\s+thích\s*:|\d+[a-zđ]?\.\s|[a-zđ]\)\s|-\s|[“\"])",
    re.IGNORECASE,
)


def so_hieu_to_slug(so_hieu: str) -> str:
    """Convert legal document number to ASCII filename slug.

    Example: 'TEST/0000/NĐ-CP' -> 'TEST-0000-ND-CP'
    """
    text = normalize_unicode(so_hieu).translate(_VIET_BASE_MAP)
    # Decompose accents and strip combining marks
    decomposed = unicodedata.normalize("NFD", text)
    ascii_text = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    ascii_text = ascii_text.replace("/", "-").replace("\\", "-").replace(" ", "-")
    ascii_text = re.sub(r"[^A-Za-z0-9._-]+", "-", ascii_text)
    ascii_text = re.sub(r"-{2,}", "-", ascii_text).strip("-")
    return ascii_text


def normalize_unicode(text: str) -> str:
    """Normalize text to clean Unicode NFC without NBSP, Eth, zero-width, or control chars."""
    if not text:
        return ""
    # Replace Icelandic Eth with Vietnamese D-stroke before NFC
    text = text.replace("\u00d0", "\u0110").replace("\u00f0", "\u0111")
    # Replace NBSP and narrow NBSP with regular space
    for ch in FORBIDDEN_NBSP:
        text = text.replace(ch, " ")
    # Remove zero-width characters and soft hyphen
    for ch in FORBIDDEN_ZERO_WIDTH:
        text = text.replace(ch, "")
    text = text.replace(SOFT_HYPHEN, "")
    # Normalize CRLF / CR to LF
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # Replace tabs with single space
    text = text.replace("\t", " ")
    # Remove stray C0/C1 control characters (keep \n)
    cleaned_chars: list[str] = []
    for ch in text:
        code = ord(ch)
        if ch == "\n":
            cleaned_chars.append(ch)
        elif code < 0x20 or (0x7F <= code <= 0x9F):
            continue
        else:
            cleaned_chars.append(ch)
    text = "".join(cleaned_chars)
    # Unicode NFC normalization
    text = unicodedata.normalize("NFC", text)
    # Collapse horizontal spaces per line and strip line edges
    lines = [re.sub(r" {2,}", " ", line).strip() for line in text.split("\n")]
    return "\n".join(lines).strip()


def find_forbidden_chars(text: str) -> list[dict[str, Any]]:
    """Scan text for forbidden characters or non-NFC normalization issues."""
    issues: list[dict[str, Any]] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        for col_no, ch in enumerate(line, start=1):
            code = ord(ch)
            reason: str | None = None
            if ch in ("\u00d0", "\u00f0"):
                reason = f"Icelandic Eth U+{code:04X} (should be Đ/đ)"
            elif ch in FORBIDDEN_NBSP:
                reason = f"NBSP U+{code:04X}"
            elif ch in FORBIDDEN_ZERO_WIDTH:
                reason = f"Zero-width char U+{code:04X}"
            elif ch == SOFT_HYPHEN:
                reason = "Soft hyphen U+00AD"
            elif code < 0x20 and ch not in ("\n", "\r", "\t"):
                reason = f"Control char U+{code:04X}"
            elif 0x7F <= code <= 0x9F:
                reason = f"Control char U+{code:04X}"
            if reason:
                issues.append(
                    {
                        "line": line_no,
                        "col": col_no,
                        "char": f"U+{code:04X}",
                        "reason": reason,
                        "snippet": line[:100],
                    }
                )
        if unicodedata.normalize("NFC", line) != line:
            issues.append(
                {
                    "line": line_no,
                    "col": 1,
                    "char": "NON-NFC",
                    "reason": "Line is not in Unicode NFC form",
                    "snippet": line[:100],
                }
            )
    return issues


def estimate_tokens(text: str, chars_per_token: float = 3.5) -> int:
    """Estimate token count using ceil(len(text) / chars_per_token)."""
    if not text:
        return 0
    return math.ceil(len(text) / chars_per_token)


def is_page_number_or_cong_bao(text: str) -> bool:
    s = text.strip()
    if not s:
        return False
    return bool(RE_PAGE_NUMBER.match(s) or RE_CONG_BAO.match(s))


def is_national_motto_or_separator(text: str) -> bool:
    s = text.strip()
    if not s:
        return False
    return bool(
        RE_NATIONAL_HEADER.match(s)
        or RE_NATIONAL_MOTTO.match(s)
        or RE_DECORATIVE_LINE.match(s)
    )


def is_boilerplate_header_table(cell_texts: list[str]) -> bool:
    """Detect Vietnamese legal top header layout table (agency + national motto + number/date)."""
    joined = "\n".join(normalize_unicode(c) for c in cell_texts if c.strip())
    if not joined:
        return False
    has_national = bool(
        re.search(r"CỘNG\s+H[ÒO][ÀA]\s+XÃ\s+HỘI\s+CHỦ\s+NGHĨA\s+VIỆT\s+NAM", joined, re.IGNORECASE)
        or re.search(r"Độc\s+lập\s*[-–—]\s*Tự\s+do\s*[-–—]\s*Hạnh\s+phúc", joined, re.IGNORECASE)
    )
    return has_national


def is_boilerplate_signature_table(cell_texts: list[str]) -> bool:
    """Detect Vietnamese legal bottom signature layout table (Nơi nhận + TM./Thủ tướng/Bộ trưởng)."""
    joined = "\n".join(normalize_unicode(c) for c in cell_texts if c.strip())
    if not joined:
        return False
    has_noi_nhan = bool(re.search(r"\bNơi\s+nhận\s*:", joined, re.IGNORECASE))
    has_signer = bool(
        re.search(
            r"\b(?:TM\.|KT\.|THỦ\s+TƯỚNG|BỘ\s+TRƯỞNG|CHỦ\s+TỊCH\s+QUỐC\s+HỘI|THỨ\s+TRƯỞNG|\(Đã\s+ký)",
            joined,
            re.IGNORECASE,
        )
    )
    # Typical signature block is short (<= 1500 chars) and contains Nơi nhận or signer title
    if len(joined) > 2000:
        return False
    return has_noi_nhan or (has_signer and len(cell_texts) <= 6)


def is_signature_start_line(text: str) -> bool:
    return bool(RE_SIGNATURE_START.match(text.strip()))


def detect_repeating_short_lines(
    paragraph_texts: list[str],
    min_repeats: int = 3,
    max_length: int = 120,
) -> set[str]:
    """Identify short lines repeating >= min_repeats times (likely running headers/footers)."""
    counts: Counter[str] = Counter()
    for raw in paragraph_texts:
        s = normalize_unicode(raw)
        if not s or len(s) > max_length or "\n" in s:
            continue
        if RE_PROTECTED_REPEAT.match(s):
            continue
        counts[s] += 1
    return {line for line, cnt in counts.items() if cnt >= min_repeats}


def is_digital_signature_line(text: str) -> bool:
    s = text.strip()
    if not s:
        return False
    return bool(RE_DIGITAL_SIGNATURE.search(s)) and len(s) <= 180


def is_top_boilerplate_line(text: str) -> bool:
    """Check if a line before the document body/preamble is part of the top header block."""
    s = text.strip()
    if not s:
        return True
    if is_national_motto_or_separator(s):
        return True
    if RE_DOC_NUMBER_LINE.match(s) or RE_PLACE_DATE_LINE.match(s):
        return True
    return False


def clean_blocks(
    blocks: list[Any],
    header_footer_texts: set[str] | None = None,
) -> tuple[list[Any], list[dict[str, Any]]]:
    """Clean extracted blocks by removing headers/footers, page numbers, motto, and signatures.

    Returns (cleaned_blocks, dropped_log).
    """
    hf_norm = {normalize_unicode(t) for t in (header_footer_texts or set()) if normalize_unicode(t)}
    para_texts = [
        b.text for b in blocks if getattr(b, "block_type", None) == "paragraph"
    ]
    repeated_short = detect_repeating_short_lines(para_texts)

    # First pass: locate where main body / preamble / consolidated intro starts,
    # and locate the final main-body Điều heading (stopping before any PHỤ LỤC,
    # since sample forms inside appendices may contain nested "Điều 1." lines).
    first_body_idx: int | None = None
    last_article_idx: int | None = None
    seen_appendix_in_scan = False
    for idx, blk in enumerate(blocks):
        if getattr(blk, "block_type", None) != "paragraph":
            continue
        txt = normalize_unicode(blk.text)
        if first_body_idx is None and (
            RE_PREAMBLE_OR_BODY_START.match(txt) or RE_CONSOLIDATED_INTRO.search(txt)
        ):
            first_body_idx = idx
        if last_article_idx is not None and RE_APPENDIX_START.match(txt):
            seen_appendix_in_scan = True
        if not seen_appendix_in_scan and RE_ARTICLE_HEADING_START.match(txt):
            last_article_idx = idx

    # Locate signature block(s): after at least one Điều, before PHỤ LỤC or EOF
    seen_article = False
    in_signature = False
    cleaned: list[Any] = []
    dropped: list[dict[str, Any]] = []

    for idx, blk in enumerate(blocks):
        btype = getattr(blk, "block_type", None)

        if btype == "table":
            tbl = blk.table
            if tbl.is_boilerplate:
                dropped.append(
                    {
                        "index": blk.index,
                        "type": "table",
                        "reason": tbl.boilerplate_reason or "boilerplate_table",
                    }
                )
                continue
            if in_signature:
                # Tables inside signature block are boilerplate unless an appendix starts
                dropped.append(
                    {
                        "index": blk.index,
                        "type": "table",
                        "reason": "table_in_signature_block",
                    }
                )
                continue
            cleaned.append(blk)
            continue

        # Paragraph block
        txt = normalize_unicode(blk.text)
        blk.text = txt
        if not txt:
            continue

        # Check appendix resumption (exits signature block!)
        if in_signature and RE_APPENDIX_START.match(txt):
            in_signature = False

        if in_signature:
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "signature_block",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Digital signature stamp lines
        if is_digital_signature_line(txt):
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "digital_signature",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Header / footer from Word sections
        if txt in hf_norm:
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "section_header_footer",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Repeating short lines (>= 3 occurrences)
        if txt in repeated_short:
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "repeated_running_line",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Page numbers / Công báo running lines
        if is_page_number_or_cong_bao(txt):
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "page_number_or_cong_bao",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # National header / motto / decorative separator anywhere
        if is_national_motto_or_separator(txt):
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "national_motto_or_separator",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Top header metadata lines before preamble/body starts (agency name, Số:, place/date, doc title)
        if first_body_idx is not None and idx < first_body_idx:
            # Everything before "Căn cứ..." / "Chương..." / "Điều 1" is top header / title
            # (title is rendered from frontmatter metadata into H1).
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "top_header_or_title",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        # Track whether we have entered main articles
        if RE_ARTICLE_HEADING_START.match(txt):
            seen_article = True

        # Detect start of signature block ONLY strictly after the final main-body Điều
        if (
            seen_article
            and last_article_idx is not None
            and idx > last_article_idx
            and is_signature_start_line(txt)
        ):
            in_signature = True
            dropped.append(
                {
                    "index": blk.index,
                    "type": "paragraph",
                    "reason": "signature_block_start",
                    "text": txt[:80],
                    "full_text": txt,
                }
            )
            continue

        cleaned.append(blk)

    return cleaned, dropped
