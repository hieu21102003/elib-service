"""T3: Build hierarchical clause tree, reconcile printed TOC, and extract ordered citations from t2-raw.json."""

from __future__ import annotations

import re
import statistics
from typing import Any

from standardmd import SCHEMA_VERSION
from standardmd.t0_scan import RE_STANDARD_CODE

RE_FOREWORD = re.compile(r"^(LỜI NÓI ĐẦU|FOREWORD|GIỚI THIỆU|INTRODUCTION)\b(.*)$", re.IGNORECASE)
RE_ANNEX = re.compile(
    r"^(?i:PHỤ\s*LỤC|ANNEX)\s+([A-Z]{1,2}|\d{1,2})"
    r"(?=$|\s|\(|[:.\-–—])"
    r"(?:\s*\(([^)]*)\))?"
    r"(?:\s*[:.\-–—]\s*(.*)|\s+(.*))?$"
)
RE_ANNEX_PAREN_ONLY = re.compile(r"^\(([^)]{2,40})\)$")
RE_NON_ANNEX_TITLE_LINE = re.compile(r"^(?:Hình|Bảng|Table|Figure|Chú thích|Note)\b", re.IGNORECASE)
RE_COMMENTARY = re.compile(r"^(?:GIẢI THÍCH|COMMENTARY|THUYẾT MINH)\b(.*)$", re.IGNORECASE)
RE_CLAUSE_WORD = re.compile(r"^(?:Điều|Clause|Section)\s+(\d+[a-z]?)(?:\s*[.:–—\-]\s*(.+))?$", re.IGNORECASE)
RE_ANNEX_SUBCLAUSE = re.compile(r"^([A-Z]\.\d+(?:\.\d+){0,3})\s+([A-ZÀ-ỸĐA-Za-z].+)$")
RE_NUMBERED_CLAUSE = re.compile(r"^(\d+(?:\.\d+){0,4})\s+([A-ZÀ-ỸĐA-Za-z].+)$")

RE_TOC_HEADER = re.compile(r"^(MỤC LỤC|TABLE OF CONTENTS|CONTENTS)\s*$", re.IGNORECASE)
RE_TOC_LINE = re.compile(r"^(.+?)\s*\.{2,}\s*(\d{1,4}|[ivxlcdm]+)\s*$", re.IGNORECASE)

RE_NORMATIVE_SEC = re.compile(r"(?:tài liệu viện dẫn|normative references)", re.IGNORECASE)
RE_INFORMATIVE_SEC = re.compile(r"(?:thư mục tài liệu tham khảo|bibliography|tài liệu tham khảo)", re.IGNORECASE)


def _detect_toc_pages(pages: list[dict[str, Any]]) -> tuple[set[int], list[str]]:
    toc_pages: set[int] = set()
    toc_titles: list[str] = []
    for p in pages:
        p_idx = int(p["pdf_page_index"])
        lines = [ln["text"].strip() for ln in p.get("body_lines", [])]
        has_toc_header = any(RE_TOC_HEADER.match(t) for t in lines)
        dotted = [t for t in lines if RE_TOC_LINE.match(t)]
        if has_toc_header or len(dotted) >= 3:
            toc_pages.add(p_idx)
            for d in dotted:
                m = RE_TOC_LINE.match(d)
                if m:
                    toc_titles.append(re.sub(r"\s+", " ", m.group(1)).strip())
    return toc_pages, toc_titles


def _median_body_font_size(pages: list[dict[str, Any]]) -> float:
    sizes = [
        float(ln.get("font_size") or 0)
        for p in pages
        for ln in p.get("body_lines", [])
        if not ln.get("in_table") and float(ln.get("font_size") or 0) > 0
    ]
    return statistics.median(sizes) if sizes else 11.0


def _classify_heading(
    ln: dict[str, Any],
    median_size: float,
    current_role: str,
    current_annex: str | None,
) -> dict[str, Any] | None:
    if ln.get("in_table") or ln.get("artifact_key"):
        return None
    fsize = float(ln.get("font_size") or 0)
    # Bỏ qua nhãn chữ nhỏ trong sơ đồ / chú thích đồ họa so với cỡ chữ thân bài
    if fsize > 0 and fsize < median_size - 1.5:
        return None
    text = re.sub(r"\s+", " ", ln["text"]).strip()
    if len(text) < 3 or len(text) > 160:
        return None

    is_emphasized = bool(ln.get("is_bold")) or fsize >= median_size + 0.8

    m_fw = RE_FOREWORD.match(text)
    if m_fw and (is_emphasized or len(text) <= 45):
        return {
            "clause_no": None,
            "title": text,
            "section_role": "foreword",
            "level": 1,
            "annex_prefix": None,
        }

    m_com = RE_COMMENTARY.match(text)
    if m_com and is_emphasized:
        return {
            "clause_no": None,
            "title": text,
            "section_role": "commentary",
            "level": 1,
            "annex_prefix": None,
        }

    m_an = RE_ANNEX.match(text)
    if m_an and (is_emphasized or m_an.group(2) is not None or len(text) <= 65):
        an_id = m_an.group(1).upper()
        paren_note = (m_an.group(2) or "").strip()
        title_tail = (m_an.group(3) or m_an.group(4) or "").strip()
        if title_tail:
            # Tránh nhận nhầm câu thân bài nhắc tới phụ lục ("Phụ lục F, và hai mẫu...") thành tiêu đề
            if title_tail[0] in ",.;:" or title_tail[0].islower():
                return None
            if not is_emphasized and title_tail.endswith(".") and len(title_tail) > 30:
                return None
        title = f"Phụ lục {an_id}"
        if paren_note:
            title += f" ({paren_note})"
        if title_tail:
            title += f" – {title_tail}"
        return {
            "clause_no": an_id,
            "title": title,
            "section_role": "annex",
            "level": 1,
            "annex_prefix": an_id,
            "needs_annex_subtitle_fold": not paren_note and not title_tail,
            "has_paren_note": bool(paren_note),
            "has_title_tail": bool(title_tail),
        }

    m_cw = RE_CLAUSE_WORD.match(text)
    if m_cw and is_emphasized:
        cno = m_cw.group(1)
        ctitle = (m_cw.group(2) or text).strip()
        return {
            "clause_no": cno,
            "title": ctitle,
            "section_role": "main" if current_role != "annex" else "annex",
            "level": 1,
            "annex_prefix": current_annex,
        }

    m_asub = RE_ANNEX_SUBCLAUSE.match(text)
    if m_asub and (current_role == "annex" or is_emphasized):
        cno = m_asub.group(1)
        ctitle = m_asub.group(2).strip()
        if is_emphasized or len(ctitle) <= 95:
            return {
                "clause_no": cno,
                "title": ctitle,
                "section_role": "annex",
                "level": cno.count(".") + 1,
                "annex_prefix": cno.split(".")[0],
            }

    m_num = RE_NUMBERED_CLAUSE.match(text)
    if m_num:
        cno = m_num.group(1)
        rest = m_num.group(2).strip()
        first_part = int(cno.split(".")[0])
        depth = cno.count(".") + 1
        # Tránh nhầm năm (2022 ...) hoặc số lượng (100 mẫu ...) thành tiêu đề điều khoản
        if first_part >= 100 or rest[0].islower():
            return None
        # Nếu là mục cấp 1 ("1 Phạm vi áp dụng") hoặc mục con ("4.1 ...", "4.1.5 ...")
        if depth == 1 and not is_emphasized and len(rest) > 85:
            return None
        if depth >= 2 and not is_emphasized and len(rest) > 110:
            return None
        if "." not in cno and not is_emphasized and not re.search(
            r"^(Phạm vi|Scope|Tài liệu|Normative|Thuật ngữ|Terms|Yêu cầu|Requirements|Phương pháp|Test|Thử nghiệm|Phân loại|Classification|Ghi nhãn|Marking)",
            rest,
            re.IGNORECASE,
        ):
            return None
        role = "annex" if current_role == "annex" else "main"
        return {
            "clause_no": cno,
            "title": rest,
            "section_role": role,
            "level": depth,
            "annex_prefix": current_annex if role == "annex" else None,
        }

    return None


def _norm_title_for_match(s: str) -> str:
    return re.sub(r"[^a-z0-9à-ỹđ]+", " ", s.lower()).strip()


def _build_toc_title_map(toc_titles: list[str]) -> dict[tuple[str, str], str]:
    """Extract exact titles per (section_role, clause_no) from printed TOC lines without inventing anything."""
    toc_map: dict[tuple[str, str], str] = {}
    for entry in toc_titles:
        text = re.sub(r"\s+", " ", entry).strip()
        if not text:
            continue

        m_an = RE_ANNEX.match(text)
        if m_an:
            an_id = m_an.group(1).upper()
            paren_note = (m_an.group(2) or "").strip()
            title_tail = (m_an.group(3) or m_an.group(4) or "").strip()
            title = f"Phụ lục {an_id}"
            if paren_note:
                title += f" ({paren_note})"
            if title_tail:
                title += f" – {title_tail}"
            toc_map.setdefault(("annex", an_id), title)
            continue

        m_asub = RE_ANNEX_SUBCLAUSE.match(text)
        if m_asub:
            toc_map.setdefault(("annex", m_asub.group(1)), m_asub.group(2).strip())
            continue

        m_cw = RE_CLAUSE_WORD.match(text)
        if m_cw:
            toc_map.setdefault(("main", m_cw.group(1)), (m_cw.group(2) or text).strip())
            continue

        m_num = RE_NUMBERED_CLAUSE.match(text)
        if m_num:
            toc_map.setdefault(("main", m_num.group(1)), m_num.group(2).strip())
    return toc_map


def build_t3_structure(t2_data: dict[str, Any], t1_data: dict[str, Any]) -> dict[str, Any]:
    """Build clause tree, TOC reconciliation and ordered citations solely from t2-raw.json + t1.json."""
    pages = t2_data.get("pages", [])
    t1_labels = {int(p["pdf_page_index"]): p.get("printed_page_label") for p in t1_data.get("pages", [])}
    median_size = _median_body_font_size(pages)
    toc_pages, toc_titles = _detect_toc_pages(pages)
    toc_title_map = _build_toc_title_map(toc_titles)

    sections: list[dict[str, Any]] = []
    line_to_section: dict[tuple[int, int], tuple[str, bool]] = {}

    stack: list[dict[str, Any]] = []
    current_role = "other"
    current_annex: str | None = None
    active_section: dict[str, Any] | None = None

    def _extend_stack_pages(page_idx: int, printed_label: str | None) -> None:
        for anc in stack:
            anc["pdf_page_end"] = page_idx
            if printed_label is not None:
                anc["printed_page_end"] = printed_label

    for p in pages:
        p_idx = int(p["pdf_page_index"])
        printed_lbl = p.get("printed_page_label") or t1_labels.get(p_idx)
        if p_idx in toc_pages:
            continue

        body_lines = p.get("body_lines", [])
        skip_line_indices: set[int] = set()
        for pos_in_page, ln in enumerate(body_lines):
            l_idx = int(ln["line_index"])
            if l_idx in skip_line_indices:
                continue
            heading = _classify_heading(ln, median_size, current_role, current_annex)
            if heading is not None:
                level = int(heading["level"])
                role = heading["section_role"]
                cno = heading["clause_no"]
                current_role = role
                current_annex = heading["annex_prefix"]

                # Nếu tiêu đề Phụ lục bị ngắt thành nhiều dòng ("Phụ lục F" / "(Quy định)" / "Tên phụ lục")
                consumed_sub_indices: list[int] = []
                if role == "annex" and (not heading.get("has_paren_note") or not heading.get("has_title_tail")):
                    has_paren = bool(heading.get("has_paren_note"))
                    has_tail = bool(heading.get("has_title_tail"))
                    for offset in (1, 2):
                        if pos_in_page + offset >= len(body_lines):
                            break
                        nxt = body_lines[pos_in_page + offset]
                        if nxt.get("in_table") or nxt.get("artifact_key"):
                            break
                        nxt_fsize = float(nxt.get("font_size") or 0)
                        if nxt_fsize > 0 and nxt_fsize < median_size - 0.5:
                            break
                        nxt_text = re.sub(r"\s+", " ", nxt["text"]).strip()
                        if not nxt_text:
                            continue
                        if _classify_heading(nxt, median_size, "annex", cno) is not None:
                            break
                        if RE_NON_ANNEX_TITLE_LINE.match(nxt_text):
                            break
                        m_p = RE_ANNEX_PAREN_ONLY.match(nxt_text)
                        if not has_paren and m_p:
                            heading["title"] += f" ({m_p.group(1).strip()})"
                            has_paren = True
                            consumed_sub_indices.append(int(nxt["line_index"]))
                            continue
                        nxt_emph = bool(nxt.get("is_bold")) or nxt_fsize >= median_size + 0.8
                        if (
                            not has_tail
                            and nxt_emph
                            and 3 <= len(nxt_text) <= 140
                            and not (nxt_text.endswith(".") and len(nxt_text) > 70)
                        ):
                            heading["title"] += f" – {nxt_text}"
                            has_tail = True
                            consumed_sub_indices.append(int(nxt["line_index"]))
                            continue
                        break

                ancestors: list[str] = []
                if cno and "." in str(cno):
                    parts = str(cno).split(".")
                    ancestors = [".".join(parts[:i]) for i in range(1, len(parts))]

                # Thu hẹp stack tới đúng cấp cha; tách khỏi cha cũ nếu clause_no không nằm trong chuỗi tiền bối
                while stack:
                    top = stack[-1]
                    role_switch = top["section_role"] != role and role in ("foreword", "annex", "commentary")
                    mismatch_ancestor = (
                        bool(ancestors)
                        and top["section_role"] == role
                        and top.get("clause_no") not in ancestors
                        and not (
                            role == "annex"
                            and str(cno).split(".")[0].isdigit()
                            and top["level"] == 1
                            and bool(top.get("clause_no"))
                            and str(top["clause_no"]).isalpha()
                        )
                    )
                    if top["level"] >= level or role_switch or mismatch_ancestor:
                        stack.pop()
                    else:
                        break

                # Tự tạo section cha tổng hợp nếu mục con xuất hiện mà thiếu tiêu đề cha
                if ancestors:
                    parts = str(cno).split(".")
                    anc_role = "annex" if (parts[0].isalpha() or role == "annex") else "main"
                    existing_stack_cnos = {s.get("clause_no") for s in stack if s.get("clause_no")}
                    for anc_idx, anc_cno in enumerate(ancestors, start=1):
                        if anc_cno in existing_stack_cnos:
                            continue
                        syn_parent = stack[-1] if stack else None
                        syn_pos = len(sections)
                        syn_key = f"{anc_role}:{anc_cno}:syn#{syn_pos}"
                        syn_title = toc_title_map.get((anc_role, anc_cno), "")
                        syn_label = f"{anc_cno} {syn_title}".strip() if syn_title else anc_cno
                        syn_heading_path = f"{syn_parent['heading_path']} > {syn_label}" if syn_parent else syn_label
                        syn_sec = {
                            "section_key": syn_key,
                            "parent_section_key": syn_parent["section_key"] if syn_parent else None,
                            "clause_no": anc_cno,
                            "title": syn_title,
                            "heading_path": syn_heading_path,
                            "section_role": anc_role,
                            "pdf_page_start": p_idx,
                            "pdf_page_end": p_idx,
                            "printed_page_start": printed_lbl,
                            "printed_page_end": printed_lbl,
                            "position": syn_pos,
                            "is_synthetic": True,
                            "level": anc_idx,
                        }
                        sections.append(syn_sec)
                        stack.append(syn_sec)
                        existing_stack_cnos.add(anc_cno)

                _extend_stack_pages(p_idx, printed_lbl)

                parent = stack[-1] if stack else None
                pos = len(sections)
                cno_slug = cno or "0"
                sec_key = f"{role}:{cno_slug}#{pos}"
                label_part = f"{cno} {heading['title']}" if cno else heading["title"]
                heading_path = f"{parent['heading_path']} > {label_part}" if parent else label_part

                sec = {
                    "section_key": sec_key,
                    "parent_section_key": parent["section_key"] if parent else None,
                    "clause_no": cno,
                    "title": heading["title"],
                    "heading_path": heading_path,
                    "section_role": role,
                    "pdf_page_start": p_idx,
                    "pdf_page_end": p_idx,
                    "printed_page_start": printed_lbl,
                    "printed_page_end": printed_lbl,
                    "position": pos,
                    "is_synthetic": False,
                    "level": level,
                }
                sections.append(sec)
                stack.append(sec)
                active_section = sec
                line_to_section[(p_idx, l_idx)] = (sec_key, True)
                for sub_l_idx in consumed_sub_indices:
                    skip_line_indices.add(sub_l_idx)
                    line_to_section[(p_idx, sub_l_idx)] = (sec_key, True)
            elif active_section is not None:
                _extend_stack_pages(p_idx, printed_lbl)
                line_to_section[(p_idx, l_idx)] = (active_section["section_key"], False)

    # Đối chiếu mục lục in (nếu có) với các section trích được
    sec_norm_pairs = [(_norm_title_for_match(s["heading_path"]), _norm_title_for_match(s["title"])) for s in sections]
    matched_count = 0
    missing_in_body: list[str] = []
    for toc_entry in toc_titles:
        tn = _norm_title_for_match(toc_entry)
        if not tn:
            continue
        if any(tn in bn or (bool(st) and st in tn) for bn, st in sec_norm_pairs):
            matched_count += 1
        else:
            missing_in_body.append(toc_entry)

    # Trích viện dẫn theo ĐÚNG thứ tự xuất hiện trong tài liệu (không gộp mất các lần nhắc)
    sec_by_key = {s["section_key"]: s for s in sections}
    citations: list[dict[str, Any]] = []
    for p in pages:
        p_idx = int(p["pdf_page_index"])
        if p_idx in toc_pages:
            continue
        for ln in p.get("body_lines", []):
            l_idx = int(ln["line_index"])
            mapped = line_to_section.get((p_idx, l_idx))
            sec_key = mapped[0] if mapped else None
            sec = sec_by_key.get(sec_key) if sec_key else None
            sec_heading = sec["heading_path"] if sec else ""

            if RE_NORMATIVE_SEC.search(sec_heading):
                cit_type = "normative"
            elif RE_INFORMATIVE_SEC.search(sec_heading):
                cit_type = "informative"
            else:
                cit_type = "inline"

            text = ln["text"]
            for m in RE_STANDARD_CODE.finditer(text):
                raw_code = re.sub(r"\s+", " ", m.group(1)).strip()
                citations.append(
                    {
                        "document_order": len(citations),
                        "source_section_key": sec_key,
                        "source_pdf_page": p_idx,
                        "target_code_raw": raw_code,
                        "citation_type": cit_type,
                        "context_snippet": text[:160],
                    }
                )

    for s in sections:
        s.pop("level", None)

    return {
        "schema_version": SCHEMA_VERSION,
        "sections": sections,
        "toc_reconciliation": {
            "has_printed_toc": len(toc_pages) > 0,
            "toc_page_indices": sorted(toc_pages),
            "toc_entry_count": len(toc_titles),
            "matched_count": matched_count,
            "missing_in_body": missing_in_body,
        },
        "citations": citations,
        "line_section_map": [
            {"pdf_page_index": k[0], "line_index": k[1], "section_key": v[0], "is_heading": v[1]}
            for k, v in sorted(line_to_section.items())
        ],
    }
