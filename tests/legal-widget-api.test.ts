import { createHash } from 'node:crypto';
import path from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE, type UserRole, type UserStatus, type UserType } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { FakeLlmClient } from '../src/legal/chat.js';
import { DEFAULT_LEGAL_EMBED_DIM, DeterministicFakeEmbedder, type Embedder } from '../src/legal/embeddings.js';
import {
  getVietnamDayBounds,
  isUserAllowedForLegalWidget,
  parseLegalWidgetConfig,
} from '../src/legal/widget.js';

interface TestUserRecord {
  id: string;
  username: string;
  email: string;
  role: UserRole;
  display_name: string;
  user_type: UserType | null;
  status: UserStatus;
  must_change_password: boolean;
}

interface TestChatLogRow {
  id: number;
  user_id: string;
  created_at: Date;
}

interface TestLegalDocRow {
  id: number;
  so_hieu: string;
  ten_ngan: string | null;
  ten_van_ban: string;
  dev_only: boolean;
  md_sha256: string;
  content: string;
}

const USERS_BY_TOKEN: Record<string, TestUserRecord> = {
  'tok-internal': {
    id: '00000000-0000-4000-8000-000000000011',
    username: 'internal_user',
    email: 'internal@example.com',
    role: 'viewer',
    display_name: 'Nội bộ',
    user_type: 'internal',
    status: 'active',
    must_change_password: false,
  },
  'tok-external': {
    id: '00000000-0000-4000-8000-000000000012',
    username: 'external_user',
    email: 'external@example.com',
    role: 'viewer',
    display_name: 'Khách ngoài',
    user_type: 'external',
    status: 'active',
    must_change_password: false,
  },
  'tok-admin': {
    id: '00000000-0000-4000-8000-000000000013',
    username: 'admin_user',
    email: 'admin@example.com',
    role: 'admin',
    display_name: 'Quản trị',
    user_type: 'internal',
    status: 'active',
    must_change_password: false,
  },
  'tok-disabled': {
    id: '00000000-0000-4000-8000-000000000014',
    username: 'disabled_user',
    email: 'disabled@example.com',
    role: 'viewer',
    display_name: 'Bị khóa',
    user_type: 'internal',
    status: 'disabled',
    must_change_password: false,
  },
};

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

function makeWidgetFakePool(opts?: {
  initialLogs?: TestChatLogRow[];
  legalDocs?: TestLegalDocRow[];
  nowFn?: () => Date;
}) {
  const tokenByHash = new Map<string, TestUserRecord>();
  for (const [tok, user] of Object.entries(USERS_BY_TOKEN)) {
    const hash = createHash('sha256').update(tok).digest('hex');
    tokenByHash.set(hash, user);
  }

  const chatLogs: TestChatLogRow[] = [...(opts?.initialLogs ?? [])];
  let nextLogId = chatLogs.reduce((m, r) => Math.max(m, r.id), 100);
  const legalDocs: TestLegalDocRow[] = opts?.legalDocs ?? [
    {
      id: 1,
      so_hieu: '135/2025/QH15',
      ten_ngan: 'Luật Xây dựng',
      ten_van_ban: 'Luật Xây dựng năm 2025',
      dev_only: false,
      md_sha256: 'abc123',
      content: 'Nội dung bí mật không được lộ',
    },
    {
      id: 2,
      so_hieu: '95/2025/QH15',
      ten_ngan: 'Luật Đường sắt',
      ten_van_ban: 'Luật Đường sắt năm 2025',
      dev_only: true,
      md_sha256: 'def456',
      content: 'Nội dung dev_only',
    },
  ];
  let chatLogCountQueries = 0;

  const pool = {
    chatLogs,
    get chatLogCountQueries() {
      return chatLogCountQueries;
    },
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM sessions s') && sql.includes('JOIN users u')) {
        const u = tokenByHash.get(String(params[0] ?? ''));
        if (!u) return { rows: [], rowCount: 0 };
        return { rows: [{ ...u }], rowCount: 1 };
      }

      if (sql.includes('COUNT(*)::int AS cnt') && sql.includes('FROM legal_chat_logs')) {
        chatLogCountQueries += 1;
        const userId = String(params[0]);
        const startMs = new Date(String(params[1])).getTime();
        const endMs = new Date(String(params[2])).getTime();
        const cnt = chatLogs.filter((row) => {
          const ts = row.created_at.getTime();
          return row.user_id === userId && ts >= startMs && ts < endMs;
        }).length;
        return { rows: [{ cnt }], rowCount: 1 };
      }

      if (sql.includes('INSERT INTO legal_chat_logs')) {
        nextLogId += 1;
        const userId = params[0] ? String(params[0]) : null;
        if (userId) {
          chatLogs.push({
            id: nextLogId,
            user_id: userId,
            created_at: opts?.nowFn ? opts.nowFn() : new Date(),
          });
        }
        return { rows: [{ id: nextLogId }], rowCount: 1 };
      }

      if (sql.includes('SELECT so_hieu, ten_ngan') && sql.includes('FROM legal_documents')) {
        const allowDevOnly = sql.includes('WHERE TRUE');
        const rows = legalDocs
          .filter((d) => allowDevOnly || !d.dev_only)
          .slice()
          .sort((a, b) => a.so_hieu.localeCompare(b.so_hieu))
          // Giả lập cả trường hợp row trong DB có dữ liệu để test lọc chặt 2 trường ở layer widget/route
          .map((d) => ({
            so_hieu: d.so_hieu,
            ten_ngan: d.ten_ngan,
            ten_van_ban: d.ten_van_ban,
            md_sha256: d.md_sha256,
            content: d.content,
          }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes('FROM legal_documents')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM legal_chunks')) {
        return { rows: [], rowCount: 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return pool as unknown as pg.Pool & {
    chatLogs: TestChatLogRow[];
    readonly chatLogCountQueries: number;
  };
}

function makeCountingEmbedder(): Embedder & { queryCalls: number } {
  const base = new DeterministicFakeEmbedder(DEFAULT_LEGAL_EMBED_DIM);
  return {
    model: base.model,
    dim: base.dim,
    maxTokens: base.maxTokens,
    queryCalls: 0,
    embedDocuments(texts, chunkKeys, known) {
      return base.embedDocuments(texts, chunkKeys, known);
    },
    countTokens(texts) {
      return base.countTokens(texts);
    },
    async embedQuery(text) {
      this.queryCalls += 1;
      return base.embedQuery(text);
    },
  };
}

describe('Phase A — Cấu hình env & helpers widget/ngày VN', () => {
  it('loadConfig đọc đúng giá trị mặc định và ghi đè của 4 biến env mới', () => {
    const def = loadConfig({
      DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/elib_test',
      STORAGE_ROOT: './tmp-test-storage',
    });
    expect(def.legalWidgetEnabled).toBe(false);
    expect(def.legalWidgetAllowedUserTypes).toEqual(['internal']);
    expect(def.legalDailyLimitPerUser).toBe(30);
    expect(def.legalDailyLimitAdminExempt).toBe(true);

    const custom = loadConfig({
      DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/elib_test',
      STORAGE_ROOT: './tmp-test-storage',
      LEGAL_WIDGET_ENABLED: 'true',
      LEGAL_WIDGET_ALLOWED_USER_TYPES: ' internal , External ',
      LEGAL_DAILY_LIMIT_PER_USER: '50',
      LEGAL_DAILY_LIMIT_ADMIN_EXEMPT: 'false',
    });
    expect(custom.legalWidgetEnabled).toBe(true);
    expect(custom.legalWidgetAllowedUserTypes).toEqual(['internal', 'external']);
    expect(custom.legalDailyLimitPerUser).toBe(50);
    expect(custom.legalDailyLimitAdminExempt).toBe(false);

    // Giá trị sai định dạng rơi về mặc định an toàn
    const fallback = parseLegalWidgetConfig({
      LEGAL_DAILY_LIMIT_PER_USER: '-5',
      LEGAL_WIDGET_ALLOWED_USER_TYPES: '  ,  ',
    });
    expect(fallback.dailyLimit).toBe(30);
    expect(fallback.allowedUserTypes).toEqual(['internal']);
  });

  it('isUserAllowedForLegalWidget áp dụng user_type + ngoại lệ admin', () => {
    const uInternal = USERS_BY_TOKEN['tok-internal'];
    const uExternal = USERS_BY_TOKEN['tok-external'];
    const uAdmin = USERS_BY_TOKEN['tok-admin'];
    const uDisabled = USERS_BY_TOKEN['tok-disabled'];

    expect(
      isUserAllowedForLegalWidget(
        {
          id: uInternal.id,
          username: uInternal.username,
          email: uInternal.email,
          role: uInternal.role,
          displayName: uInternal.display_name,
          userType: uInternal.user_type,
          status: uInternal.status,
          mustChangePassword: false,
        },
        ['internal']
      )
    ).toBe(true);
    expect(
      isUserAllowedForLegalWidget(
        {
          id: uExternal.id,
          username: uExternal.username,
          email: uExternal.email,
          role: uExternal.role,
          displayName: uExternal.display_name,
          userType: uExternal.user_type,
          status: uExternal.status,
          mustChangePassword: false,
        },
        ['internal']
      )
    ).toBe(false);
    expect(
      isUserAllowedForLegalWidget(
        {
          id: uAdmin.id,
          username: uAdmin.username,
          email: uAdmin.email,
          role: uAdmin.role,
          displayName: uAdmin.display_name,
          userType: null,
          status: 'active',
          mustChangePassword: false,
        },
        ['internal']
      )
    ).toBe(true);
    expect(
      isUserAllowedForLegalWidget(
        {
          id: uDisabled.id,
          username: uDisabled.username,
          email: uDisabled.email,
          role: uDisabled.role,
          displayName: uDisabled.display_name,
          userType: uDisabled.user_type,
          status: uDisabled.status,
          mustChangePassword: false,
        },
        ['internal']
      )
    ).toBe(false);
  });

  it('getVietnamDayBounds tách đúng ranh giới 23:59 và 00:01 giờ Việt Nam (UTC+7)', () => {
    // 23:59 ngày 30/11/2026 giờ VN = 16:59Z cùng ngày
    const beforeMidnight = getVietnamDayBounds(new Date('2026-11-30T23:59:00+07:00'));
    expect(beforeMidnight.vnDate).toBe('2026-11-30');
    expect(beforeMidnight.startUtc.toISOString()).toBe('2026-11-29T17:00:00.000Z');
    expect(beforeMidnight.endUtc.toISOString()).toBe('2026-11-30T17:00:00.000Z');

    // 00:01 ngày 01/12/2026 giờ VN = 17:01Z ngày 30/11 UTC -> đã sang ngày 01/12 giờ VN!
    const afterMidnight = getVietnamDayBounds(new Date('2026-12-01T00:01:00+07:00'));
    expect(afterMidnight.vnDate).toBe('2026-12-01');
    expect(afterMidnight.startUtc.toISOString()).toBe('2026-11-30T17:00:00.000Z');
    expect(afterMidnight.endUtc.toISOString()).toBe('2026-12-01T17:00:00.000Z');
  });
});

describe('Phase A — GET /api/legal/widget-config', () => {
  it('chưa đăng nhập -> { enabled, allowed: false, dailyLimit: null, remainingToday: null } và không chạm legal_chat_logs', async () => {
    const pool = makeWidgetFakePool();
    const appOn = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        env: { LEGAL_WIDGET_ENABLED: 'true', LEGAL_DAILY_LIMIT_PER_USER: '30' },
      },
    });
    const appOff = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        env: {},
      },
    });

    try {
      const rOn = await appOn.inject({ method: 'GET', url: '/api/legal/widget-config' });
      expect(rOn.statusCode).toBe(200);
      expect(rOn.json()).toEqual({
        enabled: true,
        allowed: false,
        dailyLimit: null,
        remainingToday: null,
      });

      const rOff = await appOff.inject({ method: 'GET', url: '/api/legal/widget-config' });
      expect(rOff.statusCode).toBe(200);
      expect(rOff.json()).toEqual({
        enabled: false,
        allowed: false,
        dailyLimit: null,
        remainingToday: null,
      });
      expect(pool.chatLogCountQueries).toBe(0);
    } finally {
      await appOn.close();
      await appOff.close();
    }
  });

  it('xử lý đủ các ca: không đủ quyền, cờ tắt, còn lượt, hết hạn mức, và admin exempt', async () => {
    const fixedNow = new Date('2026-11-30T10:00:00+07:00');
    const internalId = USERS_BY_TOKEN['tok-internal'].id;
    const adminId = USERS_BY_TOKEN['tok-admin'].id;

    const pool = makeWidgetFakePool({
      initialLogs: [
        { id: 1, user_id: internalId, created_at: new Date('2026-11-30T08:00:00+07:00') },
        { id: 2, user_id: internalId, created_at: new Date('2026-11-30T09:00:00+07:00') },
        // Admin đã hỏi 5 lần trong ngày (>= dailyLimit=3)
        { id: 3, user_id: adminId, created_at: new Date('2026-11-30T08:10:00+07:00') },
        { id: 4, user_id: adminId, created_at: new Date('2026-11-30T08:20:00+07:00') },
        { id: 5, user_id: adminId, created_at: new Date('2026-11-30T08:30:00+07:00') },
        { id: 6, user_id: adminId, created_at: new Date('2026-11-30T08:40:00+07:00') },
        { id: 7, user_id: adminId, created_at: new Date('2026-11-30T08:50:00+07:00') },
      ],
    });

    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        now: () => fixedNow,
        env: {
          LEGAL_WIDGET_ENABLED: 'true',
          LEGAL_WIDGET_ALLOWED_USER_TYPES: 'internal',
          LEGAL_DAILY_LIMIT_PER_USER: '3',
          LEGAL_DAILY_LIMIT_ADMIN_EXEMPT: 'true',
        },
      },
    });

    const appFlagOff = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        now: () => fixedNow,
        env: { LEGAL_WIDGET_ENABLED: 'false' },
      },
    });

    try {
      // 1) Không đủ quyền (external) -> allowed=false
      const rExt = await app.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-external' },
      });
      expect(rExt.statusCode).toBe(200);
      expect(rExt.json()).toEqual({
        enabled: true,
        allowed: false,
        dailyLimit: null,
        remainingToday: null,
      });

      // 2) Tài khoản disabled (status != active) -> allowed=false
      const rDis = await app.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-disabled' },
      });
      expect(rDis.statusCode).toBe(200);
      expect(rDis.json().allowed).toBe(false);

      // 3) Cờ tắt -> enabled=false ngay cả với internal user hợp lệ
      const rOff = await appFlagOff.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(rOff.statusCode).toBe(200);
      expect(rOff.json()).toEqual({
        enabled: false,
        allowed: true,
        dailyLimit: 30,
        remainingToday: 28,
      });

      // 4) Internal user còn 1 lượt (dailyLimit=3, used=2)
      const rInt = await app.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(rInt.statusCode).toBe(200);
      expect(rInt.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: 1,
      });

      // 5) Hết hạn mức -> remainingToday = 0 (kể cả khi log vượt giới hạn)
      pool.chatLogs.push(
        { id: 8, user_id: internalId, created_at: new Date('2026-11-30T09:15:00+07:00') },
        { id: 9, user_id: internalId, created_at: new Date('2026-11-30T09:30:00+07:00') }
      );
      const rZero = await app.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(rZero.statusCode).toBe(200);
      expect(rZero.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: 0,
      });

      // 6) Admin exempt -> remainingToday = null dù có 5 log trong ngày
      const rAdmin = await app.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-admin' },
      });
      expect(rAdmin.statusCode).toBe(200);
      expect(rAdmin.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: null,
      });
    } finally {
      await app.close();
      await appFlagOff.close();
    }
  });
});

describe('Phase A — GET /api/legal/documents', () => {
  it('từ chối 401 khi chưa đăng nhập và chỉ trả đúng 2 trường { so_hieu, ten_ngan } khi đã đăng nhập', async () => {
    const pool = makeWidgetFakePool();
    const appProd = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        env: { NODE_ENV: 'production', ELIB_ALLOW_DEV_ONLY: '1' },
      },
    });
    const appDev = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        env: { NODE_ENV: 'development', ELIB_ALLOW_DEV_ONLY: '1' },
      },
    });

    try {
      const rUnauth = await appProd.inject({ method: 'GET', url: '/api/legal/documents' });
      expect(rUnauth.statusCode).toBe(401);
      expect(rUnauth.json().error.code).toBe('UNAUTHORIZED');

      // Production: ẩn dev_only=true và chỉ trả đúng 2 khóa so_hieu, ten_ngan
      const rProd = await appProd.inject({
        method: 'GET',
        url: '/api/legal/documents',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(rProd.statusCode).toBe(200);
      const prodBody = rProd.json() as { documents: Array<Record<string, unknown>> };
      expect(prodBody.documents).toEqual([
        { so_hieu: '135/2025/QH15', ten_ngan: 'Luật Xây dựng' },
      ]);
      for (const item of prodBody.documents) {
        expect(Object.keys(item).sort()).toEqual(['so_hieu', 'ten_ngan']);
      }

      // Development + ELIB_ALLOW_DEV_ONLY=1: thấy cả dev_only, vẫn chỉ đúng 2 trường
      const rDev = await appDev.inject({
        method: 'GET',
        url: '/api/legal/documents',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(rDev.statusCode).toBe(200);
      const devBody = rDev.json() as { documents: Array<Record<string, unknown>> };
      expect(devBody.documents).toEqual([
        { so_hieu: '135/2025/QH15', ten_ngan: 'Luật Xây dựng' },
        { so_hieu: '95/2025/QH15', ten_ngan: 'Luật Đường sắt' },
      ]);
      for (const item of devBody.documents) {
        expect(Object.keys(item).sort()).toEqual(['so_hieu', 'ten_ngan']);
      }
    } finally {
      await appProd.close();
      await appDev.close();
    }
  });
});

describe('Phase A — Hạn mức ngày POST /api/legal/chat (429 LEGAL_DAILY_LIMIT) & ranh giới ngày VN', () => {
  it('trả 429 LEGAL_DAILY_LIMIT khi vượt hạn mức ngày trước khi gọi chatLegal, và admin được miễn theo env', async () => {
    const internalId = USERS_BY_TOKEN['tok-internal'].id;
    const adminId = USERS_BY_TOKEN['tok-admin'].id;
    let currentNow = new Date('2026-11-30T23:59:50+07:00');

    const pool = makeWidgetFakePool({
      nowFn: () => currentNow,
      initialLogs: [
        // 2 lượt cuối ngày 30/11 giờ VN (16:58Z và 16:59Z)
        { id: 10, user_id: internalId, created_at: new Date('2026-11-30T23:58:00+07:00') },
        { id: 11, user_id: internalId, created_at: new Date('2026-11-30T23:59:30+07:00') },
        // Admin cũng đã có 3 lượt trong ngày
        { id: 12, user_id: adminId, created_at: new Date('2026-11-30T20:00:00+07:00') },
        { id: 13, user_id: adminId, created_at: new Date('2026-11-30T21:00:00+07:00') },
        { id: 14, user_id: adminId, created_at: new Date('2026-11-30T22:00:00+07:00') },
      ],
    });

    const countingEmbedder = makeCountingEmbedder();
    const fakeLlm = new FakeLlmClient();
    const appExempt = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: countingEmbedder,
        llm: fakeLlm,
        now: () => currentNow,
        env: {
          NODE_ENV: 'test',
          LEGAL_WIDGET_ENABLED: 'true',
          LEGAL_DAILY_LIMIT_PER_USER: '2',
          LEGAL_DAILY_LIMIT_ADMIN_EXEMPT: 'true',
        },
      },
    });

    const appNoExempt = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        now: () => currentNow,
        env: {
          NODE_ENV: 'test',
          LEGAL_WIDGET_ENABLED: 'true',
          LEGAL_DAILY_LIMIT_PER_USER: '2',
          LEGAL_DAILY_LIMIT_ADMIN_EXEMPT: 'false',
        },
      },
    });

    try {
      // 1) Lúc 23:59:50 giờ VN -> đã hết 2/2 lượt: widget-config báo 0 và POST /api/legal/chat bị 429 LEGAL_DAILY_LIMIT
      const cfgBefore = await appExempt.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(cfgBefore.json().remainingToday).toBe(0);

      const chatOver = await appExempt.inject({
        method: 'POST',
        url: '/api/legal/chat',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
        payload: { question: 'Câu hỏi bị chặn vì hết hạn mức' },
      });
      expect(chatOver.statusCode).toBe(429);
      expect(chatOver.json()).toMatchObject({
        error: {
          code: 'LEGAL_DAILY_LIMIT',
          details: { dailyLimit: 2, remainingToday: 0 },
        },
      });
      // Đảm bảo kiểm tra TRƯỚC khi gọi chatLegal (0 embedQuery, 0 LLM call)
      expect(countingEmbedder.queryCalls).toBe(0);
      expect(fakeLlm.calls).toBe(0);

      // 2) Admin khi exempt=true vẫn chat được dù đã có 3 lượt (> dailyLimit=2)
      const adminOk = await appExempt.inject({
        method: 'POST',
        url: '/api/legal/chat',
        cookies: { [SESSION_COOKIE]: 'tok-admin' },
        payload: { question: 'Admin hỏi vượt ngưỡng' },
      });
      expect(adminOk.statusCode).toBe(200);

      // 3) Admin khi LEGAL_DAILY_LIMIT_ADMIN_EXEMPT=false cũng bị chặn 429
      const adminBlocked = await appNoExempt.inject({
        method: 'POST',
        url: '/api/legal/chat',
        cookies: { [SESSION_COOKIE]: 'tok-admin' },
        payload: { question: 'Admin không miễn hạn mức' },
      });
      expect(adminBlocked.statusCode).toBe(429);
      expect(adminBlocked.json().error.code).toBe('LEGAL_DAILY_LIMIT');

      // 4) Qua ranh giới 00:01 ngày hôm sau giờ VN (17:01Z, UTC chưa đổi ngày) -> reset hạn mức về 2!
      currentNow = new Date('2026-12-01T00:01:00+07:00');
      const cfgAfter = await appExempt.inject({
        method: 'GET',
        url: '/api/legal/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
      });
      expect(cfgAfter.statusCode).toBe(200);
      expect(cfgAfter.json().remainingToday).toBe(2);

      const chatNewDay = await appExempt.inject({
        method: 'POST',
        url: '/api/legal/chat',
        cookies: { [SESSION_COOKIE]: 'tok-internal' },
        payload: { question: 'Câu hỏi đầu ngày mới theo giờ Việt Nam' },
      });
      expect(chatNewDay.statusCode).toBe(200);
    } finally {
      await appExempt.close();
      await appNoExempt.close();
    }
  });

  it('giữ nguyên rate limit 30 req/phút trên POST /api/legal/chat khi admin exempt gọi liên tiếp', async () => {
    const pool = makeWidgetFakePool();
    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      legalDeps: {
        embedder: makeCountingEmbedder(),
        llm: new FakeLlmClient(),
        env: {
          NODE_ENV: 'test',
          LEGAL_DAILY_LIMIT_PER_USER: '5',
          LEGAL_DAILY_LIMIT_ADMIN_EXEMPT: 'true',
        },
      },
    });

    try {
      for (let i = 0; i < 30; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/legal/chat',
          cookies: { [SESSION_COOKIE]: 'tok-admin' },
          payload: { question: `Câu hỏi ${i + 1}` },
        });
        expect(res.statusCode).toBe(200);
      }
      // Request thứ 31 trong 1 phút bị Fastify rate-limit 429 (không phải LEGAL_DAILY_LIMIT)
      const res31 = await app.inject({
        method: 'POST',
        url: '/api/legal/chat',
        cookies: { [SESSION_COOKIE]: 'tok-admin' },
        payload: { question: 'Câu hỏi thứ 31' },
      });
      expect(res31.statusCode).toBe(429);
      expect(res31.json().error?.code).not.toBe('LEGAL_DAILY_LIMIT');
    } finally {
      await app.close();
    }
  });
});
