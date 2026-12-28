import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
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
import { MAX_FEEDBACK_NOTE_LENGTH } from '../legal/ui-helpers.js';
import {
  checkUserDailyLegalQuota,
  isUserAllowedForLegalWidget,
  listLegalDocumentsForUser,
  parseLegalWidgetConfig,
  type LegalWidgetConfigResponse,
} from '../legal/widget.js';
import { getCurrentUser } from './auth.js';

const legalChatBodySchema = z.object({
  question: z.string().trim().min(1, 'Vui lòng nhập câu hỏi.').max(2000),
  debug: z.boolean().optional().default(false),
});

const legalFeedbackBodySchema = z.object({
  chatLogId: z.coerce.number().int().positive(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  note: z.string().optional(),
});

export interface LegalRoutesDeps {
  embedder?: Embedder;
  llm?: LlmClient;
  env?: NodeJS.ProcessEnv;
  /** Cho phép truyền đồng hồ giả trong unit test ranh giới ngày (giờ VN). */
  now?: () => Date;
}

const UNAUTHORIZED_PAGE_HTML = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yêu cầu đăng nhập — Trợ lý tra cứu văn bản pháp luật</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f4f6f5;color:#14201b}
  .wrap{max-width:460px;margin:48px auto;padding:0 16px}
  .card{background:#fff;border:1px solid #dde5e0;border-radius:10px;padding:24px}
  h1{font-size:19px;margin:0 0 8px;color:#0a3d2c}
  p{font-size:14px;line-height:1.5;color:#3d4d45}
  label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px}
  input{width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #c9d4ce;border-radius:7px;font:inherit}
  button{margin-top:14px;background:#c75b2a;color:#fff;border:0;border-radius:7px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer;width:100%}
  .msg{margin-top:10px;font-size:13px;color:#8c1d18;min-height:18px}
  .back{display:inline-block;margin-top:12px;font-size:13px;color:#0a3d2c}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>Vui lòng đăng nhập</h1>
    <p>Trang Trợ lý tra cứu văn bản pháp luật yêu cầu tài khoản đã được kích hoạt trên elib.</p>
    <form id="login-form">
      <label for="identifier">Email hoặc tên đăng nhập</label>
      <input id="identifier" type="text" autocomplete="username" required>
      <label for="password">Mật khẩu</label>
      <input id="password" type="password" autocomplete="current-password" required>
      <button type="submit" id="login-btn">Đăng nhập</button>
      <div class="msg" id="login-msg"></div>
    </form>
    <p style="margin-top:12px"><a href="/auth/login?return_to=%2Flegal%2Fchat" style="display:block;text-align:center;background:#0a3d2c;color:#fff;text-decoration:none;border-radius:7px;padding:10px 16px;font-weight:600;font-size:14px">Đăng nhập nhân viên (SSO)</a></p>
    <a class="back" href="/">Quay lại trang chủ elib</a>
  </div>
</div>
<script>
document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('login-btn');
  const msg = document.getElementById('login-msg');
  btn.disabled = true;
  msg.textContent = '';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: document.getElementById('identifier').value,
        password: document.getElementById('password').value
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      msg.textContent = data.error?.message || 'Đăng nhập thất bại.';
      btn.disabled = false;
      return;
    }
    location.reload();
  } catch {
    msg.textContent = 'Không kết nối được tới máy chủ.';
    btn.disabled = false;
  }
});
</script>
</body>
</html>`;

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

  const getEnv = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const getNow = (): Date => (deps.now ? deps.now() : new Date());

  // Cấu hình & hạn mức widget trợ lý pháp luật theo trạng thái đăng nhập (Phase A)
  app.get(
    '/api/legal/widget-config',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const env = getEnv();
      const widgetCfg = parseLegalWidgetConfig(env);
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));

      if (!isActiveUser(user) || !isUserAllowedForLegalWidget(user, widgetCfg.allowedUserTypes)) {
        const body: LegalWidgetConfigResponse = {
          enabled: widgetCfg.enabled,
          allowed: false,
          dailyLimit: null,
          remainingToday: null,
        };
        return reply.code(200).header('Cache-Control', 'private, no-store').send(body);
      }

      const quota = await checkUserDailyLegalQuota(pool, user, widgetCfg, getNow());
      const body: LegalWidgetConfigResponse = {
        enabled: widgetCfg.enabled,
        allowed: true,
        dailyLimit: quota.dailyLimit,
        remainingToday: quota.remainingToday,
      };
      return reply.code(200).header('Cache-Control', 'private, no-store').send(body);
    }
  );

  // Danh sách văn bản pháp luật cho widget: chỉ trả { so_hieu, ten_ngan } (Phase A)
  app.get(
    '/api/legal/documents',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));
      if (!isActiveUser(user)) {
        throw unauthorized('Vui lòng đăng nhập để xem danh sách văn bản pháp luật.');
      }
      // TODO: Lọc theo visibility (documents.visibility / quyền xem) khi legal_documents liên kết documents.
      const documents = await listLegalDocumentsForUser(pool, user, getEnv());
      return reply.code(200).header('Cache-Control', 'private, no-store').send({ documents });
    }
  );

  // Trang UI chat pháp luật tối thiểu (L3.1): BẮT BUỘC đăng nhập trước khi phục vụ trang chat
  app.get('/legal/chat', async (request, reply) => {
    const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));
    if (!isActiveUser(user)) {
      const accept = String(request.headers.accept ?? '');
      if (accept.includes('application/json') && !accept.includes('text/html')) {
        throw unauthorized('Vui lòng đăng nhập để truy cập trang trợ lý văn bản pháp luật.');
      }
      return reply.code(401).type('text/html; charset=utf-8').send(UNAUTHORIZED_PAGE_HTML);
    }

    const html = await readFile(new URL('../../public/legal-chat.html', import.meta.url));
    return reply
      .code(200)
      .header('Cache-Control', 'private, no-store')
      .type('text/html; charset=utf-8')
      .send(html);
  });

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

      const env = getEnv();
      const widgetCfg = parseLegalWidgetConfig(env);
      const quota = await checkUserDailyLegalQuota(pool, user, widgetCfg, getNow());
      if (quota.exceeded) {
        throw new AppError(
          429,
          'LEGAL_DAILY_LIMIT',
          `Bạn đã đạt giới hạn ${quota.dailyLimit} lượt hỏi đáp trong ngày. Vui lòng thử lại vào ngày mai (theo giờ Việt Nam).`,
          { dailyLimit: quota.dailyLimit, remainingToday: 0 }
        );
      }

      const isProd = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
      const { embedder, llm } = resolveClients(env);

      const result = await chatLegal(parsed.data.question, {
        pool,
        embedder,
        llm,
        userId: user.id,
        debug: !isProd && parsed.data.debug,
        env,
        onLog: (entry) => {
          request.log.info(
            {
              event: 'legal_chat',
              userId: entry.userId,
              mode: entry.mode,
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

  // Endpoint ghi nhận phản hồi 👍/👎 + ghi chú (L3.1)
  app.post(
    '/api/legal/chat/feedback',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      // 1) Xác thực theo session hiện có
      const user = request.currentUser ?? (await getCurrentUser(pool, request.cookies));
      if (!isActiveUser(user)) {
        throw unauthorized('Vui lòng đăng nhập để gửi phản hồi.');
      }

      // 2) Chống CSRF nghiêm ngặt: BẮT BUỘC có Origin hoặc Referer khớp host (ngoài hook chung ở app.ts)
      const csrfSource = request.headers.origin ?? request.headers.referer;
      if (!csrfSource) {
        throw new AppError(
          403,
          'CSRF_MISSING_ORIGIN',
          'Yêu cầu bị từ chối vì thiếu thông tin nguồn gửi (Origin/Referer).'
        );
      }
      let sourceHost: string | null = null;
      try {
        sourceHost = new URL(csrfSource).hostname;
      } catch {
        sourceHost = null;
      }
      if (!sourceHost || sourceHost !== request.hostname) {
        throw new AppError(403, 'CSRF_ORIGIN_MISMATCH', 'Yêu cầu bị từ chối vì nguồn gửi không hợp lệ.');
      }

      // 3) Kiểm tra đầu vào: chatLogId, rating (1 hoặc -1), note (<= 500 ký tự)
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (body.rating !== 1 && body.rating !== -1) {
        throw badRequest('INVALID_RATING', 'Đánh giá chỉ nhận 1 (hữu ích) hoặc -1 (chưa tốt).');
      }
      if (body.note !== undefined && body.note !== null) {
        if (typeof body.note !== 'string') {
          throw badRequest('INVALID_NOTE', 'Ghi chú phải là chuỗi văn bản.');
        }
        if (body.note.trim().length > MAX_FEEDBACK_NOTE_LENGTH) {
          throw badRequest(
            'NOTE_TOO_LONG',
            `Ghi chú không được vượt quá ${MAX_FEEDBACK_NOTE_LENGTH} ký tự.`
          );
        }
      }

      const parsed = legalFeedbackBodySchema.safeParse(body);
      if (!parsed.success) {
        throw badRequest('INVALID_INPUT', 'Thiếu hoặc sai mã lượt hỏi-đáp (chatLogId).');
      }

      const cleanNote = parsed.data.note ? parsed.data.note.trim() || null : null;

      // 4) Kiểm tra tồn tại bản ghi trong legal_chat_logs VÀ thuộc về user đang gọi.
      // Không có điều kiện user_id thì mọi user đăng nhập đều gắn được feedback vào log bất kỳ.
      const logCheck = await pool.query<{ id: string | number }>(
        'SELECT id FROM legal_chat_logs WHERE id = $1 AND user_id = $2',
        [parsed.data.chatLogId, user.id]
      );
      if (logCheck.rows.length === 0) {
        throw new AppError(
          404,
          'CHAT_LOG_NOT_FOUND',
          'Không tìm thấy lượt hỏi-đáp tương ứng để ghi nhận phản hồi.'
        );
      }

      // 5) Ghi xuống legal_chat_feedback
      const ins = await pool.query<{
        id: string | number;
        chat_log_id: string | number;
        rating: number;
        note: string | null;
        created_at: Date | string;
      }>(
        `INSERT INTO legal_chat_feedback (chat_log_id, user_id, rating, note)
         VALUES ($1, $2, $3, $4)
         RETURNING id, chat_log_id, rating, note, created_at`,
        [parsed.data.chatLogId, user.id, parsed.data.rating, cleanNote]
      );

      const row = ins.rows[0];
      request.log.info(
        {
          event: 'legal_chat_feedback',
          userId: user.id,
          chatLogId: Number(row.chat_log_id),
          rating: Number(row.rating),
          hasNote: Boolean(row.note),
        },
        'legal chat feedback recorded'
      );

      return reply.code(201).send({
        feedback: {
          id: Number(row.id),
          chatLogId: Number(row.chat_log_id),
          rating: Number(row.rating),
          note: row.note,
          createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        },
      });
    }
  );
}
