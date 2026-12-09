"""Synthetic PDF tests for standardmd T0-T5 (Brief section 8, zero copyrighted fixtures)."""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest
from PIL import Image
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas
from reportlab.platypus import Table, TableStyle

from standardmd.io_utils import (
    ArtifactIntegrityError,
    WorkDirInsideRepoError,
    assert_outside_repo,
    find_repo_root,
)
from standardmd.pipeline import (
    run_pipeline_directory,
    run_pipeline_from_existing_job,
    verify_single_pdf,
)
from standardmd.t1_probe import count_garbled_and_broken_diacritics, probe_pdf_pages
from standardmd.t2_extract import extract_t2_raw
from standardmd.t3_structure import build_t3_structure
from standardmd.t4_chunker import MAX_ESTIMATED_TOKENS, build_t4_chunks, estimate_tokens


def _make_single_col_standard_pdf(path: Path) -> None:
    """Create a synthetic multi-page standard PDF with foreword, clauses, annex, TOC, citations & printed labels."""
    c = canvas.Canvas(str(path), pagesize=A4)
    w, h = A4

    # Page 1 (PDF 1, printed label "i"): Cover + Foreword + Normative References
    c.setFont("Helvetica-Bold", 14)
    c.drawString(50, h - 70, "TCVN 9143:2022")
    c.setFont("Helvetica-Bold", 12)
    c.drawString(50, h - 95, "Hydraulic structures - Seepage calculation method")
    c.drawString(50, h - 130, "Foreword")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 150, "This standard replaces TCVN 9143:2012 and references ISO 9001:2015.")
    c.drawString(50, 35, "i")
    c.showPage()

    # Page 2 (PDF 2, printed label "1"): Clauses 1, 2, 4, 4.1, 4.1.5 + repeated citations
    c.setFont("Helvetica", 9)
    c.drawString(50, h - 30, "TCVN 9143:2022")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 70, "1 Scope")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 88, "Applies to hydraulic foundations tested per ISO 9001:2015.")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 115, "2 Normative references")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 133, "TCVN 4253:2012, Concrete foundations.")
    c.drawString(50, h - 148, "ISO 9001:2015, Quality management systems.")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 175, "3 Terms and definitions")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 193, "Terms used in this document follow standard civil engineering definitions.")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 220, "4 Technical requirements")
    c.setFont("Helvetica-Bold", 10.5)
    c.drawString(50, h - 240, "4.1 Material properties")
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, h - 260, "4.1.5 Reinforcing steel")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 278, "Steel bars shall comply with TCVN 1651-1:2018 and TCVN 4253:2012.")
    c.drawString(50, h - 293, "In addition, clause 4.1.5 requires repeating check per TCVN 4253:2012.")
    c.drawString(50, 35, "1")
    c.showPage()

    # Page 3 (PDF 3, printed label "2"): Annex A + A.1 + Formula + Figure caption
    c.setFont("Helvetica", 9)
    c.drawString(50, h - 30, "TCVN 9143:2022")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 70, "Annex A: Calculation examples")
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, h - 92, "A.1 Permeability coefficient")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 112, "The hydraulic gradient is computed as follows:")
    c.drawString(50, h - 130, "q = k * i * A  (1)")
    c.drawString(50, h - 152, "Figure 1 - Cross section of seepage zone")
    c.drawString(50, 35, "2")
    c.showPage()
    c.save()


def _make_two_column_pdf(path: Path) -> None:
    c = canvas.Canvas(str(path), pagesize=A4)
    w, h = A4
    c.setFont("Helvetica-Bold", 13)
    c.drawString(50, h - 60, "TCVN 8001:2023 Two column sample standard")
    c.setFont("Helvetica", 10)
    left_x = 50
    right_x = w * 0.54
    for i in range(6):
        c.drawString(left_x, h - 110 - i * 18, f"Left column line {i + 1} with specification text.")
        c.drawString(right_x, h - 110 - i * 18, f"Right column line {i + 1} with verification text.")
    c.showPage()
    c.save()


def _make_tables_pdf(path: Path) -> None:
    """Create PDF with bordered table, multipage bordered continuation, and borderless table."""
    c = canvas.Canvas(str(path), pagesize=A4)
    w, h = A4

    # Page 1: Bordered table near bottom that continues onto Page 2
    c.setFont("Helvetica-Bold", 12)
    c.drawString(50, h - 60, "TCVN 7701:2024 Table layout standard")
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, 260, "Table 1 - Design parameters")
    data1 = [["Code", "Min", "Max"]] + [[f"P{i}", str(i * 10), str(i * 20)] for i in range(1, 7)]
    t1 = Table(data1, colWidths=[120, 120, 120])
    t1.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 1, colors.black)]))
    _, th1 = t1.wrapOn(c, w, h)
    t1.drawOn(c, 50, 250 - th1)
    c.showPage()

    # Page 2: Continuation of Table 1 at top + Borderless table below
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, h - 55, "Table 1 (continued)")
    data2 = [["Code", "Min", "Max"], ["P7", "70", "140"], ["P8", "80", "160"]]
    t2 = Table(data2, colWidths=[120, 120, 120])
    t2.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 1, colors.black)]))
    _, th2 = t2.wrapOn(c, w, h)
    t2.drawOn(c, 50, h - 65 - th2)
    c.drawString(50, h - 140, "NOTE: Values apply at 20 C.")

    # Borderless table
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, h - 200, "Table 2 - Borderless parameter matrix")
    c.setFont("Helvetica", 10)
    rows_bl = [
        ("Grade", "Yield", "Tensile"),
        ("CB300", "300", "450"),
        ("CB400", "400", "570"),
    ]
    for r_i, (a, b, d) in enumerate(rows_bl):
        y = h - 222 - r_i * 16
        c.drawString(50, y, a)
        c.drawString(200, y, b)
        c.drawString(340, y, d)
    c.showPage()
    c.save()


def _make_anomalous_and_formula_crop_pdf(path: Path, img_path: Path) -> None:
    """PDF with blank page, image-only page, garbled CID line, and low-confidence formula needing crop."""
    img = Image.new("RGB", (200, 120), color=(230, 230, 230))
    img.save(img_path)

    c = canvas.Canvas(str(path), pagesize=A4)
    w, h = A4

    # Page 1: text + low-confidence formula containing (cid:12)
    c.setFont("Helvetica-Bold", 12)
    c.drawString(50, h - 60, "TCVN 6601:2021 Garbled formula sample")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 90, "1 Scope")
    c.drawString(50, h - 110, "This clause provides clean explanatory text before a legacy-encoded equation.")
    c.drawString(50, h - 130, "All input variables are measured in standard metric units under controlled lab conditions.")
    c.drawString(50, h - 150, "Formula with legacy encoding:")
    c.drawString(50, h - 175, "sigma = (cid:12) + delta * (cid:45)  (2)")
    c.showPage()

    # Page 2: completely blank page
    c.showPage()

    # Page 3: image-only page
    c.drawImage(ImageReader(str(img_path)), 80, h - 280, width=200, height=120)
    c.showPage()
    c.save()


def test_work_dir_inside_repo_is_rejected(tmp_path: Path) -> None:
    repo_root = find_repo_root()
    assert repo_root is not None
    with pytest.raises(WorkDirInsideRepoError):
        assert_outside_repo(repo_root / "tmp" / "should-fail", repo_root=repo_root)
    with pytest.raises(WorkDirInsideRepoError):
        assert_outside_repo(repo_root, repo_root=repo_root)
    # External tmp_path must succeed
    assert assert_outside_repo(tmp_path / "work", repo_root=repo_root) == (tmp_path / "work").resolve()


def test_single_column_structure_printed_labels_and_repeated_citations(tmp_path: Path) -> None:
    pdf_path = tmp_path / "TCVN_9143_2022.pdf"
    work_dir = tmp_path / "work"
    _make_single_col_standard_pdf(pdf_path)

    res = verify_single_pdf(pdf_path, work_dir)
    assert res["decision"] == "auto_ingest"

    job_dir = Path(res["job_dir"])
    t1 = json.loads((job_dir / "t1.json").read_text(encoding="utf-8"))
    t3 = json.loads((job_dir / "t3-structure.json").read_text(encoding="utf-8"))
    t4 = json.loads((job_dir / "t4-chunks.json").read_text(encoding="utf-8"))

    # Printed page labels distinct from 1-based PDF page indices
    assert [(p["pdf_page_index"], p["printed_page_label"]) for p in t1["pages"]] == [
        (1, "i"),
        (2, "1"),
        (3, "2"),
    ]

    # Hierarchical tree + foreword + main + annex
    roles = [(s["clause_no"], s["section_role"], s["heading_path"]) for s in t3["sections"]]
    assert any(role == "foreword" for _, role, _ in roles)
    assert any(cno == "4.1.5" and role == "main" and "4 Technical requirements > 4.1 Material properties > 4.1.5 Reinforcing steel" == hp for cno, role, hp in roles)
    assert any(cno == "A.1" and role == "annex" for cno, role, _ in roles)

    # Repeated citations to TCVN 4253:2012 and ISO 9001:2015 preserved in exact document order
    cit_targets = [(c["target_code_raw"], c["citation_type"], c["source_pdf_page"], c["document_order"]) for c in t3["citations"]]
    assert [x[3] for x in cit_targets] == list(range(len(cit_targets)))
    tcvn_4253_hits = [c for c in cit_targets if "4253" in c[0]]
    assert len(tcvn_4253_hits) == 3  # once in Normative references, twice in 4.1.5
    assert tcvn_4253_hits[0][1] == "normative"
    assert tcvn_4253_hits[1][1] == "inline"
    assert tcvn_4253_hits[2][1] == "inline"

    # Chunks include figure_caption and formula, non-empty, token estimate rule documented
    assert t4["max_estimated_tokens"] == MAX_ESTIMATED_TOKENS
    assert any(ch["chunk_type"] == "figure_caption" for ch in t4["chunks"])
    assert any(ch["chunk_type"] == "formula" for ch in t4["chunks"])
    assert all(ch["content"].strip() for ch in t4["chunks"])


def test_two_column_reading_order(tmp_path: Path) -> None:
    pdf_path = tmp_path / "TCVN_8001_2023.pdf"
    work_dir = tmp_path / "work"
    _make_two_column_pdf(pdf_path)

    res = verify_single_pdf(pdf_path, work_dir)
    job_dir = Path(res["job_dir"])
    t2 = json.loads((job_dir / "t2-raw.json").read_text(encoding="utf-8"))

    page1 = t2["pages"][0]
    assert page1["is_two_column"] is True
    texts = [ln["text"] for ln in page1["body_lines"]]
    first_right = next(i for i, t in enumerate(texts) if t.startswith("Right column line 1"))
    last_left = max(i for i, t in enumerate(texts) if t.startswith("Left column line"))
    assert last_left < first_right


def test_bordered_borderless_and_multipage_tables(tmp_path: Path) -> None:
    pdf_path = tmp_path / "TCVN_7701_2024.pdf"
    work_dir = tmp_path / "work"
    _make_tables_pdf(pdf_path)

    res = verify_single_pdf(pdf_path, work_dir)
    job_dir = Path(res["job_dir"])
    t2 = json.loads((job_dir / "t2-raw.json").read_text(encoding="utf-8"))

    tables = t2["tables"]
    multipage = [t for t in tables if t["is_multipage"]]
    borderless = [t for t in tables if t["extraction_method"] == "borderless_text"]

    assert len(multipage) == 1
    assert multipage[0]["pdf_page_start"] == 1
    assert multipage[0]["pdf_page_end"] == 2
    assert multipage[0]["row_count"] == 9  # header + P1..P8 (repeated header stripped)
    assert "Table 1" in (multipage[0]["caption"] or "")
    assert any("NOTE:" in n for n in multipage[0]["notes"])

    assert len(borderless) == 1
    assert borderless[0]["row_count"] == 3
    assert borderless[0]["col_count"] == 3
    assert "CB400" in borderless[0]["representation"]


def test_blank_image_garbled_and_formula_crop_with_pypdfium2(tmp_path: Path) -> None:
    pdf_path = tmp_path / "TCVN_6601_2021.pdf"
    img_path = tmp_path / "sample.png"
    work_dir = tmp_path / "work"
    _make_anomalous_and_formula_crop_pdf(pdf_path, img_path)

    res = verify_single_pdf(pdf_path, work_dir)
    assert res["decision"] == "needs_review"

    job_dir = Path(res["job_dir"])
    t1 = json.loads((job_dir / "t1.json").read_text(encoding="utf-8"))
    t2 = json.loads((job_dir / "t2-raw.json").read_text(encoding="utf-8"))

    assert "blank" in t1["pages"][1]["flags"]
    assert "image_only" in t1["pages"][2]["flags"]

    # Low-confidence formula must render PNG crop locally and set use_original_image=True
    assert len(t2["formulas"]) == 1
    fm = t2["formulas"][0]
    assert fm["use_original_image"] is True
    assert fm["representation"] is None
    assert fm["crop_image_ref"] == "crops/formula-p1-0.png"
    assert (job_dir / fm["crop_image_ref"]).is_file()

    # Broken Vietnamese diacritics detector
    cid_c, garb_c, brok_c = count_garbled_and_broken_diacritics("Ti?ng Vi?t b? v? d\u0301\u0309 (cid:12)")
    assert cid_c == 1 and brok_c >= 4 and garb_c >= 0


def test_dedup_resume_from_t3_without_pdf_and_checksum_tamper_error(tmp_path: Path) -> None:
    in_dir = tmp_path / "pdfs"
    in_dir.mkdir()
    work_dir = tmp_path / "work"

    pdf_a = in_dir / "TCVN_9143_2022.pdf"
    pdf_dup = in_dir / "TCVN_9143_2022_copy.pdf"
    _make_single_col_standard_pdf(pdf_a)
    pdf_dup.write_bytes(pdf_a.read_bytes())

    first_run = run_pipeline_directory(input_dir=in_dir, work_dir=work_dir)
    assert len(first_run) == 1
    job_dir = Path(first_run[0]["job_dir"])
    t0 = json.loads((job_dir / "t0.json").read_text(encoding="utf-8"))
    assert t0["duplicate_filenames"] == ["TCVN_9143_2022_copy.pdf"]

    t2_sha_before = first_run[0]["manifest"]["artifacts"]["T2"]["sha256"]

    # Delete source PDFs and rerun from T3 purely using immutable t2-raw.json
    pdf_a.unlink()
    pdf_dup.unlink()
    rerun_res = run_pipeline_from_existing_job(job_dir=job_dir, work_dir=work_dir, from_stage="T3")
    assert rerun_res["manifest"]["artifacts"]["T2"]["sha256"] == t2_sha_before
    assert rerun_res["decision"] == "auto_ingest"

    # Tampering with t2-raw.json must fail checksum check loudly
    (job_dir / "t2-raw.json").write_text('{"tampered": true}\n', encoding="utf-8")
    with pytest.raises(ArtifactIntegrityError):
        run_pipeline_from_existing_job(job_dir=job_dir, work_dir=work_dir, from_stage="T3")


def test_oversized_clause_splits_and_indivisible_unit_flags_without_silent_truncation() -> None:
    t2_fake = {
        "pages": [
            {
                "pdf_page_index": 1,
                "printed_page_label": "1",
                "body_lines": [
                    {
                        "line_index": 0,
                        "text": "1 Oversized section",
                        "bbox": [50, 50, 400, 62],
                        "font_size": 12,
                        "is_bold": True,
                        "in_table": False,
                        "artifact_key": None,
                    },
                    {
                        "line_index": 1,
                        "text": "A" * 8000,
                        "bbox": [50, 80, 400, 92],
                        "font_size": 10,
                        "is_bold": False,
                        "in_table": False,
                        "artifact_key": None,
                    },
                ],
            }
        ],
        "tables": [],
        "formulas": [],
        "figures": [],
    }
    t1_fake = {"pages": [{"pdf_page_index": 1, "printed_page_label": "1"}]}
    t3_fake = build_t3_structure(t2_fake, t1_fake)
    t4_fake = build_t4_chunks(t2_fake, t3_fake)
    assert t4_fake["chunk_count"] == 1
    ch = t4_fake["chunks"][0]
    assert len(ch["content"]) == 8000
    assert ch["token_count"] == estimate_tokens(ch["heading_path"], ch["content"])
    assert "exceeds_token_limit" in ch["flags"]


def test_t0_conflict_g4_clause_gap_and_repeated_headers_removed(tmp_path: Path) -> None:
    # 1. Filename year (2012) conflicts with page-1 header year (2022) + clause gap 4.1 -> 4.3 + repeated header
    pdf_path = tmp_path / "TCVN_9143_2012.pdf"
    work_dir = tmp_path / "work"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)
    _, h = A4
    for p_num in range(1, 5):
        c.setFont("Helvetica", 9)
        c.drawString(50, h - 28, "REPEATED HEADER TCVN 9143")
        if p_num == 1:
            c.setFont("Helvetica-Bold", 13)
            c.drawString(50, h - 70, "TCVN 9143:2022")
            c.drawString(50, h - 95, "Hydraulic seepage standard")
        elif p_num == 2:
            c.setFont("Helvetica-Bold", 11)
            c.drawString(50, h - 70, "4 Requirements")
            c.drawString(50, h - 95, "4.1 First subclause")
            c.setFont("Helvetica", 10)
            c.drawString(50, h - 115, "Body text under 4.1 with sufficient length to avoid low coverage warning.")
        elif p_num == 3:
            c.setFont("Helvetica-Bold", 11)
            c.drawString(50, h - 70, "4.3 Skipped 4.2 subclause")
            c.setFont("Helvetica", 10)
            c.drawString(50, h - 95, "Body text under 4.3 with sufficient length to verify clause gap detection.")
        else:
            c.setFont("Helvetica", 10)
            c.drawString(50, h - 70, "Closing notes with normal text on page four for coverage ratio.")
        c.showPage()
    c.save()

    res = verify_single_pdf(pdf_path, work_dir)
    assert res["decision"] == "needs_review"
    job_dir = Path(res["job_dir"])
    t0 = json.loads((job_dir / "t0.json").read_text(encoding="utf-8"))
    t2 = json.loads((job_dir / "t2-raw.json").read_text(encoding="utf-8"))
    t5 = json.loads((job_dir / "t5-quality.json").read_text(encoding="utf-8"))

    assert t0["needs_manual_review"] is True
    assert "filename_first_page_year_conflict" in t0["ambiguity_reasons"]
    assert t5["gates"]["G4"]["status"] == "warn"
    assert "4.2" in t5["gates"]["G4"]["metrics"]["clause_gaps"]

    # Repeated header stripped from body_lines on every page and recorded in removed_headers_footers
    for page in t2["pages"]:
        assert all("REPEATED HEADER TCVN 9143" not in ln["text"] for ln in page["body_lines"])
        assert any("REPEATED HEADER TCVN 9143" in hf["text"] for hf in page["removed_headers_footers"])


def test_tcvn_adoption_cover_and_parenthetical_annex(tmp_path: Path) -> None:
    pdf_path = tmp_path / "1. TCVN 14552-1.pdf"
    work_dir = tmp_path / "work"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)
    _, h = A4

    # Page 1: TCVN cover with separate "TCVN" line + TCVN code + adopted ISO code
    c.setFont("Helvetica-Bold", 14)
    c.drawString(50, h - 50, "TCVN")
    c.drawString(50, h - 75, "TCVN 14552-1:2025")
    c.drawString(50, h - 98, "ISO 22480-1:2022")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 130, "Railway applications - Concrete sleepers and bearers - Part 1: General requirements")
    c.showPage()

    # Page 2: Body + parenthetical Annex A (normative) + A.1
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 60, "1 Scope")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 80, "This standard specifies concrete sleepers and bearers for railway tracks.")
    c.setFont("Helvetica-Bold", 11)
    c.drawString(50, h - 115, "Annex A (normative)")
    c.setFont("Helvetica-Bold", 10)
    c.drawString(50, h - 135, "A.1 Acceptance tests")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 155, "Samples shall pass static and dynamic load tests as specified in Annex A.")
    c.showPage()
    c.save()

    res = verify_single_pdf(pdf_path, work_dir)
    assert res["decision"] == "auto_ingest"
    job_dir = Path(res["job_dir"])
    t0 = json.loads((job_dir / "t0.json").read_text(encoding="utf-8"))
    t3 = json.loads((job_dir / "t3-structure.json").read_text(encoding="utf-8"))
    t5 = json.loads((job_dir / "t5-quality.json").read_text(encoding="utf-8"))

    assert t0["selected_code_raw"] == "TCVN 14552-1:2025"
    assert t0["selected_year"] == 2025
    assert "multiple_competing_codes_on_page_1" not in t0["ambiguity_reasons"]
    assert all("TCVN TCVN" not in cand["value_raw"] for cand in t0["code_candidates"])
    assert t5["gates"]["G4"]["metrics"]["orphan_section_count"] == 0
    assert any(s["clause_no"] == "A.1" and s["parent_section_key"] is not None for s in t3["sections"])


def test_g1_conflict_routes_to_needs_review_while_no_code_rejects(tmp_path: Path) -> None:
    # 1. Filename vs page-1 code conflict -> needs_review (not reject)
    pdf_conflict = tmp_path / "TCVN_14570.pdf"
    c = canvas.Canvas(str(pdf_conflict), pagesize=A4)
    _, h = A4
    c.setFont("Helvetica-Bold", 12)
    c.drawString(50, h - 60, "TCVN 14570-1:2025")
    c.setFont("Helvetica", 10)
    c.drawString(50, h - 90, "Railway applications - Fire protection on railway vehicles - Part 1: General")
    c.drawString(50, h - 115, "Sufficient explanatory text on page 1 so G2 text coverage passes cleanly.")
    c.showPage()
    c.save()

    res_conflict = verify_single_pdf(pdf_conflict, tmp_path / "w1")
    assert res_conflict["decision"] == "needs_review"

    # 2. Zero code candidates -> reject
    pdf_nocode = tmp_path / "unidentified_doc.pdf"
    c2 = canvas.Canvas(str(pdf_nocode), pagesize=A4)
    c2.setFont("Helvetica", 10)
    c2.drawString(50, h - 80, "Document without any standard identifier or year anywhere on page one.")
    c2.showPage()
    c2.save()

    res_nocode = verify_single_pdf(pdf_nocode, tmp_path / "w2")
    assert res_nocode["decision"] == "reject"


def _make_line(line_idx: int, text: str, *, bold: bool = True, size: float = 11.5) -> dict:
    return {
        "line_index": line_idx,
        "text": text,
        "bbox": [50.0, float(80 + line_idx * 18), 450.0, float(92 + line_idx * 18)],
        "font_name": "Helvetica-Bold" if bold else "Helvetica",
        "font_size": size,
        "is_bold": bold,
        "column_index": 0,
    }


def _evaluate_synthetic_t3(pages: list[dict]) -> tuple[dict, dict]:
    from standardmd import SCHEMA_VERSION
    from standardmd.t5_quality import evaluate_t5_quality

    t0 = {
        "schema_version": SCHEMA_VERSION,
        "file_sha256": "0" * 64,
        "source_filename": "TCVN_9999_2025.pdf",
        "file_size_bytes": 2048,
        "page_count": len(pages),
        "duplicate_filenames": [],
        "code_candidates": [
            {"value_raw": "TCVN 9999:2025", "source": "filename", "page_index": 0, "confidence": 0.95}
        ],
        "year_candidates": [{"value": 2025, "source": "filename", "page_index": 0, "confidence": 0.95}],
        "title_candidates": [
            {
                "value": "Tiêu chuẩn thử nghiệm cấu trúc synthetic",
                "language": "vi",
                "source": "first_pages",
                "page_index": 1,
                "confidence": 0.9,
            }
        ],
        "selected_code_raw": "TCVN 9999:2025",
        "selected_year": 2025,
        "selected_title_vi": "Tiêu chuẩn thử nghiệm cấu trúc synthetic",
        "selected_title_en": None,
        "metadata_confidence": 0.95,
        "needs_manual_review": False,
        "ambiguity_reasons": [],
    }
    t1_pages = []
    for p in pages:
        chars = sum(len(ln["text"]) for ln in p["body_lines"])
        t1_pages.append(
            {
                "pdf_page_index": p["pdf_page_index"],
                "printed_page_label": p["printed_page_label"],
                "char_count": chars,
                "word_count": max(chars // 5, 1),
                "image_count": 0,
                "cid_count": 0,
                "garbled_char_count": 0,
                "broken_diacritic_count": 0,
                "flags": [],
                "is_anomalous": False,
            }
        )
    t1 = {
        "schema_version": SCHEMA_VERSION,
        "total_pages": len(pages),
        "pages": t1_pages,
        "summary": {
            "total_pages": len(pages),
            "anomalous_pages": 0,
            "blank_pages": 0,
            "image_only_pages": 0,
            "garbled_pages": 0,
            "broken_diacritic_pages": 0,
            "low_char_coverage_pages": 0,
            "total_chars": sum(p["char_count"] for p in t1_pages),
            "garbled_ratio": 0.0,
            "broken_diacritic_ratio": 0.0,
            "text_coverage_ratio": 1.0,
        },
    }
    t2 = {
        "schema_version": SCHEMA_VERSION,
        "pages": pages,
        "tables": [],
        "formulas": [],
        "figures": [],
    }
    t3 = build_t3_structure(t2, t1)
    t4 = build_t4_chunks(t2, t3)
    t5 = evaluate_t5_quality(t0, t1, t2, t3, t4)
    return t3, t5


def test_synthetic_numeric_parent_with_and_without_toc() -> None:
    body_text = "Nội dung chi tiết đầy đủ điều khoản để kiểm tra độ phủ chữ và kích thước chunk chuẩn mực."
    # 1. Không có mục lục: thiếu dòng tiêu đề trần "5", nhưng có 5.1, 5.2 giữa 4 và 6
    pages_no_toc = [
        {
            "pdf_page_index": 1,
            "printed_page_label": "1",
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "4 Phạm vi áp dụng"),
                _make_line(1, body_text, bold=False, size=10.5),
                _make_line(2, "5.1 Yêu cầu chung"),
                _make_line(3, body_text, bold=False, size=10.5),
                _make_line(4, "5.2 Yêu cầu bổ sung"),
                _make_line(5, body_text, bold=False, size=10.5),
                _make_line(6, "6 Phương pháp thử"),
                _make_line(7, body_text, bold=False, size=10.5),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        }
    ]
    t3_no_toc, t5_no_toc = _evaluate_synthetic_t3(pages_no_toc)
    syn_5 = [s for s in t3_no_toc["sections"] if s["clause_no"] == "5"]
    assert len(syn_5) == 1
    assert syn_5[0]["is_synthetic"] is True
    assert syn_5[0]["title"] == ""  # Không tự bịa tiêu đề khi không có trong TOC
    assert syn_5[0]["parent_section_key"] is None
    sub_51 = next(s for s in t3_no_toc["sections"] if s["clause_no"] == "5.1")
    sub_52 = next(s for s in t3_no_toc["sections"] if s["clause_no"] == "5.2")
    assert sub_51["parent_section_key"] == syn_5[0]["section_key"]
    assert sub_52["parent_section_key"] == syn_5[0]["section_key"]
    assert t5_no_toc["gates"]["G4"]["status"] == "pass"
    assert t5_no_toc["gates"]["G4"]["metrics"]["clause_gaps"] == []
    assert t5_no_toc["gates"]["G4"]["metrics"]["orphan_section_count"] == 0
    assert t5_no_toc["gates"]["G4"]["metrics"]["synthetic_section_count"] == 1

    # 2. Có mục lục in chứa "5 Yêu cầu kỹ thuật .... 1": lấy đúng title từ TOC
    pages_with_toc = [
        {
            "pdf_page_index": 1,
            "printed_page_label": None,
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "MỤC LỤC"),
                _make_line(1, "4 Phạm vi áp dụng ................ 1", bold=False, size=10.5),
                _make_line(2, "5 Yêu cầu kỹ thuật ............... 1", bold=False, size=10.5),
                _make_line(3, "6 Phương pháp thử ................ 1", bold=False, size=10.5),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        },
        {
            **pages_no_toc[0],
            "pdf_page_index": 2,
        },
    ]
    t3_toc, t5_toc = _evaluate_synthetic_t3(pages_with_toc)
    syn_5_toc = next(s for s in t3_toc["sections"] if s["clause_no"] == "5")
    assert syn_5_toc["is_synthetic"] is True
    assert syn_5_toc["title"] == "Yêu cầu kỹ thuật"
    assert t5_toc["gates"]["G4"]["status"] == "pass"

    # 3. Thiếu thật cả mục 5 lẫn 5.* (4 -> 6) thì G4 vẫn phải warn
    pages_real_gap = [
        {
            "pdf_page_index": 1,
            "printed_page_label": "1",
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "4 Phạm vi áp dụng"),
                _make_line(1, body_text, bold=False, size=10.5),
                _make_line(2, "6 Phương pháp thử"),
                _make_line(3, body_text, bold=False, size=10.5),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        }
    ]
    _, t5_gap = _evaluate_synthetic_t3(pages_real_gap)
    assert t5_gap["gates"]["G4"]["status"] == "warn"
    assert "5" in t5_gap["gates"]["G4"]["metrics"]["clause_gaps"]


def test_synthetic_letter_annex_parent_with_and_without_toc() -> None:
    body_text = "Mô tả quy trình thử nghiệm phụ lục D để kiểm tra phân đoạn và xác nhận cây mục lục."
    # 1. Không có mục lục: mục D bị thiếu tiêu đề trần, chỉ có D.1..D.3 sau mục 9
    pages_no_toc = [
        {
            "pdf_page_index": 1,
            "printed_page_label": "1",
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "9 Ghi nhãn"),
                _make_line(1, body_text, bold=False, size=10.5),
                _make_line(2, "D.1 Quy định chung"),
                _make_line(3, body_text, bold=False, size=10.5),
                _make_line(4, "D.2 Trình tự thực hiện"),
                _make_line(5, body_text, bold=False, size=10.5),
                _make_line(6, "D.3 Báo cáo kết quả"),
                _make_line(7, body_text, bold=False, size=10.5),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        }
    ]
    t3_no_toc, t5_no_toc = _evaluate_synthetic_t3(pages_no_toc)
    syn_d = [s for s in t3_no_toc["sections"] if s["clause_no"] == "D"]
    assert len(syn_d) == 1
    assert syn_d[0]["is_synthetic"] is True
    assert syn_d[0]["section_role"] == "annex"
    assert syn_d[0]["title"] == ""
    assert syn_d[0]["parent_section_key"] is None
    for child_cno in ("D.1", "D.2", "D.3"):
        child = next(s for s in t3_no_toc["sections"] if s["clause_no"] == child_cno)
        assert child["parent_section_key"] == syn_d[0]["section_key"]
    assert t5_no_toc["gates"]["G4"]["status"] == "pass"
    assert t5_no_toc["gates"]["G4"]["metrics"]["orphan_section_count"] == 0

    # 2. Có TOC chứa "Phụ lục D (quy định) Thử nghiệm đặc biệt .... 2"
    pages_with_toc = [
        {
            "pdf_page_index": 1,
            "printed_page_label": None,
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "MỤC LỤC"),
                _make_line(1, "9 Ghi nhãn ....................................... 2", bold=False, size=10.5),
                _make_line(2, "Phụ lục D (quy định) Thử nghiệm đặc biệt ........ 2", bold=False, size=10.5),
                _make_line(3, "D.1 Quy định chung ............................... 2", bold=False, size=10.5),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        },
        {
            **pages_no_toc[0],
            "pdf_page_index": 2,
        },
    ]
    t3_toc, t5_toc = _evaluate_synthetic_t3(pages_with_toc)
    syn_d_toc = next(s for s in t3_toc["sections"] if s["clause_no"] == "D")
    assert syn_d_toc["is_synthetic"] is True
    assert syn_d_toc["section_role"] == "annex"
    assert syn_d_toc["title"] == "Phụ lục D (quy định) – Thử nghiệm đặc biệt"
    assert t5_toc["gates"]["G4"]["status"] == "pass"
    assert t5_toc["gates"]["G4"]["metrics"]["orphan_section_count"] == 0


def test_c0_annex_prose_not_heading_multiline_fold_and_diagram_font_ignored() -> None:
    pages = [
        {
            "pdf_page_index": 1,
            "printed_page_label": "43",
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "Phụ lục F", bold=True, size=12.0),
                _make_line(1, "(Quy định)", bold=True, size=12.0),
                _make_line(2, "Quy trình thử nghiệm độ bền lớp bịt kín mép", bold=True, size=12.0),
                _make_line(3, "F.1 Mẫu thử", bold=True, size=11.0),
                _make_line(4, "Thử nghiệm được tiến hành trên sáu mẫu theo quy định tại", bold=False, size=11.0),
                _make_line(5, "Phụ lục F, và hai mẫu còn lại để dự phòng.", bold=False, size=11.0),
                _make_line(6, "Phụ lục này áp dụng cho sản xuất hàng loạt.", bold=False, size=11.0),
                _make_line(7, "F.2 Quy trình thử nghiệm", bold=True, size=11.0),
                _make_line(8, "Đo điểm sương và tiến hành 72 chu kỳ thử nghiệm.", bold=False, size=11.0),
                _make_line(9, "F.3 Thử nghiệm khả năng chịu ẩm", bold=True, size=11.0),
                _make_line(10, "Đặt mẫu trong buồng khí hậu 42 ngày.", bold=False, size=11.0),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        },
        {
            "pdf_page_index": 2,
            "printed_page_label": "44",
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": [
                _make_line(0, "Phụ lục A", bold=True, size=12.0),
                _make_line(1, "(quy định)", bold=False, size=11.0),
                _make_line(2, "Quy trình tính toán động năng", bold=True, size=12.0),
                _make_line(3, "6.4 Đặc tính của từng loại", bold=True, size=7.5),
                _make_line(4, "5.3.2 Tích phân theo thời gian", bold=True, size=7.5),
                _make_line(5, "6.6 Các tính toán gia tốc hãm khác", bold=True, size=7.5),
                _make_line(6, "Nội dung thuyết minh quy trình bằng cỡ chữ chuẩn 11pt.", bold=False, size=11.0),
            ],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        },
    ]

    t3, _ = _evaluate_synthetic_t3(pages)
    cnos = [s["clause_no"] for s in t3["sections"]]
    assert "N" not in cnos
    assert cnos.count("F") == 1
    assert "6.4" not in cnos and "5.3.2" not in cnos and "6.6" not in cnos

    sec_f = next(s for s in t3["sections"] if s["clause_no"] == "F")
    assert sec_f["title"] == "Phụ lục F (Quy định) – Quy trình thử nghiệm độ bền lớp bịt kín mép"
    for sub in ("F.1", "F.2", "F.3"):
        s = next(x for x in t3["sections"] if x["clause_no"] == sub)
        assert s["parent_section_key"] == sec_f["section_key"]
        assert "và hai mẫu còn lại" not in s["heading_path"]
        assert s["heading_path"].startswith(
            "F Phụ lục F (Quy định) – Quy trình thử nghiệm độ bền lớp bịt kín mép > "
        )

    sec_a = next(s for s in t3["sections"] if s["clause_no"] == "A")
    assert sec_a["title"] == "Phụ lục A (quy định) – Quy trình tính toán động năng"


def test_conservative_token_estimator_splits_mid_size_paragraphs_before_embed_limit() -> None:
    # 4500 ký tự vượt giới hạn 2040 token theo hệ số 2.2 (+10% biên an toàn -> 2250 token),
    # nên đoạn văn nhiều đoạn ~4500 ký tự phải được tách nhỏ trước khi xuất T4.
    assert estimate_tokens("1 Phạm vi", "x" * 4490) == 2251
    paras = [f"Đoạn thử nghiệm số {i}: " + ("nội dung kỹ thuật " * 50) for i in range(6)]
    t2 = {
        "schema_version": "1.0.0",
        "pages": [
            {
                "pdf_page_index": 1,
                "printed_page_label": "1",
                "width": 595,
                "height": 842,
                "is_two_column": False,
                "body_lines": [
                    _make_line(0, "4 Yêu cầu chung", bold=True, size=12.0),
                    *[
                        {
                            **_make_line(idx + 1, p, bold=False, size=10.5),
                            "bbox": [50.0, float(100 + idx * 40), 500.0, float(115 + idx * 40)],
                        }
                        for idx, p in enumerate(paras)
                    ],
                ],
                "removed_headers_footers": [],
                "removed_watermarks": [],
            }
        ],
        "tables": [],
        "formulas": [],
        "figures": [],
    }
    t1 = {"pages": [{"pdf_page_index": 1, "printed_page_label": "1"}]}
    t3 = build_t3_structure(t2, t1)
    t4 = build_t4_chunks(t2, t3)
    assert t4["token_estimation_rule"] == "ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace))"
    assert t4["chunk_count"] >= 2
    assert all(ch["token_count"] <= MAX_ESTIMATED_TOKENS for ch in t4["chunks"])


def test_weighted_token_estimator_counts_dense_tables_heavier_than_prose() -> None:
    """std-b-0.9.0: bảng dày chữ số/ký hiệu tokenize nặng hơn văn bản thường.

    Ba chunk bảng pilot từng vỡ giới hạn embedding 2040 token thật
    (2217/2071/2165) trong khi công thức chars/2.2 cũ ước lượng
    2032/1655/1468; ước lượng có trọng số cho 2561/2375/2321.
    """
    dense_table = "| 1234,56 | 7890,12 | -3,45 |\n" * 80
    old_estimate = math.ceil(len(dense_table) / 2.2 * 1.1)
    assert old_estimate < 2040
    assert estimate_tokens("", dense_table) > 2040

    prose = "nội dung kỹ thuật " * 100
    old_prose = math.ceil(len(prose) / 2.2 * 1.1)
    assert estimate_tokens("", prose) < old_prose * 1.2


def test_oversized_multipage_tables_split_by_rows_preserving_header_order_and_pages() -> None:
    """Regression test cho 4 hình thái bảng nhiều trang bị rớt ở std-b-0.5.0:
    1) 3 cột, 59 hàng (trang 9..12); 2) 9 cột, 91 hàng (trang 14..15);
    3) 2 cột, 32 hàng dài (trang 95..97); 4) 5 cột, 82 hàng (trang 28..32).
    """
    from standardmd.t2_extract import _rows_to_markdown

    cases = [
        # (name, header, num_body_rows, start_page, end_page, cell_pad, caption)
        ("14553-3", ["Ký hiệu", "Mô tả", "Đơn vị"], 58, 9, 12, 95, "Bảng 1 - Ký hiệu thiết kế"),
        ("14560-1", ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "Song song", "Lệnh một"], 90, 14, 15, 10, None),
        ("14567", ["Điều khoản", "Yêu cầu"], 31, 95, 97, 175, "Bảng A.1 - Danh mục yêu cầu"),
        ("14565-2", ["TT", "Mô tả đặc tính", "Ký hiệu", "Giá trị ví dụ", "Đơn vị"], 81, 28, 32, 48, "Bảng C.1 - Thông số tính toán"),
    ]

    for name, header, body_count, p_start, p_end, pad, caption in cases:
        rows = [header]
        row_pages = [p_start]
        span = max(1, p_end - p_start + 1)
        for idx in range(body_count):
            pg = p_start + min(span - 1, (idx * span) // body_count)
            first_cell = f"{name}-R{idx:03d}"
            row = [first_cell] + [f"V{idx}-{c}_{'x' * pad}" for c in range(1, len(header))]
            rows.append(row)
            row_pages.append(pg)

        pages_meta = [
            {
                "pdf_page_index": pg,
                "printed_page_label": str(pg),
                "width": 595,
                "height": 842,
                "is_two_column": False,
                "body_lines": [],
                "removed_headers_footers": [],
                "removed_watermarks": [],
            }
            for pg in range(p_start, p_end + 1)
        ]
        # Thêm line section để gán heading_path
        t3_fake = {
            "sections": [
                {
                    "section_key": f"main:sec#{name}",
                    "parent_section_key": None,
                    "clause_no": "4",
                    "title": f"Mục {name}",
                    "heading_path": f"4 Mục {name}",
                    "section_role": "main",
                    "pdf_page_start": p_start,
                    "pdf_page_end": p_end,
                    "printed_page_start": str(p_start),
                    "printed_page_end": str(p_end),
                    "position": 0,
                    "is_synthetic": False,
                }
            ],
            "toc_reconciliation": {"toc_page_indices": []},
            "line_section_map": [],
        }
        t2_fake = {
            "pages": pages_meta,
            "tables": [
                {
                    "artifact_key": f"table:p{p_start}:0",
                    "label": caption.split(" - ")[0] if caption else None,
                    "caption": caption,
                    "notes": ["CHÚ THÍCH: Kiểm tra đủ chú thích ở mảnh cuối."],
                    "pdf_page_start": p_start,
                    "pdf_page_end": p_end,
                    "printed_page_label": str(p_start),
                    "bbox": [40.0, 60.0, 550.0, 780.0],
                    "extraction_method": "lines",
                    "is_multipage": True,
                    "row_count": len(rows),
                    "col_count": len(header),
                    "rows": rows,
                    "row_pages": row_pages,
                    "representation_format": "markdown",
                    "representation": _rows_to_markdown(rows),
                    "extraction_confidence": 0.9,
                    "use_original_image": False,
                    "crop_image_ref": None,
                }
            ],
            "formulas": [],
            "figures": [],
        }

        t4 = build_t4_chunks(t2_fake, t3_fake)
        tbl_chunks = [c for c in t4["chunks"] if c["chunk_type"] == "table"]
        assert len(tbl_chunks) >= 2, f"{name} must split into >= 2 chunks"

        expected_header_line = "| " + " | ".join(header) + " |"
        collected_row_ids: list[str] = []
        for idx_c, ch in enumerate(tbl_chunks):
            assert ch["token_count"] <= MAX_ESTIMATED_TOKENS
            assert "split_table_rows" in ch["flags"]
            assert "exceeds_token_limit" not in ch["flags"]
            assert p_start <= ch["pdf_page_start"] <= ch["pdf_page_end"] <= p_end
            if caption and idx_c < len(tbl_chunks) - 1 or (caption and expected_header_line in ch["content"]):
                assert caption in ch["content"]
            if expected_header_line in ch["content"]:
                for line in ch["content"].splitlines():
                    if line.startswith(f"| {name}-R"):
                        collected_row_ids.append(line.split("|")[1].strip())

        assert collected_row_ids == [f"{name}-R{i:03d}" for i in range(body_count)]
        # Thứ tự trang không giảm dần giữa các mảnh liên tiếp
        for a, b in zip(tbl_chunks, tbl_chunks[1:]):
            assert a["pdf_page_start"] <= b["pdf_page_start"]
        assert "CHÚ THÍCH: Kiểm tra đủ chú thích ở mảnh cuối." in tbl_chunks[-1]["content"]


def test_terms_section_splits_on_numbered_term_boundaries_across_pages() -> None:
    """Mục 3 Thuật ngữ và định nghĩa trải dài nhiều trang với khoảng cách dòng hẹp (10.5pt < 12pt)
    phải tách đoạn tại ranh giới thuật ngữ 3.1..3.19, không tách nhầm các số đo như 3.5 mm hay 3.10 MPa.
    """
    raw_entries: list[tuple[int, str]] = []
    for idx in range(1, 19):
        page = 6 + (idx - 1) // 5  # phân bổ qua các trang 6..9
        raw_entries.append((page, f"3.{idx}"))
        raw_entries.append((page, f"Thuật ngữ kỹ thuật số {idx} (technical term {idx})"))
        if idx == 5:
            raw_entries.append((page, "Định nghĩa tổng hợp cho thuật ngữ kiểm thử có chiều dày tối thiểu"))
            raw_entries.append((page, "3.5 mm theo yêu cầu thiết kế chung và độ bền cơ học."))
        elif idx == 10:
            raw_entries.append((page, "Áp suất thử nghiệm duy trì ổn định trong buồng kín đạt mức"))
            raw_entries.append((page, "3.10 MPa khi đo ở điều kiện nhiệt độ tiêu chuẩn."))
        else:
            raw_entries.append(
                (
                    page,
                    f"Định nghĩa chi tiết của thuật ngữ số {idx} mô tả phạm vi áp dụng kỹ thuật, phương pháp thử nghiệm và điều kiện đo chuẩn xác trên mẫu.",
                )
            )

    raw_entries.append((9, "3.19 Thuật ngữ có tiêu đề cùng dòng"))
    raw_entries.append((9, "Nội dung giải thích tiếp theo cho thuật ngữ thứ mười chín."))

    pages_dict: dict[int, list[dict[str, Any]]] = {p: [] for p in range(6, 10)}
    y_by_page: dict[int, float] = {p: 100.0 for p in range(6, 10)}

    def add_line(page: int, text: str, bold: bool = False, size: float = 10.5) -> None:
        idx_on_page = len(pages_dict[page])
        y0 = y_by_page[page]
        ln = {
            **_make_line(idx_on_page, text, bold=bold, size=size),
            "bbox": [50.0, y0, 520.0, y0 + 11.0],
        }
        pages_dict[page].append(ln)
        y_by_page[page] = y0 + 21.5  # gap = 10.5pt (< 12.0pt)

    add_line(6, "3 Thuật ngữ và định nghĩa", bold=True, size=12.0)
    for page, text in raw_entries:
        add_line(page, text, bold=False, size=10.5)

    pages_meta = [
        {
            "pdf_page_index": p,
            "printed_page_label": str(p),
            "width": 595,
            "height": 842,
            "is_two_column": False,
            "body_lines": pages_dict[p],
            "removed_headers_footers": [],
            "removed_watermarks": [],
        }
        for p in range(6, 10)
    ]

    sec_obj = {
        "section_key": "main:3#3",
        "parent_section_key": None,
        "clause_no": "3",
        "title": "Thuật ngữ và định nghĩa",
        "heading_path": "3 Thuật ngữ và định nghĩa",
        "section_role": "main",
        "pdf_page_start": 6,
        "pdf_page_end": 9,
        "printed_page_start": "6",
        "printed_page_end": "9",
        "position": 0,
        "is_synthetic": False,
    }
    line_map = []
    for p in range(6, 10):
        for ln in pages_dict[p]:
            is_h = p == 6 and ln["line_index"] == 0
            line_map.append(
                {
                    "pdf_page_index": p,
                    "line_index": ln["line_index"],
                    "section_key": "main:3#3",
                    "is_heading": is_h,
                }
            )

    t2_fake = {"schema_version": "1.0.0", "pages": pages_meta, "tables": [], "formulas": [], "figures": []}
    t3_fake = {"sections": [sec_obj], "toc_reconciliation": {"toc_page_indices": []}, "line_section_map": line_map}

    t4 = build_t4_chunks(t2_fake, t3_fake)
    text_chunks = [c for c in t4["chunks"] if c["chunk_type"] == "text"]
    assert len(text_chunks) >= 2
    for ch in text_chunks:
        assert ch["token_count"] <= MAX_ESTIMATED_TOKENS
        assert "exceeds_token_limit" not in ch["flags"]
        assert "indivisible_oversized_unit" not in ch["flags"]

    merged = "\n".join(ch["content"] for ch in text_chunks)
    last_pos = -1
    for idx in range(1, 20):
        marker = f"3.{idx}"
        pos = merged.find(marker, last_pos + 1)
        assert pos > last_pos, f"Missing or out-of-order marker {marker}"
        last_pos = pos

    assert "\n3.5 mm" not in merged
    assert "tối thiểu 3.5 mm" in merged
    assert "\n3.10 MPa" not in merged
    assert "đạt mức 3.10 MPa" in merged







