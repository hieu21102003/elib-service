import crypto from 'node:crypto';
import {
  ChunkTokenLimitError,
  DEFAULT_LEGAL_EMBED_DIM,
  DEFAULT_LEGAL_EMBED_MAX_TOKENS,
  formatPgVector,
  GeminiEmbedder,
  parseLegalEmbedDim,
  parseLegalEmbedMaxTokens,
  resolveLegalEmbedCacheDir,
  type Embedder,
  type Queryable
} from '../../legal/embeddings.js';
import { lightNormalizeCode } from '../light-normalize.js';
import { activeStandardChunksConditionSql } from './pipeline-version.js';

export const DEFAULT_STANDARDS_EMBED_MODEL = 'gemini-embedding-001';
export const DEFAULT_STANDARDS_EMBED_DIM = DEFAULT_LEGAL_EMBED_DIM;
export const DEFAULT_STANDARDS_EMBED_MAX_TOKENS = DEFAULT_LEGAL_EMBED_MAX_TOKENS;
/** Giá tham khảo công bố cho `gemini-embedding-001` gói trả phí ($0.15 / 1M input tokens). */
export const GEMINI_EMBED_PAID_USD_PER_1M_TOKENS = 0.15;

export function buildStandardChunkEmbedText(headingPath: string, content: string): string {
  const hp = headingPath.trim();
  const body = content.trim();
  if (!hp) return body;
  if (!body) return hp;
  return `${hp}\n${body}`;
}

/**
 * Ước lượng token có trọng số theo loại ký tự, mirror của
 * `standardmd.t4_chunker.estimate_tokens` (std-b-0.9.0):
 * ceil(1.1 * (alpha/2.2 + digits + symbols + 0.4*whitespace)).
 * Bảng dày chữ số/ký hiệu tokenize nặng hơn văn bản thường nhiều
 * (token thật 2217/2071/2165 so với ước lượng chars/2.2 cũ 2032/1655/1468).
 */
export function estimateStandardEmbedTokens(embedText: string): number {
  let alpha = 0;
  let digits = 0;
  let symbols = 0;
  let whitespace = 0;
  for (const ch of embedText) {
    if (/\p{L}/u.test(ch)) alpha += 1;
    else if (/\p{N}/u.test(ch)) digits += 1;
    else if (/\s/u.test(ch)) whitespace += 1;
    else symbols += 1;
  }
  return Math.ceil(1.1 * (alpha / 2.2 + digits + symbols + 0.4 * whitespace));
}

export function computeEmbedTextSha256(embedText: string): string {
  return crypto.createHash('sha256').update(embedText, 'utf8').digest('hex');
}

/**
 * Chặn gọi Gemini API thật nếu chưa xác nhận rõ project/API key thuộc gói trả phí
 * (điều kiện cứng của người dùng: không bao giờ dùng gói miễn phí cho nội dung tiêu chuẩn).
 */
export function assertPaidTierConfirmed(
  env: NodeJS.ProcessEnv = process.env,
  flagConfirmed = false
): void {
  if (flagConfirmed) return;
  const raw = (env.GEMINI_PAID_TIER_CONFIRMED ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'yes') return;
  throw new Error(
    'Từ chối gọi Gemini API trực tiếp khi chưa xác nhận gói trả phí. ' +
      'Chỉ được dùng API gói trả phí cho nội dung tiêu chuẩn — hãy đặt GEMINI_PAID_TIER_CONFIRMED=true ' +
      'hoặc truyền cờ --confirm-paid-tier sau khi đã xác minh project trả phí trên Google AI Studio/Cloud.'
  );
}

/**
 * Kiểm tra schema migration 014 và khớp số chiều của `standard_chunk_embeddings.embedding`.
 */
export async function assertStandardEmbeddingColumnDimMatches(
  db: Queryable,
  expectedDim: number
): Promise<number> {
  const res = await db.query<{ col_type: string }>(
    `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'standard_chunk_embeddings'
        AND a.attname = 'embedding'
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND n.nspname = current_schema()
      LIMIT 1`
  );
  if (res.rows.length === 0) {
    throw new Error(
      'Không tìm thấy cột standard_chunk_embeddings.embedding. Hãy chạy migration 014 (`npm run migrate`) trước.'
    );
  }
  const colType = res.rows[0].col_type;
  const m = /^vector\((\d+)\)$/i.exec(colType.trim());
  if (!m) {
    throw new Error(`Kiểu cột standard_chunk_embeddings.embedding không hợp lệ: "${colType}"`);
  }
  const dbDim = Number.parseInt(m[1], 10);
  if (dbDim !== expectedDim) {
    throw new Error(
      `Lệch số chiều vector: standard_chunk_embeddings.embedding là vector(${dbDim}) nhưng embedder.dim là ${expectedDim}.`
    );
  }
  return dbDim;
}

export function createStandardsGeminiEmbedderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { confirmPaidTier?: boolean; model?: string; batchSize?: number } = {}
): GeminiEmbedder {
  assertPaidTierConfirmed(env, Boolean(opts.confirmPaidTier));
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Thiếu biến môi trường GEMINI_API_KEY.');
  }
  const model =
    opts.model?.trim() ||
    env.STANDARDS_EMBED_MODEL?.trim() ||
    env.LEGAL_EMBED_MODEL?.trim() ||
    DEFAULT_STANDARDS_EMBED_MODEL;
  const dim = parseLegalEmbedDim(env.STANDARDS_EMBED_DIM ?? env.LEGAL_EMBED_DIM);
  const maxTokens = parseLegalEmbedMaxTokens(
    env.STANDARDS_EMBED_MAX_TOKENS ?? env.LEGAL_EMBED_MAX_TOKENS
  );
  const batchRaw =
    opts.batchSize ??
    (env.STANDARDS_EMBED_BATCH_SIZE || env.LEGAL_EMBED_BATCH_SIZE
      ? Number.parseInt((env.STANDARDS_EMBED_BATCH_SIZE ?? env.LEGAL_EMBED_BATCH_SIZE)!, 10)
      : 50);
  const rpmRaw =
    env.STANDARDS_EMBED_RPM || env.LEGAL_EMBED_RPM
      ? Number.parseInt((env.STANDARDS_EMBED_RPM ?? env.LEGAL_EMBED_RPM)!, 10)
      : 60;
  const cacheRaw = env.STANDARDS_EMBED_CACHE_DIR ?? env.LEGAL_EMBED_CACHE_DIR ?? 'tmp/standards-embed-cache';
  const cacheDir = resolveLegalEmbedCacheDir(cacheRaw);

  return new GeminiEmbedder({
    apiKey,
    model,
    dim,
    maxTokens,
    batchSize: Number.isFinite(batchRaw) && batchRaw > 0 ? batchRaw : 50,
    rpm: Number.isFinite(rpmRaw) && rpmRaw > 0 ? rpmRaw : 60,
    cacheDir
  });
}

interface CandidateChunkRow {
  chunk_id: string | number;
  standard_id: string;
  normalized_code: string;
  chunk_key: string;
  heading_path: string;
  content: string;
  token_count: number;
  pipeline_version: string;
  existing_sha256: string | null;
  existing_dim: number | null;
}

export interface EmbedStandardsOptions {
  dryRun?: boolean;
  batchSize?: number;
  standardCodes?: string[];
}

export interface EmbedStandardsSummary {
  model: string;
  dim: number;
  dryRun: boolean;
  totalActiveChunks: number;
  alreadyEmbeddedCount: number;
  pendingCount: number;
  embeddedNowCount: number;
  apiBatchCalls: number;
  estimatedBatchCalls: number;
  estimatedInputTokens: number;
  estimatedCostUsd: number;
  pipelineVersionsSeen: Record<string, number>;
}

export async function embedStandardChunks(
  db: Queryable,
  embedder: Embedder,
  options: EmbedStandardsOptions = {}
): Promise<EmbedStandardsSummary> {
  const dryRun = Boolean(options.dryRun);
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 50));

  const normalizedFilter: string[] = [];
  for (const raw of options.standardCodes ?? []) {
    const ln = lightNormalizeCode(raw);
    if (ln?.normalized_code) normalizedFilter.push(ln.normalized_code);
  }

  const hasFilter = normalizedFilter.length > 0;
  const params: unknown[] = [embedder.model];
  const filterClause = hasFilter ? `AND s.normalized_code = ANY($2::text[])` : '';
  if (hasFilter) params.push(normalizedFilter);

  const res = await db.query<CandidateChunkRow>(
    `SELECT c.id AS chunk_id,
            c.standard_id,
            s.normalized_code,
            c.chunk_key,
            c.heading_path,
            c.content,
            c.token_count,
            c.pipeline_version,
            e.embed_text_sha256 AS existing_sha256,
            e.embedding_dim AS existing_dim
       FROM standard_chunks c
       JOIN standards s ON s.id = c.standard_id
       LEFT JOIN standard_chunk_embeddings e
         ON e.chunk_id = c.id AND e.embedding_model_id = $1
      WHERE s.detail_level <> 'stub'
        AND ${activeStandardChunksConditionSql('s', 'c')}
        ${filterClause}
      ORDER BY s.normalized_code ASC, c.position ASC, c.id ASC`,
    params
  );

  const pipelineVersionsSeen: Record<string, number> = {};
  let alreadyEmbeddedCount = 0;
  const pending: Array<{
    chunkId: string | number;
    chunkKey: string;
    embedText: string;
    sha256: string;
    tokenCount: number;
  }> = [];

  for (const row of res.rows) {
    pipelineVersionsSeen[row.pipeline_version] =
      (pipelineVersionsSeen[row.pipeline_version] ?? 0) + 1;

    const embedText = buildStandardChunkEmbedText(row.heading_path, row.content);
    const sha = computeEmbedTextSha256(embedText);
    const isCurrent = row.existing_sha256 === sha && row.existing_dim === embedder.dim;
    if (isCurrent) {
      alreadyEmbeddedCount += 1;
      continue;
    }
    // Lấy max với ước lượng có trọng số để token_count cũ (công thức chars/2.2)
    // không lọt qua giới hạn cứng của model ở chunk bảng dày số/ký hiệu.
    const estTok = Math.max(
      typeof row.token_count === 'number' && row.token_count > 0 ? row.token_count : 0,
      estimateStandardEmbedTokens(embedText)
    );
    if (estTok > embedder.maxTokens) {
      throw new ChunkTokenLimitError(row.chunk_key, estTok, embedder.maxTokens);
    }
    pending.push({
      chunkId: row.chunk_id,
      chunkKey: row.chunk_key,
      embedText,
      sha256: sha,
      tokenCount: estTok
    });
  }

  const estimatedInputTokens = pending.reduce((sum, item) => sum + item.tokenCount, 0);
  const estimatedBatchCalls = pending.length === 0 ? 0 : Math.ceil(pending.length / batchSize);
  const estimatedCostUsd = Number(
    ((estimatedInputTokens / 1_000_000) * GEMINI_EMBED_PAID_USD_PER_1M_TOKENS).toFixed(6)
  );

  let embeddedNowCount = 0;
  let apiBatchCalls = 0;

  if (!dryRun && pending.length > 0) {
    for (let i = 0; i < pending.length; i += batchSize) {
      const slice = pending.slice(i, i + batchSize);
      const vectors = await embedder.embedDocuments(
        slice.map((s) => s.embedText),
        slice.map((s) => s.chunkKey)
      );
      apiBatchCalls += 1;

      for (let j = 0; j < slice.length; j++) {
        const item = slice[j];
        const vecLiteral = formatPgVector(vectors[j], embedder.dim);
        await db.query(
          `INSERT INTO standard_chunk_embeddings (
             chunk_id, embedding_model_id, embedding_dim, embedding, embed_text_sha256, updated_at
           ) VALUES ($1, $2, $3, $4::vector, $5, now())
           ON CONFLICT (chunk_id, embedding_model_id) DO UPDATE
             SET embedding_dim = EXCLUDED.embedding_dim,
                 embedding = EXCLUDED.embedding,
                 embed_text_sha256 = EXCLUDED.embed_text_sha256,
                 updated_at = now()`,
          [item.chunkId, embedder.model, embedder.dim, vecLiteral, item.sha256]
        );
        embeddedNowCount += 1;
      }
    }
  }

  return {
    model: embedder.model,
    dim: embedder.dim,
    dryRun,
    totalActiveChunks: res.rows.length,
    alreadyEmbeddedCount,
    pendingCount: pending.length,
    embeddedNowCount,
    apiBatchCalls,
    estimatedBatchCalls,
    estimatedInputTokens,
    estimatedCostUsd,
    pipelineVersionsSeen
  };
}
