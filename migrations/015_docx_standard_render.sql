-- elib-service — hỗ trợ upload .docx cho tài liệu tiêu chuẩn:
-- giữ bản gốc .docx để /download, chuyển sang PDF full-text bằng LibreOffice
-- ở job nền để phục vụ /view, /preview, code_check và trích xuất mục lục.
-- Viết idempotent để chạy lại an toàn.

ALTER TABLE document_files
  ADD COLUMN IF NOT EXISTS rendered_pdf_path text,
  ADD COLUMN IF NOT EXISTS render_status text
    CHECK (render_status IN ('pending', 'processing', 'ready', 'failed')),
  ADD COLUMN IF NOT EXISTS render_locked_at timestamptz,
  ADD COLUMN IF NOT EXISTS render_error text;

CREATE INDEX IF NOT EXISTS document_files_render_status_idx
  ON document_files (render_status)
  WHERE render_status IN ('pending', 'processing');
