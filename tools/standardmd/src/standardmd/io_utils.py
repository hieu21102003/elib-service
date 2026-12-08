"""Atomic file writes, SHA-256 verification, repo-boundary checks and manifest management."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from standardmd import SCHEMA_VERSION

STAGES = ("T0", "T1", "T2", "T3", "T4", "T5")


class ArtifactIntegrityError(RuntimeError):
    """Raised when an existing stage artifact is missing or fails SHA-256 verification."""


class WorkDirInsideRepoError(ValueError):
    """Raised when an output/work directory resides inside the git repository."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def find_repo_root(start: Path | None = None) -> Path | None:
    """Walk upward from `start` looking for a `.git` marker (dir or worktree file)."""
    current = (start or Path(__file__)).resolve()
    if current.is_file():
        current = current.parent
    for candidate in (current, *current.parents):
        if (candidate / ".git").exists():
            return candidate
    return None


def assert_outside_repo(work_dir: Path, repo_root: Path | None = None) -> Path:
    """Resolve `work_dir` and reject it if equal to or inside the repository root."""
    resolved_work = Path(os.path.realpath(work_dir))
    root = repo_root if repo_root is not None else find_repo_root()
    if root is not None:
        resolved_root = Path(os.path.realpath(root))
        if resolved_work == resolved_root or resolved_work.is_relative_to(resolved_root):
            raise WorkDirInsideRepoError(
                f"Thư mục làm việc phải nằm NGOÀI repository ({resolved_root}): {resolved_work}"
            )
    return resolved_work


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            buf = f.read(chunk_size)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def atomic_write_bytes(path: Path, data: bytes) -> str:
    """Write bytes atomically via temp file in target dir + fsync + os.replace; return sha256."""
    path.parent.mkdir(parents=True, exist_ok=True)
    digest = sha256_bytes(data)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise
    return digest


def atomic_write_json(path: Path, payload: Any) -> str:
    """Serialize JSON canonically (UTF-8, pretty) and write atomically; return sha256."""
    encoded = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    return atomic_write_bytes(path, encoded)


def read_verified_json(path: Path, expected_sha256: str | None) -> Any:
    """Read a JSON artifact and verify its SHA-256 against manifest if expected_sha256 is given."""
    if not path.is_file():
        raise ArtifactIntegrityError(f"Thiếu artifact bắt buộc: {path}")
    raw = path.read_bytes()
    actual = sha256_bytes(raw)
    if expected_sha256 is not None and actual != expected_sha256:
        raise ArtifactIntegrityError(
            f"Checksum artifact không khớp cho {path.name}: expected={expected_sha256}, actual={actual}"
        )
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ArtifactIntegrityError(f"JSON hỏng tại {path}: {exc}") from exc


def manifest_path(job_dir: Path) -> Path:
    return job_dir / "manifest.json"


def init_manifest(
    file_sha256: str,
    pipeline_version: str,
    source_filename: str,
    file_size_bytes: int,
    duplicate_filenames: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "pipeline_version": pipeline_version,
        "file_sha256": file_sha256,
        "source_filename": source_filename,
        "file_size_bytes": file_size_bytes,
        "page_count": None,
        "duplicate_filenames": list(duplicate_filenames or []),
        "created_at": utc_now_iso(),
        "updated_at": utc_now_iso(),
        "artifacts": {},
        "stages": {
            stage: {"status": "pending", "duration_ms": None, "updated_at": None, "error": None}
            for stage in STAGES
        },
    }


def load_manifest(job_dir: Path) -> dict[str, Any] | None:
    path = manifest_path(job_dir)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ArtifactIntegrityError(f"Không đọc được manifest {path}: {exc}") from exc


def save_manifest(job_dir: Path, manifest: dict[str, Any]) -> str:
    manifest["updated_at"] = utc_now_iso()
    return atomic_write_json(manifest_path(job_dir), manifest)


def record_stage_result(
    manifest: dict[str, Any],
    stage: str,
    status: str,
    artifact_relpath: str | None,
    artifact_sha256: str | None,
    duration_ms: int,
    error: str | None = None,
) -> None:
    manifest["stages"][stage] = {
        "status": status,
        "duration_ms": duration_ms,
        "updated_at": utc_now_iso(),
        "error": error,
    }
    if artifact_relpath is not None and artifact_sha256 is not None:
        manifest["artifacts"][stage] = {
            "path": artifact_relpath,
            "sha256": artifact_sha256,
        }
