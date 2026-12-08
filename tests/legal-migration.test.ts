import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { createPool } from '../src/db.js';
import {
  assertEmbeddingColumnDimMatches,
  DEFAULT_LEGAL_EMBED_DIM,
  DeterministicFakeEmbedder,
  formatPgVector,
} from '../src/legal/embeddings.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';

const migrationsDir = path.resolve(process.cwd(), 'migrations');
const initSqlPath = path.join(migrationsDir, '001_init.sql');
const upSqlPath = path.join(migrationsDir, '009_legal_rag.sql');
const downSqlPath = path.join(migrationsDir, 'down', '009_legal_rag.down.sql');
const up010SqlPath = path.join(migrationsDir, '010_legal_amendments.sql');
const down010SqlPath = path.join(migrationsDir, 'down', '010_legal_amendments.down.sql');
const up011SqlPath = path.join(migrationsDir, '011_legal_huong_dan.sql');
const down011SqlPath = path.join(migrationsDir, 'down', '011_legal_huong_dan.down.sql');
const up012SqlPath = path.join(migrationsDir, '012_legal_chat_feedback.sql');
const down012SqlPath = path.join(migrationsDir, 'down', '012_legal_chat_feedback.down.sql');

const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

describe('Migration 009–012 Legal RAG — kiểm tra cấu trúc tĩnh', () => {
  it('đánh số 009 -> 010 -> 011 -> 012 nối tiếp ngay sau 008 và không để file .down.sql trong thư mục gốc migrations/', () => {
    const sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(sqlFiles).toContain('008_pdf_toc.sql');
    expect(sqlFiles).toContain('009_legal_rag.sql');
    expect(sqlFiles).toContain('010_legal_amendments.sql');
    expect(sqlFiles).toContain('011_legal_huong_dan.sql');
    expect(sqlFiles).toContain('012_legal_chat_feedback.sql');
    expect(sqlFiles.indexOf('008_pdf_toc.sql')).toBeLessThan(sqlFiles.indexOf('009_legal_rag.sql'));
    expect(sqlFiles.indexOf('009_legal_rag.sql')).toBeLessThan(sqlFiles.indexOf('010_legal_amendments.sql'));
    expect(sqlFiles.indexOf('010_legal_amendments.sql')).toBeLessThan(sqlFiles.indexOf('011_legal_huong_dan.sql'));
    expect(sqlFiles.indexOf('011_legal_huong_dan.sql')).toBeLessThan(sqlFiles.indexOf('012_legal_chat_feedback.sql'));
    expect(sqlFiles.some((f) => f.includes('.down.'))).toBe(false);
  });

  it('012_legal_chat_feedback.sql và down khai báo bảng legal_chat_feedback (chat_log_id, user_id, rating, note, created_at)', () => {
    const up012 = readFileSync(up012SqlPath, 'utf8');
    expect(up012).toMatch(/CREATE TABLE IF NOT EXISTS legal_chat_feedback/i);
    expect(up012).toMatch(/chat_log_id\s+bigint\s+NOT NULL\s+REFERENCES\s+legal_chat_logs\(id\)\s+ON DELETE CASCADE/i);
    expect(up012).toMatch(/user_id\s+uuid\s+REFERENCES\s+users\(id\)\s+ON DELETE SET NULL/i);
    expect(up012).toMatch(/rating\s+smallint\s+NOT NULL\s+CHECK\s*\(rating IN \(-1, 1\)\)/i);
    expect(up012).toMatch(/note\s+text/i);
    expect(up012).toMatch(/created_at\s+timestamptz/i);

    const down012 = readFileSync(down012SqlPath, 'utf8');
    expect(down012).toMatch(/DROP TABLE IF EXISTS legal_chat_feedback/i);
  });

  it('011_legal_huong_dan.sql và down khai báo cột huong_dan trên legal_documents', () => {
    const up011 = readFileSync(up011SqlPath, 'utf8');
    expect(up011).toMatch(/ADD COLUMN IF NOT EXISTS huong_dan\s+text\[\]\s+NOT NULL\s+DEFAULT '\{\}'/i);
    const down011 = readFileSync(down011SqlPath, 'utf8');
    expect(down011).toMatch(/DROP COLUMN IF EXISTS huong_dan/i);
  });

  it('010_legal_amendments.sql và down khai báo bảng legal_amendments và cột phu_luc_khong_nap', () => {
    const up010 = readFileSync(up010SqlPath, 'utf8');
    expect(up010).toMatch(/CREATE TABLE IF NOT EXISTS legal_amendments/i);
    expect(up010).toMatch(/source_chunk_key/i);
    expect(up010).toMatch(/target_so_hieu/i);
    expect(up010).toMatch(/'sua_doi', 'bo_sung', 'bai_bo', 'thay_the'/i);
    expect(up010).toMatch(/'parsed', 'doc_level'/i);
    expect(up010).toMatch(/ADD COLUMN IF NOT EXISTS phu_luc_khong_nap/i);

    const down010 = readFileSync(down010SqlPath, 'utf8');
    expect(down010).toMatch(/DROP TABLE IF EXISTS legal_amendments/i);
    expect(down010).toMatch(/DROP COLUMN IF EXISTS phu_luc_khong_nap/i);
  });

  it('009_legal_rag.sql khai báo đủ extension, legal_unaccent IMMUTABLE, khóa uuid FK, cau_truc jsonb và 3 index chuẩn', () => {
    const sql = readFileSync(upSqlPath, 'utf8');
    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/i);
    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS unaccent/i);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION legal_unaccent\(text\) RETURNS text/i);
    expect(sql).toMatch(/IMMUTABLE PARALLEL SAFE/i);
    expect(sql).toMatch(/translate\(/i);
    expect(sql).toContain('đĐ');

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_documents/i);
    expect(sql).toMatch(/elib_document_id\s+uuid\s+REFERENCES\s+documents\(id\)\s+ON DELETE SET NULL/i);

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_chunks/i);
    expect(sql).toMatch(/cau_truc\s+jsonb\s+NOT NULL\s+DEFAULT\s+'\{\}'::jsonb/i);
    expect(sql).toContain(`vector(${DEFAULT_LEGAL_EMBED_DIM})`);
    expect(sql).toMatch(/GENERATED ALWAYS AS \(to_tsvector\('simple', legal_unaccent\(embed_text\)\)\) STORED/i);
    expect(sql).toMatch(/UNIQUE \(document_id, chunk_key\)/i);

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_chat_logs/i);
    expect(sql).toMatch(/user_id\s+uuid\s+REFERENCES\s+users\(id\)\s+ON DELETE SET NULL/i);

    expect(sql).toMatch(/USING gin \(tsv\)/i);
    expect(sql).toMatch(/USING hnsw \(embedding vector_cosine_ops\)/i);
    expect(sql).toMatch(/ON legal_chunks \(document_id, dieu_so, khoan_so\)/i);
  });

  it('009_legal_rag.down.sql gỡ sạch các bảng và hàm nhưng không xóa extension unaccent của 002_search', () => {
    const downSql = readFileSync(downSqlPath, 'utf8');
    expect(downSql).toMatch(/DROP TABLE IF EXISTS legal_chat_logs/i);
    expect(downSql).toMatch(/DROP TABLE IF EXISTS legal_chunks/i);
    expect(downSql).toMatch(/DROP TABLE IF EXISTS legal_documents/i);
    expect(downSql).toMatch(/DROP FUNCTION IF EXISTS legal_unaccent\(text\)/i);
    expect(downSql).not.toMatch(/DROP EXTENSION\s+(?:IF EXISTS\s+)?unaccent/i);
  });
});

describe.skipIf(!hasDb)('Migration 009–011 Legal RAG — kiểm thử lên/xuống trên PostgreSQL TEST riêng', () => {
  it('áp dụng UP (009+010+011), kiểm tra legal_unaccent + uuid FK ON DELETE SET NULL + cau_truc + FTS/HNSW, rồi DOWN và UP lại sạch sẽ', async () => {
    const pool = createPool(testDbUrl!);
    const initSql = readFileSync(initSqlPath, 'utf8');
    const upSql = readFileSync(upSqlPath, 'utf8');
    const downSql = readFileSync(downSqlPath, 'utf8');
    const up010Sql = readFileSync(up010SqlPath, 'utf8');
    const down010Sql = readFileSync(down010SqlPath, 'utf8');
    const up011Sql = readFileSync(up011SqlPath, 'utf8');
    const down011Sql = readFileSync(down011SqlPath, 'utf8');
    const up012Sql = readFileSync(up012SqlPath, 'utf8');
    const down012Sql = readFileSync(down012SqlPath, 'utf8');
    const fakeEmbedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

    try {
      // CHỐT CHẶN AN TOÀN: từ chối chạy trên DB không phải DB test hoặc đang có văn bản legal thật
      await assertSafeTestDatabase(pool, testDbUrl!);

      // Đảm bảo bảng users/documents (từ 001_init) đã có trên DB trống
      await pool.query(initSql);

      // 1. Chạy DOWN trước (012 -> 011 -> 010 -> 009) để đảm bảo trạng thái sạch
      await pool.query(down012Sql).catch(() => undefined);
      await pool.query(down011Sql).catch(() => undefined);
      await pool.query(down010Sql).catch(() => undefined);
      await pool.query(downSql);

      // 2. Chạy UP (009 -> 010 -> 011 -> 012)
      await pool.query(upSql);
      await pool.query(up010Sql);
      await pool.query(up011Sql);
      await pool.query(up012Sql);

      // 3. Kiểm tra legal_unaccent('Điều đường') === 'dieu duong'
      const unaccentRes = await pool.query<{ out: string }>(
        "SELECT legal_unaccent('Điều đường') AS out"
      );
      expect(unaccentRes.rows[0].out).toBe('dieu duong');

      // 4. Kiểm tra khớp số chiều cột embedding với DEFAULT_LEGAL_EMBED_DIM (768)
      const dbDim = await assertEmbeddingColumnDimMatches(pool, DEFAULT_LEGAL_EMBED_DIM);
      expect(dbDim).toBe(DEFAULT_LEGAL_EMBED_DIM);

      // 5. Tạo user + document thật (uuid) để kiểm tra FK ON DELETE SET NULL
      const userRes = await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, display_name)
         VALUES ('mig009-test@example.invalid', 'hash', 'viewer', 'Test 009')
         RETURNING id`
      );
      const userId = userRes.rows[0].id;

      const elibDocRes = await pool.query<{ id: string }>(
        `INSERT INTO documents (title, slug, created_by)
         VALUES ('Doc Test 009', 'doc-test-009-mig', $1)
         RETURNING id`,
        [userId]
      );
      const elibDocId = elibDocRes.rows[0].id;

      const docRes = await pool.query<{ id: string }>(
        `INSERT INTO legal_documents (
           so_hieu, loai_van_ban, ten_van_ban, ngay_ban_hanh, trang_thai,
           dev_only, elib_document_id, md_sha256, embed_model
         )
         VALUES ('TEST/MIG/009', 'Luật', 'Luật kiểm thử migration', '2026-01-01', 'con_hieu_luc', true, $1, 'sha256-test', 'fake')
         RETURNING id`,
        [elibDocId]
      );
      const docId = Number(docRes.rows[0].id);
      const vec = formatPgVector(await fakeEmbedder.embedQuery('Điều đường sắt'), DEFAULT_LEGAL_EMBED_DIM);

      await pool.query(
        `INSERT INTO legal_chunks (
           document_id, chunk_key, position, level, dieu_so, heading_path,
           content, embed_text, token_count, flags, cau_truc, embedding
         )
         VALUES ($1, 'TEST-MIG-009#d1', 0, 'dieu', '1', 'Luật TEST/MIG/009 – Điều 1',
                 '1. Điều đường sắt quốc gia', 'Luật TEST/MIG/009 – Điều 1\n1. Điều đường sắt quốc gia',
                 12, ARRAY['co_chu_thich'], '{"1": []}'::jsonb, $2::vector)`,
        [docId, vec]
      );

      const ftsRes = await pool.query<{ chunk_key: string; cau_truc: Record<string, string[]> }>(
        `SELECT chunk_key, cau_truc FROM legal_chunks
          WHERE document_id = $1
            AND tsv @@ plainto_tsquery('simple', legal_unaccent('điều đường'))`,
        [docId]
      );
      expect(ftsRes.rows).toEqual([{ chunk_key: 'TEST-MIG-009#d1', cau_truc: { '1': [] } }]);

      const logRes = await pool.query<{ id: string }>(
        `INSERT INTO legal_chat_logs (user_id, question, answer, found, model, latency_ms)
         VALUES ($1, 'Hỏi thử', 'Đáp thử', true, 'fake', 15)
         RETURNING id`,
        [userId]
      );
      const logId = Number(logRes.rows[0].id);

      // Xóa documents và users -> xác nhận ON DELETE SET NULL giữ nguyên legal_documents & legal_chat_logs
      await pool.query('DELETE FROM documents WHERE id = $1', [elibDocId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);

      const afterDelDoc = await pool.query<{ elib_document_id: string | null }>(
        'SELECT elib_document_id FROM legal_documents WHERE id = $1',
        [docId]
      );
      expect(afterDelDoc.rows[0].elib_document_id).toBeNull();

      const afterDelLog = await pool.query<{ user_id: string | null }>(
        'SELECT user_id FROM legal_chat_logs WHERE id = $1',
        [logId]
      );
      expect(afterDelLog.rows[0].user_id).toBeNull();

      // 6. Chạy DOWN (012 -> 011 -> 010 -> 009) -> kiểm tra toàn bộ bảng/hàm đã gỡ
      await pool.query(down012Sql);
      await pool.query(down011Sql);
      await pool.query(down010Sql);
      await pool.query(downSql);
      const regRes = await pool.query<{
        d: string | null;
        c: string | null;
        l: string | null;
        a: string | null;
        f: string | null;
      }>(
        `SELECT to_regclass('public.legal_documents') AS d,
                to_regclass('public.legal_chunks') AS c,
                to_regclass('public.legal_chat_logs') AS l,
                to_regclass('public.legal_amendments') AS a,
                to_regclass('public.legal_chat_feedback') AS f`
      );
      expect(regRes.rows[0]).toEqual({ d: null, c: null, l: null, a: null, f: null });

      // 7. Chạy UP lại lần 2 (009 -> 010 -> 011 -> 012) -> idempotent sạch sẽ
      await pool.query(upSql);
      await pool.query(up010Sql);
      await pool.query(up011Sql);
      await pool.query(up012Sql);
      const unaccentAgain = await pool.query<{ out: string }>(
        "SELECT legal_unaccent('Điều đường') AS out"
      );
      expect(unaccentAgain.rows[0].out).toBe('dieu duong');
    } finally {
      await pool.end();
    }
  });
});
