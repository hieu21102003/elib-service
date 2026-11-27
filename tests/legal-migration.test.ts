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

const migrationsDir = path.resolve(process.cwd(), 'migrations');
const upSqlPath = path.join(migrationsDir, '009_legal_rag.sql');
const downSqlPath = path.join(migrationsDir, 'down', '009_legal_rag.down.sql');

const hasDb = !!process.env.DATABASE_URL && process.env.ELIB_RUN_DB_TESTS === '1';

describe('Migration 009_legal_rag.sql — kiểm tra cấu trúc tĩnh', () => {
  it('đánh số 009 nối tiếp ngay sau 008 và không để file .down.sql trong thư mục gốc migrations/', () => {
    const sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(sqlFiles).toContain('008_pdf_toc.sql');
    expect(sqlFiles).toContain('009_legal_rag.sql');
    expect(sqlFiles.at(-1)).toBe('009_legal_rag.sql');
    expect(sqlFiles.some((f) => f.includes('.down.'))).toBe(false);
  });

  it('009_legal_rag.sql khai báo đủ extension, legal_unaccent IMMUTABLE, 3 bảng và 3 index chuẩn', () => {
    const sql = readFileSync(upSqlPath, 'utf8');
    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/i);
    expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS unaccent/i);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION legal_unaccent\(text\) RETURNS text/i);
    expect(sql).toMatch(/IMMUTABLE PARALLEL SAFE/i);
    expect(sql).toMatch(/translate\(/i);
    expect(sql).toContain('đĐ');

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_documents/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_chunks/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS legal_chat_logs/i);
    expect(sql).toContain(`vector(${DEFAULT_LEGAL_EMBED_DIM})`);
    expect(sql).toMatch(/GENERATED ALWAYS AS \(to_tsvector\('simple', legal_unaccent\(embed_text\)\)\) STORED/i);
    expect(sql).toMatch(/UNIQUE \(document_id, chunk_key\)/i);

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

describe.skipIf(!hasDb)('Migration 009_legal_rag.sql — kiểm thử lên/xuống trên PostgreSQL thật', () => {
  it('áp dụng UP, kiểm tra legal_unaccent + vector(768) + FTS/HNSW, rồi DOWN và UP lại sạch sẽ', async () => {
    const pool = createPool(process.env.DATABASE_URL!);
    const upSql = readFileSync(upSqlPath, 'utf8');
    const downSql = readFileSync(downSqlPath, 'utf8');
    const fakeEmbedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

    try {
      // 1. Chạy DOWN trước để đảm bảo trạng thái sạch cho migration 009
      await pool.query(downSql);

      // 2. Chạy UP
      await pool.query(upSql);

      // 3. Kiểm tra legal_unaccent('Điều đường') === 'dieu duong'
      const unaccentRes = await pool.query<{ out: string }>(
        "SELECT legal_unaccent('Điều đường') AS out"
      );
      expect(unaccentRes.rows[0].out).toBe('dieu duong');

      // 4. Kiểm tra khớp số chiều cột embedding với DEFAULT_LEGAL_EMBED_DIM (768)
      const dbDim = await assertEmbeddingColumnDimMatches(pool, DEFAULT_LEGAL_EMBED_DIM);
      expect(dbDim).toBe(DEFAULT_LEGAL_EMBED_DIM);

      // 5. Ghi thử 1 legal_document + 1 legal_chunk + 1 legal_chat_logs và truy vấn FTS + vector
      const docRes = await pool.query<{ id: string }>(
        `INSERT INTO legal_documents (
           so_hieu, loai_van_ban, ten_van_ban, ngay_ban_hanh, trang_thai,
           dev_only, md_sha256, embed_model
         )
         VALUES ('TEST/MIG/009', 'Luật', 'Luật kiểm thử migration', '2026-01-01', 'con_hieu_luc', true, 'sha256-test', 'fake')
         RETURNING id`
      );
      const docId = Number(docRes.rows[0].id);
      const vec = formatPgVector(await fakeEmbedder.embedQuery('Điều đường sắt'), DEFAULT_LEGAL_EMBED_DIM);

      await pool.query(
        `INSERT INTO legal_chunks (
           document_id, chunk_key, position, level, dieu_so, heading_path,
           content, embed_text, token_count, flags, embedding
         )
         VALUES ($1, 'TEST-MIG-009#d1', 0, 'dieu', '1', 'Luật TEST/MIG/009 – Điều 1',
                 'Điều đường sắt quốc gia', 'Luật TEST/MIG/009 – Điều 1\nĐiều đường sắt quốc gia',
                 12, ARRAY['co_chu_thich'], $2::vector)`,
        [docId, vec]
      );

      const ftsRes = await pool.query<{ chunk_key: string }>(
        `SELECT chunk_key FROM legal_chunks
          WHERE document_id = $1
            AND tsv @@ plainto_tsquery('simple', legal_unaccent('điều đường'))`,
        [docId]
      );
      expect(ftsRes.rows.map((r) => r.chunk_key)).toEqual(['TEST-MIG-009#d1']);

      await pool.query(
        `INSERT INTO legal_chat_logs (user_id, question, answer, found, model, latency_ms)
         VALUES (1, 'Hỏi thử', 'Đáp thử', true, 'fake', 15)`
      );

      // 6. Chạy DOWN -> kiểm tra toàn bộ bảng/hàm đã gỡ
      await pool.query(downSql);
      const regRes = await pool.query<{ d: string | null; c: string | null; l: string | null }>(
        `SELECT to_regclass('public.legal_documents') AS d,
                to_regclass('public.legal_chunks') AS c,
                to_regclass('public.legal_chat_logs') AS l`
      );
      expect(regRes.rows[0]).toEqual({ d: null, c: null, l: null });

      // 7. Chạy UP lại lần 2 -> idempotent sạch sẽ
      await pool.query(upSql);
      const unaccentAgain = await pool.query<{ out: string }>(
        "SELECT legal_unaccent('Điều đường') AS out"
      );
      expect(unaccentAgain.rows[0].out).toBe('dieu duong');
    } finally {
      await pool.end();
    }
  });
});
