import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { rebuildLegalAmendmentsIndex } from '../legal/amendments.js';

/**
 * Xây dựng lại bảng `legal_amendments` từ các văn bản đã nạp trong DB
 * và đồng bộ trường `phu_luc_khong_nap`, `huong_dan` từ `tools/legalmd/metadata/documents.yaml`
 * (không gọi embedding/LLM).
 *
 *   npm run legal:index-amendments [--meta path/to/documents.yaml] [--json]
 */

export interface DocMetaSyncEntry {
  phu_luc_khong_nap?: string[];
  huong_dan?: string[];
}

export function parseDocumentMetadataFieldsFromYaml(yamlText: string): Map<string, DocMetaSyncEntry> {
  const map = new Map<string, DocMetaSyncEntry>();
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  let currentSoHieu: string | null = null;
  let activeListField: 'phu_luc_khong_nap' | 'huong_dan' | null = null;

  const ensureEntry = (soHieu: string): DocMetaSyncEntry => {
    let entry = map.get(soHieu);
    if (!entry) {
      entry = {};
      map.set(soHieu, entry);
    }
    return entry;
  };

  const parseInlineArray = (raw: string): string[] => {
    const cleaned = raw.replace(/#.*$/, '').trim();
    const m = /^\[(.*)\]$/.exec(cleaned);
    if (!m) return [];
    const inner = m[1].trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, '').normalize('NFC'))
      .filter(Boolean);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const mDoc = /^-\s+so_hieu\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
    if (mDoc) {
      currentSoHieu = mDoc[1].normalize('NFC');
      activeListField = null;
      continue;
    }

    if (!currentSoHieu) continue;

    const mListStart = /^(phu_luc_khong_nap|huong_dan)\s*:\s*(.*)$/.exec(trimmed);
    if (mListStart) {
      const field = mListStart[1] as 'phu_luc_khong_nap' | 'huong_dan';
      const rest = mListStart[2].trim();
      const entry = ensureEntry(currentSoHieu);
      if (rest.startsWith('[')) {
        entry[field] = parseInlineArray(rest);
        activeListField = null;
      } else {
        entry[field] = [];
        activeListField = field;
      }
      continue;
    }

    if (activeListField) {
      const mItem = /^-\s+(.*)$/.exec(trimmed);
      if (mItem) {
        const val = mItem[1].trim().replace(/^["']|["']$/g, '').normalize('NFC');
        if (val) {
          const entry = ensureEntry(currentSoHieu);
          entry[activeListField] = [...(entry[activeListField] ?? []), val];
        }
        continue;
      }
      activeListField = null;
    }
  }

  return map;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let metaPath = path.resolve('tools', 'legalmd', 'metadata', 'documents.yaml');
  let asJson = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') asJson = true;
    else if (a === '--meta' && argv[i + 1]) metaPath = path.resolve(argv[++i]);
    else if (a === '--') continue;
    else throw new Error(`Tham số không hỗ trợ: ${a}`);
  }

  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  try {
    // 1. Đồng bộ phu_luc_khong_nap và huong_dan vào legal_documents nếu file documents.yaml tồn tại
    const syncedPhuLucDocs: Array<{ so_hieu: string; count: number }> = [];
    const syncedHuongDanDocs: Array<{ so_hieu: string; huong_dan: string[] }> = [];

    if (existsSync(metaPath)) {
      const yamlText = readFileSync(metaPath, 'utf8');
      const metaMap = parseDocumentMetadataFieldsFromYaml(yamlText);
      for (const [soHieu, entry] of metaMap.entries()) {
        if (entry.phu_luc_khong_nap !== undefined) {
          const res = await pool.query(
            `UPDATE legal_documents
                SET phu_luc_khong_nap = $2
              WHERE so_hieu = $1`,
            [soHieu, entry.phu_luc_khong_nap]
          );
          if ((res.rowCount ?? 0) > 0) {
            syncedPhuLucDocs.push({ so_hieu: soHieu, count: entry.phu_luc_khong_nap.length });
          }
        }
        if (entry.huong_dan !== undefined) {
          const res = await pool.query(
            `UPDATE legal_documents
                SET huong_dan = $2
              WHERE so_hieu = $1`,
            [soHieu, entry.huong_dan]
          );
          if ((res.rowCount ?? 0) > 0) {
            syncedHuongDanDocs.push({ so_hieu: soHieu, huong_dan: entry.huong_dan });
          }
        }
      }
    }

    // 2. Xây lại chỉ mục legal_amendments
    const summary = await rebuildLegalAmendmentsIndex(pool);

    if (asJson) {
      console.log(
        JSON.stringify({ syncedPhuLucDocs, syncedHuongDanDocs, ...summary }, null, 2)
      );
      return;
    }

    console.log(
      `[OK] legal_amendments: total=${summary.total} (parsed=${summary.parsedCount}, doc_level=${summary.docLevelCount})`
    );
    for (const a of summary.amendments) {
      const targetRef = a.target_dieu
        ? `Điều ${a.target_dieu}${a.target_khoan ? ` Khoản ${a.target_khoan}` : ''}${a.target_diem ? ` Điểm ${a.target_diem}` : ''}`
        : '(cấp văn bản)';
      console.log(
        `  [${a.confidence}] ${a.source_chunk_key} --(${a.action})--> ${a.target_so_hieu} ${targetRef}`
      );
    }
    if (syncedPhuLucDocs.length > 0) {
      console.log(
        `[OK] Đồng bộ phu_luc_khong_nap cho ${syncedPhuLucDocs.length} văn bản: ` +
          syncedPhuLucDocs.map((d) => `${d.so_hieu}(${d.count})`).join(', ')
      );
    }
    if (syncedHuongDanDocs.length > 0) {
      console.log(
        `[OK] Đồng bộ huong_dan cho ${syncedHuongDanDocs.length} văn bản: ` +
          syncedHuongDanDocs.map((d) => `${d.so_hieu}->[${d.huong_dan.join(', ')}]`).join(', ')
      );
    }
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-index-amendments.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:index-amendments thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
