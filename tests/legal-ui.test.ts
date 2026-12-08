import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { describe, it, expect } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { FakeLlmClient } from '../src/legal/chat.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';
import { DEFAULT_LEGAL_EMBED_DIM, DeterministicFakeEmbedder } from '../src/legal/embeddings.js';
import {
  buildClarificationFollowUpQuestion,
  escapeHtml,
  formatCitationTitle,
  formatWarningMessage,
  LEGAL_CHAT_DISCLAIMER,
  mapWarningsForDisplay,
  MAX_FEEDBACK_NOTE_LENGTH,
  renderSafeAnswerHtml,
} from '../src/legal/ui-helpers.js';

const embedder = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);

const TEST_CONFIG: AppConfig = {
  ...loadConfig({
    STORAGE_ROOT: path.resolve(process.cwd(), 'tmp-test-storage'),
    DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/elib_test',
  }),
  port: 0,
  host: '127.0.0.1',
  logLevel: 'silent',
  cookieSecure: false,
  previewJobEnabled: false,
  codeCheckJobEnabled: false,
  tocJobEnabled: false,
};

function makeFakePool(validToken: string) {
  const validHash = createHash('sha256').update(validToken).digest('hex');
  let nextLogId = 100;
  let nextFeedbackId = 500;
  const chatLogIds = new Set<number>([100, 101]);
  // Log 100 thuộc về session user giả lập; log 101 thuộc về user khác (dùng để test chặn feedback chéo).
  const chatLogOwners = new Map<number, string>([
    [100, '00000000-0000-4000-8000-000000000001'],
    [101, '00000000-0000-4000-8000-000000000002'],
  ]);
  const feedbacks: Array<{ id: number; chat_log_id: number; user_id: string; rating: number; note: string | null }> = [];

  const pool = {
    feedbacks,
    async query(sql: string, params: unknown[] = []) {
      // Tra cứu session user
      if (sql.includes('FROM sessions s') && sql.includes('JOIN users u')) {
        if (params[0] === validHash) {
          return {
            rows: [
              {
                id: '00000000-0000-4000-8000-000000000001',
                email: 'tester@example.com',
                username: 'tester',
                role: 'viewer',
                user_type: 'internal',
                status: 'active',
                must_change_password: false,
                display_name: 'Người kiểm thử',
                department: 'Kỹ thuật',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      // INSERT legal_chat_logs RETURNING id
      if (sql.includes('INSERT INTO legal_chat_logs')) {
        nextLogId += 1;
        chatLogIds.add(nextLogId);
        return { rows: [{ id: nextLogId }], rowCount: 1 };
      }

      // SELECT id FROM legal_chat_logs WHERE id = $1 [AND user_id = $2]
      // Fake pool mô phỏng ownership: nếu query có tham số user_id thì chỉ trả log thuộc user đó.
      if (sql.includes('SELECT id FROM legal_chat_logs WHERE id = $1')) {
        const id = Number(params[0]);
        if (!chatLogIds.has(id)) return { rows: [], rowCount: 0 };
        if (params.length > 1 && chatLogOwners.get(id) !== params[1]) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ id }], rowCount: 1 };
      }

      // INSERT legal_chat_feedback
      if (sql.includes('INSERT INTO legal_chat_feedback')) {
        nextFeedbackId += 1;
        const row = {
          id: nextFeedbackId,
          chat_log_id: Number(params[0]),
          user_id: String(params[1]),
          rating: Number(params[2]),
          note: (params[3] as string | null) ?? null,
          created_at: new Date().toISOString(),
        };
        feedbacks.push(row);
        return { rows: [row], rowCount: 1 };
      }

      // Các truy vấn legal_documents / legal_chunks cho retrieveLegal (trả rỗng -> nhánh từ chối nhanh)
      if (sql.includes('FROM legal_documents')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM legal_chunks')) {
        return { rows: [], rowCount: 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return pool as unknown as pg.Pool & { feedbacks: typeof feedbacks };
}

describe('L3.1 UI Helpers — chống XSS (escape HTML), ánh xạ warnings, citation & clarify', () => {
  it('escapeHtml & renderSafeAnswerHtml vô hiệu hóa <script> và mọi ký tự đặc biệt HTML', () => {
    const evil = 'Quy định <script>alert("xss")</script> & <img src=x onerror=\'boom()\'>';
    const escaped = escapeHtml(evil);
    expect(escaped).not.toContain('<script>');
    expect(escaped).not.toContain('<img');
    expect(escaped).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(escaped).toContain('&amp;');
    expect(escaped).toContain('&#39;boom()&#39;');

    const rendered = renderSafeAnswerHtml('Dòng 1 <script>evil()</script>\nDòng 2');
    expect(rendered).toBe('Dòng 1 &lt;script&gt;evil()&lt;/script&gt;<br>Dòng 2');

    // Kiểm tra tĩnh public/legal-chat.html không chứa khóa API và chỉ dùng innerHTML qua renderSafeAnswerHtml
    const html = readFileSync(path.resolve('public', 'legal-chat.html'), 'utf8');
    expect(html).toContain(LEGAL_CHAT_DISCLAIMER);
    expect(html).not.toContain('AIza');
    const innerHtmlMatches = html.match(/\.innerHTML\s*=\s*[^;\n]+/g) ?? [];
    for (const m of innerHtmlMatches) {
      expect(m).toMatch(/innerHTML\s*=\s*(?:''|renderSafeAnswerHtml\()/);
    }
  });

  it('mapWarningsForDisplay ánh xạ đủ các mã cảnh báo sang tiếng Việt thân thiện và ẩn mã không nhận ra', () => {
    expect(formatWarningMessage('do_khop_thap')).toContain('Độ khớp');
    expect(formatWarningMessage('quy_dinh_da_bi_sua_doi:123/2025/NĐ-CP')).toContain('123/2025/NĐ-CP');
    expect(formatWarningMessage('quy_dinh_da_bi_bai_bo:67/2026/NĐ-CP')).toContain('67/2026/NĐ-CP');
    expect(formatWarningMessage('phu_luc_chua_nap:217/2026/NĐ-CP:Phụ lục I, II, III, IV')).toContain(
      'Phụ lục I, II, III, IV'
    );
    expect(formatWarningMessage('van_ban_goc_chua_nap:135/2025/QH15')).toContain('135/2025/QH15');
    expect(formatWarningMessage('llm_khong_du_thong_tin')).toContain('chưa đủ căn cứ');
    expect(formatWarningMessage('trich_dan_ban_goc_da_bi_sua_doi')).toContain('quy định gốc đã bị sửa đổi');
    expect(formatWarningMessage('trich_dan_khac_xyz')).toContain('trích dẫn');

    // Mã kỹ thuật nội bộ / mã lạ -> trả null (ẩn, không hiện thô)
    expect(formatWarningMessage('citation_bi_loai:quote_khong_khop_nguyen_van:chunk=1')).toBeNull();
    expect(formatWarningMessage('khong_con_trich_dan_hop_le')).toBeNull();
    expect(formatWarningMessage('unknown_internal_flag')).toBeNull();

    const mapped = mapWarningsForDisplay([
      'do_khop_thap',
      'do_khop_thap',
      'citation_bi_loai:foo:chunk=2',
      'van_ban_goc_chua_nap:135/2025/QH15',
      'ma_khong_ton_tai',
    ]);
    expect(mapped).toHaveLength(2);
    expect(mapped.some((m) => m.includes('citation_bi_loai') || m.includes('ma_khong_ton_tai'))).toBe(false);
  });

  it('formatCitationTitle và buildClarificationFollowUpQuestion định dạng đúng chuẩn', () => {
    expect(
      formatCitationTitle({
        ten_van_ban: 'Luật Đường sắt',
        so_hieu: '95/2025/QH15',
        dieu: '19',
        khoan: '2',
        diem: 'c',
      })
    ).toBe('Luật Đường sắt (95/2025/QH15) – Điều 19, Khoản 2, Điểm c');

    expect(
      formatCitationTitle({
        ten_van_ban: 'Nghị định quản lý hoạt động xây dựng',
        so_hieu: '217/2026/NĐ-CP',
        dieu: '75',
      })
    ).toBe('Nghị định quản lý hoạt động xây dựng (217/2026/NĐ-CP) – Điều 75');

    expect(
      buildClarificationFollowUpQuestion('Điều 5', {
        so_hieu: '67/2026/NĐ-CP',
        ten_van_ban: 'Nghị định thiết kế kỹ thuật tổng thể',
        ten_ngan: 'Nghị định FEED',
      })
    ).toBe('Điều 5 Nghị định 67/2026/NĐ-CP');

    expect(
      buildClarificationFollowUpQuestion('Điều 5', {
        so_hieu: '95/2025/QH15',
        ten_van_ban: 'Luật Đường sắt',
        ten_ngan: 'Luật Đường sắt',
      })
    ).toBe('Điều 5 Luật Đường sắt 95/2025/QH15');
  });
});

describe('L3.1 Routes — GET /legal/chat (bắt buộc đăng nhập), chatLogId & POST /api/legal/chat/feedback', () => {
  it('GET /legal/chat từ chối 401 khi chưa đăng nhập và trả 200 trang HTML chat khi có session hợp lệ', async () => {
    const token = 'valid-session-token-l31';
    const pool = makeFakePool(token);
    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: { embedder, llm: new FakeLlmClient() },
    });

    try {
      // 1) Chưa đăng nhập -> 401 và KHÔNG lộ giao diện chat
      const resNoAuth = await app.inject({ method: 'GET', url: '/legal/chat' });
      expect(resNoAuth.statusCode).toBe(401);
      expect(resNoAuth.body).not.toContain(LEGAL_CHAT_DISCLAIMER);
      expect(resNoAuth.body).toContain('Vui lòng đăng nhập');

      // 2) Đã đăng nhập -> 200 HTML trang chat có disclaimer cố định
      const resOk = await app.inject({
        method: 'GET',
        url: '/legal/chat',
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });
      expect(resOk.statusCode).toBe(200);
      expect(resOk.headers['content-type']).toContain('text/html');
      expect(resOk.body).toContain(LEGAL_CHAT_DISCLAIMER);
      expect(resOk.body).toContain('/api/legal/chat/feedback');
    } finally {
      await app.close();
    }
  });

  it('POST /api/legal/chat trả chatLogId và ẩn debug ở NODE_ENV=production', async () => {
    const token = 'valid-session-token-chatid';
    const pool = makeFakePool(token);
    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder,
        llm: new FakeLlmClient(),
        env: { NODE_ENV: 'production' },
      },
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/legal/chat',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'http://localhost',
          host: 'localhost',
        },
        payload: { question: 'Điều 5 là gì?', debug: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(typeof body.chatLogId).toBe('number');
      expect(body.chatLogId).toBeGreaterThan(0);
      expect(body.debug).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('POST /api/legal/chat/feedback kiểm tra xác thực, CSRF (thiếu & sai nguồn), rating, độ dài note và lưu thành công', async () => {
    const token = 'valid-session-token-feedback';
    const pool = makeFakePool(token);
    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: { embedder, llm: new FakeLlmClient() },
    });

    try {
      // 1) Không đăng nhập -> 401
      const rUnauth = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: { origin: 'http://localhost', host: 'localhost' },
        payload: { chatLogId: 100, rating: 1 },
      });
      expect(rUnauth.statusCode).toBe(401);

      // 2) Thiếu CSRF (không có Origin lẫn Referer) -> 403 CSRF_MISSING_ORIGIN
      const rNoCsrf = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: { cookie: `${SESSION_COOKIE}=${token}`, host: 'localhost' },
        payload: { chatLogId: 100, rating: 1 },
      });
      expect(rNoCsrf.statusCode).toBe(403);
      expect(rNoCsrf.json().error.code).toBe('CSRF_MISSING_ORIGIN');

      // 3) Sai nguồn CSRF -> 403 CSRF_ORIGIN_MISMATCH
      const rBadCsrf = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'https://attacker.example',
          host: 'localhost',
        },
        payload: { chatLogId: 100, rating: 1 },
      });
      expect(rBadCsrf.statusCode).toBe(403);
      expect(rBadCsrf.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

      // 4) Rating không hợp lệ -> 400 INVALID_RATING
      for (const badRating of [0, 2, -2, 'up', null]) {
        const rBadRating = await app.inject({
          method: 'POST',
          url: '/api/legal/chat/feedback',
          headers: {
            cookie: `${SESSION_COOKIE}=${token}`,
            origin: 'http://localhost',
            host: 'localhost',
          },
          payload: { chatLogId: 100, rating: badRating },
        });
        expect(rBadRating.statusCode).toBe(400);
        expect(rBadRating.json().error.code).toBe('INVALID_RATING');
      }

      // 5) Note quá dài (> 500 ký tự) -> 400 NOTE_TOO_LONG
      const rLongNote = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'http://localhost',
          host: 'localhost',
        },
        payload: { chatLogId: 100, rating: -1, note: 'a'.repeat(MAX_FEEDBACK_NOTE_LENGTH + 1) },
      });
      expect(rLongNote.statusCode).toBe(400);
      expect(rLongNote.json().error.code).toBe('NOTE_TOO_LONG');

      // 6) chatLogId không tồn tại -> 404
      const rMissing = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'http://localhost',
          host: 'localhost',
        },
        payload: { chatLogId: 999999, rating: 1 },
      });
      expect(rMissing.statusCode).toBe(404);

      // 6b) chatLogId thuộc về user khác -> 404 (không lộ là log tồn tại hay không)
      const rOtherUser = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'http://localhost',
          host: 'localhost',
        },
        payload: { chatLogId: 101, rating: 1 },
      });
      expect(rOtherUser.statusCode).toBe(404);
      expect(rOtherUser.json().error.code).toBe('CHAT_LOG_NOT_FOUND');
      expect(pool.feedbacks).toHaveLength(0);

      // 7) Hợp lệ -> 201 và lưu thành công
      const rOk = await app.inject({
        method: 'POST',
        url: '/api/legal/chat/feedback',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: 'http://localhost',
          host: 'localhost',
        },
        payload: { chatLogId: 100, rating: -1, note: 'Thiếu trích dẫn khoản 2' },
      });
      expect(rOk.statusCode).toBe(201);
      const body = rOk.json();
      expect(body.feedback).toMatchObject({
        chatLogId: 100,
        rating: -1,
        note: 'Thiếu trích dẫn khoản 2',
      });
      expect(pool.feedbacks).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

// --- DB integration test trên elib_test (chỉ chạy khi ELIB_RUN_DB_TESTS=1) ---
const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

describe.skipIf(!hasDb)('L3.1 Tích hợp bảng legal_chat_feedback trên PostgreSQL TEST riêng', () => {
  it('ghi legal_chat_logs + legal_chat_feedback và kiểm tra ràng buộc rating & ON DELETE CASCADE trên elib_test', async () => {
    const { createPool } = await import('../src/db.js');
    const pool = createPool(testDbUrl!);
    try {
      await assertSafeTestDatabase(pool, testDbUrl!);

      const logRes = await pool.query<{ id: string }>(
        `INSERT INTO legal_chat_logs (question, answer, found, model, latency_ms)
         VALUES ('Câu hỏi test L3.1', 'Trả lời test L3.1', true, 'fake', 12)
         RETURNING id`
      );
      const logId = Number(logRes.rows[0].id);

      const fbRes = await pool.query<{ id: string; rating: number; note: string | null }>(
        `INSERT INTO legal_chat_feedback (chat_log_id, rating, note)
         VALUES ($1, 1, 'Rất hữu ích')
         RETURNING id, rating, note`,
        [logId]
      );
      expect(fbRes.rows[0].rating).toBe(1);
      expect(fbRes.rows[0].note).toBe('Rất hữu ích');

      // Rating ngoài {-1, 1} bị CHECK constraint của PostgreSQL từ chối
      await expect(
        pool.query('INSERT INTO legal_chat_feedback (chat_log_id, rating) VALUES ($1, 5)', [logId])
      ).rejects.toThrow();

      // Dọn dẹp: xóa log cha -> ON DELETE CASCADE xóa luôn feedback
      await pool.query('DELETE FROM legal_chat_logs WHERE id = $1', [logId]);
      const left = await pool.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM legal_chat_feedback WHERE chat_log_id = $1',
        [logId]
      );
      expect(left.rows[0].cnt).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
