-- BƯỚC L2.8 (mục 3): Thêm cột `huong_dan` lưu danh sách số hiệu văn bản gốc (luật mẹ / nghị quyết gốc)
-- mà văn bản hiện tại hướng dẫn thi hành, phục vụ cảnh báo `van_ban_goc_chua_nap:<so_hieu>`.

ALTER TABLE legal_documents
  ADD COLUMN IF NOT EXISTS huong_dan text[] NOT NULL DEFAULT '{}';
