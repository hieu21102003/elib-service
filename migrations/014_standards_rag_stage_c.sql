-- elib-service — Standards RAG Stage C (chính sách phiên bản hiệu lực, vector embedding, FTS & log chat):
--   1) Bảng `standard_active_pipelines`: chốt phiên bản `pipeline_version` đang hiệu lực cho mỗi
--      tiêu chuẩn (một tiêu chuẩn chỉ có tối đa một phiên bản hiệu lực tại một thời điểm) và
--      backfill từ job `auto_ingested` mới nhất đã có chunks.
--   2) Cột `tsv` + GIN index trên `standard_chunks` phục vụ tìm kiếm toàn văn tiếng Việt không dấu
--      (tái dùng hàm `legal_unaccent` bất biến).
--   3) Bảng `standard_chunk_embeddings` lưu `embedding vector(768)` kèm `embedding_model_id`,
--      `embedding_dim` và `embed_text_sha256` + index HNSW cosine.
--   4) Bảng `standard_chat_logs` lưu lịch sử hỏi đáp và hạn mức ngày cho chat tiêu chuẩn.
--
-- Lưu ý thiết kế:
--   - Chỉ thêm (additive), idempotent, KHÔNG sửa migration cũ hay làm thay đổi hành vi Legal RAG.
--   - Rollback thủ công: `migrations/down/014_standards_rag_stage_c.down.sql`.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Đảm bảo hàm `legal_unaccent` tồn tại kể cả trên DB chỉ áp dụng 001..008 + 013 + 014.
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

-- =============================================================================
-- 1. Phiên bản pipeline hiệu lực cho từng tiêu chuẩn + Backfill từ job mới nhất
-- =============================================================================
CREATE TABLE IF NOT EXISTS standard_active_pipelines (
  standard_id      uuid PRIMARY KEY REFERENCES standards(id) ON DELETE CASCADE,
  pipeline_version text NOT NULL,
  job_id           uuid REFERENCES standard_ingestion_jobs(id) ON DELETE SET NULL,
  activated_at     timestamptz NOT NULL DEFAULT now(),
  activated_by     text NOT NULL DEFAULT 'ingest'
);

CREATE INDEX IF NOT EXISTS standard_active_pipelines_version_idx
  ON standard_active_pipelines (pipeline_version);

-- Backfill bắt buộc từ job `auto_ingested` mới nhất (đã nạp chunk) của mỗi tiêu chuẩn
-- để các tiêu chuẩn đã nạp ở std-b-0.2.0 / 0.3.0 / 0.4.0 tự động chốt 1 phiên bản duy nhất.
INSERT INTO standard_active_pipelines (
  standard_id, pipeline_version, job_id, activated_at, activated_by
)
SELECT DISTINCT ON (j.standard_id)
  j.standard_id,
  j.pipeline_version,
  j.id,
  COALESCE(j.finished_at, j.updated_at, j.created_at, now()),
  'migration_014_backfill'
FROM standard_ingestion_jobs j
WHERE j.standard_id IS NOT NULL
  AND j.status = 'auto_ingested'
  AND EXISTS (
    SELECT 1 FROM standard_chunks c
    WHERE c.standard_id = j.standard_id
      AND c.pipeline_version = j.pipeline_version
  )
ORDER BY
  j.standard_id,
  COALESCE(j.finished_at, j.updated_at, j.created_at) DESC,
  j.created_at DESC,
  j.id DESC
ON CONFLICT (standard_id) DO NOTHING;

-- =============================================================================
-- 2. Chỉ mục toàn văn (FTS) trên standard_chunks
-- =============================================================================
ALTER TABLE standard_chunks
  ADD COLUMN IF NOT EXISTS tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', legal_unaccent(heading_path || ' ' || content))) STORED;

CREATE INDEX IF NOT EXISTS standard_chunks_tsv_gin_idx
  ON standard_chunks USING gin (tsv);

-- =============================================================================
-- 3. Bảng vector embedding tách riêng (lưu model + dim + hash văn bản embed)
-- =============================================================================
-- Lưu kèm `embedding_model_id` và `embedding_dim` để có thể nạp song song nhiều model
-- cùng chiều (hoặc kiểm tra tương thích chiều trước khi đổi model) mà không phá `standard_chunks`.
CREATE TABLE IF NOT EXISTS standard_chunk_embeddings (
  id                 bigserial PRIMARY KEY,
  chunk_id           bigint NOT NULL REFERENCES standard_chunks(id) ON DELETE CASCADE,
  embedding_model_id text NOT NULL,
  embedding_dim      integer NOT NULL CHECK (embedding_dim > 0),
  embedding          vector(768) NOT NULL,
  embed_text_sha256  text NOT NULL CHECK (embed_text_sha256 ~ '^[a-f0-9]{64}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chunk_id, embedding_model_id)
);

CREATE INDEX IF NOT EXISTS standard_chunk_embeddings_model_idx
  ON standard_chunk_embeddings (embedding_model_id);

CREATE INDEX IF NOT EXISTS standard_chunk_embeddings_hnsw_idx
  ON standard_chunk_embeddings USING hnsw (embedding vector_cosine_ops);

-- =============================================================================
-- 4. Nhật ký hỏi đáp & hạn mức ngày cho Standards RAG
-- =============================================================================
CREATE TABLE IF NOT EXISTS standard_chat_logs (
  id                       bigserial PRIMARY KEY,
  user_id                  uuid REFERENCES users(id) ON DELETE SET NULL,
  question                 text NOT NULL,
  answer                   text,
  found                    boolean,
  status                   text,
  confidence               text,
  gate_branch              text,
  citations                jsonb NOT NULL DEFAULT '[]'::jsonb,
  retrieved_chunks         bigint[] NOT NULL DEFAULT '{}',
  rejected_citations_count integer NOT NULL DEFAULT 0,
  pipeline_versions        jsonb NOT NULL DEFAULT '{}'::jsonb,
  model                    text,
  usage_input_tokens       integer,
  usage_output_tokens      integer,
  latency_ms               integer,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS standard_chat_logs_user_created_idx
  ON standard_chat_logs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS standard_chat_logs_created_idx
  ON standard_chat_logs (created_at DESC);
