import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../db.js';
import { extractDbNameFromUrl } from '../legal/db-safety.js';
import { DeterministicFakeEmbedder, type Embedder } from '../legal/embeddings.js';
import {
  assertStandardEmbeddingColumnDimMatches,
  createStandardsGeminiEmbedderFromEnv,
  DEFAULT_STANDARDS_EMBED_DIM,
  DEFAULT_STANDARDS_EMBED_MODEL,
  embedStandardChunks
} from '../standards/rag/embed.js';

export interface EmbedStandardsCliArgs {
  databaseUrl?: string;
  dryRun: boolean;
  confirmPaidTier: boolean;
  fakeEmbedder: boolean;
  batchSize?: number;
  model?: string;
  standardCodes: string[];
}

export function parseEmbedStandardsArgs(argv: string[]): EmbedStandardsCliArgs {
  let databaseUrl: string | undefined;
  let dryRun = false;
  let confirmPaidTier = false;
  let fakeEmbedder = false;
  let batchSize: number | undefined;
  let model: string | undefined;
  const standardCodes: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--database-url') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --database-url.');
      databaseUrl = next;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--confirm-paid-tier') {
      confirmPaidTier = true;
    } else if (a === '--fake-embedder') {
      fakeEmbedder = true;
    } else if (a === '--batch-size') {
      const next = argv[++i];
      const n = next ? Number.parseInt(next, 10) : Number.NaN;
      if (!Number.isInteger(n) || n <= 0) throw new Error('Giá trị --batch-size không hợp lệ.');
      batchSize = n;
    } else if (a === '--model') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --model.');
      model = next;
    } else if (a === '--standard') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --standard.');
      standardCodes.push(next);
    } else {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    }
  }

  return {
    databaseUrl,
    dryRun,
    confirmPaidTier,
    fakeEmbedder,
    batchSize,
    model,
    standardCodes
  };
}

async function main(): Promise<void> {
  const args = parseEmbedStandardsArgs(process.argv.slice(2));
  // Bắt buộc chỉ định rõ database pilot/test, KHÔNG fallback về DATABASE_URL (production).
  const dbUrl = args.databaseUrl?.trim() || process.env.TEST_DATABASE_URL?.trim();
  if (!dbUrl) {
    throw new Error(
      'Thiếu database đích. Hãy truyền --database-url <pilot-test-db-url> hoặc đặt TEST_DATABASE_URL (không fallback sang DATABASE_URL).'
    );
  }
  const dbName = extractDbNameFromUrl(dbUrl) ?? '(unknown)';
  console.log(
    `[embed:standards] Target DB="${dbName}", dryRun=${args.dryRun}, fakeEmbedder=${args.fakeEmbedder}`
  );

  let embedder: Embedder;
  if (args.fakeEmbedder || args.dryRun) {
    // Khi --dry-run không gọi API ngoài, chỉ dùng model id & dim tương thích để thống kê chunk + chi phí.
    embedder = new DeterministicFakeEmbedder(
      DEFAULT_STANDARDS_EMBED_DIM,
      args.model?.trim() || process.env.STANDARDS_EMBED_MODEL?.trim() || DEFAULT_STANDARDS_EMBED_MODEL
    );
  } else {
    embedder = createStandardsGeminiEmbedderFromEnv(process.env, {
      confirmPaidTier: args.confirmPaidTier,
      model: args.model,
      batchSize: args.batchSize
    });
  }

  const pool = createPool(dbUrl);
  try {
    await assertStandardEmbeddingColumnDimMatches(pool, embedder.dim);
    const summary = await embedStandardChunks(pool, embedder, {
      dryRun: args.dryRun,
      batchSize: args.batchSize,
      standardCodes: args.standardCodes
    });
    console.log(JSON.stringify({ targetDatabaseName: dbName, ...summary }, null, 2));
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
