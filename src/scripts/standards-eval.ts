import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CurrentUser } from '../auth/session.js';
import { createPool } from '../db.js';
import { extractDbNameFromUrl } from '../legal/db-safety.js';
import { FakeLlmClient, type LlmClient } from '../legal/chat.js';
import { DeterministicFakeEmbedder, type Embedder } from '../legal/embeddings.js';
import {
  createStandardsGeminiEmbedderFromEnv,
  DEFAULT_STANDARDS_EMBED_DIM,
  DEFAULT_STANDARDS_EMBED_MODEL
} from '../standards/rag/embed.js';
import {
  chatStandards,
  createStandardsGeminiChatClientFromEnv,
  type StandardsChatResult
} from '../standards/rag/chat.js';
import { lightNormalizeCode } from '../standards/light-normalize.js';
import { type RetrievedStandardChunk } from '../standards/rag/retrieve.js';

export type StandardsEvalExpectation =
  | 'answered'
  | 'refused'
  | 'reference_not_found'
  | 'can_lam_ro';

export interface StandardsEvalExpectedCitation {
  standard_code: string;
  clause?: string;
  pdf_page_start?: number;
  pdf_page_end?: number;
}

export interface StandardsEvalQuestion {
  id: string;
  group: string;
  question: string;
  expect: StandardsEvalExpectation;
  expected_citations?: StandardsEvalExpectedCitation[];
  /** Mặc định false cho tới khi người dùng duyệt tay. Không tự đánh dấu verified. */
  verified: boolean;
  notes?: string;
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"');
  }
  return s;
}

/**
 * Đọc bộ câu hỏi vàng YAML (`eval/standards-questions-v1.yaml`).
 * Mọi mục thiếu `verified` đều bị ép về `false`.
 */
export function parseStandardsEvalYaml(yamlText: string): StandardsEvalQuestion[] {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const items: StandardsEvalQuestion[] = [];
  let current: Partial<StandardsEvalQuestion> | null = null;
  let inExpected = false;
  let curCit: Partial<StandardsEvalExpectedCitation> | null = null;

  const flushCit = () => {
    if (current && curCit && curCit.standard_code) {
      current.expected_citations = current.expected_citations ?? [];
      current.expected_citations.push({
        standard_code: curCit.standard_code,
        ...(curCit.clause ? { clause: curCit.clause } : {}),
        ...(curCit.pdf_page_start !== undefined ? { pdf_page_start: curCit.pdf_page_start } : {}),
        ...(curCit.pdf_page_end !== undefined ? { pdf_page_end: curCit.pdf_page_end } : {})
      });
    }
    curCit = null;
  };

  const flushItem = () => {
    flushCit();
    if (current && current.id && current.question && current.expect) {
      items.push({
        id: current.id,
        group: current.group ?? 'default',
        question: current.question,
        expect: current.expect,
        ...(current.expected_citations ? { expected_citations: current.expected_citations } : {}),
        verified: current.verified ?? false,
        ...(current.notes ? { notes: current.notes } : {})
      });
    }
    current = null;
    inExpected = false;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === 'questions:') continue;

    const indent = rawLine.search(/\S/);
    const mItem = /^\s{0,4}-\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
    if (mItem && indent <= 2) {
      flushItem();
      current = {};
      const [, k, v] = mItem;
      (current as Record<string, unknown>)[k] = unquoteYaml(v);
      continue;
    }

    if (!current) continue;

    if (/^\s+expected_citations\s*:\s*$/.test(rawLine)) {
      flushCit();
      inExpected = true;
      continue;
    }

    if (inExpected && indent >= 6) {
      const mCitStart = /^\s+-\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
      if (mCitStart) {
        flushCit();
        curCit = {};
        const [, ck, cv] = mCitStart;
        if (ck === 'pdf_page_start' || ck === 'pdf_page_end') {
          curCit[ck] = Number.parseInt(unquoteYaml(cv), 10);
        } else {
          (curCit as Record<string, unknown>)[ck] = unquoteYaml(cv);
        }
        continue;
      }
      const mCitProp = /^\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
      if (mCitProp && curCit) {
        const [, ck, cv] = mCitProp;
        if (ck === 'pdf_page_start' || ck === 'pdf_page_end') {
          curCit[ck] = Number.parseInt(unquoteYaml(cv), 10);
        } else {
          (curCit as Record<string, unknown>)[ck] = unquoteYaml(cv);
        }
        continue;
      }
    }

    const mField = /^\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
    if (mField && indent <= 5) {
      inExpected = false;
      flushCit();
      const [, k, v] = mField;
      if (k === 'verified') {
        current.verified = unquoteYaml(v).toLowerCase() === 'true';
      } else {
        (current as Record<string, unknown>)[k] = unquoteYaml(v);
      }
    }
  }
  flushItem();
  return items;
}

function normCodeKey(raw: string): string {
  return lightNormalizeCode(raw)?.normalized_code ?? raw.replace(/\s+/g, '').toUpperCase();
}

function matchesExpectedTarget(
  actual: {
    normalized_code: string;
    section_clause: string | null;
    heading_path: string;
    pdf_page_start: number;
    pdf_page_end: number;
  },
  expected: StandardsEvalExpectedCitation
): boolean {
  if (normCodeKey(actual.normalized_code) !== normCodeKey(expected.standard_code)) {
    return false;
  }
  if (expected.clause) {
    const expC = expected.clause.toUpperCase();
    const actC = (actual.section_clause ?? '').toUpperCase();
    const hpUpper = actual.heading_path.toUpperCase();
    const clauseHit =
      actC === expC ||
      actC.startsWith(`${expC}.`) ||
      hpUpper.includes(` ${expC} `) ||
      hpUpper.startsWith(`${expC} `) ||
      hpUpper.includes(`PHỤ LỤC ${expC}`);
    if (!clauseHit) return false;
  }
  if (expected.pdf_page_start !== undefined && expected.pdf_page_end !== undefined) {
    const overlaps =
      actual.pdf_page_end >= expected.pdf_page_start &&
      actual.pdf_page_start <= expected.pdf_page_end;
    if (!overlaps) return false;
  }
  return true;
}

export interface EvalCaseOutcome {
  id: string;
  group: string;
  expect: StandardsEvalExpectation;
  verified: boolean;
  passed: boolean;
  recallHit: boolean;
  citationAccurate: boolean;
  actualGateBranch: string;
  actualStatus: string;
  citationsCount: number;
  warnings: string[];
}

export interface StandardsEvalSummary {
  totalQuestions: number;
  verifiedCount: number;
  unverifiedCount: number;
  answeredCount: number;
  refusalExpectedCount: number;
  recallAtK: number;
  citationAccuracy: number;
  correctRefusalRate: number;
  falseRefusalRate: number;
  passedCount: number;
  byGroup: Record<string, { total: number; passed: number }>;
  cases: EvalCaseOutcome[];
}

export function scoreStandardsEvalRun(
  items: StandardsEvalQuestion[],
  resultsById: Map<
    string,
    { chat: StandardsChatResult; retrievedChunks: RetrievedStandardChunk[] }
  >
): StandardsEvalSummary {
  let verifiedCount = 0;
  let unverifiedCount = 0;
  let answeredExpected = 0;
  let recallHits = 0;
  let citationHits = 0;
  let falseRefusals = 0;
  let refusalExpected = 0;
  let correctRefusals = 0;
  let passedCount = 0;
  const byGroup: Record<string, { total: number; passed: number }> = {};
  const cases: EvalCaseOutcome[] = [];

  for (const item of items) {
    if (item.verified) verifiedCount += 1;
    else unverifiedCount += 1;

    const entry = resultsById.get(item.id);
    if (!entry) continue;
    const { chat, retrievedChunks } = entry;
    const expectedList = item.expected_citations ?? [];

    let recallHit = false;
    let citationAccurate = false;
    let passed = false;

    if (item.expect === 'answered') {
      answeredExpected += 1;
      recallHit =
        expectedList.length === 0
          ? retrievedChunks.length > 0
          : expectedList.some((exp) => retrievedChunks.some((ch) => matchesExpectedTarget(ch, exp)));
      if (recallHit) recallHits += 1;

      const isAnswered = chat.gateBranch === 'd' && chat.citations.length > 0;
      if (!isAnswered) {
        falseRefusals += 1;
      } else {
        citationAccurate =
          expectedList.length === 0
            ? true
            : expectedList.some((exp) =>
                chat.citations.some((cit) => matchesExpectedTarget(cit, exp))
              );
        if (citationAccurate) citationHits += 1;
      }
      passed = isAnswered && recallHit && citationAccurate;
    } else if (item.expect === 'reference_not_found') {
      refusalExpected += 1;
      passed = chat.status === 'reference_not_found' && chat.citations.length === 0;
      if (passed) correctRefusals += 1;
    } else if (item.expect === 'can_lam_ro') {
      refusalExpected += 1;
      passed = chat.status === 'can_lam_ro' && chat.citations.length === 0;
      if (passed) correctRefusals += 1;
    } else {
      // 'refused'
      refusalExpected += 1;
      passed = chat.gateBranch !== 'd' && chat.citations.length === 0;
      if (passed) correctRefusals += 1;
    }

    if (passed) passedCount += 1;
    byGroup[item.group] = byGroup[item.group] ?? { total: 0, passed: 0 };
    byGroup[item.group].total += 1;
    if (passed) byGroup[item.group].passed += 1;

    cases.push({
      id: item.id,
      group: item.group,
      expect: item.expect,
      verified: item.verified,
      passed,
      recallHit,
      citationAccurate,
      actualGateBranch: chat.gateBranch,
      actualStatus: chat.status,
      citationsCount: chat.citations.length,
      warnings: chat.warnings
    });
  }

  return {
    totalQuestions: cases.length,
    verifiedCount,
    unverifiedCount,
    answeredCount: answeredExpected,
    refusalExpectedCount: refusalExpected,
    recallAtK: answeredExpected > 0 ? Number((recallHits / answeredExpected).toFixed(4)) : 0,
    citationAccuracy: answeredExpected > 0 ? Number((citationHits / answeredExpected).toFixed(4)) : 0,
    correctRefusalRate:
      refusalExpected > 0 ? Number((correctRefusals / refusalExpected).toFixed(4)) : 0,
    falseRefusalRate: answeredExpected > 0 ? Number((falseRefusals / answeredExpected).toFixed(4)) : 0,
    passedCount,
    byGroup,
    cases
  };
}

export interface StandardsEvalCliArgs {
  questionsPath: string;
  databaseUrl?: string;
  confirmPaidTier: boolean;
  fakeEmbedder: boolean;
  fakeLlm: boolean;
  userType: 'internal' | 'external';
  json: boolean;
  outPath?: string;
}

export function parseStandardsEvalArgs(argv: string[]): StandardsEvalCliArgs {
  let questionsPath = path.resolve(process.cwd(), 'eval', 'standards-questions-v1.yaml');
  let databaseUrl: string | undefined;
  let confirmPaidTier = false;
  let fakeEmbedder = false;
  let fakeLlm = false;
  let userType: 'internal' | 'external' = 'internal';
  let json = false;
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--questions') {
      const next = argv[++i];
      if (!next) throw new Error('Thiếu giá trị cho --questions.');
      questionsPath = path.resolve(next);
    } else if (a === '--database-url') {
      const next = argv[++i];
      if (!next) throw new Error('Thiếu giá trị cho --database-url.');
      databaseUrl = next;
    } else if (a === '--confirm-paid-tier') {
      confirmPaidTier = true;
    } else if (a === '--fake-embedder') {
      fakeEmbedder = true;
    } else if (a === '--fake-llm') {
      fakeLlm = true;
    } else if (a === '--user-type') {
      const next = argv[++i];
      if (next !== 'internal' && next !== 'external') {
        throw new Error('--user-type chỉ nhận internal hoặc external.');
      }
      userType = next;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--out') {
      const next = argv[++i];
      if (!next) throw new Error('Thiếu giá trị cho --out.');
      outPath = path.resolve(next);
    } else {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    }
  }

  return {
    questionsPath,
    databaseUrl,
    confirmPaidTier,
    fakeEmbedder,
    fakeLlm,
    userType,
    json,
    outPath
  };
}

async function main(): Promise<void> {
  const args = parseStandardsEvalArgs(process.argv.slice(2));
  const dbUrl = args.databaseUrl?.trim() || process.env.TEST_DATABASE_URL?.trim();
  if (!dbUrl) {
    throw new Error(
      'Thiếu database đích. Hãy truyền --database-url <pilot-test-db-url> hoặc đặt TEST_DATABASE_URL.'
    );
  }
  const dbName = extractDbNameFromUrl(dbUrl) ?? '(unknown)';
  const rawYaml = await readFile(args.questionsPath, 'utf8');
  const questions = parseStandardsEvalYaml(rawYaml);

  const embedder: Embedder = args.fakeEmbedder
    ? new DeterministicFakeEmbedder(DEFAULT_STANDARDS_EMBED_DIM, DEFAULT_STANDARDS_EMBED_MODEL)
    : createStandardsGeminiEmbedderFromEnv(process.env, { confirmPaidTier: args.confirmPaidTier });

  const llm: LlmClient = args.fakeLlm
    ? new FakeLlmClient()
    : createStandardsGeminiChatClientFromEnv(process.env, { confirmPaidTier: args.confirmPaidTier });

  const evalUser: CurrentUser = {
    id: '00000000-0000-0000-0000-00000000c001',
    username: `eval_${args.userType}`,
    email: `eval-${args.userType}@example.invalid`,
    displayName: `Eval ${args.userType}`,
    role: 'viewer',
    status: 'active',
    userType: args.userType,
    mustChangePassword: false
  };

  const pool = createPool(dbUrl);
  const resultsById = new Map<
    string,
    { chat: StandardsChatResult; retrievedChunks: RetrievedStandardChunk[] }
  >();

  try {
    for (const q of questions) {
      const res = await chatStandards(q.question, {
        pool,
        embedder,
        llm,
        user: evalUser,
        debug: true,
        skipDbLog: true
      });
      resultsById.set(q.id, {
        chat: res,
        retrievedChunks: res.debug?.chunks ?? []
      });
    }
  } finally {
    await pool.end();
  }

  const summary = scoreStandardsEvalRun(questions, resultsById);
  const payload = { targetDatabaseName: dbName, questionsFile: args.questionsPath, ...summary };

  if (args.outPath) {
    mkdirSync(path.dirname(args.outPath), { recursive: true });
    writeFileSync(args.outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `[standards:eval] DB="${dbName}", total=${summary.totalQuestions} (verified=${summary.verifiedCount}, unverified=${summary.unverifiedCount}), ` +
        `Recall@K=${(summary.recallAtK * 100).toFixed(1)}%, CitationAcc=${(summary.citationAccuracy * 100).toFixed(1)}%, ` +
        `CorrectRefusal=${(summary.correctRefusalRate * 100).toFixed(1)}%, FalseRefusal=${(summary.falseRefusalRate * 100).toFixed(1)}%`
    );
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
