import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { rebuildLegalAmendmentsIndex } from '../legal/amendments.js';

/**
 * Xây dựng lại bảng `legal_amendments` từ các văn bản đã nạp trong DB
 * và đồng bộ trường `phu_luc_khong_nap` từ `tools/legalmd/metadata/documents.yaml` (không gọi embedding/LLM).
 *
 *   npm run legal:index-amendments [--meta path/to/documents.yaml] [--json]
 */

function parsePhuLucKhongNapFromDocumentsYaml(yamlText: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  let currentSoHieu: string | null = null;
  let inPhuLucList = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const mDoc = /^-\s+so_hieu\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
    if (mDoc) {
      currentSoHieu = mDoc[1].normalize('NFC');
      inPhuLucList = false;
      continue;
    }

    if (!currentSoHieu) continue;

    if (/^phu_luc_khong_nap\s*:/.test(trimmed)) {
      inPhuLucList = true;
      const inlineMatch = /^phu_luc_khong_nap\s*:\s*\[(.*)\]\s*$/.exec(trimmed);
      if (inlineMatch) {
        inPhuLucList = false;
        const inner = inlineMatch[1].trim();
        if (inner) {
          const items = inner
            .split(',')
            .map((s) => s.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean);
          map.set(currentSoHieu, items);
        }
      }
      continue;
    }

    if (inPhuLucList) {
      const mItem = /^-\s+(.*)$/.exec(trimmed);
      if (mItem) {
        const val = mItem[1].trim().replace(/^["']|["']$/g, '');
        if (val) {
          const arr = map.get(currentSoHieu) ?? [];
          arr.push(val.normalize('NFC'));
          map.set(currentSoHieu, arr);
        }
        continue;
      }
      inPhuLucList = false;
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
    else throw new Error(`Tham số không hỗ trợ: ${a}`);
  }

  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  try {
    // 1. Đồng bộ phu_luc_khong_nap vào legal_documents nếu file documents.yaml tồn tại
    const syncedDocs: Array<{ so_hieu: string; count: number }> = [];
    if (existsSync(metaPath)) {
      const yamlText = readFileSync(metaPath, 'utf8');
      const plMap = parsePhuLucKhongNapFromDocumentsYaml(yamlText);
      for (const [soHieu, list] of plMap.entries()) {
        const res = await pool.query(
          `UPDATE legal_documents
              SET phu_luc_khong_nap = $2
            WHERE so_hieu = $1`,
          [soHieu, list]
        );
        if ((res.rowCount ?? 0) > 0) {
          syncedDocs.push({ so_hieu: soHieu, count: list.length });
        }
      }
    }

    // 2. Xây lại chỉ mục legal_amendments
    const summary = await rebuildLegalAmendmentsIndex(pool);

    if (asJson) {
      console.log(JSON.stringify({ syncedPhuLucDocs: syncedDocs, ...summary }, null, 2));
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
    if (syncedDocs.length > 0) {
      console.log(
        `[OK] Đồng bộ phu_luc_khong_nap cho ${syncedDocs.length} văn bản: ` +
          syncedDocs.map((d) => `${d.so_hieu}(${d.count})`).join(', ')
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[ERROR] legal:index-amendments thất bại: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
