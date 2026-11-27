import crypto from 'node:crypto';

/**
 * Hằng số số chiều vector mặc định cho bảng legal_chunks.embedding (vector(768)).
 * Đọc từ biến môi trường LEGAL_EMBED_DIM nếu có, mặc định 768.
 */
export const DEFAULT_LEGAL_EMBED_DIM = 768;

export function parseLegalEmbedDim(raw?: string): number {
  if (!raw || !raw.trim()) return DEFAULT_LEGAL_EMBED_DIM;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`LEGAL_EMBED_DIM không hợp lệ: "${raw}" (phải là số nguyên dương)`);
  }
  return n;
}

export const LEGAL_EMBED_DIM = parseLegalEmbedDim(process.env.LEGAL_EMBED_DIM);

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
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
  batchSize?: number;
  rpm?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  baseUrl?: string;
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

/**
 * Gemini API Embedder (REST v1beta — đối chiếu tài liệu chính thức ai.google.dev):
 * - Batch tài liệu: POST /v1beta/models/{model}:batchEmbedContents (taskType=RETRIEVAL_DOCUMENT)
 * - Truy vấn đơn:   POST /v1beta/models/{model}:embedContent       (taskType=RETRIEVAL_QUERY)
 * - Xác thực qua header `x-goog-api-key`, tham số `outputDimensionality` (MRL).
 * - Chuẩn hóa L2 khi outputDimensionality < 3072; hỗ trợ batch, rate limit (RPM), retry backoff.
 */
export class GeminiEmbedder implements Embedder {
  public readonly model: string;
  public readonly dim: number;

  private readonly apiKey: string;
  private readonly modelResource: string;
  private readonly batchSize: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly baseUrl: string;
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

    this.apiKey = apiKey;
    this.model = shortName;
    this.modelResource = resourceName;
    this.dim = dim;
    this.batchSize = Math.max(1, Math.min(GEMINI_MAX_BATCH_SIZE, opts.batchSize ?? 50));
    const rpm = opts.rpm ?? 60;
    this.minIntervalMs = rpm > 0 ? Math.ceil(60_000 / rpm) : 0;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 4);
    this.baseDelayMs = Math.max(10, opts.baseDelayMs ?? 500);
    this.baseUrl = (opts.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.sleepImpl = opts.sleepImpl ?? defaultSleep;
  }

  private async throttle(): Promise<void> {
    if (this.minIntervalMs <= 0 || this.lastRequestAt === 0) {
      this.lastRequestAt = Date.now();
      return;
    }
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < this.minIntervalMs) {
      await this.sleepImpl(this.minIntervalMs - elapsed);
    }
    this.lastRequestAt = Date.now();
  }

  private async postJson<T>(url: string, body: unknown): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.throttle();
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
          const backoffMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.ceil(retryAfterSec * 1000)
            : this.baseDelayMs * Math.pow(2, attempt);
          await this.sleepImpl(backoffMs);
          continue;
        }
        throw new Error(`Gemini Embeddings API lỗi HTTP ${res.status}: ${errText.slice(0, 400)}`);
      } catch (err) {
        lastError = err;
        // Không retry lại lỗi HTTP non-retryable do chính nhánh trên ném ra
        if (err instanceof Error && err.message.startsWith('Gemini Embeddings API lỗi HTTP ')) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          await this.sleepImpl(this.baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Gemini Embeddings API thất bại sau nhiều lần thử');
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

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const results: number[][] = [];
    const url = `${this.baseUrl}/v1beta/${this.modelResource}:batchEmbedContents`;

    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const payload = {
        requests: batch.map((text) => ({
          model: this.modelResource,
          content: { parts: [{ text }] },
          taskType: 'RETRIEVAL_DOCUMENT',
          outputDimensionality: this.dim,
        })),
      };
      const data = await this.postJson<GeminiBatchEmbedResponse>(url, payload);
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== batch.length) {
        throw new Error(
          `Gemini batchEmbedContents trả ${data.embeddings?.length ?? 0} vector, kỳ vọng ${batch.length}`
        );
      }
      for (let i = 0; i < data.embeddings.length; i++) {
        results.push(this.finalizeVector(data.embeddings[i]?.values, `batch[${start + i}]`));
      }
    }
    return results;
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
  const batchSizeRaw = env.LEGAL_EMBED_BATCH_SIZE ? Number.parseInt(env.LEGAL_EMBED_BATCH_SIZE, 10) : 50;
  const rpmRaw = env.LEGAL_EMBED_RPM ? Number.parseInt(env.LEGAL_EMBED_RPM, 10) : 60;
  return new GeminiEmbedder({
    apiKey,
    model,
    dim,
    batchSize: Number.isFinite(batchSizeRaw) && batchSizeRaw > 0 ? batchSizeRaw : 50,
    rpm: Number.isFinite(rpmRaw) && rpmRaw > 0 ? rpmRaw : 60,
  });
}

/**
 * Embedder giả tất định (deterministic) dùng cho unit test hoặc chạy thử cục bộ khi không có GEMINI_API_KEY.
 * Sinh vector đơn vị chiều `dim` từ SHA-256 của chuỗi đầu vào.
 */
export class DeterministicFakeEmbedder implements Embedder {
  public readonly model: string;
  public readonly dim: number;
  public documentCalls = 0;
  public queryCalls = 0;

  constructor(dim: number = LEGAL_EMBED_DIM, model = 'fake-deterministic-v1') {
    this.dim = dim;
    this.model = model;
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

  async embedDocuments(texts: string[]): Promise<number[][]> {
    this.documentCalls += 1;
    return texts.map((t) => this.hashVector('doc', t));
  }

  async embedQuery(text: string): Promise<number[]> {
    this.queryCalls += 1;
    return this.hashVector('query', text);
  }
}
