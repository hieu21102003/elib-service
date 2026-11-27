import 'dotenv/config';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  assertEmbeddingColumnDimMatches,
  createGeminiEmbedderFromEnv,
  DeterministicFakeEmbedder,
  GeminiEmbedder,
  parseLegalEmbedDim,
  parseLegalEmbedMaxTokens,
  type Embedder,
} from '../legal/embeddings.js';
import {
  applySkipLevels,
  ingestLegalTarget,
  parseLegalMarkdown,
  parseSkipLevelsArg,
  type LegalChunkLevel,
} from '../legal/ingest.js';

/**
 * Nạp / cập nhật văn bản pháp luật (.md chuẩn SPEC.md) vào legal_documents + legal_chunks:
 *
 *   npm run backfill:legal -- [thư mục/file .md] [--dev] [--dry-run] [--rebuild] [--fake-embedder] [--skip-levels phu_luc]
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
  skipLevels: LegalChunkLevel[];
}

const DEFAULT_NORMALIZED_DIR = path.join('tools', 'legalmd', 'data', 'normalized');
// Đơn giá Paid Tier chính thức của gemini-embedding-001 (ai.google.dev): $0.15 / 1M input tokens
const GEMINI_EMBED_USD_PER_1M_TOKENS = 0.15;

export function parseLegalBackfillArgs(argv: string[]): LegalBackfillArgs {
  const args: LegalBackfillArgs = {
    targetPath: DEFAULT_NORMALIZED_DIR,
    dev: false,
    dryRun: false,
    rebuild: false,
    fakeEmbedder: false,
    skipLevels: [],
  };
  let positionalSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dev') args.dev = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--rebuild') args.rebuild = true;
    else if (a === '--fake-embedder') args.fakeEmbedder = true;
    else if (a === '--skip-levels') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('Thiếu giá trị cho --skip-levels (ví dụ: --skip-levels phu_luc)');
      }
      for (const lv of parseSkipLevelsArg(next)) {
        if (!args.skipLevels.includes(lv)) args.skipLevels.push(lv);
      }
    } else if (a.startsWith('--skip-levels=')) {
      for (const lv of parseSkipLevelsArg(a.slice('--skip-levels='.length))) {
        if (!args.skipLevels.includes(lv)) args.skipLevels.push(lv);
      }
    } else if (!a.startsWith('-') && !positionalSet) {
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

  let tokenCounter: GeminiEmbedder | null = null;
  if (!args.fakeEmbedder && process.env.GEMINI_API_KEY?.trim() && process.env.LEGAL_EMBED_MODEL?.trim()) {
    tokenCounter = createGeminiEmbedderFromEnv(process.env);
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
    const parsedInitial = parseLegalMarkdown(mdText, {
      dev: args.dev,
      filePath: fp,
      env: process.env,
    });
    const { parsed, skippedLevels, skippedChunks } = applySkipLevels(parsedInitial, args.skipLevels);
    const lv = parsed.levelCounts;
    for (const k of Object.keys(totalByLevel) as LegalChunkLevel[]) {
      totalByLevel[k] += lv[k];
    }
    console.log(
      `[DRY-RUN] ${path.basename(fp)} (so_hieu=${parsed.frontmatter.so_hieu}, dev_only=${parsed.devOnly}, sha256=${parsed.mdSha256.slice(0, 12)}) ` +
        `chunks=${parsed.chunks.length} (dieu=${lv.dieu}, khoan=${lv.khoan}, diem=${lv.diem}, phu_luc=${lv.phu_luc}, can_cu=${lv.can_cu})`
    );
    if (skippedChunks.length > 0) {
      const detail = skippedChunks
        .map((s) => `${s.chunkKey} (${s.level}, ${s.chars} chars, ~${s.estTokens} est_tok)`)
        .join('; ');
      console.log(
        `  [SKIP-LEVELS] ${parsed.frontmatter.so_hieu}: bỏ qua ${skippedChunks.length} chunk thuộc level=[${skippedLevels.join(',')}]: ${detail}`
      );
    }
    if ((parsed.frontmatter.phu_luc_khong_nap ?? []).length > 0) {
      console.log(
        `  [PHU_LUC_KHONG_NAP] ${parsed.frontmatter.so_hieu}: ${parsed.frontmatter.phu_luc_khong_nap.join(' | ')}`
      );
    }

    if (tokenCounter) {
      const t0 = Date.now();
      const realTokens = await tokenCounter.countTokens(parsed.chunks.map((c) => c.embedText));
      const elapsedMs = Date.now() - t0;
      const limit = tokenCounter.maxTokens;
      const warnThreshold = Math.floor(limit * 0.8);

      console.log(
        `[DRY-RUN] Bảng so sánh token (model=${tokenCounter.model}, limit=${limit}, ` +
          `countTokensAPI=${tokenCounter.countTokensSupported ? 'official' : 'fallback_est+15%'}, ${elapsedMs}ms):`
      );
      if (tokenCounter.countTokensFallbackReason) {
        console.log(`  [WARN] ${tokenCounter.countTokensFallbackReason}`);
      }
      console.log('  chunk_key                           | est_tok | real_tok | diff_%   | note');
      console.log('  ------------------------------------+---------+----------+----------+------------------------');

      let sumEst = 0;
      let sumReal = 0;
      let warnCount = 0;
      let overCount = 0;

      for (let i = 0; i < parsed.chunks.length; i++) {
        const ch = parsed.chunks[i];
        const est = ch.tokenCount;
        const real = realTokens[i];
        sumEst += est;
        sumReal += real;
        const diffPct = real > 0 ? ((est - real) / real) * 100 : 0;
        const diffStr = `${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}%`;

        let note = 'OK';
        if (real > limit) {
          overCount += 1;
          note = ch.level === 'dieu' ? 'OVER (>100%, auto-split)' : 'OVER (>100%, FAIL)';
        } else if (real > warnThreshold) {
          warnCount += 1;
          note = `WARN (>80%: ${((real / limit) * 100).toFixed(1)}%)`;
        }

        console.log(
          `  ${ch.chunkKey.padEnd(35)} | ${String(est).padStart(7)} | ${String(real).padStart(8)} | ${diffStr.padStart(8)} | ${note}`
        );
      }

      const avgDiffPct = sumReal > 0 ? ((sumEst - sumReal) / sumReal) * 100 : 0;
      const estCostUsd = (sumReal / 1_000_000) * GEMINI_EMBED_USD_PER_1M_TOKENS;
      console.log(
        `  [SUMMARY] total_est=${sumEst}, total_real=${sumReal}, total_diff=${avgDiffPct >= 0 ? '+' : ''}${avgDiffPct.toFixed(1)}%, ` +
          `max_real=${Math.max(...realTokens)}/${limit}, warn_gt_80pct=${warnCount}, over_limit=${overCount}, ` +
          `est_paid_cost=$${estCostUsd.toFixed(6)}`
      );
    }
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
    ? new DeterministicFakeEmbedder(
        parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM),
        'fake-deterministic-v1',
        parseLegalEmbedMaxTokens(process.env.LEGAL_EMBED_MAX_TOKENS)
      )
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
        skipLevels: args.skipLevels,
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
    let totalTokens = 0;
    let totalDurationMs = 0;
    for (const r of results) {
      if (r.status === 'skipped') {
        console.log(`  -> ${r.soHieu}: không đổi (md_sha256=${r.mdSha256.slice(0, 12)}), bỏ qua.`);
      } else if (r.autoSplitArticles.length > 0) {
        console.log(`  -> ${r.soHieu}: tự tách theo Khoản cho ${r.autoSplitArticles.join(', ')}`);
      }
      totalTokens += r.totalEmbedTokens;
      totalDurationMs += r.embedDurationMs;
      for (const k of Object.keys(totals) as LegalChunkLevel[]) {
        totals[k] += r.levelCounts[k];
      }
    }
    const estCostUsd = (totalTokens / 1_000_000) * GEMINI_EMBED_USD_PER_1M_TOKENS;
    console.log(
      `Hoàn tất backfill:legal (${results.length} file, model=${embedder.model}, dim=${embedder.dim}, max_tokens=${embedder.maxTokens}) — ` +
        `dieu=${totals.dieu}, khoan=${totals.khoan}, diem=${totals.diem}, phu_luc=${totals.phu_luc}, can_cu=${totals.can_cu} | ` +
        `embed_tokens=${totalTokens}, embed_time=${totalDurationMs}ms, est_paid_cost=$${estCostUsd.toFixed(6)}`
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
