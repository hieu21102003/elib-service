"""OCR backends: RapidOCR PP-OCRv5 detection + VietOCR Vietnamese recognition."""

from __future__ import annotations

from dataclasses import dataclass
import logging
import os
from pathlib import Path
import shutil
import tempfile
from typing import Any, Protocol

import numpy as np
from PIL import Image
import requests
import yaml

from .dot_cleaner import erase_dot_leaders

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class OcrLine:
    """Single OCR text line in image pixel coordinates (top-left origin)."""

    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    score: float

    @property
    def height(self) -> float:
        return max(1.0, self.y1 - self.y0)

    @property
    def width(self) -> float:
        return max(1.0, self.x1 - self.x0)


class OcrBackend(Protocol):
    device_used: str
    peak_vram_mb: float | None

    def ocr_image(
        self,
        image: np.ndarray,
        *,
        dpi: int = 220,
        clean_dot_leaders: bool = True,
    ) -> list[OcrLine]: ...


def sort_lines_reading_order(lines: list[OcrLine]) -> list[OcrLine]:
    """Group lines that vertically overlap by >= 50% into rows, then sort left-to-right."""
    if len(lines) <= 1:
        return list(lines)

    ordered = sorted(lines, key=lambda ln: (ln.y0, ln.x0))
    rows: list[list[OcrLine]] = []

    for line in ordered:
        placed = False
        for row in rows:
            ref_y0 = min(item.y0 for item in row)
            ref_y1 = max(item.y1 for item in row)
            ref_h = max(1.0, ref_y1 - ref_y0)
            overlap = min(ref_y1, line.y1) - max(ref_y0, line.y0)
            min_h = min(ref_h, line.height)
            if overlap >= 0.5 * min_h:
                row.append(line)
                placed = True
                break
        if not placed:
            rows.append([line])

    rows.sort(key=lambda r: min(item.y0 for item in r))
    result: list[OcrLine] = []
    for row in rows:
        row.sort(key=lambda ln: ln.x0)
        result.extend(row)
    return result


def resolve_model_dir(model_dir: str | Path | None = None) -> Path:
    """Resolve persistent cache directory for VietOCR YAML configs and weights."""
    if model_dir is not None:
        return Path(model_dir).expanduser().resolve()
    env_dir = os.environ.get("PDF_OCR_MODEL_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".cache" / "pdf-ocr").resolve()


def _download_yaml_if_missing(url: str, dest: Path) -> dict[str, Any]:
    if not dest.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        resp = requests.get(url, timeout=30)
        resp.raise_for_status()
        tmp_path = dest.with_suffix(dest.suffix + ".tmp")
        tmp_path.write_bytes(resp.content)
        os.replace(tmp_path, dest)
    loaded = yaml.safe_load(dest.read_text(encoding="utf-8"))
    if not isinstance(loaded, dict):
        raise ValueError(f"Invalid VietOCR YAML config at {dest}")
    return loaded


def _load_vietocr_config_cached(model_name: str, model_dir: str | Path | None = None) -> Any:
    """Load VietOCR config & weights from local cache, downloading only on the first run."""
    from vietocr.tool.config import Cfg, url_config
    from vietocr.tool.utils import download_weights

    cache_root = resolve_model_dir(model_dir) / "vietocr"
    cache_root.mkdir(parents=True, exist_ok=True)

    base_url = f"https://vocr.vn/data/vietocr/config/{url_config['base']}"
    model_url = f"https://vocr.vn/data/vietocr/config/{url_config[model_name]}"

    base_cfg = _download_yaml_if_missing(base_url, cache_root / "base.yml")
    model_cfg = _download_yaml_if_missing(model_url, cache_root / f"{model_name}.yml")
    base_cfg.update(model_cfg)

    weights_dest = cache_root / f"{model_name}.pth"
    if not weights_dest.is_file():
        # Reuse existing temp weight file from earlier vietocr runs if present.
        legacy_temp = Path(tempfile.gettempdir()) / f"{model_name}.pth"
        if legacy_temp.is_file() and legacy_temp.stat().st_size > 1_000_000:
            shutil.copy2(legacy_temp, weights_dest)
            logger.info("Copied cached VietOCR weights from %s to %s", legacy_temp, weights_dest)
        else:
            weights_url = base_cfg["weights"]
            downloaded = Path(download_weights(weights_url))
            if downloaded.is_file() and downloaded.resolve() != weights_dest.resolve():
                shutil.copy2(downloaded, weights_dest)
                logger.info("Saved VietOCR weights to %s", weights_dest)

    base_cfg["weights"] = str(weights_dest)
    return Cfg(base_cfg)


def _detect_onnx_cuda_available() -> bool:
    try:
        import onnxruntime as ort

        return "CUDAExecutionProvider" in ort.get_available_providers()
    except Exception:
        return False


def _polygon_to_bbox(poly: Any) -> tuple[float, float, float, float] | None:
    arr = np.asarray(poly, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] < 2 or arr.shape[1] < 2:
        return None
    xs = arr[:, 0]
    ys = arr[:, 1]
    return float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())


def _pad_bbox_for_vietnamese(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    img_w: int,
    img_h: int,
) -> tuple[int, int, int, int]:
    """Expand detected line box so stacked Vietnamese diacritics & narrow page numbers aren't clipped."""
    box_w = max(1.0, x1 - x0)
    box_h = max(1.0, y1 - y0)
    pad_y = max(2, int(0.14 * box_h))
    # Narrow boxes (e.g. standalone 1-2 digit page numbers '4', '9', '28') need extra side margin.
    if box_w < 1.5 * box_h:
        pad_x = max(5, int(0.25 * box_h))
    else:
        pad_x = max(2, int(0.06 * box_h))
    cx0 = max(0, int(np.floor(x0)) - pad_x)
    cy0 = max(0, int(np.floor(y0)) - pad_y)
    cx1 = min(img_w, int(np.ceil(x1)) + pad_x)
    cy1 = min(img_h, int(np.ceil(y1)) + pad_y)
    return cx0, cy0, cx1, cy1


def _ensure_pillow_antialias() -> None:
    if not hasattr(Image, "ANTIALIAS"):
        Image.ANTIALIAS = Image.Resampling.LANCZOS  # type: ignore[attr-defined]


class VietOcrBackend:
    """RapidOCR PP-OCRv5 line detection + VietOCR Vietnamese recognition (CUDA/CPU)."""

    def __init__(
        self,
        *,
        device: str = "auto",
        det_model: str = "mobile",
        vietocr_model: str = "vgg_transformer",
        model_dir: str | Path | None = None,
        min_score: float = 0.3,
        batch_size: int | None = None,
    ) -> None:
        if device not in ("auto", "cpu", "cuda"):
            raise ValueError(f"Unsupported device: {device!r} (expected auto|cpu|cuda)")
        if det_model not in ("mobile", "server"):
            raise ValueError(f"Unsupported det_model: {det_model!r} (expected mobile|server)")
        if vietocr_model not in ("vgg_transformer", "vgg_seq2seq"):
            raise ValueError(
                f"Unsupported vietocr_model: {vietocr_model!r} "
                "(expected vgg_transformer|vgg_seq2seq)"
            )

        _ensure_pillow_antialias()
        import torch
        from rapidocr import EngineType, LangDet, ModelType, OCRVersion, RapidOCR
        from vietocr.tool.predictor import Predictor

        self._torch = torch
        self.min_score = float(min_score)
        self.det_model = det_model
        self.vietocr_model = vietocr_model

        cuda_available = bool(torch.cuda.is_available())
        if device == "cuda" and not cuda_available:
            logger.warning("torch.cuda is not available; falling back to CPU.")
            use_cuda = False
        elif device == "cpu":
            use_cuda = False
        else:
            use_cuda = cuda_available

        self.device_used = "cuda:0" if use_cuda else "cpu"
        self.batch_size = batch_size if batch_size is not None else (32 if use_cuda else 16)
        self.peak_vram_mb: float | None = 0.0 if use_cuda else None

        if use_cuda:
            torch.cuda.reset_peak_memory_stats()

        onnx_use_cuda = device != "cpu" and _detect_onnx_cuda_available()
        det_type = ModelType.SERVER if det_model == "server" else ModelType.MOBILE
        self._detector = RapidOCR(
            params={
                "Global.use_det": True,
                "Global.use_cls": False,
                "Global.use_rec": False,
                "Det.engine_type": EngineType.ONNXRUNTIME,
                "Det.lang_type": LangDet.CH,
                "Det.model_type": det_type,
                "Det.ocr_version": OCRVersion.PPOCRV5,
                "EngineConfig.onnxruntime.use_cuda": bool(onnx_use_cuda),
            }
        )

        config = _load_vietocr_config_cached(vietocr_model, model_dir=model_dir)
        config["cnn"]["pretrained"] = False
        config["device"] = self.device_used
        config["predictor"]["beamsearch"] = False
        self._predictor = Predictor(config)
        self._update_peak_vram()

    def _update_peak_vram(self) -> None:
        if self.device_used.startswith("cuda"):
            self.peak_vram_mb = round(
                self._torch.cuda.max_memory_allocated() / (1024.0 * 1024.0), 1
            )

    def _recognize_crops(self, crops: list[Image.Image]) -> tuple[list[str], list[float]]:
        if not crops:
            return [], []

        texts: list[str] = []
        probs: list[float] = []
        has_batch = callable(getattr(self._predictor, "predict_batch", None))

        with self._torch.inference_mode():
            if has_batch:
                for start in range(0, len(crops), self.batch_size):
                    chunk = crops[start : start + self.batch_size]
                    try:
                        chunk_texts, chunk_probs = self._predictor.predict_batch(
                            chunk, return_prob=True
                        )
                        texts.extend(str(t) for t in chunk_texts)
                        probs.extend(float(p) if p is not None else 1.0 for p in chunk_probs)
                    except Exception as exc:
                        logger.warning(
                            "VietOCR predict_batch failed (%s); falling back to single predict.",
                            exc,
                        )
                        for crop in chunk:
                            t, p = self._predictor.predict(crop, return_prob=True)
                            texts.append(str(t))
                            probs.append(float(p) if p is not None else 1.0)
            else:
                for crop in crops:
                    t, p = self._predictor.predict(crop, return_prob=True)
                    texts.append(str(t))
                    probs.append(float(p) if p is not None else 1.0)

        self._update_peak_vram()
        return texts, probs

    def ocr_image(
        self,
        image: np.ndarray,
        *,
        dpi: int = 220,
        clean_dot_leaders: bool = True,
    ) -> list[OcrLine]:
        """Optionally clean TOC dot leaders, detect boxes with RapidOCR, and read with VietOCR."""
        working = image
        if clean_dot_leaders:
            working, erased_chains = erase_dot_leaders(image, dpi=dpi)
            if erased_chains > 0:
                logger.info("Erased %d dot-leader chain(s) before OCR", erased_chains)

        img_h, img_w = working.shape[:2]
        output = self._detector(working)
        if output is None:
            return []

        boxes = getattr(output, "boxes", None)
        if boxes is None or len(boxes) == 0:
            return []

        bboxes: list[tuple[float, float, float, float]] = []
        crops: list[Image.Image] = []

        for poly in boxes:
            bbox = _polygon_to_bbox(poly)
            if bbox is None:
                continue
            x0, y0, x1, y1 = bbox
            if (x1 - x0) < 3 or (y1 - y0) < 6:
                continue
            cx0, cy0, cx1, cy1 = _pad_bbox_for_vietnamese(x0, y0, x1, y1, img_w, img_h)
            if cx1 <= cx0 or cy1 <= cy0:
                continue
            crop_arr = working[cy0:cy1, cx0:cx1]
            crops.append(Image.fromarray(crop_arr))
            bboxes.append((x0, y0, x1, y1))

        if not crops:
            return []

        texts, probs = self._recognize_crops(crops)
        lines: list[OcrLine] = []
        for (x0, y0, x1, y1), raw_text, raw_score in zip(bboxes, texts, probs):
            text = raw_text.strip()
            if not text:
                continue
            score = float(raw_score) if np.isfinite(raw_score) else 0.0
            if score < self.min_score:
                continue
            lines.append(OcrLine(text=text, x0=x0, y0=y0, x1=x1, y1=y1, score=score))

        return sort_lines_reading_order(lines)


class RapidOcrBackend:
    """RapidOCR-only backend (PP-OCRv5 det + Latin mobile rec; kept as optional fallback)."""

    def __init__(
        self,
        *,
        device: str = "auto",
        det_model: str = "mobile",
        min_score: float = 0.3,
    ) -> None:
        if device not in ("auto", "cpu", "cuda"):
            raise ValueError(f"Unsupported device: {device!r} (expected auto|cpu|cuda)")
        if det_model not in ("mobile", "server"):
            raise ValueError(f"Unsupported det_model: {det_model!r} (expected mobile|server)")

        self.min_score = float(min_score)
        self.det_model = det_model
        self.peak_vram_mb: float | None = None
        cuda_available = _detect_onnx_cuda_available()
        want_cuda = device == "cuda" or (device == "auto" and cuda_available)

        if device == "cuda" and not cuda_available:
            logger.warning(
                "CUDAExecutionProvider is not available in onnxruntime; falling back to CPU."
            )
            want_cuda = False

        self.device_used = "cpu"
        self._engine = self._init_engine(use_cuda=want_cuda, det_model=det_model)
        if want_cuda:
            self.device_used = "cuda"

    def _init_engine(self, *, use_cuda: bool, det_model: str) -> Any:
        from rapidocr import EngineType, LangDet, LangRec, ModelType, OCRVersion, RapidOCR

        det_type = ModelType.SERVER if det_model == "server" else ModelType.MOBILE
        params: dict[str, Any] = {
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.lang_type": LangDet.CH,
            "Det.model_type": det_type,
            "Det.ocr_version": OCRVersion.PPOCRV5,
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.lang_type": LangRec.LATIN,
            "Rec.model_type": ModelType.MOBILE,
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "EngineConfig.onnxruntime.use_cuda": bool(use_cuda),
        }

        try:
            engine = RapidOCR(params=params)
        except Exception as exc:
            if use_cuda:
                logger.warning(
                    "Failed to initialize RapidOCR with CUDA (%s); falling back to CPU.",
                    exc,
                )
                params["EngineConfig.onnxruntime.use_cuda"] = False
                engine = RapidOCR(params=params)
                self.device_used = "cpu"
                return engine
            raise
        return engine

    def ocr_image(
        self,
        image: np.ndarray,
        *,
        dpi: int = 220,
        clean_dot_leaders: bool = True,
    ) -> list[OcrLine]:
        """Run OCR on an RGB/BGR numpy image and return sorted OcrLine entries."""
        working = erase_dot_leaders(image, dpi=dpi)[0] if clean_dot_leaders else image
        output = self._engine(working)
        if output is None:
            return []

        boxes = getattr(output, "boxes", None)
        txts = getattr(output, "txts", None)
        scores = getattr(output, "scores", None)

        if boxes is None or txts is None or len(txts) == 0:
            return []

        score_list = list(scores) if scores is not None else [1.0] * len(txts)
        lines: list[OcrLine] = []
        for poly, raw_text, raw_score in zip(boxes, txts, score_list):
            text = str(raw_text).strip()
            if not text:
                continue
            try:
                score = float(raw_score)
            except (TypeError, ValueError):
                score = 0.0
            if score < self.min_score:
                continue
            bbox = _polygon_to_bbox(poly)
            if bbox is None:
                continue
            x0, y0, x1, y1 = bbox
            if x1 <= x0 or y1 <= y0:
                continue
            lines.append(OcrLine(text=text, x0=x0, y0=y0, x1=x1, y1=y1, score=score))

        return sort_lines_reading_order(lines)
