-- elib-service — hỗ trợ OCR PDF scan thành Searchable PDF qua sidecar GPU `elib-ocr`:
-- giữ nguyên bản gốc ở storage_path để /download, lưu bản PDF có lớp chữ Unicode
-- vô hình ở searchable_pdf_path để phục vụ /view, /preview, code_check và trích xuất mục lục.
-- Viết idempotent để chạy lại an toàn.

ALTER TABLE document_files
  ADD COLUMN IF NOT EXISTS searchable_pdf_path text,
  ADD COLUMN IF NOT EXISTS ocr_status text
    CHECK (ocr_status IN ('pending', 'processing', 'ready', 'failed', 'not_needed')),
  ADD COLUMN IF NOT EXISTS ocr_locked_at timestamptz,
  ADD COLUMN IF NOT EXISTS ocr_error text;

CREATE INDEX IF NOT EXISTS document_files_ocr_status_idx
  ON document_files (ocr_status)
  WHERE ocr_status IN ('pending', 'processing');
