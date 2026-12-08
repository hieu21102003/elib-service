"""Pipeline orchestrator for T0-T5 with resume, checksum verification and stage re-entry."""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from standardmd import DEFAULT_PIPELINE_VERSION
from standardmd.io_utils import (
    STAGES,
    ArtifactIntegrityError,
    assert_outside_repo,
    atomic_write_json,
    init_manifest,
    load_manifest,
    read_verified_json,
    record_stage_result,
    save_manifest,
    sha256_file,
)
from standardmd.t0_scan import ScannedFile, extract_t0_metadata, scan_pdf_directory
from standardmd.t1_probe import probe_pdf_pages
from standardmd.t2_extract import extract_t2_raw
from standardmd.t3_structure import build_t3_structure
from standardmd.t4_chunker import build_t4_chunks
from standardmd.t5_quality import evaluate_t5_quality, load_thresholds

ARTIFACT_FILENAMES: dict[str, str] = {
    "T0": "t0.json",
    "T1": "t1.json",
    "T2": "t2-raw.json",
    "T3": "t3-structure.json",
    "T4": "t4-chunks.json",
    "T5": "t5-quality.json",
}


def _stage_index(stage: str) -> int:
    if stage not in STAGES:
        raise ValueError(f"Tầng không hợp lệ: {stage} (hợp lệ: {', '.join(STAGES)})")
    return STAGES.index(stage)


def run_pipeline_for_job(
    *,
    pdf_path: Path | None,
    file_sha256: str,
    source_filename: str,
    file_size_bytes: int,
    duplicate_filenames: list[str] | None,
    work_dir: Path,
    pipeline_version: str = DEFAULT_PIPELINE_VERSION,
    from_stage: str | None = None,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run or resume T0-T5 for a single SHA-256 job directory outside the git repo."""
    resolved_work = assert_outside_repo(work_dir)
    job_dir = resolved_work / "jobs" / file_sha256 / pipeline_version
    job_dir.mkdir(parents=True, exist_ok=True)

    manifest = load_manifest(job_dir)
    if manifest is None:
        manifest = init_manifest(
            file_sha256=file_sha256,
            pipeline_version=pipeline_version,
            source_filename=source_filename,
            file_size_bytes=file_size_bytes,
            duplicate_filenames=duplicate_filenames,
        )
        save_manifest(job_dir, manifest)
    else:
        if manifest.get("file_sha256") != file_sha256 or manifest.get("pipeline_version") != pipeline_version:
            raise ArtifactIntegrityError(
                f"Manifest không khớp khóa job ({file_sha256}/{pipeline_version}) tại {job_dir}"
            )

    min_rerun_idx = _stage_index(from_stage) if from_stage else None

    def load_or_run(stage: str, producer: Any) -> Any:
        idx = _stage_index(stage)
        stage_info = manifest["stages"].get(stage, {})
        art_info = manifest["artifacts"].get(stage)
        rel_name = ARTIFACT_FILENAMES[stage]
        art_path = job_dir / rel_name

        must_run = min_rerun_idx is not None and idx >= min_rerun_idx
        if not must_run and stage_info.get("status") == "completed":
            if not art_info:
                raise ArtifactIntegrityError(f"Manifest thiếu checksum cho tầng {stage} đã completed.")
            return read_verified_json(art_path, art_info["sha256"])

        # Nếu before from_stage: bắt buộc đọc từ artifact đã có, không chạy lại
        if min_rerun_idx is not None and idx < min_rerun_idx:
            if not art_info:
                raise ArtifactIntegrityError(f"Không thể chạy từ {from_stage}: thiếu artifact {stage}.")
            return read_verified_json(art_path, art_info["sha256"])

        t_start = time.perf_counter()
        try:
            data = producer()
            digest = atomic_write_json(art_path, data)
            # Không cho phép ghi đè artifact T2 đã tồn tại bằng checksum khác
            if stage == "T2" and art_info and art_info.get("sha256") and art_info["sha256"] != digest:
                raise ArtifactIntegrityError(
                    f"Artifact T2 bất biến bị thay đổi checksum: old={art_info['sha256']}, new={digest}"
                )
            duration_ms = int((time.perf_counter() - t_start) * 1000)
            if stage == "T0" and isinstance(data, dict):
                manifest["page_count"] = data.get("page_count")
            record_stage_result(manifest, stage, "completed", rel_name, digest, duration_ms)
            save_manifest(job_dir, manifest)
            return data
        except BaseException as exc:
            duration_ms = int((time.perf_counter() - t_start) * 1000)
            record_stage_result(manifest, stage, "failed", None, None, duration_ms, error=str(exc))
            save_manifest(job_dir, manifest)
            raise

    def require_pdf() -> Path:
        if pdf_path is None or not pdf_path.is_file():
            raise FileNotFoundError(f"Thiếu file PDF nguồn để chạy trích xuất: {pdf_path}")
        return pdf_path

    t0_data = load_or_run(
        "T0",
        lambda: extract_t0_metadata(
            require_pdf(),
            file_sha256=file_sha256,
            source_filename=source_filename,
            duplicate_filenames=duplicate_filenames,
        ),
    )
    t1_data = load_or_run("T1", lambda: probe_pdf_pages(require_pdf()))
    t2_data = load_or_run("T2", lambda: extract_t2_raw(require_pdf(), job_dir, t1_data))
    t3_data = load_or_run("T3", lambda: build_t3_structure(t2_data, t1_data))
    t4_data = load_or_run("T4", lambda: build_t4_chunks(t2_data, t3_data))
    t5_data = load_or_run(
        "T5",
        lambda: evaluate_t5_quality(t0_data, t1_data, t2_data, t3_data, t4_data, thresholds=thresholds),
    )

    return {
        "job_dir": str(job_dir),
        "file_sha256": file_sha256,
        "pipeline_version": pipeline_version,
        "source_filename": source_filename,
        "decision": t5_data["decision"],
        "manifest": manifest,
    }


def run_pipeline_directory(
    *,
    input_dir: Path,
    work_dir: Path,
    pipeline_version: str = DEFAULT_PIPELINE_VERSION,
    from_stage: str | None = None,
    thresholds_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Scan `input_dir` (read-only) and run T0-T5 for every unique PDF."""
    resolved_work = assert_outside_repo(work_dir)
    thresholds = load_thresholds(thresholds_path) if thresholds_path else None
    scanned: list[ScannedFile] = scan_pdf_directory(input_dir)
    results: list[dict[str, Any]] = []
    for item in scanned:
        res = run_pipeline_for_job(
            pdf_path=item.path,
            file_sha256=item.file_sha256,
            source_filename=item.relative_name,
            file_size_bytes=item.file_size_bytes,
            duplicate_filenames=item.duplicate_filenames,
            work_dir=resolved_work,
            pipeline_version=pipeline_version,
            from_stage=from_stage,
            thresholds=thresholds,
        )
        results.append(res)
    return results


def run_pipeline_from_existing_job(
    *,
    job_dir: Path,
    work_dir: Path,
    from_stage: str = "T3",
    thresholds_path: Path | None = None,
) -> dict[str, Any]:
    """Re-run T3/T4/T5 on an existing job directory without touching any PDF."""
    if _stage_index(from_stage) < _stage_index("T3"):
        raise ValueError("Chạy lại không cần PDF chỉ hỗ trợ từ T3, T4 hoặc T5.")
    manifest = load_manifest(job_dir)
    if manifest is None:
        raise ArtifactIntegrityError(f"Không tìm thấy manifest.json tại {job_dir}")
    thresholds = load_thresholds(thresholds_path) if thresholds_path else None
    return run_pipeline_for_job(
        pdf_path=None,
        file_sha256=manifest["file_sha256"],
        source_filename=manifest["source_filename"],
        file_size_bytes=int(manifest["file_size_bytes"]),
        duplicate_filenames=manifest.get("duplicate_filenames", []),
        work_dir=work_dir,
        pipeline_version=manifest["pipeline_version"],
        from_stage=from_stage,
        thresholds=thresholds,
    )


def verify_single_pdf(pdf_path: Path, work_dir: Path, pipeline_version: str = DEFAULT_PIPELINE_VERSION) -> dict[str, Any]:
    digest = sha256_file(pdf_path)
    return run_pipeline_for_job(
        pdf_path=pdf_path,
        file_sha256=digest,
        source_filename=pdf_path.name,
        file_size_bytes=pdf_path.stat().st_size,
        duplicate_filenames=[],
        work_dir=work_dir,
        pipeline_version=pipeline_version,
    )
