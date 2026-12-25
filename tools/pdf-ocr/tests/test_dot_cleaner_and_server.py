"""Unit tests for dot-leader removal and the stdlib HTTP OCR sidecar server."""

from __future__ import annotations

import json
from pathlib import Path
import threading
import urllib.error
import urllib.request

import numpy as np
import pytest

from pdf_ocr.dot_cleaner import erase_dot_leaders
from pdf_ocr.pipeline import SearchablePdfStats
from pdf_ocr.server import OcrServerState, create_server, resolve_safe_storage_path


def test_erase_dot_leaders_removes_dots_and_preserves_original_array() -> None:
    img = np.full((120, 600, 3), 255, dtype=np.uint8)
    # Simulated left title stroke block (tall, must NOT be erased)
    img[40:64, 30:110] = 20
    # Simulated right page number block (tall, must NOT be erased)
    img[40:64, 520:545] = 20
    # Simulated horizontal dot leader between x=130 and x=490
    for x in range(130, 490, 14):
        img[56:61, x : x + 4] = 20

    original_snapshot = img.copy()
    cleaned, erased_chains = erase_dot_leaders(img, dpi=220)

    # Original image must remain untouched.
    assert np.array_equal(img, original_snapshot)
    assert erased_chains == 1
    # Title and page number stay dark.
    assert int(cleaned[45:60, 40:100].mean()) < 50
    assert int(cleaned[45:60, 522:543].mean()) < 50
    # Dot leader region is wiped white.
    assert int(cleaned[55:62, 130:490].min()) == 255


def test_erase_dot_leaders_keeps_dots_under_tall_text() -> None:
    img = np.full((120, 600, 3), 255, dtype=np.uint8)
    # Solid dark bar right above the dots (simulating Vietnamese diacritics/body)
    img[42:52, 130:490] = 20
    for x in range(130, 490, 14):
        img[56:61, x : x + 4] = 20

    cleaned, erased_chains = erase_dot_leaders(img, dpi=220)
    assert erased_chains == 0
    assert int(cleaned[57:60, 131:133].mean()) < 50


def test_resolve_safe_storage_path_blocks_traversal(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        resolve_safe_storage_path(tmp_path, "../secret.pdf")
    with pytest.raises(ValueError):
        resolve_safe_storage_path(tmp_path, "originals/../../etc/passwd")
    with pytest.raises(ValueError):
        resolve_safe_storage_path(tmp_path, "/abs/path.pdf")
    with pytest.raises(ValueError):
        resolve_safe_storage_path(tmp_path, "")

    safe = resolve_safe_storage_path(tmp_path, "originals/doc1/v1/file.pdf")
    assert safe == (tmp_path / "originals" / "doc1" / "v1" / "file.pdf").resolve()


def test_http_server_health_and_ocr_pdf_endpoint(tmp_path: Path) -> None:
    src = tmp_path / "originals" / "d1" / "v1" / "f1.pdf"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"%PDF-1.4 fake")

    def fake_runner(in_abs: Path, out_abs: Path, **_kwargs: object) -> SearchablePdfStats:
        cb = _kwargs.get("progress_callback")
        assert callable(cb)
        cb(1, 2, 10, 0.05)
        out_abs.parent.mkdir(parents=True, exist_ok=True)
        out_abs.write_bytes(b"%PDF-1.4 searchable")
        return SearchablePdfStats(
            input_path=str(in_abs),
            output_path=str(out_abs),
            written=True,
            total_pages=2,
            ocr_pages=2,
            skipped_pages=0,
            total_lines=20,
            elapsed_s=0.1,
            ms_per_page=50.0,
            device_used="cpu",
            recognizer="vietocr",
            vietocr_model="vgg_transformer",
            det_model="mobile",
            dpi=220,
            clean_dot_leaders=True,
            peak_vram_mb=None,
            font_path="arial.ttf",
            input_bytes=src.stat().st_size,
            output_bytes=out_abs.stat().st_size,
        )

    class FakeBackend:
        device_used = "cpu"
        peak_vram_mb = None

        def ocr_image(self, image: np.ndarray, **_kwargs: object) -> list[object]:
            return []

    state = OcrServerState(
        storage_root=tmp_path,
        backend=FakeBackend(),  # type: ignore[arg-type]
        ocr_runner=fake_runner,
    )
    server = create_server("127.0.0.1", 0, state)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as resp:
            assert resp.status == 200
            health = json.loads(resp.read().decode("utf-8"))
            assert health["status"] == "ok"
            assert health["service"] == "elib-ocr"

        # Path traversal must be rejected with 400.
        bad_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/ocr-pdf",
            data=json.dumps({"input_rel_path": "../x.pdf", "output_rel_path": "out.pdf"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            urllib.request.urlopen(bad_req, timeout=5)
        assert exc_info.value.code == 400

        # Missing input file returns 404.
        missing_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/ocr-pdf",
            data=json.dumps(
                {"input_rel_path": "originals/missing.pdf", "output_rel_path": "searchable/out.pdf"}
            ).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as exc_info2:
            urllib.request.urlopen(missing_req, timeout=5)
        assert exc_info2.value.code == 404

        # Valid call returns 200 with written=True.
        ok_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/ocr-pdf",
            data=json.dumps(
                {
                    "input_rel_path": "originals/d1/v1/f1.pdf",
                    "output_rel_path": "searchable/d1/v1/f1.pdf",
                }
            ).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(ok_req, timeout=5) as resp:
            assert resp.status == 200
            body = json.loads(resp.read().decode("utf-8"))
            assert body["written"] is True
            assert body["ocr_pages"] == 2
        assert (tmp_path / "searchable" / "d1" / "v1" / "f1.pdf").is_file()
    finally:
        server.shutdown()
        server.server_close()
