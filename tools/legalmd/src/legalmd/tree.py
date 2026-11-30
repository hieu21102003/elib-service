"""Build structured hierarchical legal document tree from classified blocks."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterator

from legalmd.classify import BlockKind, ClassifiedBlock
from legalmd.tables import ParsedTable


@dataclass
class PointNode:
    letter: str
    lead_block: ClassifiedBlock
    children: list[ClassifiedBlock] = field(default_factory=list)


@dataclass
class ClauseNode:
    num: str
    lead_block: ClassifiedBlock
    ordered_items: list[ClassifiedBlock | PointNode] = field(default_factory=list)

    @property
    def points(self) -> list[PointNode]:
        return [item for item in self.ordered_items if isinstance(item, PointNode)]


@dataclass
class ArticleNode:
    num: str
    title: str
    chapter_num: str | None = None
    chapter_title: str | None = None
    section_num: str | None = None
    section_title: str | None = None
    ordered_items: list[ClassifiedBlock | ClauseNode] = field(default_factory=list)
    footnotes: list[str] = field(default_factory=list)
    source_index: int = 0
    pages: list[int] = field(default_factory=list)

    @property
    def clauses(self) -> list[ClauseNode]:
        return [item for item in self.ordered_items if isinstance(item, ClauseNode)]

    @property
    def intro_items(self) -> list[ClassifiedBlock]:
        out: list[ClassifiedBlock] = []
        for item in self.ordered_items:
            if isinstance(item, ClauseNode):
                break
            out.append(item)
        return out


@dataclass
class SectionNode:
    num: str
    title: str
    chapter_num: str | None = None
    articles: list[ArticleNode] = field(default_factory=list)
    loose_blocks: list[ClassifiedBlock] = field(default_factory=list)
    footnotes: list[str] = field(default_factory=list)


@dataclass
class ChapterNode:
    num: str
    title: str
    items: list[SectionNode | ArticleNode] = field(default_factory=list)
    loose_blocks: list[ClassifiedBlock] = field(default_factory=list)
    footnotes: list[str] = field(default_factory=list)


@dataclass
class AppendixNode:
    num: str
    title: str
    blocks: list[ClassifiedBlock] = field(default_factory=list)
    footnotes: list[str] = field(default_factory=list)
    pages: list[int] = field(default_factory=list)


@dataclass
class DocumentTree:
    consolidated_sources: list[ClassifiedBlock] = field(default_factory=list)
    consolidated_footnotes: list[str] = field(default_factory=list)
    preamble: list[ClassifiedBlock] = field(default_factory=list)
    preamble_footnotes: list[str] = field(default_factory=list)
    body_items: list[ChapterNode | SectionNode | ArticleNode] = field(default_factory=list)
    appendices: list[AppendixNode] = field(default_factory=list)

    def iter_articles(self) -> Iterator[ArticleNode]:
        for item in self.body_items:
            if isinstance(item, ArticleNode):
                yield item
            elif isinstance(item, SectionNode):
                yield from item.articles
            elif isinstance(item, ChapterNode):
                for sub in item.items:
                    if isinstance(sub, ArticleNode):
                        yield sub
                    elif isinstance(sub, SectionNode):
                        yield from sub.articles

    def iter_table_blocks(self) -> Iterator[ClassifiedBlock]:
        def walk_blocks(blks: list[ClassifiedBlock]) -> Iterator[ClassifiedBlock]:
            for b in blks:
                if b.kind == BlockKind.TABLE and b.table is not None:
                    yield b

        yield from walk_blocks(self.consolidated_sources)
        yield from walk_blocks(self.preamble)
        for item in self.body_items:
            if isinstance(item, ChapterNode):
                yield from walk_blocks(item.loose_blocks)
                for sub in item.items:
                    if isinstance(sub, SectionNode):
                        yield from walk_blocks(sub.loose_blocks)
                        for art in sub.articles:
                            yield from _iter_article_table_blocks(art)
                    elif isinstance(sub, ArticleNode):
                        yield from _iter_article_table_blocks(sub)
            elif isinstance(item, SectionNode):
                yield from walk_blocks(item.loose_blocks)
                for art in item.articles:
                    yield from _iter_article_table_blocks(art)
            elif isinstance(item, ArticleNode):
                yield from _iter_article_table_blocks(item)

        for app in self.appendices:
            yield from walk_blocks(app.blocks)

    def iter_tables(self) -> Iterator[ParsedTable]:
        for tb in self.iter_table_blocks():
            if tb.table is not None:
                yield tb.table


def _iter_article_table_blocks(article: ArticleNode) -> Iterator[ClassifiedBlock]:
    for item in article.ordered_items:
        if isinstance(item, ClassifiedBlock):
            if item.kind == BlockKind.TABLE and item.table is not None:
                yield item
        elif isinstance(item, ClauseNode):
            for c_item in item.ordered_items:
                if isinstance(c_item, ClassifiedBlock):
                    if c_item.kind == BlockKind.TABLE and c_item.table is not None:
                        yield c_item
                elif isinstance(c_item, PointNode):
                    for p_child in c_item.children:
                        if p_child.kind == BlockKind.TABLE and p_child.table is not None:
                            yield p_child


def _collect_block_footnotes(blk: ClassifiedBlock, target_list: list[str], seen_ids: set[str]) -> None:
    for fn in blk.footnotes:
        if fn.fn_id not in seen_ids:
            seen_ids.add(fn.fn_id)
            target_list.append(f"{fn.label} {fn.text}")


def _record_pages(blk: ClassifiedBlock, pages_list: list[int]) -> None:
    if blk.page is not None:
        end_p = blk.page_end if blk.page_end is not None else blk.page
        for p in range(blk.page, max(blk.page, end_p) + 1):
            if p not in pages_list:
                pages_list.append(p)


def build_tree(blocks: list[ClassifiedBlock]) -> DocumentTree:
    """Assemble classified blocks into a structured DocumentTree preserving exact order."""
    tree = DocumentTree()

    current_chapter: ChapterNode | None = None
    current_section: SectionNode | None = None
    current_article: ArticleNode | None = None
    current_clause: ClauseNode | None = None
    current_point: PointNode | None = None
    current_appendix: AppendixNode | None = None

    seen_fn_ids: set[str] = set()

    for blk in blocks:
        kind = blk.kind

        if kind == BlockKind.CONSOLIDATED_SOURCE:
            tree.consolidated_sources.append(blk)
            _collect_block_footnotes(blk, tree.consolidated_footnotes, seen_fn_ids)
            continue

        if kind == BlockKind.PREAMBLE:
            tree.preamble.append(blk)
            _collect_block_footnotes(blk, tree.preamble_footnotes, seen_fn_ids)
            continue

        if kind == BlockKind.APPENDIX:
            current_chapter = None
            current_section = None
            current_article = None
            current_clause = None
            current_point = None
            current_appendix = AppendixNode(num=blk.num, title=blk.title)
            _record_pages(blk, current_appendix.pages)
            _collect_block_footnotes(blk, current_appendix.footnotes, seen_fn_ids)
            tree.appendices.append(current_appendix)
            continue

        if current_appendix is not None:
            _record_pages(blk, current_appendix.pages)
            if kind == BlockKind.FOOTNOTE:
                current_appendix.footnotes.append(blk.text)
            else:
                current_appendix.blocks.append(blk)
                _collect_block_footnotes(blk, current_appendix.footnotes, seen_fn_ids)
            continue

        if kind == BlockKind.CHAPTER:
            current_chapter = ChapterNode(num=blk.num, title=blk.title)
            _collect_block_footnotes(blk, current_chapter.footnotes, seen_fn_ids)
            current_section = None
            current_article = None
            current_clause = None
            current_point = None
            tree.body_items.append(current_chapter)
            continue

        if kind == BlockKind.SECTION:
            current_section = SectionNode(
                num=blk.num,
                title=blk.title,
                chapter_num=current_chapter.num if current_chapter else None,
            )
            _collect_block_footnotes(blk, current_section.footnotes, seen_fn_ids)
            current_article = None
            current_clause = None
            current_point = None
            if current_chapter is not None:
                current_chapter.items.append(current_section)
            else:
                tree.body_items.append(current_section)
            continue

        if kind == BlockKind.ARTICLE:
            current_article = ArticleNode(
                num=blk.num,
                title=blk.title,
                chapter_num=current_chapter.num if current_chapter else None,
                chapter_title=current_chapter.title if current_chapter else None,
                section_num=current_section.num if current_section else None,
                section_title=current_section.title if current_section else None,
                source_index=blk.index,
            )
            _record_pages(blk, current_article.pages)
            _collect_block_footnotes(blk, current_article.footnotes, seen_fn_ids)
            current_clause = None
            current_point = None
            if current_section is not None:
                current_section.articles.append(current_article)
            elif current_chapter is not None:
                current_chapter.items.append(current_article)
            else:
                tree.body_items.append(current_article)
            continue

        # Inside an Article
        if current_article is not None:
            _record_pages(blk, current_article.pages)
            if kind == BlockKind.FOOTNOTE:
                current_article.footnotes.append(blk.text)
                continue

            _collect_block_footnotes(blk, current_article.footnotes, seen_fn_ids)

            if kind == BlockKind.CLAUSE:
                current_clause = ClauseNode(num=blk.num, lead_block=blk)
                current_point = None
                current_article.ordered_items.append(current_clause)
                continue

            if kind == BlockKind.POINT:
                if current_clause is not None:
                    current_point = PointNode(letter=blk.num, lead_block=blk)
                    current_clause.ordered_items.append(current_point)
                else:
                    current_article.ordered_items.append(blk)
                continue

            if current_point is not None:
                current_point.children.append(blk)
            elif current_clause is not None:
                current_clause.ordered_items.append(blk)
            else:
                current_article.ordered_items.append(blk)
            continue

        # Loose block before any Article
        if current_section is not None:
            current_section.loose_blocks.append(blk)
            _collect_block_footnotes(blk, current_section.footnotes, seen_fn_ids)
        elif current_chapter is not None:
            current_chapter.loose_blocks.append(blk)
            _collect_block_footnotes(blk, current_chapter.footnotes, seen_fn_ids)
        else:
            if kind == BlockKind.FOOTNOTE:
                tree.preamble_footnotes.append(blk.text)
            else:
                tree.preamble.append(blk)
                _collect_block_footnotes(blk, tree.preamble_footnotes, seen_fn_ids)

    return tree
