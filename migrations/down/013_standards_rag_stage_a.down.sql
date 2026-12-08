-- Rollback thủ công cho migrations/013_standards_rag_stage_a.sql (Standards RAG chặng A).
-- Chạy tay khi cần hạ schema Standards RAG chặng A:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/down/013_standards_rag_stage_a.down.sql
-- Lưu ý: KHÔNG xóa bảng `standards`, `documents`, `legal_*`, hay bất kỳ extension nào.

DROP INDEX IF EXISTS standard_view_audits_user_viewed_idx;
DROP INDEX IF EXISTS standard_view_audits_standard_viewed_idx;
DROP TABLE IF EXISTS standard_view_audits;

DROP INDEX IF EXISTS standard_citations_link_status_idx;
DROP INDEX IF EXISTS standard_citations_target_idx;
DROP INDEX IF EXISTS standard_citations_job_idx;
DROP INDEX IF EXISTS standard_citations_source_idx;
DROP INDEX IF EXISTS standard_citations_dedup_idx;
DROP TABLE IF EXISTS standard_citations;

DROP INDEX IF EXISTS standard_tables_formulas_job_idx;
DROP INDEX IF EXISTS standard_tables_formulas_chunk_idx;
DROP INDEX IF EXISTS standard_tables_formulas_section_idx;
DROP INDEX IF EXISTS standard_tables_formulas_standard_idx;
DROP TABLE IF EXISTS standard_tables_formulas;

DROP INDEX IF EXISTS standard_chunks_type_idx;
DROP INDEX IF EXISTS standard_chunks_job_idx;
DROP INDEX IF EXISTS standard_chunks_section_idx;
DROP INDEX IF EXISTS standard_chunks_standard_pos_idx;
DROP TABLE IF EXISTS standard_chunks;

DROP INDEX IF EXISTS standard_sections_job_idx;
DROP INDEX IF EXISTS standard_sections_parent_idx;
DROP INDEX IF EXISTS standard_sections_standard_pos_idx;
DROP TABLE IF EXISTS standard_sections;

DROP INDEX IF EXISTS standard_pages_anomalous_idx;
DROP INDEX IF EXISTS standard_pages_job_idx;
DROP INDEX IF EXISTS standard_pages_standard_idx;
DROP TABLE IF EXISTS standard_pages;

DROP INDEX IF EXISTS standard_quality_reports_decision_idx;
DROP INDEX IF EXISTS standard_quality_reports_standard_idx;
DROP TABLE IF EXISTS standard_quality_reports;

DROP INDEX IF EXISTS standard_ingestion_events_job_idx;
DROP TABLE IF EXISTS standard_ingestion_events;

DROP INDEX IF EXISTS standard_ingestion_jobs_status_idx;
DROP INDEX IF EXISTS standard_ingestion_jobs_standard_idx;
DROP TABLE IF EXISTS standard_ingestion_jobs;

DROP INDEX IF EXISTS standard_access_grants_user_base_key_uniq;
DROP INDEX IF EXISTS standard_access_grants_user_std_uniq;
DROP INDEX IF EXISTS standard_access_grants_base_key_active_idx;
DROP INDEX IF EXISTS standard_access_grants_std_active_idx;
DROP INDEX IF EXISTS standard_access_grants_user_active_idx;
DROP TABLE IF EXISTS standard_access_grants;

DROP INDEX IF EXISTS standards_distribution_scope_idx;

ALTER TABLE standards
  DROP COLUMN IF EXISTS status_verified_at,
  DROP COLUMN IF EXISTS status_source,
  DROP COLUMN IF EXISTS distribution_scope;

DO $$
BEGIN
  IF to_regclass('public._migrations') IS NOT NULL THEN
    DELETE FROM _migrations WHERE name = '013_standards_rag_stage_a.sql';
  END IF;
END $$;
