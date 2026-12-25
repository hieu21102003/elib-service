"""Convert scanned image-only PDFs into searchable PDFs using RapidOCR det + VietOCR rec."""

from .dot_cleaner import erase_dot_leaders
from .engine import OcrBackend, OcrLine, RapidOcrBackend, VietOcrBackend
from .overlay import build_text_overlay_pdf, find_unicode_font
from .pipeline import (
    SearchablePdfStats,
    batch_make_searchable_pdfs,
    create_backend,
    make_searchable_pdf,
)

__all__ = [
    "OcrBackend",
    "OcrLine",
    "RapidOcrBackend",
    "SearchablePdfStats",
    "VietOcrBackend",
    "batch_make_searchable_pdfs",
    "build_text_overlay_pdf",
    "create_backend",
    "erase_dot_leaders",
    "find_unicode_font",
    "make_searchable_pdf",
]
