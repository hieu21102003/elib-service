"""Classify cleaned docx blocks into Vietnamese legal structural elements with quote_mode."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from legalmd.clean import normalize_unicode
from legalmd.extract_docx import ConversionWarning, FootnoteRef, ParagraphBlock, TableBlock
from legalmd.tables import ParsedTable


class BlockKind(str, Enum):
    CONSOLIDATED_SOURCE = "consolidated_source"
    PREAMBLE = "preamble"
    CHAPTER = "chapter"
    SECTION = "section"
    ARTICLE = "article"
    CLAUSE = "clause"
    POINT = "point"
    BULLET = "bullet"
    QUOTE = "quote"
    FOOTNOTE = "footnote"
    APPENDIX = "appendix"
    TABLE = "table"
    PARAGRAPH = "paragraph"


# Vietnamese legal alphabet order for suffixes & points
VIET_LETTER_ORDER = [
    "", "a", "b", "c", "d", "đ", "e", "g", "h", "i", "k", "l", "m",
    "n", "o", "ô", "ơ", "p", "q", "r", "s", "t", "u", "ư", "v", "x", "y",
]
_EXTRA_LETTERS = ["f", "j", "w", "z"]


def letter_rank(ch: str) -> int:
    c = ch.lower()
    if c in VIET_LETTER_ORDER:
        return VIET_LETTER_ORDER.index(c)
    if c in _EXTRA_LETTERS:
        return len(VIET_LETTER_ORDER) + _EXTRA_LETTERS.index(c)
    return 1000 + ord(c[0]) if c else 0


def parse_article_num(num_str: str) -> tuple[int, str]:
    m = re.match(r"^(\d+)([a-zđ]?)$", num_str.strip().lower())
    if not m:
        raise ValueError(f"Invalid article number: {num_str!r}")
    return int(m.group(1)), m.group(2)


def article_sort_key(num_str: str) -> tuple[int, int]:
    base, suffix = parse_article_num(num_str)
    return (base, letter_rank(suffix))


def missing_articles_between(
    prev: tuple[int, str] | None,
    cand: tuple[int, str],
) -> list[str]:
    """Return list of missing base article numbers between prev and cand when cand > prev."""
    start = 1 if prev is None else prev[0] + 1
    end = cand[0] + (1 if cand[1] else 0)
    if end <= start:
        return []
    return [str(k) for k in range(start, end)]


def normalize_allowed_gaps(gaps: Any) -> set[str]:
    """Normalize allowed_article_gaps from metadata (accepts ints or strings)."""
    if not gaps:
        return set()
    return {str(g).strip().lower() for g in gaps if str(g).strip()}


def classify_article_progression(
    prev: tuple[int, str] | None,
    cand: tuple[int, str],
) -> str:
    """Compare candidate article number against previous article number.

    Returns one of: 'sequential', 'gap', 'backward_or_dup'.
    """
    if prev is None:
        if cand[0] == 1 and cand[1] == "":
            return "sequential"
        return "gap"

    prev_base, prev_suf = prev
    cand_base, cand_suf = cand

    if cand_base == prev_base:
        if letter_rank(cand_suf) > letter_rank(prev_suf):
            return "sequential"
        return "backward_or_dup"
    if cand_base == prev_base + 1 and cand_suf == "":
        return "sequential"
    if cand_base > prev_base:
        return "gap"
    return "backward_or_dup"


# Structural regexes
RE_CHAPTER = re.compile(
    r"^Chương\s+([IVXLCDM]+|\d+)(?:\s*[\.:–-]\s*(.*)|\s+(.*)|\s*)$",
    re.IGNORECASE,
)
RE_SECTION = re.compile(
    r"^Mục\s+([IVXLCDM]+|\d+)(?:\s*[\.:–-]\s*(.*)|\s+(.*)|\s*)$",
    re.IGNORECASE,
)
RE_ARTICLE = re.compile(
    r"^Điều\s+(\d+[a-zđ]?)(?:(\.|:|–|-)(?!\d)\s*(.*)|\s*)$"
)
RE_ARTICLE_REF_HINT = re.compile(
    r"^(?:của\s+(?:Luật|Nghị\s+định|Thông\s+tư|Pháp\s+lệnh|Quyết\s+định)|"
    r"quy\s+định|áp\s+dụng|nêu\s+tại|tại\s+)"
)
RE_APPENDIX = re.compile(
    r"^PHỤ\s+LỤC(?:\s+([IVXLCDM]+|\d+|[A-Z]))?(?:\s*[\.:–-]\s*(.*)|\s*)$",
    re.IGNORECASE,
)
RE_CLAUSE = re.compile(r"^(\d+[a-zđ]?)\.(?:\[\d+\])?\s+(.+)$", re.DOTALL)
RE_POINT = re.compile(r"^([a-zđ])\)(?:\[\d+\])?\s+(.+)$", re.DOTALL)
RE_BULLET = re.compile(r"^(?:[-–—•▪◦●+])\s+(.+)$", re.DOTALL)
RE_FOOTNOTE_INLINE = re.compile(r"^(?:Chú\s+thích|Ghi\s+chú)\s*:\s*(.+)$", re.IGNORECASE | re.DOTALL)
RE_QUOTE_TRIGGER = re.compile(r"như\s+sau\s*:\s*$", re.IGNORECASE)
RE_AMENDMENT_HINT = re.compile(r"\b(?:sửa\s+đổi|bổ\s+sung|thay\s+thế)\b", re.IGNORECASE)
RE_QUOTE_INLINE_SPLIT = re.compile(
    r"^(.*?như\s+sau\s*:)\s*([“\"].*)$",
    re.IGNORECASE | re.DOTALL,
)
RE_CONSOLIDATED_INTRO = re.compile(r"được\s+sửa\s+đổi,\s*bổ\s+sung\s+bởi\s*:", re.IGNORECASE)
RE_PREAMBLE_START = re.compile(
    r"^(?:Căn\s+cứ\s+|Theo\s+đề\s+nghị\s+của\s+|Quốc\s+hội\s+ban\s+hành\s+|Chính\s+phủ\s+ban\s+hành\s+|Bộ\s+trưởng\s+.*ban\s+hành\s+)",
    re.IGNORECASE,
)


@dataclass
class ClassifiedBlock:
    kind: BlockKind
    text: str = ""
    index: int = 0
    num: str = ""
    title: str = ""
    table: ParsedTable | None = None
    footnotes: list[FootnoteRef] = field(default_factory=list)
    page: int | None = None
    page_end: int | None = None
    meta: dict[str, Any] = field(default_factory=dict)


def _looks_like_continuation_title(blk: ParagraphBlock) -> bool:
    """Check if next paragraph is the title line of a 2-line Chương / Mục / Phụ lục header."""
    txt = blk.text.strip()
    if not txt or len(txt) > 250:
        return False
    if (
        RE_CHAPTER.match(txt)
        or RE_SECTION.match(txt)
        or RE_ARTICLE.match(txt)
        or RE_APPENDIX.match(txt)
        or RE_CLAUSE.match(txt)
        or RE_POINT.match(txt)
        or RE_BULLET.match(txt)
    ):
        return False
    # Typically bold, centered, or uppercase
    is_upper = txt == txt.upper() and any(ch.isalpha() for ch in txt)
    return blk.is_bold or blk.alignment == "center" or is_upper


def _looks_like_real_appendix_heading(blk: ParagraphBlock, seen_article: bool) -> bool:
    txt = blk.text.strip()
    if not seen_article:
        return False
    if len(txt) > 220:
        return False
    # Reject in-sentence references like "Phụ lục I ban hành kèm theo Nghị định này..."
    if re.search(r"\b(?:ban\s+hành\s+kèm\s+theo|quy\s+định\s+tại|kèm\s+theo\s+Nghị\s+định|kèm\s+theo\s+Thông\s+tư)\b", txt, re.IGNORECASE):
        # Note: sometimes "PHỤ LỤC I" has a subtitle "(Ban hành kèm theo Nghị định...)" on next line, not same line
        if not txt.startswith("PHỤ LỤC"):
            return False
    is_upper_prefix = txt.startswith("PHỤ LỤC")
    return is_upper_prefix or blk.is_bold or blk.alignment == "center"


def _update_quote_state(
    text: str,
    quote_style: str,
    depth: int,
) -> tuple[int, bool]:
    """Update quote depth for a paragraph inside quote_mode.

    Returns (new_depth, closed_now).
    """
    if quote_style == "curly":
        opens = text.count("“")
        closes = text.count("”")
        new_depth = depth + opens - closes
        return (max(0, new_depth), new_depth <= 0)
    else:
        # Straight quote '"'
        cnt = text.count('"')
        new_depth = (depth + cnt) % 2
        return (new_depth, new_depth == 0)


def _split_inline_article_body(
    blk: ParagraphBlock,
    num: str,
    rest: str,
) -> tuple[str, str | None]:
    """If a paragraph has bold 'Điều N. Title' followed by non-bold body, split them."""
    if not rest:
        return "", None
    if blk.leading_bold and not blk.is_bold and blk.bold_prefix_text:
        bp = blk.bold_prefix_text.strip()
        m = RE_ARTICLE.match(bp)
        if m and m.group(1).lower() == num.lower():
            # Everything after bold_prefix_text in blk.text is inline body
            idx = blk.text.find(bp)
            if idx == 0:
                trailing = blk.text[len(bp):].strip()
                if trailing:
                    title_part = (m.group(3) or "").strip().rstrip(".")
                    return title_part, trailing
    return rest.strip(), None


def _classify_regular_paragraph(
    text: str,
    index: int,
    footnotes: list[FootnoteRef],
    in_appendix: bool,
    is_footnote_style: bool,
) -> ClassifiedBlock:
    """Classify a normal paragraph (clause, point, bullet, footnote, or plain paragraph)."""
    if is_footnote_style:
        clean_fn = RE_FOOTNOTE_INLINE.sub(r"\1", text).strip()
        return ClassifiedBlock(
            kind=BlockKind.FOOTNOTE,
            text=clean_fn,
            index=index,
            footnotes=footnotes,
        )

    m_fn = RE_FOOTNOTE_INLINE.match(text)
    if m_fn:
        return ClassifiedBlock(
            kind=BlockKind.FOOTNOTE,
            text=m_fn.group(1).strip(),
            index=index,
            footnotes=footnotes,
        )

    if not in_appendix:
        m_clause = RE_CLAUSE.match(text)
        if m_clause:
            return ClassifiedBlock(
                kind=BlockKind.CLAUSE,
                text=text,
                index=index,
                num=m_clause.group(1),
                footnotes=footnotes,
            )

        m_point = RE_POINT.match(text)
        if m_point:
            return ClassifiedBlock(
                kind=BlockKind.POINT,
                text=text,
                index=index,
                num=m_point.group(1),
                footnotes=footnotes,
            )

    m_bullet = RE_BULLET.match(text)
    if m_bullet:
        return ClassifiedBlock(
            kind=BlockKind.BULLET,
            text=f"- {m_bullet.group(1).strip()}",
            index=index,
            footnotes=footnotes,
        )

    return ClassifiedBlock(
        kind=BlockKind.PARAGRAPH,
        text=text,
        index=index,
        footnotes=footnotes,
    )


def classify_blocks(
    blocks: list[ParagraphBlock | TableBlock],
    allowed_article_gaps: Any = None,
) -> tuple[list[ClassifiedBlock], list[ConversionWarning]]:
    """Classify ordered cleaned blocks into structured legal elements."""
    result: list[ClassifiedBlock] = []
    warnings: list[ConversionWarning] = []
    allowed_gaps = normalize_allowed_gaps(allowed_article_gaps)

    seen_structure = False  # True once Chương / Mục / Điều starts
    seen_article = False
    in_appendix = False
    in_consolidated_sources = False
    prev_article_num: tuple[int, str] | None = None
    current_article_num: str | None = None
    current_article_is_amendment = False
    prev_para_text = ""

    # Quote mode state
    pending_quote = False
    in_quote = False
    quote_style = "curly"  # 'curly' or 'straight'
    quote_depth = 0
    quote_start_idx = -1

    i = 0
    n = len(blocks)
    while i < n:
        blk = blocks[i]

        # Handle tables
        if isinstance(blk, TableBlock):
            is_amending_context = bool(
                (in_quote or pending_quote)
                and (RE_AMENDMENT_HINT.search(prev_para_text) or current_article_is_amendment)
            )
            if is_amending_context and not in_quote:
                page_suffix = f", page {blk.page}" if blk.page is not None else ""
                loc_page = f".page[{blk.page}]" if blk.page is not None else ""
                warnings.append(
                    ConversionWarning(
                        code="table_outside_quote_mode",
                        message=(
                            f"Table #{blk.table.index + 1} (Điều {current_article_num or '?'}{page_suffix}) "
                            f"is inside an amending provision ('như sau:') and is NOT in quote_mode (blockquote '>'); "
                            f"kept as normal table — review whether downstream chunking should tag it as amended-law content"
                        ),
                        location=f"article[{current_article_num or '?'}].table[{blk.table.index}]{loc_page}",
                        snippet=prev_para_text[:120],
                    )
                )
            pending_quote = False
            result.append(
                ClassifiedBlock(
                    kind=BlockKind.TABLE,
                    index=blk.index,
                    table=blk.table,
                    page=blk.page,
                    page_end=blk.page_end or blk.page,
                    meta={
                        "in_quote_mode": in_quote,
                        "in_amending_provision": is_amending_context,
                    },
                )
            )
            i += 1
            continue

        txt = normalize_unicode(blk.text)
        if not txt:
            i += 1
            continue

        # 1. Active quote_mode handling
        if in_quote:
            # Safety check: unmistakable top-level Chapter/Appendix when quote was left unclosed
            if (
                (RE_CHAPTER.match(txt) and (blk.is_bold or blk.alignment == "center") and not txt.startswith(("“", '"')))
                or (RE_APPENDIX.match(txt) and _looks_like_real_appendix_heading(blk, seen_article))
            ):
                warnings.append(
                    ConversionWarning(
                        code="unclosed_quote_mode",
                        message=f"Quote mode opened at paragraph[{quote_start_idx}] was not closed before structural heading",
                        location=f"paragraph[{blk.index}]",
                        snippet=txt[:100],
                    )
                )
                in_quote = False
                quote_depth = 0
                # Fall through to classify this heading normally
            else:
                result.append(
                    ClassifiedBlock(
                        kind=BlockKind.QUOTE,
                        text=txt,
                        index=blk.index,
                        footnotes=list(blk.footnotes),
                        page=blk.page,
                        page_end=blk.page_end or blk.page,
                    )
                )
                quote_depth, closed = _update_quote_state(txt, quote_style, quote_depth)
                if closed:
                    in_quote = False
                    quote_depth = 0
                i += 1
                continue

        # 2. Check if pending_quote triggers quote_mode on this paragraph
        if pending_quote:
            pending_quote = False
            if txt.startswith("“") or txt.startswith('"'):
                quote_style = "curly" if txt.startswith("“") else "straight"
                quote_start_idx = blk.index
                result.append(
                    ClassifiedBlock(
                        kind=BlockKind.QUOTE,
                        text=txt,
                        index=blk.index,
                        footnotes=list(blk.footnotes),
                        page=blk.page,
                        page_end=blk.page_end or blk.page,
                    )
                )
                quote_depth, closed = _update_quote_state(txt, quote_style, 0)
                in_quote = not closed
                i += 1
                continue

        # 3. Check Appendix heading
        m_app = RE_APPENDIX.match(txt)
        if m_app and _looks_like_real_appendix_heading(blk, seen_article):
            in_appendix = True
            seen_structure = True
            app_num = (m_app.group(1) or "").strip()
            app_title = (m_app.group(2) or "").strip()
            app_fns = list(blk.footnotes)
            # Merge 2+ line appendix title
            if not app_title:
                title_parts: list[str] = []
                while i + 1 < n and isinstance(blocks[i + 1], ParagraphBlock):
                    nxt = blocks[i + 1]
                    if _looks_like_continuation_title(nxt):
                        title_parts.append(normalize_unicode(nxt.text))
                        app_fns.extend(nxt.footnotes)
                        i += 1
                    else:
                        break
                app_title = " ".join(title_parts).strip()
            result.append(
                ClassifiedBlock(
                    kind=BlockKind.APPENDIX,
                    text=txt,
                    index=blk.index,
                    num=app_num,
                    title=app_title,
                    footnotes=app_fns,
                    page=blk.page,
                    page_end=blk.page_end or blk.page,
                )
            )
            i += 1
            continue

        # 4. If inside Appendix, don't detect Chương/Mục/Điều headings
        if in_appendix:
            cblk = _classify_regular_paragraph(
                txt, blk.index, list(blk.footnotes), in_appendix=True, is_footnote_style=blk.is_footnote_style
            )
            cblk.page = blk.page
            cblk.page_end = blk.page_end or blk.page
            result.append(cblk)
            i += 1
            continue

        # 5. Check Chapter heading (Chương II / Chương 2)
        m_chap = RE_CHAPTER.match(txt)
        if m_chap and len(txt) <= 220:
            chap_num = m_chap.group(1).strip()
            chap_title = (m_chap.group(2) or m_chap.group(3) or "").strip()
            chap_fns = list(blk.footnotes)
            # Avoid false match on prose like "Chương II quy định về..."
            if not chap_title or blk.is_bold or blk.alignment == "center" or chap_title == chap_title.upper() or re.match(r"^Chương\s+[IVXLCDM\d]+\s*[\.:–-]", txt, re.IGNORECASE):
                seen_structure = True
                if not chap_title:
                    title_parts = []
                    while i + 1 < n and isinstance(blocks[i + 1], ParagraphBlock):
                        nxt = blocks[i + 1]
                        if _looks_like_continuation_title(nxt):
                            title_parts.append(normalize_unicode(nxt.text))
                            chap_fns.extend(nxt.footnotes)
                            i += 1
                        else:
                            break
                    chap_title = " ".join(title_parts).strip()
                result.append(
                    ClassifiedBlock(
                        kind=BlockKind.CHAPTER,
                        text=txt,
                        index=blk.index,
                        num=chap_num,
                        title=chap_title,
                        footnotes=chap_fns,
                        page=blk.page,
                        page_end=blk.page_end or blk.page,
                    )
                )
                i += 1
                continue

        # 6. Check Section heading (Mục 1 / Mục I)
        m_sec = RE_SECTION.match(txt)
        if m_sec and len(txt) <= 220:
            sec_num = m_sec.group(1).strip()
            sec_title = (m_sec.group(2) or m_sec.group(3) or "").strip()
            sec_fns = list(blk.footnotes)
            if not sec_title or blk.is_bold or blk.alignment == "center" or re.match(r"^Mục\s+[IVXLCDM\d]+\s*[\.:–-]", txt, re.IGNORECASE):
                seen_structure = True
                if not sec_title:
                    title_parts = []
                    while i + 1 < n and isinstance(blocks[i + 1], ParagraphBlock):
                        nxt = blocks[i + 1]
                        if _looks_like_continuation_title(nxt):
                            title_parts.append(normalize_unicode(nxt.text))
                            sec_fns.extend(nxt.footnotes)
                            i += 1
                        else:
                            break
                    sec_title = " ".join(title_parts).strip()
                result.append(
                    ClassifiedBlock(
                        kind=BlockKind.SECTION,
                        text=txt,
                        index=blk.index,
                        num=sec_num,
                        title=sec_title,
                        footnotes=sec_fns,
                        page=blk.page,
                        page_end=blk.page_end or blk.page,
                    )
                )
                i += 1
                continue

        # 7. Check Article heading (Điều N.)
        m_art = RE_ARTICLE.match(txt)
        if m_art:
            art_num_str = m_art.group(1)
            punct = m_art.group(2)
            art_rest = (m_art.group(3) or "").strip()
            cand_parsed = parse_article_num(art_num_str)
            prog = classify_article_progression(prev_article_num, cand_parsed)

            is_ref_sentence = bool(RE_ARTICLE_REF_HINT.match(art_rest))
            has_valid_punct = punct in (".", ":") or (punct in ("–", "-") and blk.leading_bold) or (punct is None and not art_rest)

            accept_article = False
            if has_valid_punct and not is_ref_sentence:
                if prog == "sequential":
                    if len(txt) <= 260 or blk.leading_bold or blk.is_bold:
                        accept_article = True
                elif prog == "gap":
                    missing = missing_articles_between(prev_article_num, cand_parsed)
                    all_allowed = bool(missing) and all(m in allowed_gaps for m in missing)
                    if all_allowed and (len(txt) <= 260 or blk.leading_bold or blk.is_bold):
                        accept_article = True
                    elif (blk.is_bold or blk.leading_bold) and len(txt) <= 200:
                        accept_article = True
                        warnings.append(
                            ConversionWarning(
                                code="article_number_gap",
                                message=f"Article number jumped from {prev_article_num} to {cand_parsed}",
                                location=f"paragraph[{blk.index}]",
                                snippet=txt[:100],
                            )
                        )
                elif prog == "backward_or_dup":
                    # Only accept duplicate if unambiguously a bold short heading (lets validator flag it)
                    if blk.is_bold and len(txt) <= 150 and punct in (".", ":"):
                        accept_article = True

            if accept_article:
                seen_structure = True
                seen_article = True
                prev_article_num = cand_parsed
                current_article_num = art_num_str
                art_title, inline_body = _split_inline_article_body(blk, art_num_str, art_rest)
                current_article_is_amendment = bool(RE_AMENDMENT_HINT.search(art_title))
                prev_para_text = inline_body if inline_body else txt
                result.append(
                    ClassifiedBlock(
                        kind=BlockKind.ARTICLE,
                        text=txt,
                        index=blk.index,
                        num=art_num_str,
                        title=art_title,
                        footnotes=list(blk.footnotes) if not inline_body else [],
                        page=blk.page,
                        page_end=blk.page_end or blk.page,
                    )
                )
                if inline_body:
                    # Check if inline body triggers quote mode
                    m_inl_q = RE_QUOTE_INLINE_SPLIT.match(inline_body)
                    if m_inl_q:
                        lead = m_inl_q.group(1).strip()
                        qpart = m_inl_q.group(2).strip()
                        lead_blk = _classify_regular_paragraph(lead, blk.index, [], False, False)
                        lead_blk.page = blk.page
                        lead_blk.page_end = blk.page_end or blk.page
                        result.append(lead_blk)
                        quote_style = "curly" if qpart.startswith("“") else "straight"
                        quote_start_idx = blk.index
                        result.append(
                            ClassifiedBlock(
                                kind=BlockKind.QUOTE,
                                text=qpart,
                                index=blk.index,
                                footnotes=list(blk.footnotes),
                                page=blk.page,
                                page_end=blk.page_end or blk.page,
                            )
                        )
                        quote_depth, closed = _update_quote_state(qpart, quote_style, 0)
                        in_quote = not closed
                    else:
                        ib_blk = _classify_regular_paragraph(
                            inline_body, blk.index, list(blk.footnotes), False, False
                        )
                        ib_blk.page = blk.page
                        ib_blk.page_end = blk.page_end or blk.page
                        result.append(ib_blk)
                        if RE_QUOTE_TRIGGER.search(inline_body):
                            pending_quote = True
                i += 1
                continue

        # 8. Consolidated sources / Preamble before first Chapter/Section/Article
        if not seen_structure:
            if RE_CONSOLIDATED_INTRO.search(txt):
                in_consolidated_sources = True
            elif in_consolidated_sources and RE_PREAMBLE_START.match(txt):
                in_consolidated_sources = False
            blk_kind = (
                BlockKind.CONSOLIDATED_SOURCE
                if in_consolidated_sources
                else BlockKind.PREAMBLE
            )
            result.append(
                ClassifiedBlock(
                    kind=blk_kind,
                    text=txt,
                    index=blk.index,
                    footnotes=list(blk.footnotes),
                    page=blk.page,
                    page_end=blk.page_end or blk.page,
                )
            )
            i += 1
            continue

        # 9. Inline quote on same line after "như sau: “..."
        m_inline_q = RE_QUOTE_INLINE_SPLIT.match(txt)
        if m_inline_q:
            lead = m_inline_q.group(1).strip()
            qpart = m_inline_q.group(2).strip()
            lead_blk = _classify_regular_paragraph(lead, blk.index, [], False, False)
            lead_blk.page = blk.page
            lead_blk.page_end = blk.page_end or blk.page
            result.append(lead_blk)
            quote_style = "curly" if qpart.startswith("“") else "straight"
            quote_start_idx = blk.index
            result.append(
                ClassifiedBlock(
                    kind=BlockKind.QUOTE,
                    text=qpart,
                    index=blk.index,
                    footnotes=list(blk.footnotes),
                    page=blk.page,
                    page_end=blk.page_end or blk.page,
                )
            )
            quote_depth, closed = _update_quote_state(qpart, quote_style, 0)
            in_quote = not closed
            i += 1
            continue

        # 10. Regular paragraph / clause / point / bullet / footnote
        cblk = _classify_regular_paragraph(
            txt,
            blk.index,
            list(blk.footnotes),
            in_appendix=False,
            is_footnote_style=blk.is_footnote_style,
        )
        cblk.page = blk.page
        cblk.page_end = blk.page_end or blk.page
        result.append(cblk)
        prev_para_text = txt
        if RE_QUOTE_TRIGGER.search(txt):
            pending_quote = True
        i += 1

    # Warn if EOF reached with unclosed quote_mode
    if in_quote:
        warnings.append(
            ConversionWarning(
                code="unclosed_quote_mode",
                message=f"Quote mode opened at paragraph[{quote_start_idx}] was still open at end of document",
                location=f"paragraph[{quote_start_idx}]",
                snippet="",
            )
        )

    return result, warnings
