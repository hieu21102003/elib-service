"""OOXML table parsing, unmerging, HTML fallback for complex tables, and long-table chunking."""

from __future__ import annotations

import html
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
    has_merges: bool = False
    has_nested_table: bool = False
    is_complex: bool = False
    complexity_reasons: list[str] = field(default_factory=list)
    is_boilerplate: bool = False
    boilerplate_reason: str | None = None
    raw_text: str = ""


def _extract_paragraph_text_simple(p_el: Any, footnotes_map: dict[str, str] | None = None) -> str:
    """Extract normalized text from a w:p element inside a table cell."""
    parts: list[str] = []
    for node in p_el.iter():
        tag = node.tag
        if tag == f"{W}del":
            # Skip tracked deletions
            continue
        # Check if ancestor is w:del or w:instrText
        parent = node.getparent()
        skip = False
        while parent is not None and parent is not p_el:
            if parent.tag in (f"{W}del", f"{W}instrText"):
                skip = True
                break
            parent = parent.getparent()
        if skip:
            continue
        if tag == f"{W}t" and node.text:
            parts.append(node.text)
        elif tag == f"{W}tab":
            parts.append(" ")
        elif tag == f"{W}br":
            parts.append("\n")
        elif tag == f"{W}cr":
            parts.append("\n")
        elif tag == f"{W}footnoteReference":
            fn_id = node.get(f"{W}id")
            if fn_id and footnotes_map and fn_id in footnotes_map:
                parts.append(f"[{fn_id}]")
    return normalize_unicode("".join(parts))


def _extract_cell_content(
    tc_el: Any,
    footnotes_map: dict[str, str] | None = None,
) -> tuple[str, bool, str | None]:
    """Extract cell text, nested table flag, and optional HTML body for nested tables."""
    text_parts: list[str] = []
    html_parts: list[str] = []
    has_nested = False

    for child in tc_el:
        if child.tag == f"{W}p":
            ptxt = _extract_paragraph_text_simple(child, footnotes_map)
            if ptxt:
                text_parts.append(ptxt)
                html_parts.append(html.escape(ptxt).replace("\n", "<br>"))
        elif child.tag == f"{W}tbl":
            has_nested = True
            nested = parse_ooxml_table(child, table_index=-1, footnotes_map=footnotes_map, check_boilerplate=False)
            if nested.raw_text:
                text_parts.append(nested.raw_text)
            html_parts.append(_render_html_table_single(nested))
        elif child.tag == f"{W}sdt":
            sdt_content = child.find(f"{W}sdtContent")
            if sdt_content is not None:
                for sub in sdt_content:
                    if sub.tag == f"{W}p":
                        ptxt = _extract_paragraph_text_simple(sub, footnotes_map)
                        if ptxt:
                            text_parts.append(ptxt)
                            html_parts.append(html.escape(ptxt).replace("\n", "<br>"))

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
        for tc in tr.findall(f"{W}tc"):
            colspan = _get_grid_span(tc)
            vmerge = _get_vmerge(tc)
            if colspan > 1 or vmerge is not None:
                has_merges = True
            text, has_nested, nested_html = _extract_cell_content(tc, footnotes_map)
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
    # Track active vertically merged cell per column
    active_vmerge: dict[int, TableCell] = {}

    for r_idx, r_cells in enumerate(raw_rows):
        for spec in r_cells:
            c_start = spec["col_idx"]
            c_span = spec["colspan"]
            vm = spec["vmerge"]
            txt = spec["text"]

            if vm == "continue":
                # Continuation of vertical merge from an earlier row
                anchor = active_vmerge.get(c_start)
                if anchor is not None:
                    anchor.rowspan += 1
                    # Repeat anchor text into unmerged grid
                    for c in range(c_start, min(c_start + c_span, num_cols)):
                        grid[r_idx][c] = anchor.text
                    # If continuation cell unexpectedly has text, append so zero data is lost
                    if txt and txt != anchor.text:
                        anchor.text = f"{anchor.text}\n{txt}".strip() if anchor.text else txt
                        for rr in range(anchor.row_idx, r_idx + 1):
                            for cc in range(anchor.col_idx, min(anchor.col_idx + anchor.colspan, num_cols)):
                                grid[rr][cc] = anchor.text
                else:
                    # Orphan vMerge continue — treat as normal cell so no text is lost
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

    # Determine header_row_count
    header_row_count = 0
    for is_hdr in explicit_header_flags:
        if is_hdr:
            header_row_count += 1
        else:
            break

    # Infer multi-row header if row 0 spans vertically into row 1+ (typical multi-level table header)
    if header_row_count <= 1 and num_rows >= 2 and cell_rows[0]:
        max_row0_rowspan = max(c.rowspan for c in cell_rows[0])
        row0_has_colspan = any(c.colspan > 1 for c in cell_rows[0])
        if max_row0_rowspan >= 2 and max_row0_rowspan < num_rows:
            # Multi-level header detected when row 0 has vertical merges covering subheaders
            header_row_count = max_row0_rowspan
        elif row0_has_colspan and num_rows >= 3:
            # Check if row 1 looks like sub-column headers under row 0's colspan
            # (row 1 has more cells than row 0 and no long prose)
            if len(cell_rows[1]) > len(cell_rows[0]) and all(len(c.text) <= 80 for c in cell_rows[1]):
                header_row_count = 2

    if header_row_count == 0 and num_rows > 0:
        header_row_count = 1

    # Mark is_header on TableCells
    for r_idx in range(min(header_row_count, num_rows)):
        for cell in cell_rows[r_idx]:
            cell.is_header = True

    # Determine complexity (HTML fallback)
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

    # Collect raw text (from logical cells, avoiding repetition from unmerging!)
    all_cell_texts = [
        cell.text
        for row in cell_rows
        for cell in row
        if cell.text
    ]
    raw_text = "\n".join(all_cell_texts)

    # Check boilerplate layout tables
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
        has_merges=has_merges,
        has_nested_table=has_nested_any,
        is_complex=is_complex,
        complexity_reasons=complexity_reasons,
        is_boilerplate=is_bp,
        boilerplate_reason=bp_reason,
        raw_text=raw_text,
    )


def _escape_gfm_cell(text: str) -> str:
    """Escape cell text for GFM table cell."""
    if not text:
        return ""
    escaped = text.replace("|", r"\|")
    escaped = escaped.replace("\n", "<br>")
    return escaped.strip()


def _render_gfm_chunk(header_row: list[str], data_rows: list[list[str]]) -> str:
    """Render one GFM table chunk."""
    num_cols = max(len(header_row), *(len(r) for r in data_rows)) if data_rows else len(header_row)
    if num_cols == 0:
        return ""

    def fmt_row(cells: list[str]) -> str:
        padded = list(cells) + [""] * (num_cols - len(cells))
        return "| " + " | ".join(_escape_gfm_cell(c) for c in padded) + " |"

    lines = [
        fmt_row(header_row),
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
    """Render a ParsedTable (or slice of its body rows) as clean HTML <table>."""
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

    if table.is_complex:
        hdr_count = min(table.header_row_count, table.num_rows)
        body_indices = list(range(hdr_count, table.num_rows))
        full_html = _render_html_table_single(table)
        if len(body_indices) <= max_rows and estimate_tokens(full_html, chars_per_token) <= max_tokens:
            return full_html
        # Check if body rows have cross-row vMerges; split only at safe row boundaries
        # where no cell's rowspan crosses the split boundary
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
            return full_html
        rendered_parts = [_render_html_table_single(table, ch) for ch in chunks]
        return "\n\n<!-- table-continuation -->\n\n".join(rendered_parts)

    # GFM rendering using unmerged grid
    header_row = table.grid[0]
    data_rows = table.grid[1:]
    if not data_rows:
        # Single-row table: render as header + empty body or single-row GFM
        return _render_gfm_chunk(header_row, [])

    full_gfm = _render_gfm_chunk(header_row, data_rows)
    if len(data_rows) <= max_rows and estimate_tokens(full_gfm, chars_per_token) <= max_tokens:
        return full_gfm

    # Split into chunks repeating the header row
    chunks_rows: list[list[list[str]]] = []
    cur_rows: list[list[str]] = []
    header_tokens = estimate_tokens(_render_gfm_chunk(header_row, []), chars_per_token)

    for row in data_rows:
        row_str = "| " + " | ".join(_escape_gfm_cell(c) for c in row) + " |"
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

    rendered = [_render_gfm_chunk(header_row, ch) for ch in chunks_rows]
    return "\n\n<!-- table-continuation -->\n\n".join(rendered)
