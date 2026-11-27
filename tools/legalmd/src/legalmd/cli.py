"""Command-line interface for legalmd (convert, validate, review)."""

from __future__ import annotations

import argparse
import glob
import html
import random
import re
import sys
from pathlib import Path
from typing import Any

import yaml

from legalmd.clean import clean_blocks, normalize_unicode, so_hieu_to_slug
from legalmd.classify import classify_blocks
from legalmd.extract_docx import extract_docx
from legalmd.render_md import RenderConfig, render_markdown
from legalmd.tables import _render_html_table_single, render_table_markdown
from legalmd.tree import ArticleNode, ClauseNode, DocumentTree, PointNode, build_tree
from legalmd.validate import parse_frontmatter, validate_markdown


def load_metadata_entries(meta_path: str | Path) -> list[dict[str, Any]]:
    path = Path(meta_path)
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if isinstance(data, dict) and "documents" in data:
        entries = data["documents"] or []
    elif isinstance(data, list):
        entries = data
    else:
        raise ValueError(f"Unsupported metadata structure in {path}; expected 'documents:' list")
    if not isinstance(entries, list):
        raise ValueError(f"'documents' in {path} must be a list")
    return [e for e in entries if isinstance(e, dict)]


def match_metadata(
    docx_path: Path,
    entries: list[dict[str, Any]],
    detected_so_hieu: str | None = None,
    override_so_hieu: str | None = None,
) -> dict[str, Any] | None:
    """Find matching metadata entry for a .docx file."""
    if override_so_hieu:
        ov_norm = normalize_unicode(override_so_hieu).lower()
        ov_slug = so_hieu_to_slug(override_so_hieu).lower()
        for e in entries:
            sh = normalize_unicode(str(e.get("so_hieu", "")))
            if sh.lower() == ov_norm or so_hieu_to_slug(sh).lower() == ov_slug:
                return e
        return None

    fname_lower = docx_path.name.lower()
    stem_lower = docx_path.stem.lower()

    # 1. Explicit raw_file / file match
    for e in entries:
        rf = e.get("raw_file") or e.get("file")
        if rf and Path(str(rf)).name.lower() == fname_lower:
            return e

    # 2. Slug match against filename stem
    for e in entries:
        sh = str(e.get("so_hieu", ""))
        if sh and so_hieu_to_slug(sh).lower() == stem_lower:
            return e

    # 3. Detected so_hieu inside document text
    if detected_so_hieu:
        det_norm = normalize_unicode(detected_so_hieu).lower()
        det_slug = so_hieu_to_slug(detected_so_hieu).lower()
        for e in entries:
            sh = normalize_unicode(str(e.get("so_hieu", "")))
            if sh.lower() == det_norm or so_hieu_to_slug(sh).lower() == det_slug:
                return e

    return None


def find_docx_for_so_hieu(
    so_hieu: str,
    raw_dir: Path | None,
    meta_entries: list[dict[str, Any]] | None = None,
) -> Path | None:
    if raw_dir is None or not raw_dir.exists():
        return None
    slug = so_hieu_to_slug(so_hieu)

    # 1. Check metadata raw_file
    for e in (meta_entries or []):
        sh = str(e.get("so_hieu", ""))
        if sh and (sh == so_hieu or so_hieu_to_slug(sh).lower() == slug.lower()):
            rf = e.get("raw_file") or e.get("file")
            if rf:
                cand = raw_dir / Path(str(rf)).name
                if cand.exists():
                    return cand

    # 2. Direct slug.docx match (case-insensitive)
    direct = raw_dir / f"{slug}.docx"
    if direct.exists():
        return direct
    for p in raw_dir.glob("*.docx"):
        if p.stem.lower() == slug.lower():
            return p
    return None


def _find_meta_entry_for_so_hieu(
    so_hieu: str,
    meta_entries: list[dict[str, Any]] | None,
) -> dict[str, Any] | None:
    if not meta_entries:
        return None
    slug = so_hieu_to_slug(so_hieu).lower()
    norm = normalize_unicode(so_hieu).lower()
    for e in meta_entries:
        sh = normalize_unicode(str(e.get("so_hieu", "")))
        if sh and (sh.lower() == norm or so_hieu_to_slug(sh).lower() == slug):
            return e
    return None


def convert_single_docx(
    docx_path: Path,
    meta_entries: list[dict[str, Any]],
    out_dir: Path,
    config: RenderConfig,
    override_so_hieu: str | None = None,
) -> tuple[Path, dict[str, Any], list[Any]]:
    """Run full convert pipeline on a single .docx file."""
    extracted = extract_docx(docx_path)
    meta = match_metadata(
        docx_path,
        meta_entries,
        detected_so_hieu=extracted.detected_so_hieu,
        override_so_hieu=override_so_hieu,
    )
    if meta is None:
        avail = [e.get("so_hieu") for e in meta_entries]
        raise ValueError(
            f"No metadata match in documents.yaml for '{docx_path.name}' "
            f"(detected so_hieu={extracted.detected_so_hieu!r}). Available: {avail}"
        )

    cleaned_blocks, _ = clean_blocks(extracted.blocks, extracted.header_footer_texts)
    classified, cls_warnings = classify_blocks(
        cleaned_blocks, allowed_article_gaps=meta.get("allowed_article_gaps")
    )
    tree = build_tree(classified)
    md_text = render_markdown(tree, meta, config=config)

    slug = so_hieu_to_slug(str(meta["so_hieu"]))
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{slug}.md"
    out_path.write_text(md_text, encoding="utf-8")

    all_warnings = list(extracted.warnings) + list(cls_warnings)
    return out_path, meta, all_warnings


def _expand_input_files(raw_args: list[str]) -> list[Path]:
    paths: list[Path] = []
    for arg in raw_args:
        if any(ch in arg for ch in ("*", "?", "[")):
            matches = sorted(glob.glob(arg))
            paths.extend(Path(m) for m in matches)
        else:
            paths.append(Path(arg))
    return paths


def cmd_convert(args: argparse.Namespace) -> int:
    entries = load_metadata_entries(args.meta)
    input_files = _expand_input_files(args.files)
    if not input_files:
        print("ERROR: No input .docx files found.", file=sys.stderr)
        return 1

    if args.so_hieu and len(input_files) > 1:
        print("ERROR: --so-hieu can only be used with a single input file.", file=sys.stderr)
        return 1

    config = RenderConfig(
        max_tokens=args.max_tokens,
        chars_per_token=args.chars_per_token,
        max_table_rows=args.max_table_rows,
    )
    out_dir = Path(args.out)

    exit_code = 0
    for fpath in input_files:
        if not fpath.exists():
            print(f"ERROR: File not found: {fpath}", file=sys.stderr)
            exit_code = 1
            continue
        try:
            out_path, meta, warnings = convert_single_docx(
                fpath,
                entries,
                out_dir,
                config=config,
                override_so_hieu=args.so_hieu,
            )
            print(
                f"[OK] {fpath.name} -> {out_path} "
                f"(so_hieu={meta['so_hieu']}, warnings={len(warnings)})"
            )
            for w in warnings:
                print(f"  [WARN:{w.code}] {w.location}: {w.message}")
        except Exception as exc:
            print(f"[ERROR] {fpath}: {exc}", file=sys.stderr)
            exit_code = 1
    return exit_code


def cmd_validate(args: argparse.Namespace) -> int:
    target = Path(args.path)
    if not target.exists():
        print(f"ERROR: Path not found: {target}", file=sys.stderr)
        return 1

    md_files = sorted(target.glob("*.md")) if target.is_dir() else [target]
    if not md_files:
        print(f"WARN: No .md files found in {target}")
        return 0

    raw_dir = Path(args.raw_dir) if args.raw_dir else None
    report_dir = Path(args.report_dir)
    meta_entries: list[dict[str, Any]] = []
    if args.meta and Path(args.meta).exists():
        meta_entries = load_metadata_entries(args.meta)

    any_fail = False
    for md_file in md_files:
        md_text = md_file.read_text(encoding="utf-8")
        fm, _, _ = parse_frontmatter(md_text)
        so_hieu = str(fm.get("so_hieu", md_file.stem)) if isinstance(fm, dict) else md_file.stem
        docx_path = find_docx_for_so_hieu(so_hieu, raw_dir, meta_entries)
        meta_entry = _find_meta_entry_for_so_hieu(so_hieu, meta_entries)
        allowed_gaps = meta_entry.get("allowed_article_gaps") if meta_entry else None

        report = validate_markdown(
            md_file,
            docx_path=docx_path,
            max_tokens=args.max_tokens,
            chars_per_token=args.chars_per_token,
            allowed_article_gaps=allowed_gaps,
        )
        slug = so_hieu_to_slug(report.so_hieu) if report.so_hieu else md_file.stem
        report_path = report.save_json(report_dir / f"{slug}.json")

        pres = report.metrics.get("content_preservation", {})
        pres_str = (
            f"pres={pres['min_ratio']:.2%}" if "min_ratio" in pres else "pres=N/A"
        )
        print(
            f"[{report.status}] {md_file.name} (so_hieu={report.so_hieu}) | "
            f"articles={report.metrics.get('md_article_count', 0)} | "
            f"tables={report.metrics.get('md_table_count', 0)} | "
            f"{pres_str} | fails={len(report.failures)} warns={len(report.warnings)} | "
            f"report={report_path}"
        )
        for f in report.failures:
            print(f"  [FAIL] {f['name']}: {f['message']}")
        for w in report.warnings:
            print(f"  [WARN] {w['name']}: {w['message']}")

        if report.status == "FAIL":
            any_fail = True

    return 1 if any_fail else 0


def _extract_md_articles_map(body: str) -> dict[str, str]:
    """Extract mapping of article number -> rendered markdown chunk."""
    articles: dict[str, str] = {}
    cur_num: str | None = None
    cur_lines: list[str] = []

    for line in body.splitlines():
        if line.startswith("## PHỤ LỤC") or line.startswith("### Phụ lục"):
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
                cur_num = None
                cur_lines = []
            continue
        m = re.match(r"^###\s+Điều\s+(\d+[a-zđ]?)(?:\.|\s|$)", line)
        if m:
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
            cur_num = m.group(1)
            cur_lines = [line]
            continue
        if line.startswith("## "):
            if cur_num is not None:
                articles[cur_num] = "\n".join(cur_lines).strip()
                cur_num = None
                cur_lines = []
            continue
        if cur_num is not None:
            cur_lines.append(line)

    if cur_num is not None:
        articles[cur_num] = "\n".join(cur_lines).strip()
    return articles


def _article_node_to_plain_docx_text(article: ArticleNode) -> str:
    """Reconstruct readable plain docx text for an ArticleNode for side-by-side review."""
    lines: list[str] = []
    hdr = f"Điều {article.num}. {article.title}".strip() if article.title else f"Điều {article.num}"
    lines.append(hdr)
    for item in article.ordered_items:
        if isinstance(item, ClauseNode):
            lines.append(item.lead_block.text)
            for c_item in item.ordered_items:
                if isinstance(c_item, PointNode):
                    lines.append(c_item.lead_block.text)
                    for ch in c_item.children:
                        lines.append(ch.text if ch.table is None else f"[TABLE #{ch.table.index + 1}]")
                else:
                    lines.append(c_item.text if c_item.table is None else f"[TABLE #{c_item.table.index + 1}]")
        else:
            lines.append(item.text if item.table is None else f"[TABLE #{item.table.index + 1}]")
    for fn in article.footnotes:
        lines.append(f"[Footnote] {fn}")
    return "\n\n".join(ln for ln in lines if ln)


def generate_review_html(
    so_hieu: str,
    md_path: Path,
    docx_path: Path | None,
    out_path: Path,
    sample_size: int = 10,
    seed: int | None = None,
    max_tokens: int = 1200,
    chars_per_token: float = 3.5,
    allowed_article_gaps: Any = None,
) -> Path:
    """Generate a self-contained side-by-side HTML review report (10 random Điều + all tables)."""
    md_text = md_path.read_text(encoding="utf-8")
    fm, body, _ = parse_frontmatter(md_text)
    report = validate_markdown(
        md_path,
        docx_path=docx_path,
        max_tokens=max_tokens,
        chars_per_token=chars_per_token,
        allowed_article_gaps=allowed_article_gaps,
    )
    md_articles = _extract_md_articles_map(body)

    docx_articles: dict[str, str] = {}
    tree: DocumentTree | None = None
    if docx_path and docx_path.exists():
        extracted = extract_docx(docx_path)
        cleaned, _ = clean_blocks(extracted.blocks, extracted.header_footer_texts)
        classified, _ = classify_blocks(cleaned, allowed_article_gaps=allowed_article_gaps)
        tree = build_tree(classified)
        for art in tree.iter_articles():
            docx_articles[art.num] = _article_node_to_plain_docx_text(art)

    all_art_nums = list(md_articles.keys())
    rng = random.Random(seed)
    if len(all_art_nums) > sample_size:
        sampled_nums = rng.sample(all_art_nums, sample_size)
        # Preserve document order for readability
        sampled_set = set(sampled_nums)
        sampled_nums = [n for n in all_art_nums if n in sampled_set]
    else:
        sampled_nums = all_art_nums

    # Build HTML blocks for sampled articles
    article_cards: list[str] = []
    for anum in sampled_nums:
        left_txt = docx_articles.get(anum, "(Source .docx not available)")
        right_txt = md_articles.get(anum, "")
        article_cards.append(
            f"""
            <div class="card">
              <div class="card-header">Điều {html.escape(anum)}</div>
              <div class="grid">
                <div class="pane">
                  <div class="pane-title">DOCX (Extracted)</div>
                  <pre>{html.escape(left_txt)}</pre>
                </div>
                <div class="pane">
                  <div class="pane-title">Markdown (Rendered)</div>
                  <pre>{html.escape(right_txt)}</pre>
                </div>
              </div>
            </div>
            """
        )

    # Build HTML blocks for ALL content tables
    table_cards: list[str] = []
    tables_list = list(tree.iter_tables()) if tree is not None else []
    for idx, tbl in enumerate(tables_list, start=1):
        docx_tbl_html = _render_html_table_single(tbl)
        md_tbl_raw = render_table_markdown(
            tbl, max_tokens=max_tokens, chars_per_token=chars_per_token
        )
        badge = "HTML Fallback (" + ", ".join(tbl.complexity_reasons) + ")" if tbl.is_complex else "GFM Table"
        table_cards.append(
            f"""
            <div class="card">
              <div class="card-header">Bảng #{idx} — {tbl.num_rows}×{tbl.num_cols} — <span class="badge">{html.escape(badge)}</span></div>
              <div class="grid">
                <div class="pane">
                  <div class="pane-title">DOCX Table Structure</div>
                  <div class="table-wrap">{docx_tbl_html}</div>
                </div>
                <div class="pane">
                  <div class="pane-title">Rendered Markdown / HTML Output</div>
                  <pre>{html.escape(md_tbl_raw)}</pre>
                </div>
              </div>
            </div>
            """
        )

    status_cls = report.status.lower()
    pres = report.metrics.get("content_preservation", {})
    pres_display = f"{pres['min_ratio']:.2%}" if "min_ratio" in pres else "N/A"
    tok = report.metrics.get("token_distribution", {})

    warn_items = "".join(
        f"<li><strong>[{html.escape(w['name'])}]</strong> {html.escape(w['message'])}</li>"
        for w in report.warnings
    )
    fail_items = "".join(
        f"<li><strong>[{html.escape(f['name'])}]</strong> {html.escape(f['message'])}</li>"
        for f in report.failures
    )

    html_doc = f"""<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<title>legalmd Review — {html.escape(so_hieu)}</title>
<style>
  body {{ font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }}
  h1, h2 {{ margin-top: 0; }}
  .summary {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 24px; }}
  .status {{ display: inline-block; padding: 3px 10px; border-radius: 999px; font-weight: 700; font-size: 13px; }}
  .status.pass {{ background: #dcfce7; color: #166534; }}
  .status.warn {{ background: #fef9c3; color: #854d0e; }}
  .status.fail {{ background: #fee2e2; color: #991b1b; }}
  .metrics {{ display: flex; flex-wrap: wrap; gap: 16px; margin-top: 10px; font-size: 14px; }}
  .metric {{ background: #f1f5f9; padding: 6px 12px; border-radius: 6px; }}
  .card {{ background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; margin-bottom: 20px; overflow: hidden; }}
  .card-header {{ background: #1e293b; color: #fff; padding: 10px 14px; font-weight: 600; }}
  .badge {{ background: #334155; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 500; }}
  .grid {{ display: grid; grid-template-columns: 1fr 1fr; gap: 0; }}
  .pane {{ padding: 12px 14px; border-right: 1px solid #e2e8f0; overflow-x: auto; }}
  .pane:last-child {{ border-right: none; }}
  .pane-title {{ font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 8px; font-weight: 600; }}
  pre {{ white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; line-height: 1.5; margin: 0; }}
  .table-wrap table {{ border-collapse: collapse; width: 100%; font-size: 13px; }}
  .table-wrap th, .table-wrap td {{ border: 1px solid #94a3b8; padding: 5px 8px; text-align: left; vertical-align: top; }}
  .table-wrap th {{ background: #f1f5f9; }}
  ul.alerts {{ margin: 8px 0 0; padding-left: 20px; font-size: 13px; }}
</style>
</head>
<body>
  <div class="summary">
    <h1>Review: {html.escape(so_hieu)} <span class="status {status_cls}">{report.status}</span></h1>
    <div><strong>Văn bản:</strong> {html.escape(str((fm or {}).get('ten_van_ban', '')))}</div>
    <div class="metrics">
      <div class="metric">Số Điều: <strong>{report.metrics.get('md_article_count', 0)}</strong></div>
      <div class="metric">Số bảng nội dung: <strong>{report.metrics.get('md_table_count', 0)}</strong></div>
      <div class="metric">Bảo toàn nội dung: <strong>{pres_display}</strong></div>
      <div class="metric">Token/Điều (min/med/max): <strong>{tok.get('min', 0)} / {tok.get('median', 0)} / {tok.get('max', 0)}</strong></div>
      <div class="metric">FAIL: <strong>{len(report.failures)}</strong> | WARN: <strong>{len(report.warnings)}</strong></div>
    </div>
    {f'<h3>Failures</h3><ul class="alerts">{fail_items}</ul>' if fail_items else ''}
    {f'<h3>Warnings</h3><ul class="alerts">{warn_items}</ul>' if warn_items else ''}
  </div>

  <h2>Mẫu {len(sampled_nums)} Điều (ngẫu nhiên / toàn bộ)</h2>
  {"".join(article_cards) if article_cards else "<p>Không có Điều nào.</p>"}

  <h2>Toàn bộ Bảng nội dung ({len(table_cards)})</h2>
  {"".join(table_cards) if table_cards else "<p>Không có bảng nội dung nào.</p>"}
</body>
</html>
"""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(html_doc, encoding="utf-8")
    return out_path


def cmd_review(args: argparse.Namespace) -> int:
    slug = so_hieu_to_slug(args.so_hieu)
    norm_dir = Path(args.normalized_dir)
    md_path = norm_dir / f"{slug}.md"
    if not md_path.exists():
        # Case-insensitive fallback
        matches = [p for p in norm_dir.glob("*.md") if p.stem.lower() == slug.lower()]
        if matches:
            md_path = matches[0]
        else:
            print(f"ERROR: Normalized markdown not found for '{args.so_hieu}' in {norm_dir}", file=sys.stderr)
            return 1

    meta_entries: list[dict[str, Any]] = []
    if args.meta and Path(args.meta).exists():
        meta_entries = load_metadata_entries(args.meta)

    raw_dir = Path(args.raw_dir) if args.raw_dir else None
    docx_path = find_docx_for_so_hieu(args.so_hieu, raw_dir, meta_entries)
    meta_entry = _find_meta_entry_for_so_hieu(args.so_hieu, meta_entries)
    allowed_gaps = meta_entry.get("allowed_article_gaps") if meta_entry else None

    out_path = Path(args.out) if args.out else Path(args.report_dir) / f"{slug}.review.html"
    generated = generate_review_html(
        so_hieu=args.so_hieu,
        md_path=md_path,
        docx_path=docx_path,
        out_path=out_path,
        sample_size=args.sample,
        seed=args.seed,
        max_tokens=args.max_tokens,
        chars_per_token=args.chars_per_token,
        allowed_article_gaps=allowed_gaps,
    )
    print(f"[OK] Generated review HTML: {generated}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="legalmd",
        description="Pipeline chuyển văn bản pháp luật Việt Nam (.docx -> Markdown chuẩn RAG)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # convert
    p_conv = sub.add_parser("convert", help="Convert .docx file(s) to structured Markdown")
    p_conv.add_argument("files", nargs="+", help="Input .docx file path(s)")
    p_conv.add_argument("--meta", required=True, help="Path to metadata/documents.yaml")
    p_conv.add_argument("--out", required=True, help="Output directory (e.g. data/normalized/)")
    p_conv.add_argument("--so-hieu", default=None, help="Explicit so_hieu override for single file")
    p_conv.add_argument("--max-tokens", type=int, default=1200, help="Token threshold for splitting long Điều (default: 1200)")
    p_conv.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate (default: 3.5)")
    p_conv.add_argument("--max-table-rows", type=int, default=30, help="Max data rows per table chunk (default: 30)")
    p_conv.set_defaults(func=cmd_convert)

    # validate
    p_val = sub.add_parser("validate", help="Validate normalized Markdown file(s) and write JSON reports")
    p_val.add_argument("path", help="Normalized .md file or directory (e.g. data/normalized/)")
    p_val.add_argument("--raw-dir", default="data/raw", help="Directory containing source .docx files")
    p_val.add_argument("--report-dir", default="data/reports", help="Directory to write JSON validation reports")
    p_val.add_argument("--meta", default="metadata/documents.yaml", help="Optional metadata YAML for raw_file mapping")
    p_val.add_argument("--max-tokens", type=int, default=1200, help="Token threshold for WARN check")
    p_val.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate")
    p_val.set_defaults(func=cmd_validate)

    # review
    p_rev = sub.add_parser("review", help="Generate side-by-side HTML review (10 random Điều + all tables)")
    p_rev.add_argument("so_hieu", help="Document number (e.g. 'TEST/0000/NĐ-CP') or slug")
    p_rev.add_argument("--normalized-dir", default="data/normalized", help="Directory containing normalized .md files")
    p_rev.add_argument("--raw-dir", default="data/raw", help="Directory containing source .docx files")
    p_rev.add_argument("--report-dir", default="data/reports", help="Directory to write review HTML")
    p_rev.add_argument("--meta", default="metadata/documents.yaml", help="Optional metadata YAML")
    p_rev.add_argument("--sample", type=int, default=10, help="Number of random Điều to sample (default: 10)")
    p_rev.add_argument("--seed", type=int, default=None, help="Random seed for reproducible sampling")
    p_rev.add_argument("--out", default=None, help="Explicit output HTML file path")
    p_rev.add_argument("--max-tokens", type=int, default=1200, help="Token threshold")
    p_rev.add_argument("--chars-per-token", type=float, default=3.5, help="Chars per token estimate")
    p_rev.set_defaults(func=cmd_review)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
