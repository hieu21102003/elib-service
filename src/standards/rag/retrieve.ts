import {
  DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS,
  DEFAULT_LEGAL_CONTEXT_MAX_TOKENS,
  DEFAULT_LEGAL_FTS_DF_TTL_MS,
  DEFAULT_LEGAL_FTS_MAX_DF,
  DEFAULT_LEGAL_FTS_RANK_NORM,
  DEFAULT_LEGAL_HIGH_COSINE,
  DEFAULT_LEGAL_MIN_COSINE,
  DEFAULT_LEGAL_RRF_K,
  DEFAULT_LEGAL_TOP_K,
  buildOrTsQuery,
  filterTokensByDocumentFrequency,
  normalizeUnaccent,
  tokenizeForFts,
  type DocumentFrequencyStats,
  type DroppedHighDfToken,
  type RetrieveConfidence,
  type RetrieveStatus
} from '../../legal/retrieve.js';
import { formatPgVector, type Embedder, type Queryable } from '../../legal/embeddings.js';
import type { CurrentUser } from '../../auth/session.js';
import { visibleStandardContentsWhere } from '../access.js';
import {
  deriveStandardLifecycle,
  type DisplayStatus,
  type StandardLifecycle
} from '../lifecycle.js';
import { lightNormalizeCode } from '../light-normalize.js';
import {
  listStandardRelations,
  type DetailLevel,
  type StandardRow,
  type StandardStatus
} from '../repository.js';
import { activeStandardChunksConditionSql } from './pipeline-version.js';

export const STANDARDS_CANDIDATE_LIMIT = 30;
export const DEFAULT_STANDARDS_RRF_K = DEFAULT_LEGAL_RRF_K;
export const DEFAULT_STANDARDS_TOP_K = DEFAULT_LEGAL_TOP_K;
export const DEFAULT_STANDARDS_CONTEXT_MAX_CHUNKS = DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS;
export const DEFAULT_STANDARDS_CONTEXT_MAX_TOKENS = DEFAULT_LEGAL_CONTEXT_MAX_TOKENS;
export const DEFAULT_STANDARDS_MIN_COSINE = DEFAULT_LEGAL_MIN_COSINE;
export const DEFAULT_STANDARDS_HIGH_COSINE = DEFAULT_LEGAL_HIGH_COSINE;
export const DEFAULT_STANDARDS_FTS_MAX_DF = DEFAULT_LEGAL_FTS_MAX_DF;
export const DEFAULT_STANDARDS_FTS_DF_TTL_MS = DEFAULT_LEGAL_FTS_DF_TTL_MS;
export const DEFAULT_STANDARDS_FTS_RANK_NORM = DEFAULT_LEGAL_FTS_RANK_NORM;

export interface RetrievedStandardChunk {
  chunk_id: number;
  chunk_key: string;
  standard_id: string;
  standard_code: string;
  normalized_code: string;
  base_key: string;
  title_vi: string | null;
  title_en: string | null;
  year: number | null;
  section_clause: string | null;
  section_title: string | null;
  section_role: 'main' | 'annex' | 'commentary' | 'foreword' | 'other';
  chunk_type: 'text' | 'table' | 'formula' | 'figure_caption';
  heading_path: string;
  content: string;
  token_count: number;
  pdf_page_start: number;
  pdf_page_end: number;
  printed_page_label: string | null;
  pipeline_version: string;
  lifecycle_status: DisplayStatus;
  replaced_by: string[];
  scores: {
    vector?: number;
    fts?: number;
    rrf: number;
    direct?: number;
  };
  source: 'direct' | 'hybrid';
  explain?: {
    vectorRank?: number;
    ftsRank?: number;
  };
}

export interface ClarificationStandardOption {
  standard_id: string;
  code_display: string;
  normalized_code: string;
  year: number | null;
  title_vi: string | null;
  lifecycle_status: DisplayStatus;
}

export interface StandardDirectRefResult {
  matched: boolean;
  standard_code?: string;
  normalized_code?: string;
  clause?: string;
  roleHint?: 'annex' | 'main';
  exists?: boolean;
  reason?: 'section_not_found' | 'ambiguous_standard' | 'standard_not_accessible';
  available_clauses?: string[];
  matched_standards?: ClarificationStandardOption[];
}

export interface RetrieveStandardsSignals {
  maxCosine: number;
  ftsHitTokens: number;
  ftsTokensUsed: string[];
  status: RetrieveStatus;
  confidence: RetrieveConfidence;
}

export interface RetrieveStandardsExplain {
  rawTokens: string[];
  droppedStopwords: string[];
  droppedHighDf: DroppedHighDfToken[];
  keptLowestDfFallback: boolean;
  ftsQuery: string | null;
  ftsRankNorm: number;
  totalChunksInScope: number;
  activePipelineVersions: Record<string, string>;
  latencyMs: {
    total: number;
    direct: number;
    embedQuery: number;
    vector: number;
    fts: number;
  };
}

export type StandardsChatMode = 'strict' | 'overview';

export interface OverviewCatalogEntry {
  standard_id: string;
  code_display: string;
  normalized_code: string;
  year: number | null;
  title_vi: string | null;
  title_en: string | null;
  lifecycle_status: DisplayStatus;
  has_active_chunks: boolean;
}

export interface RetrieveStandardsResult {
  chunks: RetrievedStandardChunk[];
  direct: StandardDirectRefResult;
  signals: RetrieveStandardsSignals;
  clarificationStandards?: ClarificationStandardOption[];
  explain?: RetrieveStandardsExplain;
  /** 'overview' = câu hỏi rộng/tổng quan nhiều tiêu chuẩn; mặc định 'strict'. */
  mode?: StandardsChatMode;
  /** Danh mục tiêu chuẩn khớp chủ đề (chỉ overview), đã lọc quyền. */
  catalog?: OverviewCatalogEntry[];
  /** Tổng số tiêu chuẩn trong phạm vi quyền truy cập (để nêu giới hạn kho). */
  visibleStandardsCount?: number;
}

export interface RetrieveStandardsOptions {
  pool: Queryable;
  embedder: Embedder;
  /** Người dùng hiện tại — lọc quyền trực tiếp trong SQL qua `visibleStandardContentsWhere`. */
  user: CurrentUser | null;
  topK?: number;
  rrfK?: number;
  maxDf?: number;
  dfTtlMs?: number;
  ftsRankNorm?: number;
  minCosine?: number;
  highCosine?: number;
  maxChunks?: number;
  maxContextTokens?: number;
  env?: NodeJS.ProcessEnv;
  explain?: boolean;
  dfStatsOverride?: DocumentFrequencyStats;
}

export interface ParsedStandardDirectRef {
  codeMatched: boolean;
  codeRaw?: string;
  normalizedCode?: string;
  baseKey?: string;
  hasExplicitYear: boolean;
  clause?: string;
  roleHint?: 'annex' | 'main';
}

interface VisibleStandardMeta {
  row: StandardRow;
  activePipelineVersion: string | null;
  lifecycle: StandardLifecycle;
}

interface RawStandardChunkRow {
  chunk_id: string | number;
  standard_id: string;
  normalized_code: string;
  base_key: string;
  code_display: string;
  title_vi: string | null;
  title_en: string | null;
  year: number | null;
  section_clause: string | null;
  section_title: string | null;
  chunk_key: string;
  position: number;
  chunk_type: 'text' | 'table' | 'formula' | 'figure_caption';
  section_role: 'main' | 'annex' | 'commentary' | 'foreword' | 'other';
  heading_path: string;
  content: string;
  token_count: number;
  pdf_page_start: number;
  pdf_page_end: number;
  printed_page_label: string | null;
  pipeline_version: string;
  score?: number | string;
}

function floatFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeIntFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const RE_STD_CODE_IN_QUESTION =
  /\b(?:TCVN|QCVN|ISO|IEC|EN|ASTM|BS|TCXD|TCXDVN|TCN|TC)\s*(?:\/\s*(?:ISO|IEC|TS|TR|EN))?\s*\d+(?:\s*-\s*\d+)*(?:\s*:\s*\d{4})?\b/gi;
const RE_ANNEX_REF =
  /(?:^|[^\p{L}\p{N}])(?:phụ\s*lục|phu\s*luc|annex)\s+([A-Z]\.\d+(?:\.\d+){0,3}|[A-Z]{1,2}|\d{1,2})(?=$|[^\p{L}\p{N}])/iu;
const RE_ANNEX_SUBCLAUSE_REF =
  /(?:^|[^\p{L}\p{N}])([A-Z]\.\d+(?:\.\d+){0,3})(?=$|[^\p{L}\p{N}])/u;
const RE_CLAUSE_REF =
  /(?:^|[^\p{L}\p{N}])(?:mục|muc|điều|dieu|điều\s*khoản|dieu\s*khoan|clause|section)\s+(\d+(?:\.\d+){0,4})(?=$|[^\p{L}\p{N}])/iu;

/** Các chủ đề khác: câu hỏi nhắc "phạm vi áp dụng" nhưng hỏi chính về chúng thì không shortcut về mục 1. */
const RE_SCOPE_OTHER_TOPIC =
  /\b(yeu cau|thu nghiem|quy trinh|thong so|chi tieu|bang|cong thuc|phan loai|dinh nghia|thuat ngu|vat lieu|kich thuoc|do ben|an toan)\b/;

/**
 * Nhận diện ý hỏi phạm vi áp dụng (mục 1) khi câu hỏi không viết rõ "mục 1":
 * - "Phạm vi áp dụng của TCVN … là gì/gồm những gì?"
 * - "TCVN … quy định phạm vi áp dụng đối với loại … nào?"
 * - "TCVN … áp dụng cho hệ thống … nào?" (không có cụm "phạm vi")
 * Chỉ nhận khi phạm vi là ý hỏi chính: có cụm "pham vi ap dung" mà không kèm
 * chủ đề kỹ thuật khác, hoặc dạng hỏi "áp dụng cho/đối với … nào".
 */
export function detectStandardScopeIntent(question: string): boolean {
  const q = normalizeUnaccent(question.normalize('NFC')).toLowerCase();
  if (/\bpham vi ap dung\b/.test(q)) {
    return !RE_SCOPE_OTHER_TOPIC.test(q);
  }
  return /\bap dung (cho|doi voi)\b[^?.!]{0,80}\bnao\b/.test(q) && !RE_SCOPE_OTHER_TOPIC.test(q);
}

/** Chủ đề kỹ thuật cụ thể: có các từ này thì là câu hỏi strict, không phải tổng quan. */
const RE_OVERVIEW_SPECIFIC_TOPIC =
  /\b(yeu cau|thu nghiem|quy trinh|thong so|chi tieu|bang|cong thuc|pham vi ap dung|gia tri|gioi han|kich thuoc|do ben|muc \d|dieu \d|phu luc|bao nhieu|the nao|gom nhung buoc|quy dinh gi|noi dung chinh)\b/;

/**
 * Nhận diện ý hỏi tổng quan/khám phá danh mục: câu hỏi rộng về một lĩnh vực,
 * không nêu mã tiêu chuẩn, mục hay yêu cầu kỹ thuật cụ thể.
 * Ví dụ: "tiêu chuẩn về đường sắt", "các tiêu chuẩn liên quan đến cầu",
 * "hệ thống tiêu chuẩn đường sắt", "liệt kê tiêu chuẩn về hầm",
 * "tổng quan tiêu chuẩn tín hiệu", "tiêu chuẩn nào về tà vẹt?".
 * Không cướp câu cụ thể: có mã, mục/phụ lục, hoặc chủ đề kỹ thuật cụ thể
 * (yêu cầu/thử nghiệm/bảng/giá trị…) thì trả false để đi strict mode.
 */
export function detectStandardOverviewIntent(question: string): boolean {
  const raw = question.normalize('NFC');
  if (countDistinctStandardCodes(raw) > 0) return false;
  const q = normalizeUnaccent(raw).toLowerCase().replace(/\s+/g, ' ').trim();
  if (RE_OVERVIEW_SPECIFIC_TOPIC.test(q)) return false;
  if (!/\b(tieu chuan|quy chuan)\b/.test(q)) return false;
  const patterns = [
    /^(cac |nhung |he thong |bo |danh muc |danh sach )?(tieu chuan|quy chuan)( ky thuat| quoc gia)? (ve|lien quan den|cho|trong linh vuc|doi voi)\b/,
    /\b(he thong|tong quan|phan tang|cau truc) (cac )?(tieu chuan|quy chuan)\b/,
    /\b(liet ke|danh sach|danh muc|ke ten) (cac )?(tieu chuan|quy chuan)\b/,
    /\b(tieu chuan|quy chuan) nao\b[^?.!]{0,60}\b(ve|cho|lien quan)\b/,
    /^(tieu chuan|quy chuan) [a-z0-9 ]{2,40}$/
  ];
  return patterns.some((re) => re.test(q));
}

/** Trích từ khóa chủ đề từ câu tổng quan để khớp danh mục (bỏ từ khung câu hỏi). */
export function extractOverviewTopicTokens(question: string): string[] {
  const stop = new Set([
    'tieu', 'chuan', 'quy', 'ky', 'thuat', 'quoc', 'gia', 'cac', 'nhung', 'he',
    'thong', 'bo', 'danh', 'muc', 'sach', 've', 'lien', 'quan', 'den', 'cho',
    'trong', 'linh', 'vuc', 'doi', 'voi', 'tong', 'phan', 'tang', 'cau',
    'truc', 'liet', 'ke', 'ten', 'nao', 'la', 'gi', 'co', 'khong'
  ]);
  const q = normalizeUnaccent(question.normalize('NFC')).toLowerCase();
  return [...new Set(q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !stop.has(t)))];
}

/** Số mã tiêu chuẩn phân biệt được nêu trong câu hỏi (>1 = câu so sánh nhiều tiêu chuẩn). */
function countDistinctStandardCodes(question: string): number {
  const matches = question.normalize('NFC').match(RE_STD_CODE_IN_QUESTION) ?? [];
  const codes = new Set<string>();
  for (const cand of matches) {
    const norm = lightNormalizeCode(cand);
    if (norm?.normalized_code) codes.add(norm.normalized_code);
  }
  return codes.size;
}

/**
 * Tách tham chiếu trực tiếp tới mã tiêu chuẩn + mục/điều/phụ lục trong câu hỏi.
 */
export function parseStandardDirectReference(question: string): ParsedStandardDirectRef {
  const q = question.normalize('NFC');

  let codeRaw: string | undefined;
  let normalizedCode: string | undefined;
  let baseKey: string | undefined;
  let hasExplicitYear = false;

  const codeMatches = q.match(RE_STD_CODE_IN_QUESTION);
  if (codeMatches && codeMatches.length > 0) {
    for (const cand of codeMatches) {
      const norm = lightNormalizeCode(cand);
      if (norm?.normalized_code && norm.base_key) {
        codeRaw = cand.replace(/\s+/g, ' ').trim();
        normalizedCode = norm.normalized_code;
        baseKey = norm.base_key;
        hasExplicitYear = norm.year !== null;
        break;
      }
    }
  }

  let clause: string | undefined;
  let roleHint: 'annex' | 'main' | undefined;

  const mAnnexSub = RE_ANNEX_SUBCLAUSE_REF.exec(q);
  const mAnnex = RE_ANNEX_REF.exec(q);
  const mClause = RE_CLAUSE_REF.exec(q);

  if (mAnnexSub) {
    clause = mAnnexSub[1].toUpperCase();
    roleHint = 'annex';
  } else if (mAnnex) {
    clause = mAnnex[1].toUpperCase();
    roleHint = 'annex';
  } else if (mClause) {
    clause = mClause[1];
    roleHint = 'main';
  }

  return {
    codeMatched: Boolean(normalizedCode),
    ...(codeRaw ? { codeRaw } : {}),
    ...(normalizedCode ? { normalizedCode } : {}),
    ...(baseKey ? { baseKey } : {}),
    hasExplicitYear,
    ...(clause ? { clause } : {}),
    ...(roleHint ? { roleHint } : {})
  };
}

function countMatchedTokensInRows(tokens: string[], rows: RawStandardChunkRow[]): number {
  if (tokens.length === 0 || rows.length === 0) return 0;
  const hitSet = new Set<string>();
  const targetSet = new Set(tokens);
  for (const row of rows) {
    const words = normalizeUnaccent(`${row.heading_path}\n${row.content}`).split(/[^a-z0-9]+/);
    for (const w of words) {
      if (targetSet.has(w)) hitSet.add(w);
    }
    if (hitSet.size === targetSet.size) break;
  }
  return hitSet.size;
}

const stdDfCache = new Map<string, { expiresAt: number; stats: DocumentFrequencyStats }>();

export function clearStandardDfCache(): void {
  stdDfCache.clear();
}

async function getStandardDfStats(
  pool: Queryable,
  user: CurrentUser | null,
  ttlMs: number
): Promise<DocumentFrequencyStats> {
  const vis = visibleStandardContentsWhere(user, 1, 's', { excludeStub: true });
  const cacheKey = `${vis.params[0] ?? 'anon'}:${vis.params[1] ?? ''}:${vis.params[2] ?? ''}`;
  const now = Date.now();
  const cached = stdDfCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.stats;
  }

  const countRes = await pool.query<{ total: string | number }>(
    `SELECT count(*)::int AS total
       FROM standard_chunks c
       JOIN standards s ON s.id = c.standard_id
      WHERE ${vis.sql}
        AND ${activeStandardChunksConditionSql('s', 'c')}`,
    vis.params
  );
  const totalChunks = Number(countRes.rows[0]?.total ?? 0);
  const docFreq = new Map<string, number>();

  if (totalChunks > 0) {
    // DF phải tính trên đúng tập chunk active + visible như mẫu số totalChunks.
    // Trước đây ts_stat quét mọi pipeline_version rồi chia cho số chunk active
    // nên tỷ lệ DF vượt 1 và gần như mọi từ nội dung bị loại khỏi FTS query.
    // unnest(tsv).lexeme cho mỗi lexeme đúng 1 lần/chunk; kết quả cache theo TTL.
    const statRes = await pool.query<{ word: string; ndoc: string | number }>(
      `SELECT lexeme AS word, count(*)::int AS ndoc
         FROM (
           SELECT (unnest(c.tsv)).lexeme AS lexeme
             FROM standard_chunks c
             JOIN standards s ON s.id = c.standard_id
            WHERE ${vis.sql}
              AND ${activeStandardChunksConditionSql('s', 'c')}
              AND c.tsv IS NOT NULL
         ) df
        GROUP BY lexeme`,
      vis.params
    ).catch(() => ({ rows: [] as Array<{ word: string; ndoc: string | number }> }));
    for (const row of statRes.rows) {
      docFreq.set(row.word, Number(row.ndoc));
    }
  }

  const stats = { totalChunks, docFreq };
  stdDfCache.set(cacheKey, { expiresAt: now + Math.max(0, ttlMs), stats });
  return stats;
}

function makeFallbackLifecycle(row: StandardRow): StandardLifecycle {
  const displayStatus: DisplayStatus =
    row.status === 'Withdrawn' ? 'Withdrawn' : row.status === 'Active' ? 'Active' : 'Unknown';
  return {
    standardId: row.id,
    normalizedCode: row.normalized_code,
    codeDisplay: row.code_display,
    rawStatus: row.status,
    displayStatus,
    isStub: row.detail_level === 'stub',
    replacedBy: [],
    replaces: [],
    statusSource: row.status_source ?? null,
    statusVerifiedAt: row.status_verified_at ?? null,
    effectiveDate: row.effective_date ?? null,
    lastVerifiedAt: row.last_verified_at ?? null
  };
}

async function resolveVisibleStandardsMeta(
  pool: Queryable,
  user: CurrentUser | null
): Promise<Map<string, VisibleStandardMeta>> {
  const vis = visibleStandardContentsWhere(user, 1, 's', { excludeStub: true });
  const res = await pool.query<
    StandardRow & { active_pipeline_version: string | null }
  >(
    `SELECT s.*, ap.pipeline_version AS active_pipeline_version
       FROM standards s
       LEFT JOIN standard_active_pipelines ap ON ap.standard_id = s.id
      WHERE ${vis.sql}
      ORDER BY s.normalized_code ASC`,
    vis.params
  );

  const map = new Map<string, VisibleStandardMeta>();
  for (const r of res.rows) {
    map.set(r.id, {
      row: r,
      activePipelineVersion: r.active_pipeline_version ?? null,
      lifecycle: makeFallbackLifecycle(r)
    });
  }
  return map;
}

async function enrichLifecyclesForIds(
  pool: Queryable,
  metaByStdId: Map<string, VisibleStandardMeta>,
  standardIds: Iterable<string>
): Promise<void> {
  const uniqueIds = Array.from(new Set(standardIds));
  for (const sid of uniqueIds) {
    const meta = metaByStdId.get(sid);
    if (!meta) continue;
    try {
      const rels = await listStandardRelations(pool as never, sid);
      meta.lifecycle = deriveStandardLifecycle(meta.row, rels);
    } catch {
      // An toàn với fake pool chỉ mô phỏng truy vấn SQL chuẩn
    }
  }
}

function makeStubRowToLifecycle(
  row: RawStandardChunkRow,
  metaByStdId: Map<string, VisibleStandardMeta>
): { lifecycleStatus: DisplayStatus; replacedBy: string[] } {
  const meta = metaByStdId.get(row.standard_id);
  if (meta) {
    return {
      lifecycleStatus: meta.lifecycle.displayStatus,
      replacedBy: meta.lifecycle.replacedBy.map((x) => x.code)
    };
  }
  return { lifecycleStatus: 'Unknown', replacedBy: [] };
}

function lifecyclePriorityRank(status: DisplayStatus): number {
  if (status === 'Active') return 0;
  if (status === 'Unknown') return 1;
  if (status === 'Superseded') return 2;
  return 3; // Withdrawn
}

/**
 * Truy xuất hybrid cho Standards RAG chặng C:
 * 0. Lọc quyền trực tiếp trong SQL bằng `visibleStandardContentsWhere` (A2) trên mọi truy vấn.
 * 1. Chỉ đọc đúng 1 `pipeline_version` hiệu lực mỗi tiêu chuẩn (`standard_active_pipelines`, fallback job mới nhất).
 * 2. Shortcut tham chiếu trực tiếp khi nêu rõ mã tiêu chuẩn + mục/phụ lục; mơ hồ trả `can_lam_ro`, thiếu mục trả `reference_not_found`.
 * 3. Hybrid Vector top-30 + FTS top-30, RRF k=60, ưu tiên phiên bản còn hiệu lực, cắt tối đa 8 chunk / 6.000 token.
 */
export async function retrieveStandards(
  question: string,
  opts: RetrieveStandardsOptions
): Promise<RetrieveStandardsResult> {
  const tStart = Date.now();
  const env = opts.env ?? process.env;

  const topK = opts.topK ?? intFromEnv(env, 'STANDARDS_TOP_K', DEFAULT_STANDARDS_TOP_K);
  const rrfK = opts.rrfK ?? intFromEnv(env, 'STANDARDS_RRF_K', DEFAULT_STANDARDS_RRF_K);
  const maxDf = opts.maxDf ?? floatFromEnv(env, 'STANDARDS_FTS_MAX_DF', DEFAULT_STANDARDS_FTS_MAX_DF);
  const dfTtlMs =
    opts.dfTtlMs ?? intFromEnv(env, 'STANDARDS_FTS_DF_TTL_MS', DEFAULT_STANDARDS_FTS_DF_TTL_MS);
  const ftsRankNorm =
    opts.ftsRankNorm ??
    nonNegativeIntFromEnv(env, 'STANDARDS_FTS_RANK_NORM', DEFAULT_STANDARDS_FTS_RANK_NORM);
  const minCosine =
    opts.minCosine ?? floatFromEnv(env, 'STANDARDS_MIN_COSINE', DEFAULT_STANDARDS_MIN_COSINE);
  const highCosine =
    opts.highCosine ?? floatFromEnv(env, 'STANDARDS_HIGH_COSINE', DEFAULT_STANDARDS_HIGH_COSINE);
  const mode: StandardsChatMode = detectStandardOverviewIntent(question) ? 'overview' : 'strict';
  const isOverview = mode === 'overview';
  // Overview cần ngữ cảnh rộng hơn (nhiều tiêu chuẩn) nhưng vẫn bounded.
  const maxChunks =
    opts.maxChunks ??
    intFromEnv(env, 'STANDARDS_CONTEXT_MAX_CHUNKS', isOverview ? 16 : DEFAULT_STANDARDS_CONTEXT_MAX_CHUNKS);
  const maxContextTokens =
    opts.maxContextTokens ??
    intFromEnv(env, 'STANDARDS_CONTEXT_MAX_TOKENS', isOverview ? 12000 : DEFAULT_STANDARDS_CONTEXT_MAX_TOKENS);
  const candidateLimit = isOverview ? 60 : STANDARDS_CANDIDATE_LIMIT;

  const vis = visibleStandardContentsWhere(opts.user, 1, 's', { excludeStub: true });
  const activeCond = activeStandardChunksConditionSql('s', 'c');

  // --- Bước 1: Lấy metadata & vòng đời của các tiêu chuẩn trong phạm vi quyền ---
  const tDirect0 = Date.now();
  const visibleMeta = await resolveVisibleStandardsMeta(opts.pool, opts.user);
  const parsedRef = parseStandardDirectReference(question);

  let directResult: StandardDirectRefResult = { matched: false };
  const directRows: RawStandardChunkRow[] = [];
  let clarificationStandards: ClarificationStandardOption[] | undefined;
  // Mã khớp duy nhất (và câu hỏi không nêu thêm mã khác để so sánh) -> lọc hybrid về tiêu chuẩn đó.
  let singleStandardId: string | undefined;

  if (parsedRef.codeMatched && parsedRef.normalizedCode && parsedRef.baseKey) {
    const matchedStandards = [...visibleMeta.values()].filter((m) => {
      if (parsedRef.hasExplicitYear) {
        return (
          m.row.normalized_code === parsedRef.normalizedCode ||
          m.row.code_key_raw === parsedRef.normalizedCode
        );
      }
      return (
        m.row.base_key === parsedRef.baseKey ||
        m.row.normalized_code === parsedRef.normalizedCode
      );
    });

    if (matchedStandards.length > 1) {
      await enrichLifecyclesForIds(
        opts.pool,
        visibleMeta,
        matchedStandards.map((m) => m.row.id)
      );
      clarificationStandards = matchedStandards.map((m) => ({
        standard_id: m.row.id,
        code_display: m.row.code_display,
        normalized_code: m.row.normalized_code,
        year: m.row.year,
        title_vi: m.row.title_vi,
        lifecycle_status: m.lifecycle.displayStatus
      }));
      const directMs = Date.now() - tDirect0;
      return {
        chunks: [],
        direct: {
          matched: true,
          standard_code: parsedRef.codeRaw,
          normalized_code: parsedRef.normalizedCode,
          ...(parsedRef.clause ? { clause: parsedRef.clause } : {}),
          exists: true,
          reason: 'ambiguous_standard',
          matched_standards: clarificationStandards
        },
        signals: {
          maxCosine: 0,
          ftsHitTokens: 0,
          ftsTokensUsed: [],
          status: 'can_lam_ro',
          confidence: 'low'
        },
        clarificationStandards,
        ...(opts.explain
          ? {
              explain: {
                rawTokens: [],
                droppedStopwords: [],
                droppedHighDf: [],
                keptLowestDfFallback: false,
                ftsQuery: null,
                ftsRankNorm,
                totalChunksInScope: 0,
                activePipelineVersions: {},
                latencyMs: { total: Date.now() - tStart, direct: directMs, embedQuery: 0, vector: 0, fts: 0 }
              }
            }
          : {})
      };
    }

    if (matchedStandards.length === 1 && countDistinctStandardCodes(question) <= 1) {
      singleStandardId = matchedStandards[0].row.id;
    }

    // Ý hỏi phạm vi áp dụng không viết "mục 1" vẫn shortcut về clause 1;
    // clause suy luận này không tồn tại thì fallback hybrid, không báo reference_not_found.
    const inferredScopeClause =
      !parsedRef.clause && singleStandardId && detectStandardScopeIntent(question)
        ? '1'
        : undefined;
    const effectiveClause = parsedRef.clause ?? inferredScopeClause;

    if (matchedStandards.length === 1 && effectiveClause) {
      const targetStd = matchedStandards[0];
      const clauseUpper = effectiveClause.toUpperCase();

      const directRes = await opts.pool.query<RawStandardChunkRow>(
        `SELECT c.id AS chunk_id, c.standard_id, s.normalized_code, s.base_key, s.code_display,
                s.title_vi, s.title_en, s.year,
                sec.clause_no AS section_clause, sec.title AS section_title,
                c.chunk_key, c.position, c.chunk_type, c.section_role,
                c.heading_path, c.content, c.token_count,
                c.pdf_page_start, c.pdf_page_end, c.printed_page_label, c.pipeline_version
           FROM standard_chunks c
           JOIN standards s ON s.id = c.standard_id
           LEFT JOIN standard_sections sec ON sec.id = c.section_id
          WHERE ${vis.sql}
            AND ${activeCond}
            AND s.id = $4::uuid
            AND sec.clause_no IS NOT NULL
            AND (upper(sec.clause_no) = $5 OR upper(sec.clause_no) LIKE ($5 || '.%'))
          ORDER BY c.position ASC, c.id ASC`,
        [...vis.params, targetStd.row.id, clauseUpper]
      );

      if (directRes.rows.length > 0) {
        directRows.push(...directRes.rows);
        directResult = {
          matched: true,
          standard_code: targetStd.row.code_display,
          normalized_code: targetStd.row.normalized_code,
          clause: effectiveClause,
          roleHint: parsedRef.roleHint ?? (inferredScopeClause ? 'main' : undefined),
          exists: true
        };
      } else if (inferredScopeClause) {
        // Clause 1 suy luận từ ý hỏi phạm vi nhưng tiêu chuẩn không có mục 1:
        // không kết luận reference_not_found, để hybrid (đã lọc theo tiêu chuẩn) xử lý.
      } else {
        // Kiểm tra thêm các clause hiện có của tiêu chuẩn nếu người dùng hỏi mục cụ thể không tồn tại
        const secListRes = await opts.pool.query<{ clause_no: string | null }>(
          `SELECT DISTINCT sec.clause_no
             FROM standard_sections sec
             JOIN standards s ON s.id = sec.standard_id
             JOIN standard_chunks c ON c.section_id = sec.id
            WHERE ${vis.sql}
              AND ${activeCond}
              AND s.id = $4::uuid
              AND sec.clause_no IS NOT NULL
            ORDER BY sec.clause_no ASC
            LIMIT 30`,
          [...vis.params, targetStd.row.id]
        );
        const availableClauses = secListRes.rows
          .map((r) => r.clause_no)
          .filter((x): x is string => Boolean(x));

        directResult = {
          matched: true,
          standard_code: targetStd.row.code_display,
          normalized_code: targetStd.row.normalized_code,
          clause: parsedRef.clause,
          roleHint: parsedRef.roleHint,
          exists: false,
          reason: 'section_not_found',
          available_clauses: availableClauses
        };
      }
    }
  }
  const directMs = Date.now() - tDirect0;

  if (directResult.matched && directResult.exists === false && directResult.reason === 'section_not_found') {
    return {
      chunks: [],
      direct: directResult,
      signals: {
        maxCosine: 0,
        ftsHitTokens: 0,
        ftsTokensUsed: [],
        status: 'reference_not_found',
        confidence: 'low'
      },
      ...(opts.explain
        ? {
            explain: {
              rawTokens: [],
              droppedStopwords: [],
              droppedHighDf: [],
              keptLowestDfFallback: false,
              ftsQuery: null,
              ftsRankNorm,
              totalChunksInScope: 0,
              activePipelineVersions: {},
              latencyMs: { total: Date.now() - tStart, direct: directMs, embedQuery: 0, vector: 0, fts: 0 }
            }
          }
        : {})
    };
  }

  // --- Bước 2: Tìm kiếm Vector top-30 ---
  const tEmbed0 = Date.now();
  const queryVec = await opts.embedder.embedQuery(question);
  const embedQueryMs = Date.now() - tEmbed0;
  const vecLiteral = formatPgVector(queryVec, opts.embedder.dim);

  const tVec0 = Date.now();
  const vecRes = await opts.pool.query<RawStandardChunkRow>(
    `SELECT c.id AS chunk_id, c.standard_id, s.normalized_code, s.base_key, s.code_display,
            s.title_vi, s.title_en, s.year,
            sec.clause_no AS section_clause, sec.title AS section_title,
            c.chunk_key, c.position, c.chunk_type, c.section_role,
            c.heading_path, c.content, c.token_count,
            c.pdf_page_start, c.pdf_page_end, c.printed_page_label, c.pipeline_version,
            (1 - (e.embedding <=> $5::vector))::float AS score
       FROM standard_chunk_embeddings e
       JOIN standard_chunks c ON c.id = e.chunk_id
       JOIN standards s ON s.id = c.standard_id
       LEFT JOIN standard_sections sec ON sec.id = c.section_id
      WHERE ${vis.sql}
        AND ${activeCond}
        AND e.embedding_model_id = $4
        ${singleStandardId ? 'AND s.id = $7::uuid' : ''}
      ORDER BY e.embedding <=> $5::vector ASC, c.position ASC
      LIMIT $6`,
    [
      ...vis.params,
      opts.embedder.model,
      vecLiteral,
      candidateLimit,
      ...(singleStandardId ? [singleStandardId] : [])
    ]
  );
  const vectorMs = Date.now() - tVec0;
  const vectorRows = vecRes.rows;
  const maxCosine =
    vectorRows.length > 0
      ? Number(Math.max(...vectorRows.map((r) => Number(r.score ?? 0))).toFixed(6))
      : 0;

  // --- Bước 3: Tìm kiếm FTS top-30 ---
  const tFts0 = Date.now();
  const tokenized = tokenizeForFts(question);
  const dfStats =
    opts.dfStatsOverride ?? (await getStandardDfStats(opts.pool, opts.user, dfTtlMs));
  const { ftsTokensUsed, droppedHighDf, keptLowestDfFallback } = filterTokensByDocumentFrequency(
    tokenized.keptTokens,
    dfStats,
    maxDf
  );
  const ftsQuery = buildOrTsQuery(ftsTokensUsed);

  let ftsRows: RawStandardChunkRow[] = [];
  if (ftsQuery) {
    const ftsRes = await opts.pool.query<RawStandardChunkRow>(
      `SELECT c.id AS chunk_id, c.standard_id, s.normalized_code, s.base_key, s.code_display,
              s.title_vi, s.title_en, s.year,
              sec.clause_no AS section_clause, sec.title AS section_title,
              c.chunk_key, c.position, c.chunk_type, c.section_role,
              c.heading_path, c.content, c.token_count,
              c.pdf_page_start, c.pdf_page_end, c.printed_page_label, c.pipeline_version,
              ts_rank_cd(c.tsv, to_tsquery('simple', $4), $5::int)::float AS score
         FROM standard_chunks c
         JOIN standards s ON s.id = c.standard_id
         LEFT JOIN standard_sections sec ON sec.id = c.section_id
        WHERE ${vis.sql}
          AND ${activeCond}
          AND c.tsv @@ to_tsquery('simple', $4)
          ${singleStandardId ? 'AND s.id = $7::uuid' : ''}
        ORDER BY score DESC, c.position ASC
        LIMIT $6`,
      [
        ...vis.params,
        ftsQuery,
        ftsRankNorm,
        candidateLimit,
        ...(singleStandardId ? [singleStandardId] : [])
      ]
    );
    ftsRows = ftsRes.rows;
  }
  const ftsMs = Date.now() - tFts0;
  const ftsHitTokens = countMatchedTokensInRows(ftsTokensUsed, ftsRows);

  await enrichLifecyclesForIds(
    opts.pool,
    visibleMeta,
    [...directRows, ...vectorRows, ...ftsRows].map((r) => r.standard_id)
  );

  // --- Bước 4: Hợp nhất RRF k=60 + ưu tiên phiên bản còn hiệu lực ---
  interface CandidateEntry {
    row: RawStandardChunkRow;
    vectorScore?: number;
    ftsScore?: number;
    vectorRank?: number;
    ftsRank?: number;
    rrf: number;
    lifecycleStatus: DisplayStatus;
    replacedBy: string[];
  }

  const hybridMap = new Map<string, CandidateEntry>();

  vectorRows.forEach((row, idx) => {
    const rank = idx + 1;
    const lc = makeStubRowToLifecycle(row, visibleMeta);
    hybridMap.set(`${row.standard_id}:${row.chunk_key}`, {
      row,
      vectorScore: Number(Number(row.score ?? 0).toFixed(6)),
      vectorRank: rank,
      rrf: 1 / (rrfK + rank),
      lifecycleStatus: lc.lifecycleStatus,
      replacedBy: lc.replacedBy
    });
  });

  ftsRows.forEach((row, idx) => {
    const rank = idx + 1;
    const key = `${row.standard_id}:${row.chunk_key}`;
    const existing = hybridMap.get(key);
    const fScore = Number(Number(row.score ?? 0).toFixed(6));
    if (existing) {
      existing.ftsScore = fScore;
      existing.ftsRank = rank;
      existing.rrf += 1 / (rrfK + rank);
    } else {
      const lc = makeStubRowToLifecycle(row, visibleMeta);
      hybridMap.set(key, {
        row,
        ftsScore: fScore,
        ftsRank: rank,
        rrf: 1 / (rrfK + rank),
        lifecycleStatus: lc.lifecycleStatus,
        replacedBy: lc.replacedBy
      });
    }
  });

  const sortedHybrid = Array.from(hybridMap.values()).sort((a, b) => {
    // Ưu tiên điểm RRF; khi cùng điểm (hoặc chênh rất nhỏ), đưa tiêu chuẩn còn hiệu lực lên trước bản hết hiệu lực
    if (Math.abs(b.rrf - a.rrf) > 1e-6) return b.rrf - a.rrf;
    const lcCmp = lifecyclePriorityRank(a.lifecycleStatus) - lifecyclePriorityRank(b.lifecycleStatus);
    if (lcCmp !== 0) return lcCmp;
    const bv = b.vectorScore ?? -1;
    const av = a.vectorScore ?? -1;
    if (bv !== av) return bv - av;
    return a.row.position - b.row.position;
  });

  // Overview: ưu tiên chunk phạm vi/front-matter và diversify theo tiêu chuẩn
  // (tối đa 2 chunk/tiêu chuẩn ở vòng đầu) để một tiêu chuẩn không chiếm hết ngữ cảnh.
  let orderedHybrid = sortedHybrid;
  if (isOverview) {
    const boosted = [...sortedHybrid].sort((a, b) => {
      const boost = (e: CandidateEntry) =>
        e.row.section_clause === '1' || e.row.section_role === 'foreword' ? 1.5 : 1;
      return b.rrf * boost(b) - a.rrf * boost(a);
    });
    const perStd = new Map<string, number>();
    const first: CandidateEntry[] = [];
    const rest: CandidateEntry[] = [];
    for (const e of boosted) {
      const n = perStd.get(e.row.standard_id) ?? 0;
      if (n < 2) { first.push(e); perStd.set(e.row.standard_id, n + 1); }
      else rest.push(e);
    }
    orderedHybrid = [...first, ...rest];
  }
  const topHybrid = orderedHybrid.slice(0, isOverview ? Math.max(topK, 24) : topK);

  // Ghép direct lên đầu, khử trùng theo (standard_id, chunk_key), cắt tối đa 8 chunk / 6.000 token
  const selected: RetrievedStandardChunk[] = [];
  const seenKeys = new Set<string>();
  let tokenSum = 0;

  const toChunk = (
    row: RawStandardChunkRow,
    source: 'direct' | 'hybrid',
    scores: RetrievedStandardChunk['scores'],
    explain?: RetrievedStandardChunk['explain']
  ): RetrievedStandardChunk => {
    const lc = makeStubRowToLifecycle(row, visibleMeta);
    return {
      chunk_id: Number(row.chunk_id),
      chunk_key: row.chunk_key,
      standard_id: row.standard_id,
      standard_code: row.code_display,
      normalized_code: row.normalized_code,
      base_key: row.base_key,
      title_vi: row.title_vi,
      title_en: row.title_en,
      year: row.year,
      section_clause: row.section_clause,
      section_title: row.section_title,
      section_role: row.section_role,
      chunk_type: row.chunk_type,
      heading_path: row.heading_path,
      content: row.content,
      token_count: Number(row.token_count ?? 0),
      pdf_page_start: Number(row.pdf_page_start),
      pdf_page_end: Number(row.pdf_page_end),
      printed_page_label: row.printed_page_label,
      pipeline_version: row.pipeline_version,
      lifecycle_status: lc.lifecycleStatus,
      replaced_by: lc.replacedBy,
      scores,
      source,
      ...(opts.explain && explain ? { explain } : {})
    };
  };

  for (const row of directRows) {
    const key = `${row.standard_id}:${row.chunk_key}`;
    if (seenKeys.has(key)) continue;
    const tok = Math.max(0, Number(row.token_count ?? 0));
    if (selected.length >= maxChunks) break;
    // Chunk dài tràn ngân sách thì bỏ qua, vẫn xét chunk nhỏ xếp sau (không break).
    if (selected.length > 0 && tokenSum + tok > maxContextTokens) continue;
    const fromHybrid = hybridMap.get(key);
    selected.push(
      toChunk(
        row,
        'direct',
        {
          direct: 1,
          rrf: fromHybrid?.rrf ?? 0,
          ...(fromHybrid?.vectorScore !== undefined ? { vector: fromHybrid.vectorScore } : {}),
          ...(fromHybrid?.ftsScore !== undefined ? { fts: fromHybrid.ftsScore } : {})
        },
        fromHybrid
          ? { vectorRank: fromHybrid.vectorRank, ftsRank: fromHybrid.ftsRank }
          : undefined
      )
    );
    seenKeys.add(key);
    tokenSum += tok;
  }

  for (const entry of topHybrid) {
    const key = `${entry.row.standard_id}:${entry.row.chunk_key}`;
    if (seenKeys.has(key)) continue;
    const tok = Math.max(0, Number(entry.row.token_count ?? 0));
    if (selected.length >= maxChunks) break;
    // Chunk dài tràn ngân sách thì bỏ qua, vẫn xét chunk nhỏ xếp sau (không break).
    if (selected.length > 0 && tokenSum + tok > maxContextTokens) continue;
    selected.push(
      toChunk(
        entry.row,
        'hybrid',
        {
          rrf: Number(entry.rrf.toFixed(6)),
          ...(entry.vectorScore !== undefined ? { vector: entry.vectorScore } : {}),
          ...(entry.ftsScore !== undefined ? { fts: entry.ftsScore } : {})
        },
        { vectorRank: entry.vectorRank, ftsRank: entry.ftsRank }
      )
    );
    seenKeys.add(key);
    tokenSum += tok;
  }

  // --- Bước 5: Tín hiệu độ tin cậy ---
  let confidence: RetrieveConfidence;
  if (isOverview && selected.length > 0) {
    confidence = maxCosine >= highCosine ? 'high' : 'medium';
  } else if (directResult.matched && directResult.exists) {
    confidence = 'high';
  } else if (maxCosine < minCosine && ftsHitTokens === 0) {
    confidence = 'low';
  } else if (maxCosine < minCosine && ftsHitTokens > 0) {
    // Khớp từ khóa FTS nhưng vector thấp vẫn bắt đầu từ medium theo baseline
    confidence = 'medium';
  } else if (maxCosine < highCosine) {
    confidence = 'medium';
  } else {
    confidence = 'high';
  }

  const activePipelineVersions: Record<string, string> = {};
  for (const m of visibleMeta.values()) {
    if (m.activePipelineVersion) {
      activePipelineVersions[m.row.normalized_code] = m.activePipelineVersion;
    }
  }

  // Danh mục overview: tiêu chuẩn visible khớp từ khóa chủ đề ở mã/tên;
  // không khớp tên nào thì lấy các tiêu chuẩn có chunk được chọn.
  let catalog: OverviewCatalogEntry[] | undefined;
  if (isOverview) {
    await enrichLifecyclesForIds(opts.pool, visibleMeta, [...visibleMeta.keys()]);
    const topicTokens = extractOverviewTopicTokens(question);
    const selectedStdIds = new Set(selected.map((c) => c.standard_id));
    const entries: OverviewCatalogEntry[] = [];
    for (const m of visibleMeta.values()) {
      const hay = normalizeUnaccent(
        `${m.row.code_display} ${m.row.title_vi ?? ''} ${m.row.title_en ?? ''}`
      ).toLowerCase();
      const titleMatch =
        topicTokens.length > 0 && topicTokens.every((t) => hay.includes(t));
      if (titleMatch || selectedStdIds.has(m.row.id)) {
        entries.push({
          standard_id: m.row.id,
          code_display: m.row.code_display,
          normalized_code: m.row.normalized_code,
          year: m.row.year,
          title_vi: m.row.title_vi,
          title_en: m.row.title_en,
          lifecycle_status: m.lifecycle.displayStatus,
          has_active_chunks: selectedStdIds.has(m.row.id)
        });
      }
    }
    catalog = entries.sort((a, b) => a.code_display.localeCompare(b.code_display));
  }

  return {
    chunks: selected,
    mode,
    ...(catalog ? { catalog, visibleStandardsCount: visibleMeta.size } : {}),
    direct: directResult,
    signals: {
      maxCosine,
      ftsHitTokens,
      ftsTokensUsed,
      status: 'ok',
      confidence
    },
    ...(opts.explain
      ? {
          explain: {
            rawTokens: tokenized.rawTokens,
            droppedStopwords: tokenized.droppedStopwords,
            droppedHighDf,
            keptLowestDfFallback,
            ftsQuery,
            ftsRankNorm,
            totalChunksInScope: dfStats.totalChunks,
            activePipelineVersions,
            latencyMs: {
              total: Date.now() - tStart,
              direct: directMs,
              embedQuery: embedQueryMs,
              vector: vectorMs,
              fts: ftsMs
            }
          }
        }
      : {})
  };
}
