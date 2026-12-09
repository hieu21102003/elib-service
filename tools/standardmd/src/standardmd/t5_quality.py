"""T5: Versioned quality gates G1-G7 and final decision (`auto_ingest` | `needs_review` | `reject`)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from standardmd import SCHEMA_VERSION

THRESHOLDS_VERSION = "1.2.0"

DEFAULT_THRESHOLDS: dict[str, Any] = {
    "g2_min_text_coverage_ratio": 0.70,
    "g2_reject_text_coverage_ratio": 0.30,
    "g3_max_garbled_ratio": 0.02,
    "g3_reject_garbled_ratio": 0.10,
    "g3_max_broken_diacritic_ratio": 0.02,
    "g3_reject_broken_diacritic_ratio": 0.10,
    "g4_max_clause_gaps": 0,
    "g4_max_orphan_sections": 0,
    "g5_max_estimated_tokens": 1600,
    "g5_min_chunk_tokens_warn": 4,
    "g6_min_formula_confidence": 0.75,
}


def load_thresholds(path: Path | None = None) -> dict[str, Any]:
    merged = dict(DEFAULT_THRESHOLDS)
    if path is not None:
        override = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(override, dict):
            raise ValueError("File ngưỡng G1-G7 phải là JSON object.")
        merged.update(override)
    return merged


def _clause_sequence_gaps(sections: list[dict[str, Any]]) -> list[str]:
    """Check for missing integer numbers among sibling numbered clauses (e.g. 4.1 -> 4.3)."""
    gaps: list[str] = []
    siblings: dict[tuple[str | None, str], list[int]] = {}
    all_clause_nos: set[str] = set()
    for s in sections:
        cno = s.get("clause_no")
        if not cno:
            continue
        cno_str = str(cno)
        all_clause_nos.add(cno_str)
        parts = cno_str.split(".")
        if not parts[-1].isdigit():
            continue
        prefix = ".".join(parts[:-1])
        siblings.setdefault((s.get("parent_section_key"), prefix), []).append(int(parts[-1]))

    for (_, prefix), nums in siblings.items():
        uniq = sorted(set(nums))
        if len(uniq) < 2:
            continue
        for a, b in zip(uniq, uniq[1:]):
            if b - a > 1:
                for missing in range(a + 1, b):
                    label = f"{prefix}.{missing}" if prefix else str(missing)
                    if any(c == label or c.startswith(f"{label}.") for c in all_clause_nos):
                        continue
                    gaps.append(label)
    return gaps


def evaluate_t5_quality(
    t0_data: dict[str, Any],
    t1_data: dict[str, Any],
    t2_data: dict[str, Any],
    t3_data: dict[str, Any],
    t4_data: dict[str, Any],
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Evaluate G1-G7 quality gates and determine `auto_ingest` | `needs_review` | `reject`."""
    th = dict(DEFAULT_THRESHOLDS)
    if thresholds:
        th.update(thresholds)

    gates: dict[str, dict[str, Any]] = {}

    # G1: Metadata
    # - Chỉ reject (`fail`) khi hoàn toàn không tìm thấy mã candidate nào (`code_candidates` rỗng).
    # - Khi có mã candidate nhưng bị xung đột / mơ hồ -> `warn` (`needs_review`, đưa vào hàng đợi duyệt tay).
    g1_reasons = list(t0_data.get("ambiguity_reasons", []))
    code_candidates = t0_data.get("code_candidates", [])
    if not code_candidates:
        g1_status = "fail"
        if "missing_code_raw" not in g1_reasons:
            g1_reasons.append("missing_code_raw")
    elif not t0_data.get("selected_code_raw") or t0_data.get("needs_manual_review") or not (
        t0_data.get("selected_title_vi") or t0_data.get("selected_title_en")
    ):
        g1_status = "warn"
        if not t0_data.get("selected_code_raw") and "unresolved_code_conflict" not in g1_reasons:
            g1_reasons.append("unresolved_code_conflict")
    else:
        g1_status = "pass"
    gates["G1"] = {
        "gate": "G1",
        "name": "Metadata",
        "status": g1_status,
        "metrics": {
            "selected_code_raw": t0_data.get("selected_code_raw"),
            "selected_year": t0_data.get("selected_year"),
            "metadata_confidence": t0_data.get("metadata_confidence"),
            "needs_manual_review": t0_data.get("needs_manual_review"),
        },
        "thresholds": {"require_code": True, "require_year": True, "require_title": True},
        "reasons": g1_reasons,
    }

    # G2: Độ phủ chữ
    t1_sum = t1_data.get("summary", {})
    cov = float(t1_sum.get("text_coverage_ratio", 0.0))
    total_chars = int(t1_sum.get("total_chars", 0))
    img_only = int(t1_sum.get("image_only_pages", 0))
    g2_reasons: list[str] = []
    if total_chars == 0 or cov < float(th["g2_reject_text_coverage_ratio"]):
        g2_status = "fail"
        g2_reasons.append(f"text_coverage_too_low:{cov}")
    elif cov < float(th["g2_min_text_coverage_ratio"]) or img_only > 0:
        g2_status = "warn"
        if cov < float(th["g2_min_text_coverage_ratio"]):
            g2_reasons.append(f"text_coverage_below_threshold:{cov}")
        if img_only > 0:
            g2_reasons.append(f"image_only_pages:{img_only}")
    else:
        g2_status = "pass"
    gates["G2"] = {
        "gate": "G2",
        "name": "TextCoverage",
        "status": g2_status,
        "metrics": {
            "text_coverage_ratio": cov,
            "total_chars": total_chars,
            "blank_pages": int(t1_sum.get("blank_pages", 0)),
            "image_only_pages": img_only,
        },
        "thresholds": {
            "min_ratio": th["g2_min_text_coverage_ratio"],
            "reject_ratio": th["g2_reject_text_coverage_ratio"],
        },
        "reasons": g2_reasons,
    }

    # G3: Chữ rác / dấu vỡ
    garbled_ratio = float(t1_sum.get("garbled_ratio", 0.0))
    broken_ratio = float(t1_sum.get("broken_diacritic_ratio", 0.0))
    garbled_pages = int(t1_sum.get("garbled_pages", 0))
    broken_pages = int(t1_sum.get("broken_diacritic_pages", 0))
    g3_reasons: list[str] = []
    if garbled_ratio > float(th["g3_reject_garbled_ratio"]) or broken_ratio > float(th["g3_reject_broken_diacritic_ratio"]):
        g3_status = "fail"
        g3_reasons.append(f"garbled_or_broken_exceeds_reject:garbled={garbled_ratio},broken={broken_ratio}")
    elif (
        garbled_ratio > float(th["g3_max_garbled_ratio"])
        or broken_ratio > float(th["g3_max_broken_diacritic_ratio"])
        or garbled_pages > 0
        or broken_pages > 0
    ):
        g3_status = "warn"
        if garbled_ratio > float(th["g3_max_garbled_ratio"]) or garbled_pages > 0:
            g3_reasons.append(f"garbled_font_detected:pages={garbled_pages},ratio={garbled_ratio}")
        if broken_ratio > float(th["g3_max_broken_diacritic_ratio"]) or broken_pages > 0:
            g3_reasons.append(f"broken_diacritics_detected:pages={broken_pages},ratio={broken_ratio}")
    else:
        g3_status = "pass"
    gates["G3"] = {
        "gate": "G3",
        "name": "GarbledText",
        "status": g3_status,
        "metrics": {
            "garbled_ratio": garbled_ratio,
            "broken_diacritic_ratio": broken_ratio,
            "garbled_pages": garbled_pages,
            "broken_diacritic_pages": broken_pages,
        },
        "thresholds": {
            "max_garbled_ratio": th["g3_max_garbled_ratio"],
            "reject_garbled_ratio": th["g3_reject_garbled_ratio"],
            "max_broken_diacritic_ratio": th["g3_max_broken_diacritic_ratio"],
            "reject_broken_diacritic_ratio": th["g3_reject_broken_diacritic_ratio"],
        },
        "reasons": g3_reasons,
    }

    # G4: Cấu trúc
    sections = t3_data.get("sections", [])
    gaps = _clause_sequence_gaps(sections)
    sec_keys = {s["section_key"] for s in sections}
    orphans = [
        s["section_key"]
        for s in sections
        if s.get("clause_no") and "." in str(s["clause_no"]) and s.get("parent_section_key") not in sec_keys
    ]
    g4_reasons: list[str] = []
    if len(gaps) > int(th["g4_max_clause_gaps"]):
        g4_reasons.append(f"clause_sequence_gaps:{','.join(gaps[:10])}")
    if len(orphans) > int(th["g4_max_orphan_sections"]):
        g4_reasons.append(f"orphan_sections:{len(orphans)}")
    g4_status = "warn" if g4_reasons else "pass"
    gates["G4"] = {
        "gate": "G4",
        "name": "Structure",
        "status": g4_status,
        "metrics": {
            "section_count": len(sections),
            "synthetic_section_count": sum(1 for s in sections if s.get("is_synthetic")),
            "clause_gaps": gaps,
            "orphan_section_count": len(orphans),
            "has_printed_toc": bool(t3_data.get("toc_reconciliation", {}).get("has_printed_toc")),
        },
        "thresholds": {
            "max_clause_gaps": th["g4_max_clause_gaps"],
            "max_orphan_sections": th["g4_max_orphan_sections"],
        },
        "reasons": g4_reasons,
    }

    # G5: Chunks
    chunks = t4_data.get("chunks", [])
    empty_chunks = [c["chunk_key"] for c in chunks if not str(c.get("content", "")).strip()]
    oversized = [c["chunk_key"] for c in chunks if "exceeds_token_limit" in c.get("flags", [])]
    g5_reasons: list[str] = []
    if len(chunks) == 0 or empty_chunks:
        g5_status = "fail"
        g5_reasons.append("empty_or_zero_chunks")
    elif oversized:
        g5_status = "warn"
        g5_reasons.append(f"chunks_exceed_max_tokens:{len(oversized)}")
    else:
        g5_status = "pass"
    gates["G5"] = {
        "gate": "G5",
        "name": "Chunks",
        "status": g5_status,
        "metrics": {
            "chunk_count": len(chunks),
            "empty_chunk_count": len(empty_chunks),
            "oversized_chunk_count": len(oversized),
            "max_token_count": max((int(c["token_count"]) for c in chunks), default=0),
        },
        "thresholds": {
            "max_estimated_tokens": th["g5_max_estimated_tokens"],
        },
        "reasons": g5_reasons,
    }

    # G6: Bảng & Công thức
    tables = t2_data.get("tables", [])
    formulas = t2_data.get("formulas", [])
    bad_tables = [t["artifact_key"] for t in tables if int(t.get("row_count", 0)) < 1 or int(t.get("col_count", 0)) < 1]
    missing_formula_crops = [
        f["artifact_key"]
        for f in formulas
        if float(f.get("extraction_confidence") or 0) < float(th["g6_min_formula_confidence"])
        and (not f.get("use_original_image") or not f.get("crop_image_ref"))
    ]
    g6_reasons: list[str] = []
    if bad_tables or missing_formula_crops:
        g6_status = "warn"
        if bad_tables:
            g6_reasons.append(f"invalid_tables:{len(bad_tables)}")
        if missing_formula_crops:
            g6_reasons.append(f"missing_formula_crops:{len(missing_formula_crops)}")
    else:
        g6_status = "pass"
    gates["G6"] = {
        "gate": "G6",
        "name": "TablesAndFormulas",
        "status": g6_status,
        "metrics": {
            "table_count": len(tables),
            "formula_count": len(formulas),
            "crop_formula_count": sum(1 for f in formulas if f.get("use_original_image")),
            "bad_table_count": len(bad_tables),
            "missing_formula_crop_count": len(missing_formula_crops),
        },
        "thresholds": {
            "min_formula_confidence": th["g6_min_formula_confidence"],
        },
        "reasons": g6_reasons,
    }

    # G7: Viện dẫn (không chặn nạp trong T5)
    citations = t3_data.get("citations", [])
    gates["G7"] = {
        "gate": "G7",
        "name": "Citations",
        "status": "pass",
        "metrics": {
            "citation_count": len(citations),
            "unique_raw_targets": len({c["target_code_raw"] for c in citations}),
        },
        "thresholds": {"non_blocking": True},
        "reasons": [],
    }

    statuses = [g["status"] for g in gates.values()]
    all_reasons = [f"{g_name}:{r}" for g_name, g in gates.items() for r in g["reasons"]]
    if "fail" in statuses:
        decision = "reject"
    elif "warn" in statuses:
        decision = "needs_review"
    else:
        decision = "auto_ingest"

    return {
        "schema_version": SCHEMA_VERSION,
        "thresholds_version": THRESHOLDS_VERSION,
        "thresholds": th,
        "gates": gates,
        "decision": decision,
        "reasons": all_reasons,
    }
