import type { Queryable } from './embeddings.js';

/**
 * Trích tên database từ PostgreSQL connection string.
 */
export function extractDbNameFromUrl(databaseUrl: string): string | null {
  const trimmed = databaseUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const dbName = parsed.pathname.replace(/^\/+/, '').trim();
    return dbName || null;
  } catch {
    const m = /\/([^/?#]+)(?:[?#]|$)/.exec(trimmed);
    return m ? m[1] : null;
  }
}

/**
 * Ưu tiên TEST_DATABASE_URL cho test tích hợp DB; chỉ fallback sang DATABASE_URL nếu không đặt.
 */
export function resolveTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const testUrl = env.TEST_DATABASE_URL?.trim();
  if (testUrl) return testUrl;
  const dbUrl = env.DATABASE_URL?.trim();
  return dbUrl || null;
}

export interface AssertSafeTestDbOptions {
  /** Mặc định false: bắt buộc tên database chứa "test" (vd elib_test). */
  allowNonTestDbName?: boolean;
}

/**
 * Chốt chặn an toàn cho mọi test tích hợp DB (L2.8 mục 0b):
 * 1) Tên DB (từ URL và từ SELECT current_database()) phải chứa "test" (vd elib_test),
 *    KHÔNG cho phép chạy trên DB dev/prod như "elib".
 * 2) Nếu bảng `legal_documents` đã tồn tại và chứa bất kỳ văn bản thật nào
 *    (`so_hieu NOT LIKE 'TEST%'`), LUÔN từ chối chạy — không bao giờ cho phép phá dữ liệu legal thật.
 */
export async function assertSafeTestDatabase(
  pool: Queryable,
  databaseUrl: string,
  opts: AssertSafeTestDbOptions = {}
): Promise<{ databaseName: string; realLegalDocsCount: number }> {
  const urlDbName = extractDbNameFromUrl(databaseUrl);

  let dbName = urlDbName;
  try {
    const res = await pool.query<{ db: string }>('SELECT current_database() AS db');
    if (res.rows[0]?.db) {
      dbName = res.rows[0].db;
    }
  } catch {
    // Giữ tên trích từ URL nếu mock tối giản không hỗ trợ current_database()
  }

  const effectiveName = dbName ?? '(không xác định)';
  if (!opts.allowNonTestDbName && !/test/i.test(effectiveName)) {
    throw new Error(
      `[AN TOÀN DB] Từ chối chạy test tích hợp trên database "${effectiveName}" vì tên DB không chứa "test". ` +
        `Hãy dùng DB test riêng (vd TEST_DATABASE_URL=postgres://elib:change-me@127.0.0.1:5439/elib_test).`
    );
  }

  // Kiểm tra xem DB có đang chứa dữ liệu legal thật hay không
  const regRes = await pool.query<{ tbl: string | null }>(
    "SELECT to_regclass('public.legal_documents') AS tbl"
  );
  let realLegalDocsCount = 0;
  if (regRes.rows[0]?.tbl) {
    const cntRes = await pool.query<{ cnt: string | number }>(
      "SELECT count(*)::int AS cnt FROM legal_documents WHERE so_hieu NOT LIKE 'TEST%'"
    );
    realLegalDocsCount = Number(cntRes.rows[0]?.cnt ?? 0);
  }

  if (realLegalDocsCount > 0) {
    throw new Error(
      `[AN TOÀN DB] Từ chối chạy test tích hợp: database "${effectiveName}" đang chứa ${realLegalDocsCount} ` +
        `văn bản pháp luật thật (so_hieu không bắt đầu bằng TEST). KHÔNG chạy test DB trên elib-postgres-dev/prod!`
    );
  }

  return { databaseName: effectiveName, realLegalDocsCount };
}
