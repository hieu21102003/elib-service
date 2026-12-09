-- Rollback thủ công cho migrations/014_standards_rag_stage_c.sql (Standards RAG chặng C).
-- Lưu ý: KHÔNG xóa bảng chặng A (`standard_chunks`, ...), `standards`, `legal_*`,
-- hàm `legal_unaccent` (đang được `legal_chunks` dùng), hay các extension `vector`/`unaccent`.

DROP INDEX IF EXISTS standard_chat_logs_created_idx;
DROP INDEX IF EXISTS standard_chat_logs_user_created_idx;
DROP TABLE IF EXISTS standard_chat_logs;

DROP INDEX IF EXISTS standard_chunk_embeddings_hnsw_idx;
DROP INDEX IF EXISTS standard_chunk_embeddings_model_idx;
DROP TABLE IF EXISTS standard_chunk_embeddings;

DROP INDEX IF EXISTS standard_chunks_tsv_gin_idx;
ALTER TABLE standard_chunks DROP COLUMN IF EXISTS tsv;

DROP INDEX IF EXISTS standard_active_pipelines_version_idx;
DROP TABLE IF EXISTS standard_active_pipelines;

DO $$
BEGIN
  IF to_regclass('public._migrations') IS NOT NULL THEN
    DELETE FROM _migrations WHERE name = '014_standards_rag_stage_c.sql';
  END IF;
END $$;
