"""Generate single-page invisible Unicode text overlay PDFs with ReportLab."""

from __future__ import annotations

import io
from pathlib import Path

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

from .engine import OcrLine

_FONT_CACHE: dict[str, str] = {}

DEFAULT_FONT_CANDIDATES: tuple[str, ...] = (
    # Linux standard Unicode fonts
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
    # Windows standard Unicode fonts
    r"C:\Windows\Fonts\arial.ttf",
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\tahoma.ttf",
    # macOS fallback
    "/System/Library/Fonts/Supplemental/Arial.ttf",
)


def find_unicode_font(explicit_path: str | Path | None = None) -> str:
    """Locate a TrueType font with full Vietnamese Unicode coverage."""
    if explicit_path is not None:
        candidate = Path(explicit_path).expanduser().resolve()
        if not candidate.is_file():
            raise FileNotFoundError(f"Font file not found: {candidate}")
        return str(candidate)

    for raw in DEFAULT_FONT_CANDIDATES:
        candidate = Path(raw)
        if candidate.is_file():
            return str(candidate)

    raise FileNotFoundError(
        "Could not find a Unicode TrueType font (DejaVuSans / LiberationSans / Arial). "
        "Pass --font /path/to/font.ttf explicitly."
    )


def _register_font(font_path: str) -> str:
    resolved = str(Path(font_path).resolve())
    cached = _FONT_CACHE.get(resolved)
    if cached is not None:
        return cached

    font_name = f"PdfOcrUnicode_{len(_FONT_CACHE)}"
    pdfmetrics.registerFont(TTFont(font_name, resolved))
    _FONT_CACHE[resolved] = font_name
    return font_name


def compute_pdf_line_geometry(
    line: OcrLine,
    *,
    page_w: float,
    page_h: float,
    img_w: int,
    img_h: int,
    font_name: str,
) -> tuple[float, float, float, float]:
    """Convert pixel bbox (top-left origin) into (pdf_x, pdf_y, font_size, horiz_scale_pct)."""
    if img_w <= 0 or img_h <= 0:
        raise ValueError(f"Invalid image dimensions: {img_w}x{img_h}")

    pdf_x = (line.x0 / img_w) * page_w
    pdf_box_w = max(1.0, ((line.x1 - line.x0) / img_w) * page_w)
    pdf_box_h = max(4.0, ((line.y1 - line.y0) / img_h) * page_h)
    pdf_y = page_h - (line.y1 / img_h) * page_h + pdf_box_h * 0.15

    font_size = min(72.0, max(4.0, pdf_box_h * 0.85))
    natural_w = pdfmetrics.stringWidth(line.text, font_name, font_size)
    if natural_w > 0.0:
        horiz_scale = (pdf_box_w / natural_w) * 100.0
        horiz_scale = min(250.0, max(35.0, horiz_scale))
    else:
        horiz_scale = 100.0

    return pdf_x, pdf_y, font_size, horiz_scale


def build_text_overlay_pdf(
    page_w: float,
    page_h: float,
    img_w: int,
    img_h: int,
    lines: list[OcrLine],
    font_path: str,
) -> bytes:
    """Create a 1-page PDF containing invisible Unicode text (render mode 3)."""
    font_name = _register_font(font_path)
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(page_w, page_h), pageCompression=1)

    if lines:
        text_obj = c.beginText()
        text_obj.setTextRenderMode(3)  # Invisible text layer (3 Tr)
        for line in lines:
            if not line.text:
                continue
            pdf_x, pdf_y, font_size, horiz_scale = compute_pdf_line_geometry(
                line,
                page_w=page_w,
                page_h=page_h,
                img_w=img_w,
                img_h=img_h,
                font_name=font_name,
            )
            text_obj.setFont(font_name, font_size)
            text_obj.setHorizScale(horiz_scale)
            text_obj.setTextOrigin(pdf_x, pdf_y)
            text_obj.textOut(line.text)
        c.drawText(text_obj)

    c.showPage()
    c.save()
    return buf.getvalue()
