import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { runPdfOcrBackfill, type PdfOcrBackfillArgs } from '../files/pdf-ocr-backfill.js';
import { LocalDiskStorage } from '../storage/local-disk.js';

/**
 * Hồi tố OCR PDF scan thành Searchable PDF qua sidecar GPU `elib-ocr`:
 *
 *   npm run backfill:ocr [-- --only-needs-ocr] [-- --all-pdfs]
 *                        [-- --retry-failed] [-- --enqueue-only]
 *                        [-- --limit 50] [-- --dry-run]
 */

function parseArgs(argv: string[]): PdfOcrBackfillArgs {
  const args: PdfOcrBackfillArgs = {
    onlyNeedsOcr: true,
    retryFailed: false,
    enqueueOnly: false,
    dryRun: false,
    limit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--only-needs-ocr') args.onlyNeedsOcr = true;
    else if (a === '--all-pdfs') args.onlyNeedsOcr = false;
    else if (a === '--retry-failed') args.retryFailed = true;
    else if (a === '--enqueue-only') args.enqueueOnly = true;
    else if (a === '--limit') args.limit = Number.parseInt(argv[++i] ?? '', 10);
    else if (a.startsWith('--limit=')) args.limit = Number.parseInt(a.slice('--limit='.length), 10);
  }
  if (args.limit !== null && (!Number.isFinite(args.limit) || args.limit < 1)) args.limit = null;
  return args;
}

const cfg = loadConfig();
const pool = createPool(cfg.databaseUrl);
const storage = new LocalDiskStorage(cfg.storageRoot);

try {
  await runPdfOcrBackfill(pool, storage, cfg, parseArgs(process.argv.slice(2)), (m) => console.log(m));
} finally {
  await pool.end();
}
