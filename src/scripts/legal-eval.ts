import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  chatLegal,
  createGeminiChatClientFromEnv,
  FakeLlmClient,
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
 * Bộ chạy đánh giá Legal RAG (L2.4):
 *
 *   npm run legal:eval -- [path/to/legal-questions.yaml] [--fake-llm] [--fake-embedder] [--json]
 */

export type EvalExpectation = 'answered' | 'refused' | 'reference_not_found';

export interface EvalExpectedCitation {
  dieu: string;
  khoan?: string;
  diem?: string;
}

export interface EvalTieredCitations {
  primary: EvalExpectedCitation[];
  acceptable?: EvalExpectedCitation[];
}

export type EvalExpectedCitationsSpec = EvalExpectedCitation[] | EvalTieredCitations;

export interface EvalQuestionItem {
  id: string;
  group: string;
  question: string;
  expect: EvalExpectation;
  expected_citations?: EvalExpectedCitationsSpec;
  note?: string;
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Bộ đọc YAML gọn nhẹ dành riêng cho cấu trúc `eval/legal-questions.yaml` (không cần thêm dependency).
 * Hỗ trợ cả hai dạng `expected_citations`:
 *   - danh sách phẳng `[{ dieu, khoan?, diem? }]`
 *   - phân tầng `{ primary: [...], acceptable?: [...] }`
 */
export function parseEvalQuestionsYaml(yamlText: string): EvalQuestionItem[] {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const items: EvalQuestionItem[] = [];
  let current: Partial<EvalQuestionItem> | null = null;
  let inExpectedCitations = false;
  let citationSubKey: 'flat' | 'primary' | 'acceptable' | null = null;
  let currentCitation: Partial<EvalExpectedCitation> | null = null;

  const flushCitation = () => {
    if (current && currentCitation && currentCitation.dieu) {
      const cit: EvalExpectedCitation = {
        dieu: currentCitation.dieu,
        ...(currentCitation.khoan ? { khoan: currentCitation.khoan } : {}),
        ...(currentCitation.diem ? { diem: currentCitation.diem } : {}),
      };
      if (citationSubKey === 'primary' || citationSubKey === 'acceptable') {
        const tiered: EvalTieredCitations =
          current.expected_citations && !Array.isArray(current.expected_citations)
            ? current.expected_citations
            : { primary: [] };
        if (citationSubKey === 'primary') {
          tiered.primary.push(cit);
        } else {
          tiered.acceptable = tiered.acceptable ?? [];
          tiered.acceptable.push(cit);
        }
        current.expected_citations = tiered;
      } else {
        const arr = Array.isArray(current.expected_citations) ? current.expected_citations : [];
        arr.push(cit);
        current.expected_citations = arr;
      }
    }
    currentCitation = null;
  };

  const flushItem = () => {
    flushCitation();
    if (current && current.id && current.question && current.expect) {
      items.push({
        id: current.id,
        group: current.group ?? 'default',
        question: current.question,
        expect: current.expect,
        ...(current.expected_citations ? { expected_citations: current.expected_citations } : {}),
        ...(current.note ? { note: current.note } : {}),
      });
    }
    current = null;
    inExpectedCitations = false;
    citationSubKey = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === 'questions:') continue;

    // Bắt đầu mục câu hỏi mới: "  - id: ..."
    const mItem = /^\s{0,4}-\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
    if (mItem && rawLine.search(/\S/) <= 2) {
      flushItem();
      current = {};
      const [, k, v] = mItem;
      (current as Record<string, unknown>)[k] = unquoteYaml(v);
      continue;
    }

    if (!current) continue;

    // Bắt đầu khối expected_citations
    if (/^\s{4}expected_citations\s*:\s*$/.test(rawLine)) {
      inExpectedCitations = true;
      citationSubKey = 'flat';
      continue;
    }

    if (inExpectedCitations) {
      const indent = rawLine.search(/\S/);
      // Thoát khối expected_citations khi thụt lề trở lại <= 4
      if (indent <= 4) {
        flushCitation();
        inExpectedCitations = false;
        citationSubKey = null;
      } else {
        // Nhánh phân tầng: "      primary:" hoặc "      acceptable:"
        const mTier = /^\s{6}(primary|acceptable)\s*:\s*$/.exec(rawLine);
        if (mTier) {
          flushCitation();
          citationSubKey = mTier[1] as 'primary' | 'acceptable';
          if (!current.expected_citations || Array.isArray(current.expected_citations)) {
            current.expected_citations = { primary: [] };
          }
          continue;
        }
        // Bắt đầu 1 mục citation (indent 6 cho dạng phẳng hoặc indent 8 cho dạng primary/acceptable)
        const mCitStart = /^\s{6,10}-\s+([a-zA-Z_]+)\s*:\s*(.*)$/.exec(rawLine);
        if (mCitStart) {
          flushCitation();
          currentCitation = {};
          const [, k, v] = mCitStart;
          (currentCitation as Record<string, string>)[k] = unquoteYaml(v);
          continue;
        }
        // Trường tiếp theo của citation đang mở
        const mCitField = /^\s{8,14}([a-zA-Z_]+)\s*:\s*(.*)$/.exec(rawLine);
        if (mCitField && currentCitation) {
          const [, k, v] = mCitField;
          (currentCitation as Record<string, string>)[k] = unquoteYaml(v);
          continue;
        }
        continue;
      }
    }

    const mField = /^\s{4}([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(rawLine);
    if (mField) {
      const [, k, v] = mField;
      (current as Record<string, unknown>)[k] = unquoteYaml(v);
    }
  }

  flushItem();
  return items;
}

export interface EvalCaseOutcome {
  id: string;
  group: string;
  question: string;
  expect: EvalExpectation;
  actual: EvalExpectation;
  passed: boolean;
  citationMatchTier?: 'primary' | 'acceptable' | 'none';
  reason?: string;
  gateBranch: string;
  status: string;
  confidence: string;
  citationsCount: number;
  rejectedCitationsCount: number;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
}

function matchesCitationList(
  expectedList: EvalExpectedCitation[],
  actualCitations: LegalChatResult['citations']
): boolean {
  if (expectedList.length === 0) return false;
  return expectedList.every((exp) =>
    actualCitations.some((c) => {
      if (c.dieu.toLowerCase() !== exp.dieu.toLowerCase()) return false;
      if (exp.khoan && (c.khoan ?? '').toLowerCase() !== exp.khoan.toLowerCase()) return false;
      if (exp.diem && (c.diem ?? '').toLowerCase() !== exp.diem.toLowerCase()) return false;
      return true;
    })
  );
}

export function evaluateCase(item: EvalQuestionItem, res: LegalChatResult): EvalCaseOutcome {
  let actual: EvalExpectation;
  if (res.status === 'reference_not_found') {
    actual = 'reference_not_found';
  } else if (res.citations.length === 0) {
    actual = 'refused';
  } else {
    actual = 'answered';
  }

  let passed = actual === item.expect;
  let reason: string | undefined;
  let citationMatchTier: 'primary' | 'acceptable' | 'none' | undefined;

  if (!passed) {
    reason = `expect=${item.expect}, actual=${actual}`;
  } else if (item.expect === 'answered' && item.expected_citations) {
    if (Array.isArray(item.expected_citations)) {
      if (item.expected_citations.length > 0) {
        if (matchesCitationList(item.expected_citations, res.citations)) {
          citationMatchTier = 'primary';
        } else {
          passed = false;
          citationMatchTier = 'none';
          reason = `missing expected_citation (${JSON.stringify(item.expected_citations)})`;
        }
      }
    } else {
      const { primary, acceptable = [] } = item.expected_citations;
      if (matchesCitationList(primary, res.citations)) {
        citationMatchTier = 'primary';
      } else if (acceptable.length > 0 && matchesCitationList(acceptable, res.citations)) {
        citationMatchTier = 'acceptable';
        reason = 'matched acceptable_citation';
      } else {
        passed = false;
        citationMatchTier = 'none';
        reason = `missing primary/acceptable citation (${JSON.stringify(item.expected_citations)})`;
      }
    }
  }

  return {
    id: item.id,
    group: item.group,
    question: item.question,
    expect: item.expect,
    actual,
    passed,
    ...(citationMatchTier ? { citationMatchTier } : {}),
    ...(reason ? { reason } : {}),
    gateBranch: res.gateBranch,
    status: res.status,
    confidence: res.confidence,
    citationsCount: res.citations.length,
    rejectedCitationsCount: res.rejectedCitationsCount,
    usage: res.usage,
    latencyMs: res.latencyMs,
  };
}

export interface EvalSummary {
  total: number;
  passed: number;
  passRate: number;
  byGroup: Record<string, { total: number; passed: number; passRate: number }>;
  refusalExpectedTotal: number;
  refusalCorrectTotal: number;
  refusalAccuracy: number;
  totalRejectedCitations: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  avgLatencyMs: number;
  outcomes: EvalCaseOutcome[];
}

export function summarizeEvalOutcomes(outcomes: EvalCaseOutcome[]): EvalSummary {
  const total = outcomes.length;
  const passed = outcomes.filter((o) => o.passed).length;

  const byGroup: Record<string, { total: number; passed: number; passRate: number }> = {};
  for (const o of outcomes) {
    const g = byGroup[o.group] ?? { total: 0, passed: 0, passRate: 0 };
    g.total += 1;
    if (o.passed) g.passed += 1;
    byGroup[o.group] = g;
  }
  for (const g of Object.values(byGroup)) {
    g.passRate = g.total > 0 ? Number((g.passed / g.total).toFixed(4)) : 0;
  }

  const refusalCases = outcomes.filter(
    (o) => o.expect === 'refused' || o.expect === 'reference_not_found'
  );
  const refusalExpectedTotal = refusalCases.length;
  const refusalCorrectTotal = refusalCases.filter((o) => o.passed).length;
  const refusalAccuracy =
    refusalExpectedTotal > 0 ? Number((refusalCorrectTotal / refusalExpectedTotal).toFixed(4)) : 1;

  const totalRejectedCitations = outcomes.reduce((s, o) => s + o.rejectedCitationsCount, 0);
  const totalInputTokens = outcomes.reduce((s, o) => s + o.usage.inputTokens, 0);
  const totalOutputTokens = outcomes.reduce((s, o) => s + o.usage.outputTokens, 0);
  const avgLatencyMs =
    total > 0 ? Number((outcomes.reduce((s, o) => s + o.latencyMs, 0) / total).toFixed(1)) : 0;

  return {
    total,
    passed,
    passRate: total > 0 ? Number((passed / total).toFixed(4)) : 0,
    byGroup,
    refusalExpectedTotal,
    refusalCorrectTotal,
    refusalAccuracy,
    totalRejectedCitations,
    totalInputTokens,
    totalOutputTokens,
    avgLatencyMs,
    outcomes,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let yamlPath = path.resolve(process.cwd(), 'eval', 'legal-questions.yaml');
  let jsonOut = false;
  let fakeLlm = false;
  let fakeEmbedder = false;

  for (const a of argv) {
    if (a === '--json') jsonOut = true;
    else if (a === '--fake-llm') fakeLlm = true;
    else if (a === '--fake-embedder') fakeEmbedder = true;
    else if (a === '--') continue;
    else if (!a.startsWith('-')) yamlPath = path.resolve(a);
    else throw new Error(`Tham số không hỗ trợ: ${a}`);
  }

  const yamlText = await readFile(yamlPath, 'utf8');
  const items = parseEvalQuestionsYaml(yamlText);
  if (items.length === 0) {
    throw new Error(`Không đọc được câu hỏi nào từ ${yamlPath}`);
  }

  const cfg = loadConfig();
  const embedder: Embedder = fakeEmbedder
    ? new DeterministicFakeEmbedder(
        parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM),
        'fake-deterministic-v1',
        parseLegalEmbedMaxTokens(process.env.LEGAL_EMBED_MAX_TOKENS)
      )
    : createGeminiEmbedderFromEnv(process.env);

  const llm: LlmClient = fakeLlm ? new FakeLlmClient() : createGeminiChatClientFromEnv(process.env);
  const pool = createPool(cfg.databaseUrl);

  try {
    const outcomes: EvalCaseOutcome[] = [];
    for (const item of items) {
      const res = await chatLegal(item.question, {
        pool,
        embedder,
        llm,
        env: process.env,
      });
      outcomes.push(evaluateCase(item, res));
    }

    const summary = summarizeEvalOutcomes(outcomes);
    if (jsonOut) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log('ID   | GROUP               | EXPECT              | ACTUAL              | GATE | REJ | RESULT | NOTE');
    console.log('-----+---------------------+---------------------+---------------------+------+-----+--------+------------------------------');
    for (const o of summary.outcomes) {
      console.log(
        `${o.id.padEnd(4)} | ${o.group.padEnd(19)} | ${o.expect.padEnd(19)} | ${o.actual.padEnd(19)} | ` +
          `${o.gateBranch.padEnd(4)} | ${String(o.rejectedCitationsCount).padStart(3)} | ` +
          `${(o.passed ? 'PASS' : 'FAIL').padEnd(6)} | ${o.reason ?? ''}`
      );
    }
    console.log('');
    console.log(`TỔNG: ${summary.passed}/${summary.total} đạt (${(summary.passRate * 100).toFixed(1)}%)`);
    console.log('THEO NHÓM:');
    for (const [grp, st] of Object.entries(summary.byGroup)) {
      console.log(`  - ${grp}: ${st.passed}/${st.total} (${(st.passRate * 100).toFixed(1)}%)`);
    }
    console.log(
      `TỈ LỆ TỪ CHỐI ĐÚNG: ${summary.refusalCorrectTotal}/${summary.refusalExpectedTotal} (${(summary.refusalAccuracy * 100).toFixed(1)}%)`
    );
    console.log(`TRÍCH DẪN BỊ LOẠI Ở BƯỚC 4 (chặn bịa): ${summary.totalRejectedCitations}`);
    console.log(
      `TOKEN: in=${summary.totalInputTokens}, out=${summary.totalOutputTokens} | AVG LATENCY: ${summary.avgLatencyMs}ms`
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'legal-eval.ts').toLowerCase());

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[ERROR] legal:eval thất bại: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
