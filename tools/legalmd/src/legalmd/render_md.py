"""Render a structured DocumentTree into SPEC-compliant RAG-ready Markdown."""

from __future__ import annotations

import datetime
from dataclasses import dataclass
from typing import Any

import yaml

from legalmd.clean import estimate_tokens, normalize_unicode
from legalmd.classify import BlockKind, ClassifiedBlock
from legalmd.tables import render_table_markdown
from legalmd.tree import (
    AppendixNode,
    ArticleNode,
    ChapterNode,
    ClauseNode,
    DocumentTree,
    PointNode,
    SectionNode,
)

VALID_TRANG_THAI = {
    "con_hieu_luc",
    "het_hieu_luc_mot_phan",
    "het_hieu_luc",
    "chua_co_hieu_luc",
}


@dataclass
class RenderConfig:
    # Ước lượng chars/3.5 thường thấp hơn ~33% so với token thật (Gemini) ở chunk dài/có bảng,
    # nên ngưỡng mặc định 1100 ước lượng tương đương ~1450 token thật.
    max_tokens: int = 1100
    chars_per_token: float = 3.5
    max_table_rows: int = 30


def _format_date_str(val: Any) -> str:
    if isinstance(val, datetime.datetime):
        return val.date().isoformat()
    if isinstance(val, datetime.date):
        return val.isoformat()
    return str(val).strip()


def build_frontmatter_dict(metadata: dict[str, Any]) -> dict[str, Any]:
    """Build ordered frontmatter dictionary from documents.yaml entry."""
    fm: dict[str, Any] = {
        "so_hieu": normalize_unicode(str(metadata["so_hieu"])),
        "loai_van_ban": normalize_unicode(str(metadata["loai_van_ban"])),
        "ten_van_ban": normalize_unicode(str(metadata["ten_van_ban"])),
    }
    if metadata.get("ten_ngan"):
        fm["ten_ngan"] = normalize_unicode(str(metadata["ten_ngan"]))
    fm["ngay_ban_hanh"] = _format_date_str(metadata["ngay_ban_hanh"])
    fm["trang_thai"] = str(metadata["trang_thai"]).strip()
    if metadata.get("co_quan_ban_hanh"):
        fm["co_quan_ban_hanh"] = normalize_unicode(str(metadata["co_quan_ban_hanh"]))
    if metadata.get("ngay_hieu_luc"):
        fm["ngay_hieu_luc"] = _format_date_str(metadata["ngay_hieu_luc"])
    if metadata.get("ban_hop_nhat"):
        fm["ban_hop_nhat"] = normalize_unicode(str(metadata["ban_hop_nhat"]))
    if "sua_doi_van_ban" in metadata and metadata["sua_doi_van_ban"] is not None:
        fm["sua_doi_van_ban"] = [normalize_unicode(str(x)) for x in metadata["sua_doi_van_ban"]]
    nguon = metadata.get("nguon") or metadata.get("nguon_url")
    if nguon:
        fm["nguon"] = normalize_unicode(str(nguon))
    if "bi_danh" in metadata and metadata["bi_danh"] is not None:
        fm["bi_danh"] = [normalize_unicode(str(x)) for x in metadata["bi_danh"]]
    if "phu_luc_khong_nap" in metadata and metadata["phu_luc_khong_nap"]:
        raw_pl = metadata["phu_luc_khong_nap"]
        if isinstance(raw_pl, str):
            fm["phu_luc_khong_nap"] = [normalize_unicode(raw_pl)]
        else:
            fm["phu_luc_khong_nap"] = [normalize_unicode(str(x)) for x in raw_pl]
    if metadata.get("fixture") is True:
        fm["fixture"] = True
    return fm


def render_frontmatter(metadata: dict[str, Any]) -> str:
    fm = build_frontmatter_dict(metadata)
    dumped = yaml.safe_dump(
        fm,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=1000,
    ).strip()
    return f"---\n{dumped}\n---"


def _render_quote_lines(text: str) -> str:
    lines = text.splitlines() or [text]
    out: list[str] = []
    for line in lines:
        cleaned = normalize_unicode(line)
        # Never allow an ATX heading inside a blockquote
        if cleaned.startswith("#"):
            cleaned = "\\" + cleaned
        out.append(f"> {cleaned}" if cleaned else ">")
    return "\n".join(out)


def _render_block(
    blk: ClassifiedBlock,
    config: RenderConfig,
    bullet_indent: int = 0,
) -> str:
    if blk.kind == BlockKind.TABLE and blk.table is not None:
        return render_table_markdown(
            blk.table,
            max_rows=config.max_table_rows,
            max_tokens=config.max_tokens,
            chars_per_token=config.chars_per_token,
        )
    if blk.kind == BlockKind.QUOTE:
        return _render_quote_lines(blk.text)
    if blk.kind == BlockKind.BULLET:
        indent = " " * min(2, max(0, bullet_indent))
        txt = normalize_unicode(blk.text)
        if not txt.startswith("- "):
            txt = f"- {txt.lstrip('-•–—+ ')}"
        return f"{indent}{txt}"
    # CLAUSE, POINT, PARAGRAPH, PREAMBLE: 0 indentation, preserve exact numbering
    return normalize_unicode(blk.text)


def _join_rendered_blocks(blocks: list[tuple[BlockKind, str]]) -> str:
    """Join rendered blocks with clean spacing, merging adjacent quotes into one blockquote."""
    parts: list[str] = []
    for idx, (kind, text) in enumerate(blocks):
        if not text:
            continue
        if idx > 0 and kind == BlockKind.QUOTE and blocks[idx - 1][0] == BlockKind.QUOTE:
            # Join consecutive quote paragraphs inside the same blockquote
            parts[-1] = parts[-1] + "\n>\n" + text
        else:
            parts.append(text)
    return "\n\n".join(parts)


def _render_footnotes(footnotes: list[str]) -> str:
    lines: list[str] = []
    for fn in footnotes:
        txt = normalize_unicode(fn)
        if not txt:
            continue
        if txt.lower().startswith("chú thích:"):
            txt = txt[len("chú thích:"):].strip()
        lines.append(f"Chú thích: {txt}")
    return "\n\n".join(lines)


def _article_context(
    loai: str,
    so_hieu: str,
    article: ArticleNode,
    clause_num: str | None = None,
    point_letter: str | None = None,
) -> str:
    segs = [f"{loai} {so_hieu}"]
    if article.chapter_num:
        segs.append(f"Chương {article.chapter_num}")
    if article.section_num:
        segs.append(f"Mục {article.section_num}")
    segs.append(f"Điều {article.num}")
    if clause_num is not None:
        segs.append(f"Khoản {clause_num}")
    if point_letter is not None:
        segs.append(f"Điểm {point_letter}")
    return "Ngữ cảnh: " + " – ".join(segs)


def _render_point_body(point: PointNode, config: RenderConfig) -> list[tuple[BlockKind, str]]:
    rendered: list[tuple[BlockKind, str]] = [
        (point.lead_block.kind, _render_block(point.lead_block, config, bullet_indent=0))
    ]
    for child in point.children:
        b_indent = 2 if child.kind == BlockKind.BULLET else 0
        rendered.append((child.kind, _render_block(child, config, bullet_indent=b_indent)))
    return rendered


def _render_clause_body_flat(clause: ClauseNode, config: RenderConfig) -> list[tuple[BlockKind, str]]:
    rendered: list[tuple[BlockKind, str]] = [
        (clause.lead_block.kind, _render_block(clause.lead_block, config, bullet_indent=0))
    ]
    for item in clause.ordered_items:
        if isinstance(item, PointNode):
            rendered.extend(_render_point_body(item, config))
        else:
            b_indent = 2 if item.kind == BlockKind.BULLET else 0
            rendered.append((item.kind, _render_block(item, config, bullet_indent=b_indent)))
    return rendered


def _render_article(
    article: ArticleNode,
    loai: str,
    so_hieu: str,
    config: RenderConfig,
) -> str:
    if article.title:
        art_heading = f"### Điều {article.num}. {normalize_unicode(article.title)} [{so_hieu}]"
    else:
        art_heading = f"### Điều {article.num} [{so_hieu}]"
    art_ctx = _article_context(loai, so_hieu, article)

    # First render flat version to measure token length
    flat_blocks: list[tuple[BlockKind, str]] = []
    for item in article.ordered_items:
        if isinstance(item, ClauseNode):
            flat_blocks.extend(_render_clause_body_flat(item, config))
        else:
            flat_blocks.append((item.kind, _render_block(item, config, bullet_indent=0)))

    flat_body = _join_rendered_blocks(flat_blocks)
    fn_text = _render_footnotes(article.footnotes)

    flat_sections = [f"{art_heading}\n{art_ctx}"]
    if flat_body:
        flat_sections.append(flat_body)
    if fn_text:
        flat_sections.append(fn_text)
    full_flat = "\n\n".join(flat_sections)

    # Check if splitting by Clause is needed and possible
    total_tokens = estimate_tokens(full_flat, config.chars_per_token)
    if total_tokens <= config.max_tokens or not article.clauses:
        return full_flat

    # Split long Article by Clauses (####) and optionally Points (#####)
    sections: list[str] = [f"{art_heading}\n{art_ctx}"]

    # Collect items before/between clauses cleanly
    pending_loose: list[tuple[BlockKind, str]] = []

    def flush_loose() -> None:
        if pending_loose:
            joined = _join_rendered_blocks(pending_loose)
            if joined:
                sections.append(joined)
            pending_loose.clear()

    for item in article.ordered_items:
        if not isinstance(item, ClauseNode):
            pending_loose.append((item.kind, _render_block(item, config, bullet_indent=0)))
            continue

        flush_loose()
        clause = item
        clause_heading = f"#### Khoản {clause.num} – Điều {article.num} [{so_hieu}]"
        clause_ctx = _article_context(loai, so_hieu, article, clause_num=clause.num)

        clause_flat_blocks = _render_clause_body_flat(clause, config)
        clause_flat_body = _join_rendered_blocks(clause_flat_blocks)
        clause_flat_chunk = f"{clause_heading}\n{clause_ctx}\n\n{clause_flat_body}"

        clause_tokens = estimate_tokens(clause_flat_chunk, config.chars_per_token)
        if clause_tokens <= config.max_tokens or not clause.points:
            sections.append(clause_flat_chunk)
            continue

        # Clause is STILL too long and has Points -> split by Points (#####)
        sections.append(f"{clause_heading}\n{clause_ctx}")
        clause_intro: list[tuple[BlockKind, str]] = [
            (clause.lead_block.kind, _render_block(clause.lead_block, config, bullet_indent=0))
        ]
        for c_item in clause.ordered_items:
            if not isinstance(c_item, PointNode):
                b_indent = 2 if c_item.kind == BlockKind.BULLET else 0
                clause_intro.append((c_item.kind, _render_block(c_item, config, bullet_indent=b_indent)))
                continue

            if clause_intro:
                joined_intro = _join_rendered_blocks(clause_intro)
                if joined_intro:
                    sections.append(joined_intro)
                clause_intro.clear()

            pt = c_item
            pt_heading = f"##### Điểm {pt.letter} – Khoản {clause.num} – Điều {article.num} [{so_hieu}]"
            pt_ctx = _article_context(
                loai, so_hieu, article, clause_num=clause.num, point_letter=pt.letter
            )
            pt_body = _join_rendered_blocks(_render_point_body(pt, config))
            sections.append(f"{pt_heading}\n{pt_ctx}\n\n{pt_body}")

        if clause_intro:
            joined_intro = _join_rendered_blocks(clause_intro)
            if joined_intro:
                sections.append(joined_intro)

    flush_loose()
    if fn_text:
        sections.append(fn_text)

    return "\n\n".join(sections)


def _render_appendix(
    appendix: AppendixNode,
    loai: str,
    so_hieu: str,
    config: RenderConfig,
) -> str:
    if appendix.num and appendix.title:
        h2 = f"## PHỤ LỤC {appendix.num}. {normalize_unicode(appendix.title)}"
        h3 = f"### Phụ lục {appendix.num} [{so_hieu}]"
        ctx = f"Ngữ cảnh: {loai} {so_hieu} – Phụ lục {appendix.num}"
    elif appendix.num:
        h2 = f"## PHỤ LỤC {appendix.num}"
        h3 = f"### Phụ lục {appendix.num} [{so_hieu}]"
        ctx = f"Ngữ cảnh: {loai} {so_hieu} – Phụ lục {appendix.num}"
    elif appendix.title:
        h2 = f"## PHỤ LỤC. {normalize_unicode(appendix.title)}"
        h3 = f"### Phụ lục [{so_hieu}]"
        ctx = f"Ngữ cảnh: {loai} {so_hieu} – Phụ lục"
    else:
        h2 = "## PHỤ LỤC"
        h3 = f"### Phụ lục [{so_hieu}]"
        ctx = f"Ngữ cảnh: {loai} {so_hieu} – Phụ lục"

    body_blocks = [(b.kind, _render_block(b, config, bullet_indent=0)) for b in appendix.blocks]
    body_text = _join_rendered_blocks(body_blocks)
    fn_text = _render_footnotes(appendix.footnotes)

    parts = [h2, f"{h3}\n{ctx}"]
    if body_text:
        parts.append(body_text)
    if fn_text:
        parts.append(fn_text)
    return "\n\n".join(parts)


def render_markdown(
    tree: DocumentTree,
    metadata: dict[str, Any],
    config: RenderConfig | None = None,
) -> str:
    """Render full SPEC-compliant Markdown string from DocumentTree and metadata."""
    cfg = config or RenderConfig()
    so_hieu = normalize_unicode(str(metadata["so_hieu"]))
    loai = normalize_unicode(str(metadata["loai_van_ban"]))
    ten = normalize_unicode(str(metadata["ten_van_ban"]))
    ten_ngan = normalize_unicode(str(metadata["ten_ngan"])) if metadata.get("ten_ngan") else ""
    display_name = ten_ngan if ten_ngan else loai

    sections: list[str] = []

    # 1. Frontmatter
    sections.append(render_frontmatter(metadata))

    # 2. H1 Title (uses ten_ngan when present, avoiding duplicate "— <ten>" when ten_ngan == ten)
    if ten_ngan and ten_ngan.lower() == ten.lower():
        sections.append(f"# {display_name} {so_hieu}")
    else:
        sections.append(f"# {display_name} {so_hieu} — {ten}")

    # 2b. Consolidated law sources (Văn bản hợp nhất – nguồn sửa đổi)
    if tree.consolidated_sources:
        cs_blocks = [(b.kind, _render_block(b, cfg)) for b in tree.consolidated_sources]
        cs_body = _join_rendered_blocks(cs_blocks)
        cs_parts = ["## Văn bản hợp nhất – nguồn sửa đổi", cs_body]
        cs_fn = _render_footnotes(tree.consolidated_footnotes)
        if cs_fn:
            cs_parts.append(cs_fn)
        sections.append("\n\n".join(p for p in cs_parts if p))

    # 3. Preamble / Căn cứ ban hành
    if tree.preamble:
        pre_blocks = [(b.kind, _render_block(b, cfg)) for b in tree.preamble]
        pre_body = _join_rendered_blocks(pre_blocks)
        pre_parts = ["## Căn cứ ban hành", pre_body]
        pre_fn = _render_footnotes(tree.preamble_footnotes)
        if pre_fn:
            pre_parts.append(pre_fn)
        sections.append("\n\n".join(p for p in pre_parts if p))

    # 4. Body (Chapters, Sections, Articles)
    def render_section_node(sec: SectionNode) -> None:
        if sec.chapter_num:
            if sec.title:
                h2 = f"## Chương {sec.chapter_num} – Mục {sec.num}. {normalize_unicode(sec.title)}"
            else:
                h2 = f"## Chương {sec.chapter_num} – Mục {sec.num}"
        else:
            if sec.title:
                h2 = f"## Mục {sec.num}. {normalize_unicode(sec.title)}"
            else:
                h2 = f"## Mục {sec.num}"
        sections.append(h2)
        if sec.loose_blocks:
            loose = _join_rendered_blocks([(b.kind, _render_block(b, cfg)) for b in sec.loose_blocks])
            if loose:
                sections.append(loose)
        sec_fn = _render_footnotes(sec.footnotes)
        if sec_fn:
            sections.append(sec_fn)
        for art in sec.articles:
            sections.append(_render_article(art, display_name, so_hieu, cfg))

    for item in tree.body_items:
        if isinstance(item, ChapterNode):
            if item.title:
                h2 = f"## Chương {item.num}. {normalize_unicode(item.title)}"
            else:
                h2 = f"## Chương {item.num}"
            sections.append(h2)
            if item.loose_blocks:
                loose = _join_rendered_blocks([(b.kind, _render_block(b, cfg)) for b in item.loose_blocks])
                if loose:
                    sections.append(loose)
            chap_fn = _render_footnotes(item.footnotes)
            if chap_fn:
                sections.append(chap_fn)
            for sub in item.items:
                if isinstance(sub, SectionNode):
                    render_section_node(sub)
                elif isinstance(sub, ArticleNode):
                    sections.append(_render_article(sub, display_name, so_hieu, cfg))
        elif isinstance(item, SectionNode):
            render_section_node(item)
        elif isinstance(item, ArticleNode):
            sections.append(_render_article(item, display_name, so_hieu, cfg))

    # 5. Appendices
    for app in tree.appendices:
        sections.append(_render_appendix(app, display_name, so_hieu, cfg))

    return "\n\n".join(s for s in sections if s).strip() + "\n"
