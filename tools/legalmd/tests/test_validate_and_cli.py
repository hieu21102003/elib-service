"""Tests for validate.py rules and end-to-end CLI (convert, validate, review)."""

from __future__ import annotations

import json
from pathlib import Path

import yaml

from legalmd.cli import main as cli_main
from legalmd.validate import validate_markdown

from conftest import build_synthetic_comprehensive_docx, default_metadata


def _write_md(tmp_path: Path, content: str, name: str = "TEST-0000-ND-CP.md") -> Path:
    p = tmp_path / name
    p.write_text(content, encoding="utf-8")
    return p


VALID_MINIMAL_MD = """---
so_hieu: "TEST/0000/NĐ-CP"
loai_van_ban: "Nghị định"
ten_van_ban: "Quy định chi tiết"
ngay_ban_hanh: "2026-03-15"
trang_thai: "con_hieu_luc"
---

# Nghị định TEST/0000/NĐ-CP — Quy định chi tiết

### Điều 1. Phạm vi [TEST/0000/NĐ-CP]
Ngữ cảnh: Nghị định TEST/0000/NĐ-CP – Điều 1

1. Khoản một:

a) Điểm a;

b) Điểm b;

c) Điểm c;

d) Điểm d;

đ) Điểm đ;

e) Điểm e.

2. Khoản hai.
"""


def test_validate_catches_invalid_frontmatter(tmp_path: Path) -> None:
    bad_md = VALID_MINIMAL_MD.replace('trang_thai: "con_hieu_luc"', 'trang_thai: "khong_hop_le"')
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "frontmatter_schema" for f in report.failures)


def test_validate_catches_missing_heading_suffix_and_context(tmp_path: Path) -> None:
    bad_md = VALID_MINIMAL_MD.replace(
        "### Điều 1. Phạm vi [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Điều 1",
        "### Điều 1. Phạm vi\nKhông phải dòng ngữ cảnh",
    )
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "heading_suffix_and_context" for f in report.failures)


def test_validate_catches_duplicate_and_non_sequential_articles(tmp_path: Path) -> None:
    bad_md = (
        VALID_MINIMAL_MD
        + "\n### Điều 3. Nhảy cóc [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Điều 3\n\nNội dung.\n"
        + "\n### Điều 3. Trùng số [TEST/0000/NĐ-CP]\nNgữ cảnh: Nghị định TEST/0000/NĐ-CP – Điều 3\n\nNội dung.\n"
    )
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "article_sequence" for f in report.failures)


def test_validate_catches_clause_not_starting_at_1(tmp_path: Path) -> None:
    bad_md = VALID_MINIMAL_MD.replace("1. Khoản một:", "2. Khoản hai sai đầu:").replace("2. Khoản hai.", "3. Khoản ba.")
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "clause_sequence" for f in report.failures)


def test_validate_catches_point_sequence_error_and_skipped_d_stroke_warn(tmp_path: Path) -> None:
    # Skipping đ) between d) and e) -> WARN
    warn_md = VALID_MINIMAL_MD.replace("\nđ) Điểm đ;\n", "\n")
    p1 = _write_md(tmp_path, warn_md, "warn.md")
    rep1 = validate_markdown(p1)
    assert any(w["name"] == "point_sequence" for w in rep1.warnings)
    assert not any(f["name"] == "point_sequence" for f in rep1.failures)

    # Skipping b) between a) and c) -> FAIL
    fail_md = VALID_MINIMAL_MD.replace("\nb) Điểm b;\n", "\n")
    p2 = _write_md(tmp_path, fail_md, "fail.md")
    rep2 = validate_markdown(p2)
    assert any(f["name"] == "point_sequence" for f in rep2.failures)


def test_validate_catches_forbidden_unicode_chars(tmp_path: Path) -> None:
    bad_md = VALID_MINIMAL_MD.replace("Khoản hai.", "Khoản\u00a0hai Ðường sắt.")
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "unicode_cleanliness" for f in report.failures)


def test_validate_catches_heading_in_blockquote_and_unclosed_quote(tmp_path: Path) -> None:
    bad_md = (
        VALID_MINIMAL_MD
        + '\n> “Điều 9. Trích dẫn chưa đóng\n>\n> ### Điều 9. Heading giả bên trong quote\n'
    )
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "quote_mode_integrity" for f in report.failures)


def test_validate_warns_on_oversized_unsplit_article(tmp_path: Path) -> None:
    huge_body = "Nội dung dài không có khoản đánh số để tách. " * 200
    long_md = VALID_MINIMAL_MD.replace("1. Khoản một:", huge_body).replace("2. Khoản hai.", "")
    p = _write_md(tmp_path, long_md)
    report = validate_markdown(p, max_tokens=200)
    assert any(w["name"] == "token_distribution" for w in report.warnings)


def test_validate_catches_content_loss_below_99_percent(tmp_path: Path) -> None:
    docx_path = build_synthetic_comprehensive_docx(tmp_path / "TEST-0000-ND-CP.docx")
    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    original = md_file.read_text(encoding="utf-8")
    # Deliberately drop a large chunk of text from Điều 4
    damaged = original.replace("kiểm định chất lượng công trình cầu hầm đường sắt, ", "")
    md_file.write_text(damaged, encoding="utf-8")
    report = validate_markdown(md_file, docx_path=docx_path)
    assert report.status == "FAIL"
    assert any(f["name"] == "content_preservation" for f in report.failures)
    assert report.metrics["content_preservation"]["recall"] < 0.99


def test_validate_catches_unclosed_quote_mode_from_docx(tmp_path: Path) -> None:
    from docx import Document
    from conftest import add_para

    docx_path = tmp_path / "TEST-0000-ND-CP.docx"
    doc = Document()
    add_para(doc, "Điều 1. Sửa đổi quy định", bold=True)
    add_para(doc, "1. Sửa đổi Điều 5 như sau:")
    add_para(doc, "“Điều 5. Nội dung trích dẫn bị thiếu dấu ngoặc kép đóng ở cuối.")
    doc.save(str(docx_path))

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    report = validate_markdown(md_file, docx_path=docx_path)
    assert report.status == "FAIL"
    assert any(f["name"] == "quote_mode_integrity" for f in report.failures)


def test_cli_end_to_end_convert_validate_review(tmp_path: Path) -> None:
    """End-to-end CLI test on comprehensive synthetic Vietnamese legal .docx."""
    raw_dir = tmp_path / "raw"
    norm_dir = tmp_path / "normalized"
    report_dir = tmp_path / "reports"
    meta_path = tmp_path / "documents.yaml"

    docx_path = build_synthetic_comprehensive_docx(raw_dir / "TEST-0000-ND-CP.docx")
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )

    # 1. legalmd convert
    rc_conv = cli_main(
        [
            "convert",
            str(docx_path),
            "--meta",
            str(meta_path),
            "--out",
            str(norm_dir),
        ]
    )
    assert rc_conv == 0
    out_md = norm_dir / "TEST-0000-ND-CP.md"
    assert out_md.exists()

    md_text = out_md.read_text(encoding="utf-8")
    # Spot check SPEC compliance including fixture: true isolation
    assert "so_hieu: TEST/0000/NĐ-CP" in md_text
    assert "fixture: true" in md_text
    assert "## Căn cứ ban hành" in md_text
    assert "## Chương I. QUY ĐỊNH CHUNG" in md_text
    assert "## Chương II – Mục 1. Quy hoạch mạng lưới đường sắt" in md_text
    assert "### Điều 3a. Sửa đổi, bổ sung một số quy định liên quan [TEST/0000/NĐ-CP]" in md_text
    # Điều 4 is > 1200 tokens so it must split into #### Khoản 1 & #### Khoản 2
    assert "#### Khoản 1 – Điều 4 [TEST/0000/NĐ-CP]" in md_text
    assert "#### Khoản 2 – Điều 4 [TEST/0000/NĐ-CP]" in md_text
    # Footnote at end of Điều 1
    assert "Chú thích: [1] Được áp dụng đồng bộ" in md_text
    # Appendix after signature preserved
    assert "## PHỤ LỤC I. DANH MỤC TUYẾN ĐƯỜNG SẮT QUỐC GIA" in md_text
    assert "### Phụ lục I [TEST/0000/NĐ-CP]" in md_text
    assert "TM. CHÍNH PHỦ" not in md_text

    # 2. legalmd validate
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
    json_report_path = report_dir / "TEST-0000-ND-CP.json"
    assert json_report_path.exists()
    rep = json.loads(json_report_path.read_text(encoding="utf-8"))
    assert rep["status"] == "PASS", rep
    assert rep["metrics"]["md_article_count"] == 6
    assert rep["metrics"]["docx_article_count"] == 6
    assert rep["metrics"]["md_table_count"] == 3
    assert rep["metrics"]["docx_content_tables"] == 3
    assert rep["metrics"]["docx_boilerplate_tables"] == 2
    assert rep["metrics"]["content_preservation"]["min_ratio"] >= 0.99

    # 3. legalmd review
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
    assert "TEST/0000/NĐ-CP" in review_html
    assert "Điều 3a" in review_html
    assert "Bảng #1" in review_html
    assert "Bảng #2" in review_html
    assert "Bảng #3" in review_html


def test_khoan_numbers_preserved_auto_manual_quote_and_h4(tmp_path: Path) -> None:
    """Step B regression: auto-numbered & manual Khoản keep literal '1. ', '2. ' including in blockquote and under ####."""
    from docx import Document
    from conftest import W_NS, add_para, inject_numbering_xml

    docx_path = tmp_path / "TEST-0000-ND-CP.docx"
    doc = Document()

    # Điều 1: auto-numbered Khoản 1, 2
    add_para(doc, "Điều 1. Khoản đánh số tự động", bold=True)
    add_para(doc, "Khoản thứ nhất auto-numbering.", num_id=1, ilvl=0)
    add_para(doc, "Khoản thứ hai auto-numbering.", num_id=1, ilvl=0)

    # Điều 2: manual Khoản + quote_mode with BOTH manual and auto-numbered Khoản inside blockquote
    add_para(doc, "Điều 2. Khoản gõ tay và quote_mode", bold=True)
    add_para(doc, "1. Sửa đổi Điều 9 như sau:")
    add_para(doc, "“Điều 9. Trích dẫn sửa đổi")
    add_para(doc, "Khoản một trong trích dẫn (auto-numbering).", num_id=2, ilvl=0)
    add_para(doc, "Khoản hai trong trích dẫn (auto-numbering).”", num_id=2, ilvl=0)
    add_para(doc, "2. Khoản hai gõ tay ngoài trích dẫn.")

    # Điều 3: long Article split into #### Khoản 1 & #### Khoản 2 (must still keep literal '1. ', '2. '!)
    add_para(doc, "Điều 3. Điều dài tách theo Khoản", bold=True)
    add_para(doc, "1. " + ("Nội dung dài khoản một cần tách thành tiểu mục riêng biệt. " * 10))
    add_para(doc, "2. " + ("Nội dung dài khoản hai cần tách thành tiểu mục riêng biệt. " * 10))
    doc.save(str(docx_path))

    numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W_NS}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>"""
    inject_numbering_xml(docx_path, numbering_xml)

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(
        ["convert", str(docx_path), "--meta", str(meta_path), "--out", str(out_dir), "--max-tokens", "250"]
    ) == 0

    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Verify literal "1. ", "2. " in auto-numbered Điều 1
    assert "\n1. Khoản thứ nhất auto-numbering." in md_text
    assert "\n2. Khoản thứ hai auto-numbering." in md_text
    # Verify literal "> 1. ", "> 2. " inside blockquote (quote_mode)
    assert "\n> 1. Khoản một trong trích dẫn (auto-numbering)." in md_text
    assert "\n> 2. Khoản hai trong trích dẫn (auto-numbering).”" in md_text
    # Verify literal "1. ", "2. " under #### headings in split Điều 3
    assert "#### Khoản 1 – Điều 3 [TEST/0000/NĐ-CP]" in md_text
    assert "#### Khoản 2 – Điều 3 [TEST/0000/NĐ-CP]" in md_text
    assert "\n1. Nội dung dài khoản một" in md_text
    assert "\n2. Nội dung dài khoản hai" in md_text

    # Validate passes including khoan_numbers_preserved
    rep = validate_markdown(md_file, docx_path=docx_path, max_tokens=250)
    assert rep.status == "PASS", rep.to_dict()
    khoan_chk = next(c for c in rep.checks if c.name == "khoan_numbers_preserved")
    assert khoan_chk.level == "PASS"
    assert khoan_chk.details["total_direct_khoan"] == 6
    assert khoan_chk.details["total_quoted_khoan"] == 2

    # Tamper: strip "2. " from Điều 1 -> khoan_numbers_preserved MUST FAIL
    tampered = md_text.replace("\n2. Khoản thứ hai auto-numbering.", "\nKhoản thứ hai auto-numbering.")
    md_file.write_text(tampered, encoding="utf-8")
    rep_fail = validate_markdown(md_file, docx_path=docx_path, max_tokens=250)
    assert rep_fail.status == "FAIL"
    assert any(f["name"] == "khoan_numbers_preserved" for f in rep_fail.failures)


def test_allowed_article_gaps_and_repealed_article(tmp_path: Path) -> None:
    """Step D: allowed_article_gaps allows declared gaps (reported explicitly), rejects undeclared gaps, keeps Điều N. (được bãi bỏ)."""
    from docx import Document
    from conftest import add_para

    docx_path = tmp_path / "TEST-0000-ND-CP.docx"
    doc = Document()
    add_para(doc, "Điều 1. Quy định chung", bold=True)
    add_para(doc, "Nội dung điều 1.")
    add_para(doc, "Điều 2. (được bãi bỏ)", bold=True)
    # Deliberate gap: Điều 3 is missing, jumps from Điều 2 to Điều 4
    add_para(doc, "Điều 4. Tổ chức thực hiện", bold=True)
    add_para(doc, "Nội dung điều 4.")
    doc.save(str(docx_path))

    # 1. Without allowed_article_gaps -> article_sequence MUST FAIL
    meta_no_gap = tmp_path / "meta_no_gap.yaml"
    meta_no_gap.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta_no_gap), "--out", str(out_dir)]) == 0
    md_file = out_dir / "TEST-0000-ND-CP.md"
    md_text = md_file.read_text(encoding="utf-8")

    # Điều 2. (được bãi bỏ) MUST be kept as valid H3
    assert "### Điều 2. (được bãi bỏ) [TEST/0000/NĐ-CP]" in md_text

    rep_fail = validate_markdown(md_file, docx_path=docx_path)
    assert rep_fail.status == "FAIL"
    assert any(f["name"] == "article_sequence" for f in rep_fail.failures)

    # 2. With allowed_article_gaps: ["3"] -> PASS and report explicitly lists skipped ["3"]
    meta_with_gap = tmp_path / "meta_with_gap.yaml"
    meta_with_gap.write_text(
        yaml.safe_dump(
            {"documents": [default_metadata(allowed_article_gaps=["3"])]},
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    report_dir = tmp_path / "reports"
    rc_val = cli_main(
        [
            "validate",
            str(out_dir),
            "--raw-dir",
            str(tmp_path),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_with_gap),
        ]
    )
    assert rc_val == 0
    rep_json = json.loads((report_dir / "TEST-0000-ND-CP.json").read_text(encoding="utf-8"))
    assert rep_json["status"] == "PASS", rep_json
    assert rep_json["metrics"]["allowed_article_gaps_applied"][0]["skipped_articles"] == ["3"]
    art_chk = next(c for c in rep_json["checks"] if c["name"] == "article_sequence")
    assert art_chk["details"]["allowed_gaps_applied"][0]["skipped_articles"] == ["3"]
    assert "3" in art_chk["message"]

    # 3. Extra unallowed gap (jump to Điều 6, missing 5) -> MUST still FAIL even when "3" is allowed
    md_extra_gap = (
        md_text
        + "\n### Điều 6. Nhảy chưa cho phép [TEST/0000/NĐ-CP]\n"
        + "Ngữ cảnh: Nghị định TEST/0000/NĐ-CP – Điều 6\n\nNội dung.\n"
    )
    md_file.write_text(md_extra_gap, encoding="utf-8")
    rep_fail2 = validate_markdown(md_file, allowed_article_gaps=["3"])
    assert rep_fail2.status == "FAIL"
    art_fail = next(f for f in rep_fail2.failures if f["name"] == "article_sequence")
    assert art_fail["details"]["allowed_gaps_applied"][0]["skipped_articles"] == ["3"]
    assert art_fail["details"]["errors"][0]["unallowed_missing"] == ["5"]


def test_ten_ngan_in_frontmatter_h1_and_ngu_canh(tmp_path: Path) -> None:
    """L1d-LITE B: ten_ngan appears in frontmatter, H1, and Ngữ cảnh; falls back to loai_van_ban when absent."""
    from docx import Document
    from conftest import add_para

    docx_path = tmp_path / "TEST-0000-QH15.docx"
    doc = Document()
    add_para(doc, "Chương I", bold=True, center=True)
    add_para(doc, "QUY ĐỊNH CHUNG", bold=True, center=True)
    add_para(doc, "Mục 1. Phạm vi", bold=True, center=True)
    add_para(doc, "Điều 1. Phạm vi điều chỉnh", bold=True)
    add_para(doc, "1. Luật này quy định về hoạt động đường sắt.")
    add_para(doc, "PHỤ LỤC I", bold=True, center=True)
    add_para(doc, "DANH MỤC", bold=True, center=True)
    add_para(doc, "Nội dung phụ lục.")
    doc.save(str(docx_path))

    # Case 1: ten_ngan == ten_van_ban ("Luật Đường sắt")
    meta1 = tmp_path / "meta1.yaml"
    meta1.write_text(
        yaml.safe_dump(
            {
                "documents": [
                    default_metadata(
                        so_hieu="TEST/0000/QH15",
                        loai_van_ban="Luật",
                        ten_van_ban="Luật Đường sắt",
                        ten_ngan="Luật Đường sắt",
                    )
                ]
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    out1 = tmp_path / "out1"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta1), "--out", str(out1)]) == 0
    md1_file = out1 / "TEST-0000-QH15.md"
    md1 = md1_file.read_text(encoding="utf-8")
    assert "ten_ngan: Luật Đường sắt" in md1
    assert "\n# Luật Đường sắt TEST/0000/QH15\n" in md1
    assert "Ngữ cảnh: Luật Đường sắt TEST/0000/QH15 – Chương I – Mục 1 – Điều 1" in md1
    assert "Ngữ cảnh: Luật Đường sắt TEST/0000/QH15 – Phụ lục I" in md1
    assert validate_markdown(md1_file, source_path=docx_path).status == "PASS"

    # Case 2: ten_ngan distinct from ten_van_ban (e.g. Nghị định with custom short name)
    meta2 = tmp_path / "meta2.yaml"
    meta2.write_text(
        yaml.safe_dump(
            {
                "documents": [
                    default_metadata(
                        so_hieu="TEST/0000/QH15",
                        loai_van_ban="Nghị định",
                        ten_van_ban="Quy định chi tiết một số điều của Luật Đường sắt",
                        ten_ngan="Nghị định hướng dẫn Luật Đường sắt",
                    )
                ]
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    out2 = tmp_path / "out2"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta2), "--out", str(out2)]) == 0
    md2 = (out2 / "TEST-0000-QH15.md").read_text(encoding="utf-8")
    assert "# Nghị định hướng dẫn Luật Đường sắt TEST/0000/QH15 — Quy định chi tiết một số điều của Luật Đường sắt" in md2
    assert "Ngữ cảnh: Nghị định hướng dẫn Luật Đường sắt TEST/0000/QH15 – Chương I – Mục 1 – Điều 1" in md2

    # Case 3: no ten_ngan -> fallback to loai_van_ban
    meta3 = tmp_path / "meta3.yaml"
    meta3.write_text(
        yaml.safe_dump(
            {
                "documents": [
                    default_metadata(
                        so_hieu="TEST/0000/QH15",
                        loai_van_ban="Luật",
                        ten_van_ban="Luật Đường sắt",
                    )
                ]
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    out3 = tmp_path / "out3"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta3), "--out", str(out3)]) == 0
    md3 = (out3 / "TEST-0000-QH15.md").read_text(encoding="utf-8")
    assert "ten_ngan:" not in md3
    assert "# Luật TEST/0000/QH15 — Luật Đường sắt" in md3
    assert "Ngữ cảnh: Luật TEST/0000/QH15 – Chương I – Mục 1 – Điều 1" in md3


def test_promote_normal_pass_and_reject_on_fail(tmp_path: Path, capsys) -> None:
    """L1d-LITE C: normal promote copies 0-FAIL draft to data/normalized/ and rejects draft with any FAIL."""
    raw_dir = tmp_path / "raw"
    draft_dir = tmp_path / "draft"
    norm_dir = tmp_path / "normalized"
    report_dir = tmp_path / "reports"
    meta_path = tmp_path / "documents.yaml"

    docx_path = build_synthetic_comprehensive_docx(raw_dir / "TEST-0000-ND-CP.docx")
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    assert cli_main(["convert", str(docx_path), "--meta", str(meta_path), "--out", str(draft_dir)]) == 0

    # 1. Clean draft -> promote succeeds
    rc_ok = cli_main(
        [
            "promote",
            "TEST/0000/NĐ-CP",
            "--draft-dir",
            str(draft_dir),
            "--out-dir",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_ok == 0
    promoted_file = norm_dir / "TEST-0000-ND-CP.md"
    assert promoted_file.exists()
    assert promoted_file.read_text(encoding="utf-8") == (draft_dir / "TEST-0000-ND-CP.md").read_text(encoding="utf-8")

    # 2. Tamper draft to cause FAIL -> promote MUST reject
    promoted_file.unlink()
    draft_md = draft_dir / "TEST-0000-ND-CP.md"
    draft_md.write_text(
        draft_md.read_text(encoding="utf-8").replace("### Điều 2.", "### Điều 9."),
        encoding="utf-8",
    )
    rc_fail = cli_main(
        [
            "promote",
            "TEST/0000/NĐ-CP",
            "--draft-dir",
            str(draft_dir),
            "--out-dir",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_fail == 1
    assert not promoted_file.exists()
    err_out = capsys.readouterr().err
    assert "REJECTED" in err_out
    assert "article_sequence" in err_out


def test_promote_dev_allows_only_garbled_ocr_and_rejects_other_fails(tmp_path: Path, capsys) -> None:
    """L1d-LITE C: promote --dev writes to dev_normalized/ with dev_only: true ONLY when sole FAIL is pdf_quality_check/garbled_ocr_page."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from test_pdf_pipeline import _register_viet_fonts

    f_reg, f_bold, _ = _register_viet_fonts()
    w, h = A4
    raw_dir = tmp_path / "raw"
    draft_dir = tmp_path / "draft"
    norm_dir = tmp_path / "normalized"
    dev_dir = tmp_path / "dev_normalized"
    report_dir = tmp_path / "reports"
    raw_dir.mkdir()

    # Build synthetic 2-page PDF: page 1 clean Vietnamese, page 2 broken ASCII OCR (garbled_ocr_page)
    pdf_path = raw_dir / "TEST-0000-ND-CP.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)
    c.setFont(f_bold, 13)
    c.drawString(72, h - 80, "Điều 1. Quy định chung")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 102, "1. Nghị định này quy định chi tiết thi hành Luật Đường sắt trên toàn quốc.")
    c.drawString(72, h - 124, "2. Các cơ quan, tổ chức và cá nhân có trách nhiệm thực hiện đầy đủ.")
    c.setFont(f_bold, 13)
    c.drawString(72, h - 156, "Điều 2. Hiệu lực thi hành")
    c.setFont(f_reg, 13)
    c.drawString(72, h - 178, "1. Nghị định này có hiệu lực kể từ ngày ký ban hành.")
    c.showPage()

    # Page 2: broken ASCII OCR (0% Viet diacritics, >= 100 non-ws chars, >= 10 OCR garbage chars)
    c.setFont(f_reg, 13)
    c.drawString(72, h - 80, "2. Nay c6 hi~u l\\l'c thi hanh va ap d\\ng d6i vdi cac t6 ch\\c ca nh~n.")
    c.drawString(72, h - 102, "Truong hqp co quan c6 th~m quy8n ti~p t\\c th~c hi~n c~p gi~y ch\\ng nh~n.")
    c.drawString(72, h - 124, "Trong thoi h~n hai m\\oi b6n thang k~ t\\ ngay ban h~nh van b~n nay.")
    c.showPage()
    c.save()

    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    assert cli_main(["convert", str(pdf_path), "--meta", str(meta_path), "--out", str(draft_dir)]) == 0

    # 1. Normal promote (no --dev) MUST reject
    rc_norm = cli_main(
        [
            "promote",
            "TEST/0000/NĐ-CP",
            "--draft-dir",
            str(draft_dir),
            "--out-dir",
            str(norm_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_norm == 1
    assert not (norm_dir / "TEST-0000-ND-CP.md").exists()

    # 2. promote --dev MUST succeed (sole FAIL is pdf_quality_check/garbled_ocr_page)
    rc_dev = cli_main(
        [
            "promote",
            "TEST/0000/NĐ-CP",
            "--dev",
            "--draft-dir",
            str(draft_dir),
            "--dev-out-dir",
            str(dev_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_dev == 0
    dev_file = dev_dir / "TEST-0000-ND-CP.md"
    assert dev_file.exists()
    dev_text = dev_file.read_text(encoding="utf-8")
    assert "dev_only: true" in dev_text
    assert "dev_only_ly_do:" in dev_text
    assert "pdf_quality_check" in dev_text
    assert "garbled_ocr_page" in dev_text
    # Ensure frontmatter schema itself validates cleanly on dev_file
    dev_rep = validate_markdown(dev_file, source_path=pdf_path)
    fm_chk = next(ch for ch in dev_rep.checks if ch.name == "frontmatter_schema")
    assert fm_chk.level == "PASS", fm_chk

    # 3. Introduce an extra blocking FAIL (article_sequence / khoan_numbers_preserved) -> promote --dev MUST REJECT!
    dev_file.unlink()
    draft_file = draft_dir / "TEST-0000-ND-CP.md"
    draft_file.write_text(
        draft_file.read_text(encoding="utf-8").replace("### Điều 2.", "### Điều 5."),
        encoding="utf-8",
    )
    rc_dev_reject = cli_main(
        [
            "promote",
            "TEST/0000/NĐ-CP",
            "--dev",
            "--draft-dir",
            str(draft_dir),
            "--dev-out-dir",
            str(dev_dir),
            "--raw-dir",
            str(raw_dir),
            "--report-dir",
            str(report_dir),
            "--meta",
            str(meta_path),
        ]
    )
    assert rc_dev_reject == 1
    assert not dev_file.exists()
    err_out = capsys.readouterr().err
    assert "BLOCKING" in err_out
    assert "article_sequence" in err_out

