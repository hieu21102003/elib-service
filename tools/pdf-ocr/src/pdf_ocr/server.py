"""Stdlib HTTP sidecar server for elib-service GPU OCR (sequential, zero extra deps)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import sys
import threading
from typing import Any, Callable

from .engine import OcrBackend
from .pipeline import SearchablePdfStats, create_backend, make_searchable_pdf

logger = logging.getLogger(__name__)

MAX_BODY_BYTES = 64 * 1024


def resolve_safe_storage_path(storage_root: Path, rel_path: str) -> Path:
    """Validate that rel_path is a clean relative path staying strictly inside storage_root."""
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ValueError("Path must be a non-empty relative string")
    raw = rel_path.strip()
    if raw.startswith(("/", "\\")) or Path(raw).is_absolute():
        raise ValueError("Absolute paths are not allowed")
    segments = raw.replace("\\", "/").split("/")
    if any(seg in ("", "..", ".") for seg in segments):
        raise ValueError("Path traversal segments are not allowed")
    root_resolved = storage_root.resolve()
    target = (root_resolved / Path(*segments)).resolve()
    if target == root_resolved or root_resolved not in target.parents:
        raise ValueError("Resolved path escapes STORAGE_ROOT")
    return target


class OcrServerState:
    """Holds shared OCR backend and sequential lock so RTX 3050 4GB never OOMs."""

    def __init__(
        self,
        *,
        storage_root: Path,
        device: str = "auto",
        recognizer: str = "vietocr",
        vietocr_model: str = "vgg_transformer",
        det_model: str = "mobile",
        model_dir: str | Path | None = None,
        backend: OcrBackend | None = None,
        backend_factory: Callable[[], OcrBackend] | None = None,
        ocr_runner: Callable[..., SearchablePdfStats] | None = None,
    ) -> None:
        self.storage_root = storage_root.resolve()
        self.device = device
        self.recognizer = recognizer
        self.vietocr_model = vietocr_model
        self.det_model = det_model
        self.model_dir = model_dir
        self._backend = backend
        self._backend_factory = backend_factory
        self._ocr_runner = ocr_runner or make_searchable_pdf
        self._lock = threading.Lock()
        self.busy = False

    def get_backend(self) -> OcrBackend:
        if self._backend is None:
            if self._backend_factory is not None:
                self._backend = self._backend_factory()
            else:
                self._backend = create_backend(
                    recognizer=self.recognizer,
                    device=self.device,
                    det_model=self.det_model,
                    vietocr_model=self.vietocr_model,
                    model_dir=self.model_dir,
                )
        return self._backend

    def health_payload(self) -> dict[str, Any]:
        loaded = self._backend is not None
        device_used = self._backend.device_used if self._backend is not None else self.device
        peak_vram_mb = (
            getattr(self._backend, "peak_vram_mb", None) if self._backend is not None else None
        )
        return {
            "status": "ok",
            "service": "elib-ocr",
            "recognizer": self.recognizer,
            "vietocr_model": self.vietocr_model if self.recognizer == "vietocr" else None,
            "det_model": self.det_model,
            "device": device_used,
            "model_loaded": loaded,
            "peak_vram_mb": peak_vram_mb,
            "busy": self.busy,
        }

    def run_ocr(self, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        input_rel = payload.get("input_rel_path")
        output_rel = payload.get("output_rel_path")
        try:
            in_abs = resolve_safe_storage_path(self.storage_root, str(input_rel or ""))
            out_abs = resolve_safe_storage_path(self.storage_root, str(output_rel or ""))
        except ValueError as exc:
            return 400, {"error": str(exc)}

        if in_abs == out_abs:
            return 400, {"error": "output_rel_path must differ from input_rel_path"}
        if not in_abs.is_file():
            return 404, {"error": f"Input file not found: {input_rel}"}

        dpi = int(payload.get("dpi", 220))
        if dpi < 72 or dpi > 600:
            return 400, {"error": f"Invalid dpi: {dpi} (expected 72..600)"}

        force = bool(payload.get("force", False))
        clean_dot_leaders = bool(payload.get("clean_dot_leaders", True))
        min_existing_chars = int(payload.get("min_existing_chars", 40))

        with self._lock:
            self.busy = True
            try:
                logger.info(
                    "OCR start: input=%s output=%s dpi=%d force=%s",
                    input_rel,
                    output_rel,
                    dpi,
                    force,
                )

                def on_progress(
                    page_num: int, total_pages: int, line_count: int, elapsed_s: float
                ) -> None:
                    if page_num == 1 or page_num == total_pages or page_num % 5 == 0:
                        logger.info(
                            "OCR progress: %s page %d/%d (%d lines, %.2fs)",
                            input_rel,
                            page_num,
                            total_pages,
                            line_count,
                            elapsed_s,
                        )

                backend = self.get_backend()
                stats = self._ocr_runner(
                    in_abs,
                    out_abs,
                    dpi=dpi,
                    skip_existing_text=not force,
                    min_existing_chars=min_existing_chars,
                    device=self.device,
                    recognizer=self.recognizer,
                    vietocr_model=self.vietocr_model,
                    det_model=self.det_model,
                    model_dir=self.model_dir,
                    clean_dot_leaders=clean_dot_leaders,
                    skip_output_if_no_ocr=True,
                    backend=backend,
                    progress_callback=on_progress,
                )
                logger.info(
                    "OCR done: input=%s written=%s ocr_pages=%d/%d lines=%d elapsed=%.1fs vram=%sMB",
                    input_rel,
                    stats.written,
                    stats.ocr_pages,
                    stats.total_pages,
                    stats.total_lines,
                    stats.elapsed_s,
                    stats.peak_vram_mb,
                )
                return 200, stats.to_dict()
            except Exception as exc:
                logger.exception("OCR processing failed for %s", input_rel)
                clean_msg = str(exc).replace(str(self.storage_root), "<storage>")
                return 500, {"error": clean_msg[:500]}
            finally:
                self.busy = False


def make_handler(state: OcrServerState) -> type[BaseHTTPRequestHandler]:
    class OcrRequestHandler(BaseHTTPRequestHandler):
        def _send_json(self, status_code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            try:
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                logger.warning(
                    "Client disconnected before receiving %d response for %s",
                    status_code,
                    self.path,
                )

        def log_message(self, format: str, *args: Any) -> None:
            logger.info("%s - %s", self.address_string(), format % args)

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self._send_json(200, state.health_payload())
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path != "/ocr-pdf":
                self._send_json(404, {"error": "Not found"})
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length"})
                return

            if content_length <= 0 or content_length > MAX_BODY_BYTES:
                self._send_json(400, {"error": "Invalid request body size"})
                return

            try:
                raw_body = self.rfile.read(content_length)
                payload = json.loads(raw_body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("JSON body must be an object")
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON body: {exc}"})
                return

            status_code, response_body = state.run_ocr(payload)
            self._send_json(status_code, response_body)

    return OcrRequestHandler


def create_server(host: str, port: int, state: OcrServerState) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), make_handler(state))


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="[elib-ocr] %(levelname)s: %(message)s",
        stream=sys.stderr,
    )
    host = os.environ.get("PDF_OCR_HOST", "0.0.0.0")
    port = int(os.environ.get("PDF_OCR_PORT", "8100"))
    storage_root = Path(os.environ.get("STORAGE_ROOT", "/data/storage"))
    device = os.environ.get("PDF_OCR_DEVICE", "auto")
    recognizer = os.environ.get("PDF_OCR_RECOGNIZER", "vietocr")
    vietocr_model = os.environ.get("PDF_OCR_VIETOCR_MODEL", "vgg_transformer")
    det_model = os.environ.get("PDF_OCR_DET_MODEL", "mobile")
    model_dir = os.environ.get("PDF_OCR_MODEL_DIR", "").strip() or None
    warmup = os.environ.get("PDF_OCR_WARMUP", "false").lower() in ("1", "true", "yes")

    state = OcrServerState(
        storage_root=storage_root,
        device=device,
        recognizer=recognizer,
        vietocr_model=vietocr_model,
        det_model=det_model,
        model_dir=model_dir,
    )
    if warmup:
        logger.info("Warming up OCR backend (%s/%s on %s)...", recognizer, vietocr_model, device)
        state.get_backend()

    server = create_server(host, port, state)
    logger.info("elib-ocr listening on %s:%d (storage_root=%s)", host, port, storage_root)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
