"""Tests for validate.py rules and end-to-end CLI (convert, validate, review)."""

from __future__ import annotations

import json
from pathlib import Path

import yaml

from legalmd.cli import main as cli_main
from legalmd.validate import validate_markdown

from conftest import build_synthetic_comprehensive_docx, default_metadata


def _write_md(tmp_path: Path, content: str, name: str = "67-2026-ND-CP.md") -> Path:
    p = tmp_path / name
    p.write_text(content, encoding="utf-8")
    return p


VALID_MINIMAL_MD = """---
so_hieu: "67/2026/NĐ-CP"
loai_van_ban: "Nghị định"
ten_van_ban: "Quy định chi tiết"
ngay_ban_hanh: "2026-03-15"
trang_thai: "con_hieu_luc"
---

# Nghị định 67/2026/NĐ-CP — Quy định chi tiết

### Điều 1. Phạm vi [67/2026/NĐ-CP]
Ngữ cảnh: Nghị định 67/2026/NĐ-CP – Điều 1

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
        "### Điều 1. Phạm vi [67/2026/NĐ-CP]\nNgữ cảnh: Nghị định 67/2026/NĐ-CP – Điều 1",
        "### Điều 1. Phạm vi\nKhông phải dòng ngữ cảnh",
    )
    p = _write_md(tmp_path, bad_md)
    report = validate_markdown(p)
    assert report.status == "FAIL"
    assert any(f["name"] == "heading_suffix_and_context" for f in report.failures)


def test_validate_catches_duplicate_and_non_sequential_articles(tmp_path: Path) -> None:
    bad_md = (
        VALID_MINIMAL_MD
        + "\n### Điều 3. Nhảy cóc [67/2026/NĐ-CP]\nNgữ cảnh: Nghị định 67/2026/NĐ-CP – Điều 3\n\nNội dung.\n"
        + "\n### Điều 3. Trùng số [67/2026/NĐ-CP]\nNgữ cảnh: Nghị định 67/2026/NĐ-CP – Điều 3\n\nNội dung.\n"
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
    docx_path = build_synthetic_comprehensive_docx(tmp_path / "67-2026-ND-CP.docx")
    meta_path = tmp_path / "documents.yaml"
    meta_path.write_text(
        yaml.safe_dump({"documents": [default_metadata()]}, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    assert cli_main(["convert", str(docx_path), "--meta", str(meta_path), "--out", str(out_dir)]) == 0
    md_file = out_dir / "67-2026-ND-CP.md"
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

    docx_path = tmp_path / "67-2026-ND-CP.docx"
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
    md_file = out_dir / "67-2026-ND-CP.md"
    report = validate_markdown(md_file, docx_path=docx_path)
    assert report.status == "FAIL"
    assert any(f["name"] == "quote_mode_integrity" for f in report.failures)


def test_cli_end_to_end_convert_validate_review(tmp_path: Path) -> None:
    """End-to-end CLI test on comprehensive synthetic Vietnamese legal .docx."""
    raw_dir = tmp_path / "raw"
    norm_dir = tmp_path / "normalized"
    report_dir = tmp_path / "reports"
    meta_path = tmp_path / "documents.yaml"

    docx_path = build_synthetic_comprehensive_docx(raw_dir / "67-2026-ND-CP.docx")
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
    out_md = norm_dir / "67-2026-ND-CP.md"
    assert out_md.exists()

    md_text = out_md.read_text(encoding="utf-8")
    # Spot check SPEC compliance
    assert "## Căn cứ ban hành" in md_text
    assert "## Chương I. QUY ĐỊNH CHUNG" in md_text
    assert "## Chương II – Mục 1. Quy hoạch mạng lưới đường sắt" in md_text
    assert "### Điều 3a. Sửa đổi, bổ sung một số quy định liên quan [67/2026/NĐ-CP]" in md_text
    # Điều 4 is > 1200 tokens so it must split into #### Khoản 1 & #### Khoản 2
    assert "#### Khoản 1 – Điều 4 [67/2026/NĐ-CP]" in md_text
    assert "#### Khoản 2 – Điều 4 [67/2026/NĐ-CP]" in md_text
    # Footnote at end of Điều 1
    assert "Chú thích: [1] Được áp dụng đồng bộ" in md_text
    # Appendix after signature preserved
    assert "## PHỤ LỤC I. DANH MỤC TUYẾN ĐƯỜNG SẮT QUỐC GIA" in md_text
    assert "### Phụ lục I [67/2026/NĐ-CP]" in md_text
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
    json_report_path = report_dir / "67-2026-ND-CP.json"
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
            "67/2026/NĐ-CP",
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
    review_html_path = report_dir / "67-2026-ND-CP.review.html"
    assert review_html_path.exists()
    review_html = review_html_path.read_text(encoding="utf-8")
    assert "67/2026/NĐ-CP" in review_html
    assert "Điều 3a" in review_html
    assert "Bảng #1" in review_html
    assert "Bảng #2" in review_html
    assert "Bảng #3" in review_html
