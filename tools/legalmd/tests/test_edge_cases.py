"""Unit & fixture tests covering every edge case required by L1a SPEC."""

from __future__ import annotations

import unicodedata
from pathlib import Path

from docx import Document
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls

from legalmd.clean import clean_blocks, find_forbidden_chars, normalize_unicode, so_hieu_to_slug
from legalmd.classify import BlockKind, classify_blocks
from legalmd.extract_docx import extract_docx
from legalmd.render_md import RenderConfig, render_markdown
from legalmd.tree import build_tree
from legalmd.validate import validate_markdown

from conftest import (
    W_NS,
    add_footnote_ref_to_paragraph,
    add_para,
    default_metadata,
    inject_footnotes_xml,
    inject_numbering_xml,
)


def _convert_doc_to_md(
    docx_path: Path,
    meta: dict | None = None,
    config: RenderConfig | None = None,
):
    extracted = extract_docx(docx_path)
    cleaned, dropped = clean_blocks(extracted.blocks, extracted.header_footer_texts)
    classified, cls_warnings = classify_blocks(cleaned)
    tree = build_tree(classified)
    md = render_markdown(tree, meta or default_metadata(), config=config)
    all_warnings = list(extracted.warnings) + list(cls_warnings)
    return md, extracted, classified, all_warnings, dropped


def test_so_hieu_slug_naming() -> None:
    assert so_hieu_to_slug("TEST/0000/NĐ-CP") == "TEST-0000-ND-CP"
    assert so_hieu_to_slug("TEST/2025/QH15") == "TEST-2025-QH15"
    assert so_hieu_to_slug("TEST/2024/TT-BGTVT") == "TEST-2024-TT-BGTVT"
    assert so_hieu_to_slug("TEST/2026/QĐ-TTg") == "TEST-2026-QD-TTg"


def test_body_order_interleaved_paragraphs_and_tables(tmp_path: Path) -> None:
    """Edge case: paragraphs and tables interleaved in body must keep exact document order."""
    p = tmp_path / "order.docx"
    doc = Document()
    add_para(doc, "Điều 1. Quy định về biểu mẫu", bold=True)
    add_para(doc, "1. Đoạn văn trước bảng số 1.")
    t1 = doc.add_table(rows=2, cols=2)
    t1.cell(0, 0).text = "Cột A"
    t1.cell(0, 1).text = "Cột B"
    t1.cell(1, 0).text = "Giá trị A1"
    t1.cell(1, 1).text = "Giá trị B1"
    add_para(doc, "2. Đoạn văn giữa hai bảng.")
    t2 = doc.add_table(rows=2, cols=2)
    t2.cell(0, 0).text = "Cột X"
    t2.cell(0, 1).text = "Cột Y"
    t2.cell(1, 0).text = "Giá trị X1"
    t2.cell(1, 1).text = "Giá trị Y1"
    add_para(doc, "3. Đoạn văn sau bảng số 2.")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    pos_p1 = md.index("1. Đoạn văn trước bảng số 1.")
    pos_t1 = md.index("| Cột A | Cột B |")
    pos_p2 = md.index("2. Đoạn văn giữa hai bảng.")
    pos_t2 = md.index("| Cột X | Cột Y |")
    pos_p3 = md.index("3. Đoạn văn sau bảng số 2.")
    assert pos_p1 < pos_t1 < pos_p2 < pos_t2 < pos_p3


def test_auto_numbering_resolution_and_override(tmp_path: Path) -> None:
    """Edge case: Word auto-numbering resolved from numbering.xml including lvlOverride/startOverride."""
    p = tmp_path / "autonum.docx"
    doc = Document()
    add_para(doc, "Điều 1. Các nội dung tự động đánh số", bold=True)
    add_para(doc, "Khoản thứ nhất do Word đánh số.", num_id=1, ilvl=0)
    add_para(doc, "Điểm đầu tiên dưới khoản 1.", num_id=1, ilvl=1)
    add_para(doc, "Điểm thứ hai dưới khoản 1.", num_id=1, ilvl=1)
    add_para(doc, "Khoản thứ hai do Word đánh số.", num_id=1, ilvl=0)
    add_para(doc, "Điểm đầu tiên dưới khoản 2 (phải reset về a).", num_id=1, ilvl=1)
    # List with startOverride = 3
    add_para(doc, "Điều 2. Danh sách có startOverride", bold=True)
    add_para(doc, "Mục bắt đầu từ 3 nhờ startOverride.", num_id=2, ilvl=0)
    add_para(doc, "Mục kế tiếp số 4.", num_id=2, ilvl=0)
    doc.save(str(p))

    numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W_NS}">
  <w:abstractNum w:abstractNumId="10">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
    <w:lvl w:ilvl="1">
      <w:start w:val="1"/>
      <w:numFmt w:val="lowerLetter"/>
      <w:lvlText w:val="%2)"/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1">
    <w:abstractNumId w:val="10"/>
  </w:num>
  <w:num w:numId="2">
    <w:abstractNumId w:val="10"/>
    <w:lvlOverride w:ilvl="0">
      <w:startOverride w:val="3"/>
    </w:lvlOverride>
  </w:num>
</w:numbering>"""
    inject_numbering_xml(p, numbering_xml)

    md, _, _, warnings, _ = _convert_doc_to_md(p)
    assert not [w for w in warnings if w.code == "unresolved_numbering"]
    assert "1. Khoản thứ nhất do Word đánh số." in md
    assert "a) Điểm đầu tiên dưới khoản 1." in md
    assert "b) Điểm thứ hai dưới khoản 1." in md
    assert "2. Khoản thứ hai do Word đánh số." in md
    assert "a) Điểm đầu tiên dưới khoản 2 (phải reset về a)." in md
    assert "3. Mục bắt đầu từ 3 nhờ startOverride." in md
    assert "4. Mục kế tiếp số 4." in md


def test_auto_numbering_unresolved_emits_warn_no_guess(tmp_path: Path) -> None:
    """Edge case: missing numId or unknown numFmt emits WARN with location and NEVER guesses."""
    p = tmp_path / "unresolved_num.docx"
    doc = Document()
    add_para(doc, "Điều 1. Kiểm tra đánh số lỗi", bold=True)
    add_para(doc, "Đoạn dùng numId không tồn tại.", num_id=999, ilvl=0)
    add_para(doc, "Đoạn dùng numFmt lạ không hỗ trợ.", num_id=5, ilvl=0)
    doc.save(str(p))

    numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W_NS}">
  <w:abstractNum w:abstractNumId="5">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="customUnknownFmt"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="5">
    <w:abstractNumId w:val="5"/>
  </w:num>
</w:numbering>"""
    inject_numbering_xml(p, numbering_xml)

    md, _, _, warnings, _ = _convert_doc_to_md(p)
    unresolved = [w for w in warnings if w.code == "unresolved_numbering"]
    assert len(unresolved) == 2
    assert "numId=999" in unresolved[0].message
    assert "paragraph[" in unresolved[0].location
    assert "customUnknownFmt" in unresolved[1].message
    # Must NOT have fabricated "1. Đoạn dùng numId không tồn tại."
    assert "\n1. Đoạn dùng numId không tồn tại." not in md
    assert "Đoạn dùng numId không tồn tại." in md


def test_unicode_cleaning_nfc_eth_nbsp_zw_soft_hyphen(tmp_path: Path) -> None:
    """Edge case: NFC normalization, Ð->Đ, ð->đ, NBSP, zero-width, soft hyphen, multi-space."""
    nfd_str = unicodedata.normalize("NFD", "Điều 1. Phạm vi điều chỉnh")
    dirty_body = "1. Luật \u00d0ường\u00a0\u00a0sắt\u200b và \u00f0ường\u00ad bộ   quy\u200c định\ufeff chi tiết."

    p = tmp_path / "unicode.docx"
    doc = Document()
    add_para(doc, nfd_str, bold=True)
    add_para(doc, dirty_body)
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert find_forbidden_chars(md) == []
    assert "1. Luật Đường sắt và đường bộ quy định chi tiết." in md
    assert "\u00d0" not in md
    assert "\u00f0" not in md
    assert "\u00a0" not in md
    assert "\u200b" not in md
    assert "\u00ad" not in md


def test_article_suffix_and_in_sentence_reference_distinction(tmp_path: Path) -> None:
    """Edge case: Điều 3a, 3đ recognized; in-sentence references like 'Điều 4 của Luật...' NOT headings."""
    p = tmp_path / "suffix_ref.docx"
    doc = Document()
    add_para(doc, "Điều 1. Quy định chung", bold=True)
    add_para(doc, "Điều 2 của Nghị định này quy định về đối tượng áp dụng.")
    add_para(doc, "Điều 2. Đối tượng áp dụng", bold=True)
    add_para(doc, "Điều 3.1 không áp dụng đối với dự án khẩn cấp.")
    add_para(doc, "Điều 3. Quản lý hạ tầng", bold=True)
    add_para(doc, "Nội dung quản lý hạ tầng đường sắt.")
    add_para(doc, "Điều 3a. Bổ sung cơ chế đặc thù", bold=True)
    add_para(doc, "Nội dung điều 3a bổ sung.")
    add_para(doc, "Điều 3đ. Quy định chuyển tiếp đặc biệt", bold=True)
    add_para(doc, "Điều 10 quy định trách nhiệm kiểm tra không phải tiêu đề điều.")
    add_para(doc, "Điều 4. Tổ chức thực hiện", bold=True)
    add_para(doc, "Các bộ, ngành chịu trách nhiệm thi hành.")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    h3_lines = [ln for ln in md.splitlines() if ln.startswith("### ")]
    assert h3_lines == [
        "### Điều 1. Quy định chung [TEST/0000/NĐ-CP]",
        "### Điều 2. Đối tượng áp dụng [TEST/0000/NĐ-CP]",
        "### Điều 3. Quản lý hạ tầng [TEST/0000/NĐ-CP]",
        "### Điều 3a. Bổ sung cơ chế đặc thù [TEST/0000/NĐ-CP]",
        "### Điều 3đ. Quy định chuyển tiếp đặc biệt [TEST/0000/NĐ-CP]",
        "### Điều 4. Tổ chức thực hiện [TEST/0000/NĐ-CP]",
    ]
    # Validate passes with 0 FAIL
    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p)
    assert report.status == "PASS", report.to_dict()


def test_chapters_and_sections_roman_and_arabic_and_two_line(tmp_path: Path) -> None:
    """Edge case: Chương/Mục with Roman & Arabic numerals and both 1-line & 2-line headings."""
    p = tmp_path / "chapters.docx"
    doc = Document()
    add_para(doc, "Chương I", bold=True, center=True)
    add_para(doc, "NHỮNG QUY ĐỊNH CHUNG", bold=True, center=True)
    add_para(doc, "Mục 1", bold=True, center=True)
    add_para(doc, "Phạm vi và đối tượng", bold=True, center=True)
    add_para(doc, "Điều 1. Phạm vi", bold=True)
    add_para(doc, "Nội dung điều 1.")
    add_para(doc, "Chương 2. QUẢN LÝ AN TOÀN", bold=True, center=True)
    add_para(doc, "Mục II. Quy chuẩn kỹ thuật", bold=True, center=True)
    add_para(doc, "Điều 2. Quy chuẩn", bold=True)
    add_para(doc, "Nội dung điều 2.")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "## Chương I. NHỮNG QUY ĐỊNH CHUNG" in md
    assert "## Chương I – Mục 1. Phạm vi và đối tượng" in md
    assert "Ngữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Mục 1 – Điều 1" in md
    assert "## Chương 2. QUẢN LÝ AN TOÀN" in md
    assert "## Chương 2 – Mục II. Quy chuẩn kỹ thuật" in md
    assert "Ngữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương 2 – Mục II – Điều 2" in md


def test_header_footer_repeated_lines_and_cong_bao_stripping(tmp_path: Path) -> None:
    """Edge case: strip section.header/footer, lines repeating >=3 times, page numbers, Công báo."""
    p = tmp_path / "hf_strip.docx"
    doc = Document()
    doc.sections[0].header.paragraphs[0].text = "HEADER CHẠY TRÊN ĐẦU TRANG"
    doc.sections[0].footer.paragraphs[0].text = "FOOTER CUỐI TRANG"

    add_para(doc, "Điều 1. Quy định thứ nhất", bold=True)
    add_para(doc, "HEADER CHẠY TRÊN ĐẦU TRANG")
    add_para(doc, "Nội dung hợp lệ của điều 1.")
    add_para(doc, "DÒNG LẶP LẠI BỐN LẦN")
    add_para(doc, "- 1 -")
    add_para(doc, "Trang 2/10")
    add_para(doc, "CÔNG BÁO/Số 45 + 46/Ngày 15-03-2026")
    add_para(doc, "DÒNG LẶP LẠI BỐN LẦN")
    add_para(doc, "Điều 2. Quy định thứ hai", bold=True)
    add_para(doc, "Nội dung hợp lệ của điều 2.")
    add_para(doc, "DÒNG LẶP LẠI BỐN LẦN")
    add_para(doc, "FOOTER CUỐI TRANG")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "HEADER CHẠY TRÊN ĐẦU TRANG" not in md
    assert "FOOTER CUỐI TRANG" not in md
    assert "DÒNG LẶP LẠI BỐN LẦN" not in md
    assert "- 1 -" not in md
    assert "Trang 2/10" not in md
    assert "CÔNG BÁO/Số 45" not in md
    assert "Nội dung hợp lệ của điều 1." in md
    assert "Nội dung hợp lệ của điều 2." in md


def test_preamble_grouped_under_can_cu_ban_hanh(tmp_path: Path) -> None:
    """Edge case: Quốc hiệu/tiêu ngữ stripped; Căn cứ lines grouped into '## Căn cứ ban hành'."""
    p = tmp_path / "preamble.docx"
    doc = Document()
    add_para(doc, "CHÍNH PHỦ", bold=True, center=True)
    add_para(doc, "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM", bold=True, center=True)
    add_para(doc, "Độc lập - Tự do - Hạnh phúc", bold=True, center=True)
    add_para(doc, "Số: TEST/0000/NĐ-CP", center=True)
    add_para(doc, "Hà Nội, ngày 15 tháng 3 năm 2026", italic=True)
    add_para(doc, "NGHỊ ĐỊNH", bold=True, center=True)
    add_para(doc, "Quy định chi tiết một số điều của Luật Đường sắt", bold=True, center=True)
    add_para(doc, "Căn cứ Luật Tổ chức Chính phủ ngày 19 tháng 6 năm 2015;")
    add_para(doc, "Căn cứ Luật Đường sắt ngày 16 tháng 6 năm 2017;")
    add_para(doc, "Theo đề nghị của Bộ trưởng Bộ Giao thông vận tải;")
    add_para(doc, "Điều 1. Phạm vi điều chỉnh", bold=True)
    add_para(doc, "Quy định chi tiết một số điều.")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM" not in md
    assert "Độc lập - Tự do - Hạnh phúc" not in md
    assert "## Căn cứ ban hành" in md
    assert "Căn cứ Luật Tổ chức Chính phủ ngày 19 tháng 6 năm 2015;" in md
    assert "Theo đề nghị của Bộ trưởng Bộ Giao thông vận tải;" in md


def test_tables_gfm_unmerge_and_repeat_values(tmp_path: Path) -> None:
    """Edge case: GFM table unmerges gridSpan & vMerge and repeats values cleanly."""
    p = tmp_path / "table_merge.docx"
    doc = Document()
    add_para(doc, "Điều 1. Bảng phân loại", bold=True)
    tbl = doc.add_table(rows=4, cols=3)
    tbl.cell(0, 0).text = "Nhóm"
    tbl.cell(0, 1).text = "Chỉ tiêu"
    tbl.cell(0, 2).text = "Mức chuẩn"
    # Vertical merge in col 0 across rows 1-2
    tbl.cell(1, 0).text = "Nhóm A"
    tbl.cell(1, 1).text = "Tải trọng"
    tbl.cell(1, 2).text = "20 tấn"
    tbl.cell(2, 0).merge(tbl.cell(1, 0))
    tbl.cell(2, 1).text = "Tốc độ"
    tbl.cell(2, 2).text = "160 km/h"
    # Horizontal merge in row 3 across cols 1-2
    tbl.cell(3, 0).text = "Nhóm B"
    tbl.cell(3, 1).text = "Theo thiết kế riêng"
    tbl.cell(3, 1).merge(tbl.cell(3, 2))
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "| Nhóm | Chỉ tiêu | Mức chuẩn |" in md
    assert "| Nhóm A | Tải trọng | 20 tấn |" in md
    assert "| Nhóm A | Tốc độ | 160 km/h |" in md
    assert "| Nhóm B | Theo thiết kế riêng | Theo thiết kế riêng |" in md
    assert "<table>" not in md


def test_tables_complex_nested_and_multilevel_header_html_fallback(tmp_path: Path) -> None:
    """Edge case: complex tables (multi-level merged header / nested table) fallback to <table> HTML with zero data loss."""
    p = tmp_path / "table_complex.docx"
    doc = Document()
    add_para(doc, "Điều 1. Bảng phức tạp", bold=True)

    # Complex Table 1: 2-row merged header
    t1 = doc.add_table(rows=3, cols=3)
    t1.cell(0, 0).text = "Tên tuyến"
    t1.cell(0, 1).text = "Giới hạn tốc độ"
    t1.cell(0, 1).merge(t1.cell(0, 2))
    t1.cell(0, 0).merge(t1.cell(1, 0))
    t1.cell(1, 1).text = "Khách"
    t1.cell(1, 2).text = "Hàng"
    t1.cell(2, 0).text = "Bắc Nam"
    t1.cell(2, 1).text = "120"
    t1.cell(2, 2).text = "80"

    # Complex Table 2: nested table inside cell
    t2 = doc.add_table(rows=2, cols=2)
    t2.cell(0, 0).text = "Mục"
    t2.cell(0, 1).text = "Chi tiết"
    t2.cell(1, 0).text = "Mục 1"
    nested_cell = t2.cell(1, 1)
    nested_cell.text = "Thông tin chính"
    nt = nested_cell.add_table(rows=1, cols=2)
    nt.cell(0, 0).text = "Con 1"
    nt.cell(0, 1).text = "Con 2"
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "<table>" in md
    assert 'colspan="2"' in md
    assert 'rowspan="2"' in md
    assert "Bắc Nam" in md
    assert "Con 1" in md and "Con 2" in md

    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p)
    assert report.metrics["md_table_count"] == 2
    assert report.metrics["docx_content_tables"] == 2
    assert report.status == "PASS", report.to_dict()


def test_tables_long_split_repeating_header(tmp_path: Path) -> None:
    """Edge case: long table splits into row chunks repeating the header row; logical table count stays 1."""
    p = tmp_path / "table_long.docx"
    doc = Document()
    add_para(doc, "Điều 1. Bảng dài", bold=True)
    tbl = doc.add_table(rows=36, cols=2)
    tbl.cell(0, 0).text = "STT"
    tbl.cell(0, 1).text = "Nội dung hạng mục"
    for r in range(1, 36):
        tbl.cell(r, 0).text = str(r)
        tbl.cell(r, 1).text = f"Hạng mục kiểm định số {r}"
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p, config=RenderConfig(max_table_rows=15))
    assert md.count("| STT | Nội dung hạng mục |") == 3  # 15 + 15 + 5 rows
    assert md.count("<!-- table-continuation -->") == 2

    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p)
    assert report.metrics["md_table_count"] == 1
    assert report.metrics["docx_content_tables"] == 1
    assert report.status == "PASS", report.to_dict()


def test_quote_mode_amendment_decree_no_fake_headings(tmp_path: Path) -> None:
    """Edge case: amendment decree quote_mode renders '>' blockquote with zero fake '###' headings inside."""
    p = tmp_path / "amendment.docx"
    doc = Document()
    add_para(doc, "Điều 1. Sửa đổi, bổ sung một số điều của Nghị định số 56/2018/NĐ-CP", bold=True)
    add_para(doc, "1. Sửa đổi, bổ sung Điều 5 như sau:")
    add_para(doc, "“Điều 5. Quy hoạch kết cấu hạ tầng đường sắt")
    add_para(doc, "1. Quy hoạch mạng lưới đường sắt thực hiện theo khái niệm “hạ tầng đồng bộ”.")
    add_para(doc, "2. Bộ Giao thông vận tải chủ trì lập quy hoạch.”")
    add_para(doc, "2. Sửa đổi điểm a khoản 1 Điều 8 như sau: \"a) Cơ quan quản lý cấp giấy phép trong 05 ngày làm việc.\"")
    add_para(doc, "Điều 2. Hiệu lực thi hành", bold=True)
    add_para(doc, "Nghị định này có hiệu lực từ ngày ký.")
    doc.save(str(p))

    md, _, _, warnings, _ = _convert_doc_to_md(
        p,
        meta=default_metadata(sua_doi_van_ban=["56/2018/NĐ-CP"]),
    )
    assert not [w for w in warnings if w.code == "unclosed_quote_mode"]
    h3_lines = [ln for ln in md.splitlines() if ln.startswith("### ")]
    assert len(h3_lines) == 2
    assert "> “Điều 5. Quy hoạch kết cấu hạ tầng đường sắt" in md
    assert '> "a) Cơ quan quản lý cấp giấy phép trong 05 ngày làm việc."' in md
    # Ensure NO heading inside blockquote
    assert not any(ln.startswith(">") and "###" in ln for ln in md.splitlines())

    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p)
    assert report.status == "PASS", report.to_dict()


def test_footnotes_ooxml_and_inline_placed_at_article_end(tmp_path: Path) -> None:
    """Edge case: OOXML footnotes.xml + inline 'Chú thích:' placed at end of corresponding Điều."""
    p = tmp_path / "footnotes.docx"
    doc = Document()
    add_para(doc, "Điều 1. Phạm vi áp dụng", bold=True)
    p1 = add_para(doc, "1. Điều này áp dụng cho tuyến đường sắt mới.")
    add_footnote_ref_to_paragraph(p1, 1)
    add_para(doc, "Chú thích: Chú thích bổ sung dạng văn bản inline.")
    add_para(doc, "2. Các tuyến hiện hữu thực hiện theo lộ trình.")
    add_para(doc, "Điều 2. Hiệu lực", bold=True)
    add_para(doc, "Có hiệu lực ngay.")
    doc.save(str(p))

    footnotes_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="{W_NS}">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:id="1">
    <w:p><w:r><w:t>Nội dung chú thích lấy từ footnotes.xml của Word.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>"""
    inject_footnotes_xml(p, footnotes_xml)

    md, _, _, _, _ = _convert_doc_to_md(p)
    pos_c2 = md.index("2. Các tuyến hiện hữu thực hiện theo lộ trình.")
    pos_fn1 = md.index("Chú thích: [1] Nội dung chú thích lấy từ footnotes.xml của Word.")
    pos_fn2 = md.index("Chú thích: Chú thích bổ sung dạng văn bản inline.")
    pos_d2 = md.index("### Điều 2. Hiệu lực")
    assert pos_c2 < pos_fn1 < pos_d2
    assert pos_c2 < pos_fn2 < pos_d2


def test_long_article_splits_into_khoan_and_diem(tmp_path: Path) -> None:
    """Edge case: Article exceeding max_tokens splits into #### Khoản and ##### Điểm with Ngữ cảnh."""
    p = tmp_path / "long_article.docx"
    doc = Document()
    add_para(doc, "Chương I. QUY ĐỊNH CHUNG", bold=True, center=True)
    add_para(doc, "Điều 1. Trách nhiệm chi tiết", bold=True)
    add_para(doc, "1. Trách nhiệm của tổ chức vận tải bao gồm các điểm sau đây:")
    add_para(doc, "a) " + ("Tổ chức vận hành tàu khách an toàn, đúng biểu đồ chạy tàu và bảo đảm tiêu chuẩn kỹ thuật. " * 6))
    add_para(doc, "b) " + ("Kiểm tra định kỳ đầu máy toa xe trước khi đưa vào khai thác thương mại trên toàn mạng lưới. " * 6))
    add_para(doc, "c) " + ("Báo cáo kịp thời mọi sự cố giao thông đường sắt cho cơ quan điều độ trung tâm. " * 2))
    add_para(doc, "d) " + ("Lưu trữ nhật ký chạy tàu điện tử tối thiểu năm năm theo quy định pháp luật. " * 2))
    add_para(doc, "đ) " + ("Thực hiện bảo hiểm bắt buộc trách nhiệm dân sự đối với hành khách đi tàu. " * 2))
    add_para(doc, "2. Trách nhiệm phối hợp của chính quyền địa phương trong bảo vệ hành lang đường sắt.")
    doc.save(str(p))

    # Set max_tokens=200 so Điều 1 splits into #### Khoản 1 & #### Khoản 2, and Khoản 1 splits into ##### Điểm a..đ
    md, _, _, _, _ = _convert_doc_to_md(p, config=RenderConfig(max_tokens=200, chars_per_token=3.5))
    assert "### Điều 1. Trách nhiệm chi tiết [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Điều 1" in md
    assert "#### Khoản 1 – Điều 1 [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Điều 1 – Khoản 1" in md
    assert "##### Điểm a – Khoản 1 – Điều 1 [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Điều 1 – Khoản 1 – Điểm a" in md
    assert "##### Điểm đ – Khoản 1 – Điều 1 [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Điều 1 – Khoản 1 – Điểm đ" in md
    assert "#### Khoản 2 – Điều 1 [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Chương I – Điều 1 – Khoản 2" in md
    # Original numbering preserved in body text
    assert "\n1. Trách nhiệm của tổ chức vận tải bao gồm các điểm sau đây:" in md
    assert "\nđ) Thực hiện bảo hiểm bắt buộc" in md

    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p, max_tokens=200)
    assert report.status == "PASS", report.to_dict()


def test_signature_stripped_but_appendix_preserved(tmp_path: Path) -> None:
    """Edge case: signature block stripped while PHỤ LỤC after signature is fully preserved."""
    p = tmp_path / "sig_appendix.docx"
    doc = Document()
    add_para(doc, "Điều 1. Hiệu lực thi hành", bold=True)
    add_para(doc, "Nghị định này có hiệu lực từ ngày ký.")
    add_para(doc, "Nơi nhận:")
    add_para(doc, "- Như Điều 1;")
    add_para(doc, "- Lưu: VT.")
    add_para(doc, "TM. CHÍNH PHỦ", bold=True, center=True)
    add_para(doc, "THỦ TƯỚNG", bold=True, center=True)
    add_para(doc, "(Đã ký)", italic=True, center=True)
    add_para(doc, "Nguyễn Văn B", bold=True, center=True)
    add_para(doc, "PHỤ LỤC I", bold=True, center=True)
    add_para(doc, "MẪU ĐƠN ĐỀ NGHỊ CẤP PHÉP", bold=True, center=True)
    add_para(doc, "Nội dung hướng dẫn kê khai mẫu đơn.")
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "Nơi nhận:" not in md
    assert "TM. CHÍNH PHỦ" not in md
    assert "Nguyễn Văn B" not in md
    assert "## PHỤ LỤC I. MẪU ĐƠN ĐỀ NGHỊ CẤP PHÉP" in md
    assert "### Phụ lục I [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Phụ lục I" in md
    assert "Nội dung hướng dẫn kê khai mẫu đơn." in md


def test_inline_bold_article_heading_with_body_same_paragraph(tmp_path: Path) -> None:
    """Edge case: bold 'Điều 1. Phạm vi.' followed by non-bold body text in the same paragraph."""
    p = tmp_path / "inline_body.docx"
    doc = Document()
    para = doc.add_paragraph()
    r1 = para.add_run("Điều 1. Phạm vi điều chỉnh.")
    r1.bold = True
    r2 = para.add_run(" Nghị định này quy định chi tiết việc quản lý an toàn chạy tàu.")
    r2.bold = False
    doc.save(str(p))

    md, _, _, _, _ = _convert_doc_to_md(p)
    assert "### Điều 1. Phạm vi điều chỉnh [TEST/0000/NĐ-CP]" in md
    assert "Nghị định này quy định chi tiết việc quản lý an toàn chạy tàu." in md
    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    report = validate_markdown(md_path, docx_path=p)
    assert report.status == "PASS", report.to_dict()


def test_bullet_auto_numbering_and_indent_never_code_block(tmp_path: Path) -> None:
    """Edge case: Word bullet auto-numbering normalizes to '- ' with indentation <= 2 spaces (never >=4)."""
    p = tmp_path / "bullets.docx"
    doc = Document()
    add_para(doc, "Điều 1. Hồ sơ đề nghị", bold=True)
    add_para(doc, "1. Thành phần hồ sơ gồm:")
    add_para(doc, "a) Giấy tờ pháp lý:")
    add_para(doc, "Bản sao giấy chứng nhận đăng ký doanh nghiệp;", num_id=3, ilvl=0)
    add_para(doc, "Bản thuyết minh năng lực kỹ thuật.", num_id=3, ilvl=0)
    doc.save(str(p))

    numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W_NS}">
  <w:abstractNum w:abstractNumId="3">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="bullet"/>
      <w:lvlText w:val="•"/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="3">
    <w:abstractNumId w:val="3"/>
  </w:num>
</w:numbering>"""
    inject_numbering_xml(p, numbering_xml)

    md, _, _, warnings, _ = _convert_doc_to_md(p)
    assert not warnings
    assert "  - Bản sao giấy chứng nhận đăng ký doanh nghiệp;" in md
    assert "  - Bản thuyết minh năng lực kỹ thuật." in md
    # Verify NO line in body starts with >=4 spaces (which would create Markdown code blocks)
    for ln in md.splitlines():
        assert not ln.startswith("    "), f"Unexpected >=4-space indent: {ln!r}"


def test_signature_stripping_ocr_case_and_after_last_article_only() -> None:
    """Regression (95/2025/QH15 + 135/2025/QH15):
    (a) ALL-CAPS OCR 'VAN PHONG QUOC HQI...' at document tail is stripped, while lowercase/mixed-case prose is ignored;
    (b) 'Văn phòng Quốc hội, Bộ, cơ quan ngang Bộ...' inside Điều 43 is preserved;
    (c) ALL-CAPS lines matching signature headers before the final Điều are never stripped; appendix 'Điều 1.' does not shield the main signature block.
    """
    from types import SimpleNamespace
    from legalmd.clean import is_signature_start_line

    # (a) Unit pattern checks: ALL-CAPS OCR matches, mixed-case / lowercase prose does NOT
    assert is_signature_start_line("VAN PHONG QUOC HQI xAc TH\\JC VAN BAN H{}P NHAT")
    assert is_signature_start_line("VĂN PHÒNG QUỐC HỘI")
    assert is_signature_start_line("XÁC THỰC VĂN BẢN HỢP NHẤT")
    assert is_signature_start_line("CHỦ TỊCH QUỐC HỘI")
    assert is_signature_start_line("Nơi nhận:")
    assert is_signature_start_line("(Đã ký)")

    assert not is_signature_start_line("Van phong Quoc hoi phoi hop voi cac bo")
    assert not is_signature_start_line(
        "Văn phòng Quốc hội, Bộ, cơ quan ngang Bộ, cơ quan thuộc Chính phủ, cơ quan"
    )
    assert not is_signature_start_line("Chủ tịch Quốc hội quyết định theo thẩm quyền.")
    assert not is_signature_start_line("Bộ trưởng Bộ Xây dựng quy định chi tiết.")

    def make_blocks(lines: list[str]) -> list[SimpleNamespace]:
        return [
            SimpleNamespace(block_type="paragraph", index=i, text=line)
            for i, line in enumerate(lines)
        ]

    # (a) Tail OCR signature block after final Điều 59 MUST be stripped (matches 95/2025/QH15)
    cleaned_a, dropped_a = clean_blocks(
        make_blocks(
            [
                "Điều 59. Quy định chuyển tiếp",
                "3. Nội dung chuyển tiếp cuối cùng.",
                "VAN PHONG QUOC HQI xAc TH\\JC VAN BAN H{}P NHAT",
                "S6: NBHN-VPQH",
                "Nlfi nhi•i .n: CHUNHIEM",
            ]
        )
    )
    texts_a = [b.text for b in cleaned_a]
    assert texts_a == [
        "Điều 59. Quy định chuyển tiếp",
        "3. Nội dung chuyển tiếp cuối cùng.",
    ]
    assert any(d["reason"] == "signature_block_start" for d in dropped_a)

    # (b) + (c) Mixed-case prose in Điều 43 AND ALL-CAPS signature-pattern line before final Điều MUST be kept;
    # real signature AFTER final Điều 44 MUST be stripped even if PHỤ LỤC I has nested "Điều 1."
    cleaned_bc, dropped_bc = clean_blocks(
        make_blocks(
            [
                "Căn cứ Hiến pháp nước Cộng hòa xã hội chủ nghĩa Việt Nam;",
                "Điều 43. Quy định chung về cấp giấy phép xây dựng",
                "Văn phòng Quốc hội, Bộ, cơ quan ngang Bộ, cơ quan thuộc Chính phủ, cơ quan",
                "CHỦ TỊCH QUỐC HỘI",
                "VĂN PHÒNG QUỐC HỘI",
                "Nơi nhận:",
                "Điều 44. Cấp giấy phép xây dựng",
                "1. Thẩm quyền cấp giấy phép xây dựng.",
                "CHỦ TỊCH QUỐC HỘI",
                "Nguyễn Văn A",
                "Nơi nhận:",
                "- Như trên;",
                "PHỤ LỤC I. MẪU BIỂU",
                "Điều 1. Mẫu quyết định phê duyệt",
            ]
        )
    )
    texts_bc = [b.text for b in cleaned_bc]
    assert texts_bc == [
        "Căn cứ Hiến pháp nước Cộng hòa xã hội chủ nghĩa Việt Nam;",
        "Điều 43. Quy định chung về cấp giấy phép xây dựng",
        "Văn phòng Quốc hội, Bộ, cơ quan ngang Bộ, cơ quan thuộc Chính phủ, cơ quan",
        "CHỦ TỊCH QUỐC HỘI",
        "VĂN PHÒNG QUỐC HỘI",
        "Nơi nhận:",
        "Điều 44. Cấp giấy phép xây dựng",
        "1. Thẩm quyền cấp giấy phép xây dựng.",
        "PHỤ LỤC I. MẪU BIỂU",
        "Điều 1. Mẫu quyết định phê duyệt",
    ]
    assert any(d["reason"] == "signature_block_start" for d in dropped_bc)


