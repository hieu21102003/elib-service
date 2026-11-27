"""OOXML .docx extraction with body-order traversal, numbering.xml resolution, footnotes, and real-docx durability."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from docx import Document
from lxml import etree

from legalmd.clean import normalize_unicode
from legalmd.tables import (
    MC,
    ParsedTable,
    W,
    _scan_textboxes,
    parse_ooxml_table,
)

# Regex detecting whether a soft-break (<w:br/>) continuation line begins a new Clause/Point/Bullet/Heading
RE_SOFT_BREAK_NEW_BLOCK = re.compile(
    r"^(?:\d+[a-zđ]?\.\s+|[a-zđ]\)\s+|[-–—•▪◦●+]\s+|"
    r"Điều\s+\d+[a-zđ]?(?:\.|:|\s|$)|"
    r"Chương\s+(?:[IVXLCDM]+|\d+)\b|"
    r"Mục\s+(?:[IVXLCDM]+|\d+)\b|"
    r"PHỤ\s+LỤC\b)",
    re.IGNORECASE,
)


@dataclass
class ConversionWarning:
    code: str
    message: str
    location: str
    snippet: str = ""

    def to_dict(self) -> dict[str, str]:
        return {
            "code": self.code,
            "message": self.message,
            "location": self.location,
            "snippet": self.snippet,
        }


@dataclass
class FootnoteRef:
    fn_id: str
    label: str
    text: str


@dataclass
class ParagraphBlock:
    index: int
    text: str
    raw_text: str
    style_name: str = ""
    is_bold: bool = False
    leading_bold: bool = False
    bold_prefix_text: str = ""
    is_italic: bool = False
    alignment: str | None = None
    num_prefix: str | None = None
    num_id: int | None = None
    ilvl: int | None = None
    footnotes: list[FootnoteRef] = field(default_factory=list)
    is_footnote_style: bool = False
    font_size: float | None = None
    font_name: str = ""
    page: int | None = None
    page_end: int | None = None
    bbox: tuple[float, float, float, float] | None = None
    block_type: str = "paragraph"


@dataclass
class TableBlock:
    index: int
    table: ParsedTable
    page: int | None = None
    page_end: int | None = None
    bbox: tuple[float, float, float, float] | None = None
    block_type: str = "table"


@dataclass
class ExtractedDoc:
    source_path: Path
    blocks: list[ParagraphBlock | TableBlock] = field(default_factory=list)
    header_footer_texts: set[str] = field(default_factory=set)
    warnings: list[ConversionWarning] = field(default_factory=list)
    total_tables: int = 0
    boilerplate_tables: int = 0
    content_tables: int = 0
    detected_so_hieu: str | None = None
    source_type: str = "docx"
    dropped_line_stats: dict[str, int] = field(default_factory=dict)
    dropped_texts: list[str] = field(default_factory=list)
    probe_report: dict[str, Any] | None = None
    footnote_pages: list[int] = field(default_factory=list)
    appendix_pages: list[int] = field(default_factory=list)


def _to_roman(num: int, upper: bool = True) -> str:
    if num <= 0:
        return str(num)
    vals = [
        (1000, "M"), (900, "CM"), (500, "D"), (400, "CD"),
        (100, "C"), (90, "XC"), (50, "L"), (40, "XL"),
        (10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I"),
    ]
    res: list[str] = []
    n = num
    for v, sym in vals:
        while n >= v:
            res.append(sym)
            n -= v
    out = "".join(res)
    return out if upper else out.lower()


def _to_letter(num: int, upper: bool = False) -> str:
    """Convert 1-based counter to Word letter sequence (a, b, ..., z, aa, bb...)."""
    if num <= 0:
        return str(num)
    idx = (num - 1) % 26
    repeat = ((num - 1) // 26) + 1
    ch = chr(ord("A" if upper else "a") + idx)
    return ch * repeat


def _format_counter(value: int, num_fmt: str) -> str | None:
    """Format an integer counter according to OOXML w:numFmt. Returns None if unsupported."""
    fmt = num_fmt or "decimal"
    if fmt == "decimal":
        return str(value)
    if fmt == "decimalZero":
        return f"{value:02d}"
    if fmt == "lowerLetter":
        return _to_letter(value, upper=False)
    if fmt == "upperLetter":
        return _to_letter(value, upper=True)
    if fmt == "lowerRoman":
        return _to_roman(value, upper=False)
    if fmt == "upperRoman":
        return _to_roman(value, upper=True)
    if fmt == "bullet":
        return "-"
    if fmt in ("none", "nothing"):
        return ""
    return None


@dataclass
class _LevelSpec:
    ilvl: int
    start: int = 1
    num_fmt: str = "decimal"
    lvl_text: str = "%1."
    lvl_restart: int | None = None


class NumberingResolver:
    """Resolves Word OOXML auto-numbering and style properties from numbering.xml & styles.xml."""

    def __init__(self, doc: Document) -> None:
        self._abstract_nums: dict[int, dict[int, _LevelSpec]] = {}
        self._nums: dict[int, dict[str, Any]] = {}
        self._style_numpr: dict[str, tuple[int | None, int | None]] = {}
        self._style_based_on: dict[str, str] = {}
        self._style_bold: dict[str, bool] = {}
        self._style_vanish: dict[str, bool] = {}
        self._style_names: dict[str, str] = {}
        self._counters: dict[int, dict[int, int]] = {}
        self._start_override_used: set[tuple[int, int]] = set()

        self._parse_styles(doc)
        self._parse_numbering(doc)

    def _get_part_xml(self, doc: Document, suffix: str) -> Any | None:
        for part in doc.part.package.parts:
            if str(part.partname).lower().endswith(suffix.lower()):
                return etree.fromstring(part.blob)
        return None

    def _parse_styles(self, doc: Document) -> None:
        root = self._get_part_xml(doc, "/styles.xml")
        if root is None:
            return
        for style in root.findall(f"{W}style"):
            style_id = style.get(f"{W}styleId")
            if not style_id:
                continue
            name_el = style.find(f"{W}name")
            if name_el is not None and name_el.get(f"{W}val"):
                self._style_names[style_id] = name_el.get(f"{W}val")
            based = style.find(f"{W}basedOn")
            if based is not None and based.get(f"{W}val"):
                self._style_based_on[style_id] = based.get(f"{W}val")

            rpr = style.find(f"{W}rPr")
            if rpr is not None:
                b_el = rpr.find(f"{W}b")
                if b_el is not None:
                    val = b_el.get(f"{W}val")
                    self._style_bold[style_id] = val not in ("0", "false", "False")
                v_el = rpr.find(f"{W}vanish")
                if v_el is not None:
                    val = v_el.get(f"{W}val")
                    self._style_vanish[style_id] = val not in ("0", "false", "False")

            ppr = style.find(f"{W}pPr")
            if ppr is not None:
                num_pr = ppr.find(f"{W}numPr")
                if num_pr is not None:
                    nid_el = num_pr.find(f"{W}numId")
                    ilvl_el = num_pr.find(f"{W}ilvl")
                    nid = int(nid_el.get(f"{W}val")) if (nid_el is not None and nid_el.get(f"{W}val") is not None) else None
                    ilvl = int(ilvl_el.get(f"{W}val")) if (ilvl_el is not None and ilvl_el.get(f"{W}val") is not None) else None
                    self._style_numpr[style_id] = (nid, ilvl)

    def _parse_lvl(self, lvl_el: Any) -> _LevelSpec:
        ilvl = int(lvl_el.get(f"{W}ilvl", "0"))
        start_el = lvl_el.find(f"{W}start")
        start = int(start_el.get(f"{W}val", "1")) if start_el is not None else 1
        fmt_el = lvl_el.find(f"{W}numFmt")
        num_fmt = fmt_el.get(f"{W}val", "decimal") if fmt_el is not None else "decimal"
        text_el = lvl_el.find(f"{W}lvlText")
        lvl_text = text_el.get(f"{W}val", f"%{ilvl + 1}.") if text_el is not None else f"%{ilvl + 1}."
        restart_el = lvl_el.find(f"{W}lvlRestart")
        lvl_restart = int(restart_el.get(f"{W}val")) if (restart_el is not None and restart_el.get(f"{W}val") is not None) else None
        return _LevelSpec(
            ilvl=ilvl,
            start=start,
            num_fmt=num_fmt,
            lvl_text=lvl_text,
            lvl_restart=lvl_restart,
        )

    def _parse_numbering(self, doc: Document) -> None:
        root = self._get_part_xml(doc, "/numbering.xml")
        if root is None:
            return
        for abs_el in root.findall(f"{W}abstractNum"):
            abs_id_raw = abs_el.get(f"{W}abstractNumId")
            if abs_id_raw is None:
                continue
            abs_id = int(abs_id_raw)
            levels: dict[int, _LevelSpec] = {}
            for lvl_el in abs_el.findall(f"{W}lvl"):
                spec = self._parse_lvl(lvl_el)
                levels[spec.ilvl] = spec
            self._abstract_nums[abs_id] = levels

        for num_el in root.findall(f"{W}num"):
            num_id_raw = num_el.get(f"{W}numId")
            if num_id_raw is None:
                continue
            num_id = int(num_id_raw)
            abs_ref = num_el.find(f"{W}abstractNumId")
            abs_id = int(abs_ref.get(f"{W}val")) if (abs_ref is not None and abs_ref.get(f"{W}val") is not None) else None
            overrides: dict[int, dict[str, Any]] = {}
            for ov in num_el.findall(f"{W}lvlOverride"):
                ov_ilvl = int(ov.get(f"{W}ilvl", "0"))
                ov_entry: dict[str, Any] = {}
                so_el = ov.find(f"{W}startOverride")
                if so_el is not None and so_el.get(f"{W}val") is not None:
                    ov_entry["start_override"] = int(so_el.get(f"{W}val"))
                ov_lvl = ov.find(f"{W}lvl")
                if ov_lvl is not None:
                    ov_entry["lvl"] = self._parse_lvl(ov_lvl)
                overrides[ov_ilvl] = ov_entry
            self._nums[num_id] = {"abstract_id": abs_id, "overrides": overrides}

    def get_style_name(self, style_id: str | None) -> str:
        if not style_id:
            return ""
        return self._style_names.get(style_id, style_id)

    def is_style_bold(self, style_id: str | None) -> bool:
        seen: set[str] = set()
        cur = style_id
        while cur and cur not in seen:
            seen.add(cur)
            if cur in self._style_bold:
                return self._style_bold[cur]
            cur = self._style_based_on.get(cur)
        return False

    def is_style_vanish(self, style_id: str | None) -> bool:
        seen: set[str] = set()
        cur = style_id
        while cur and cur not in seen:
            seen.add(cur)
            if cur in self._style_vanish:
                return self._style_vanish[cur]
            cur = self._style_based_on.get(cur)
        return False

    def get_paragraph_numpr(self, p_el: Any, style_id: str | None) -> tuple[int | None, int | None]:
        """Extract effective (numId, ilvl) from paragraph pPr or inherited style chain."""
        num_id: int | None = None
        ilvl: int | None = None

        ppr = p_el.find(f"{W}pPr")
        if ppr is not None:
            num_pr = ppr.find(f"{W}numPr")
            if num_pr is not None:
                nid_el = num_pr.find(f"{W}numId")
                ilvl_el = num_pr.find(f"{W}ilvl")
                if nid_el is not None and nid_el.get(f"{W}val") is not None:
                    num_id = int(nid_el.get(f"{W}val"))
                if ilvl_el is not None and ilvl_el.get(f"{W}val") is not None:
                    ilvl = int(ilvl_el.get(f"{W}val"))

        if num_id is None and style_id:
            seen: set[str] = set()
            cur: str | None = style_id
            while cur and cur not in seen:
                seen.add(cur)
                if cur in self._style_numpr:
                    s_nid, s_ilvl = self._style_numpr[cur]
                    if num_id is None and s_nid is not None:
                        num_id = s_nid
                    if ilvl is None and s_ilvl is not None:
                        ilvl = s_ilvl
                    if num_id is not None:
                        break
                cur = self._style_based_on.get(cur)

        if num_id is not None and ilvl is None:
            ilvl = 0
        return num_id, ilvl

    def _get_effective_level(self, num_id: int, ilvl: int) -> tuple[_LevelSpec | None, int | None]:
        num_def = self._nums.get(num_id)
        if not num_def:
            return None, None
        abs_id = num_def.get("abstract_id")
        if abs_id is None or abs_id not in self._abstract_nums:
            return None, None
        overrides = num_def.get("overrides", {})
        ov = overrides.get(ilvl, {})
        spec = ov.get("lvl") or self._abstract_nums[abs_id].get(ilvl)
        start_override = ov.get("start_override")
        return spec, start_override

    def resolve(
        self,
        num_id: int | None,
        ilvl: int | None,
        para_index: int,
        text_snippet: str,
    ) -> tuple[str | None, ConversionWarning | None]:
        """Resolve auto-numbering prefix. Never guesses; returns ConversionWarning on failure."""
        if num_id is None or num_id == 0:
            return None, None
        lvl_idx = ilvl if ilvl is not None else 0
        spec, start_override = self._get_effective_level(num_id, lvl_idx)
        if spec is None:
            return None, ConversionWarning(
                code="unresolved_numbering",
                message=f"Cannot resolve numbering definition for numId={num_id}, ilvl={lvl_idx}",
                location=f"paragraph[{para_index}]",
                snippet=text_snippet[:100],
            )

        if spec.num_fmt == "bullet":
            return "-", None
        if spec.num_fmt in ("none", "nothing"):
            return "", None

        if _format_counter(1, spec.num_fmt) is None:
            return None, ConversionWarning(
                code="unresolved_numbering",
                message=f"Unsupported numbering format '{spec.num_fmt}' for numId={num_id}, ilvl={lvl_idx}",
                location=f"paragraph[{para_index}]",
                snippet=text_snippet[:100],
            )

        counters = self._counters.setdefault(num_id, {})

        if lvl_idx not in counters:
            if start_override is not None and (num_id, lvl_idx) not in self._start_override_used:
                counters[lvl_idx] = start_override
                self._start_override_used.add((num_id, lvl_idx))
            else:
                counters[lvl_idx] = spec.start
        else:
            counters[lvl_idx] += 1

        for deeper in list(counters.keys()):
            if deeper > lvl_idx:
                deeper_spec, _ = self._get_effective_level(num_id, deeper)
                if deeper_spec is not None and deeper_spec.lvl_restart == 0:
                    continue
                if deeper_spec is not None and deeper_spec.lvl_restart is not None:
                    if (lvl_idx + 1) > deeper_spec.lvl_restart:
                        continue
                del counters[deeper]

        rendered = spec.lvl_text
        for match in re.finditer(r"%(\d+)", spec.lvl_text):
            ref_level = int(match.group(1)) - 1
            ref_spec, ref_so = self._get_effective_level(num_id, ref_level)
            if ref_spec is None:
                return None, ConversionWarning(
                    code="unresolved_numbering",
                    message=f"Missing referenced level {ref_level} in lvlText '{spec.lvl_text}' (numId={num_id})",
                    location=f"paragraph[{para_index}]",
                    snippet=text_snippet[:100],
                )
            if ref_level not in counters:
                counters[ref_level] = ref_so if ref_so is not None else ref_spec.start
            formatted = _format_counter(counters[ref_level], ref_spec.num_fmt)
            if formatted is None:
                return None, ConversionWarning(
                    code="unresolved_numbering",
                    message=f"Unsupported referenced numFmt '{ref_spec.num_fmt}' at level {ref_level}",
                    location=f"paragraph[{para_index}]",
                    snippet=text_snippet[:100],
                )
            rendered = rendered.replace(match.group(0), formatted, 1)

        return normalize_unicode(rendered), None


def _load_notes_map(doc: Document, suffix: str, item_tag: str) -> dict[str, str]:
    """Load footnotes.xml or endnotes.xml into {id: clean_text}."""
    notes: dict[str, str] = {}
    for part in doc.part.package.parts:
        if str(part.partname).lower().endswith(suffix.lower()):
            root = etree.fromstring(part.blob)
            for item in root.findall(f"{W}{item_tag}"):
                note_type = item.get(f"{W}type")
                if note_type in ("separator", "continuationSeparator", "continuationNotice"):
                    continue
                note_id = item.get(f"{W}id")
                if note_id is None:
                    continue
                try:
                    if int(note_id) <= 0:
                        continue
                except ValueError:
                    pass
                paras: list[str] = []
                for p in item.findall(f"{W}p"):
                    txt_parts: list[str] = []
                    for node in p.iter():
                        if node.tag == f"{W}t" and node.text:
                            txt_parts.append(node.text)
                        elif node.tag == f"{W}tab":
                            txt_parts.append(" ")
                        elif node.tag == f"{W}noBreakHyphen":
                            txt_parts.append("-")
                        elif node.tag in (f"{W}br", f"{W}cr"):
                            txt_parts.append("\n")
                    ptxt = normalize_unicode("".join(txt_parts))
                    if ptxt:
                        paras.append(ptxt)
                joined = " ".join(paras).strip()
                if joined:
                    notes[note_id] = joined
    return notes


def _run_is_bold(r_el: Any, style_bold: bool) -> bool:
    rpr = r_el.find(f"{W}rPr")
    if rpr is not None:
        b_el = rpr.find(f"{W}b")
        if b_el is not None:
            val = b_el.get(f"{W}val")
            return val not in ("0", "false", "False")
    return style_bold


def _run_is_italic(r_el: Any) -> bool:
    rpr = r_el.find(f"{W}rPr")
    if rpr is not None:
        i_el = rpr.find(f"{W}i")
        if i_el is not None:
            val = i_el.get(f"{W}val")
            return val not in ("0", "false", "False")
    return False


def _run_is_vanished(r_el: Any, style_vanish: bool) -> bool:
    rpr = r_el.find(f"{W}rPr")
    if rpr is not None:
        v_el = rpr.find(f"{W}vanish")
        if v_el is not None:
            val = v_el.get(f"{W}val")
            return val not in ("0", "false", "False")
    return style_vanish


def _extract_paragraph_runs(
    p_el: Any,
    style_bold: bool,
    style_vanish: bool,
    footnotes_map: dict[str, str],
    endnotes_map: dict[str, str],
    fn_counter: list[int],
    diagnostics: dict[str, Any],
    location: str,
) -> tuple[str, bool, bool, str, bool, list[FootnoteRef]]:
    """Extract paragraph text, formatting metadata, footnote refs, and OOXML diagnostics."""
    parts: list[str] = []
    fn_refs: list[FootnoteRef] = []
    seen_non_ws = False
    all_bold = True
    all_italic = True
    leading_bold = False
    still_in_leading_bold = True
    bold_prefix_parts: list[str] = []
    field_stack: list[str] = []

    # Check paragraph-level tracked change markers on pPr/rPr
    ppr = p_el.find(f"{W}pPr")
    if ppr is not None:
        ppr_rpr = ppr.find(f"{W}rPr")
        if ppr_rpr is not None:
            for tc_tag in (f"{W}ins", f"{W}del"):
                if ppr_rpr.find(tc_tag) is not None:
                    diagnostics.setdefault("tracked_changes", []).append(
                        {"kind": f"pPr.{tc_tag.split('}')[-1]}", "location": location}
                    )

    def in_field_instr() -> bool:
        return any(state != "result" for state in field_stack)

    def walk_runs(container: Any) -> None:
        nonlocal seen_non_ws, all_bold, all_italic, leading_bold, still_in_leading_bold
        for child in container:
            tag = child.tag
            # Skip deleted and moved-from tracked changes (record diagnostic)
            if tag in (f"{W}del", f"{W}moveFrom"):
                diagnostics.setdefault("tracked_changes", []).append(
                    {"kind": tag.split("}")[-1], "location": location}
                )
                continue
            # Take inserted and moved-to tracked changes (record diagnostic)
            if tag in (f"{W}ins", f"{W}moveTo"):
                diagnostics.setdefault("tracked_changes", []).append(
                    {"kind": tag.split("}")[-1], "location": location}
                )
                walk_runs(child)
                continue
            # Ignore comments, bookmarks, move range markers, pPr
            if tag in (
                f"{W}pPr",
                f"{W}commentRangeStart",
                f"{W}commentRangeEnd",
                f"{W}bookmarkStart",
                f"{W}bookmarkEnd",
                f"{W}moveFromRangeStart",
                f"{W}moveFromRangeEnd",
                f"{W}moveToRangeStart",
                f"{W}moveToRangeEnd",
            ):
                continue
            # Transparent inline containers
            if tag in (f"{W}hyperlink", f"{W}fldSimple", f"{W}smartTag", f"{W}customXml"):
                walk_runs(child)
                continue
            if tag == f"{W}sdt":
                sdt_content = child.find(f"{W}sdtContent")
                if sdt_content is not None:
                    walk_runs(sdt_content)
                continue
            if tag in (f"{MC}AlternateContent", f"{W}drawing", f"{W}pict"):
                _scan_textboxes(child, location, diagnostics)
                continue
            if tag != f"{W}r":
                continue

            r_bold = _run_is_bold(child, style_bold)
            r_italic = _run_is_italic(child)
            r_vanished = _run_is_vanished(child, style_vanish)
            r_text_parts: list[str] = []

            for sub in child:
                stag = sub.tag
                # Field state machine always runs regardless of vanish
                if stag == f"{W}fldChar":
                    ftype = sub.get(f"{W}fldCharType")
                    if ftype == "begin":
                        field_stack.append("instr")
                    elif ftype == "separate" and field_stack:
                        field_stack[-1] = "result"
                    elif ftype == "end" and field_stack:
                        field_stack.pop()
                    continue
                if stag in (f"{W}instrText", f"{W}delInstrText", f"{W}commentReference", f"{W}softHyphen"):
                    continue
                if stag == f"{W}delText":
                    diagnostics.setdefault("tracked_changes", []).append(
                        {"kind": "delText", "location": location}
                    )
                    continue
                if stag in (f"{W}drawing", f"{W}pict", f"{MC}AlternateContent"):
                    _scan_textboxes(sub, location, diagnostics)
                    continue

                if r_vanished or in_field_instr():
                    continue

                if stag == f"{W}t" and sub.text:
                    r_text_parts.append(sub.text)
                elif stag == f"{W}tab":
                    r_text_parts.append(" ")
                elif stag == f"{W}noBreakHyphen":
                    r_text_parts.append("-")
                elif stag in (f"{W}br", f"{W}cr"):
                    r_text_parts.append("\n")
                elif stag == f"{W}footnoteReference":
                    fn_id = sub.get(f"{W}id")
                    if fn_id and fn_id in footnotes_map:
                        fn_counter[0] += 1
                        label = f"[{fn_counter[0]}]"
                        r_text_parts.append(label)
                        fn_refs.append(
                            FootnoteRef(fn_id=fn_id, label=label, text=footnotes_map[fn_id])
                        )
                elif stag == f"{W}endnoteReference":
                    en_id = sub.get(f"{W}id")
                    if en_id and en_id in endnotes_map:
                        fn_counter[0] += 1
                        label = f"[{fn_counter[0]}]"
                        r_text_parts.append(label)
                        fn_refs.append(
                            FootnoteRef(fn_id=en_id, label=label, text=endnotes_map[en_id])
                        )

            r_text = "".join(r_text_parts)
            if r_text:
                parts.append(r_text)
                if r_text.strip():
                    if not seen_non_ws:
                        seen_non_ws = True
                        leading_bold = r_bold
                    if not r_bold:
                        all_bold = False
                        still_in_leading_bold = False
                    elif still_in_leading_bold:
                        bold_prefix_parts.append(r_text)
                    if not r_italic:
                        all_italic = False
                elif still_in_leading_bold and bold_prefix_parts:
                    bold_prefix_parts.append(r_text)

    walk_runs(p_el)

    raw_text = normalize_unicode("".join(parts))
    if not seen_non_ws:
        all_bold = False
        all_italic = False
    bold_prefix = normalize_unicode("".join(bold_prefix_parts))
    return raw_text, all_bold, leading_bold, bold_prefix, all_italic, fn_refs


def _split_soft_break_segments(raw_text: str) -> list[str]:
    """Split a paragraph on soft breaks (<w:br/>) whenever a subsequent line starts a Clause/Point/Bullet/Heading."""
    if "\n" not in raw_text:
        return [raw_text] if raw_text else []

    raw_lines = [ln.strip() for ln in raw_text.split("\n")]
    raw_lines = [ln for ln in raw_lines if ln]
    if not raw_lines:
        return []

    segments: list[str] = [raw_lines[0]]
    for ln in raw_lines[1:]:
        if RE_SOFT_BREAK_NEW_BLOCK.match(ln):
            segments.append(ln)
        else:
            segments[-1] = normalize_unicode(f"{segments[-1]} {ln}")
    return segments


def _get_alignment(p_el: Any) -> str | None:
    ppr = p_el.find(f"{W}pPr")
    if ppr is not None:
        jc = ppr.find(f"{W}jc")
        if jc is not None:
            return jc.get(f"{W}val")
    return None


def _get_style_id(p_el: Any) -> str | None:
    ppr = p_el.find(f"{W}pPr")
    if ppr is not None:
        pstyle = ppr.find(f"{W}pStyle")
        if pstyle is not None:
            return pstyle.get(f"{W}val")
    return None


def _collect_header_footer_texts(doc: Document) -> set[str]:
    """Extract all non-empty header and footer paragraph strings from all Word sections."""
    texts: set[str] = set()
    for section in doc.sections:
        hf_parts = [
            section.header,
            section.footer,
            section.first_page_header,
            section.first_page_footer,
            section.even_page_header,
            section.even_page_footer,
        ]
        for hf in hf_parts:
            if hf is None:
                continue
            try:
                if hf.is_linked_to_previous:
                    continue
            except Exception:
                pass
            for p in hf.paragraphs:
                t = normalize_unicode(p.text)
                if t:
                    texts.add(t)
            for tbl in hf.tables:
                for row in tbl.rows:
                    for cell in row.cells:
                        t = normalize_unicode(cell.text)
                        if t:
                            texts.add(t)
    return texts


def _detect_so_hieu_from_blocks(blocks: list[ParagraphBlock | TableBlock]) -> str | None:
    """Scan initial blocks for 'Số: XX/YYYY/...' pattern to assist metadata lookup."""
    pat = re.compile(
        r"(?:Số|Luật\s+số|Nghị\s+định\s+số|Thông\s+tư\s+số|Quyết\s+định\s+số)\s*[:\s]\s*([A-Z0-9]+/[0-9]{4}/[A-ZĐ0-9\-]+)",
        re.IGNORECASE,
    )
    for blk in blocks[:15]:
        text = blk.text if isinstance(blk, ParagraphBlock) else blk.table.raw_text
        m = pat.search(text)
        if m:
            return normalize_unicode(m.group(1))
    return None


def _iter_body_elements(body: Any, diagnostics: dict[str, Any]):
    """Yield w:p and w:tbl elements in exact document order, unwrapping nested w:sdt / w:ins / w:moveTo."""
    for child in body:
        if child.tag in (f"{W}p", f"{W}tbl"):
            yield child
        elif child.tag == f"{W}sdt":
            sdt_content = child.find(f"{W}sdtContent")
            if sdt_content is not None:
                yield from _iter_body_elements(sdt_content, diagnostics)
        elif child.tag in (f"{W}ins", f"{W}moveTo"):
            diagnostics.setdefault("tracked_changes", []).append(
                {"kind": f"body.{child.tag.split('}')[-1]}", "location": "body"}
            )
            yield from _iter_body_elements(child, diagnostics)
        elif child.tag in (f"{W}del", f"{W}moveFrom"):
            diagnostics.setdefault("tracked_changes", []).append(
                {"kind": f"body.{child.tag.split('}')[-1]}", "location": "body"}
            )
            continue


def extract_docx(path: str | Path, max_gfm_cols: int = 12) -> ExtractedDoc:
    """Extract ordered paragraphs, tables, resolved auto-numbering, and footnotes from .docx."""
    source_path = Path(path)
    doc = Document(str(source_path))
    resolver = NumberingResolver(doc)
    footnotes_map = _load_notes_map(doc, "/footnotes.xml", "footnote")
    endnotes_map = _load_notes_map(doc, "/endnotes.xml", "endnote")
    header_footer_texts = _collect_header_footer_texts(doc)

    blocks: list[ParagraphBlock | TableBlock] = []
    warnings: list[ConversionWarning] = []
    diagnostics: dict[str, Any] = {"tracked_changes": [], "textboxes": []}
    fn_counter = [0]
    block_idx = 0
    table_idx = 0
    boilerplate_tables = 0
    content_tables = 0

    for elem in _iter_body_elements(doc.element.body, diagnostics):
        if elem.tag == f"{W}p":
            style_id = _get_style_id(elem)
            style_name = resolver.get_style_name(style_id)
            style_bold = resolver.is_style_bold(style_id)
            style_vanish = resolver.is_style_vanish(style_id)
            alignment = _get_alignment(elem)
            loc = f"paragraph[{block_idx}]"
            raw_text, is_bold, leading_bold, bold_prefix, is_italic, fn_refs = (
                _extract_paragraph_runs(
                    elem,
                    style_bold,
                    style_vanish,
                    footnotes_map,
                    endnotes_map,
                    fn_counter,
                    diagnostics,
                    loc,
                )
            )

            num_id, ilvl = resolver.get_paragraph_numpr(elem, style_id)
            is_fn_style = "footnote" in style_name.lower() or "endnote" in style_name.lower()

            segments = _split_soft_break_segments(raw_text)
            if not segments:
                blocks.append(
                    ParagraphBlock(
                        index=block_idx,
                        text="",
                        raw_text="",
                        style_name=style_name,
                        is_bold=is_bold,
                        leading_bold=leading_bold,
                        bold_prefix_text=bold_prefix,
                        is_italic=is_italic,
                        alignment=alignment,
                        num_prefix=None,
                        num_id=num_id,
                        ilvl=ilvl,
                        footnotes=fn_refs,
                        is_footnote_style=is_fn_style,
                    )
                )
                block_idx += 1
                continue

            for seg_i, seg_raw in enumerate(segments):
                seg_num_prefix: str | None = None
                seg_num_id = num_id if seg_i == 0 else None
                seg_ilvl = ilvl if seg_i == 0 else None

                if seg_i == 0:
                    prefix, warn = resolver.resolve(num_id, ilvl, block_idx, seg_raw)
                    if warn is not None:
                        warnings.append(warn)
                    if prefix:
                        seg_num_prefix = prefix
                        if seg_raw.startswith(prefix + " ") or seg_raw == prefix:
                            full_text = seg_raw
                        else:
                            full_text = f"{prefix} {seg_raw}"
                    else:
                        full_text = seg_raw
                else:
                    full_text = seg_raw

                # Attach footnote refs to the segment containing their label (fallback to first)
                if len(segments) == 1:
                    seg_fns = fn_refs
                else:
                    seg_fns = [fn for fn in fn_refs if fn.label in seg_raw]
                    if seg_i == 0:
                        unassigned = [
                            fn for fn in fn_refs if not any(fn.label in s for s in segments)
                        ]
                        seg_fns = seg_fns + unassigned

                blocks.append(
                    ParagraphBlock(
                        index=block_idx,
                        text=full_text,
                        raw_text=seg_raw,
                        style_name=style_name,
                        is_bold=is_bold if seg_i == 0 else is_bold,
                        leading_bold=leading_bold if seg_i == 0 else is_bold,
                        bold_prefix_text=bold_prefix if seg_i == 0 else (seg_raw if is_bold else ""),
                        is_italic=is_italic,
                        alignment=alignment,
                        num_prefix=seg_num_prefix,
                        num_id=seg_num_id,
                        ilvl=seg_ilvl,
                        footnotes=seg_fns,
                        is_footnote_style=is_fn_style,
                    )
                )
                block_idx += 1

        elif elem.tag == f"{W}tbl":
            parsed_tbl = parse_ooxml_table(
                elem,
                table_index=table_idx,
                footnotes_map=footnotes_map,
                max_gfm_cols=max_gfm_cols,
                check_boilerplate=True,
                diagnostics=diagnostics,
            )
            if parsed_tbl.is_boilerplate:
                boilerplate_tables += 1
            else:
                content_tables += 1
                if not parsed_tbl.has_header and parsed_tbl.grid:
                    warnings.append(
                        ConversionWarning(
                            code="bang_khong_co_tieu_de",
                            message=(
                                f"Table #{parsed_tbl.index + 1} has no detected header row "
                                f"(row 0 appears to be data); emitted empty GFM header row"
                            ),
                            location=f"table[{parsed_tbl.index}]",
                            snippet=" | ".join(parsed_tbl.grid[0])[:100],
                        )
                    )
            blocks.append(TableBlock(index=block_idx, table=parsed_tbl))
            table_idx += 1
            block_idx += 1

    # Emit consolidated warning if document contains tracked changes
    tc_events = diagnostics.get("tracked_changes", [])
    if tc_events:
        kinds = sorted({e["kind"] for e in tc_events})
        locs = sorted({e["location"] for e in tc_events})
        warnings.append(
            ConversionWarning(
                code="tracked_changes_detected",
                message=(
                    f"Document contains {len(tc_events)} tracked-change element(s) "
                    f"({', '.join(kinds)}); accepted w:ins/w:moveTo and dropped w:del/w:moveFrom"
                ),
                location=", ".join(locs[:5]) + (" ..." if len(locs) > 5 else ""),
                snippet="",
            )
        )

    # Emit one warning per detected textbox so content is never silently lost
    for tb in diagnostics.get("textboxes", []):
        warnings.append(
            ConversionWarning(
                code="textbox_content",
                message="Textbox (w:txbxContent) detected; review manually to ensure no content is lost",
                location=tb["location"],
                snippet=tb["snippet"],
            )
        )

    detected_so_hieu = _detect_so_hieu_from_blocks(blocks)

    return ExtractedDoc(
        source_path=source_path,
        blocks=blocks,
        header_footer_texts=header_footer_texts,
        warnings=warnings,
        total_tables=table_idx,
        boilerplate_tables=boilerplate_tables,
        content_tables=content_tables,
        detected_so_hieu=detected_so_hieu,
    )
