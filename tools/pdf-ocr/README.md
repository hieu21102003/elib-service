# `pdf-ocr` — Chuyển PDF scan thành Searchable PDF (miễn phí, không AGPL)

Công cụ dòng lệnh Python độc lập dùng **RapidOCR (PP-OCRv5 detection)** để dò khung dòng chữ và **VietOCR (`vgg_transformer` / `vgg_seq2seq`)** để nhận diện tiếng Việt đầy đủ dấu, sau đó nhúng một **lớp text Unicode vô hình** (`3 Tr`) đúng tọa độ lên trang ảnh PDF gốc bằng `reportlab` + `pypdf`.

> **Vì sao dùng RapidOCR det + VietOCR rec?**
> Kiểm chứng thực tế trên `qd822-ttg.pdf` cho thấy model `latin_PP-OCRv5_rec_mobile.onnx` làm mất/hỏng dấu tiếng Việt (`Điều 1` → `Diu 1`, `Cộng hòa` → `CNG HOÀ`). Trong khi đó, kết hợp bộ dò khung **RapidOCR PP-OCRv5 det** (chỉ 4.6 MB) với bộ đọc chữ **VietOCR** giữ dấu tiếng Việt chính xác và chạy rất gọn trên **RTX 3050 4GB VRAM** (~1–1.5 GB VRAM thực tế, có tự động fallback CPU).

## Mục đích
- Tạo PDF có thể **bôi đen, copy tiếng Việt chuẩn, Ctrl+F** trên mọi trình duyệt và PDF.js (tương tự tính năng "Recognizing text" của Chrome).
- Giúp pipeline mục lục (`src/toc/`) và pipeline RAG (`tools/standardmd/`) đọc thẳng text layer từ PDF mà không cần OCR lại.
- Chỉ sử dụng thư viện mã nguồn mở giấy phép thoáng (MIT / BSD / Apache-2.0), **không dùng PyMuPDF / AGPL**.

## Cài đặt (Python 3.12+)

```bash
cd tools/pdf-ocr
python -m venv .venv
# Windows:
.venv\Scripts\activate
# Linux / macOS:
# source .venv/bin/activate

# 1. Cài gói lõi + dev test
pip install -e ".[dev,vietocr]"

# 2. Cài PyTorch GPU (khuyến nghị cho RTX 3050 4GB / RTX 3060; wheel đã đóng gói sẵn CUDA runtime)
pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124
# (Nếu chạy CPU thuần thì bỏ --index-url hoặc dùng .../whl/cpu)

# 3. Cài vietocr với --no-deps để tránh pin cũ (pillow/lmdb/albumentations) xung đột Python 3.12
pip install --no-deps vietocr
```

> Lần chạy đầu tiên, `rapidocr` (~4.6 MB) và `vietocr` (~90 MB) sẽ tự tải trọng số về cache cục bộ (cần kết nối mạng một lần duy nhất).

## Sử dụng

### Chuyển 1 file PDF (mặc định dùng `vietocr` + `vgg_transformer` + `--device auto`)
```bash
pdf-ocr input.pdf -o output.searchable.pdf
```

### Các tùy chọn thường dùng
```bash
# Chỉ OCR một số trang để kiểm tra nhanh
pdf-ocr input.pdf -o output.pdf --pages 1-10

# Dùng model VietOCR nhẹ/nhanh hơn (vgg_seq2seq)
pdf-ocr input.pdf -o output.pdf --vietocr-model vgg_seq2seq

# Tăng độ phân giải & dùng detector server cho bản scan mờ
pdf-ocr input.pdf -o output.pdf --dpi 250 --det-model server

# Ép OCR lại cả các trang đã có sẵn text layer (ví dụ PDF OCR cũ bị rác chữ)
pdf-ocr input.pdf -o output.pdf --force

# Chọn thiết bị (auto | cpu | cuda) và in tóm tắt JSON (gồm peak_vram_mb)
pdf-ocr input.pdf -o output.pdf --device auto --json

# Quay lại RapidOCR Latin thuần nếu tài liệu 100% tiếng Anh và không muốn cài PyTorch
pdf-ocr input.pdf -o output.pdf --recognizer rapidocr
```

### Lưu ý font Unicode tiếng Việt
- Trên Windows: tự động dò `arial.ttf`, `segoeui.ttf`, `tahoma.ttf`.
- Trên Linux/Docker: tự động dò `DejaVuSans.ttf`, `LiberationSans-Regular.ttf`, `NotoSans-Regular.ttf`.
- Có thể truyền font riêng qua cờ `--font /path/to/font.ttf`.

## Tích hợp với `elib-service`
1. Chạy `pdf-ocr` làm bước tiền xử lý trên máy chủ có GPU (RTX 3050 4GB dư VRAM, < 1.5 GB peak) để xuất file `.searchable.pdf`.
2. Khi `elib-service` (`extractPdfToc`) đọc file `.searchable.pdf`, có thể tắt OCR fallback (`ocr: { enabled: false }`) và để pipeline đọc trực tiếp lớp chữ Unicode qua `pdfjs-dist`.
