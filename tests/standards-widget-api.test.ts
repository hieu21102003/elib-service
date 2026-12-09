import { createHash } from 'node:crypto';
import path from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE, type UserRole, type UserStatus, type UserType } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';

// Soi theo tests/legal-widget-api.test.ts (Phase A): fake pool, không cần DB thật.
// Khác legal: allowed = enabled && user active (POST /api/standards/chat trả 404
// khi cờ tắt), và mọi user active đều allowed (không lọc user_type) — quyền theo
// từng tiêu chuẩn + quota do POST /chat thực thi.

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

const USERS_BY_TOKEN: Record<string, TestUserRecord> = {
  'tok-internal': {
    id: '00000000-0000-4000-8000-000000000021',
    username: 'internal_user',
    email: 'internal@example.com',
    role: 'viewer',
    display_name: 'Nội bộ',
    user_type: 'internal',
    status: 'active',
    must_change_password: false
  },
  'tok-external': {
    id: '00000000-0000-4000-8000-000000000022',
    username: 'external_user',
    email: 'external@example.com',
    role: 'viewer',
    display_name: 'Khách ngoài',
    user_type: 'external',
    status: 'active',
    must_change_password: false
  },
  'tok-admin': {
    id: '00000000-0000-4000-8000-000000000023',
    username: 'admin_user',
    email: 'admin@example.com',
    role: 'admin',
    display_name: 'Quản trị',
    user_type: 'internal',
    status: 'active',
    must_change_password: false
  },
  'tok-disabled': {
    id: '00000000-0000-4000-8000-000000000024',
    username: 'disabled_user',
    email: 'disabled@example.com',
    role: 'viewer',
    display_name: 'Bị khóa',
    user_type: 'internal',
    status: 'disabled',
    must_change_password: false
  }
};

const TEST_CONFIG: AppConfig = {
  ...loadConfig({
    STORAGE_ROOT: path.resolve(process.cwd(), 'tmp-test-storage'),
    DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/elib_test'
  }),
  port: 0,
  host: '127.0.0.1',
  logLevel: 'silent',
  cookieSecure: false,
  previewJobEnabled: false,
  codeCheckJobEnabled: false,
  tocJobEnabled: false
};

function makeWidgetFakePool(opts?: { initialLogs?: TestChatLogRow[] }) {
  const tokenByHash = new Map<string, TestUserRecord>();
  for (const [tok, user] of Object.entries(USERS_BY_TOKEN)) {
    const hash = createHash('sha256').update(tok).digest('hex');
    tokenByHash.set(hash, user);
  }

  const chatLogs: TestChatLogRow[] = [...(opts?.initialLogs ?? [])];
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

      if (sql.includes('COUNT(*)::int AS cnt') && sql.includes('FROM standard_chat_logs')) {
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

      return { rows: [], rowCount: 0 };
    }
  };

  return pool as unknown as pg.Pool & {
    chatLogs: TestChatLogRow[];
    readonly chatLogCountQueries: number;
  };
}

describe('Stage D — GET /api/standards/widget-config', () => {
  it('chưa đăng nhập -> luôn 200 { enabled, allowed: false, dailyLimit: null, remainingToday: null }, không chạm standard_chat_logs', async () => {
    const pool = makeWidgetFakePool();
    const appOn = await createApp({
      pool,
      config: TEST_CONFIG,
      standardsChatDeps: {
        env: { STANDARDS_CHAT_ENABLED: 'true', STANDARDS_DAILY_LIMIT_PER_USER: '30' }
      }
    });
    const appOff = await createApp({
      pool,
      config: TEST_CONFIG,
      // Không đặt cờ: STANDARDS_CHAT_ENABLED mặc định tắt.
      standardsChatDeps: { env: {} }
    });

    try {
      const rOn = await appOn.inject({ method: 'GET', url: '/api/standards/widget-config' });
      expect(rOn.statusCode).toBe(200);
      expect(rOn.headers['cache-control']).toBe('private, no-store');
      expect(rOn.json()).toEqual({
        enabled: true,
        allowed: false,
        dailyLimit: null,
        remainingToday: null
      });

      const rOff = await appOff.inject({ method: 'GET', url: '/api/standards/widget-config' });
      expect(rOff.statusCode).toBe(200);
      expect(rOff.headers['cache-control']).toBe('private, no-store');
      expect(rOff.json()).toEqual({
        enabled: false,
        allowed: false,
        dailyLimit: null,
        remainingToday: null
      });
      expect(pool.chatLogCountQueries).toBe(0);
    } finally {
      await appOn.close();
      await appOff.close();
    }
  });

  it('cờ tắt -> enabled=false, allowed=false, quota null ngay cả với user active, không chạm standard_chat_logs', async () => {
    const pool = makeWidgetFakePool();
    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      standardsChatDeps: { env: { STANDARDS_CHAT_ENABLED: 'false' } }
    });

    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        enabled: false,
        allowed: false,
        dailyLimit: null,
        remainingToday: null
      });
      expect(pool.chatLogCountQueries).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('cờ bật: user active (kể cả external) được allowed kèm quota còn lại; disabled bị chặn; admin exempt remainingToday=null', async () => {
    const fixedNow = new Date('2026-12-09T10:00:00+07:00');
    const internalId = USERS_BY_TOKEN['tok-internal'].id;
    const adminId = USERS_BY_TOKEN['tok-admin'].id;

    const pool = makeWidgetFakePool({
      initialLogs: [
        { id: 1, user_id: internalId, created_at: new Date('2026-12-09T08:00:00+07:00') },
        { id: 2, user_id: internalId, created_at: new Date('2026-12-09T09:00:00+07:00') },
        // Lượt của ngày hôm qua (giờ VN) không tính vào hạn mức hôm nay.
        { id: 3, user_id: internalId, created_at: new Date('2026-12-08T23:30:00+07:00') },
        // Admin đã hỏi 5 lần trong ngày (>= dailyLimit=3) nhưng được miễn.
        { id: 4, user_id: adminId, created_at: new Date('2026-12-09T08:10:00+07:00') },
        { id: 5, user_id: adminId, created_at: new Date('2026-12-09T08:20:00+07:00') },
        { id: 6, user_id: adminId, created_at: new Date('2026-12-09T08:30:00+07:00') },
        { id: 7, user_id: adminId, created_at: new Date('2026-12-09T08:40:00+07:00') },
        { id: 8, user_id: adminId, created_at: new Date('2026-12-09T08:50:00+07:00') }
      ]
    });

    const app = await createApp({
      pool,
      config: TEST_CONFIG,
      standardsChatDeps: {
        now: () => fixedNow,
        env: {
          STANDARDS_CHAT_ENABLED: 'true',
          STANDARDS_DAILY_LIMIT_PER_USER: '3',
          STANDARDS_DAILY_LIMIT_ADMIN_EXEMPT: 'true'
        }
      }
    });

    try {
      // 1) Internal còn 1 lượt (dailyLimit=3, used=2 hôm nay)
      const rInt = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' }
      });
      expect(rInt.statusCode).toBe(200);
      expect(rInt.headers['cache-control']).toBe('private, no-store');
      expect(rInt.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: 1
      });

      // 2) External active cũng allowed (không lọc user_type như legal widget)
      const rExt = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-external' }
      });
      expect(rExt.statusCode).toBe(200);
      expect(rExt.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: 3
      });

      // 3) Tài khoản disabled (status != active) -> allowed=false, quota null
      const rDis = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-disabled' }
      });
      expect(rDis.statusCode).toBe(200);
      expect(rDis.json()).toEqual({
        enabled: true,
        allowed: false,
        dailyLimit: null,
        remainingToday: null
      });

      // 4) Hết hạn mức -> remainingToday = 0 (kể cả khi log vượt giới hạn)
      pool.chatLogs.push(
        { id: 9, user_id: internalId, created_at: new Date('2026-12-09T09:15:00+07:00') },
        { id: 10, user_id: internalId, created_at: new Date('2026-12-09T09:30:00+07:00') }
      );
      const rZero = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-internal' }
      });
      expect(rZero.statusCode).toBe(200);
      expect(rZero.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: 0
      });

      // 5) Admin exempt -> remainingToday = null dù có 5 log trong ngày
      const rAdmin = await app.inject({
        method: 'GET',
        url: '/api/standards/widget-config',
        cookies: { [SESSION_COOKIE]: 'tok-admin' }
      });
      expect(rAdmin.statusCode).toBe(200);
      expect(rAdmin.json()).toEqual({
        enabled: true,
        allowed: true,
        dailyLimit: 3,
        remainingToday: null
      });
    } finally {
      await app.close();
    }
  });
});
