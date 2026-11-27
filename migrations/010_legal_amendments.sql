-- elib-service — Legal RAG amendments index & skipped-appendix metadata (L2.7)
-- Rollback tương ứng nằm tại: migrations/down/010_legal_amendments.down.sql

CREATE TABLE IF NOT EXISTS legal_amendments (
  id                bigserial PRIMARY KEY,
  source_chunk_key  text NOT NULL,
  source_so_hieu    text NOT NULL REFERENCES legal_documents(so_hieu) ON DELETE CASCADE,
  target_so_hieu    text NOT NULL,
  target_dieu       text,
  target_khoan      text,
  target_diem       text,
  action            text NOT NULL
                      CHECK (action IN ('sua_doi', 'bo_sung', 'bai_bo', 'thay_the')),
  raw_text          text NOT NULL,
  effective_date    date,
  confidence        text NOT NULL
                      CHECK (confidence IN ('parsed', 'doc_level')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((confidence = 'parsed' AND target_dieu IS NOT NULL) OR confidence = 'doc_level')
);

CREATE INDEX IF NOT EXISTS legal_amendments_target_idx
  ON legal_amendments (target_so_hieu, target_dieu, target_khoan);

CREATE INDEX IF NOT EXISTS legal_amendments_source_idx
  ON legal_amendments (source_so_hieu, source_chunk_key);

-- Lưu danh sách phụ lục chưa nạp (đọc từ frontmatter phu_luc_khong_nap / --skip-levels phu_luc)
ALTER TABLE legal_documents
  ADD COLUMN IF NOT EXISTS phu_luc_khong_nap text[] NOT NULL DEFAULT '{}';
