import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { isActiveUser } from '../auth/session.js';
import { AppError, badRequest, unauthorized } from '../errors.js';
import type { Embedder } from '../legal/embeddings.js';
import type { LlmClient } from '../legal/chat.js';
import { createStandardsGeminiEmbedderFromEnv } from '../standards/rag/embed.js';
import {
  chatStandards,
  checkUserDailyStandardsQuota,
  createStandardsGeminiChatClientFromEnv,
  parseStandardsChatConfig
} from '../standards/rag/chat.js';
import { getCurrentUser } from './auth.js';

const standardsChatBodySchema = z.object({
  question: z.string().trim().min(1, 'Vui lòng nhập câu hỏi.').max(2000),
  debug: z.boolean().optional().default(false)
});

export interface StandardsChatRoutesDeps {
  embedder?: Embedder;
  llm?: LlmClient;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/** Hình dạng phản hồi GET /api/standards/widget-config (soi theo LegalWidgetConfigResponse). */
export interface StandardsWidgetConfigResponse {
  enabled: boolean;
  allowed: boolean;
  dailyLimit: number | null;
  remainingToday: number | null;
}

export function registerStandardsChatRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  deps: StandardsChatRoutesDeps = {}
): void {
  let cachedEmbedder: Embedder | null = deps.embedder ?? null;
  let cachedLlm: LlmClient | null = deps.llm ?? null;

  const getEnv = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const getNow = (): Date => (deps.now ? deps.now() : new Date());

  function resolveClients(env: NodeJS.ProcessEnv): { embedder: Embedder; llm: LlmClient } {
    if (!cachedEmbedder) {
      try {
        cachedEmbedder = createStandardsGeminiEmbedderFromEnv(env);
      } catch {
        throw new AppError(
          503,
          'STANDARDS_RAG_NOT_CONFIGURED',
          'Trợ lý tiêu chuẩn kỹ thuật chưa được cấu hình khóa API trả phí.'
        );
      }
    }
    if (!cachedLlm) {
      try {
        cachedLlm = createStandardsGeminiChatClientFromEnv(env);
      } catch {
        throw new AppError(
          503,
          'STANDARDS_RAG_NOT_CONFIGURED',
          'Trợ lý tiêu chuẩn kỹ thuật chưa được cấu hình khóa API trả phí.'
        );
      }
    }
    return { embedder: cachedEmbedder, llm: cachedLlm };
  }

  // Cấu hình & hạn mức widget trợ lý tiêu chuẩn theo trạng thái đăng nhập (Stage D).
  // Luôn trả 200 để widget quyết định ẩn/hiện; khác POST /chat (404 khi cờ tắt).
  // allowed chỉ đúng khi cờ STANDARDS_CHAT_ENABLED bật VÀ user đang active (bất kỳ
  // user_type nào — quyền theo từng tiêu chuẩn + quota do POST /chat thực thi).
  // Không allowed -> dailyLimit/remainingToday = null và không chạm standard_chat_logs.
  app.get(
    '/api/standards/widget-config',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const env = getEnv();
      const chatCfg = parseStandardsChatConfig(env);
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));

      if (!chatCfg.enabled || !isActiveUser(user)) {
        const body: StandardsWidgetConfigResponse = {
          enabled: chatCfg.enabled,
          allowed: false,
          dailyLimit: null,
          remainingToday: null
        };
        return reply.code(200).header('Cache-Control', 'private, no-store').send(body);
      }

      const quota = await checkUserDailyStandardsQuota(pool, user, chatCfg, getNow());
      const body: StandardsWidgetConfigResponse = {
        enabled: chatCfg.enabled,
        allowed: true,
        dailyLimit: quota.dailyLimit,
        // Admin exempt -> remainingToday = null (soi theo legal widget-config).
        remainingToday: quota.remainingToday
      };
      return reply.code(200).header('Cache-Control', 'private, no-store').send(body);
    }
  );

  app.post(
    '/api/standards/chat',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const env = getEnv();
      const chatCfg = parseStandardsChatConfig(env);

      // Điều kiện bắt buộc: endpoint sau cờ STANDARDS_CHAT_ENABLED (mặc định tắt),
      // khi tắt trả 404 giống route chưa tồn tại để không lộ ra trên production.
      if (!chatCfg.enabled) {
        return reply
          .code(404)
          .send({ error: { code: 'ROUTE_NOT_FOUND', message: 'Không tìm thấy đường dẫn' } });
      }

      // Chưa mở cho ẩn danh trong chặng C: bắt buộc tài khoản đang hoạt động.
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));
      if (!isActiveUser(user)) {
        throw unauthorized('Vui lòng đăng nhập để sử dụng trợ lý tra cứu tiêu chuẩn.');
      }

      const parsed = standardsChatBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw badRequest('INVALID_INPUT', 'Câu hỏi không hợp lệ (1–2000 ký tự).');
      }

      const quota = await checkUserDailyStandardsQuota(pool, user, chatCfg, getNow());
      if (quota.exceeded) {
        throw new AppError(
          429,
          'STANDARDS_DAILY_LIMIT',
          `Bạn đã đạt giới hạn ${quota.dailyLimit} lượt hỏi đáp tiêu chuẩn trong ngày. Vui lòng thử lại vào ngày mai (theo giờ Việt Nam).`,
          { dailyLimit: quota.dailyLimit, remainingToday: 0 }
        );
      }

      const isProd = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
      const { embedder, llm } = resolveClients(env);

      const result = await chatStandards(parsed.data.question, {
        pool,
        embedder,
        llm,
        user,
        debug: !isProd && parsed.data.debug,
        env,
        onLog: (entry) => {
          request.log.info(
            {
              event: 'standards_chat',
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
              latencyMs: entry.latencyMs
            },
            'standards chat completed'
          );
        }
      });

      return reply.code(200).header('Cache-Control', 'private, no-store').send(result);
    }
  );
}
