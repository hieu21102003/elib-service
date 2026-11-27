import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { isActiveUser } from '../auth/session.js';
import { AppError, badRequest, unauthorized } from '../errors.js';
import {
  chatLegal,
  createGeminiChatClientFromEnv,
  type LlmClient,
} from '../legal/chat.js';
import { createGeminiEmbedderFromEnv, type Embedder } from '../legal/embeddings.js';
import { getCurrentUser } from './auth.js';

const legalChatBodySchema = z.object({
  question: z.string().trim().min(1, 'Vui lòng nhập câu hỏi.').max(2000),
  debug: z.boolean().optional().default(false),
});

export interface LegalRoutesDeps {
  embedder?: Embedder;
  llm?: LlmClient;
  env?: NodeJS.ProcessEnv;
}

export function registerLegalRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  deps: LegalRoutesDeps = {}
): void {
  let cachedEmbedder: Embedder | null = deps.embedder ?? null;
  let cachedLlm: LlmClient | null = deps.llm ?? null;

  function resolveClients(env: NodeJS.ProcessEnv): { embedder: Embedder; llm: LlmClient } {
    if (!cachedEmbedder) {
      try {
        cachedEmbedder = createGeminiEmbedderFromEnv(env);
      } catch {
        throw new AppError(
          503,
          'LEGAL_RAG_NOT_CONFIGURED',
          'Trợ lý văn bản pháp luật chưa được cấu hình khóa API.'
        );
      }
    }
    if (!cachedLlm) {
      try {
        cachedLlm = createGeminiChatClientFromEnv(env);
      } catch {
        throw new AppError(
          503,
          'LEGAL_RAG_NOT_CONFIGURED',
          'Trợ lý văn bản pháp luật chưa được cấu hình khóa API.'
        );
      }
    }
    return { embedder: cachedEmbedder, llm: cachedLlm };
  }

  app.post(
    '/api/legal/chat',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      // Xác thực theo middleware/session hiện có của elib
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));
      if (!isActiveUser(user)) {
        throw unauthorized('Vui lòng đăng nhập để sử dụng trợ lý văn bản pháp luật.');
      }

      const parsed = legalChatBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw badRequest('INVALID_INPUT', 'Câu hỏi không hợp lệ (1–2000 ký tự).');
      }

      const env = deps.env ?? process.env;
      const { embedder, llm } = resolveClients(env);

      const result = await chatLegal(parsed.data.question, {
        pool,
        embedder,
        llm,
        userId: user.id,
        debug: parsed.data.debug,
        env,
        onLog: (entry) => {
          request.log.info(
            {
              event: 'legal_chat',
              userId: entry.userId,
              gateBranch: entry.gateBranch,
              status: entry.status,
              confidence: entry.confidence,
              selectedChunkKeys: entry.selectedChunkKeys,
              verifiedCitationsCount: entry.verifiedCitationsCount,
              rejectedCitationsCount: entry.rejectedCitationsCount,
              warnings: entry.warnings,
              model: entry.model,
              usage: entry.usage,
              latencyMs: entry.latencyMs,
              llmRetryCount: entry.llmRetryCount,
              llmAttempts: entry.llmAttempts,
            },
            'legal chat completed'
          );
        },
      });

      return reply.code(200).send(result);
    }
  );
}
