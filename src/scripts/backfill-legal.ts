import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  assertEmbeddingColumnDimMatches,
  createGeminiEmbedderFromEnv,
  DeterministicFakeEmbedder,
  parseLegalEmbedDim,
  type Embedder,
} from '../legal/embeddings.js';
import {
  ingestLegalTarget,
  parseLegalMarkdown,
  type LegalChunkLevel,
} from '../legal/ingest.js';

/**
 * Nạp / cập nhật văn bản pháp luật (.md chuẩn SPEC.md) vào legal_documents + legal_chunks:
 *
 *   npm run backfill:legal -- [thư mục/file .md] [--dev] [--dry-run] [--rebuild] [--fake-embedder]
 *
 * Mặc định chỉ đọc `tools/legalmd/data/normalized`.
 * Chỉ đọc `dev_normalized/` / file `dev_only: true` khi có đồng thời:
 *   - cờ `--dev`
 *   - biến môi trường `ELIB_ALLOW_DEV_ONLY=1`
 *   - `NODE_ENV !== 'production'`
 */

export interface LegalBackfillArgs {
  targetPath: string;
  dev: boolean;
  dryRun: boolean;
  rebuild: boolean;
  fakeEmbedder: boolean;
}

const DEFAULT_NORMALIZED_DIR = path.join('tools', 'legalmd', 'data', 'normalized');

export function parseLegalBackfillArgs(argv: string[]): LegalBackfillArgs {
  const args: LegalBackfillArgs = {
    targetPath: DEFAULT_NORMALIZED_DIR,
    dev: false,
    dryRun: false,
    rebuild: false,
    fakeEmbedder: false,
  };
  let positionalSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dev') args.dev = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--rebuild') args.rebuild = true;
    else if (a === '--fake-embedder') args.fakeEmbedder = true;
    else if (!a.startsWith('-') && !positionalSet) {
      args.targetPath = a;
      positionalSet = true;
    } else {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    }
  }
  return args;
}

async function runDryOnly(args: LegalBackfillArgs): Promise<void> {
  const resolved = path.resolve(args.targetPath);
  const st = await stat(resolved);
  const mdFiles = st.isFile()
    ? [resolved]
    : (await readdir(resolved))
        .filter((f) => f.toLowerCase().endsWith('.md'))
        .sort()
        .map((f) => path.join(resolved, f));

  if (mdFiles.length === 0) {
    console.log(`[DRY-RUN] Không tìm thấy file .md nào tại: ${resolved}`);
    return;
  }

  const totalByLevel: Record<LegalChunkLevel, number> = {
    dieu: 0,
    khoan: 0,
    diem: 0,
    phu_luc: 0,
    can_cu: 0,
  };

  for (const fp of mdFiles) {
    const mdText = await readFile(fp, 'utf8');
    const parsed = parseLegalMarkdown(mdText, {
      dev: args.dev,
      filePath: fp,
      env: process.env,
    });
    const lv = parsed.levelCounts;
    for (const k of Object.keys(totalByLevel) as LegalChunkLevel[]) {
      totalByLevel[k] += lv[k];
    }
    console.log(
      `[DRY-RUN] ${path.basename(fp)} (so_hieu=${parsed.frontmatter.so_hieu}, dev_only=${parsed.devOnly}, sha256=${parsed.mdSha256.slice(0, 12)}) ` +
        `chunks=${parsed.chunks.length} (dieu=${lv.dieu}, khoan=${lv.khoan}, diem=${lv.diem}, phu_luc=${lv.phu_luc}, can_cu=${lv.can_cu})`
    );
  }
  console.log(
    `[DRY-RUN] Tổng ${mdFiles.length} văn bản: dieu=${totalByLevel.dieu}, khoan=${totalByLevel.khoan}, ` +
      `diem=${totalByLevel.diem}, phu_luc=${totalByLevel.phu_luc}, can_cu=${totalByLevel.can_cu}`
  );
}

async function main(): Promise<void> {
  const args = parseLegalBackfillArgs(process.argv.slice(2));

  if (args.dryRun) {
    await runDryOnly(args);
    return;
  }

  const cfg = loadConfig();
  const embedder: Embedder = args.fakeEmbedder
    ? new DeterministicFakeEmbedder(parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM))
    : createGeminiEmbedderFromEnv(process.env);

  const pool = createPool(cfg.databaseUrl);
  try {
    // Kiểm tra số chiều cột vector(N) khớp với LEGAL_EMBED_DIM / embedder.dim khi khởi động
    await assertEmbeddingColumnDimMatches(pool, embedder.dim);

    const results = await ingestLegalTarget(
      pool,
      embedder,
      args.targetPath,
      {
        dev: args.dev,
        dryRun: args.dryRun,
        rebuild: args.rebuild,
        env: process.env,
      },
      (msg) => console.log(msg)
    );

    const totals: Record<LegalChunkLevel, number> = {
      dieu: 0,
      khoan: 0,
      diem: 0,
      phu_luc: 0,
      can_cu: 0,
    };
    for (const r of results) {
      for (const k of Object.keys(totals) as LegalChunkLevel[]) {
        totals[k] += r.levelCounts[k];
      }
    }
    console.log(
      `Hoàn tất backfill:legal (${results.length} file, model=${embedder.model}, dim=${embedder.dim}) — ` +
        `dieu=${totals.dieu}, khoan=${totals.khoan}, diem=${totals.diem}, phu_luc=${totals.phu_luc}, can_cu=${totals.can_cu}`
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'backfill-legal.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] backfill:legal thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
