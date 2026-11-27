import 'dotenv/config';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  createGeminiEmbedderFromEnv,
  DeterministicFakeEmbedder,
  parseLegalEmbedDim,
  parseLegalEmbedMaxTokens,
  type Embedder,
} from '../legal/embeddings.js';
import { retrieveLegal, type RetrieveLegalResult } from '../legal/retrieve.js';

/**
 * CLI tra cứu hybrid cho văn bản pháp luật (L2.3):
 *
 *   npm run legal:search -- "câu hỏi" [--json] [--explain] [--fake-embedder]
 */

export interface LegalSearchArgs {
  question: string;
  json: boolean;
  explain: boolean;
  fakeEmbedder: boolean;
}

export function parseLegalSearchArgs(argv: string[]): LegalSearchArgs {
  const args: LegalSearchArgs = {
    question: '',
    json: false,
    explain: false,
    fakeEmbedder: false,
  };
  const questionParts: string[] = [];

  for (const a of argv) {
    if (a === '--json') args.json = true;
    else if (a === '--explain') args.explain = true;
    else if (a === '--fake-embedder') args.fakeEmbedder = true;
    else if (a === '--') continue;
    else if (a.startsWith('-')) {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    } else {
      questionParts.push(a);
    }
  }

  args.question = questionParts.join(' ').trim();
  if (!args.question) {
    throw new Error('Thiếu câu hỏi. Cách dùng: npm run legal:search -- "câu hỏi" [--json] [--explain]');
  }
  return args;
}

export function formatHumanResult(result: RetrieveLegalResult, explain: boolean): string {
  const lines: string[] = [];

  lines.push(`DIRECT: ${JSON.stringify(result.direct)}`);
  lines.push(
    `SIGNALS: status=${result.signals.status}, confidence=${result.signals.confidence}, ` +
      `maxCosine=${result.signals.maxCosine}, ftsHitTokens=${result.signals.ftsHitTokens}, ` +
      `ftsTokensUsed=[${result.signals.ftsTokensUsed.join(', ')}]`
  );

  if (explain && result.explain) {
    const ex = result.explain;
    const droppedDfStr =
      ex.droppedHighDf.length > 0
        ? ex.droppedHighDf.map((d) => `${d.token}(${d.df}/${ex.totalChunksInScope}=${d.ratio})`).join(', ')
        : '(không)';
    lines.push(
      `EXPLAIN: rawTokens=[${ex.rawTokens.join(', ')}] | droppedStopwords=[${ex.droppedStopwords.join(', ')}] | ` +
        `droppedHighDf=[${droppedDfStr}]${ex.keptLowestDfFallback ? ' [fallback-lowest-df]' : ''}`
    );
    lines.push(
      `EXPLAIN: ftsQuery=${ex.ftsQuery ?? '(null)'} | ftsRankNorm=${ex.ftsRankNorm} | latencyMs=${JSON.stringify(ex.latencyMs)}`
    );
  }

  lines.push(`CHUNKS (${result.chunks.length}):`);
  if (result.chunks.length === 0) {
    lines.push('  (không có kết quả)');
  } else {
    result.chunks.forEach((ch, idx) => {
      const vecStr = ch.scores.vector !== undefined ? ch.scores.vector.toFixed(4) : '-';
      const ftsStr = ch.scores.fts !== undefined ? ch.scores.fts.toFixed(4) : '-';
      const rrfStr = ch.scores.rrf.toFixed(5);
      const dirStr = ch.scores.direct !== undefined ? `, direct=${ch.scores.direct}` : '';
      const rankStr =
        explain && ch.explain
          ? ` | ranks(vec=${ch.explain.vectorRank ?? '-'}, fts=${ch.explain.ftsRank ?? '-'})`
          : '';
      const flagStr = ch.flags.length > 0 ? ` | flags=[${ch.flags.join(',')}]` : '';
      lines.push(
        `  #${idx + 1} [${ch.source}] ${ch.chunk_key} (${ch.level}, tok=${ch.token_count}) — ${ch.heading_path}`
      );
      lines.push(
        `     scores(vec=${vecStr}, fts=${ftsStr}, rrf=${rrfStr}${dirStr})${rankStr}${flagStr}`
      );
    });
  }

  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseLegalSearchArgs(process.argv.slice(2));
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
    const result = await retrieveLegal(args.question, {
      pool,
      embedder,
      explain: args.explain,
      env: process.env,
    });

    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatHumanResult(result, args.explain));
    }
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-search.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:search thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
