import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPool } from '../src/db.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';

const migrationsDir = path.resolve(process.cwd(), 'migrations');
const up014Path = path.join(migrationsDir, '014_standards_rag_stage_c.sql');
const down014Path = path.join(migrationsDir, 'down', '014_standards_rag_stage_c.down.sql');

const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

describe('Migration 014 Standards RAG chặng C — kiểm tra cấu trúc tĩnh', () => {
  it('đánh số 014_standards_rag_stage_c.sql nối tiếp ngay sau 013 và không để file .down.sql ở gốc migrations/', () => {
    const sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(sqlFiles).toContain('013_standards_rag_stage_a.sql');
    expect(sqlFiles).toContain('014_standards_rag_stage_c.sql');
    expect(sqlFiles.indexOf('014_standards_rag_stage_c.sql')).toBe(
      sqlFiles.indexOf('013_standards_rag_stage_a.sql') + 1
    );
    expect(sqlFiles.some((f) => f.includes('.down.'))).toBe(false);
  });

  it('khai báo standard_active_pipelines + backfill, tsv GIN, standard_chunk_embeddings HNSW và standard_chat_logs', () => {
    const sql = readFileSync(up014Path, 'utf8');

    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/i);
    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS unaccent/i);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION legal_unaccent/i);

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS standard_active_pipelines/i);
    expect(sql).toMatch(/INSERT INTO standard_active_pipelines[\s\S]*FROM standard_ingestion_jobs[\s\S]*status = 'auto_ingested'/i);

    expect(sql).toMatch(/ALTER TABLE standard_chunks[\s\S]*ADD COLUMN IF NOT EXISTS tsv tsvector[\s\S]*GENERATED ALWAYS AS/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS standard_chunks_tsv_gin_idx[\s\S]*USING gin \(tsv\)/i);

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS standard_chunk_embeddings/i);
    expect(sql).toMatch(/embedding_model_id\s+text\s+NOT NULL/i);
    expect(sql).toMatch(/embedding_dim\s+integer\s+NOT NULL/i);
    expect(sql).toMatch(/embedding\s+vector\(768\)\s+NOT NULL/i);
    expect(sql).toMatch(/UNIQUE\s*\(\s*chunk_id,\s*embedding_model_id\s*\)/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS standard_chunk_embeddings_hnsw_idx[\s\S]*USING hnsw \(embedding vector_cosine_ops\)/i);

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS standard_chat_logs/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS standard_chat_logs_user_created_idx/i);
  });

  it('014_standards_rag_stage_c.down.sql gỡ sạch phần 014 và không đụng legal_* hay 013', () => {
    const downSql = readFileSync(down014Path, 'utf8');
    expect(downSql).toMatch(/DROP TABLE IF EXISTS standard_chat_logs/i);
    expect(downSql).toMatch(/DROP TABLE IF EXISTS standard_chunk_embeddings/i);
    expect(downSql).toMatch(/DROP INDEX IF EXISTS standard_chunks_tsv_gin_idx/i);
    expect(downSql).toMatch(/ALTER TABLE standard_chunks DROP COLUMN IF EXISTS tsv/i);
    expect(downSql).toMatch(/DROP TABLE IF EXISTS standard_active_pipelines/i);
    expect(downSql).toMatch(/014_standards_rag_stage_c\.sql/);

    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS standard_chunks\b/i);
    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS standards\b/i);
    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS legal_/i);
    expect(downSql).not.toMatch(/DROP FUNCTION/i);
    expect(downSql).not.toMatch(/DROP EXTENSION/i);
  });
});

describe.skipIf(!hasDb)('Migration 014 Standards RAG chặng C — kiểm thử SQL thật trên PostgreSQL TEST', () => {
  it('backfill standard_active_pipelines từ job auto_ingested mới nhất, hỗ trợ rollback & re-UP idempotent', async () => {
    const pool = createPool(testDbUrl!);
    const up014 = readFileSync(up014Path, 'utf8');
    const down014 = readFileSync(down014Path, 'utf8');
    const stdId = randomUUID();
    const jobOld = randomUUID();
    const jobNew = randomUUID();

    try {
      await assertSafeTestDatabase(pool, testDbUrl!);
      const baseFiles = [
        '001_init.sql',
        '002_search.sql',
        '003_standards.sql',
        '004_previews.sql',
        '005_user_registration.sql',
        '006_members_visibility.sql',
        '007_standard_files.sql',
        '013_standards_rag_stage_a.sql'
      ];
      for (const f of baseFiles) {
        await pool.query(readFileSync(path.join(migrationsDir, f), 'utf8'));
      }

      await pool.query(
        `INSERT INTO standards (id, normalized_code, base_key, code_key_raw, code_display, title_vi, status, detail_level)
         VALUES ($1, $2, $3, $4, $5, $6, 'Active', 'summary')
         ON CONFLICT (normalized_code) DO NOTHING`,
        [stdId, 'TEST014:2025', 'TEST014', 'TEST014:2025', 'TEST 014:2025', 'Test Migration 014']
      );

      await pool.query(
        `INSERT INTO standard_ingestion_jobs (id, standard_id, file_sha256, source_filename, pipeline_version, status, finished_at)
         VALUES ($1, $2, $3, 'old.pdf', 'std-b-0.2.0', 'auto_ingested', now() - interval '2 hours'),
                ($4, $2, $5, 'new.pdf', 'std-b-0.4.0', 'auto_ingested', now() - interval '1 minute')`,
        [jobOld, stdId, '1'.repeat(64), jobNew, '2'.repeat(64)]
      );

      await pool.query(
        `INSERT INTO standard_chunks (standard_id, job_id, chunk_key, position, chunk_type, section_role, heading_path, content, token_count, pdf_page_start, pdf_page_end, pipeline_version)
         VALUES ($1, $2, 'c-old', 0, 'text', 'main', '1 Phạm vi', 'Nội dung cũ 0.2.0', 10, 1, 1, 'std-b-0.2.0'),
                ($1, $3, 'c-new', 0, 'text', 'main', '1 Phạm vi', 'Nội dung mới 0.4.0', 10, 1, 1, 'std-b-0.4.0')`,
        [stdId, jobOld, jobNew]
      );

      await pool.query(up014);
      const activeRes = await pool.query<{ pipeline_version: string; job_id: string }>(
        'SELECT pipeline_version, job_id FROM standard_active_pipelines WHERE standard_id = $1',
        [stdId]
      );
      expect(activeRes.rows[0]?.pipeline_version).toBe('std-b-0.4.0');
      expect(activeRes.rows[0]?.job_id).toBe(jobNew);

      await pool.query(down014);
      await pool.query(up014);

      const recheck = await pool.query<{ pipeline_version: string }>(
        'SELECT pipeline_version FROM standard_active_pipelines WHERE standard_id = $1',
        [stdId]
      );
      expect(recheck.rows[0]?.pipeline_version).toBe('std-b-0.4.0');

      await pool.query('DELETE FROM standard_ingestion_jobs WHERE id IN ($1, $2)', [jobOld, jobNew]);
      await pool.query('DELETE FROM standards WHERE id = $1', [stdId]);
    } finally {
      await pool.end();
    }
  }, 60_000);
});
