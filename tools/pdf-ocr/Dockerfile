# Sidecar OCR GPU (RTX 3050 4GB+) cho elib-service
# Build: docker build -t elib-ocr ./tools/pdf-ocr
# Chạy kèm docker-compose.yml:
#   docker compose -f docker-compose.yml -f docker-compose.ocr.yml up -d --build

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    STORAGE_ROOT=/data/storage \
    PDF_OCR_HOST=0.0.0.0 \
    PDF_OCR_PORT=8100 \
    PDF_OCR_MODEL_DIR=/models

WORKDIR /app

# Font Unicode tiếng Việt + thư viện hệ thống tối thiểu cho opencv-python-headless
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     fonts-dejavu-core \
     fonts-liberation \
     libglib2.0-0 \
     libgl1 \
     libgomp1 \
  && rm -rf /var/lib/apt/lists/*

# User UID/GID 1000 khớp user `node` trong container elib-service để ghi chung /data/storage
RUN groupadd --gid 1000 appuser \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/sh appuser \
  && mkdir -p /data/storage /models \
  && chown -R appuser:appuser /data/storage /models /app

COPY pyproject.toml README.md ./
COPY src ./src

# 1. Cài PyTorch CUDA 12.4 (wheel đóng gói sẵn CUDA/cuDNN runtime cho RTX 3050/3060)
# 2. Cài gói lõi + vietocr (--no-deps để tránh xung đột pin cũ trên Python 3.12)
RUN pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124 \
  && pip install ".[vietocr]" \
  && pip install --no-deps vietocr \
  && python -c "import pathlib, rapidocr; (pathlib.Path(rapidocr.__file__).parent / 'models').mkdir(parents=True, exist_ok=True)" \
  && chown -R appuser:appuser /app "$(python -c 'import pathlib, rapidocr; print(pathlib.Path(rapidocr.__file__).parent)')"

USER appuser
EXPOSE 8100

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8100/health', timeout=3).read()" || exit 1

ENTRYPOINT ["pdf-ocr-server"]
