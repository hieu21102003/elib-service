"""T0: Read-only PDF directory scanning, SHA-256 deduplication and raw metadata candidate extraction."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pdfplumber

from standardmd import SCHEMA_VERSION
from standardmd.io_utils import sha256_file

# Nhận diện mã tiêu chuẩn thô (Python CHỈ xuất mã thô / candidate; KHÔNG triển khai lại
# lightNormalizeCode — nguồn sự thật chuẩn hóa nằm ở TypeScript).
# Dùng [ \t] thay cho \s để không bao giờ nối hai dòng khác nhau (vd "TCVN\nTCVN 14553-2:2025").
RE_STANDARD_CODE = re.compile(
    r"\b("
    r"(?:TCVN|QCVN|TCXD|TCXDVN|TCN|TCCS|ISO(?:/IEC)?|IEC|ASTM|EN|BS|JIS|DIN|AASHTO|ACI|ASCE|AWS|API|ASME|NFPA|GB/T|GB)"
    r"[ \t]*(?:(?!(?:TCVN|QCVN|TCXD|TCXDVN|TCN|TCCS|ISO|IEC|ASTM|EN|BS|JIS|DIN)\b)[A-Z]{1,4}[ \t]+)?\d+(?:[.\-]\d+)*(?:[ \t]*[:\-][ \t]*(?:19|20)\d{2})?"
    r"(?:[ \t]*/[ \t]*(?:AMD|COR|SĐ|SD)[ \t]*\d*(?:[ \t]*[:\-][ \t]*(?:19|20)\d{2})?)?"
    r")",
    re.IGNORECASE,
)

_VI_PRIMARY_PREFIX_RE = re.compile(r"^(?:TCVN|QCVN|TCXD|TCXDVN|TCN|TCCS)\b", re.IGNORECASE)
_INTL_EQUIV_PREFIX_RE = re.compile(r"^(?:ISO|IEC|EN|ASTM|BS|DIN|JIS|AASHTO|ACI|ASCE|GB)\b", re.IGNORECASE)

RE_YEAR = re.compile(r"(?<!\d)((?:19[5-9]\d|20[0-4]\d))(?!\d)")

_BOILERPLATE_TITLE_RE = re.compile(
    r"^(?:"
    r"TCVN|QCVN|TCXD|TCXDVN|"
    r"TIÊU CHUẨN QUỐC GIA|TIEU CHUAN QUOC GIA|"
    r"QUY CHUẨN KỸ THUẬT QUỐC GIA|QUY CHUẨN KỸ THUẬT|QUY CHUAN KY THUAT QUOC GIA|"
    r"VIETNAM NATIONAL STANDARD|NATIONAL STANDARD|"
    r"INTERNATIONAL STANDARD|CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM|"
    r"ĐỘC LẬP\s*-\s*TỰ DO\s*-\s*HẠNH PHÚC|"
    r"XUẤT BẢN LẦN\s*\d+|MỤC LỤC|CONTENTS|LỜI NÓI ĐẦU|FOREWORD|HÀ NỘI|HA NOI|"
    r"BẢN QUYỀN|COPYRIGHT"
    r")\b",
    re.IGNORECASE,
)

_EN_HINT_RE = re.compile(
    r"\b(standard|method|requirements|specification|testing|design|concrete|steel|water|safety|part|general)\b",
    re.IGNORECASE,
)
_VI_CHAR_RE = re.compile(r"[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]", re.IGNORECASE)


@dataclass(frozen=True)
class ScannedFile:
    path: Path
    relative_name: str
    file_sha256: str
    file_size_bytes: int
    duplicate_filenames: list[str]


def _raw_code_compare_key(raw: str) -> str:
    """Lightweight comparison key ONLY to compare filename vs page-1 candidates for conflict detection."""
    cleaned = re.sub(r"[^A-Z0-9]+", "", raw.upper())
    return cleaned


def _year_from_code(raw: str) -> int | None:
    m = re.search(r"[:\-]\s*((?:19[5-9]\d|20[0-4]\d))\b", raw)
    if m:
        return int(m.group(1))
    return None


def _strip_trailing_year(raw: str) -> str:
    return re.sub(r"[:\-]\s*(?:19[5-9]\d|20[0-4]\d)\b.*$", "", raw).strip()


def _detect_language(text: str) -> str:
    if _VI_CHAR_RE.search(text):
        return "vi"
    if _EN_HINT_RE.search(text):
        return "en"
    if re.search(r"[A-Za-z]", text):
        return "en"
    return "unknown"


def scan_pdf_directory(input_dir: Path) -> list[ScannedFile]:
    """Deterministically scan `input_dir` (read-only) for PDFs and deduplicate by SHA-256."""
    if not input_dir.is_dir():
        raise FileNotFoundError(f"Không tìm thấy thư mục PDF đầu vào: {input_dir}")

    pdf_paths = sorted(
        (p for p in input_dir.rglob("*") if p.is_file() and p.suffix.lower() == ".pdf"),
        key=lambda p: p.relative_to(input_dir).as_posix().lower(),
    )

    by_hash: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for pdf_path in pdf_paths:
        rel_name = pdf_path.relative_to(input_dir).as_posix()
        digest = sha256_file(pdf_path)
        if digest not in by_hash:
            by_hash[digest] = {
                "path": pdf_path,
                "relative_name": rel_name,
                "file_size_bytes": pdf_path.stat().st_size,
                "duplicate_filenames": [],
            }
            order.append(digest)
        else:
            by_hash[digest]["duplicate_filenames"].append(rel_name)

    return [
        ScannedFile(
            path=by_hash[d]["path"],
            relative_name=by_hash[d]["relative_name"],
            file_sha256=d,
            file_size_bytes=by_hash[d]["file_size_bytes"],
            duplicate_filenames=by_hash[d]["duplicate_filenames"],
        )
        for d in order
    ]


_PROSE_REF_LINE_RE = re.compile(
    r"\b(?:replaces|replaced\s+by|references|supersedes|superseded\s+by|thay\s+thế|viện\s+dẫn|tham\s+khảo)\b",
    re.IGNORECASE,
)


def _extract_codes_from_text(text: str, source: str, page_index: int | None) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    header_keys: set[str] = set()
    header_vi_bases: set[str] = set()
    header_has_intl = False

    if page_index == 1:
        for ln in lines[:6]:
            if len(ln) <= 75 and not _PROSE_REF_LINE_RE.search(ln):
                for m_hdr in RE_STANDARD_CODE.finditer(ln):
                    raw_hdr = re.sub(r"\s+", " ", m_hdr.group(1)).strip()
                    hk = _raw_code_compare_key(raw_hdr)
                    header_keys.add(hk)
                    if _VI_PRIMARY_PREFIX_RE.match(raw_hdr):
                        header_vi_bases.add(_raw_code_compare_key(_strip_trailing_year(raw_hdr)))
                    elif _INTL_EQUIV_PREFIX_RE.match(raw_hdr):
                        header_has_intl = True

    # Tiêu chuẩn Việt Nam chấp nhận tiêu chuẩn quốc tế (TCVN ... + ISO ... ở đầu trang bìa):
    # giữ mã Việt Nam làm mã chính (0.96), hạ mã quốc tế tương đương xuống 0.78 để không coi là xung đột.
    demote_intl_header = len(header_vi_bases) == 1 and header_has_intl

    for m in RE_STANDARD_CODE.finditer(text):
        raw = re.sub(r"\s+", " ", m.group(1)).strip()
        key = _raw_code_compare_key(raw)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        if source == "filename":
            conf = 0.88
        elif page_index == 1 and key in header_keys:
            if demote_intl_header and _INTL_EQUIV_PREFIX_RE.match(raw):
                conf = 0.78
            else:
                conf = 0.96
        elif page_index == 1:
            conf = 0.70
        else:
            conf = 0.65
        candidates.append(
            {
                "value_raw": raw,
                "source": source,
                "page_index": page_index,
                "confidence": conf,
            }
        )
    return candidates


def _extract_years_from_text(
    text: str,
    code_candidates: list[dict[str, Any]],
    source: str,
    page_index: int | None,
) -> list[dict[str, Any]]:
    years: list[dict[str, Any]] = []
    seen: set[int] = set()
    for c in code_candidates:
        y = _year_from_code(c["value_raw"])
        if y is not None and y not in seen:
            seen.add(y)
            base_conf = float(c.get("confidence") or 0.7)
            years.append(
                {
                    "value": y,
                    "source": source,
                    "page_index": page_index,
                    "confidence": round(min(0.96, base_conf), 2),
                }
            )
    if not years:
        for m in RE_YEAR.finditer(text):
            y = int(m.group(1))
            if y not in seen:
                seen.add(y)
                years.append(
                    {
                        "value": y,
                        "source": source,
                        "page_index": page_index,
                        "confidence": 0.86 if source == "filename" else 0.55,
                    }
                )
    return years


def _extract_title_candidates(page_texts: list[tuple[int, str]], filename_stem: str) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    seen: set[str] = set()

    for page_idx, text in page_texts:
        if page_idx > 2:
            break
        lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines()]
        for ln in lines:
            if len(ln) < 8 or len(ln) > 220:
                continue
            compact_spaced = re.sub(r"(?<=\b[A-Za-zÀ-ỹĐđ])\s+(?=[A-Za-zÀ-ỹĐđ]\b)", "", ln)
            if _BOILERPLATE_TITLE_RE.match(ln) or _BOILERPLATE_TITLE_RE.match(compact_spaced):
                continue
            # Bỏ qua dòng chỉ chứa mã tiêu chuẩn hoặc số trang
            stripped_code = RE_STANDARD_CODE.sub("", ln).strip(" :-–—./()[]")
            if len(stripped_code) < 6:
                continue
            if re.fullmatch(r"[\d\W]+", ln):
                continue
            norm_key = ln.lower()
            if norm_key in seen:
                continue
            seen.add(norm_key)
            candidates.append(
                {
                    "value": ln,
                    "language": _detect_language(ln),
                    "source": "first_pages",
                    "page_index": page_idx,
                    "confidence": 0.85 if page_idx == 1 else 0.65,
                }
            )
            if len(candidates) >= 5:
                break
        if len(candidates) >= 5:
            break

    # Fallback tên từ filename sau khi bỏ phần mã chuẩn
    stem_clean = RE_STANDARD_CODE.sub("", filename_stem.replace("_", " ")).strip(" -–—.")
    stem_clean = re.sub(r"\s+", " ", stem_clean).strip()
    if len(stem_clean) >= 6 and stem_clean.lower() not in seen:
        candidates.append(
            {
                "value": stem_clean,
                "language": _detect_language(stem_clean),
                "source": "filename",
                "page_index": None,
                "confidence": 0.5,
            }
        )

    return candidates


def extract_t0_metadata(
    pdf_path: Path,
    file_sha256: str,
    source_filename: str | None = None,
    duplicate_filenames: list[str] | None = None,
) -> dict[str, Any]:
    """Extract T0 raw metadata candidates from filename and first 3 pages of a PDF."""
    rel_name = source_filename or pdf_path.name
    file_size = pdf_path.stat().st_size
    stem = pdf_path.stem.replace("_", " ")

    page_texts: list[tuple[int, str]] = []
    with pdfplumber.open(pdf_path) as pdf:
        page_count = len(pdf.pages)
        for idx in range(min(3, page_count)):
            txt = pdf.pages[idx].extract_text() or ""
            page_texts.append((idx + 1, txt))

    fn_codes = _extract_codes_from_text(stem, "filename", None)
    fn_years = _extract_years_from_text(stem, fn_codes, "filename", None)

    page_codes: list[dict[str, Any]] = []
    page_years: list[dict[str, Any]] = []
    seen_page_code_keys: set[str] = set()
    seen_page_years: set[int] = set()
    for p_idx, p_txt in page_texts:
        c_list = _extract_codes_from_text(p_txt, "first_pages", p_idx)
        for c in c_list:
            k = _raw_code_compare_key(c["value_raw"])
            if k not in seen_page_code_keys:
                seen_page_code_keys.add(k)
                page_codes.append(c)
        for y in _extract_years_from_text(p_txt, c_list, "first_pages", p_idx):
            if y["value"] not in seen_page_years:
                seen_page_years.add(y["value"])
                page_years.append(y)

    code_candidates = fn_codes + page_codes
    year_candidates = fn_years + page_years
    title_candidates = _extract_title_candidates(page_texts, pdf_path.stem)

    ambiguity_reasons: list[str] = []

    if not code_candidates:
        ambiguity_reasons.append("no_code_candidate_found")

    # Kiểm tra mâu thuẫn mã giữa tên file và trang đầu (trang 1)
    page1_codes = [c for c in page_codes if c["page_index"] == 1]
    if len(fn_codes) > 1:
        ambiguity_reasons.append("multiple_codes_in_filename")
    if len(page1_codes) > 1:
        top_conf = max(c["confidence"] for c in page1_codes)
        equal_top = [c for c in page1_codes if c["confidence"] == top_conf]
        # Trang 1 có từ 2 mã chính khác base xuất hiện ngang nhau -> mơ hồ
        bases = {_raw_code_compare_key(_strip_trailing_year(c["value_raw"])) for c in equal_top}
        if len(bases) > 1:
            ambiguity_reasons.append("multiple_competing_codes_on_page_1")

    top_p1_codes = (
        [c for c in page1_codes if c["confidence"] == max(x["confidence"] for x in page1_codes)]
        if page1_codes
        else []
    )
    if fn_codes and top_p1_codes:
        fn_base = _raw_code_compare_key(_strip_trailing_year(fn_codes[0]["value_raw"]))
        p1_bases = {_raw_code_compare_key(_strip_trailing_year(c["value_raw"])) for c in top_p1_codes}
        if fn_base and fn_base not in p1_bases:
            ambiguity_reasons.append("filename_first_page_code_conflict")

    fn_year_vals = {y["value"] for y in fn_years if y["confidence"] >= 0.8}
    p1_high_years = [y for y in page_years if y["page_index"] == 1 and y["confidence"] >= 0.9]
    p1_year_vals = {y["value"] for y in p1_high_years}
    if fn_year_vals and p1_year_vals and fn_year_vals.isdisjoint(p1_year_vals):
        ambiguity_reasons.append("filename_first_page_year_conflict")

    # Chọn candidate nếu không có xung đột
    has_code_conflict = any(
        r in ambiguity_reasons
        for r in (
            "no_code_candidate_found",
            "multiple_codes_in_filename",
            "multiple_competing_codes_on_page_1",
            "filename_first_page_code_conflict",
        )
    )
    selected_code_raw: str | None = None
    if not has_code_conflict:
        if top_p1_codes:
            selected_code_raw = top_p1_codes[0]["value_raw"]
        elif fn_codes:
            selected_code_raw = fn_codes[0]["value_raw"]
        elif page_codes:
            selected_code_raw = page_codes[0]["value_raw"]

    selected_year: int | None = None
    if "filename_first_page_year_conflict" not in ambiguity_reasons:
        if selected_code_raw is not None and _year_from_code(selected_code_raw) is not None:
            selected_year = _year_from_code(selected_code_raw)
        elif p1_year_vals:
            selected_year = sorted(p1_year_vals)[0]
        elif fn_year_vals:
            selected_year = sorted(fn_year_vals)[0]

    if selected_year is None:
        ambiguity_reasons.append("missing_year_candidate")

    vi_titles = [t for t in title_candidates if t["language"] == "vi"]
    en_titles = [t for t in title_candidates if t["language"] == "en"]
    selected_title_vi = vi_titles[0]["value"] if vi_titles else None
    selected_title_en = en_titles[0]["value"] if en_titles else None
    if selected_title_vi is None and selected_title_en is None:
        if title_candidates:
            selected_title_vi = title_candidates[0]["value"]
        else:
            ambiguity_reasons.append("missing_title_candidate")

    if selected_code_raw and selected_year and (selected_title_vi or selected_title_en) and not ambiguity_reasons:
        metadata_confidence = 0.92
    elif selected_code_raw and not ambiguity_reasons:
        metadata_confidence = 0.72
    elif selected_code_raw:
        metadata_confidence = 0.45
    else:
        metadata_confidence = 0.15

    needs_manual_review = len(ambiguity_reasons) > 0

    return {
        "schema_version": SCHEMA_VERSION,
        "file_sha256": file_sha256,
        "source_filename": rel_name,
        "file_size_bytes": file_size,
        "page_count": page_count,
        "duplicate_filenames": list(duplicate_filenames or []),
        "code_candidates": code_candidates,
        "year_candidates": year_candidates,
        "title_candidates": title_candidates,
        "selected_code_raw": selected_code_raw,
        "selected_year": selected_year,
        "selected_title_vi": selected_title_vi,
        "selected_title_en": selected_title_en,
        "metadata_confidence": round(metadata_confidence, 3),
        "needs_manual_review": needs_manual_review,
        "ambiguity_reasons": ambiguity_reasons,
    }
