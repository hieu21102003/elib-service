"""Minimal OOXML tests for real-world .docx durability (Step C)."""

from __future__ import annotations

from pathlib import Path

from docx import Document
from docx.oxml import parse_xml

from legalmd.clean import clean_blocks
from legalmd.classify import classify_blocks
from legalmd.extract_docx import extract_docx
from legalmd.render_md import render_markdown
from legalmd.tree import build_tree
from legalmd.validate import validate_markdown

from conftest import default_metadata

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
XML_DECLS = f'xmlns:w="{W_NS}" xmlns:mc="{MC_NS}" xmlns:r="{R_NS}"'


def _build_docx_from_body_xml(tmp_path: Path, name: str, body_inner_xml: str) -> Path:
    """Create a valid minimal .docx by appending raw OOXML elements directly into w:body."""
    doc = Document()
    wrapper = parse_xml(f"<root {XML_DECLS}>{body_inner_xml}</root>")
    body = doc.element.body
    # Insert before trailing w:sectPr so document stays valid OOXML
    sect_pr = body.find(f"{{{W_NS}}}sectPr")
    for child in list(wrapper):
        if sect_pr is not None:
            sect_pr.addprevious(child)
        else:
            body.append(child)
    out = tmp_path / name
    doc.save(str(out))
    return out


def _convert_xml_doc(docx_path: Path):
    extracted = extract_docx(docx_path)
    cleaned, _ = clean_blocks(extracted.blocks, extracted.header_footer_texts)
    classified, cls_warns = classify_blocks(cleaned)
    tree = build_tree(classified)
    md = render_markdown(tree, default_metadata())
    return md, extracted, list(extracted.warnings) + list(cls_warns)


def test_tracked_changes_ins_del_move_and_warn(tmp_path: Path) -> None:
    """C1: w:ins & w:moveTo kept; w:del/w:delText & w:moveFrom dropped; emits tracked_changes_detected WARN."""
    xml = """
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Điều 1. Sửa đổi có theo dõi</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">1. Áp dụng cho </w:t></w:r>
      <w:del w:id="1" w:author="A"><w:r><w:delText>tuyến cũ bị xóa</w:delText></w:r></w:del>
      <w:ins w:id="2" w:author="A"><w:r><w:t>tuyến mới bổ sung</w:t></w:r></w:ins>
      <w:r><w:t xml:space="preserve"> và </w:t></w:r>
      <w:moveFrom w:id="3" w:author="A"><w:r><w:t>đoạn gốc đã di chuyển</w:t></w:r></w:moveFrom>
      <w:moveTo w:id="4" w:author="A"><w:r><w:t>đoạn đích sau di chuyển</w:t></w:r></w:moveTo>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    """
    docx_path = _build_docx_from_body_xml(tmp_path, "tracked.docx", xml)
    md, _, warnings = _convert_xml_doc(docx_path)

    assert "1. Áp dụng cho tuyến mới bổ sung và đoạn đích sau di chuyển." in md
    assert "tuyến cũ bị xóa" not in md
    assert "đoạn gốc đã di chuyển" not in md
    tc_warns = [w for w in warnings if w.code == "tracked_changes_detected"]
    assert len(tc_warns) == 1
    assert "del" in tc_warns[0].message and "ins" in tc_warns[0].message
    assert "moveFrom" in tc_warns[0].message and "moveTo" in tc_warns[0].message


def test_vanish_hidden_text_dropped_and_txbx_warns(tmp_path: Path) -> None:
    """C2: w:vanish dropped (val='0' kept); w:txbxContent emits textbox_content WARN with location (no Fallback duplicate)."""
    xml = """
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Điều 1. Văn bản ẩn và hộp văn bản</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">1. Nội dung hiển thị </w:t></w:r>
      <w:r><w:rPr><w:vanish/></w:rPr><w:t>NỘI DUNG BỊ ẨN KHÔNG ĐƯỢC LẤY</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>vẫn hiện bình thường.</w:t></w:r>
      <w:r>
        <mc:AlternateContent>
          <mc:Choice Requires="wps">
            <w:drawing>
              <w:txbxContent>
                <w:p><w:r><w:t>Ghi chú trong textbox nổi</w:t></w:r></w:p>
              </w:txbxContent>
            </w:drawing>
          </mc:Choice>
          <mc:Fallback>
            <w:pict>
              <w:txbxContent>
                <w:p><w:r><w:t>Ghi chú trong textbox nổi</w:t></w:r></w:p>
              </w:txbxContent>
            </w:pict>
          </mc:Fallback>
        </mc:AlternateContent>
      </w:r>
    </w:p>
    """
    docx_path = _build_docx_from_body_xml(tmp_path, "vanish_txbx.docx", xml)
    md, _, warnings = _convert_xml_doc(docx_path)

    assert "1. Nội dung hiển thị vẫn hiện bình thường." in md
    assert "NỘI DUNG BỊ ẨN" not in md
    tb_warns = [w for w in warnings if w.code == "textbox_content"]
    # Choice/Fallback deduplicated to exactly 1 warning
    assert len(tb_warns) == 1
    assert tb_warns[0].location == "paragraph[1]"
    assert "Ghi chú trong textbox nổi" in tb_warns[0].snippet


def test_hyperlink_fldsimple_fldchar_smarttag_nested_sdt(tmp_path: Path) -> None:
    """C3: w:hyperlink, w:fldSimple, w:fldChar/instrText (display only), w:smartTag, nested w:sdt."""
    xml = """
    <w:sdt>
      <w:sdtContent>
        <w:sdt>
          <w:sdtContent>
            <w:p>
              <w:r><w:rPr><w:b/></w:rPr><w:t>Điều 1. Các thẻ inline và trường Word</w:t></w:r>
            </w:p>
          </w:sdtContent>
        </w:sdt>
      </w:sdtContent>
    </w:sdt>
    <w:p>
      <w:r><w:t xml:space="preserve">1. Xem </w:t></w:r>
      <w:hyperlink r:id="rId99">
        <w:r><w:t>Cổng thông tin</w:t></w:r>
      </w:hyperlink>
      <w:r><w:t xml:space="preserve">, tham chiếu </w:t></w:r>
      <w:fldSimple w:instr=" REF _Ref123 \\h ">
        <w:r><w:t>Điều 5</w:t></w:r>
      </w:fldSimple>
      <w:r><w:t xml:space="preserve">, mã </w:t></w:r>
      <w:r><w:fldChar w:fldCharType="begin"/></w:r>
      <w:r><w:instrText xml:space="preserve"> HYPERLINK "https://secret.code" \\l "bm" </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>Văn bản hợp nhất</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
      <w:r><w:t xml:space="preserve">, tổ chức </w:t></w:r>
      <w:smartTag w:uri="urn:test" w:element="org">
        <w:r><w:t>Cục Đường sắt</w:t></w:r>
      </w:smartTag>
      <w:r><w:t xml:space="preserve"> và </w:t></w:r>
      <w:sdt>
        <w:sdtContent>
          <w:sdt>
            <w:sdtContent>
              <w:r><w:t>nội dung SDT lồng</w:t></w:r>
            </w:sdtContent>
          </w:sdt>
        </w:sdtContent>
      </w:sdt>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    """
    docx_path = _build_docx_from_body_xml(tmp_path, "fields_sdt.docx", xml)
    md, _, warnings = _convert_xml_doc(docx_path)

    assert not warnings
    assert "### Điều 1. Các thẻ inline và trường Word [TEST/0000/NĐ-CP]" in md
    assert (
        "1. Xem Cổng thông tin, tham chiếu Điều 5, mã Văn bản hợp nhất, tổ chức Cục Đường sắt và nội dung SDT lồng."
        in md
    )
    assert "HYPERLINK" not in md
    assert "secret.code" not in md
    assert "_Ref123" not in md


def test_soft_break_splits_khoan_diem_plus_tab_and_nobreak_hyphen(tmp_path: Path) -> None:
    """C4: w:br splits subsequent Khoản/Điểm into separate lines; w:tab -> space; w:noBreakHyphen -> '-'."""
    xml = """
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Điều 1. Ngắt dòng mềm và ký tự đặc biệt</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>1.</w:t><w:tab/><w:t>Quy định theo Nghị định NĐ</w:t><w:noBreakHyphen/><w:t>CP</w:t><w:br/><w:t>về quản lý hạ tầng:</w:t><w:br/><w:t>a) Điểm thứ nhất;</w:t><w:br/><w:t>b) Điểm thứ hai.</w:t><w:br/><w:t>2. Khoản thứ hai sau ngắt dòng mềm.</w:t></w:r>
    </w:p>
    """
    docx_path = _build_docx_from_body_xml(tmp_path, "softbreak.docx", xml)
    md, _, warnings = _convert_xml_doc(docx_path)

    assert not warnings
    assert "\n1. Quy định theo Nghị định NĐ-CP về quản lý hạ tầng:\n" in md
    assert "\na) Điểm thứ nhất;\n" in md
    assert "\nb) Điểm thứ hai.\n" in md
    assert "\n2. Khoản thứ hai sau ngắt dòng mềm.\n" in md

    md_path = tmp_path / "TEST-0000-ND-CP.md"
    md_path.write_text(md, encoding="utf-8")
    rep = validate_markdown(md_path, docx_path=docx_path)
    assert rep.status == "PASS", rep.to_dict()


def test_comments_and_bookmarks_ignored(tmp_path: Path) -> None:
    """C5: w:commentRangeStart/End/Reference and w:bookmarkStart/End are ignored cleanly."""
    xml = """
    <w:p>
      <w:bookmarkStart w:id="0" w:name="_Toc12345"/>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Điều 1. Bỏ comment và bookmark</w:t></w:r>
      <w:bookmarkEnd w:id="0"/>
    </w:p>
    <w:p>
      <w:commentRangeStart w:id="10"/>
      <w:r><w:t>1. Nội dung chính của điều luật</w:t></w:r>
      <w:commentRangeEnd w:id="10"/>
      <w:r><w:commentReference w:id="10"/></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
    """
    docx_path = _build_docx_from_body_xml(tmp_path, "comments_bookmarks.docx", xml)
    md, _, warnings = _convert_xml_doc(docx_path)

    assert not warnings
    assert "### Điều 1. Bỏ comment và bookmark [TEST/0000/NĐ-CP]" in md
    assert "\n1. Nội dung chính của điều luật.\n" in md
    assert "_Toc12345" not in md
