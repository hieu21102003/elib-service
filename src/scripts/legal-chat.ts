import 'dotenv/config';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  chatLegal,
  createGeminiChatClientFromEnv,
  FakeLlmClient,
  type LegalChatMode,
  type LegalChatResult,
  type LlmClient,
} from '../legal/chat.js';
import {
  createGeminiEmbedderFromEnv,
  DeterministicFakeEmbedder,
  parseLegalEmbedDim,
  parseLegalEmbedMaxTokens,
  type Embedder,
} from '../legal/embeddings.js';

/**
 * CLI hỏi-đáp trợ lý văn bản pháp luật (L2.4):
 *
 *   npm run legal:chat -- "câu hỏi" [--json] [--fake-llm] [--fake-embedder] [--debug]
 */

export interface LegalChatCliArgs {
  question: string;
  json: boolean;
  fakeLlm: boolean;
  fakeEmbedder: boolean;
  debug: boolean;
  mode?: LegalChatMode;
}

export function parseLegalChatArgs(argv: string[]): LegalChatCliArgs {
  const args: LegalChatCliArgs = {
    question: '',
    json: false,
    fakeLlm: false,
    fakeEmbedder: false,
    debug: false,
  };
  const parts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--fake-llm') args.fakeLlm = true;
    else if (a === '--fake-embedder') args.fakeEmbedder = true;
    else if (a === '--debug') args.debug = true;
    else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i].trim().toLowerCase();
      if (m !== 'single' && m !== 'claims') {
        throw new Error(`Giá trị --mode không hợp lệ: ${m} (chỉ nhận single|claims)`);
      }
      args.mode = m;
    } else if (a === '--') continue;
    else if (a.startsWith('-')) {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    } else {
      parts.push(a);
    }
  }
  args.question = parts.join(' ').trim();
  if (!args.question) {
    throw new Error('Thiếu câu hỏi. Cách dùng: npm run legal:chat -- "câu hỏi" [--mode single|claims] [--json] [--fake-llm]');
  }
  return args;
}

export function formatHumanChatResult(res: LegalChatResult): string {
  const lines: string[] = [];
  lines.push(
    `GATE=${res.gateBranch} | STATUS=${res.status} | CONFIDENCE=${res.confidence} | ` +
      `LATENCY=${res.latencyMs}ms | USAGE(in=${res.usage.inputTokens}, out=${res.usage.outputTokens})`
  );
  if (res.warnings.length > 0) {
    lines.push(`WARNINGS: [${res.warnings.join(', ')}]`);
  }
  lines.push('');
  lines.push('ANSWER:');
  lines.push(res.answer);
  lines.push('');
  lines.push(`CITATIONS (${res.citations.length}):`);
  if (res.citations.length === 0) {
    lines.push('  (không có)');
  } else {
    res.citations.forEach((c, idx) => {
      const refParts = [`Điều ${c.dieu || '?'}`];
      if (c.khoan) refParts.push(`Khoản ${c.khoan}`);
      if (c.diem) refParts.push(`Điểm ${c.diem}`);
      lines.push(`  [${idx + 1}] ${c.ten_van_ban} (${c.so_hieu}) — ${refParts.join(', ')}`);
      lines.push(`      "${c.quote}"`);
    });
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseLegalChatArgs(process.argv.slice(2));
  const cfg = loadConfig();

  const embedder: Embedder = args.fakeEmbedder
    ? new DeterministicFakeEmbedder(
        parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM),
        'fake-deterministic-v1',
        parseLegalEmbedMaxTokens(process.env.LEGAL_EMBED_MAX_TOKENS)
      )
    : createGeminiEmbedderFromEnv(process.env);

  const llm: LlmClient = args.fakeLlm
    ? new FakeLlmClient()
    : createGeminiChatClientFromEnv(process.env);

  const pool = createPool(cfg.databaseUrl);
  try {
    const result = await chatLegal(args.question, {
      pool,
      embedder,
      llm,
      debug: args.debug,
      ...(args.mode ? { mode: args.mode } : {}),
      env: process.env,
    });

    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatHumanChatResult(result));
    }
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-chat.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:chat thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
