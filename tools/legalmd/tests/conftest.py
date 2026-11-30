"""Shared test helpers for building realistic OOXML .docx fixtures."""

from __future__ import annotations

import zipfile
from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def default_metadata(so_hieu: str = "TEST/0000/NĐ-CP", **overrides: Any) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "so_hieu": so_hieu,
        "fixture": True,
        "loai_van_ban": "Nghị định",
        "ten_van_ban": "Văn bản kiểm thử tổng hợp về đường sắt",
        "co_quan_ban_hanh": "Cơ quan kiểm thử",
        "ngay_ban_hanh": "2026-01-01",
        "ngay_hieu_luc": "2026-01-01",
        "trang_thai": "con_hieu_luc",
        "sua_doi_van_ban": [],
        "nguon_url": "https://example.invalid/test-0000-nd-cp",
        "bi_danh": ["TEST 0000", "Fixture NĐ 0000"],
    }
    meta.update(overrides)
    return meta


def add_para(
    doc: Document,
    text: str,
    *,
    bold: bool = False,
    italic: bool = False,
    center: bool = False,
    style: str | None = None,
    num_id: int | None = None,
    ilvl: int = 0,
):
    p = doc.add_paragraph(style=style)
    if center:
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    if text:
        run = p.add_run(text)
        run.bold = bold
        run.italic = italic
    if num_id is not None:
        ppr = p._p.get_or_add_pPr()
        num_pr = OxmlElement("w:numPr")
        ilvl_el = OxmlElement("w:ilvl")
        ilvl_el.set(qn("w:val"), str(ilvl))
        nid_el = OxmlElement("w:numId")
        nid_el.set(qn("w:val"), str(num_id))
        num_pr.append(ilvl_el)
        num_pr.append(nid_el)
        ppr.append(num_pr)
    return p


def add_footnote_ref_to_paragraph(paragraph: Any, fn_id: int) -> None:
    """Append a <w:r><w:footnoteReference w:id="fn_id"/></w:r> to a paragraph."""
    r = parse_xml(
        f'<w:r {nsdecls("w")}><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr>'
        f'<w:footnoteReference w:id="{fn_id}"/></w:r>'
    )
    paragraph._p.append(r)


def inject_xml_part(
    docx_path: Path,
    part_path: str,
    xml_bytes: bytes,
    rel_type: str,
    content_type: str,
) -> None:
    """Inject a custom OOXML part (e.g., word/numbering.xml or word/footnotes.xml) into a saved .docx zip."""
    tmp_path = docx_path.with_suffix(".tmp.docx")
    part_rel_target = part_path.split("/", 1)[1] if part_path.startswith("word/") else part_path

    with zipfile.ZipFile(docx_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
        existing_names = set(zin.namelist())
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == part_path:
                continue
            if item.filename == "[Content_Types].xml":
                text = data.decode("utf-8")
                override = f'<Override PartName="/{part_path}" ContentType="{content_type}"/>'
                if f'PartName="/{part_path}"' not in text:
                    text = text.replace("</Types>", f"{override}</Types>")
                data = text.encode("utf-8")
            elif item.filename == "word/_rels/document.xml.rels":
                text = data.decode("utf-8")
                if f'Target="{part_rel_target}"' not in text:
                    rel_id = f"rIdCustom{abs(hash(part_path)) % 100000}"
                    rel_tag = (
                        f'<Relationship Id="{rel_id}" Type="{rel_type}" '
                        f'Target="{part_rel_target}"/>'
                    )
                    text = text.replace("</Relationships>", f"{rel_tag}</Relationships>")
                data = text.encode("utf-8")
            zout.writestr(item, data)

        zout.writestr(part_path, xml_bytes)
        # Ensure word/_rels/document.xml.rels existed
        assert "word/_rels/document.xml.rels" in existing_names

    tmp_path.replace(docx_path)


def inject_numbering_xml(docx_path: Path, numbering_xml: str) -> None:
    inject_xml_part(
        docx_path,
        part_path="word/numbering.xml",
        xml_bytes=numbering_xml.encode("utf-8"),
        rel_type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
        content_type="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
    )


def inject_footnotes_xml(docx_path: Path, footnotes_xml: str) -> None:
    inject_xml_part(
        docx_path,
        part_path="word/footnotes.xml",
        xml_bytes=footnotes_xml.encode("utf-8"),
        rel_type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
        content_type="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
    )


def build_synthetic_comprehensive_docx(output_path: Path) -> Path:
    """Build a realistic synthetic Vietnamese legal .docx exercising all pipeline features."""
    doc = Document()

    # Section header and footer (running text to be stripped)
    sec = doc.sections[0]
    sec.header.paragraphs[0].text = "NGHỊ ĐỊNH SỐ TEST/0000/NĐ-CP"
    sec.footer.paragraphs[0].text = "Trang 1/12"

    # 1. Top boilerplate header layout table (Quốc hiệu / Tiêu ngữ / Số)
    hdr_tbl = doc.add_table(rows=1, cols=2)
    hdr_tbl.cell(0, 0).text = "CƠ QUAN KIỂM THỬ\nSố: TEST/0000/NĐ-CP"
    hdr_tbl.cell(0, 1).text = (
        "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\n"
        "Độc lập - Tự do - Hạnh phúc\n"
        "Hà Nội, ngày 01 tháng 01 năm 2026"
    )

    # Top doc title lines (stripped because rendered from metadata into H1)
    add_para(doc, "NGHỊ ĐỊNH", bold=True, center=True)
    add_para(doc, "Văn bản kiểm thử tổng hợp về đường sắt", bold=True, center=True)
    add_para(doc, "--------", center=True)

    # 2. Preamble (Căn cứ ban hành) — with Unicode issues (Ð, NBSP, zero-width)
    add_para(doc, "Căn cứ Luật Tổ chức Chính phủ ngày 19 tháng 6 năm 2015;")
    add_para(doc, "Căn cứ Luật Ðường\u00a0sắt\u200b số 06/2017/QH14;")
    add_para(doc, "Theo đề nghị của Bộ trưởng Bộ Giao thông vận tải;")
    add_para(doc, "Chính phủ ban hành Nghị định quy định chi tiết một số điều của Luật Đường sắt.")

    # Running Công báo line (should be stripped)
    add_para(doc, "CÔNG BÁO/Số 123 + 124/Ngày 20-03-2026")

    # 3. Chapter I (Roman numeral, two-line heading)
    add_para(doc, "Chương I", bold=True, center=True)
    add_para(doc, "QUY ĐỊNH CHUNG", bold=True, center=True)

    # Điều 1 (with word footnote + in-sentence reference to Điều 2 and Điều 5)
    p_d1 = add_para(doc, "Điều 1. Phạm vi điều chỉnh", bold=True)
    p_d1_c1 = add_para(
        doc,
        "1. Nghị định này quy định chi tiết một số điều của Luật Đường sắt về kết cấu hạ tầng đường sắt và kinh doanh đường sắt.",
    )
    add_footnote_ref_to_paragraph(p_d1_c1, 1)
    add_para(
        doc,
        "2. Các quy định tại Điều 2 của Nghị định này được áp dụng thống nhất trên phạm vi toàn quốc; Điều 3.1 không làm thay đổi thẩm quyền quản lý nhà nước.",
    )
    add_para(doc, "- 2 -")  # Page number -> stripped

    # Điều 2 (with auto-numbering clauses via numbering.xml + đ) points)
    add_para(doc, "Điều 2. Đối tượng áp dụng và giải thích từ ngữ", bold=True)
    add_para(doc, "Nghị định này áp dụng đối với tổ chức, cá nhân có liên quan đến hoạt động đường sắt.", num_id=1, ilvl=0)
    add_para(doc, "Trong Nghị định này, các từ ngữ dưới đây được hiểu như sau:", num_id=1, ilvl=0)
    add_para(doc, "a) Đường sắt quốc gia là đường sắt phục vụ nhu cầu vận tải chung của cả nước;")
    add_para(doc, "b) Đường sắt đô thị là đường sắt phục vụ nhu cầu đi lại hàng ngày của hành khách ở đô thị;")
    add_para(doc, "c) Đường sắt chuyên dùng là đường sắt phục vụ nhu cầu vận tải riêng của tổ chức, cá nhân;")
    add_para(doc, "d) Ga đường sắt là nơi phương tiện giao thông đường sắt dừng, tránh, vượt, đón trả khách;")
    add_para(doc, "đ) Hành lang an toàn giao thông đường sắt là phần đất để bảo đảm an toàn công trình;")
    add_para(doc, "e) Kinh doanh kết cấu hạ tầng đường sắt là việc quản lý, bảo trì và khai thác hạ tầng.")

    # Repeated running line (3 times -> stripped)
    add_para(doc, "BẢN PHÁT HÀNH ĐIỆN TỬ CHÍNH THỨC")

    # 4. Chapter II with Mục 1 (Arabic) + Điều 3 + Điều 3a + GFM merged table
    add_para(doc, "Chương II. QUY HOẠCH VÀ ĐẦU TƯ PHÁT TRIỂN", bold=True, center=True)
    add_para(doc, "Mục 1. Quy hoạch mạng lưới đường sắt", bold=True, center=True)

    add_para(doc, "Điều 3. Nguyên tắc lập quy hoạch đường sắt", bold=True)
    add_para(doc, "1. Phù hợp với chiến lược phát triển kinh tế - xã hội và bảo đảm quốc phòng, an ninh.")
    add_para(doc, "2. Danh mục phân loại khổ đường sắt được quy định tại bảng dưới đây:")

    # Table 1: GFM table with merged cells (vertical merge in col 0)
    t1 = doc.add_table(rows=4, cols=3)
    t1.cell(0, 0).text = "Loại đường sắt"
    t1.cell(0, 1).text = "Khổ đường (mm)"
    t1.cell(0, 2).text = "Tốc độ thiết kế"
    t1.cell(1, 0).text = "Đường sắt quốc gia"
    t1.cell(1, 1).text = "1000"
    t1.cell(1, 2).text = "120 km/h"
    t1.cell(2, 0).merge(t1.cell(1, 0))  # vertical merge row 1-2 col 0
    t1.cell(2, 1).text = "1435"
    t1.cell(2, 2).text = "200 km/h"
    t1.cell(3, 0).text = "Đường sắt đô thị"
    t1.cell(3, 1).text = "1435"
    t1.cell(3, 2).text = "100 km/h"

    add_para(doc, "BẢN PHÁT HÀNH ĐIỆN TỬ CHÍNH THỨC")

    # Điều 3a (article suffix + quote_mode amendment!)
    add_para(doc, "Điều 3a. Sửa đổi, bổ sung một số quy định liên quan", bold=True)
    add_para(doc, "1. Sửa đổi, bổ sung Điều 10 của Nghị định số 56/2018/NĐ-CP như sau:")
    add_para(doc, "“Điều 10. Trách nhiệm bảo vệ kết cấu hạ tầng đường sắt")
    add_para(doc, "1. Ủy ban nhân dân các cấp có trách nhiệm tuyên truyền, phổ biến pháp luật về “an toàn đường sắt” tại địa phương.")
    add_para(doc, "2. Doanh nghiệp kinh doanh kết cấu hạ tầng đường sắt tổ chức tuần tra, kiểm tra thường xuyên.”")
    add_para(doc, "2. Bãi bỏ quy định về giấy phép phụ trợ không còn phù hợp.")

    # Điều 4 (Long article exceeding threshold when tested with low max_tokens, or genuinely > 1200 tokens!)
    add_para(doc, "Điều 4. Trách nhiệm quản lý, bảo trì và khai thác kết cấu hạ tầng đường sắt", bold=True)
    long_sentence_a = (
        "Doanh nghiệp quản lý tài sản kết cấu hạ tầng đường sắt có trách nhiệm tổ chức lập kế hoạch bảo trì định kỳ hàng năm, "
        "kiểm định chất lượng công trình cầu hầm đường sắt, theo dõi diễn biến địa chất công trình và cập nhật cơ sở dữ liệu quốc gia về hạ tầng giao thông đường sắt. "
    ) * 12
    long_sentence_b = (
        "Cơ quan quản lý nhà nước chuyên ngành đường sắt thực hiện kiểm tra, thanh tra việc chấp hành quy chuẩn kỹ thuật quốc gia, "
        "tiêu chuẩn bảo trì, định mức kinh tế kỹ thuật và hướng dẫn các địa phương phối hợp xử lý điểm giao cắt đồng mức giữa đường bộ và đường sắt. "
    ) * 12
    add_para(doc, f"1. Trách nhiệm của doanh nghiệp kinh doanh kết cấu hạ tầng đường sắt: {long_sentence_a.strip()}")
    add_para(doc, f"2. Trách nhiệm của cơ quan quản lý nhà nước và tổ chức liên quan: {long_sentence_b.strip()}")

    add_para(doc, "BẢN PHÁT HÀNH ĐIỆN TỬ CHÍNH THỨC")

    # Điều 5 (Effectivity + complex table with multi-level merged header)
    add_para(doc, "Điều 5. Hiệu lực thi hành và tiêu chuẩn kỹ thuật", bold=True)
    add_para(doc, "1. Nghị định này có hiệu lực thi hành kể từ ngày 01 tháng 5 năm 2026.")
    add_para(doc, "2. Bảng tổng hợp thông số kỹ thuật tối thiểu áp dụng cho các tuyến xây dựng mới:")

    # Table 2: Complex table with 2-row merged header -> HTML <table> fallback
    t2 = doc.add_table(rows=4, cols=3)
    t2.cell(0, 0).text = "Hạng mục"
    t2.cell(0, 1).text = "Thông số kỹ thuật"
    t2.cell(0, 1).merge(t2.cell(0, 2))
    t2.cell(0, 0).merge(t2.cell(1, 0))
    t2.cell(1, 1).text = "Tối thiểu"
    t2.cell(1, 2).text = "Tối đa"
    t2.cell(2, 0).text = "Bán kính đường cong (m)"
    t2.cell(2, 1).text = "300"
    t2.cell(2, 2).text = "4000"
    t2.cell(3, 0).text = "Độ dốc dọc (‰)"
    t2.cell(3, 1).text = "0"
    t2.cell(3, 2).text = "15"
    # Mark first 2 rows as tblHeader
    for r_i in (0, 1):
        tr_pr = t2.rows[r_i]._tr.get_or_add_trPr()
        tr_pr.append(OxmlElement("w:tblHeader"))

    # 5. Signature boilerplate table (should be stripped)
    sig_tbl = doc.add_table(rows=1, cols=2)
    sig_tbl.cell(0, 0).text = "Nơi nhận:\n- Ban Bí thư Trung ương Đảng;\n- Thủ tướng, các Phó Thủ tướng Chính phủ;\n- Lưu: VT, CN."
    sig_tbl.cell(0, 1).text = "TM. CHÍNH PHỦ\nTHỦ TƯỚNG\n(Đã ký)\nNguyễn Văn A"

    # 6. Appendix AFTER signature block (MUST be preserved!)
    add_para(doc, "PHỤ LỤC I", bold=True, center=True)
    add_para(doc, "DANH MỤC TUYẾN ĐƯỜNG SẮT QUỐC GIA", bold=True, center=True)
    add_para(doc, "Danh mục này áp dụng đối với các tuyến đường sắt đang khai thác.")

    # Table 3 inside Appendix
    t3 = doc.add_table(rows=3, cols=2)
    t3.cell(0, 0).text = "STT"
    t3.cell(0, 1).text = "Tên tuyến"
    t3.cell(1, 0).text = "1"
    t3.cell(1, 1).text = "Hà Nội - Thành phố Hồ Chí Minh"
    t3.cell(2, 0).text = "2"
    t3.cell(2, 1).text = "Hà Nội - Lào Cai"

    output_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(output_path))

    # Inject numbering.xml for Điều 2 auto-numbered clauses
    numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W_NS}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1">
    <w:abstractNumId w:val="0"/>
  </w:num>
</w:numbering>"""
    inject_numbering_xml(output_path, numbering_xml)

    # Inject footnotes.xml for Điều 1 footnote
    footnotes_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="{W_NS}">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>
  <w:footnote w:id="1">
    <w:p><w:r><w:t>Được áp dụng đồng bộ với các quy chuẩn kỹ thuật quốc gia hiện hành về đường sắt.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>"""
    inject_footnotes_xml(output_path, footnotes_xml)

    return output_path
