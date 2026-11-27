"""OOXML table parsing, unmerging, HTML fallback for complex tables, and long-table chunking."""

from __future__ import annotations

import html
import re
from dataclasses import dataclass, field
from typing import Any

from legalmd.clean import (
    estimate_tokens,
    is_boilerplate_header_table,
    is_boilerplate_signature_table,
    normalize_unicode,
)

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
W = f"{{{W_NS}}}"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
MC = f"{{{MC_NS}}}"


@dataclass
class TableCell:
    text: str
    row_idx: int
    col_idx: int
    rowspan: int = 1
    colspan: int = 1
    is_header: bool = False
    has_nested_table: bool = False
    nested_html: str | None = None


@dataclass
class ParsedTable:
    index: int
    rows: list[list[TableCell]] = field(default_factory=list)
    grid: list[list[str]] = field(default_factory=list)
    num_rows: int = 0
    num_cols: int = 0
    header_row_count: int = 1
    has_header: bool = True
    page: int | None = None
    has_merges: bool = False
    has_nested_table: bool = False
    is_complex: bool = False
    complexity_reasons: list[str] = field(default_factory=list)
    is_boilerplate: bool = False
    boilerplate_reason: str | None = None
    raw_text: str = ""


# Regexes for detecting headerless tables (where row 0 is already data, e.g. col 0 is item number "3", "17", "36")
_RE_DATA_ITEM_CODE = re.compile(r"^(?:\d+(?:\.\d+)*[a-zđ]?\.?|[a-zđ]\))$", re.IGNORECASE)
_RE_HEADER_HINT = re.compile(
    r"^(?:stt|tt|số\s+thứ\s+tự|mục|mã(?:\s+số)?|tên\b|nội\s+dung|loại\b|chỉ\s+tiêu|"
    r"đơn\s+vị|mức\b|thẩm\s+quyền|cơ\s+quan|ghi\s+chú|nhóm\b|cột\b|khổ\b|tốc\s+độ|"
    r"danh\s+mục|hạng\s+mục|chi\s+tiết|giá\s+trị|tuyến\b)",
    re.IGNORECASE,
)


def detect_table_has_header(grid: list[list[str]], explicit_header: bool = False) -> bool:
    """Heuristically determine whether row 0 is a genuine column header or already a data row."""
    if not grid or explicit_header:
        return True
    row0 = [c.strip() for c in grid[0]]
    if not any(row0):
        return False

    c0 = row0[0]
    # Check sequential column-index bar like ["1", "2", "3"]
    non_empty = [c for c in row0 if c]
    is_col_num_bar = (
        len(non_empty) >= 2
        and all(c.isdigit() for c in non_empty)
        and [int(c) for c in non_empty] == list(range(1, len(non_empty) + 1))
    )

    # Rule 1: Col 0 is an item/section number (e.g. "3", "3.1", "17", "36", "a)")
    if c0 and _RE_DATA_ITEM_CODE.match(c0) and not is_col_num_bar:
        return False

    # Rule 2: Row 0 contains bullet list items or long prose (> 120 chars) and no header hints
    if not any(_RE_HEADER_HINT.match(c) for c in row0 if c):
        if any(c.startswith("- ") or len(c) > 120 for c in row0):
            return False

    return True


def _run_is_vanished(r_el: Any) -> bool:
    rpr = r_el.find(f"{W}rPr")
    if rpr is not None:
        van = rpr.find(f"{W}vanish")
        if van is not None:
            val = van.get(f"{W}val")
            return val not in ("0", "false", "False")
    return False


def _collect_textbox_snippet(txbx_el: Any) -> str:
    parts: list[str] = []
    for node in txbx_el.iter():
        if node.tag == f"{W}t" and node.text:
            parts.append(node.text)
        elif node.tag in (f"{W}br", f"{W}cr", f"{W}tab"):
            parts.append(" ")
    return normalize_unicode("".join(parts))


def _scan_textboxes(el: Any, location: str, diagnostics: dict[str, Any] | None) -> None:
    """Detect w:txbxContent inside drawings/picts without double-counting mc:AlternateContent Fallback."""
    if diagnostics is None:
        return

    def walk(node: Any) -> None:
        if node.tag == f"{MC}AlternateContent":
            choice = node.find(f"{MC}Choice")
            if choice is not None:
                walk(choice)
            else:
                fb = node.find(f"{MC}Fallback")
                if fb is not None:
                    walk(fb)
            return
        if node.tag == f"{W}txbxContent":
            snippet = _collect_textbox_snippet(node)
            diagnostics.setdefault("textboxes", []).append(
                {"location": location, "snippet": snippet[:120]}
            )
            return
        for child in node:
            walk(child)

    walk(el)


def _extract_paragraph_text_simple(
    p_el: Any,
    footnotes_map: dict[str, str] | None = None,
    diagnostics: dict[str, Any] | None = None,
    location: str = "table",
) -> str:
    """Extract normalized text from a w:p element inside a table cell with full OOXML durability."""
    parts: list[str] = []
    field_stack: list[str] = []

    def in_field_instr() -> bool:
        return any(state != "result" for state in field_stack)

    def walk(container: Any) -> None:
        for child in container:
            tag = child.tag
            # Skip deleted & moved-from tracked changes (but record warning)
            if tag in (f"{W}del", f"{W}moveFrom"):
                if diagnostics is not None:
                    diagnostics.setdefault("tracked_changes", []).append(
                        {"kind": tag.split("}")[-1], "location": location}
                    )
                continue
            # Take inserted & moved-to tracked changes (and record warning)
            if tag in (f"{W}ins", f"{W}moveTo"):
                if diagnostics is not None:
                    diagnostics.setdefault("tracked_changes", []).append(
                        {"kind": tag.split("}")[-1], "location": location}
                    )
                walk(child)
                continue
            # Ignore comments, bookmarks, move range markers, properties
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
                walk(child)
                continue
            if tag == f"{W}sdt":
                sdt_content = child.find(f"{W}sdtContent")
                if sdt_content is not None:
                    walk(sdt_content)
                continue
            if tag == f"{MC}AlternateContent":
                _scan_textboxes(child, location, diagnostics)
                continue
            if tag in (f"{W}pict", f"{W}drawing"):
                _scan_textboxes(child, location, diagnostics)
                continue
            if tag != f"{W}r":
                continue

            vanished = _run_is_vanished(child)
            for sub in child:
                stag = sub.tag
                if stag == f"{W}fldChar":
                    ftype = sub.get(f"{W}fldCharType")
                    if ftype == "begin":
                        field_stack.append("instr")
                    elif ftype == "separate" and field_stack:
                        field_stack[-1] = "result"
                    elif ftype == "end" and field_stack:
                        field_stack.pop()
                    continue
                if stag in (f"{W}instrText", f"{W}delInstrText", f"{W}delText", f"{W}commentReference", f"{W}softHyphen"):
                    if stag == f"{W}delText" and diagnostics is not None:
                        diagnostics.setdefault("tracked_changes", []).append(
                            {"kind": "delText", "location": location}
                        )
                    continue
                if stag in (f"{W}drawing", f"{W}pict", f"{MC}AlternateContent"):
                    _scan_textboxes(sub, location, diagnostics)
                    continue
                if vanished or in_field_instr():
                    continue
                if stag == f"{W}t" and sub.text:
                    parts.append(sub.text)
                elif stag == f"{W}tab":
                    parts.append(" ")
                elif stag == f"{W}noBreakHyphen":
                    parts.append("-")
                elif stag in (f"{W}br", f"{W}cr"):
                    parts.append("\n")
                elif stag == f"{W}footnoteReference":
                    fn_id = sub.get(f"{W}id")
                    if fn_id and footnotes_map and fn_id in footnotes_map:
                        parts.append(f"[{fn_id}]")

    walk(p_el)
    return normalize_unicode("".join(parts))


def _extract_cell_content(
    tc_el: Any,
    footnotes_map: dict[str, str] | None = None,
    diagnostics: dict[str, Any] | None = None,
    location: str = "table",
) -> tuple[str, bool, str | None]:
    """Extract cell text, nested table flag, and optional HTML body for nested tables."""
    text_parts: list[str] = []
    html_parts: list[str] = []
    has_nested = False

    def walk_cell_children(container: Any) -> None:
        nonlocal has_nested
        for child in container:
            if child.tag == f"{W}p":
                ptxt = _extract_paragraph_text_simple(
                    child, footnotes_map, diagnostics=diagnostics, location=location
                )
                if ptxt:
                    text_parts.append(ptxt)
                    html_parts.append(html.escape(ptxt).replace("\n", "<br>"))
            elif child.tag == f"{W}tbl":
                has_nested = True
                nested = parse_ooxml_table(
                    child,
                    table_index=-1,
                    footnotes_map=footnotes_map,
                    check_boilerplate=False,
                    diagnostics=diagnostics,
                )
                if nested.raw_text:
                    text_parts.append(nested.raw_text)
                html_parts.append(_render_html_table_single(nested))
            elif child.tag == f"{W}sdt":
                sdt_content = child.find(f"{W}sdtContent")
                if sdt_content is not None:
                    walk_cell_children(sdt_content)

    walk_cell_children(tc_el)
    joined_text = "\n".join(text_parts).strip()
    nested_html = "<br>".join(html_parts) if has_nested else None
    return joined_text, has_nested, nested_html


def _get_grid_span(tc_el: Any) -> int:
    tc_pr = tc_el.find(f"{W}tcPr")
    if tc_pr is not None:
        gs = tc_pr.find(f"{W}gridSpan")
        if gs is not None:
            val = gs.get(f"{W}val")
            if val and val.isdigit():
                return max(1, int(val))
    return 1


def _get_vmerge(tc_el: Any) -> str | None:
    """Return 'restart', 'continue', or None."""
    tc_pr = tc_el.find(f"{W}tcPr")
    if tc_pr is not None:
        vm = tc_pr.find(f"{W}vMerge")
        if vm is not None:
            val = vm.get(f"{W}val")
            return "restart" if val == "restart" else "continue"
    return None


def _is_header_row(tr_el: Any) -> bool:
    tr_pr = tr_el.find(f"{W}trPr")
    if tr_pr is not None:
        hdr = tr_pr.find(f"{W}tblHeader")
        if hdr is not None:
            val = hdr.get(f"{W}val")
            if val not in ("0", "false", "False"):
                return True
    return False


def parse_ooxml_table(
    tbl_el: Any,
    table_index: int = 0,
    footnotes_map: dict[str, str] | None = None,
    max_gfm_cols: int = 12,
    check_boilerplate: bool = True,
    diagnostics: dict[str, Any] | None = None,
) -> ParsedTable:
    """Parse a Word w:tbl element directly via lxml with full merge and nesting support."""
    tr_elements = tbl_el.findall(f"{W}tr")
    if not tr_elements:
        return ParsedTable(index=table_index)

    # First pass: collect raw row cell specs
    raw_rows: list[list[dict[str, Any]]] = []
    explicit_header_flags: list[bool] = []
    has_merges = False
    has_nested_any = False

    for r_idx, tr in enumerate(tr_elements):
        explicit_header_flags.append(_is_header_row(tr))
        row_cells: list[dict[str, Any]] = []
        col_cursor = 0
        for c_i, tc in enumerate(tr.findall(f"{W}tc")):
            colspan = _get_grid_span(tc)
            vmerge = _get_vmerge(tc)
            if colspan > 1 or vmerge is not None:
                has_merges = True
            loc = f"table[{table_index}].row[{r_idx}].col[{c_i}]"
            text, has_nested, nested_html = _extract_cell_content(
                tc, footnotes_map, diagnostics=diagnostics, location=loc
            )
            if has_nested:
                has_nested_any = True
            row_cells.append(
                {
                    "col_idx": col_cursor,
                    "colspan": colspan,
                    "vmerge": vmerge,
                    "text": text,
                    "has_nested": has_nested,
                    "nested_html": nested_html,
                }
            )
            col_cursor += colspan
        raw_rows.append(row_cells)

    num_rows = len(raw_rows)
    row_widths = [sum(c["colspan"] for c in r) for r in raw_rows]
    num_cols = max(row_widths) if row_widths else 0
    is_ragged = len(set(row_widths)) > 1

    # Build unmerged 2D grid and logical TableCell rows with exact rowspan/colspan
    grid: list[list[str]] = [["" for _ in range(num_cols)] for _ in range(num_rows)]
    cell_rows: list[list[TableCell]] = [[] for _ in range(num_rows)]
    active_vmerge: dict[int, TableCell] = {}

    for r_idx, r_cells in enumerate(raw_rows):
        for spec in r_cells:
            c_start = spec["col_idx"]
            c_span = spec["colspan"]
            vm = spec["vmerge"]
            txt = spec["text"]

            if vm == "continue":
                anchor = active_vmerge.get(c_start)
                if anchor is not None:
                    anchor.rowspan += 1
                    for c in range(c_start, min(c_start + c_span, num_cols)):
                        grid[r_idx][c] = anchor.text
                    if txt and txt != anchor.text:
                        anchor.text = f"{anchor.text}\n{txt}".strip() if anchor.text else txt
                        for rr in range(anchor.row_idx, r_idx + 1):
                            for cc in range(anchor.col_idx, min(anchor.col_idx + anchor.colspan, num_cols)):
                                grid[rr][cc] = anchor.text
                else:
                    cell = TableCell(
                        text=txt,
                        row_idx=r_idx,
                        col_idx=c_start,
                        rowspan=1,
                        colspan=c_span,
                        has_nested_table=spec["has_nested"],
                        nested_html=spec["nested_html"],
                    )
                    cell_rows[r_idx].append(cell)
                    for c in range(c_start, min(c_start + c_span, num_cols)):
                        grid[r_idx][c] = txt
            else:
                cell = TableCell(
                    text=txt,
                    row_idx=r_idx,
                    col_idx=c_start,
                    rowspan=1,
                    colspan=c_span,
                    has_nested_table=spec["has_nested"],
                    nested_html=spec["nested_html"],
                )
                cell_rows[r_idx].append(cell)
                for c in range(c_start, min(c_start + c_span, num_cols)):
                    grid[r_idx][c] = txt
                if vm == "restart":
                    for c in range(c_start, min(c_start + c_span, num_cols)):
                        active_vmerge[c] = cell
                else:
                    for c in range(c_start, min(c_start + c_span, num_cols)):
                        active_vmerge.pop(c, None)

    # Determine header_row_count & whether row 0 is a genuine header
    header_row_count = 0
    for is_hdr in explicit_header_flags:
        if is_hdr:
            header_row_count += 1
        else:
            break

    has_explicit_hdr = header_row_count > 0
    if header_row_count <= 1 and num_rows >= 2 and cell_rows[0]:
        max_row0_rowspan = max(c.rowspan for c in cell_rows[0])
        row0_has_colspan = any(c.colspan > 1 for c in cell_rows[0])
        if max_row0_rowspan >= 2 and max_row0_rowspan < num_rows:
            header_row_count = max_row0_rowspan
        elif row0_has_colspan and num_rows >= 3:
            if len(cell_rows[1]) > len(cell_rows[0]) and all(len(c.text) <= 80 for c in cell_rows[1]):
                header_row_count = 2

    has_header = True
    if header_row_count == 0 and num_rows > 0:
        has_header = detect_table_has_header(grid, explicit_header=has_explicit_hdr)
        header_row_count = 1 if has_header else 0

    for r_idx in range(min(header_row_count, num_rows)):
        for cell in cell_rows[r_idx]:
            cell.is_header = True

    complexity_reasons: list[str] = []
    if has_nested_any:
        complexity_reasons.append("nested_table")
    if header_row_count >= 2:
        header_has_merge = any(
            (c.colspan > 1 or c.rowspan > 1)
            for r in range(min(header_row_count, num_rows))
            for c in cell_rows[r]
        )
        if header_has_merge:
            complexity_reasons.append(f"multi_level_merged_header({header_row_count}_rows)")
    if num_cols > max_gfm_cols:
        complexity_reasons.append(f"too_many_columns({num_cols}>{max_gfm_cols})")
    if is_ragged:
        complexity_reasons.append("ragged_column_grid")

    is_complex = bool(complexity_reasons)

    all_cell_texts = [
        cell.text
        for row in cell_rows
        for cell in row
        if cell.text
    ]
    raw_text = "\n".join(all_cell_texts)

    is_bp = False
    bp_reason: str | None = None
    if check_boilerplate:
        if is_boilerplate_header_table(all_cell_texts):
            is_bp = True
            bp_reason = "boilerplate_header_table"
        elif is_boilerplate_signature_table(all_cell_texts):
            is_bp = True
            bp_reason = "boilerplate_signature_table"

    return ParsedTable(
        index=table_index,
        rows=cell_rows,
        grid=grid,
        num_rows=num_rows,
        num_cols=num_cols,
        header_row_count=header_row_count,
        has_header=has_header,
        has_merges=has_merges,
        has_nested_table=has_nested_any,
        is_complex=is_complex,
        complexity_reasons=complexity_reasons,
        is_boilerplate=is_bp,
        boilerplate_reason=bp_reason,
        raw_text=raw_text,
    )


def build_parsed_table_from_matrix(
    raw_matrix: list[list[str | None]],
    table_index: int = 0,
    max_gfm_cols: int = 12,
    check_boilerplate: bool = True,
    page: int | None = None,
) -> ParsedTable:
    """Build a ParsedTable from a 2D cell matrix (e.g. from pdfplumber), unmerging None spanned cells."""
    if not raw_matrix:
        return ParsedTable(index=table_index)

    num_rows = len(raw_matrix)
    num_cols = max((len(r) for r in raw_matrix), default=0)
    if num_cols == 0:
        return ParsedTable(index=table_index)

    # Normalize matrix width and clean strings
    norm_matrix: list[list[str | None]] = []
    for row in raw_matrix:
        padded = list(row) + [None] * (num_cols - len(row))
        norm_row: list[str | None] = []
        for val in padded:
            if val is None:
                norm_row.append(None)
            else:
                norm_row.append(normalize_unicode(str(val)))
        norm_matrix.append(norm_row)

    # Detect merges (None cells in pdfplumber indicate horizontal/vertical merged spans)
    has_merges = any(val is None for row in norm_matrix for val in row)
    grid: list[list[str]] = [["" for _ in range(num_cols)] for _ in range(num_rows)]
    cell_rows: list[list[TableCell]] = [[] for _ in range(num_rows)]
    all_logical_texts: list[str] = []

    for r_idx in range(num_rows):
        for c_idx in range(num_cols):
            val = norm_matrix[r_idx][c_idx]
            if val is not None:
                grid[r_idx][c_idx] = val
                if val:
                    all_logical_texts.append(val)
                cell_rows[r_idx].append(
                    TableCell(
                        text=val,
                        row_idx=r_idx,
                        col_idx=c_idx,
                        is_header=(r_idx == 0),
                    )
                )
            else:
                # Propagate merged value: prefer left horizontal neighbor in same row if non-empty,
                # else top vertical neighbor (standard Word/pdfplumber merge layout).
                # Note: if col 0 is None in row > 0, it's definitely a vertical merge from above!
                if c_idx == 0 and r_idx > 0:
                    fill_val = grid[r_idx - 1][c_idx]
                elif r_idx > 0 and grid[r_idx - 1][c_idx] and (c_idx == 0 or norm_matrix[r_idx][c_idx - 1] is not None):
                    # Heuristic: if cell above exists and left cell is a distinct non-empty col, check
                    fill_val = grid[r_idx - 1][c_idx] if c_idx == 0 else grid[r_idx][c_idx - 1]
                elif c_idx > 0 and grid[r_idx][c_idx - 1]:
                    fill_val = grid[r_idx][c_idx - 1]
                elif r_idx > 0 and grid[r_idx - 1][c_idx]:
                    fill_val = grid[r_idx - 1][c_idx]
                else:
                    fill_val = ""
                grid[r_idx][c_idx] = fill_val
                cell_rows[r_idx].append(
                    TableCell(
                        text=fill_val,
                        row_idx=r_idx,
                        col_idx=c_idx,
                        is_header=(r_idx == 0),
                    )
                )

    has_header = detect_table_has_header(grid, explicit_header=False)
    if not has_header and cell_rows:
        for cell in cell_rows[0]:
            cell.is_header = False

    complexity_reasons: list[str] = []
    if num_cols > max_gfm_cols:
        complexity_reasons.append(f"too_many_columns({num_cols}>{max_gfm_cols})")

    is_bp = False
    bp_reason: str | None = None
    if check_boilerplate:
        if is_boilerplate_header_table(all_logical_texts):
            is_bp = True
            bp_reason = "boilerplate_header_table"
        elif is_boilerplate_signature_table(all_logical_texts):
            is_bp = True
            bp_reason = "boilerplate_signature_table"

    return ParsedTable(
        index=table_index,
        rows=cell_rows,
        grid=grid,
        num_rows=num_rows,
        num_cols=num_cols,
        header_row_count=(1 if (num_rows > 0 and has_header) else 0),
        has_header=has_header,
        page=page,
        has_merges=has_merges,
        has_nested_table=False,
        is_complex=bool(complexity_reasons),
        complexity_reasons=complexity_reasons,
        is_boilerplate=is_bp,
        boilerplate_reason=bp_reason,
        raw_text="\n".join(all_logical_texts),
    )


def _escape_gfm_cell(text: str) -> str:
    if not text:
        return ""
    escaped = text.replace("|", r"\|")
    escaped = escaped.replace("\n", "<br>")
    return escaped.strip()


def _render_gfm_chunk(
    header_row: list[str],
    data_rows: list[list[str]],
    *,
    empty_header: bool = False,
) -> str:
    num_cols = max(len(header_row), *(len(r) for r in data_rows)) if data_rows else len(header_row)
    if num_cols == 0:
        return ""

    def fmt_row(cells: list[str]) -> str:
        padded = list(cells) + [""] * (num_cols - len(cells))
        return "| " + " | ".join(_escape_gfm_cell(c) for c in padded) + " |"

    if empty_header:
        hdr_line = "| " + " | ".join(" " for _ in range(num_cols)) + " |"
    else:
        hdr_line = fmt_row(header_row)

    lines = [
        hdr_line,
        "| " + " | ".join("---" for _ in range(num_cols)) + " |",
    ]
    for row in data_rows:
        lines.append(fmt_row(row))
    return "\n".join(lines)


def _render_html_cell(cell: TableCell) -> str:
    tag = "th" if cell.is_header else "td"
    attrs: list[str] = []
    if cell.colspan > 1:
        attrs.append(f'colspan="{cell.colspan}"')
    if cell.rowspan > 1:
        attrs.append(f'rowspan="{cell.rowspan}"')
    attr_str = (" " + " ".join(attrs)) if attrs else ""
    if cell.has_nested_table and cell.nested_html is not None:
        inner = cell.nested_html
    else:
        inner = html.escape(cell.text).replace("\n", "<br>")
    return f"<{tag}{attr_str}>{inner}</{tag}>"


def _render_html_table_single(
    table: ParsedTable,
    body_row_indices: list[int] | None = None,
) -> str:
    if table.num_rows == 0:
        return ""
    hdr_count = min(table.header_row_count, table.num_rows)
    if body_row_indices is None:
        body_row_indices = list(range(hdr_count, table.num_rows))

    lines: list[str] = ["<table>"]
    if hdr_count > 0:
        lines.append("  <thead>")
        for r_idx in range(hdr_count):
            cells_html = "".join(_render_html_cell(c) for c in table.rows[r_idx])
            lines.append(f"    <tr>{cells_html}</tr>")
        lines.append("  </thead>")
    if body_row_indices:
        lines.append("  <tbody>")
        for r_idx in body_row_indices:
            cells_html = "".join(_render_html_cell(c) for c in table.rows[r_idx])
            lines.append(f"    <tr>{cells_html}</tr>")
        lines.append("  </tbody>")
    lines.append("</table>")
    return "\n".join(lines)


def render_table_markdown(
    table: ParsedTable,
    max_rows: int = 30,
    max_tokens: int = 1200,
    chars_per_token: float = 3.5,
) -> str:
    """Render ParsedTable as GFM Markdown or HTML <table>, splitting long tables with repeated headers."""
    if table.num_rows == 0 or table.num_cols == 0:
        return ""

    headerless_prefix = ""
    if not table.has_header:
        if table.page is not None:
            headerless_prefix = f"<!-- bang-khong-co-tieu-de trang {table.page} -->\n"
        else:
            headerless_prefix = "<!-- bang-khong-co-tieu-de -->\n"

    if table.is_complex:
        hdr_count = min(table.header_row_count, table.num_rows)
        body_indices = list(range(hdr_count, table.num_rows))
        full_html = _render_html_table_single(table)
        if len(body_indices) <= max_rows and estimate_tokens(full_html, chars_per_token) <= max_tokens:
            return headerless_prefix + full_html
        row_end_reach: dict[int, int] = {}
        for r_idx in body_indices:
            max_end = r_idx
            for cell in table.rows[r_idx]:
                max_end = max(max_end, cell.row_idx + cell.rowspan - 1)
            row_end_reach[r_idx] = max_end

        chunks: list[list[int]] = []
        current: list[int] = []
        current_max_end = -1
        for r_idx in body_indices:
            current.append(r_idx)
            current_max_end = max(current_max_end, row_end_reach[r_idx])
            can_split = r_idx >= current_max_end
            if can_split and (
                len(current) >= max_rows
                or estimate_tokens(_render_html_table_single(table, current), chars_per_token) >= max_tokens
            ):
                chunks.append(current)
                current = []
                current_max_end = -1
        if current:
            chunks.append(current)
        if not chunks:
            return headerless_prefix + full_html
        rendered_parts = [_render_html_table_single(table, ch) for ch in chunks]
        return headerless_prefix + "\n\n<!-- table-continuation -->\n\n".join(rendered_parts)

    if table.has_header:
        header_row = table.grid[0]
        data_rows = table.grid[1:]
        empty_hdr = False
    else:
        header_row = ["" for _ in range(table.num_cols)]
        data_rows = table.grid
        empty_hdr = True

    if not data_rows:
        return headerless_prefix + _render_gfm_chunk(header_row, [], empty_header=empty_hdr)

    full_gfm = _render_gfm_chunk(header_row, data_rows, empty_header=empty_hdr)
    if len(data_rows) <= max_rows and estimate_tokens(full_gfm, chars_per_token) <= max_tokens:
        return headerless_prefix + full_gfm

    chunks_rows: list[list[list[str]]] = []
    cur_rows: list[list[str]] = []
    header_tokens = estimate_tokens(
        _render_gfm_chunk(header_row, [], empty_header=empty_hdr), chars_per_token
    )

    for row in data_rows:
        candidate_rows = cur_rows + [row]
        candidate_tokens = header_tokens + sum(
            estimate_tokens("| " + " | ".join(_escape_gfm_cell(c) for c in r) + " |\n", chars_per_token)
            for r in candidate_rows
        )
        if cur_rows and (len(candidate_rows) > max_rows or candidate_tokens > max_tokens):
            chunks_rows.append(cur_rows)
            cur_rows = [row]
        else:
            cur_rows.append(row)
    if cur_rows:
        chunks_rows.append(cur_rows)

    rendered = [_render_gfm_chunk(header_row, ch, empty_header=empty_hdr) for ch in chunks_rows]
    return headerless_prefix + "\n\n<!-- table-continuation -->\n\n".join(rendered)
