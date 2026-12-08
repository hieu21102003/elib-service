import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { createPool } from '../src/db.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';

const migrationsDir = path.resolve(process.cwd(), 'migrations');
const up013Path = path.join(migrationsDir, '013_standards_rag_stage_a.sql');
const down013Path = path.join(migrationsDir, 'down', '013_standards_rag_stage_a.down.sql');

const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

const EXPECTED_NEW_TABLES = [
  'standard_access_grants',
  'standard_ingestion_jobs',
  'standard_ingestion_events',
  'standard_quality_reports',
  'standard_pages',
  'standard_sections',
  'standard_chunks',
  'standard_tables_formulas',
  'standard_citations',
  'standard_view_audits',
] as const;

describe('Migration 013 Standards RAG chặng A — kiểm tra cấu trúc tĩnh', () => {
  it('đánh số 013_standards_rag_stage_a.sql nối tiếp ngay sau 012 và không để file .down.sql ở gốc migrations/', () => {
    const sqlFiles = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(sqlFiles).toContain('012_legal_chat_feedback.sql');
    expect(sqlFiles).toContain('013_standards_rag_stage_a.sql');
    expect(sqlFiles.indexOf('013_standards_rag_stage_a.sql')).toBe(
      sqlFiles.indexOf('012_legal_chat_feedback.sql') + 1
    );
    expect(sqlFiles.some((f) => f.includes('.down.'))).toBe(false);
  });

  it('bổ sung đầy đủ 3 cột additive trên standards và 10 bảng mới, không chứa cột/bảng vector', () => {
    const sql = readFileSync(up013Path, 'utf8');

    // Additive columns trên standards (A1 + A4)
    expect(sql).toMatch(/ALTER TABLE standards/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS distribution_scope\s+text\s+NOT NULL\s+DEFAULT\s+'internal_only'/i);
    expect(sql).toMatch(/CHECK\s*\(\s*distribution_scope\s+IN\s*\(\s*'internal_only',\s*'restricted_external',\s*'public'\s*\)\s*\)/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS status_source\s+text/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS status_verified_at\s+timestamptz/i);

    for (const tbl of EXPECTED_NEW_TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`, 'i'));
    }

    // Partial unique index & XOR check trên standard_access_grants
    expect(sql).toMatch(/CHECK\s*\(\(standard_id IS NOT NULL\)\s*<>\s*\(standard_base_key IS NOT NULL\)\)/i);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS standard_access_grants_user_std_uniq/i);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS standard_access_grants_user_base_key_uniq/i);

    // Các trường trang đặt tên nhất quán là chỉ số trang PDF (pdf_page_*)
    expect(sql).toMatch(/pdf_page_index\s+integer/i);
    expect(sql).toMatch(/pdf_page_start\s+integer/i);
    expect(sql).toMatch(/pdf_page_end\s+integer/i);
    expect(sql).toMatch(/source_pdf_page\s+integer/i);

    // Không dùng UNIQUE 4 cột quá rộng trên standard_citations; dùng dedup index có COALESCE
    expect(sql).not.toMatch(/UNIQUE\s*\(\s*source_standard_id,\s*pipeline_version,\s*target_norm,\s*citation_type\s*\)/i);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS standard_citations_dedup_idx/i);
    expect(sql).toMatch(/COALESCE\(source_section_id,/i);
    expect(sql).toMatch(/COALESCE\(source_pdf_page,\s*0\)/i);
    // Dedup có discriminator lần nhắc: cùng đích nhắc 2 lần trong cùng section+page+type
    // là 2 lần viện dẫn riêng biệt, không được đụng UNIQUE (lỗi chặn job nạp).
    expect(sql).toMatch(/occurrence_index\s+integer\s+NOT NULL\s+DEFAULT\s+0/i);
    expect(sql).toMatch(/standard_citations_dedup_idx[\s\S]*?occurrence_index/i);

    // Không tạo cột vector ở chặng A
    expect(sql).not.toMatch(/\bvector\s*\(/i);
    expect(sql).not.toMatch(/CREATE EXTENSION/i);
  });

  it('013_standards_rag_stage_a.down.sql gỡ sạch 10 bảng, 3 cột trên standards, xóa bản ghi _migrations và không đụng bảng cũ/extension', () => {
    const downSql = readFileSync(down013Path, 'utf8');

    for (const tbl of EXPECTED_NEW_TABLES) {
      expect(downSql).toMatch(new RegExp(`DROP TABLE IF EXISTS ${tbl}\\b`, 'i'));
    }
    expect(downSql).toMatch(/ALTER TABLE standards/i);
    expect(downSql).toMatch(/DROP COLUMN IF EXISTS distribution_scope/i);
    expect(downSql).toMatch(/DROP COLUMN IF EXISTS status_source/i);
    expect(downSql).toMatch(/DROP COLUMN IF EXISTS status_verified_at/i);
    expect(downSql).toMatch(/DELETE FROM _migrations WHERE name = '013_standards_rag_stage_a\.sql'/i);

    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS standards\b/i);
    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS documents\b/i);
    expect(downSql).not.toMatch(/DROP TABLE IF EXISTS legal_/i);
    expect(downSql).not.toMatch(/DROP EXTENSION/i);
  });
});

describe.skipIf(!hasDb)('Migration 013 Standards RAG chặng A — kiểm thử trên PostgreSQL TEST riêng', () => {
  it('áp dụng UP trên DB trống & DB có dữ liệu sẵn, kiểm tra ràng buộc 013, chạy DOWN giữ nguyên standards cũ rồi UP lại idempotent', async () => {
    const pool = createPool(testDbUrl!);
    const up013 = readFileSync(up013Path, 'utf8');
    const down013 = readFileSync(down013Path, 'utf8');

    try {
      await assertSafeTestDatabase(pool, testDbUrl!);

      // Chốt chặn bổ sung: không chạy phá dữ liệu standards/documents thật
      const stdReg = await pool.query<{ tbl: string | null }>("SELECT to_regclass('public.standards') AS tbl");
      if (stdReg.rows[0]?.tbl) {
        const realStd = await pool.query<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM standards WHERE normalized_code NOT LIKE 'TEST%'"
        );
        if (realStd.rows[0].cnt > 0) {
          throw new Error(
            `[AN TOÀN DB] Từ chối chạy test migration 013: bảng standards đang chứa ${realStd.rows[0].cnt} bản ghi không phải TEST%.`
          );
        }
      }

      // 1. Nâng cấp từ 001..012 (idempotent nếu test DB đã có sẵn schema nền)
      const baseMigrations = readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql') && f < '013_standards_rag_stage_a.sql')
        .sort();
      for (const file of baseMigrations) {
        const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
        await pool.query(sql);
      }

      // Đảm bảo trạng thái sạch của 013 trước khi test
      await pool.query(down013).catch(() => undefined);

      // Tạo sẵn 1 dòng standards trước khi chạy 013 (giả lập DB hiện có)
      const preStd = await pool.query<{ id: string }>(
        `INSERT INTO standards (normalized_code, base_key, code_display, title_vi, status, detail_level)
         VALUES ('TESTTCVN013:2020', 'TESTTCVN013', 'TEST TCVN 013:2020', 'Tiêu chuẩn test 013', 'Active', 'full')
         ON CONFLICT (normalized_code) DO UPDATE SET code_display = EXCLUDED.code_display
         RETURNING id`
      );
      const stdId = preStd.rows[0].id;

      // 2. Chạy UP 013 lần 1 và lần 2 (kiểm tra idempotent)
      await pool.query(up013);
      await pool.query(up013);

      // Cột mới trên bản ghi có sẵn nhận đúng mặc định
      const stdAfter = await pool.query<{ distribution_scope: string; status_source: string | null }>(
        'SELECT distribution_scope, status_source FROM standards WHERE id = $1',
        [stdId]
      );
      expect(stdAfter.rows[0]).toEqual({
        distribution_scope: 'internal_only',
        status_source: null,
      });

      // 3. Kiểm tra standard_citations cho phép cùng target_norm ở 2 section/page khác nhau,
      //    nhưng chặn trùng hoàn toàn ở cùng section + page + target_norm + citation_type.
      //    Cùng đích nhắc lần 2 trong cùng section+page (occurrence_index khác) là 2 lần
      //    viện dẫn riêng biệt và phải được phép.
      const sec1 = await pool.query<{ id: string }>(
        `INSERT INTO standard_sections (standard_id, section_key, clause_no, title, heading_path, section_role, position, pipeline_version)
         VALUES ($1, 'sec-1', '1', 'Mục 1', '1 Mục 1', 'main', 1, 'v1') RETURNING id`,
        [stdId]
      );
      const sec2 = await pool.query<{ id: string }>(
        `INSERT INTO standard_sections (standard_id, section_key, clause_no, title, heading_path, section_role, position, pipeline_version)
         VALUES ($1, 'sec-2', '2', 'Mục 2', '2 Mục 2', 'main', 2, 'v1') RETURNING id`,
        [stdId]
      );

      await pool.query(
        `INSERT INTO standard_citations
           (source_standard_id, source_section_id, source_pdf_page, target_code_raw, target_norm, link_status, citation_type, pipeline_version)
         VALUES ($1, $2, 3, 'TCVN 9999:2019', 'TCVN9999:2019', 'unlinked', 'normative', 'v1'),
                ($1, $3, 5, 'TCVN 9999:2019', 'TCVN9999:2019', 'unlinked', 'normative', 'v1')`,
        [stdId, sec1.rows[0].id, sec2.rows[0].id]
      );
      // Lần nhắc thứ hai cùng đích, cùng section+page+type nhưng occurrence_index=1 -> được phép
      await pool.query(
        `INSERT INTO standard_citations
           (source_standard_id, source_section_id, source_pdf_page, occurrence_index, target_code_raw, target_norm, link_status, citation_type, pipeline_version)
         VALUES ($1, $2, 3, 1, 'TCVN 9999:2019', 'TCVN9999:2019', 'unlinked', 'normative', 'v1')`,
        [stdId, sec1.rows[0].id]
      );
      await expect(
        pool.query(
          `INSERT INTO standard_citations
             (source_standard_id, source_section_id, source_pdf_page, target_code_raw, target_norm, link_status, citation_type, pipeline_version)
           VALUES ($1, $2, 3, 'TCVN 9999:2019', 'TCVN9999:2019', 'unlinked', 'normative', 'v1')`,
          [stdId, sec1.rows[0].id]
        )
      ).rejects.toThrow();

      // 4. Kiểm tra XOR CHECK và partial unique index trên standard_access_grants
      const uRes = await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, status, user_type)
         VALUES ('mig013-ext@example.invalid', 'hash', 'viewer', 'active', 'external')
         ON CONFLICT DO NOTHING RETURNING id`
      );
      const userId =
        uRes.rows[0]?.id ??
        (await pool.query<{ id: string }>("SELECT id FROM users WHERE email = 'mig013-ext@example.invalid'")).rows[0].id;

      await expect(
        pool.query(
          'INSERT INTO standard_access_grants (user_id, standard_id, standard_base_key) VALUES ($1, $2, $3)',
          [userId, stdId, 'TESTTCVN013']
        )
      ).rejects.toThrow();

      const g1 = await pool.query<{ id: string }>(
        'INSERT INTO standard_access_grants (user_id, standard_id) VALUES ($1, $2) RETURNING id',
        [userId, stdId]
      );
      await expect(
        pool.query('INSERT INTO standard_access_grants (user_id, standard_id) VALUES ($1, $2)', [userId, stdId])
      ).rejects.toThrow();
      // Thu hồi grant cũ -> được phép cấp lại grant mới (partial unique index chỉ áp với revoked_at IS NULL)
      await pool.query('UPDATE standard_access_grants SET revoked_at = now() WHERE id = $1', [g1.rows[0].id]);
      await pool.query('INSERT INTO standard_access_grants (user_id, standard_id) VALUES ($1, $2)', [userId, stdId]);

      // 5. Chạy DOWN -> toàn bộ 10 bảng & 3 cột biến mất, nhưng row standards cũ vẫn còn
      await pool.query(down013);
      for (const tbl of EXPECTED_NEW_TABLES) {
        const reg = await pool.query<{ tbl: string | null }>('SELECT to_regclass($1) AS tbl', [`public.${tbl}`]);
        expect(reg.rows[0].tbl).toBeNull();
      }
      const stdSurvived = await pool.query<{ id: string }>('SELECT id FROM standards WHERE id = $1', [stdId]);
      expect(stdSurvived.rows).toHaveLength(1);

      // 6. Chạy UP lại sau DOWN
      await pool.query(up013);

      // Dọn dữ liệu test
      await pool.query(down013);
      await pool.query('DELETE FROM standards WHERE id = $1', [stdId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      await pool.query(up013);
    } finally {
      await pool.end();
    }
    // Test này áp dụng 13 migration + DOWN/UP nhiều lần: chạy riêng đã mất ~13 giây
    // trên tecco1 nên timeout mặc định 5 giây của Vitest là quá chặt.
  }, 60_000);
});
