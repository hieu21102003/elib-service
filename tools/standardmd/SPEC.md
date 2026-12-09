# SPEC — Hợp đồng JSON trung gian cho Standards RAG (`standardmd`)

> Tài liệu này là **hợp đồng dữ liệu bất biến** giữa công cụ Python trích xuất (`tools/standardmd/`) và pipeline TypeScript kiểm tra/nạp DB (`src/standards/ingest/`). Mọi thay đổi phá vỡ cấu trúc phải tăng `schema_version` hoặc `pipeline_version` và cập nhật bộ test song song ở cả Python và TypeScript.

---

## 1. Nguyên tắc bất biến & An toàn

1. **Ngoài repository**: Toàn bộ `<work-dir>` (JSON trung gian, ảnh cắt cục bộ, báo cáo pilot) **bắt buộc phải nằm ngoài git repository**. Cả Python lẫn TypeScript đều kiểm tra đường dẫn thực (`realpath`) và từ chối nếu `<work-dir>` nằm trong repo.
2. **Thư mục PDF đầu vào chỉ đọc**: Không sửa, đổi tên, di chuyển hay ghi bất kỳ file nào vào thư mục chứa PDF nguồn.
3. **Không mạng, không API ngoài, không AGPL**: Pipeline chạy 100% cục bộ bằng `pdfplumber` (MIT), `pypdfium2` (Apache-2.0 / BSD-3-Clause) và `Pillow` (MIT-CMU). Tuyệt đối không thêm PyMuPDF (`fitz`/`pymupdf`) hay thư viện AGPL khác.
4. **Chuẩn hóa mã do TypeScript giữ nguồn sự thật**: Python chỉ xuất **mã thô / candidate** (`code_raw`, `year_candidate`, nguồn suy ra); việc chuẩn hóa khóa (`normalized_code`, `base_key`) chỉ dùng `lightNormalizeCode` ở TypeScript (`src/standards/light-normalize.ts`).
5. **Bất biến & Atomic writes**:
   - Mọi artifact JSON và ảnh cắt được ghi qua file tạm trong cùng thư mục + `fsync` + `os.replace`.
   - `t2-raw.json` là bản trích xuất thô bất biến. Đổi cấu trúc (`T3`), cắt chunk (`T4`), hoặc ngưỡng chất lượng (`T5`) không đọc lại PDF.
   - Chạy lại cùng `(file_sha256, pipeline_version)` bỏ qua các tầng đã `completed` nếu checksum SHA-256 khớp `manifest.json`; nếu checksum lệch thì báo lỗi `ArtifactIntegrityError` thay vì ghi đè âm thầm.
   - Khi thay đổi thuật toán làm đổi kết quả trích xuất/cắt chunk, bắt buộc tăng `pipeline_version`.

---

## 2. Cấu trúc thư mục làm việc

```text
<work-dir>/
  jobs/
    <file_sha256>/
      <pipeline_version>/
        manifest.json
        t0.json
        t1.json
        t2-raw.json
        t3-structure.json
        t4-chunks.json
        t5-quality.json
        crops/                 # Chỉ tạo khi có công thức/bảng cần ảnh cắt gốc
          formula-p3-0.png
  reports/
    pilot-report.md
    pilot-report.json
```

---

## 3. Quy ước khóa ổn định & ước lượng token

- **`section_key`**: Khóa ổn định theo cấu trúc cây và vị trí thứ tự đọc, không phụ thuộc đường dẫn file hay thứ tự quét thư mục. Ví dụ: `main:4.1.5#3`, `annex:A.1#12`, `foreword:0#0`.
- **`chunk_key`**: Khóa ổn định theo `section_key`, loại chunk và vị trí (ví dụ: `c:0001:main:4.1.5#3:text`).
- **`artifact_key`**: Khóa ổn định theo loại, trang PDF bắt đầu và thứ tự trên trang/tài liệu (ví dụ: `table:p2:0`, `formula:p5:1`).
- **`token_count`**: Ước lượng có trọng số theo loại ký tự bằng công thức `ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace))` trên `heading_path + content` (chữ cái /2.2; chữ số và ký hiệu — kể cả dấu `|` của bảng markdown — tính 1.0/ký tự; khoảng trắng 0.4/ký tự; biên an toàn 1.1). Hiệu chỉnh trên ba chunk bảng pilot từng vỡ giới hạn embedding (token thật 2217/2071/2165, công thức chars/2.2 cũ ước lượng 2032/1655/1468): công thức mới ước lượng 2561/2375/2321, đều trên token thật. Đây là chỉ số ước lượng (không phải tokenizer thực), dùng cho giới hạn mềm chunker `1600` token ước lượng nhằm giữ biên an toàn dưới giới hạn cứng `2040` token thực tế lúc embedding.

---

## 4. Hợp đồng từng file JSON (`schema_version = "1.0.0"`)

### 4.1. `manifest.json`

| Trường | Kiểu | Mô tả |
| --- | --- | --- |
| `schema_version` | `string` | Hiện tại `"1.0.0"` |
| `pipeline_version` | `string` | Mặc định `"std-b-0.9.0"` |
| `file_sha256` | `string (64 hex)` | SHA-256 của file PDF nguồn |
| `source_filename` | `string` | Đường dẫn tương đối / tên file trong thư mục đầu vào |
| `file_size_bytes` | `integer >= 1` | Kích thước file PDF |
| `page_count` | `integer \| null` | Tổng số trang PDF |
| `duplicate_filenames` | `string[]` | Danh sách file trùng SHA-256 bị gộp (nếu có) |
| `created_at` / `updated_at` | `string (ISO 8601)` | Thời điểm tạo và cập nhật cuối |
| `artifacts` | `Record<Stage, { path, sha256 }>` | Đường dẫn tương đối trong `<job_dir>` và SHA-256 |
| `stages` | `Record<Stage, { status, duration_ms, updated_at, error }>` | Trạng thái từng tầng `T0..T5` |

### 4.2. `t0.json` — Quét, hash & metadata candidate

- `file_sha256`, `source_filename`, `file_size_bytes`, `page_count`, `duplicate_filenames`
- `code_candidates`: mảng `{ value_raw, source ("filename" | "first_pages"), page_index, confidence }`
- `year_candidates`: mảng `{ value, source, page_index, confidence }`
- `title_candidates`: mảng `{ value, language ("vi" | "en" | "unknown"), source, page_index, confidence }`
- `selected_code_raw`: `string | null` (chỉ có khi không mâu thuẫn)
- `selected_year`: `integer | null`
- `selected_title_vi`: `string | null`
- `selected_title_en`: `string | null`
- `metadata_confidence`: `number (0..1)`
- `needs_manual_review`: `boolean`
- `ambiguity_reasons`: `string[]`

### 4.3. `t1.json` — Thăm dò trang & font

- `total_pages`: `integer`
- `pages[]`: `{ pdf_page_index (1-based), printed_page_label, char_count, word_count, image_count, cid_count, garbled_char_count, broken_diacritic_count, flags, is_anomalous }`
- `summary`: `{ total_pages, anomalous_pages, blank_pages, image_only_pages, garbled_pages, broken_diacritic_pages, low_char_coverage_pages, total_chars, garbled_ratio, broken_diacritic_ratio, text_coverage_ratio }`

### 4.4. `t2-raw.json` — Trích xuất thô bất biến

- `pages[]`: `{ pdf_page_index, width, height, is_two_column, body_lines[], removed_headers_footers[], removed_watermarks[] }`
  - Mỗi dòng: `{ line_index, text, bbox [x0, top, x1, bottom], font_name, font_size, is_bold, column_index }`
- `tables[]`: `{ artifact_key, label, caption, notes[], pdf_page_start, pdf_page_end, printed_page_label, bbox, extraction_method ("lines" | "borderless_text"), is_multipage, row_count, col_count, rows (string[][]), row_pages? (int[]), representation_format ("markdown"), representation, extraction_confidence, use_original_image, crop_image_ref }`
- `formulas[]`: `{ artifact_key, label, pdf_page_start, pdf_page_end, printed_page_label, bbox, representation_format ("latex" | "plain_text" | null), representation, extraction_confidence, use_original_image, crop_image_ref, context_text }`
- `figures[]`: `{ artifact_key, label, caption, pdf_page_start, pdf_page_end, printed_page_label, bbox }`

### 4.5. `t3-structure.json` — Cây mục lục & viện dẫn

- `sections[]`: `{ section_key, parent_section_key, clause_no, title, heading_path, section_role ("main" | "annex" | "commentary" | "foreword" | "other"), pdf_page_start, pdf_page_end, printed_page_start, printed_page_end, position, is_synthetic? }` (`is_synthetic: true` khi mục cha bị thiếu tiêu đề trong PDF và được tạo tổng hợp từ mục con)
- `toc_reconciliation`: `{ has_printed_toc, toc_page_indices[], matched_count, missing_in_body[], unmatched_in_toc[] }`
- `citations[]`: `{ document_order (0-based), source_section_key, source_pdf_page, target_code_raw, citation_type ("normative" | "informative" | "inline"), context_snippet }`

### 4.6. `t4-chunks.json` — Cắt chunk

- `token_estimation_rule`: `"ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace))"`
- `max_estimated_tokens`: `1600`
- `chunks[]`: `{ chunk_key, section_key, position, chunk_type ("text" | "table" | "formula" | "figure_caption"), section_role, heading_path, content, token_count, pdf_page_start, pdf_page_end, printed_page_label, bbox, extraction_confidence, flags[], artifact_key }`

### 4.7. `t5-quality.json` — Cổng chất lượng G1–G7

- `thresholds_version`: `"1.3.0"`
- `thresholds`: map ngưỡng đã dùng
- `gates`: `{ G1..G7 }` — mỗi cổng có `{ gate, status ("pass" | "warn" | "fail"), metrics, thresholds, reasons[] }`
- `decision`: `"auto_ingest" | "needs_review" | "reject"`
- `reasons`: `string[]`

---

## 5. Giấy phép các dependency Python

| Gói | Mục đích | Giấy phép | Ghi chú |
| --- | --- | --- | --- |
| `pdfplumber` | Đọc text, tọa độ, font, bảng có khung / không khung | MIT | Tái dùng theo `tools/legalmd` |
| `pypdfium2` | Render ảnh cắt cục bộ cho công thức/bảng mờ | Apache-2.0 / BSD-3-Clause | Tái dùng theo `tools/legalmd` |
| `Pillow` | Crop & lưu PNG từ render của `pypdfium2` | MIT-CMU | Transitive của `pdfplumber` |
| `pytest` (dev) | Chạy test tự động | MIT | Chỉ dùng trong dev/test |
| `reportlab` (dev) | Sinh PDF tổng hợp không bản quyền cho test | BSD-3-Clause | Chỉ dùng trong dev/test |
| **PyMuPDF (`fitz`)** | **CẤM sử dụng ở chặng B** | AGPL-3.0 | Không thêm vào repo |
