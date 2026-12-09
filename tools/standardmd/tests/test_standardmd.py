"""Synthetic PDF tests for standardmd T0-T5 (Brief section 8, zero copyrighted fixtures)."""

from __future__ import annotations

import json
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


