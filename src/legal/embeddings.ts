import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Hằng số số chiều vector mặc định cho bảng legal_chunks.embedding (vector(768)).
 * Đọc từ biến môi trường LEGAL_EMBED_DIM nếu có, mặc định 768.
 */
export const DEFAULT_LEGAL_EMBED_DIM = 768;

/**
 * Giới hạn token đầu vào tối đa mặc định cho `gemini-embedding-001`
 * (inputTokenLimit chính thức = 2048, trừ 8 token overhead nội bộ theo khuyến nghị Google -> 2040).
 * Đọc từ LEGAL_EMBED_MAX_TOKENS nếu có.
 */
export const DEFAULT_LEGAL_EMBED_MAX_TOKENS = 2040;

export function parseLegalEmbedDim(raw?: string): number {
  if (!raw || !raw.trim()) return DEFAULT_LEGAL_EMBED_DIM;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`LEGAL_EMBED_DIM không hợp lệ: "${raw}" (phải là số nguyên dương)`);
  }
  return n;
}

export function parseLegalEmbedMaxTokens(raw?: string): number {
  if (!raw || !raw.trim()) return DEFAULT_LEGAL_EMBED_MAX_TOKENS;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`LEGAL_EMBED_MAX_TOKENS không hợp lệ: "${raw}" (phải là số nguyên dương)`);
  }
  return n;
}

export const LEGAL_EMBED_DIM = parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM);
export const LEGAL_EMBED_MAX_TOKENS = parseLegalEmbedMaxTokens(process.env.LEGAL_EMBED_MAX_TOKENS);

/** Lỗi rõ ràng khi có chunk vượt quá giới hạn token đầu vào của model embedding (không cắt ngầm, không bỏ qua). */
export class ChunkTokenLimitError extends Error {
  public readonly chunkKey: string;
  public readonly tokenCount: number;
  public readonly maxTokens: number;

  constructor(chunkKey: string, tokenCount: number, maxTokens: number, extra?: string) {
    const base =
      `Chunk "${chunkKey}" vượt giới hạn token khi embed: ${tokenCount} token > giới hạn ${maxTokens} token` +
      (extra ? ` (${extra})` : '') +
      '. Không cắt ngầm và không tự bỏ qua.';
    super(base);
    this.name = 'ChunkTokenLimitError';
    this.chunkKey = chunkKey;
    this.tokenCount = tokenCount;
    this.maxTokens = maxTokens;
  }
}

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  readonly maxTokens: number;
  /** Đếm số token thật bằng API chính thức của model (hoặc ước lượng + biên an toàn nếu model không hỗ trợ). */
  countTokens(texts: string[]): Promise<number[]>;
  /**
   * Tạo embedding cho danh sách chunk văn bản.
   * Phải ném `ChunkTokenLimitError` nếu bất kỳ chunk nào vượt `maxTokens`.
   */
  embedDocuments(
    texts: string[],
    chunkKeys?: string[],
    knownTokenCounts?: number[]
  ): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export interface Queryable {
  query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/**
 * Chuẩn hóa L2 về vector đơn vị (được khuyến nghị bởi tài liệu Gemini API khi dùng
 * MRL outputDimensionality < 3072 với cosine similarity).
 */
export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Embedding vector chứa giá trị không hợp lệ tại chỉ số ${i}: ${v}`);
    }
    sumSq += v * v;
  }
  if (sumSq === 0) return vec.slice();
  const norm = Math.sqrt(sumSq);
  return vec.map((v) => v / norm);
}

/**
 * Chuyển mảng số sang chuỗi literal cho cột pgvector: "[0.123,-0.456,...]".
 */
export function formatPgVector(vec: number[], expectedDim?: number): string {
  if (expectedDim !== undefined && vec.length !== expectedDim) {
    throw new Error(`Số chiều vector không khớp: nhận ${vec.length}, kỳ vọng ${expectedDim}`);
  }
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) {
      throw new Error(`Giá trị vector không hợp lệ tại chỉ số ${i}`);
    }
  }
  return `[${vec.join(',')}]`;
}

/**
 * Kiểm tra lúc khởi động: số chiều của cột legal_chunks.embedding trong PostgreSQL
 * phải khớp chính xác với expectedDim (LEGAL_EMBED_DIM / embedder.dim).
 */
export async function assertEmbeddingColumnDimMatches(
  db: Queryable,
  expectedDim: number
): Promise<number> {
  const res = await db.query<{ col_type: string }>(
    `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'legal_chunks'
        AND a.attname = 'embedding'
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND n.nspname = current_schema()
      LIMIT 1`
  );
  if (res.rows.length === 0) {
    throw new Error(
      'Không tìm thấy cột legal_chunks.embedding trong schema hiện tại. Hãy chạy `npm run migrate` trước.'
    );
  }
  const colType = res.rows[0].col_type;
  const m = /^vector\((\d+)\)$/i.exec(colType.trim());
  if (!m) {
    throw new Error(`Kiểu cột legal_chunks.embedding không hợp lệ: "${colType}" (kỳ vọng vector(N))`);
  }
  const dbDim = Number.parseInt(m[1], 10);
  if (dbDim !== expectedDim) {
    throw new Error(
      `Lệch số chiều vector khi khởi động: cột DB legal_chunks.embedding là vector(${dbDim}) ` +
        `nhưng LEGAL_EMBED_DIM / embedder.dim là ${expectedDim}.`
    );
  }
  return dbDim;
}

export interface GeminiEmbedderOptions {
  apiKey: string;
  model: string;
  dim?: number;
  maxTokens?: number;
  batchSize?: number;
  rpm?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  baseUrl?: string;
  cacheDir?: string | null;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface GeminiBatchEmbedResponse {
  embeddings?: Array<{ values?: number[] }>;
  error?: { code?: number; message?: string; status?: string };
}

interface GeminiSingleEmbedResponse {
  embedding?: { values?: number[] };
  error?: { code?: number; message?: string; status?: string };
}

interface GeminiCountTokensResponse {
  totalTokens?: number;
  error?: { code?: number; message?: string; status?: string };
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const GEMINI_MAX_BATCH_SIZE = 100;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeModelId(raw: string): { shortName: string; resourceName: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('LEGAL_EMBED_MODEL không được để trống');
  }
  const shortName = trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
  return { shortName, resourceName: `models/${shortName}` };
}

/** Ước lượng token dự phòng (+15% biên an toàn) chỉ dùng khi endpoint :countTokens không hỗ trợ model. */
function estimateTokensWithSafetyMargin(text: string): number {
  if (!text) return 0;
  return Math.ceil((text.length / 3.5) * 1.15);
}

/**
 * Gemini API Embedder (REST v1beta — đối chiếu tài liệu chính thức ai.google.dev):
 * - Đếm token:      POST /v1beta/models/{model}:countTokens        ({ contents: [{ parts: [{ text }] }] })
 * - Batch tài liệu: POST /v1beta/models/{model}:batchEmbedContents (taskType=RETRIEVAL_DOCUMENT)
 * - Truy vấn đơn:   POST /v1beta/models/{model}:embedContent       (taskType=RETRIEVAL_QUERY)
 * - Xác thực qua header `x-goog-api-key`, tham số `outputDimensionality` (MRL).
 * - Chuẩn hóa L2 khi outputDimensionality < 3072; hỗ trợ batch, rate limit (RPM), retry backoff.
 */
export class GeminiEmbedder implements Embedder {
  public readonly model: string;
  public readonly dim: number;
  public readonly maxTokens: number;
  /** False nếu API trả về 404/không hỗ trợ `:countTokens` cho model hiện tại (đã fallback ước lượng + biên an toàn). */
  public countTokensSupported = true;
  public countTokensFallbackReason: string | null = null;
  /** Thống kê lần gọi embedDocuments gần nhất (hits/misses cache đĩa tạm theo hash nội dung). */
  public lastEmbedCacheStats: { hits: number; misses: number; cacheDir: string | null } = {
    hits: 0,
    misses: 0,
    cacheDir: null,
  };

  private readonly apiKey: string;
  private readonly modelResource: string;
  private readonly batchSize: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly baseUrl: string;
  private readonly cacheDir: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private lastRequestAt = 0;

  constructor(opts: GeminiEmbedderOptions) {
    const apiKey = opts.apiKey?.trim();
    if (!apiKey) {
      throw new Error('Thiếu GEMINI_API_KEY để khởi tạo GeminiEmbedder');
    }
    const { shortName, resourceName } = normalizeModelId(opts.model);
    const dim = opts.dim ?? LEGAL_EMBED_DIM;
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error(`dim không hợp lệ: ${dim}`);
    }
    const maxTokens = opts.maxTokens ?? LEGAL_EMBED_MAX_TOKENS;
    if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new Error(`maxTokens không hợp lệ: ${maxTokens}`);
    }

    this.apiKey = apiKey;
    this.model = shortName;
    this.modelResource = resourceName;
    this.dim = dim;
    this.maxTokens = maxTokens;
    this.batchSize = Math.max(1, Math.min(GEMINI_MAX_BATCH_SIZE, opts.batchSize ?? 50));
    const rpm = opts.rpm ?? 60;
    this.minIntervalMs = rpm > 0 ? Math.ceil(60_000 / rpm) : 0;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 4);
    this.baseDelayMs = Math.max(10, opts.baseDelayMs ?? 500);
    this.baseUrl = (opts.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    this.cacheDir = opts.cacheDir ? path.resolve(opts.cacheDir) : null;
    this.lastEmbedCacheStats = { hits: 0, misses: 0, cacheDir: this.cacheDir };
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.sleepImpl = opts.sleepImpl ?? defaultSleep;
  }

  private buildDocumentCacheKey(text: string): string {
    return crypto
      .createHash('sha256')
      .update(`${this.model}\0${this.dim}\0RETRIEVAL_DOCUMENT\0${text}`, 'utf8')
      .digest('hex');
  }

  private readCachedVector(hash: string): number[] | null {
    if (!this.cacheDir) return null;
    const filePath = path.join(this.cacheDir, `${hash}.json`);
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (
        Array.isArray(parsed) &&
        parsed.length === this.dim &&
        parsed.every((v) => typeof v === 'number' && Number.isFinite(v))
      ) {
        return parsed;
      }
    } catch {
      // Bỏ qua file cache hỏng và tính lại từ API
    }
    return null;
  }

  private writeCachedVector(hash: string, vector: number[]): void {
    if (!this.cacheDir) return;
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(path.join(this.cacheDir, `${hash}.json`), JSON.stringify(vector), 'utf8');
    } catch {
      // Cache chỉ mang tính hỗ trợ; không làm hỏng tiến trình nạp nếu lỗi ghi đĩa
    }
  }

  private async throttle(overrideMinIntervalMs?: number): Promise<void> {
    const interval = overrideMinIntervalMs ?? this.minIntervalMs;
    if (interval <= 0 || this.lastRequestAt === 0) {
      this.lastRequestAt = Date.now();
      return;
    }
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < interval) {
      await this.sleepImpl(interval - elapsed);
    }
    this.lastRequestAt = Date.now();
  }

  private async postJson<T>(
    url: string,
    body: unknown,
    opts: { throttleIntervalMs?: number } = {}
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.throttle(opts.throttleIntervalMs);
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey,
          },
          body: JSON.stringify(body),
        });

        if (res.ok) {
          return (await res.json()) as T;
        }

        const errText = await res.text().catch(() => '');
        if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < this.maxRetries) {
          const retryAfterHeader = res.headers?.get?.('retry-after');
          const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN;
          const backoffMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.ceil(retryAfterSec * 1000)
              : this.baseDelayMs * Math.pow(2, attempt);
          await this.sleepImpl(backoffMs);
          continue;
        }
        const httpErr = new Error(
          `Gemini API lỗi HTTP ${res.status}: ${errText.slice(0, 400)}`
        ) as Error & { httpStatus?: number; responseBody?: string };
        httpErr.httpStatus = res.status;
        httpErr.responseBody = errText;
        throw httpErr;
      } catch (err) {
        lastError = err;
        if (err instanceof Error && 'httpStatus' in err) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          await this.sleepImpl(this.baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Gemini API thất bại sau nhiều lần thử');
  }

  /**
   * Đếm số token thật bằng endpoint chính thức `POST /v1beta/models/{model}:countTokens`.
   * Nếu model/endpoint trả 404 hoặc không hỗ trợ countTokens: đánh dấu `countTokensSupported = false`
   * và rơi về ước lượng + 15% biên an toàn.
   */
  async countTokens(texts: string[]): Promise<number[]> {
    if (texts.length === 0) return [];
    if (!this.countTokensSupported) {
      return texts.map((t) => estimateTokensWithSafetyMargin(t));
    }

    const url = `${this.baseUrl}/v1beta/${this.modelResource}:countTokens`;
    const counts: number[] = [];
    // countTokens miễn phí và có hạn mức RPM cao hơn embed; vẫn giữ nhịp nhẹ (tối đa ~20 req/s) để tránh spike
    const countInterval = Math.min(this.minIntervalMs, 50);

    for (let i = 0; i < texts.length; i++) {
      const text = texts[i];
      try {
        const data = await this.postJson<GeminiCountTokensResponse>(
          url,
          { contents: [{ parts: [{ text }] }] },
          { throttleIntervalMs: countInterval }
        );
        if (typeof data.totalTokens !== 'number' || !Number.isFinite(data.totalTokens)) {
          throw new Error(`Gemini countTokens trả dữ liệu không hợp lệ tại chỉ số ${i}`);
        }
        counts.push(data.totalTokens);
      } catch (err) {
        const httpErr = err as Error & { httpStatus?: number; responseBody?: string };
        const bodyLower = (httpErr.responseBody ?? httpErr.message ?? '').toLowerCase();
        const isUnsupported =
          httpErr.httpStatus === 404 ||
          bodyLower.includes('not supported for counttokens') ||
          bodyLower.includes('does not support counttokens');
        if (isUnsupported) {
          this.countTokensSupported = false;
          this.countTokensFallbackReason =
            `Model "${this.model}" không hỗ trợ endpoint :countTokens (HTTP ${httpErr.httpStatus ?? 'N/A'}); ` +
            'chuyển sang ước lượng chars/3.5 kèm biên an toàn +15%.';
          for (let j = i; j < texts.length; j++) {
            counts.push(estimateTokensWithSafetyMargin(texts[j]));
          }
          return counts;
        }
        throw err;
      }
    }
    return counts;
  }

  private finalizeVector(values: number[] | undefined, idxLabel: string): number[] {
    if (!Array.isArray(values) || values.length !== this.dim) {
      throw new Error(
        `Gemini Embeddings API trả số chiều không khớp tại ${idxLabel}: ` +
          `nhận ${Array.isArray(values) ? values.length : 'invalid'}, kỳ vọng ${this.dim}`
      );
    }
    return this.dim < 3072 ? l2Normalize(values) : values.slice();
  }

  async embedDocuments(
    texts: string[],
    chunkKeys?: string[],
    knownTokenCounts?: number[]
  ): Promise<number[][]> {
    if (texts.length === 0) return [];

    // Kiểm tra bắt buộc độ dài token TRƯỚC khi gọi batchEmbedContents (không cắt ngầm, không bỏ qua)
    const tokenCounts =
      knownTokenCounts && knownTokenCounts.length === texts.length
        ? knownTokenCounts
        : await this.countTokens(texts);
    for (let i = 0; i < tokenCounts.length; i++) {
      if (tokenCounts[i] > this.maxTokens) {
        const key = chunkKeys?.[i] ?? `chunk[${i}]`;
        throw new ChunkTokenLimitError(key, tokenCounts[i], this.maxTokens);
      }
    }

    const results: Array<number[] | undefined> = new Array(texts.length);
    const hashes: Array<string | null> = new Array(texts.length).fill(null);
    const missingIndices: number[] = [];
    let hits = 0;

    if (this.cacheDir) {
      for (let i = 0; i < texts.length; i++) {
        const hash = this.buildDocumentCacheKey(texts[i]);
        hashes[i] = hash;
        const cached = this.readCachedVector(hash);
        if (cached) {
          results[i] = cached;
          hits++;
        } else {
          missingIndices.push(i);
        }
      }
    } else {
      for (let i = 0; i < texts.length; i++) {
        missingIndices.push(i);
      }
    }

    this.lastEmbedCacheStats = {
      hits,
      misses: missingIndices.length,
      cacheDir: this.cacheDir,
    };

    if (missingIndices.length === 0) {
      return results as number[][];
    }

    const url = `${this.baseUrl}/v1beta/${this.modelResource}:batchEmbedContents`;

    for (let start = 0; start < missingIndices.length; start += this.batchSize) {
      const batchIndices = missingIndices.slice(start, start + this.batchSize);
      const payload = {
        requests: batchIndices.map((idx) => ({
          model: this.modelResource,
          content: { parts: [{ text: texts[idx] }] },
          taskType: 'RETRIEVAL_DOCUMENT',
          outputDimensionality: this.dim,
        })),
      };
      const data = await this.postJson<GeminiBatchEmbedResponse>(url, payload);
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== batchIndices.length) {
        throw new Error(
          `Gemini batchEmbedContents trả ${data.embeddings?.length ?? 0} vector, kỳ vọng ${batchIndices.length}`
        );
      }
      for (let i = 0; i < data.embeddings.length; i++) {
        const textIdx = batchIndices[i];
        const vec = this.finalizeVector(data.embeddings[i]?.values, `batch[${textIdx}]`);
        results[textIdx] = vec;
        const hash = hashes[textIdx];
        if (hash) {
          this.writeCachedVector(hash, vec);
        }
      }
    }
    return results as number[][];
  }

  async embedQuery(text: string): Promise<number[]> {
    const url = `${this.baseUrl}/v1beta/${this.modelResource}:embedContent`;
    const payload = {
      model: this.modelResource,
      content: { parts: [{ text }] },
      taskType: 'RETRIEVAL_QUERY',
      outputDimensionality: this.dim,
    };
    const data = await this.postJson<GeminiSingleEmbedResponse>(url, payload);
    return this.finalizeVector(data.embedding?.values, 'query');
  }
}

export function resolveLegalEmbedCacheDir(raw?: string): string | null {
  if (raw === undefined || raw.trim() === '') {
    return path.resolve(process.cwd(), 'tmp', 'legal-embed-cache');
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'false' || normalized === '0' || normalized === 'none') {
    return null;
  }
  return path.resolve(raw.trim());
}

export function createGeminiEmbedderFromEnv(
  env: NodeJS.ProcessEnv = process.env
): GeminiEmbedder {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Thiếu biến môi trường GEMINI_API_KEY (xem .env.example).');
  }
  const model = env.LEGAL_EMBED_MODEL?.trim();
  if (!model) {
    throw new Error('Thiếu biến môi trường LEGAL_EMBED_MODEL (vd gemini-embedding-001, xem .env.example).');
  }
  const dim = parseLegalEmbedDim(env.LEGAL_EMBED_DIM);
  const maxTokens = parseLegalEmbedMaxTokens(env.LEGAL_EMBED_MAX_TOKENS);
  const batchSizeRaw = env.LEGAL_EMBED_BATCH_SIZE ? Number.parseInt(env.LEGAL_EMBED_BATCH_SIZE, 10) : 50;
  const rpmRaw = env.LEGAL_EMBED_RPM ? Number.parseInt(env.LEGAL_EMBED_RPM, 10) : 60;
  const cacheDir = resolveLegalEmbedCacheDir(env.LEGAL_EMBED_CACHE_DIR);
  return new GeminiEmbedder({
    apiKey,
    model,
    dim,
    maxTokens,
    batchSize: Number.isFinite(batchSizeRaw) && batchSizeRaw > 0 ? batchSizeRaw : 50,
    rpm: Number.isFinite(rpmRaw) && rpmRaw > 0 ? rpmRaw : 60,
    cacheDir,
  });
}

/**
 * Embedder giả tất định (deterministic) dùng cho unit test hoặc chạy thử cục bộ khi không có GEMINI_API_KEY.
 * Sinh vector đơn vị chiều `dim` từ SHA-256 của chuỗi đầu vào và hỗ trợ countTokens + kiểm tra maxTokens.
 */
export class DeterministicFakeEmbedder implements Embedder {
  public readonly model: string;
  public readonly dim: number;
  public readonly maxTokens: number;
  public documentCalls = 0;
  public queryCalls = 0;
  public countTokensCalls = 0;
  private readonly charsPerToken: number;

  constructor(
    dim: number = LEGAL_EMBED_DIM,
    model = 'fake-deterministic-v1',
    maxTokens: number = LEGAL_EMBED_MAX_TOKENS,
    charsPerToken = 3.5
  ) {
    this.dim = dim;
    this.model = model;
    this.maxTokens = maxTokens;
    this.charsPerToken = charsPerToken;
  }

  private hashVector(prefix: string, text: string): number[] {
    const raw: number[] = new Array(this.dim);
    let blockIdx = 0;
    let offset = 0;
    while (offset < this.dim) {
      const digest = crypto
        .createHash('sha256')
        .update(`${prefix}:${blockIdx}:${text}`)
        .digest();
      for (let b = 0; b + 3 < digest.length && offset < this.dim; b += 4) {
        const u32 = digest.readUInt32BE(b);
        raw[offset++] = (u32 / 0xffffffff) * 2 - 1;
      }
      blockIdx++;
    }
    return l2Normalize(raw);
  }

  async countTokens(texts: string[]): Promise<number[]> {
    this.countTokensCalls += 1;
    return texts.map((t) => (t ? Math.ceil(t.length / this.charsPerToken) : 0));
  }

  async embedDocuments(
    texts: string[],
    chunkKeys?: string[],
    knownTokenCounts?: number[]
  ): Promise<number[][]> {
    const tokenCounts =
      knownTokenCounts && knownTokenCounts.length === texts.length
        ? knownTokenCounts
        : await this.countTokens(texts);
    for (let i = 0; i < tokenCounts.length; i++) {
      if (tokenCounts[i] > this.maxTokens) {
        const key = chunkKeys?.[i] ?? `chunk[${i}]`;
        throw new ChunkTokenLimitError(key, tokenCounts[i], this.maxTokens);
      }
    }
    this.documentCalls += 1;
    return texts.map((t) => this.hashVector('doc', t));
  }

  async embedQuery(text: string): Promise<number[]> {
    this.queryCalls += 1;
    return this.hashVector('query', text);
  }
}
