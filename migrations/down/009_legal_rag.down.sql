-- Rollback cho migrations/009_legal_rag.sql (L2.1).
-- Chạy thủ công khi cần hạ schema Legal RAG:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/down/009_legal_rag.down.sql
-- Lưu ý: KHÔNG xóa extension `unaccent` vì migration 002_search.sql đang phụ thuộc vào nó.
-- Nếu muốn gỡ cả extension `vector` (chỉ khi chắc chắn không còn bảng nào dùng kiểu vector):
--   DROP EXTENSION IF EXISTS vector;

DROP INDEX IF EXISTS legal_chat_logs_user_created_idx;
DROP TABLE IF EXISTS legal_chat_logs;

DROP INDEX IF EXISTS legal_chunks_doc_dieu_khoan_idx;
DROP INDEX IF EXISTS legal_chunks_embedding_hnsw_idx;
DROP INDEX IF EXISTS legal_chunks_tsv_gin_idx;
DROP TABLE IF EXISTS legal_chunks;

DROP TABLE IF EXISTS legal_documents;

DROP FUNCTION IF EXISTS legal_unaccent(text);

DO $$
BEGIN
  IF to_regclass('public._migrations') IS NOT NULL THEN
    DELETE FROM _migrations WHERE name = '009_legal_rag.sql';
  END IF;
END $$;
