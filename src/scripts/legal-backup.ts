import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import type { Queryable } from '../legal/embeddings.js';

/**
 * Sao lưu toàn bộ dữ liệu Legal RAG (L2.8 mục 0a):
 *   - legal_documents
 *   - legal_chunks (kèm cột vector `embedding`)
 *   - legal_amendments (nếu bảng tồn tại)
 *   - legal_chat_logs
 *
 * Dùng trực tiếp kết nối PostgreSQL (`pg`), nén `.json.gz` (không phụ thuộc binary `pg_dump` trên host).
 *
 * Cách dùng:
 *   npm run legal:backup [-- --out backups/legal/custom.json.gz]
 */

export interface LegalBackupPayload {
  format: 'elib-legal-backup-v1';
  createdAt: string;
  database: string;
  tables: {
    legal_documents: Record<string, unknown>[];
    legal_chunks: Record<string, unknown>[];
    legal_amendments: Record<string, unknown>[];
    legal_chat_logs: Record<string, unknown>[];
  };
  counts: {
    legal_documents: number;
    legal_chunks: number;
    legal_chunks_with_embedding: number;
    legal_amendments: number;
    legal_chat_logs: number;
  };
}

function formatDateLocalIso(val: unknown): unknown {
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return val.toISOString();
  }
  return val;
}

function formatPgDateOnly(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s || null;
}

async function tableExists(pool: Queryable, tableName: string): Promise<boolean> {
  const res = await pool.query<{ tbl: string | null }>(
    'SELECT to_regclass($1) AS tbl',
    [`public.${tableName}`]
  );
  return Boolean(res.rows[0]?.tbl);
}

async function listTableColumns(pool: Queryable, tableName: string): Promise<string[]> {
  const res = await pool.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = $1
      ORDER BY ordinal_position ASC`,
    [tableName]
  );
  return res.rows.map((r) => r.column_name);
}

export async function exportLegalBackup(pool: Queryable): Promise<LegalBackupPayload> {
  const dbRes = await pool.query<{ db: string }>('SELECT current_database() AS db');
  const database = dbRes.rows[0]?.db ?? 'unknown';

  const docCols = await listTableColumns(pool, 'legal_documents');
  const docsSelect = docCols.map((c) => `"${c}"`).join(', ');
  const docsRes = await pool.query<Record<string, unknown>>(
    `SELECT ${docsSelect} FROM legal_documents ORDER BY id ASC`
  );
  const legalDocuments = docsRes.rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (k === 'ngay_ban_hanh' || k === 'ngay_hieu_luc') {
        out[k] = formatPgDateOnly(v);
      } else {
        out[k] = formatDateLocalIso(v);
      }
    }
    return out;
  });

  // Bỏ cột sinh tự động `tsv`, giữ nguyên `embedding::text`
  const chunkCols = (await listTableColumns(pool, 'legal_chunks')).filter((c) => c !== 'tsv');
  const chunksSelect = chunkCols
    .map((c) => (c === 'embedding' ? 'embedding::text AS embedding' : `"${c}"`))
    .join(', ');
  const chunksRes = await pool.query<Record<string, unknown>>(
    `SELECT ${chunksSelect} FROM legal_chunks ORDER BY id ASC`
  );
  const legalChunks = chunksRes.rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = formatDateLocalIso(v);
    }
    return out;
  });

  let legalAmendments: Record<string, unknown>[] = [];
  if (await tableExists(pool, 'legal_amendments')) {
    const amCols = await listTableColumns(pool, 'legal_amendments');
    const amSelect = amCols.map((c) => `"${c}"`).join(', ');
    const amRes = await pool.query<Record<string, unknown>>(
      `SELECT ${amSelect} FROM legal_amendments ORDER BY id ASC`
    );
    legalAmendments = amRes.rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k === 'effective_date') out[k] = formatPgDateOnly(v);
        else out[k] = formatDateLocalIso(v);
      }
      return out;
    });
  }

  let legalChatLogs: Record<string, unknown>[] = [];
  if (await tableExists(pool, 'legal_chat_logs')) {
    const logCols = await listTableColumns(pool, 'legal_chat_logs');
    const logSelect = logCols.map((c) => `"${c}"`).join(', ');
    const logRes = await pool.query<Record<string, unknown>>(
      `SELECT ${logSelect} FROM legal_chat_logs ORDER BY id ASC`
    );
    legalChatLogs = logRes.rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = formatDateLocalIso(v);
      }
      return out;
    });
  }

  const withEmbedding = legalChunks.filter((c) => typeof c.embedding === 'string' && c.embedding.length > 0).length;

  return {
    format: 'elib-legal-backup-v1',
    createdAt: new Date().toISOString(),
    database,
    tables: {
      legal_documents: legalDocuments,
      legal_chunks: legalChunks,
      legal_amendments: legalAmendments,
      legal_chat_logs: legalChatLogs,
    },
    counts: {
      legal_documents: legalDocuments.length,
      legal_chunks: legalChunks.length,
      legal_chunks_with_embedding: withEmbedding,
      legal_amendments: legalAmendments.length,
      legal_chat_logs: legalChatLogs.length,
    },
  };
}

function buildDefaultBackupPath(): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  return path.resolve('backups', 'legal', `legal-backup-${stamp}.json.gz`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let outPath = buildDefaultBackupPath();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    else if (a === '--out' && argv[i + 1]) outPath = path.resolve(argv[++i]);
    else throw new Error(`Tham số không hỗ trợ: ${a}`);
  }

  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  try {
    const payload = await exportLegalBackup(pool);
    mkdirSync(path.dirname(outPath), { recursive: true });
    const rawJson = JSON.stringify(payload);
    const bytes = outPath.endsWith('.gz') ? gzipSync(Buffer.from(rawJson, 'utf8')) : Buffer.from(rawJson, 'utf8');
    writeFileSync(outPath, bytes);

    console.log(`[OK] Đã sao lưu dữ liệu Legal RAG (database=${payload.database}):`);
    console.log(`  File: ${outPath} (${(bytes.length / 1024).toFixed(1)} KB)`);
    console.log(
      `  Số dòng: legal_documents=${payload.counts.legal_documents}, ` +
        `legal_chunks=${payload.counts.legal_chunks} (có embedding=${payload.counts.legal_chunks_with_embedding}), ` +
        `legal_amendments=${payload.counts.legal_amendments}, ` +
        `legal_chat_logs=${payload.counts.legal_chat_logs}`
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-backup.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:backup thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
