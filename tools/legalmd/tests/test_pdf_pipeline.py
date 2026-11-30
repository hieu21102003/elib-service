"""Comprehensive PDF pipeline tests using reportlab synthetic fixtures (TEST/0000/NĐ-CP)."""

from __future__ import annotations

import json
from pathlib import Path

import yaml
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

from legalmd.cli import main as cli_main
from legalmd.extract_pdf import PdfExtractionError, extract_pdf, probe_pdf
from legalmd.validate import validate_markdown

from conftest import add_para, default_metadata

_FONTS_REGISTERED = False


def _register_viet_fonts() -> tuple[str, str, str]:
    """Register Unicode TrueType fonts supporting Vietnamese for reportlab fixtures."""
    global _FONTS_REGISTERED
    if _FONTS_REGISTERED:
        return "VietSerif", "VietSerif-Bold", "VietSerif-Italic"

    candidates = [
        (
            Path("C:/Windows/Fonts/times.ttf"),
            Path("C:/Windows/Fonts/timesbd.ttf"),
            Path("C:/Windows/Fonts/timesi.ttf"),
        ),
        (
            Path("C:/Windows/Fonts/arial.ttf"),
            Path("C:/Windows/Fonts/arialbd.ttf"),
            Path("C:/Windows/Fonts/ariali.ttf"),
        ),
        (
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf"),
        ),
    ]
    for reg, bold, ital in candidates:
        if reg.exists() and bold.exists() and ital.exists():
            pdfmetrics.registerFont(TTFont("VietSerif", str(reg)))
            pdfmetrics.registerFont(TTFont("VietSerif-Bold", str(bold)))
            pdfmetrics.registerFont(TTFont("VietSerif-Italic", str(ital)))
            _FONTS_REGISTERED = True
            return "VietSerif", "VietSerif-Bold", "VietSerif-Italic"
    raise RuntimeError("No Vietnamese-capable TrueType font found on system for reportlab test fixture")


def _build_synthetic_comprehensive_pdf(pdf_path: Path) -> Path:
    """Build a multi-page synthetic Vietnamese legal PDF covering all L1c edge cases."""
    f_reg, f_bold, f_ital = _register_viet_fonts()
    w, h = A4  # 595.27 x 841.89
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    def draw_header_footer(page_no: int) -> None:
        c.setFont(f_reg, 10)
        c.drawCentredString(w / 2, h - 30, f"VĂN BẢN KIỂM THỬ TEST/0000/NĐ-CP — TRANG {page_no}")
        c.drawCentredString(w / 2, 24, f"- {page_no} -")

    # ---------------- PAGE 1 ----------------
    draw_header_footer(1)
    c.setFont(f_bold, 12)
    c.drawCentredString(w / 2, h - 75, "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM")
    c.drawCentredString(w / 2, h - 92, "Độc lập - Tự do - Hạnh phúc")
    c.setFont(f_bold, 14)
    c.drawCentredString(w / 2, h - 122, "NGHỊ ĐỊNH")
    c.drawCentredString(w / 2, h - 140, "Văn bản kiểm thử tổng hợp về đường sắt")

    # Consolidated sources block (BỔ SUNG #3)
    y = h - 175
    c.setFont(f_ital, 13)
    c.drawString(95, y, "Nghị định số TEST/0000/NĐ-CP ngày 01 tháng 01 năm 2026,")
    y -= 17
    c.drawString(72, y, "được sửa đổi, bổ sung bởi:")
    y -= 20
    c.drawString(95, y, "1. Văn bản kiểm thử sửa đổi thứ nhất số TEST/0001/NĐ-CP;")
    y -= 18
    c.drawString(95, y, "2. Văn bản kiểm thử sửa đổi thứ hai số TEST/0002/NĐ-CP.")

    # Căn cứ ban hành + BỔ SUNG #2 superscript "1" right before "."
    y -= 26
    c.drawString(95, y, "Căn cứ Hiến pháp nước Cộng hòa xã hội chủ nghĩa Việt Nam;")
    y -= 20
    lead_text = "Quốc hội ban hành Luật Đường sắt"
    c.drawString(95, y, lead_text)
    lead_w = pdfmetrics.stringWidth(lead_text, f_ital, 13)
    # Superscript "1" elevated + smaller font, immediately followed by "."
    c.setFont(f_reg, 8.5)
    c.drawString(95 + lead_w + 1, y + 4.5, "1")
    sup_w = pdfmetrics.stringWidth("1", f_reg, 8.5)
    c.setFont(f_ital, 13)
    c.drawString(95 + lead_w + 1 + sup_w + 0.5, y, ".")

    # Chapter I + Điều 1 (with hard line wrap + end-of-line hyphen)
    y -= 32
    c.setFont(f_bold, 13)
    c.drawCentredString(w / 2, y, "Chương I")
    y -= 18
    c.drawCentredString(w / 2, y, "NHỮNG QUY ĐỊNH CHUNG")
    y -= 26
    c.drawString(95, y, "Điều 1. Phạm vi điều chỉnh")
    y -= 20
    c.setFont(f_reg, 13)
    c.drawString(95, y, "1. Văn bản này quy định chi tiết về hạ tầng kỹ thuật và tổ chức giao-")
    y -= 17
    c.drawString(72, y, "thông đường sắt trên phạm vi toàn quốc.")
    y -= 20
    c.drawString(95, y, "2. Các quy định tại Điều 2 của Nghị định này được áp dụng thống nhất.")

    # Digital signature stamp (should be stripped)
    y -= 28
    c.setFont(f_reg, 10)
    c.drawString(360, y, "Ký bởi: Cơ quan kiểm thử")
    y -= 13
    c.drawString(360, y, "Ngày ký: 01/01/2026")
    y -= 13
    c.drawString(360, y, "Signature Valid")

    # Điều 2 starting near bottom of Page 1 and continuing across onto Page 2!
    y -= 26
    c.setFont(f_bold, 13)
    c.drawString(95, y, "Điều 2. Đối tượng áp dụng và giải thích từ ngữ")
    y -= 20
    c.setFont(f_reg, 13)
    c.drawString(95, y, "1. Văn bản này áp dụng đối với mọi cơ quan, tổ chức và cá nhân có")

    # Footnote separator + Footnote 1 at bottom of Page 1
    c.setLineWidth(0.7)
    c.line(72, 135, 210, 135)
    c.setFont(f_reg, 7.5)
    c.drawString(95, 121, "1")
    c.setFont(f_reg, 11)
    c.drawString(103, 118, "Chú thích số 1 về căn cứ ban hành của văn bản hợp nhất kiểm thử.")

    c.showPage()

    # ---------------- PAGE 2 ----------------
    draw_header_footer(2)
    y = h - 80
    # Cross-page continuation of Điều 2 khoản 1
    c.setFont(f_reg, 13)
    c.drawString(72, y, "liên quan trực tiếp đến hoạt động xây dựng và khai thác đường sắt.")
    y -= 20
    c.drawString(95, y, "2. Các thuật ngữ chuyên ngành được hiểu như sau:")
    y -= 19
    c.drawString(95, y, "a) Đường sắt quốc gia phục vụ nhu cầu vận tải chung;")
    y -= 19
    c.drawString(95, y, "b) Đường sắt đô thị phục vụ nhu cầu đi lại hàng ngày.")

    # Điều 3 with multi-line wrapped bold title + bordered table
    y -= 28
    c.setFont(f_bold, 13)
    c.drawString(95, y, "Điều 3. Quy chuẩn kỹ thuật và bảng phân loại khổ đường sắt")
    y -= 17
    c.drawString(72, y, "quốc gia áp dụng chung")
    y -= 22
    c.setFont(f_reg, 13)
    c.drawString(95, y, "1. Bảng phân loại tiêu chuẩn khổ đường sắt quy định như sau:")

    # Draw a clean bordered 3x3 table
    tbl_top = y - 15
    col_xs = [72, 240, 390, 520]
    row_ys = [tbl_top, tbl_top - 24, tbl_top - 48, tbl_top - 72]
    c.setLineWidth(0.6)
    for ry in row_ys:
        c.line(col_xs[0], ry, col_xs[-1], ry)
    for cx in col_xs:
        c.line(cx, row_ys[0], cx, row_ys[-1])

    tbl_data = [
        ["Loại đường", "Khổ đường", "Tốc độ"],
        ["Quốc gia", "1435 mm", "200 km/h"],
        ["Đô thị", "1435 mm", "100 km/h"],
    ]
    c.setFont(f_reg, 12)
    for r_i, row in enumerate(tbl_data):
        text_y = row_ys[r_i] - 16
        for c_i, cell_val in enumerate(row):
            c.drawString(col_xs[c_i] + 6, text_y, cell_val)

    # Điều 3a with superscript footnote [2] + quote_mode amendment
    y = row_ys[-1] - 32
    c.setFont(f_bold, 13)
    d3a_title = "Điều 3a. Sửa đổi, bổ sung quy định liên quan"
    c.drawString(95, y, d3a_title)
    d3a_w = pdfmetrics.stringWidth(d3a_title, f_bold, 13)
    c.setFont(f_reg, 8.5)
    c.drawString(95 + d3a_w + 1, y + 4.5, "2")
    y -= 20
    c.setFont(f_reg, 13)
    c.drawString(95, y, "1. Sửa đổi, bổ sung Điều 10 của Nghị định liên quan như sau:")
    y -= 19
    c.drawString(95, y, "“Điều 10. Quy định sửa đổi trích dẫn")
    y -= 19
    c.drawString(95, y, "1. Cơ quan quản lý thực hiện kiểm tra định kỳ hàng năm.")
    y -= 19
    c.drawString(95, y, "2. Doanh nghiệp chịu trách nhiệm bảo đảm an toàn chạy tàu.”")
    y -= 20
    c.drawString(95, y, "2. Hiệu lực thi hành thực hiện kể từ ngày ký ban hành.")

    # Footnote 2 at bottom of Page 2
    c.setLineWidth(0.7)
    c.line(72, 120, 210, 120)
    c.setFont(f_reg, 7.5)
    c.drawString(95, 106, "2")
    c.setFont(f_reg, 11)
    c.drawString(103, 103, "Điều 3a này được bổ sung theo văn bản sửa đổi thứ nhất.")

    c.showPage()

    # ---------------- PAGE 3 ----------------
    draw_header_footer(3)
    y = h - 80
    # Điều 4 containing an unparseable borderless multi-column table region
    c.setFont(f_bold, 13)
    c.drawString(95, y, "Điều 4. Tổ chức thực hiện")
    y -= 20
    c.setFont(f_reg, 13)
    c.drawString(95, y, "1. Danh sách đầu mối thực hiện không có kẻ khung:")
    y -= 22
    # 3 borderless rows with wide horizontal gaps (>= 28pt) -> unparsed_table_region!
    for col1, col2, col3 in [
        ("Cơ quan A", "Phụ trách kỹ thuật", "Quý I"),
        ("Cơ quan B", "Phụ trách vận tải", "Quý II"),
        ("Cơ quan C", "Phụ trách kiểm định", "Quý III"),
    ]:
        c.drawString(72, y, col1)
        c.drawString(240, y, col2)
        c.drawString(430, y, col3)
        y -= 18

    # End verification signature block (should be stripped)
    y -= 28
    c.setFont(f_bold, 12)
    c.drawCentredString(w / 2, y, "XÁC THỰC VĂN BẢN HỢP NHẤT")
    y -= 18
    c.setFont(f_reg, 12)
    c.drawString(72, y, "Nơi nhận:")
    y -= 16
    c.drawString(72, y, "- Lưu: Văn thư.")
    y -= 16
    c.setFont(f_bold, 12)
    c.drawString(360, y, "CHỦ NHIỆM")

    # Appendix AFTER verification signature block (MUST be preserved!)
    y -= 40
    c.setFont(f_bold, 13)
    c.drawCentredString(w / 2, y, "PHỤ LỤC I")
    y -= 18
    c.drawCentredString(w / 2, y, "DANH MỤC HẠNG MỤC KIỂM THỬ")
    y -= 22
    c.setFont(f_reg, 13)
    c.drawString(72, y, "Nội dung hướng dẫn áp dụng tại Phụ lục I của văn bản kiểm thử.")

    c.showPage()
    c.save()
    return pdf_path


def test_pdf_comprehensive_probe_convert_validate_review(tmp_path: Path) -> None:
    """Full L1c end-to-end test on synthetic multi-page Vietnamese legal PDF (TEST/0000/NĐ-CP)."""
    raw_dir = tmp_path / "raw"
    norm_dir = tmp_path / "normalized"
    report_dir = tmp_path / "reports"
    raw_dir.mkdir()

    pdf_path = _build_synthetic_comprehensive_pdf(raw_dir / "custom-vbhn-fixture.pdf")
    meta_path = tmp_path / "documents.yaml"
    meta_entry = default_metadata(
        so_hieu="TEST/0000/NĐ-CP",
        ban_hop_nhat="TEST/0000/VBHN-VPQH",
        file_nguon="custom-vbhn-fixture.pdf",
    )
    meta_path.write_text(
        yaml.safe_dump({"documents": [meta_entry]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )

    # 1. legalmd probe
    probe = probe_pdf(pdf_path)
    assert probe["status"] == "OK"
    assert probe["fail_code"] is None
    assert probe["num_pages"] == 3
    assert probe["has_text_layer"] is True
    assert probe["suspected_scan_pages"] == []
    assert probe["replacement_char_count"] == 0
    assert probe["cid_pattern_count"] == 0
    assert probe["pua_char_count"] == 0
    assert any("Quốc hội ban hành Luật Đường sắt[1]." in ln for ln in probe["first_20_lines_page_1"])
    assert cli_main(["probe", str(pdf_path)]) == 0

    # 2. legalmd convert (matched via file_nguon!)
    rc_conv = cli_main(
        ["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(norm_dir)]
    )
    assert rc_conv == 0
    out_md = norm_dir / "TEST-0000-ND-CP.md"
    assert out_md.exists()
    md_text = out_md.read_text(encoding="utf-8")

    # Verify frontmatter fields ban_hop_nhat & fixture
    assert "ban_hop_nhat: TEST/0000/VBHN-VPQH" in md_text
    assert "fixture: true" in md_text

    # BỔ SUNG #3: consolidated sources under "## Văn bản hợp nhất – nguồn sửa đổi" (including full wrapped intro!)
    assert "## Văn bản hợp nhất – nguồn sửa đổi" in md_text
    assert "Nghị định số TEST/0000/NĐ-CP ngày 01 tháng 01 năm 2026, được sửa đổi, bổ sung bởi:" in md_text
    assert "1. Văn bản kiểm thử sửa đổi thứ nhất số TEST/0001/NĐ-CP;" in md_text
    assert "## Căn cứ ban hành" in md_text

    # BỔ SUNG #2: superscript "1" right before "." -> "Quốc hội ban hành Luật Đường sắt[1]."
    assert "Quốc hội ban hành Luật Đường sắt[1]." in md_text
    assert "Chú thích: [1] Chú thích số 1 về căn cứ ban hành của văn bản hợp nhất kiểm thử." in md_text

    # Header/footer, page numbers, digital signature, verification signature stripped
    assert "VĂN BẢN KIỂM THỬ TEST/0000/NĐ-CP — TRANG" not in md_text
    assert "Signature Valid" not in md_text
    assert "Ký bởi:" not in md_text
    assert "XÁC THỰC VĂN BẢN HỢP NHẤT" not in md_text
    assert "Nơi nhận:" not in md_text

    # Cross-page paragraph joined cleanly in Điều 2
    assert "có cơ quan" not in md_text
    assert "mọi cơ quan, tổ chức và cá nhân có liên quan trực tiếp đến hoạt động xây dựng và khai thác đường sắt." in md_text

    # Multi-line bold Điều 3 title merged into ONE H3
    assert "### Điều 3. Quy chuẩn kỹ thuật và bảng phân loại khổ đường sắt quốc gia áp dụng chung [TEST/0000/NĐ-CP]" in md_text

    # Bordered table rendered as GFM
    assert "| Loại đường | Khổ đường | Tốc độ |" in md_text
    assert "| Quốc gia | 1435 mm | 200 km/h |" in md_text

    # Điều 3a suffix + footnote [2] + quote_mode (no fake ### Điều 10)
    assert "### Điều 3a. Sửa đổi, bổ sung quy định liên quan[2] [TEST/0000/NĐ-CP]" in md_text
    assert "> “Điều 10. Quy định sửa đổi trích dẫn" in md_text
    assert "### Điều 10" not in md_text
    assert "Chú thích: [2] Điều 3a này được bổ sung theo văn bản sửa đổi thứ nhất." in md_text

    # Unparseable borderless table region marked with HTML comment + raw text preserved
    assert "<!-- bang-can-ra-soat trang 3 -->" in md_text
    assert "Cơ quan A" in md_text and "Phụ trách kiểm định" in md_text

    # End-of-line hyphen preserved (NOT silently dehyphenated)
    assert "giao- thông" in md_text

    # Appendix after signature preserved
    assert "## PHỤ LỤC I. DANH MỤC HẠNG MỤC KIỂM THỬ" in md_text
    assert "### Phụ lục I [TEST/0000/NĐ-CP]" in md_text

    # 3. legalmd validate (with independent pypdfium2 second extractor!)
    rc_val = cli_main(
        [
            "validate",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_val == 0
    rep = json.loads((report_dir / "TEST-0000-ND-CP.json").read_text(encoding="utf-8"))
    assert rep["failures"] == [], rep
    assert rep["metrics"]["source_type"] == "pdf"
    assert rep["metrics"]["md_article_count"] == 5
    assert rep["metrics"]["source_article_count"] == 5
    assert rep["metrics"]["md_table_count"] == 1
    assert rep["metrics"]["content_preservation"]["extractor"] == "pypdfium2"
    assert rep["metrics"]["content_preservation"]["min_ratio"] >= 0.99

    # Expected conversion warnings: end_of_line_hyphen + unparsed_table_region
    conv_warn_chk = next(c for c in rep["checks"] if c["name"] == "conversion_warnings")
    warn_codes = {w["code"] for w in conv_warn_chk["details"]["warnings"]}
    assert "end_of_line_hyphen" in warn_codes
    assert "unparsed_table_region" in warn_codes

    # 4. legalmd review (renders PDF page PNGs alongside Markdown!)
    rc_rev = cli_main(
        [
            "review",
            "TEST/0000/NĐ-CP",
            "--normalized-dir",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
            "--seed",
            "42",
        ]
    )
    assert rc_rev == 0
    review_html_path = report_dir / "TEST-0000-ND-CP.review.html"
    assert review_html_path.exists()
    review_html = review_html_path.read_text(encoding="utf-8")
    assert "TEST-0000-ND-CP_pages/page_001.png" in review_html
    assert (report_dir / "TEST-0000-ND-CP_pages" / "page_001.png").exists()
    assert "Trang có chú thích" in review_html
    assert "Trang Phụ lục" in review_html


def test_pdf_scan_page_fails_probe_convert_and_validate(tmp_path: Path) -> None:
    """Scan PDF (page with < 50 chars / empty image page) must FAIL with can_ocr_hoac_loi_font."""
    scan_pdf = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(scan_pdf), pagesize=A4)
    # Draw only a rectangle (no text layer!)
    c.rect(50, 50, 400, 700)
    c.showPage()
    c.save()

    probe = probe_pdf(scan_pdf)
    assert probe["status"] == "FAIL"
    assert probe["fail_code"] == "can_ocr_hoac_loi_font"
    assert probe["suspected_scan_pages"] == [1]

    # extract_pdf raises PdfExtractionError(code="can_ocr_hoac_loi_font")
    try:
        extract_pdf(scan_pdf)
        assert False, "Expected PdfExtractionError for scan PDF"
    except PdfExtractionError as exc:
        assert exc.code == "can_ocr_hoac_loi_font"

    # CLI convert stops with non-zero exit code and does NOT create .md
    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    rc = cli_main(["convert", str(scan_pdf), "--meta", str(meta_path), "--out", str(out_dir)])
    assert rc == 1
    assert not (out_dir / "TEST-0000-ND-CP.md").exists()


def test_pdf_font_encoding_error_cid_and_pua_fails(tmp_path: Path) -> None:
    """Font encoding error (cid:...) / PUA char must FAIL with can_ocr_hoac_loi_font."""
    f_reg, _, _ = _register_viet_fonts()
    bad_pdf = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(bad_pdf), pagesize=A4)
    c.setFont(f_reg, 13)
    c.drawString(72, 760, "Điều 1. Quy định có lỗi mã hóa (cid:123) và (cid:456) kèm nội dung dài hơn năm mươi ký tự.")
    c.drawString(72, 740, "Thêm ký tự vùng PUA \ue001 để kiểm thử phát hiện lỗi font.")
    c.showPage()
    c.save()

    probe = probe_pdf(bad_pdf)
    assert probe["status"] == "FAIL"
    assert probe["fail_code"] == "can_ocr_hoac_loi_font"
    assert probe["cid_pattern_count"] >= 2

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    rc = cli_main(["convert", str(bad_pdf), "--meta", str(meta_path), "--out", str(out_dir)])
    assert rc == 1
    assert not (out_dir / "TEST-0000-ND-CP.md").exists()


def test_docx_prioritized_over_pdf_for_same_so_hieu(tmp_path: Path, capsys) -> None:
    """Requirement 9: when both .docx and .pdf exist for the same so_hieu, prioritize .docx and log note."""
    from docx import Document

    raw_dir = tmp_path / "raw"
    norm_dir = tmp_path / "normalized"
    report_dir = tmp_path / "reports"
    raw_dir.mkdir()

    # Build both .docx and .pdf for TEST/0000/NĐ-CP with distinguishable text
    docx_path = raw_dir / "TEST-0000-ND-CP.docx"
    doc = Document()
    add_para(doc, "Điều 1. Nội dung từ bản DOCX ưu tiên", bold=True)
    add_para(doc, "1. Văn bản lấy từ nguồn DOCX chính thức.")
    doc.save(str(docx_path))

    pdf_path = _build_synthetic_comprehensive_pdf(raw_dir / "TEST-0000-ND-CP.pdf")

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )

    rc = cli_main(
        ["convert", str(pdf_path), str(docx_path), "--meta", str(meta_path), "--out", str(norm_dir)]
    )
    assert rc == 0
    captured = capsys.readouterr().out
    assert "prioritizing .docx" in captured
    md_text = (norm_dir / "TEST-0000-ND-CP.md").read_text(encoding="utf-8")
    assert "Nội dung từ bản DOCX ưu tiên" in md_text

    # validate also prioritizes .docx and records source_priority_note
    rc_val = cli_main(
        [
            "validate",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_val == 0
    rep = json.loads((report_dir / "TEST-0000-ND-CP.json").read_text(encoding="utf-8"))
    assert rep["metrics"]["source_type"] == "docx"
    assert "prioritizing .docx" in rep["metrics"]["source_priority_note"]


def test_long_article_splits_h4_only_on_outer_khoan_never_blockquote(tmp_path: Path) -> None:
    """BỔ SUNG #5 regression: Khoản inside quote_mode blockquote are NOT Article clauses and never become ####."""
    from docx import Document

    docx_path = tmp_path / "TEST-0000-ND-CP.docx"
    doc = Document()
    add_para(doc, "Điều 1. Sửa đổi nhiều khoản trong văn bản khác", bold=True)
    add_para(doc, "1. Sửa đổi, bổ sung Điều 5 của văn bản cũ như sau:")
    add_para(doc, "“Điều 5. Quy định được trích dẫn rất dài")
    add_para(doc, "1. " + ("Khoản một trích dẫn trong ngoặc kép không phải khoản của Điều 1. " * 10))
    add_para(doc, "2. " + ("Khoản hai trích dẫn trong ngoặc kép không phải khoản của Điều 1. " * 10))
    add_para(doc, "3. " + ("Khoản ba trích dẫn trong ngoặc kép không phải khoản của Điều 1.”" * 1))
    add_para(doc, "2. Bãi bỏ các quy định trái với khoản 1 Điều này.")
    doc.save(str(docx_path))

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert (
        cli_main(
            ["convert", str(docx_path), "--meta", str(meta_path), "--out", str(out_dir), "--max-tokens", "200"]
        )
        == 0
    )
    md_text = (out_dir / "TEST-0000-ND-CP.md").read_text(encoding="utf-8")
    h4_lines = [ln for ln in md_text.splitlines() if ln.startswith("#### ")]
    # ONLY outer Khoản 1 and Khoản 2 become ####; quoted "3." MUST NEVER become #### Khoản 3!
    assert h4_lines == [
        "#### Khoản 1 – Điều 1 [TEST/0000/NĐ-CP]",
        "#### Khoản 2 – Điều 1 [TEST/0000/NĐ-CP]",
    ]
    assert "> 1. Khoản một trích dẫn" in md_text
    assert "> 2. Khoản hai trích dẫn" in md_text
    assert "> 3. Khoản ba trích dẫn" in md_text


def test_pdf_footnote_heavy_page_uses_doc_body_size_and_keeps_repeating_fn_bottom(tmp_path: Path) -> None:
    """Regression for real 75-vbhn-vpqh.pdf bugs: footnote-heavy page uses doc_body_size; repeating bottom footnote lines not dropped as footer."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    # Page 1: normal body (size 14) + footnote [1] ending near bottom margin with repeating phrase
    c.setFont(f_bold, 14)
    c.drawString(95, h - 80, "Điều 1. Quy định thứ nhất")
    c.setFont(f_reg, 14)
    t1 = "1. Nội dung điều một tham chiếu chú thích"
    c.drawString(95, h - 102, t1)
    w1 = pdfmetrics.stringWidth(t1, f_reg, 14)
    c.setFont(f_reg, 9)
    c.drawString(95 + w1 + 1, h - 97, "1")
    c.setFont(f_reg, 14)
    c.drawString(95 + w1 + 7, h - 102, ".")
    for k in range(2, 12):
        c.drawString(95, h - 102 - k * 22, f"{k}. Đoạn nội dung thân bài chuẩn cỡ chữ mười bốn điểm số {k}.")

    # Footnote 1 near bottom margin
    c.setLineWidth(0.7)
    c.line(72, 75, 210, 75)
    c.setFont(f_reg, 8)
    c.drawString(95, 62, "1")
    c.setFont(f_reg, 12)
    c.drawString(103, 59, "Sửa đổi theo Luật số 112/2025/QH15, có hiệu lực từ ngày 01 tháng 3 năm 2026.")
    c.showPage()

    # Page 2: footnote-heavy page (1 short body line size 14 + 25 lines of footnote [2] size 12!)
    c.setFont(f_bold, 14)
    d2 = "Điều 2. Quy định có chú thích rất dài"
    c.drawString(95, h - 80, d2)
    w2 = pdfmetrics.stringWidth(d2, f_bold, 14)
    c.setFont(f_reg, 9)
    c.drawString(95 + w2 + 1, h - 75, "2")
    c.setFont(f_reg, 14)
    c.drawString(95, h - 102, "Nội dung ngắn điều hai.")

    c.setLineWidth(0.7)
    c.line(72, h - 130, 210, h - 130)
    c.setFont(f_reg, 8)
    c.drawString(95, h - 144, "2")
    c.setFont(f_reg, 12)
    c.drawString(103, h - 147, "Chú thích dài số hai bắt đầu ngay phần trên của trang hai.")
    y = h - 163
    for i in range(1, 22):
        c.drawString(72, y, f"Dòng tiếp theo số {i} của chú thích số hai có cỡ chữ nhỏ hơn thân bài.")
        y -= 16
    # Repeat exact bottom line near bottom margin (must NOT be dropped as repeating footer!)
    c.drawString(72, 59, "Sửa đổi theo Luật số 112/2025/QH15, có hiệu lực từ ngày 01 tháng 3 năm 2026.")
    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    assert "Chú thích: [1] Sửa đổi theo Luật số 112/2025/QH15, có hiệu lực từ ngày 01 tháng 3 năm 2026." in md_text
    assert "Chú thích: [2] Chú thích dài số hai bắt đầu ngay phần trên của trang hai." in md_text
    assert md_text.count("Sửa đổi theo Luật số 112/2025/QH15, có hiệu lực từ ngày 01 tháng 3 năm 2026.") == 2

    rep = validate_markdown(md_file, source_path=pdf_path)
    assert rep.status == "PASS", rep.to_dict()


def test_pdf_table_cell_hard_wrap_joined_and_true_para_br_kept(tmp_path: Path) -> None:
    """L1d-LITE A: hard-wrapped lines inside PDF table cell join with space (no <br>); true paragraph gap keeps <br>."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Bảng quy định chi tiết")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 102, "1. Danh mục chi tiết quy định như sau:")

    # Bordered 3-col x 2-row table (row 0 = header, row 1 = multi-line wrapped cell + 2-paragraph bullet cell)
    tbl_top = h - 120
    col_xs = [72, 130, 340, 525]
    row_ys = [tbl_top, tbl_top - 26, tbl_top - 115]
    c.setLineWidth(0.6)
    for ry in row_ys:
        c.line(col_xs[0], ry, col_xs[-1], ry)
    for cx in col_xs:
        c.line(cx, row_ys[0], cx, row_ys[-1])

    # Row 0: real header
    c.setFont(f_bold, 12)
    c.drawString(col_xs[0] + 6, row_ys[0] - 17, "STT")
    c.drawString(col_xs[1] + 6, row_ys[0] - 17, "Tên dịch vụ")
    c.drawString(col_xs[2] + 6, row_ys[0] - 17, "Thẩm quyền")

    # Row 1:
    # Col 1 has 3 hard-wrapped lines (tight leading = 14.5pt -> gap ~2.5pt)
    # Col 2 has 2 paragraphs separated by extra vertical gap (~10pt), with paragraph 2 wrapping tightly (gap ~2.5pt)
    c.setFont(f_reg, 12)
    c.drawString(col_xs[0] + 6, row_ys[1] - 20, "1")
    c.drawString(col_xs[1] + 6, row_ys[1] - 18, "Phí sử dụng kết cấu hạ tầng")
    c.drawString(col_xs[1] + 6, row_ys[1] - 32.5, "đường sắt quốc gia do Nhà")
    c.drawString(col_xs[1] + 6, row_ys[1] - 47.0, "nước đầu tư và quản lý")

    c.drawString(col_xs[2] + 6, row_ys[1] - 18, "- Bộ Tài chính định giá tối đa")
    # True paragraph break (+24pt baseline -> ~12pt gap!)
    c.drawString(col_xs[2] + 6, row_ys[1] - 42, "- Các cơ quan, tổ chức ở")
    # Tight wrapped continuation (+14.5pt baseline -> ~2.5pt gap!)
    c.drawString(col_xs[2] + 6, row_ys[1] - 56.5, "trung ương định giá cụ thể")

    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Hard-wrapped cell joined cleanly with space (NO <br>!)
    assert "| 1 | Phí sử dụng kết cấu hạ tầng đường sắt quốc gia do Nhà nước đầu tư và quản lý |" in md_text
    # True paragraph gap preserves <br>, while wrapped second paragraph joins with space!
    assert "- Bộ Tài chính định giá tối đa<br>- Các cơ quan, tổ chức ở trung ương định giá cụ thể |" in md_text

    rep = validate_markdown(md_file, source_path=pdf_path)
    assert rep.status == "PASS", rep.to_dict()


def test_pdf_headerless_table_and_amending_outside_quote_mode_warn(tmp_path: Path) -> None:
    """L1d-LITE A: headerless table emits empty GFM header '|   |   |   |', HTML comment, and WARNs (including outside quote_mode)."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Sửa đổi, bổ sung phụ lục của luật có liên quan")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 102, "1. Sửa đổi, bổ sung tiểu mục 3 của Luật Phí và lệ phí như sau:")

    # Bordered table with NO header row (row 0 starts with item number "3")
    tbl_top = h - 120
    col_xs = [72, 130, 380, 525]
    row_ys = [tbl_top, tbl_top - 26, tbl_top - 52, tbl_top - 78]
    c.setLineWidth(0.6)
    for ry in row_ys:
        c.line(col_xs[0], ry, col_xs[-1], ry)
    for cx in col_xs:
        c.line(cx, row_ys[0], cx, row_ys[-1])

    rows_data = [
        ["3", "Phí thuộc lĩnh vực đường sắt", ""],
        ["3.1", "Phí sử dụng kết cấu hạ tầng đường sắt", "Bộ Tài chính"],
        ["3.2", "Phí sát hạch lái tàu", "Bộ Tài chính"],
    ]
    for r_i, row in enumerate(rows_data):
        c.setFont(f_bold if r_i == 0 else f_reg, 12)
        ty = row_ys[r_i] - 17
        for c_i, val in enumerate(row):
            if val:
                c.drawString(col_xs[c_i] + 6, ty, val)

    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Empty GFM header + comment + row 0 kept as data row
    expected_header_block = (
        "<!-- bang-khong-co-tieu-de trang 1 -->\n"
        "|   |   |   |\n"
        "| --- | --- | --- |\n"
        "| 3 | Phí thuộc lĩnh vực đường sắt |  |"
    )
    assert expected_header_block in md_text, md_text

    rep = validate_markdown(md_file, source_path=pdf_path)
    assert rep.failures == [], rep.to_dict()
    assert rep.metrics["md_table_count"] == 1
    assert rep.metrics["content_preservation"]["min_ratio"] >= 0.99

    conv_warn = next(ch for ch in rep.checks if ch.name == "conversion_warnings")
    codes = {w["code"] for w in conv_warn.details["warnings"]}
    assert "bang_khong_co_tieu_de" in codes
    assert "table_outside_quote_mode" in codes


def test_pdf_multipage_table_with_repeating_header_deduplicated(tmp_path: Path) -> None:
    """L1d-LITE A: multi-page PDF table with repeating column header merges cleanly into 1 GFM table without duplicate header row."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    def draw_table_part(start_y: float, rows: list[list[str]], bold_first: bool = True) -> None:
        col_xs = [72, 130, 380, 525]
        row_h = 26
        row_ys = [start_y - i * row_h for i in range(len(rows) + 1)]
        c.setLineWidth(0.6)
        for ry in row_ys:
            c.line(col_xs[0], ry, col_xs[-1], ry)
        for cx in col_xs:
            c.line(cx, row_ys[0], cx, row_ys[-1])
        for r_i, row in enumerate(rows):
            c.setFont(f_bold if (bold_first and r_i == 0) else f_reg, 12)
            ty = row_ys[r_i] - 17
            for c_i, val in enumerate(row):
                c.drawString(col_xs[c_i] + 6, ty, val)

    # Page 1: Điều 1 + first half of table at bottom of page
    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Danh mục tuyến đường sắt")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 102, "1. Danh mục chi tiết các tuyến đường sắt như sau:")
    draw_table_part(
        h - 130,
        [
            ["STT", "Tên tuyến đường sắt", "Cấp kỹ thuật"],
            ["1", "Tuyến đường sắt Bắc Nam", "Cấp I"],
            ["2", "Tuyến đường sắt Hà Nội Hải Phòng", "Cấp II"],
        ],
    )
    c.showPage()

    # Page 2: continuation of same table with REPEATED header row!
    draw_table_part(
        h - 80,
        [
            ["STT", "Tên tuyến đường sắt", "Cấp kỹ thuật"],
            ["3", "Tuyến đường sắt Hà Nội Lào Cai", "Cấp II"],
            ["4", "Tuyến đường sắt Yên Viên Cái Lân", "Cấp II"],
        ],
    )
    c.setFont(f_bold, 13)
    c.drawString(72, h - 240, "Điều 2. Hiệu lực thi hành")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 262, "Nghị định này có hiệu lực từ ngày ký ban hành.")
    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Header appears ONLY ONCE; all 4 data rows appear in one merged table
    assert md_text.count("| STT | Tên tuyến đường sắt | Cấp kỹ thuật |") == 1, md_text
    assert "| 1 | Tuyến đường sắt Bắc Nam | Cấp I |" in md_text
    assert "| 2 | Tuyến đường sắt Hà Nội Hải Phòng | Cấp II |" in md_text
    assert "| 3 | Tuyến đường sắt Hà Nội Lào Cai | Cấp II |" in md_text
    assert "| 4 | Tuyến đường sắt Yên Viên Cái Lân | Cấp II |" in md_text

    rep = validate_markdown(md_file, source_path=pdf_path)
    assert rep.status == "PASS", rep.to_dict()
    assert rep.metrics["md_table_count"] == 1
    assert rep.metrics["content_preservation"]["min_ratio"] >= 0.99


def test_pdf_unit_superscripts_preserved_and_real_footnotes_kept(tmp_path: Path) -> None:
    """L2.6: superscript 2/3 after measurement units (m², km², cm², m³, m/s²) must stay ²/³ and NOT become [2]/[3]; real footnotes like tìm[2] / ha[1] stay footnotes."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    def draw_with_sup(x: float, y: float, prefix: str, sup: str, suffix: str = "", space_before_sup: float = 0.0) -> None:
        c.setFont(f_reg, 13)
        c.drawString(x, y, prefix)
        pw = c.stringWidth(prefix, f_reg, 13)
        c.setFont(f_reg, 8)
        c.drawString(x + pw + space_before_sup, y + 4.5, sup)
        sw = c.stringWidth(sup, f_reg, 8)
        if suffix:
            c.setFont(f_reg, 13)
            c.drawString(x + pw + space_before_sup + sw, y, suffix)

    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Quy chuẩn diện tích và thể tích")

    draw_with_sup(72, h - 108, "1. Diện tích sàn xây dựng tối thiểu 100 m", "2", " và diện tích đất 5 km")
    # Also draw superscript 2 on "5 km" at end of line 1 -> put it cleanly on its own line
    draw_with_sup(72, h - 132, "2. Diện tích khu vực quy hoạch 5 km", "2", ", mẫu vật 20 cm")
    draw_with_sup(72, h - 156, "3. Mặt cắt mẫu thử 20 cm", "2", " và dung tích chứa 15 m")
    draw_with_sup(72, h - 180, "4. Thể tích kho lưu trữ 15 m", "3", " với gia tốc chuẩn 9,8 m/s")
    draw_with_sup(72, h - 204, "5. Gia tốc kiểm định 9,8 m/s", "2", " và diện tích trống .......... m", space_before_sup=0.0)
    # Space between unit "m" and superscript "2" (matches real PDF pattern ".... m [2]")
    draw_with_sup(72, h - 228, "6. Tổng diện tích sàn: .......... m", "2", ".", space_before_sup=3.5)
    # Real footnote [1] after "10 ha" and real footnote [2] after Vietnamese word ending in "m" ("tìm")
    draw_with_sup(72, h - 252, "7. Quy mô sử dụng đất tối đa 10 ha", "1", " theo hướng dẫn tìm", space_before_sup=0.0)
    draw_with_sup(72, h - 276, "8. Cơ quan có thẩm quyền tìm", "2", " giải pháp phù hợp.")

    # Footnote separator + footnote definitions [1] and [2]
    c.setLineWidth(0.5)
    c.line(72, 130, 210, 130)
    c.setFont(f_reg, 7.5)
    c.drawString(72, 114, "1")
    c.setFont(f_reg, 10)
    c.drawString(80, 110, "Không áp dụng đối với dự án đặc thù.")
    c.setFont(f_reg, 7.5)
    c.drawString(72, 96, "2")
    c.setFont(f_reg, 10)
    c.drawString(80, 92, "Theo quy định của Bộ Xây dựng.")

    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Unit superscripts preserved as ² / ³ (NO [2]/[3]!)
    assert "100 m²" in md_text, md_text
    assert "5 km²" in md_text, md_text
    assert "20 cm²" in md_text, md_text
    assert "15 m³" in md_text, md_text
    assert "9,8 m/s²" in md_text, md_text
    assert ".......... m²." in md_text, md_text
    assert " m[2]" not in md_text
    assert "m [2]" not in md_text
    assert "km[2]" not in md_text
    assert "cm[2]" not in md_text
    assert "m[3]" not in md_text

    # Genuine footnotes preserved on "10 ha[1]" and "tìm[2]"
    assert "10 ha[1]" in md_text, md_text
    assert "tìm[2]" in md_text, md_text
    assert "Chú thích: [1] Không áp dụng đối với dự án đặc thù." in md_text, md_text
    assert "Chú thích: [2] Theo quy định của Bộ Xây dựng." in md_text, md_text

    # On this tiny 131-word PDF, pypdfium2 glues footnote refs ("ha1", "tìm2") into 1 token (~2.3% diff)
    rep = validate_markdown(md_file, source_path=pdf_path, preservation_threshold=0.96)
    assert rep.status == "PASS", rep.to_dict()


def test_pdf_exclude_pages_and_phu_luc_khong_nap_metadata(tmp_path: Path) -> None:
    """L2.6: explicitly excluding scanned trailing appendix pages passes convert/validate and logs phu_luc_khong_nap."""
    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    pdf_path = tmp_path / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)

    # Page 1: clean body
    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Phạm vi điều chỉnh")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 104, "1. Nghị định này quy định chi tiết thi hành một số điều của Luật.")
    c.drawString(72, h - 126, "2. Các cơ quan, tổ chức, cá nhân có liên quan chịu trách nhiệm thực hiện.")
    c.showPage()

    # Page 2: blank/scanned appendix page (0 chars -> fails probe unless excluded)
    c.showPage()
    c.save()

    # Without exclude_pages, probe must FAIL can_ocr_hoac_loi_font
    probe_all = probe_pdf(pdf_path)
    assert probe_all["fail_code"] == "can_ocr_hoac_loi_font"
    assert probe_all["suspected_scan_pages"] == [2]

    meta = default_metadata()
    meta["exclude_pages"] = "2"
    meta["phu_luc_khong_nap"] = ["Phụ lục V (trang 2): Ảnh scan không có text layer"]
    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [meta]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    assert "phu_luc_khong_nap:" in md_text
    assert "Phụ lục V (trang 2): Ảnh scan không có text layer" in md_text

    rep = validate_markdown(md_file, source_path=pdf_path, exclude_pages="2")
    assert rep.failures == [], rep.to_dict()
    assert rep.metrics["excluded_pages"] == [2]
    assert rep.metrics["md_article_count"] == 1
    conv_warn = next(ch for ch in rep.checks if ch.name == "conversion_warnings")
    assert any(w["code"] == "excluded_pages" for w in conv_warn.details["warnings"])
