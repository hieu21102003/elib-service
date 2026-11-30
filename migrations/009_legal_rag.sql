-- elib-service — Legal RAG core schema (L2.1): pgvector + unaccent + legal_documents/legal_chunks/legal_chat_logs.
-- Rollback tương ứng nằm tại: migrations/down/009_legal_rag.down.sql
-- Lưu ý: số chiều vector(768) phải khớp biến môi trường LEGAL_EMBED_DIM (mặc định 768).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Hàm bọc IMMUTABLE cho unaccent để dùng được trong cột GENERATED ALWAYS AS (...) STORED và index.
-- Bổ sung translate(..., 'đĐðÐ', 'dDdD') để đảm bảo 100% xử lý chữ đ/Đ trên mọi bản dựng PostgreSQL.
-- Kiểm tra kỳ vọng: SELECT legal_unaccent('Điều đường'); => 'dieu duong'
CREATE OR REPLACE FUNCTION legal_unaccent(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$
  SELECT lower(
    translate(
      public.unaccent('public.unaccent'::regdictionary, $1),
      'đĐðÐ',
      'dDdD'
    )
  )
$$;

CREATE TABLE IF NOT EXISTS legal_documents (
  id                bigserial PRIMARY KEY,
  so_hieu           text UNIQUE NOT NULL,
  loai_van_ban      text NOT NULL,
  ten_van_ban       text NOT NULL,
  ten_ngan          text,
  ban_hop_nhat      text,
  co_quan_ban_hanh  text,
  ngay_ban_hanh     date,
  ngay_hieu_luc     date,
  trang_thai        text NOT NULL
                      CHECK (trang_thai IN ('con_hieu_luc', 'het_hieu_luc_mot_phan', 'het_hieu_luc', 'chua_co_hieu_luc')),
  sua_doi_van_ban   text[] NOT NULL DEFAULT '{}',
  bi_danh           text[] NOT NULL DEFAULT '{}',
  nguon_url         text,
  dev_only          boolean NOT NULL DEFAULT false,
  elib_document_id  uuid REFERENCES documents(id) ON DELETE SET NULL,
  md_sha256         text NOT NULL,
  embed_model       text NOT NULL,
  ingested_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS legal_chunks (
  id                bigserial PRIMARY KEY,
  document_id       bigint NOT NULL REFERENCES legal_documents(id) ON DELETE CASCADE,
  chunk_key         text NOT NULL,
  position          int NOT NULL,
  level             text NOT NULL
                      CHECK (level IN ('dieu', 'khoan', 'diem', 'phu_luc', 'can_cu')),
  chuong            text,
  muc               text,
  dieu_so           text,
  dieu_ten          text,
  khoan_so          text,
  diem              text,
  heading_path      text NOT NULL,
  content           text NOT NULL,
  embed_text        text NOT NULL,
  token_count       int NOT NULL,
  flags             text[] NOT NULL DEFAULT '{}',
  cau_truc          jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding         vector(768),
  tsv               tsvector GENERATED ALWAYS AS (to_tsvector('simple', legal_unaccent(embed_text))) STORED,
  UNIQUE (document_id, chunk_key)
);

CREATE INDEX IF NOT EXISTS legal_chunks_tsv_gin_idx
  ON legal_chunks USING gin (tsv);

CREATE INDEX IF NOT EXISTS legal_chunks_embedding_hnsw_idx
  ON legal_chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS legal_chunks_doc_dieu_khoan_idx
  ON legal_chunks (document_id, dieu_so, khoan_so);

CREATE TABLE IF NOT EXISTS legal_chat_logs (
  id                bigserial PRIMARY KEY,
  user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  question          text NOT NULL,
  answer            text,
  found             boolean,
  citations         jsonb,
  retrieved_chunks  bigint[],
  model             text,
  latency_ms        int,
  feedback          smallint,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS legal_chat_logs_user_created_idx
  ON legal_chat_logs (user_id, created_at DESC);
