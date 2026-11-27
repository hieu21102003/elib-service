import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import type { Queryable } from '../legal/embeddings.js';
import type { LegalDbPool } from '../legal/ingest.js';
import type { LegalBackupPayload } from './legal-backup.js';

/**
 * Khôi phục dữ liệu Legal RAG từ file backup `.json.gz` / `.json` (L2.8 mục 0a):
 *   - legal_documents
 *   - legal_chunks (kèm `embedding::vector`; cột `tsv` tự sinh lại)
 *   - legal_amendments
 *   - legal_chat_logs
 *
 * Cách dùng:
 *   npm run legal:restore -- backups/legal/legal-backup-YYYYMMDD-HHMMSS.json.gz [--yes]
 */

async function tableExists(client: Queryable, tableName: string): Promise<boolean> {
  const res = await client.query<{ tbl: string | null }>(
    'SELECT to_regclass($1) AS tbl',
    [`public.${tableName}`]
  );
  return Boolean(res.rows[0]?.tbl);
}

async function listWritableColumns(client: Queryable, tableName: string): Promise<Set<string>> {
  const res = await client.query<{ column_name: string; is_generated: string }>(
    `SELECT column_name, is_generated
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = $1`,
    [tableName]
  );
  const cols = new Set<string>();
  for (const r of res.rows) {
    if (r.is_generated === 'NEVER') cols.add(r.column_name);
  }
  return cols;
}

async function insertRowsForTable(
  client: Queryable,
  tableName: string,
  rows: Record<string, unknown>[],
  jsonbCols: Set<string>,
  vectorCols: Set<string>
): Promise<number> {
  if (rows.length === 0) return 0;
  const writableCols = await listWritableColumns(client, tableName);
  let inserted = 0;

  for (const row of rows) {
    const cols = Object.keys(row).filter((c) => writableCols.has(c));
    if (cols.length === 0) continue;

    const colSql = cols.map((c) => `"${c}"`).join(', ');
    const placeholders: string[] = [];
    const params: unknown[] = [];

    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      let val = row[col];
      if (jsonbCols.has(col) && val !== null && val !== undefined && typeof val !== 'string') {
        val = JSON.stringify(val);
      }
      params.push(val ?? null);
      if (vectorCols.has(col)) {
        placeholders.push(`$${i + 1}::vector`);
      } else if (jsonbCols.has(col)) {
        placeholders.push(`$${i + 1}::jsonb`);
      } else {
        placeholders.push(`$${i + 1}`);
      }
    }

    await client.query(
      `INSERT INTO ${tableName} (${colSql}) VALUES (${placeholders.join(', ')})`,
      params
    );
    inserted += 1;
  }

  // Đồng bộ lại sequence sau khi chèn id tường minh
  await client.query(
    `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${tableName}), 1), (SELECT COUNT(*) > 0 FROM ${tableName}))`,
    [tableName]
  );

  return inserted;
}

export async function restoreLegalBackup(
  pool: LegalDbPool,
  payload: LegalBackupPayload,
  opts: { allowOverwriteExisting?: boolean } = {}
): Promise<{
  database: string;
  restored: {
    legal_documents: number;
    legal_chunks: number;
    legal_chunks_with_embedding: number;
    legal_amendments: number;
    legal_chat_logs: number;
  };
}> {
  if (payload.format !== 'elib-legal-backup-v1') {
    throw new Error(`Định dạng file backup không hợp lệ: ${String((payload as { format?: unknown }).format)}`);
  }

  const client = await pool.connect();
  try {
    const dbRes = await client.query<{ db: string }>('SELECT current_database() AS db');
    const database = dbRes.rows[0]?.db ?? 'unknown';

    const existingDocsRes = await client.query<{ cnt: string | number }>(
      'SELECT count(*)::int AS cnt FROM legal_documents'
    );
    const existingDocs = Number(existingDocsRes.rows[0]?.cnt ?? 0);
    if (existingDocs > 0 && !opts.allowOverwriteExisting) {
      throw new Error(
        `Database "${database}" hiện đã có ${existingDocs} văn bản trong legal_documents. ` +
          `Thêm cờ --yes để xác nhận ghi đè dữ liệu hiện có.`
      );
    }

    const hasAmendments = await tableExists(client, 'legal_amendments');
    const hasChatLogs = await tableExists(client, 'legal_chat_logs');

    await client.query('BEGIN');

    const truncateTargets = [
      ...(hasAmendments ? ['legal_amendments'] : []),
      ...(hasChatLogs ? ['legal_chat_logs'] : []),
      'legal_chunks',
      'legal_documents',
    ];
    await client.query(`TRUNCATE ${truncateTargets.join(', ')} RESTART IDENTITY CASCADE`);

    const docCount = await insertRowsForTable(
      client,
      'legal_documents',
      payload.tables.legal_documents ?? [],
      new Set<string>(),
      new Set<string>()
    );
    const chunkCount = await insertRowsForTable(
      client,
      'legal_chunks',
      payload.tables.legal_chunks ?? [],
      new Set<string>(['cau_truc']),
      new Set<string>(['embedding'])
    );
    const amendCount = hasAmendments
      ? await insertRowsForTable(
          client,
          'legal_amendments',
          payload.tables.legal_amendments ?? [],
          new Set<string>(),
          new Set<string>()
        )
      : 0;
    const logCount = hasChatLogs
      ? await insertRowsForTable(
          client,
          'legal_chat_logs',
          payload.tables.legal_chat_logs ?? [],
          new Set<string>(['citations']),
          new Set<string>()
        )
      : 0;

    const embRes = await client.query<{ cnt: string | number }>(
      'SELECT count(*)::int AS cnt FROM legal_chunks WHERE embedding IS NOT NULL'
    );
    const embCount = Number(embRes.rows[0]?.cnt ?? 0);

    await client.query('COMMIT');

    return {
      database,
      restored: {
        legal_documents: docCount,
        legal_chunks: chunkCount,
        legal_chunks_with_embedding: embCount,
        legal_amendments: amendCount,
        legal_chat_logs: logCount,
      },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let inputPath = '';
  let yes = false;

  for (const a of argv) {
    if (a === '--') continue;
    else if (a === '--yes' || a === '--force') yes = true;
    else if (a.startsWith('-')) throw new Error(`Tham số không hỗ trợ: ${a}`);
    else if (!inputPath) inputPath = path.resolve(a);
    else throw new Error(`Tham số dư: ${a}`);
  }

  if (!inputPath) {
    throw new Error('Thiếu đường dẫn file backup. Cách dùng: npm run legal:restore -- <file.json.gz> [--yes]');
  }

  const rawBuf = readFileSync(inputPath);
  const jsonText = inputPath.endsWith('.gz') ? gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8');
  const payload = JSON.parse(jsonText) as LegalBackupPayload;

  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  try {
    const res = await restoreLegalBackup(pool, payload, { allowOverwriteExisting: yes });
    console.log(`[OK] Đã khôi phục Legal RAG vào database=${res.database} từ ${inputPath}:`);
    console.log(
      `  legal_documents=${res.restored.legal_documents}, ` +
        `legal_chunks=${res.restored.legal_chunks} (có embedding=${res.restored.legal_chunks_with_embedding}), ` +
        `legal_amendments=${res.restored.legal_amendments}, ` +
        `legal_chat_logs=${res.restored.legal_chat_logs}`
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-restore.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:restore thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
