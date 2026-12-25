"""Pipeline converting image-only PDFs into searchable PDFs (single file or batch folder)."""

from __future__ import annotations

from dataclasses import asdict, dataclass
import io
import os
from pathlib import Path
import tempfile
import time
from typing import Callable

import numpy as np
from pypdf import PdfReader, PdfWriter
import pypdfium2 as pdfium

from .engine import OcrBackend, RapidOcrBackend, VietOcrBackend
from .overlay import build_text_overlay_pdf, find_unicode_font


@dataclass
class SearchablePdfStats:
    input_path: str
    output_path: str
    written: bool
    total_pages: int
    ocr_pages: int
    skipped_pages: int
    total_lines: int
    elapsed_s: float
    ms_per_page: float
    device_used: str
    recognizer: str
    vietocr_model: str | None
    det_model: str
    dpi: int
    clean_dot_leaders: bool
    peak_vram_mb: float | None
    font_path: str
    input_bytes: int
    output_bytes: int

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


def parse_page_range(spec: str | None, total_pages: int) -> set[int]:
    """Parse 1-based page range spec like '1-10,12,15-18' into a set of page numbers."""
    if not spec or not spec.strip():
        return set(range(1, total_pages + 1))

    pages: set[int] = set()
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            pieces = token.split("-", 1)
            start = int(pieces[0].strip())
            end = int(pieces[1].strip())
            if start < 1 or end < start or end > total_pages:
                raise ValueError(
                    f"Invalid page range {token!r} for document with {total_pages} pages"
                )
            pages.update(range(start, end + 1))
        else:
            num = int(token)
            if num < 1 or num > total_pages:
                raise ValueError(
                    f"Invalid page number {num} for document with {total_pages} pages"
                )
            pages.add(num)

    if not pages:
        raise ValueError(f"Empty page range specification: {spec!r}")
    return pages


def _count_non_space_chars(text: str | None) -> int:
    if not text:
        return 0
    return sum(1 for ch in text if not ch.isspace())


def create_backend(
    *,
    recognizer: str = "vietocr",
    device: str = "auto",
    det_model: str = "mobile",
    vietocr_model: str = "vgg_transformer",
    model_dir: str | Path | None = None,
    min_score: float = 0.3,
) -> OcrBackend:
    if recognizer == "vietocr":
        return VietOcrBackend(
            device=device,
            det_model=det_model,
            vietocr_model=vietocr_model,
            model_dir=model_dir,
            min_score=min_score,
        )
    if recognizer == "rapidocr":
        return RapidOcrBackend(
            device=device,
            det_model=det_model,
            min_score=min_score,
        )
    raise ValueError(f"Unsupported recognizer: {recognizer!r} (expected vietocr|rapidocr)")


def make_searchable_pdf(
    input_pdf: str | Path,
    output_pdf: str | Path,
    *,
    dpi: int = 220,
    page_range: str | None = None,
    skip_existing_text: bool = True,
    min_existing_chars: int = 40,
    device: str = "auto",
    font_path: str | Path | None = None,
    recognizer: str = "vietocr",
    vietocr_model: str = "vgg_transformer",
    det_model: str = "mobile",
    model_dir: str | Path | None = None,
    clean_dot_leaders: bool = True,
    skip_output_if_no_ocr: bool = False,
    min_score: float = 0.3,
    backend: OcrBackend | None = None,
    progress_callback: Callable[[int, int, int, float], None] | None = None,
) -> SearchablePdfStats:
    """Create a searchable PDF by overlaying invisible OCR text onto scanned pages."""
    in_path = Path(input_pdf).expanduser().resolve()
    out_path = Path(output_pdf).expanduser().resolve()

    if not in_path.is_file():
        raise FileNotFoundError(f"Input PDF not found: {in_path}")
    if in_path == out_path:
        raise ValueError("Output PDF path must differ from input PDF path.")
    if dpi < 72 or dpi > 600:
        raise ValueError(f"Invalid DPI {dpi} (expected 72..600)")

    resolved_font = find_unicode_font(font_path)
    reader = PdfReader(str(in_path))
    total_pages = len(reader.pages)
    target_pages = parse_page_range(page_range, total_pages)

    writer = PdfWriter()
    pdfium_doc = pdfium.PdfDocument(str(in_path))
    ocr_engine = backend

    ocr_pages = 0
    skipped_pages = 0
    total_lines = 0
    t_start = time.perf_counter()

    try:
        for page_num in range(1, total_pages + 1):
            page = reader.pages[page_num - 1]
            writer.add_page(page)
            out_page = writer.pages[-1]

            if page_num not in target_pages:
                skipped_pages += 1
                continue

            if skip_existing_text:
                existing_chars = _count_non_space_chars(page.extract_text())
                if existing_chars >= min_existing_chars:
                    skipped_pages += 1
                    continue

            if ocr_engine is None:
                ocr_engine = create_backend(
                    recognizer=recognizer,
                    device=device,
                    det_model=det_model,
                    vietocr_model=vietocr_model,
                    model_dir=model_dir,
                    min_score=min_score,
                )

            t_page = time.perf_counter()
            if (out_page.rotation or 0) % 360 != 0:
                out_page.transfer_rotation_to_content()

            page_w = float(out_page.mediabox.width)
            page_h = float(out_page.mediabox.height)

            pdfium_page = pdfium_doc[page_num - 1]
            try:
                bitmap = pdfium_page.render(scale=dpi / 72.0)
                pil_img = bitmap.to_pil().convert("RGB")
                img_np = np.asarray(pil_img)
                img_h, img_w = img_np.shape[:2]
            finally:
                pdfium_page.close()

            lines = ocr_engine.ocr_image(
                img_np,
                dpi=dpi,
                clean_dot_leaders=clean_dot_leaders,
            )
            total_lines += len(lines)

            if lines:
                overlay_bytes = build_text_overlay_pdf(
                    page_w=page_w,
                    page_h=page_h,
                    img_w=img_w,
                    img_h=img_h,
                    lines=lines,
                    font_path=resolved_font,
                )
                overlay_reader = PdfReader(io.BytesIO(overlay_bytes))
                out_page.merge_page(overlay_reader.pages[0])

            ocr_pages += 1
            if progress_callback is not None:
                progress_callback(page_num, total_pages, len(lines), time.perf_counter() - t_page)
    finally:
        pdfium_doc.close()

    written = False
    output_bytes = 0
    if not (skip_output_if_no_ocr and ocr_pages == 0):
        out_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{out_path.stem}.",
            suffix=".tmp.pdf",
            dir=str(out_path.parent),
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            with tmp_path.open("wb") as fh:
                writer.write(fh)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, out_path)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
        written = True
        output_bytes = out_path.stat().st_size

    elapsed_s = time.perf_counter() - t_start
    ms_per_page = (elapsed_s * 1000.0 / ocr_pages) if ocr_pages > 0 else 0.0
    device_used = ocr_engine.device_used if ocr_engine is not None else device
    peak_vram_mb = getattr(ocr_engine, "peak_vram_mb", None) if ocr_engine is not None else None

    return SearchablePdfStats(
        input_path=str(in_path),
        output_path=str(out_path),
        written=written,
        total_pages=total_pages,
        ocr_pages=ocr_pages,
        skipped_pages=skipped_pages,
        total_lines=total_lines,
        elapsed_s=round(elapsed_s, 3),
        ms_per_page=round(ms_per_page, 1),
        device_used=device_used,
        recognizer=recognizer,
        vietocr_model=vietocr_model if recognizer == "vietocr" else None,
        det_model=det_model,
        dpi=dpi,
        clean_dot_leaders=clean_dot_leaders,
        peak_vram_mb=peak_vram_mb,
        font_path=resolved_font,
        input_bytes=in_path.stat().st_size,
        output_bytes=output_bytes,
    )


def batch_make_searchable_pdfs(
    input_dir: str | Path,
    output_dir: str | Path,
    *,
    overwrite: bool = False,
    dpi: int = 220,
    skip_existing_text: bool = True,
    min_existing_chars: int = 40,
    device: str = "auto",
    font_path: str | Path | None = None,
    recognizer: str = "vietocr",
    vietocr_model: str = "vgg_transformer",
    det_model: str = "mobile",
    model_dir: str | Path | None = None,
    clean_dot_leaders: bool = True,
    min_score: float = 0.3,
    backend: OcrBackend | None = None,
    file_callback: Callable[[int, int, SearchablePdfStats], None] | None = None,
) -> list[SearchablePdfStats]:
    """Convert all PDFs under input_dir into output_dir, reusing a single OCR backend."""
    in_root = Path(input_dir).expanduser().resolve()
    out_root = Path(output_dir).expanduser().resolve()
    if not in_root.is_dir():
        raise NotADirectoryError(f"Input directory not found: {in_root}")
    if in_root == out_root:
        raise ValueError("Output directory must differ from input directory.")

    pdf_files = sorted(p for p in in_root.rglob("*.pdf") if p.is_file())
    shared_backend = backend
    results: list[SearchablePdfStats] = []

    for idx, src in enumerate(pdf_files, start=1):
        rel = src.relative_to(in_root)
        dst = out_root / rel
        if dst.exists() and not overwrite:
            continue
        if shared_backend is None:
            shared_backend = create_backend(
                recognizer=recognizer,
                device=device,
                det_model=det_model,
                vietocr_model=vietocr_model,
                model_dir=model_dir,
                min_score=min_score,
            )
        stats = make_searchable_pdf(
            src,
            dst,
            dpi=dpi,
            skip_existing_text=skip_existing_text,
            min_existing_chars=min_existing_chars,
            device=device,
            font_path=font_path,
            recognizer=recognizer,
            vietocr_model=vietocr_model,
            det_model=det_model,
            model_dir=model_dir,
            clean_dot_leaders=clean_dot_leaders,
            min_score=min_score,
            backend=shared_backend,
        )
        results.append(stats)
        if file_callback is not None:
            file_callback(idx, len(pdf_files), stats)

    return results
