import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  chatLegal,
  createGeminiChatClientFromEnv,
  FakeLlmClient,
  resolveLegalChatMode,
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
 * Bộ chạy đánh giá Legal RAG (L2.4–L2.8):
 *
 *   npm run legal:eval -- [path/to/legal-questions-v2.yaml] [--mode single|claims] [--ids A01,B01,...]
 *                         [--fake-llm] [--fake-embedder] [--json] [--no-save]
 */

export type EvalExpectation = 'answered' | 'refused' | 'reference_not_found' | 'can_lam_ro';

export interface EvalExpectedCitation {
  so_hieu?: string;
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
  source_chunks?: string[];
  /** Mặc định false nếu không khai báo (thiếu trường không được tính là đã duyệt); chỉ tính điểm chính thức trên verified: true. */
  verified?: boolean;
  notes?: string;
  note?: string;
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"');
  }
  return s;
}

function parseInlineStringArray(val: string): string[] {
  const trimmed = val.trim();
  const m = /^\[(.*)\]$/.exec(trimmed);
  if (!m) return [];
  const inner = m[1].trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((s) => unquoteYaml(s))
    .filter(Boolean);
}

/**
 * Bộ đọc YAML gọn nhẹ cho cả `eval/legal-questions.yaml` (v1) và `eval/legal-questions-v2.yaml` (v2).
 * Hỗ trợ:
 *   - `expected_citations`: phẳng `[{ so_hieu?, dieu, khoan?, diem? }]` hoặc `{ primary: [...], acceptable?: [...] }`
 *   - `source_chunks`: inline `[...]` hoặc block list `- ...`
 *   - `verified`: boolean (`true`/`false`), mặc định `false` nếu không khai báo
 *   - `notes` / `note`
 */
export function parseEvalQuestionsYaml(yamlText: string): EvalQuestionItem[] {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const items: EvalQuestionItem[] = [];
  let current: Partial<EvalQuestionItem> | null = null;
  let inExpectedCitations = false;
  let inSourceChunks = false;
  let citationSubKey: 'flat' | 'primary' | 'acceptable' | null = null;
  let currentCitation: Partial<EvalExpectedCitation> | null = null;

  const flushCitation = () => {
    if (current && currentCitation && currentCitation.dieu) {
      const cit: EvalExpectedCitation = {
        ...(currentCitation.so_hieu ? { so_hieu: currentCitation.so_hieu } : {}),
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
      const notesVal = current.notes ?? current.note;
      items.push({
        id: current.id,
        group: current.group ?? 'default',
        question: current.question,
        expect: current.expect,
        ...(current.expected_citations ? { expected_citations: current.expected_citations } : {}),
        ...(current.source_chunks ? { source_chunks: current.source_chunks } : {}),
        verified: current.verified ?? false,
        ...(notesVal ? { notes: notesVal, note: notesVal } : {}),
      });
    }
    current = null;
    inExpectedCitations = false;
    inSourceChunks = false;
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

    const indent = rawLine.search(/\S/);

    if (inSourceChunks) {
      if (indent <= 4) {
        inSourceChunks = false;
      } else {
        const mChunk = /^\s{6,10}-\s+(.*)$/.exec(rawLine);
        if (mChunk) {
          current.source_chunks = current.source_chunks ?? [];
          current.source_chunks.push(unquoteYaml(mChunk[1]));
        }
        continue;
      }
    }

    // Bắt đầu khối expected_citations (hỗ trợ cả inline `{ primary: [] }` hoặc rỗng `[]`)
    const mExpStart = /^\s{4}expected_citations\s*:\s*(.*)$/.exec(rawLine);
    if (mExpStart) {
      const rest = mExpStart[1].trim();
      if (!rest) {
        inExpectedCitations = true;
        citationSubKey = 'flat';
      } else if (rest === '[]') {
        current.expected_citations = [];
      } else if (rest === '{}') {
        current.expected_citations = { primary: [] };
      }
      continue;
    }

    if (inExpectedCitations) {
      if (indent <= 4) {
        flushCitation();
        inExpectedCitations = false;
        citationSubKey = null;
      } else {
        const mTier = /^\s{6}(primary|acceptable)\s*:\s*(.*)$/.exec(rawLine);
        if (mTier) {
          flushCitation();
          citationSubKey = mTier[1] as 'primary' | 'acceptable';
          if (!current.expected_citations || Array.isArray(current.expected_citations)) {
            current.expected_citations = { primary: [] };
          }
          if (mTier[2].trim() === '[]') {
            if (citationSubKey === 'acceptable') {
              current.expected_citations.acceptable = [];
            }
          }
          continue;
        }
        const mCitStart = /^\s{6,10}-\s+([a-zA-Z_]+)\s*:\s*(.*)$/.exec(rawLine);
        if (mCitStart) {
          flushCitation();
          currentCitation = {};
          const [, k, v] = mCitStart;
          (currentCitation as Record<string, string>)[k] = unquoteYaml(v);
          continue;
        }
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
      const valTrim = v.trim();
      if (k === 'source_chunks') {
        if (!valTrim) {
          current.source_chunks = [];
          inSourceChunks = true;
        } else {
          current.source_chunks = parseInlineStringArray(valTrim);
        }
      } else if (k === 'verified') {
        current.verified = valTrim.toLowerCase() === 'true';
      } else {
        (current as Record<string, unknown>)[k] = unquoteYaml(valTrim);
      }
    }
  }

  flushItem();
  return items;
}

export interface EvalCaseOutcome {
  id: string;
  group: string;
  question: string;
  verified: boolean;
  expect: EvalExpectation;
  actual: EvalExpectation;
  passed: boolean;
  citationMatchTier?: 'primary' | 'acceptable' | 'none';
  reason?: string;
  gateBranch: string;
  status: string;
  confidence: string;
  mode?: LegalChatMode;
  model?: string | null;
  citationsCount: number;
  rejectedCitationsCount: number;
  warnings: string[];
  answerPreview?: string;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
}

/** Kiểm tra một mục citation kỳ vọng có khớp ít nhất một citation thực tế hay không. */
export function matchesSingleCitation(
  exp: EvalExpectedCitation,
  actualCitations: LegalChatResult['citations']
): boolean {
  return actualCitations.some((c) => {
    if (exp.so_hieu && c.so_hieu.normalize('NFC').toLowerCase() !== exp.so_hieu.normalize('NFC').toLowerCase()) {
      return false;
    }
    if (c.dieu.toLowerCase() !== exp.dieu.toLowerCase()) return false;
    if (exp.khoan && (c.khoan ?? '').toLowerCase() !== exp.khoan.toLowerCase()) return false;
    if (exp.diem && (c.diem ?? '').toLowerCase() !== exp.diem.toLowerCase()) return false;
    return true;
  });
}

/**
 * Ngữ nghĩa AND cho một tập citation bắt buộc (`primary` hoặc mảng phẳng v1):
 * trả `false` nếu danh sách rỗng; ngược lại mọi citation trong `requiredList` đều phải khớp.
 */
export function matchesAllCitations(
  requiredList: EvalExpectedCitation[],
  actualCitations: LegalChatResult['citations']
): boolean {
  if (requiredList.length === 0) return false;
  return requiredList.every((exp) => matchesSingleCitation(exp, actualCitations));
}

/**
 * Ngữ nghĩa OR cho các phương án citation thay thế (`acceptable`):
 * trả `false` nếu danh sách rỗng; ngược lại chỉ cần ít nhất một citation trong `alternativeList` khớp.
 */
export function matchesAnyCitation(
  alternativeList: EvalExpectedCitation[],
  actualCitations: LegalChatResult['citations']
): boolean {
  if (alternativeList.length === 0) return false;
  return alternativeList.some((exp) => matchesSingleCitation(exp, actualCitations));
}

export function evaluateCase(item: EvalQuestionItem, res: LegalChatResult): EvalCaseOutcome {
  let actual: EvalExpectation;
  if (res.status === 'can_lam_ro') {
    actual = 'can_lam_ro';
  } else if (res.status === 'reference_not_found') {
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
        if (matchesAllCitations(item.expected_citations, res.citations)) {
          citationMatchTier = 'primary';
        } else {
          passed = false;
          citationMatchTier = 'none';
          reason = `missing expected_citation (${JSON.stringify(item.expected_citations)})`;
        }
      }
    } else {
      const { primary, acceptable = [] } = item.expected_citations;
      if (primary.length > 0) {
        if (matchesAllCitations(primary, res.citations)) {
          citationMatchTier = 'primary';
        } else if (acceptable.length > 0 && matchesAnyCitation(acceptable, res.citations)) {
          citationMatchTier = 'acceptable';
          reason = 'matched acceptable_citation';
        } else {
          passed = false;
          citationMatchTier = 'none';
          reason = `missing primary/acceptable citation (${JSON.stringify(item.expected_citations)})`;
        }
      } else if (acceptable.length > 0) {
        if (matchesAnyCitation(acceptable, res.citations)) {
          citationMatchTier = 'acceptable';
          reason = 'matched acceptable_citation';
        } else {
          passed = false;
          citationMatchTier = 'none';
          reason = `missing primary/acceptable citation (${JSON.stringify(item.expected_citations)})`;
        }
      }
    }
  }

  return {
    id: item.id,
    group: item.group,
    question: item.question,
    verified: item.verified ?? false,
    expect: item.expect,
    actual,
    passed,
    ...(citationMatchTier ? { citationMatchTier } : {}),
    ...(reason ? { reason } : {}),
    gateBranch: res.gateBranch,
    status: res.status,
    confidence: res.confidence,
    ...(res.mode ? { mode: res.mode } : {}),
    ...(res.model !== undefined ? { model: res.model } : {}),
    citationsCount: res.citations.length,
    rejectedCitationsCount: res.rejectedCitationsCount,
    warnings: [...res.warnings],
    answerPreview: res.answer.slice(0, 220),
    usage: res.usage,
    latencyMs: res.latencyMs,
  };
}

export interface EvalSummary {
  mode: LegalChatMode;
  /** Tổng câu ĐÃ VERIFIED được tính điểm chính thức. */
  total: number;
  passed: number;
  passRate: number;
  /** Số câu chưa verified (bỏ ra khỏi điểm chính thức, báo cáo riêng). */
  unverifiedCount: number;
  unverifiedRunCount: number;
  unverifiedPassedPreview: number;
  byGroup: Record<string, { total: number; passed: number; passRate: number; unverified: number }>;
  refusalExpectedTotal: number;
  refusalCorrectTotal: number;
  refusalAccuracy: number;
  totalRejectedCitations: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  avgLatencyMs: number;
  outcomes: EvalCaseOutcome[];
  unverifiedOutcomes: EvalCaseOutcome[];
}

export function summarizeEvalOutcomes(
  allOutcomes: EvalCaseOutcome[],
  opts: { mode?: LegalChatMode; skippedUnverifiedCount?: number } = {}
): EvalSummary {
  const mode = opts.mode ?? 'single';
  const verifiedOutcomes = allOutcomes.filter((o) => o.verified);
  const unverifiedOutcomes = allOutcomes.filter((o) => !o.verified);

  const total = verifiedOutcomes.length;
  const passed = verifiedOutcomes.filter((o) => o.passed).length;

  const byGroup: Record<string, { total: number; passed: number; passRate: number; unverified: number }> = {};
  for (const o of verifiedOutcomes) {
    const g = byGroup[o.group] ?? { total: 0, passed: 0, passRate: 0, unverified: 0 };
    g.total += 1;
    if (o.passed) g.passed += 1;
    byGroup[o.group] = g;
  }
  for (const o of unverifiedOutcomes) {
    const g = byGroup[o.group] ?? { total: 0, passed: 0, passRate: 0, unverified: 0 };
    g.unverified += 1;
    byGroup[o.group] = g;
  }
  for (const g of Object.values(byGroup)) {
    g.passRate = g.total > 0 ? Number((g.passed / g.total).toFixed(4)) : 0;
  }

  const refusalCases = verifiedOutcomes.filter(
    (o) => o.expect === 'refused' || o.expect === 'reference_not_found' || o.expect === 'can_lam_ro'
  );
  const refusalExpectedTotal = refusalCases.length;
  const refusalCorrectTotal = refusalCases.filter((o) => o.passed).length;
  const refusalAccuracy =
    refusalExpectedTotal > 0 ? Number((refusalCorrectTotal / refusalExpectedTotal).toFixed(4)) : 1;

  const totalRejectedCitations = allOutcomes.reduce((s, o) => s + o.rejectedCitationsCount, 0);
  const totalInputTokens = allOutcomes.reduce((s, o) => s + o.usage.inputTokens, 0);
  const totalOutputTokens = allOutcomes.reduce((s, o) => s + o.usage.outputTokens, 0);
  const avgLatencyMs =
    allOutcomes.length > 0
      ? Number((allOutcomes.reduce((s, o) => s + o.latencyMs, 0) / allOutcomes.length).toFixed(1))
      : 0;

  return {
    mode,
    total,
    passed,
    passRate: total > 0 ? Number((passed / total).toFixed(4)) : 0,
    unverifiedCount: unverifiedOutcomes.length + (opts.skippedUnverifiedCount ?? 0),
    unverifiedRunCount: unverifiedOutcomes.length,
    unverifiedPassedPreview: unverifiedOutcomes.filter((o) => o.passed).length,
    byGroup,
    refusalExpectedTotal,
    refusalCorrectTotal,
    refusalAccuracy,
    totalRejectedCitations,
    totalInputTokens,
    totalOutputTokens,
    avgLatencyMs,
    outcomes: verifiedOutcomes,
    unverifiedOutcomes,
  };
}

function defaultEvalResultFilePath(mode: LegalChatMode): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  return path.resolve('eval', 'results', `eval-${stamp}-${mode}.json`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let yamlPath = path.resolve(process.cwd(), 'eval', 'legal-questions.yaml');
  let jsonOut = false;
  let fakeLlm = false;
  let fakeEmbedder = false;
  let explicitMode: LegalChatMode | undefined;
  let filterIds: Set<string> | null = null;
  let includeUnverified = false;
  let saveResults = true;
  let outFilePath = '';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') jsonOut = true;
    else if (a === '--fake-llm') fakeLlm = true;
    else if (a === '--fake-embedder') fakeEmbedder = true;
    else if (a === '--include-unverified') includeUnverified = true;
    else if (a === '--no-save') saveResults = false;
    else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i].trim().toLowerCase();
      if (m !== 'single' && m !== 'claims') {
        throw new Error(`Giá trị --mode không hợp lệ: ${m} (chỉ nhận single|claims)`);
      }
      explicitMode = m;
    } else if (a === '--ids' && argv[i + 1]) {
      filterIds = new Set(
        argv[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    } else if (a === '--out' && argv[i + 1]) {
      outFilePath = path.resolve(argv[++i]);
    } else if (a === '--') continue;
    else if (!a.startsWith('-')) yamlPath = path.resolve(a);
    else throw new Error(`Tham số không hỗ trợ: ${a}`);
  }

  const mode = resolveLegalChatMode(process.env, explicitMode);
  const yamlText = await readFile(yamlPath, 'utf8');
  let items = parseEvalQuestionsYaml(yamlText);
  if (items.length === 0) {
    throw new Error(`Không đọc được câu hỏi nào từ ${yamlPath}`);
  }
  if (filterIds) {
    items = items.filter((it) => filterIds!.has(it.id));
  }

  // Mặc định chỉ chạy các câu verified: true; trừ khi truyền --include-unverified (dùng cho chạy mẫu nháp)
  const toRun = includeUnverified ? items : items.filter((it) => it.verified !== false);
  const skippedUnverifiedCount = includeUnverified ? 0 : items.length - toRun.length;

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
    for (const item of toRun) {
      const res = await chatLegal(item.question, {
        pool,
        embedder,
        llm,
        mode,
        env: process.env,
      });
      outcomes.push(evaluateCase(item, res));
    }

    const summary = summarizeEvalOutcomes(outcomes, { mode, skippedUnverifiedCount });

    let savedPath: string | null = null;
    if (saveResults) {
      savedPath = outFilePath || defaultEvalResultFilePath(mode);
      mkdirSync(path.dirname(savedPath), { recursive: true });
      writeFileSync(
        savedPath,
        JSON.stringify(
          {
            ranAt: new Date().toISOString(),
            dataset: path.relative(process.cwd(), yamlPath),
            fakeLlm,
            fakeEmbedder,
            ...summary,
          },
          null,
          2
        ),
        'utf8'
      );
    }

    if (jsonOut) {
      console.log(JSON.stringify({ savedPath, ...summary }, null, 2));
      return;
    }

    const displayList = [...summary.outcomes, ...summary.unverifiedOutcomes];
    console.log(
      `MODE=${mode} | DATASET=${path.relative(process.cwd(), yamlPath)} | VERIFIED=${summary.total} | UNVERIFIED=${summary.unverifiedCount}`
    );
    console.log(
      'ID   | VER | GROUP               | EXPECT              | ACTUAL              | GATE    | REJ | RESULT | NOTE'
    );
    console.log(
      '-----+-----+---------------------+---------------------+---------------------+---------+-----+--------+------------------------------'
    );
    for (const o of displayList) {
      const verTag = o.verified ? 'yes' : 'no ';
      console.log(
        `${o.id.padEnd(4)} | ${verTag} | ${o.group.padEnd(19)} | ${o.expect.padEnd(19)} | ${o.actual.padEnd(19)} | ` +
          `${o.gateBranch.padEnd(7)} | ${String(o.rejectedCitationsCount).padStart(3)} | ` +
          `${(o.passed ? 'PASS' : 'FAIL').padEnd(6)} | ${o.reason ?? ''}`
      );
    }
    console.log('');
    if (summary.total > 0) {
      console.log(`ĐIỂM CHÍNH THỨC (chỉ verified:true): ${summary.passed}/${summary.total} đạt (${(summary.passRate * 100).toFixed(1)}%)`);
    } else {
      console.log('ĐIỂM CHÍNH THỨC (chỉ verified:true): 0/0 (chưa có câu nào verified:true).');
    }
    console.log(
      `CÂU CHƯA VERIFIED (không tính vào điểm chính thức): ${summary.unverifiedCount}` +
        (summary.unverifiedRunCount > 0
          ? ` (chạy thử ${summary.unverifiedRunCount} câu: ${summary.unverifiedPassedPreview}/${summary.unverifiedRunCount} khớp nháp)`
          : ' (đã bỏ qua)')
    );
    console.log('THEO NHÓM:');
    for (const [grp, st] of Object.entries(summary.byGroup)) {
      console.log(
        `  - ${grp}: verified ${st.passed}/${st.total} (${(st.passRate * 100).toFixed(1)}%), unverified=${st.unverified}`
      );
    }
    console.log(
      `TỈ LỆ TỪ CHỐI/LÀM RÕ ĐÚNG (verified): ${summary.refusalCorrectTotal}/${summary.refusalExpectedTotal} (${(summary.refusalAccuracy * 100).toFixed(1)}%)`
    );
    console.log(`TRÍCH DẪN BỊ LOẠI (Bước 4 + Mục 1): ${summary.totalRejectedCitations}`);
    console.log(
      `TOKEN: in=${summary.totalInputTokens}, out=${summary.totalOutputTokens} | AVG LATENCY: ${summary.avgLatencyMs}ms`
    );
    if (savedPath) {
      console.log(`KẾT QUẢ ĐÃ LƯU: ${savedPath}`);
    }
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
