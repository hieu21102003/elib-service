import {
  formatPgVector,
  type Embedder,
  type Queryable,
} from './embeddings.js';
import {
  validateClaim,
  type CauTrucMap,
  type LegalChunkLevel,
} from './ingest.js';
import { VIETNAMESE_STOPWORDS, VIETNAMESE_STOPWORDS_ACCENTED } from './stopwords-vi.js';

export const DEFAULT_LEGAL_FTS_MAX_DF = 0.6;
export const DEFAULT_LEGAL_FTS_DF_TTL_MS = 300_000;
export const DEFAULT_LEGAL_FTS_RANK_NORM = 0;
export const DEFAULT_LEGAL_RRF_K = 60;
export const DEFAULT_LEGAL_TOP_K = 8;
export const DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS = 6;
export const DEFAULT_LEGAL_CONTEXT_MAX_TOKENS = 4000;
export const DEFAULT_LEGAL_MIN_COSINE = 0.63;
export const DEFAULT_LEGAL_HIGH_COSINE = 0.7;
const CANDIDATE_LIMIT = 30;

export interface RetrievedChunkScores {
  vector?: number;
  fts?: number;
  rrf: number;
  direct?: number;
}

export interface RetrievedLegalChunk {
  chunk_id?: number;
  chunk_key: string;
  so_hieu: string;
  ten_van_ban?: string;
  ten_ngan?: string | null;
  dieu_so?: string | null;
  heading_path: string;
  level: LegalChunkLevel;
  content: string;
  flags: string[];
  cau_truc: CauTrucMap;
  token_count: number;
  scores: RetrievedChunkScores;
  source: 'direct' | 'hybrid';
  explain?: {
    vectorRank?: number;
    ftsRank?: number;
  };
}

export type DirectMissReason =
  | 'khoan_khong_ton_tai'
  | 'diem_khong_ton_tai'
  | 'dieu_khong_ton_tai';

export interface DirectRefResult {
  matched: boolean;
  dieu?: string;
  khoan?: string;
  diem?: string;
  so_hieu?: string;
  ten_van_ban?: string;
  ten_ngan?: string | null;
  exists?: boolean;
  reason?: DirectMissReason;
  available_khoan?: string[];
  available_diem?: string[];
}

export type RetrieveStatus = 'ok' | 'reference_not_found';
export type RetrieveConfidence = 'high' | 'medium' | 'low';

export interface RetrieveSignals {
  maxCosine: number;
  ftsHitTokens: number;
  ftsTokensUsed: string[];
  status: RetrieveStatus;
  confidence: RetrieveConfidence;
}

export interface DroppedHighDfToken {
  token: string;
  df: number;
  ratio: number;
}

export interface RetrieveExplain {
  rawTokens: string[];
  droppedStopwords: string[];
  droppedHighDf: DroppedHighDfToken[];
  keptLowestDfFallback: boolean;
  ftsQuery: string | null;
  ftsRankNorm: number;
  totalChunksInScope: number;
  latencyMs: {
    total: number;
    direct: number;
    embedQuery: number;
    vector: number;
    fts: number;
  };
}

export interface AvailableLegalDocSummary {
  so_hieu: string;
  ten_van_ban: string;
  ten_ngan: string | null;
}

export interface RetrieveLegalResult {
  chunks: RetrievedLegalChunk[];
  direct: DirectRefResult;
  signals: RetrieveSignals;
  availableDocs?: AvailableLegalDocSummary[];
  explain?: RetrieveExplain;
}

export interface RetrieveLegalOptions {
  pool: Queryable;
  embedder: Embedder;
  /** Dành cho lọc quyền truy cập theo người dùng/phạm vi ở bước sau (hiện chưa dùng). */
  filter?: Record<string, unknown>;
  topK?: number;
  rrfK?: number;
  maxDf?: number;
  dfTtlMs?: number;
  ftsRankNorm?: number;
  minCosine?: number;
  highCosine?: number;
  maxChunks?: number;
  maxContextTokens?: number;
  /** Ghi đè cờ đọc dev_only trong test; luôn bị ép về false nếu NODE_ENV === 'production'. */
  allowDevOnly?: boolean;
  /** Biến môi trường để đọc các ngưỡng mặc định và cổng ELIB_ALLOW_DEV_ONLY / NODE_ENV. */
  env?: NodeJS.ProcessEnv;
  /** Kèm chi tiết token FTS bị lọc và thứ hạng vector/FTS của từng chunk. */
  explain?: boolean;
  /** Dữ liệu DF truyền sẵn (phục vụ unit test không cần SQL ts_stat). */
  dfStatsOverride?: DocumentFrequencyStats;
}

export interface LegalDocRefInfo {
  id: number;
  so_hieu: string;
  ten_ngan: string | null;
  ten_van_ban: string;
  bi_danh: string[];
  dev_only: boolean;
}

export interface ParsedDirectRef {
  matched: boolean;
  dieu?: string;
  khoan?: string;
  diem?: string;
  matchedDoc?: LegalDocRefInfo;
}

export interface DocumentFrequencyStats {
  totalChunks: number;
  docFreq: Map<string, number>;
}

interface RawChunkDbRow {
  chunk_id?: string | number;
  chunk_key: string;
  document_id: string | number;
  so_hieu: string;
  ten_van_ban?: string;
  ten_ngan?: string | null;
  heading_path: string;
  level: LegalChunkLevel;
  dieu_so: string | null;
  dieu_ten: string | null;
  khoan_so: string | null;
  diem: string | null;
  content: string;
  embed_text: string;
  token_count: number;
  flags: string[] | null;
  cau_truc: CauTrucMap | null;
  position: number;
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

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Chuẩn hóa không dấu + chữ thường tương đương `legal_unaccent(text)` trong PostgreSQL:
 * NFC -> đổi đ/Đ/ð/Ð thành d/D -> tách dấu tổ hợp NFD & bỏ dấu -> lower.
 */
export function normalizeUnaccent(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[đĐðÐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Kiểm tra quyền đọc dữ liệu `dev_only = true`:
 * CHỈ cho phép khi `ELIB_ALLOW_DEV_ONLY=1` (hoặc `allowDevOnly=true`) VÀ `NODE_ENV !== 'production'`.
 */
export function resolveAllowDevOnly(
  env: NodeJS.ProcessEnv = process.env,
  override?: boolean
): boolean {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    return false;
  }
  if (override !== undefined) {
    return override;
  }
  return (env.ELIB_ALLOW_DEV_ONLY ?? '').trim() === '1';
}

// --- 1. Shortcut tham chiếu trực tiếp (Điều / Khoản / Điểm + tên văn bản) ---

// Giữ nguyên chữ `đ` (khác `d`) khi tách điểm/hậu tố Điều, đồng thời nhận cả có dấu và không dấu.
const RE_DIEU_REF = /(?:^|[^\p{L}\p{N}])(?:điều|dieu)\s+(\d+[a-zđ]?)(?=$|[^\p{L}\p{N}])/iu;
const RE_KHOAN_REF = /(?:^|[^\p{L}\p{N}])(?:khoản|khoan)\s+(\d+[a-zđ]?)(?=$|[^\p{L}\p{N}])/iu;
const RE_DIEM_REF = /(?:^|[^\p{L}\p{N}])(?:điểm|diem)\s+([a-zđ])(?=$|[^\p{L}\p{N}])/iu;

/**
 * Nhận dạng tham chiếu trực tiếp trong câu hỏi:
 * - "Điều 9", "Điều 3a", "điều 19 khoản 2 điểm c", "khoản 2 điều 19", "diem d khoan 2 dieu 19".
 * - Bỏ qua số không phải tham chiếu ("mức 100 triệu", "năm 2025", "điều kiện...", "điểm chung...").
 * - Khớp tên văn bản theo `so_hieu`, `ten_ngan`, `ten_van_ban`, `bi_danh` (không phân biệt hoa thường/dấu).
 */
export function parseDirectReference(
  question: string,
  docs: LegalDocRefInfo[] = []
): ParsedDirectRef {
  const nfcLower = question.normalize('NFC').toLowerCase();

  const mDieu = RE_DIEU_REF.exec(nfcLower);
  if (!mDieu) {
    return { matched: false };
  }

  const dieu = mDieu[1].toLowerCase();
  const mKhoan = RE_KHOAN_REF.exec(nfcLower);
  const mDiem = RE_DIEM_REF.exec(nfcLower);

  const khoan = mKhoan ? mKhoan[1].toLowerCase() : undefined;
  const diem = mDiem ? mDiem[1].toLowerCase() : undefined;

  // Khớp tên văn bản theo thứ tự bí danh dài nhất trước để tránh khớp nhầm tiền tố ngắn
  const normQuestion = normalizeUnaccent(question);
  const candidates: Array<{ doc: LegalDocRefInfo; normKey: string }> = [];
  for (const doc of docs) {
    const rawNames = [
      doc.so_hieu,
      doc.ten_ngan ?? '',
      doc.ten_van_ban,
      ...(doc.bi_danh ?? []),
    ];
    const seenForDoc = new Set<string>();
    for (const raw of rawNames) {
      const norm = normalizeUnaccent(raw).replace(/\s+/g, ' ').trim();
      if (norm.length >= 2 && !seenForDoc.has(norm)) {
        seenForDoc.add(norm);
        candidates.push({ doc, normKey: norm });
      }
    }
  }
  candidates.sort((a, b) => b.normKey.length - a.normKey.length);

  const normQuestionCollapsed = normQuestion.replace(/\s+/g, ' ');
  let matchedDoc: LegalDocRefInfo | undefined;
  for (const cand of candidates) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(cand.normKey)}(?:$|[^a-z0-9])`);
    if (pattern.test(normQuestionCollapsed)) {
      matchedDoc = cand.doc;
      break;
    }
  }

  return {
    matched: true,
    dieu,
    ...(khoan ? { khoan } : {}),
    ...(diem ? { diem } : {}),
    ...(matchedDoc ? { matchedDoc } : {}),
  };
}

// --- 2. FTS Tokenization + Document Frequency Cache ---

export interface TokenizeFtsResult {
  rawTokens: string[];
  keptTokens: string[];
  droppedStopwords: string[];
}

/**
 * Tách từ cho FTS: `normalizeUnaccent` (không dấu + chữ thường) -> tách token chữ/số ->
 * bỏ token < 2 ký tự, bỏ stopword tiếng Việt, bỏ trùng lặp (giữ nguyên thứ tự).
 */
export function tokenizeForFts(question: string): TokenizeFtsResult {
  const nfcLower = question.normalize('NFC').toLowerCase();
  const rawParts = nfcLower.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  const rawTokens: string[] = [];
  const keptTokens: string[] = [];
  const droppedStopwords: string[] = [];
  const seen = new Set<string>();

  for (const rawPart of rawParts) {
    const normTok = normalizeUnaccent(rawPart).replace(/[^a-z0-9]/g, '');
    if (normTok.length < 2) continue;
    if (seen.has(normTok)) continue;
    seen.add(normTok);
    rawTokens.push(normTok);

    const isStopword =
      VIETNAMESE_STOPWORDS_ACCENTED.has(rawPart) ||
      (rawPart === normTok && VIETNAMESE_STOPWORDS.has(normTok));

    if (isStopword) {
      droppedStopwords.push(normTok);
    } else {
      keptTokens.push(normTok);
    }
  }

  return { rawTokens, keptTokens, droppedStopwords };
}

/**
 * Lọc token có document frequency > maxDf (mặc định 0.6).
 * Nếu lọc hết mọi token thì giữ lại 1 token có DF thấp nhất.
 */
export function filterTokensByDocumentFrequency(
  tokens: string[],
  stats: DocumentFrequencyStats,
  maxDf: number
): {
  ftsTokensUsed: string[];
  droppedHighDf: DroppedHighDfToken[];
  keptLowestDfFallback: boolean;
} {
  if (tokens.length === 0 || stats.totalChunks <= 0) {
    return {
      ftsTokensUsed: tokens.slice(),
      droppedHighDf: [],
      keptLowestDfFallback: false,
    };
  }

  const kept: string[] = [];
  const droppedHighDf: DroppedHighDfToken[] = [];
  const measured: Array<{ token: string; df: number; ratio: number }> = [];

  for (const token of tokens) {
    const df = stats.docFreq.get(token) ?? 0;
    const ratio = df / stats.totalChunks;
    measured.push({ token, df, ratio });
    if (ratio > maxDf) {
      droppedHighDf.push({ token, df, ratio: Number(ratio.toFixed(4)) });
    } else {
      kept.push(token);
    }
  }

  if (kept.length > 0) {
    return { ftsTokensUsed: kept, droppedHighDf, keptLowestDfFallback: false };
  }

  // Nếu loại hết thì giữ lại token có DF thấp nhất
  measured.sort((a, b) => a.df - b.df);
  const best = measured[0];
  return {
    ftsTokensUsed: [best.token],
    droppedHighDf: droppedHighDf.filter((d) => d.token !== best.token),
    keptLowestDfFallback: true,
  };
}

/** Ghép danh sách token đã làm sạch thành chuỗi `tsquery` dạng OR (`a | b | c`). */
export function buildOrTsQuery(tokens: string[]): string | null {
  const safe = tokens
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length >= 2);
  if (safe.length === 0) return null;
  return safe.join(' | ');
}

interface DfCacheEntry {
  expiresAt: number;
  stats: DocumentFrequencyStats;
}

const dfCache = new Map<string, DfCacheEntry>();

export function clearDocumentFrequencyCache(): void {
  dfCache.clear();
}

export async function getDocumentFrequencyStats(
  pool: Queryable,
  allowDevOnly: boolean,
  ttlMs: number
): Promise<DocumentFrequencyStats> {
  const cacheKey = allowDevOnly ? 'all' : 'prod_only';
  const now = Date.now();
  const cached = dfCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.stats;
  }

  const devClause = allowDevOnly ? 'TRUE' : 'd.dev_only = false';
  const countRes = await pool.query<{ total: string | number }>(
    `SELECT count(*)::int AS total
       FROM legal_chunks c
       JOIN legal_documents d ON d.id = c.document_id
      WHERE ${devClause}`
  );
  const totalChunks = Number(countRes.rows[0]?.total ?? 0);

  const docFreq = new Map<string, number>();
  if (totalChunks > 0) {
    const statSql = `SELECT c.tsv FROM legal_chunks c JOIN legal_documents d ON d.id = c.document_id WHERE ${devClause}`;
    const statRes = await pool.query<{ word: string; ndoc: string | number }>(
      'SELECT word, ndoc FROM ts_stat($1)',
      [statSql]
    );
    for (const row of statRes.rows) {
      docFreq.set(row.word, Number(row.ndoc));
    }
  }

  const stats: DocumentFrequencyStats = { totalChunks, docFreq };
  dfCache.set(cacheKey, { expiresAt: now + Math.max(0, ttlMs), stats });
  return stats;
}

// --- 3. Mở rộng ngữ cảnh & cắt theo trần chunk/token ---

function expandChunkContent(row: RawChunkDbRow): string {
  const content = row.content;
  if ((row.level === 'khoan' || row.level === 'diem') && row.dieu_so) {
    const alreadyHasHeader = new RegExp(`^Điều\\s+${escapeRegExp(row.dieu_so)}(?:\\.|\\s|$)`).test(
      content.trim()
    );
    if (!alreadyHasHeader) {
      const parentLine = row.dieu_ten
        ? `Điều ${row.dieu_so}. ${row.dieu_ten}`
        : `Điều ${row.dieu_so}`;
      return `${parentLine}\n\n${content}`;
    }
  }
  return content;
}

function isChapterFootnoteChunk(ch: Pick<RetrievedLegalChunk, 'level' | 'flags'>): boolean {
  return ch.level === 'can_cu' && ch.flags.includes('chu_thich_cap_chuong');
}

function countMatchedFtsTokensInRows(ftsTokensUsed: string[], rows: RawChunkDbRow[]): number {
  if (ftsTokensUsed.length === 0 || rows.length === 0) return 0;
  const hitSet = new Set<string>();
  const targetSet = new Set(ftsTokensUsed);
  for (const row of rows) {
    const words = normalizeUnaccent(row.embed_text).split(/[^a-z0-9]+/);
    for (const w of words) {
      if (targetSet.has(w)) {
        hitSet.add(w);
      }
    }
    if (hitSet.size === targetSet.size) break;
  }
  return hitSet.size;
}

// --- 4. Hàm truy xuất chính retrieveLegal ---

/**
 * Truy xuất hybrid cho trợ lý văn bản pháp luật (L2.3):
 * 0. Lọc `dev_only` (từ chối trừ khi ELIB_ALLOW_DEV_ONLY=1 và NODE_ENV != production).
 * 1. Shortcut tham chiếu trực tiếp (Điều / Khoản / Điểm + kiểm chứng `validateClaim`/`cau_truc`).
 * 2. Tìm kiếm vector (cosine `<=>`, top 30).
 * 3. Tìm kiếm FTS tự tách từ + bỏ stopword + lọc DF cao (> LEGAL_FTS_MAX_DF) + OR `ts_rank_cd(..., LEGAL_FTS_RANK_NORM)`, top 30.
 * 4. Gộp RRF (`k=60`), top `LEGAL_TOP_K` (8), đưa direct lên đầu (khử trùng).
 * 5. Mở rộng tiêu đề Điều cha cho chunk `khoan`/`diem`, đẩy `chu_thich_cap_chuong` xuống cuối,
 *    cắt tối đa `LEGAL_CONTEXT_MAX_CHUNKS` (6) và tổng `token_count <= LEGAL_CONTEXT_MAX_TOKENS` (4000).
 * 6. Tính `signals.status` (`'ok' | 'reference_not_found'`) và `signals.confidence` (`'low' | 'medium' | 'high'`).
 */
export async function retrieveLegal(
  question: string,
  opts: RetrieveLegalOptions
): Promise<RetrieveLegalResult> {
  const tStart = Date.now();
  const env = opts.env ?? process.env;
  const allowDevOnly = resolveAllowDevOnly(env, opts.allowDevOnly);

  const topK = opts.topK ?? intFromEnv(env, 'LEGAL_TOP_K', DEFAULT_LEGAL_TOP_K);
  const rrfK = opts.rrfK ?? intFromEnv(env, 'LEGAL_RRF_K', DEFAULT_LEGAL_RRF_K);
  const maxDf = opts.maxDf ?? floatFromEnv(env, 'LEGAL_FTS_MAX_DF', DEFAULT_LEGAL_FTS_MAX_DF);
  const dfTtlMs = opts.dfTtlMs ?? intFromEnv(env, 'LEGAL_FTS_DF_TTL_MS', DEFAULT_LEGAL_FTS_DF_TTL_MS);
  const ftsRankNorm =
    opts.ftsRankNorm ?? nonNegativeIntFromEnv(env, 'LEGAL_FTS_RANK_NORM', DEFAULT_LEGAL_FTS_RANK_NORM);
  const minCosine = opts.minCosine ?? floatFromEnv(env, 'LEGAL_MIN_COSINE', DEFAULT_LEGAL_MIN_COSINE);
  const highCosine = opts.highCosine ?? floatFromEnv(env, 'LEGAL_HIGH_COSINE', DEFAULT_LEGAL_HIGH_COSINE);
  const maxChunks = opts.maxChunks ?? intFromEnv(env, 'LEGAL_CONTEXT_MAX_CHUNKS', DEFAULT_LEGAL_CONTEXT_MAX_CHUNKS);
  const maxContextTokens =
    opts.maxContextTokens ?? intFromEnv(env, 'LEGAL_CONTEXT_MAX_TOKENS', DEFAULT_LEGAL_CONTEXT_MAX_TOKENS);

  // Tham số opts.filter dành sẵn cho phân quyền ở bước sau
  void opts.filter;

  const devFilterSql = allowDevOnly ? 'TRUE' : 'd.dev_only = false';

  // --- Bước 1: Shortcut tham chiếu trực tiếp ---
  const tDirect0 = Date.now();
  const docsRes = await opts.pool.query<{
    id: string | number;
    so_hieu: string;
    ten_ngan: string | null;
    ten_van_ban: string;
    bi_danh: string[] | null;
    dev_only: boolean;
  }>(
    `SELECT id, so_hieu, ten_ngan, ten_van_ban, bi_danh, dev_only
       FROM legal_documents d
      WHERE ${devFilterSql}
      ORDER BY id ASC`
  );
  const visibleDocs: LegalDocRefInfo[] = docsRes.rows.map((r) => ({
    id: Number(r.id),
    so_hieu: r.so_hieu,
    ten_ngan: r.ten_ngan,
    ten_van_ban: r.ten_van_ban,
    bi_danh: r.bi_danh ?? [],
    dev_only: r.dev_only,
  }));

  const parsedRef = parseDirectReference(question, visibleDocs);
  let directResult: DirectRefResult = { matched: false };
  const directRows: Array<{ row: RawChunkDbRow; hasDocNameMatch: boolean }> = [];

  if (parsedRef.matched && parsedRef.dieu) {
    const directBase: DirectRefResult = {
      matched: true,
      dieu: parsedRef.dieu,
      ...(parsedRef.khoan ? { khoan: parsedRef.khoan } : {}),
      ...(parsedRef.diem ? { diem: parsedRef.diem } : {}),
      ...(parsedRef.matchedDoc
        ? {
            so_hieu: parsedRef.matchedDoc.so_hieu,
            ten_van_ban: parsedRef.matchedDoc.ten_van_ban,
            ten_ngan: parsedRef.matchedDoc.ten_ngan,
          }
        : {}),
    };

    let matchedDbRows: RawChunkDbRow[] = [];
    if (parsedRef.matchedDoc) {
      const res = await opts.pool.query<RawChunkDbRow>(
        `SELECT c.id AS chunk_id, c.chunk_key, c.document_id, d.so_hieu, d.ten_van_ban, d.ten_ngan,
                c.heading_path, c.level, c.dieu_so, c.dieu_ten, c.khoan_so, c.diem,
                c.content, c.embed_text, c.token_count, c.flags, c.cau_truc, c.position
           FROM legal_chunks c
           JOIN legal_documents d ON d.id = c.document_id
          WHERE ${devFilterSql}
            AND c.document_id = $1
            AND lower(c.dieu_so) = $2
          ORDER BY c.position ASC`,
        [parsedRef.matchedDoc.id, parsedRef.dieu]
      );
      matchedDbRows = res.rows;
    } else {
      const res = await opts.pool.query<RawChunkDbRow>(
        `SELECT c.id AS chunk_id, c.chunk_key, c.document_id, d.so_hieu, d.ten_van_ban, d.ten_ngan,
                c.heading_path, c.level, c.dieu_so, c.dieu_ten, c.khoan_so, c.diem,
                c.content, c.embed_text, c.token_count, c.flags, c.cau_truc, c.position
           FROM legal_chunks c
           JOIN legal_documents d ON d.id = c.document_id
          WHERE ${devFilterSql}
            AND lower(c.dieu_so) = $1
          ORDER BY d.id ASC, c.position ASC`,
        [parsedRef.dieu]
      );
      matchedDbRows = res.rows;
    }

    if (matchedDbRows.length === 0) {
      directResult = {
        ...directBase,
        exists: false,
        reason: 'dieu_khong_ton_tai',
      };
    } else {
      // Nhóm theo từng văn bản để kiểm tra validateClaim và tổng hợp cau_truc (kể cả khi Điều đã tách theo Khoản)
      const byDoc = new Map<number, RawChunkDbRow[]>();
      for (const r of matchedDbRows) {
        const docId = Number(r.document_id);
        const arr = byDoc.get(docId) ?? [];
        arr.push(r);
        byDoc.set(docId, arr);
      }

      // Giới hạn số chunk direct tối đa cho 1 Điều đã tách khi người dùng chỉ hỏi tên Điều (không chỉ định Khoản),
      // tránh một Điều dài tách thành nhiều Khoản chiếm hết trần 6 chunk / 4000 token.
      const maxDirectPerSplitArticle = Math.max(1, Math.min(3, Math.floor(maxChunks / 2)));

      let anyExists = false;
      let anyKhoanExists = false;
      const chosenRows: RawChunkDbRow[] = [];
      const availableKhoanSet = new Set<string>();
      const availableDiemSet = new Set<string>();

      for (const [, docRows] of byDoc) {
        for (const r of docRows) {
          const ct = r.cau_truc ?? {};
          for (const k of Object.keys(ct)) {
            availableKhoanSet.add(k);
            if (parsedRef.khoan && k.toLowerCase() === parsedRef.khoan.toLowerCase()) {
              for (const d of ct[k] ?? []) {
                availableDiemSet.add(d);
              }
            }
          }
        }

        const matchingClaimChunks = docRows.filter((r) =>
          validateClaim({ cau_truc: r.cau_truc ?? {} }, parsedRef.khoan, parsedRef.diem)
        );
        if (parsedRef.khoan) {
          if (docRows.some((r) => validateClaim({ cau_truc: r.cau_truc ?? {} }, parsedRef.khoan))) {
            anyKhoanExists = true;
          }
        }
        if (matchingClaimChunks.length > 0) {
          anyExists = true;
          if (!parsedRef.khoan && !parsedRef.diem && matchingClaimChunks.length > 1) {
            // Điều đã tách thành nhiều chunk Khoản/Điểm: lấy tối đa maxDirectPerSplitArticle chunk đầu (giữ chỗ cho hybrid)
            chosenRows.push(...matchingClaimChunks.slice(0, maxDirectPerSplitArticle));
          } else {
            // Nếu có chunk cấp chi tiết khớp chính xác (diem > khoan > dieu), ưu tiên nó
            const exactDiem = parsedRef.diem
              ? matchingClaimChunks.find((r) => r.level === 'diem' && r.diem?.toLowerCase() === parsedRef.diem)
              : undefined;
            const exactKhoan = parsedRef.khoan
              ? matchingClaimChunks.find((r) => r.level === 'khoan' && r.khoan_so?.toLowerCase() === parsedRef.khoan)
              : undefined;
            if (exactDiem) chosenRows.push(exactDiem);
            else if (exactKhoan) chosenRows.push(exactKhoan);
            else chosenRows.push(matchingClaimChunks[0]);
          }
        } else {
          // Điều có nhưng Khoản/Điểm không có -> VẪN trả chunk đại diện!
          // Nếu Khoản có tồn tại (chỉ thiếu Điểm), ưu tiên trả đúng chunk của Khoản đó thay vì Khoản 1.
          const matchingKhoanRow = parsedRef.khoan
            ? docRows.find((r) => validateClaim({ cau_truc: r.cau_truc ?? {} }, parsedRef.khoan))
            : undefined;
          const dieuChunk = matchingKhoanRow ?? docRows.find((r) => r.level === 'dieu') ?? docRows[0];
          chosenRows.push(dieuChunk);
        }
      }

      if (!parsedRef.matchedDoc && byDoc.size === 1) {
        directBase.so_hieu = chosenRows[0].so_hieu;
        if (chosenRows[0].ten_van_ban) directBase.ten_van_ban = chosenRows[0].ten_van_ban;
        if (chosenRows[0].ten_ngan !== undefined) directBase.ten_ngan = chosenRows[0].ten_ngan;
      }

      const availableKhoan = Array.from(availableKhoanSet);
      const availableDiem = Array.from(availableDiemSet);

      if (anyExists) {
        directResult = { ...directBase, exists: true };
      } else {
        let reason: DirectMissReason = 'khoan_khong_ton_tai';
        if (parsedRef.khoan && !anyKhoanExists) {
          reason = 'khoan_khong_ton_tai';
        } else if (parsedRef.diem) {
          reason = 'diem_khong_ton_tai';
        }
        directResult = {
          ...directBase,
          exists: false,
          reason,
          available_khoan: availableKhoan,
          ...(reason === 'diem_khong_ton_tai' ? { available_diem: availableDiem } : {}),
        };
      }

      const hasDocNameMatch = Boolean(parsedRef.matchedDoc);
      for (const r of chosenRows) {
        directRows.push({ row: r, hasDocNameMatch });
      }
    }
  }
  const directMs = Date.now() - tDirect0;

  // --- Bước 2: Tìm kiếm Vector (top 30 theo cosine) ---
  const tEmbed0 = Date.now();
  const queryVec = await opts.embedder.embedQuery(question);
  const embedQueryMs = Date.now() - tEmbed0;
  const vecLiteral = formatPgVector(queryVec, opts.embedder.dim);

  const tVec0 = Date.now();
  const vectorRes = await opts.pool.query<RawChunkDbRow>(
    `SELECT c.id AS chunk_id, c.chunk_key, c.document_id, d.so_hieu, d.ten_van_ban, d.ten_ngan,
            c.heading_path, c.level, c.dieu_so, c.dieu_ten, c.khoan_so, c.diem,
            c.content, c.embed_text, c.token_count, c.flags, c.cau_truc, c.position,
            (1 - (c.embedding <=> $1::vector))::float AS score
       FROM legal_chunks c
       JOIN legal_documents d ON d.id = c.document_id
      WHERE ${devFilterSql}
        AND c.embedding IS NOT NULL
      ORDER BY c.embedding <=> $1::vector ASC, c.position ASC
      LIMIT $2`,
    [vecLiteral, CANDIDATE_LIMIT]
  );
  const vectorMs = Date.now() - tVec0;
  const vectorRows = vectorRes.rows;

  const maxCosine =
    vectorRows.length > 0
      ? Number(Math.max(...vectorRows.map((r) => Number(r.score ?? 0))).toFixed(6))
      : 0;

  // --- Bước 3: Tìm kiếm FTS (tự tách từ + stopword + lọc DF cao + OR ts_rank_cd, top 30) ---
  const tFts0 = Date.now();
  const tokenized = tokenizeForFts(question);
  const dfStats =
    opts.dfStatsOverride ??
    (await getDocumentFrequencyStats(opts.pool, allowDevOnly, dfTtlMs));
  const { ftsTokensUsed, droppedHighDf, keptLowestDfFallback } = filterTokensByDocumentFrequency(
    tokenized.keptTokens,
    dfStats,
    maxDf
  );
  const ftsQuery = buildOrTsQuery(ftsTokensUsed);

  let ftsRows: RawChunkDbRow[] = [];
  if (ftsQuery) {
    const ftsRes = await opts.pool.query<RawChunkDbRow>(
      `SELECT c.id AS chunk_id, c.chunk_key, c.document_id, d.so_hieu, d.ten_van_ban, d.ten_ngan,
              c.heading_path, c.level, c.dieu_so, c.dieu_ten, c.khoan_so, c.diem,
              c.content, c.embed_text, c.token_count, c.flags, c.cau_truc, c.position,
              ts_rank_cd(c.tsv, to_tsquery('simple', $1), $3::int)::float AS score
         FROM legal_chunks c
         JOIN legal_documents d ON d.id = c.document_id
        WHERE ${devFilterSql}
          AND c.tsv @@ to_tsquery('simple', $1)
        ORDER BY score DESC, c.position ASC
        LIMIT $2`,
      [ftsQuery, CANDIDATE_LIMIT, ftsRankNorm]
    );
    ftsRows = ftsRes.rows;
  }
  const ftsMs = Date.now() - tFts0;
  const ftsHitTokens = countMatchedFtsTokensInRows(ftsTokensUsed, ftsRows);

  // --- Bước 4: Gộp RRF (k=60), lấy top LEGAL_TOP_K, đưa direct lên đầu (khử trùng) ---
  interface CandidateEntry {
    row: RawChunkDbRow;
    vectorScore?: number;
    ftsScore?: number;
    vectorRank?: number;
    ftsRank?: number;
    rrf: number;
    isDirect: boolean;
    directHasDocName: boolean;
  }

  const hybridMap = new Map<string, CandidateEntry>();

  vectorRows.forEach((row, idx) => {
    const rank = idx + 1;
    const vScore = Number(row.score ?? 0);
    hybridMap.set(row.chunk_key, {
      row,
      vectorScore: Number(vScore.toFixed(6)),
      vectorRank: rank,
      rrf: 1 / (rrfK + rank),
      isDirect: false,
      directHasDocName: false,
    });
  });

  ftsRows.forEach((row, idx) => {
    const rank = idx + 1;
    const fScore = Number(row.score ?? 0);
    const existing = hybridMap.get(row.chunk_key);
    if (existing) {
      existing.ftsScore = Number(fScore.toFixed(6));
      existing.ftsRank = rank;
      existing.rrf += 1 / (rrfK + rank);
    } else {
      hybridMap.set(row.chunk_key, {
        row,
        ftsScore: Number(fScore.toFixed(6)),
        ftsRank: rank,
        rrf: 1 / (rrfK + rank),
        isDirect: false,
        directHasDocName: false,
      });
    }
  });

  const sortedHybrid = Array.from(hybridMap.values()).sort((a, b) => {
    if (b.rrf !== a.rrf) return b.rrf - a.rrf;
    const bv = b.vectorScore ?? -1;
    const av = a.vectorScore ?? -1;
    if (bv !== av) return bv - av;
    const bf = b.ftsScore ?? -1;
    const af = a.ftsScore ?? -1;
    if (bf !== af) return bf - af;
    return a.row.position - b.row.position;
  });

  const topHybrid = sortedHybrid.slice(0, topK);

  // Gắn direct lên đầu và khử trùng theo chunk_key
  const directKeySet = new Set<string>();
  const directEntries: CandidateEntry[] = [];
  // Xếp direct có tên văn bản lên trước direct không có tên văn bản
  const sortedDirectRaw = [...directRows].sort((a, b) => {
    if (a.hasDocNameMatch !== b.hasDocNameMatch) return a.hasDocNameMatch ? -1 : 1;
    return a.row.position - b.row.position;
  });

  for (const { row, hasDocNameMatch } of sortedDirectRaw) {
    if (directKeySet.has(row.chunk_key)) continue;
    directKeySet.add(row.chunk_key);
    const fromHybrid = hybridMap.get(row.chunk_key);
    directEntries.push({
      row,
      vectorScore: fromHybrid?.vectorScore,
      ftsScore: fromHybrid?.ftsScore,
      vectorRank: fromHybrid?.vectorRank,
      ftsRank: fromHybrid?.ftsRank,
      rrf: fromHybrid?.rrf ?? 0,
      isDirect: true,
      directHasDocName: hasDocNameMatch,
    });
  }

  const mergedEntries: CandidateEntry[] = [
    ...directEntries,
    ...topHybrid.filter((e) => !directKeySet.has(e.row.chunk_key)),
  ];

  // --- Bước 5: Mở rộng ngữ cảnh, đẩy chu_thich_cap_chuong xuống cuối, cắt theo trần 6 chunk / 4000 token ---
  const toOutputChunk = (e: CandidateEntry): RetrievedLegalChunk => {
    const content = expandChunkContent(e.row);
    const flags = Array.isArray(e.row.flags) ? e.row.flags : [];
    const cauTruc = (e.row.cau_truc ?? {}) as CauTrucMap;
    const scores: RetrievedChunkScores = {
      ...(e.vectorScore !== undefined ? { vector: e.vectorScore } : {}),
      ...(e.ftsScore !== undefined ? { fts: e.ftsScore } : {}),
      rrf: Number(e.rrf.toFixed(6)),
      ...(e.isDirect ? { direct: 1 } : {}),
    };
    const docInfo = visibleDocs.find((d) => d.id === Number(e.row.document_id));
    const resolvedTenVanBan = e.row.ten_van_ban ?? docInfo?.ten_van_ban;
    const resolvedTenNgan = e.row.ten_ngan !== undefined ? e.row.ten_ngan : docInfo?.ten_ngan ?? null;
    const out: RetrievedLegalChunk = {
      ...(e.row.chunk_id !== undefined ? { chunk_id: Number(e.row.chunk_id) } : {}),
      chunk_key: e.row.chunk_key,
      so_hieu: e.row.so_hieu,
      ...(resolvedTenVanBan ? { ten_van_ban: resolvedTenVanBan } : {}),
      ...(resolvedTenNgan !== undefined ? { ten_ngan: resolvedTenNgan } : {}),
      ...(e.row.dieu_so !== undefined ? { dieu_so: e.row.dieu_so } : {}),
      heading_path: e.row.heading_path,
      level: e.row.level,
      content,
      flags,
      cau_truc: cauTruc,
      token_count: Number(e.row.token_count ?? 0),
      scores,
      source: e.isDirect ? 'direct' : 'hybrid',
    };
    if (opts.explain) {
      out.explain = {
        ...(e.vectorRank !== undefined ? { vectorRank: e.vectorRank } : {}),
        ...(e.ftsRank !== undefined ? { ftsRank: e.ftsRank } : {}),
      };
    }
    return out;
  };

  const allMapped = mergedEntries.map(toOutputChunk);
  // Chunk can_cu có flag chu_thich_cap_chuong luôn xếp sau cùng
  const prioritized = [
    ...allMapped.filter((c) => !isChapterFootnoteChunk(c)),
    ...allMapped.filter((c) => isChapterFootnoteChunk(c)),
  ];

  const selected: RetrievedLegalChunk[] = [];
  let tokenSum = 0;
  for (const ch of prioritized) {
    if (selected.length >= maxChunks) break;
    const chTok = Math.max(0, ch.token_count);
    if (selected.length > 0 && tokenSum + chTok > maxContextTokens) {
      continue;
    }
    selected.push(ch);
    tokenSum += chTok;
  }

  // --- Bước 6: Trạng thái tham chiếu & tín hiệu độ tin cậy (3 mức: low / medium / high) ---
  let status: RetrieveStatus;
  let confidence: RetrieveConfidence;
  if (directResult.matched && !directResult.exists) {
    status = 'reference_not_found';
    confidence = 'low';
  } else {
    status = 'ok';
    if (directResult.matched && directResult.exists) {
      confidence = 'high';
    } else if (maxCosine < minCosine) {
      confidence = 'low';
    } else if (maxCosine < highCosine) {
      confidence = 'medium';
    } else {
      confidence = 'high';
    }
  }

  const result: RetrieveLegalResult = {
    chunks: selected,
    direct: directResult,
    signals: {
      maxCosine,
      ftsHitTokens,
      ftsTokensUsed,
      status,
      confidence,
    },
    availableDocs: visibleDocs.map((d) => ({
      so_hieu: d.so_hieu,
      ten_van_ban: d.ten_van_ban,
      ten_ngan: d.ten_ngan,
    })),
  };

  if (opts.explain) {
    result.explain = {
      rawTokens: tokenized.rawTokens,
      droppedStopwords: tokenized.droppedStopwords,
      droppedHighDf,
      keptLowestDfFallback,
      ftsQuery,
      ftsRankNorm,
      totalChunksInScope: dfStats.totalChunks,
      latencyMs: {
        total: Date.now() - tStart,
        direct: directMs,
        embedQuery: embedQueryMs,
        vector: vectorMs,
        fts: ftsMs,
      },
    };
  }

  return result;
}
