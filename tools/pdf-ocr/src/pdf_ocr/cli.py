"""CLI entry point for pdf-ocr (single PDF or batch directory)."""

from __future__ import annotations

import argparse
import json
import logging
from pathlib import Path
import sys

from .pipeline import SearchablePdfStats, batch_make_searchable_pdfs, make_searchable_pdf


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pdf-ocr",
        description=(
            "Convert scanned image-only PDFs into searchable PDFs using "
            "RapidOCR (PP-OCRv5 det) + VietOCR (Vietnamese rec)."
        ),
    )
    parser.add_argument("input", help="Path to input PDF file or directory of PDFs.")
    parser.add_argument(
        "-o",
        "--output",
        required=True,
        help="Path to output searchable PDF file (or output directory for batch mode).",
    )
    parser.add_argument(
        "--dpi",
        type=int,
        default=220,
        help="Render DPI for OCR (default: 220).",
    )
    parser.add_argument(
        "--pages",
        default=None,
        help="Optional 1-based page range to OCR (single-file mode), e.g. '1-10,12,15-18'.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="OCR target pages even if they already contain extractable text.",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Overwrite existing output PDFs in batch directory mode.",
    )
    parser.add_argument(
        "--no-clean-dots",
        action="store_true",
        help="Disable dot-leader removal before OCR.",
    )
    parser.add_argument(
        "--min-existing-chars",
        type=int,
        default=40,
        help="Minimum non-space characters to consider a page already searchable (default: 40).",
    )
    parser.add_argument(
        "--device",
        choices=("auto", "cpu", "cuda"),
        default="auto",
        help="Inference device (default: auto).",
    )
    parser.add_argument(
        "--recognizer",
        choices=("vietocr", "rapidocr"),
        default="vietocr",
        help="Text recognition backend (default: vietocr).",
    )
    parser.add_argument(
        "--vietocr-model",
        choices=("vgg_transformer", "vgg_seq2seq"),
        default="vgg_transformer",
        help="VietOCR model architecture when --recognizer=vietocr (default: vgg_transformer).",
    )
    parser.add_argument(
        "--det-model",
        choices=("mobile", "server"),
        default="mobile",
        help="PP-OCRv5 detection model variant (default: mobile).",
    )
    parser.add_argument(
        "--model-dir",
        default=None,
        help="Cache directory for VietOCR YAML configs and weights (env: PDF_OCR_MODEL_DIR).",
    )
    parser.add_argument(
        "--min-score",
        type=float,
        default=0.3,
        help="Minimum OCR confidence score to keep a line (default: 0.3).",
    )
    parser.add_argument(
        "--font",
        default=None,
        help="Explicit path to a Unicode TrueType font (TTF).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Output JSON summary to stdout.",
    )
    parser.add_argument(
        "-q",
        "--quiet",
        action="store_true",
        help="Suppress per-page progress logs.",
    )
    return parser


def _format_stats_line(stats: SearchablePdfStats) -> str:
    vram_part = f" | peak_vram={stats.peak_vram_mb:.1f} MB" if stats.peak_vram_mb is not None else ""
    rec_part = (
        f"{stats.recognizer}:{stats.vietocr_model}"
        if stats.vietocr_model
        else stats.recognizer
    )
    return (
        f"Done: {stats.output_path} | rec={rec_part} | device={stats.device_used}{vram_part} | "
        f"ocr={stats.ocr_pages}/{stats.total_pages} pages (skipped={stats.skipped_pages}) | "
        f"lines={stats.total_lines} | elapsed={stats.elapsed_s:.2f}s "
        f"({stats.ms_per_page:.0f} ms/page) | "
        f"size={stats.input_bytes} -> {stats.output_bytes} bytes"
    )


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.WARNING if args.quiet else logging.INFO,
        format="[pdf-ocr] %(levelname)s: %(message)s",
        stream=sys.stderr,
    )

    input_path = Path(args.input).expanduser()
    if input_path.is_dir():
        def on_file(idx: int, total: int, stats: SearchablePdfStats) -> None:
            if not args.quiet:
                print(
                    f"[pdf-ocr] [{idx}/{total}] {_format_stats_line(stats)}",
                    file=sys.stderr,
                    flush=True,
                )

        results = batch_make_searchable_pdfs(
            input_path,
            args.output,
            overwrite=args.overwrite,
            dpi=args.dpi,
            skip_existing_text=not args.force,
            min_existing_chars=args.min_existing_chars,
            device=args.device,
            font_path=args.font,
            recognizer=args.recognizer,
            vietocr_model=args.vietocr_model,
            det_model=args.det_model,
            model_dir=args.model_dir,
            clean_dot_leaders=not args.no_clean_dots,
            min_score=args.min_score,
            file_callback=on_file,
        )
        if args.json:
            print(json.dumps([r.to_dict() for r in results], ensure_ascii=False, indent=2))
        else:
            total_ocr = sum(r.ocr_pages for r in results)
            print(f"Batch complete: {len(results)} file(s) processed, {total_ocr} page(s) OCR'd.")
        return 0

    def on_progress(page_num: int, total_pages: int, line_count: int, sec: float) -> None:
        if not args.quiet:
            print(
                f"[pdf-ocr] page {page_num}/{total_pages}: {line_count} lines ({sec:.2f}s)",
                file=sys.stderr,
                flush=True,
            )

    stats = make_searchable_pdf(
        input_path,
        args.output,
        dpi=args.dpi,
        page_range=args.pages,
        skip_existing_text=not args.force,
        min_existing_chars=args.min_existing_chars,
        device=args.device,
        font_path=args.font,
        recognizer=args.recognizer,
        vietocr_model=args.vietocr_model,
        det_model=args.det_model,
        model_dir=args.model_dir,
        clean_dot_leaders=not args.no_clean_dots,
        min_score=args.min_score,
        progress_callback=on_progress,
    )

    if args.json:
        print(json.dumps(stats.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(_format_stats_line(stats))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
