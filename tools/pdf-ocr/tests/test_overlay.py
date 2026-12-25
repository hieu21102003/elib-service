"""Unit tests for Unicode overlay generation, coordinate mapping, and reading order."""

from __future__ import annotations

import io
from pathlib import Path

from pypdf import PdfReader
import pytest
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from pdf_ocr.engine import OcrLine, sort_lines_reading_order
from pdf_ocr.overlay import (
    build_text_overlay_pdf,
    compute_pdf_line_geometry,
    find_unicode_font,
)
from pdf_ocr.pipeline import parse_page_range


def test_find_unicode_font_returns_existing_file() -> None:
    font_path = find_unicode_font()
    assert Path(font_path).is_file()


def test_sort_lines_reading_order_groups_overlapping_rows() -> None:
    lines = [
        OcrLine(text="Trang 12", x0=420, y0=102, x1=490, y1=122, score=0.95),
        OcrLine(text="1. Phạm vi áp dụng", x0=50, y0=100, x1=260, y1=120, score=0.98),
        OcrLine(text="2. Tài liệu viện dẫn", x0=50, y0=140, x1=280, y1=160, score=0.97),
    ]
    ordered = sort_lines_reading_order(lines)
    assert [ln.text for ln in ordered] == [
        "1. Phạm vi áp dụng",
        "Trang 12",
        "2. Tài liệu viện dẫn",
    ]


def test_compute_pdf_line_geometry_flips_y_axis() -> None:
    font_path = find_unicode_font()
    # Register font through build_text_overlay_pdf side effect
    build_text_overlay_pdf(600.0, 800.0, 1200, 1600, [], font_path)
    from pdf_ocr.overlay import _register_font

    font_name = _register_font(font_path)
    top_line = OcrLine(text="Top", x0=100, y0=100, x1=300, y1=140, score=0.99)
    bottom_line = OcrLine(text="Bottom", x0=100, y0=1400, x1=300, y1=1440, score=0.99)

    tx, ty, tsize, tscale = compute_pdf_line_geometry(
        top_line, page_w=600.0, page_h=800.0, img_w=1200, img_h=1600, font_name=font_name
    )
    bx, by, bsize, bscale = compute_pdf_line_geometry(
        bottom_line, page_w=600.0, page_h=800.0, img_w=1200, img_h=1600, font_name=font_name
    )

    assert tx == pytest.approx(50.0)
    assert bx == pytest.approx(50.0)
    assert ty > by
    assert 4.0 <= tsize <= 72.0
    assert 35.0 <= tscale <= 250.0
    assert 35.0 <= bscale <= 250.0


def test_vietnamese_unicode_roundtrip_overlay_merge() -> None:
    font_path = find_unicode_font()
    page_w, page_h = A4

    # Create a blank base PDF page to simulate a scanned page.
    base_buf = io.BytesIO()
    c = canvas.Canvas(base_buf, pagesize=(page_w, page_h))
    c.setFillColorRGB(1, 1, 1)
    c.rect(0, 0, page_w, page_h, fill=1, stroke=0)
    c.showPage()
    c.save()

    sample_lines = [
        OcrLine(
            text="Tiêu chuẩn quốc gia — Độ thoải mái — Phụ lục Đ",
            x0=100,
            y0=150,
            x1=1500,
            y1=210,
            score=0.99,
        ),
        OcrLine(
            text="Chương I  Điều 1. Phạm vi áp dụng",
            x0=100,
            y0=260,
            x1=1200,
            y1=310,
            score=0.98,
        ),
    ]

    overlay_bytes = build_text_overlay_pdf(
        page_w=float(page_w),
        page_h=float(page_h),
        img_w=1800,
        img_h=2545,
        lines=sample_lines,
        font_path=font_path,
    )

    base_reader = PdfReader(io.BytesIO(base_buf.getvalue()))
    overlay_reader = PdfReader(io.BytesIO(overlay_bytes))
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_page(base_reader.pages[0])
    out_page = writer.pages[0]
    out_page.merge_page(overlay_reader.pages[0])

    extracted = out_page.extract_text() or ""
    assert "Tiêu chuẩn quốc gia — Độ thoải mái — Phụ lục Đ" in extracted
    assert "Chương I" in extracted
    assert "Điều 1. Phạm vi áp dụng" in extracted


def test_parse_page_range() -> None:
    assert parse_page_range(None, 5) == {1, 2, 3, 4, 5}
    assert parse_page_range("1-3,5", 6) == {1, 2, 3, 5}
    with pytest.raises(ValueError):
        parse_page_range("1-10", 5)
