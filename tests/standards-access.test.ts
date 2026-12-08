import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import {
  canDownloadOriginal,
  SESSION_COOKIE,
  type CurrentUser,
  type DocumentAccessRow,
  type UserRole
} from '../src/auth/session.js';
import { visibleInList } from '../src/documents/visibility.js';
import { assertSafeTestDatabase, resolveTestDatabaseUrl } from '../src/legal/db-safety.js';
import { canPreview, canViewFull } from '../src/previews/permissions.js';
import {
  canAccessStandardContent,
  countAccessibleStandards,
  grantStandardAccess,
  listAccessibleStandardChunks,
  listAccessibleStandards,
  listStandardAccessGrants,
  revokeStandardAccess,
  STANDARD_NOT_FOUND_MESSAGE,
  visibleStandardContentsWhere,
  type DistributionScope,
  type StandardAccessGrantRow,
  type StandardAccessTarget
} from '../src/standards/access.js';
import {
  findAccessibleStandardByCode,
  findStandardByCode,
  lookupAccessibleStandardByCode,
  lookupByCode
} from '../src/standards/repository.js';
import {
  executeStandardGrantsCommand,
  parseStandardGrantsArgs
} from '../src/scripts/standard-grants.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const EDITOR_ID = '33333333-3333-4333-8333-333333333333';
const INT_VIEWER_ID = '44444444-4444-4444-8444-444444444444';
const EXT_GRANTED_ID = '55555555-5555-4555-8555-555555555555';
const EXT_NO_GRANT_ID = '66666666-6666-4666-8666-666666666666';
const DISABLED_ID = '77777777-7777-4777-8777-777777777777';
const PENDING_ID = '88888888-8888-4888-8888-888888888888';

const STD_INTERNAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const STD_RESTRICTED_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const STD_PUBLIC_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const STD_STUB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const DOC_RESTRICTED_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

const NOW = new Date('2026-12-08T12:00:00Z');
const FUTURE = new Date('2027-01-01T00:00:00Z');
const PAST = new Date('2026-01-01T00:00:00Z');

const hashToken = (raw: string) => createHash('sha256').update(raw).digest('hex');

function makeUser(
  role: UserRole,
  id: string,
  userType: CurrentUser['userType'],
  status: CurrentUser['status'] = 'active'
): CurrentUser {
  return {
    id,
    username: null,
    email: `${id.slice(0, 4)}@congty.vn`,
    role,
    displayName: null,
    userType,
    status,
    mustChangePassword: false
  };
}

const USERS = {
  anonymous: null,
  disabled: makeUser('viewer', DISABLED_ID, 'internal', 'disabled'),
  pending: makeUser('viewer', PENDING_ID, null, 'pending'),
  internalViewer: makeUser('viewer', INT_VIEWER_ID, 'internal', 'active'),
  editor: makeUser('editor', EDITOR_ID, 'internal', 'active'),
  admin: makeUser('admin', ADMIN_ID, 'internal', 'active'),
  extGranted: makeUser('viewer', EXT_GRANTED_ID, 'external', 'active'),
  extNoGrant: makeUser('viewer', EXT_NO_GRANT_ID, 'external', 'active')
};

function makeGrant(
  overrides: Partial<StandardAccessGrantRow> = {}
): StandardAccessGrantRow {
  return {
    id: randomUUID(),
    user_id: EXT_GRANTED_ID,
    standard_id: STD_RESTRICTED_ID,
    standard_base_key: null,
    granted_by: ADMIN_ID,
    granted_at: new Date('2026-12-01T00:00:00Z'),
    expires_at: null,
    revoked_at: null,
    revoked_by: null,
    note: null,
    ...overrides
  };
}

describe('visibleStandardContentsWhere — cấu trúc SQL & tham số (A2)', () => {
  it('dùng EXISTS trên standard_access_grants (không JOIN), hỗ trợ startParam và excludeStub', () => {
    const f1 = visibleStandardContentsWhere(USERS.extGranted, 1, 's');
    expect(f1.params).toEqual([EXT_GRANTED_ID, 'viewer', 'external']);
    expect(f1.sql).toContain('EXISTS (');
    expect(f1.sql).toContain('FROM standard_access_grants g');
    expect(f1.sql).not.toMatch(/JOIN\s+standard_access_grants/i);
    expect(f1.sql).toContain("s.detail_level <> 'stub'");
    expect(f1.sql).toContain("s.distribution_scope = 'restricted_external'");
    expect(f1.sql).toContain('$1::uuid');
    expect(f1.sql).toContain('$2::text');
    expect(f1.sql).toContain('$3::text');

    const f5 = visibleStandardContentsWhere(USERS.anonymous, 5, 'st', { excludeStub: false });
    expect(f5.params).toEqual([null, null, null]);
    expect(f5.sql).not.toContain("detail_level <> 'stub'");
    expect(f5.sql).toContain('$5::uuid');
    expect(f5.sql).toContain('$6::text');
    expect(f5.sql).toContain('$7::text');
  });

  it('tài khoản không active được quy về null params (như chưa đăng nhập)', () => {
    expect(visibleStandardContentsWhere(USERS.disabled).params).toEqual([null, null, null]);
    expect(visibleStandardContentsWhere(USERS.pending).params).toEqual([null, null, null]);
  });
});

describe('canAccessStandardContent — ma trận quyền A1/A2 (tài khoản × scope × document × stub)', () => {
  const stdInternal: StandardAccessTarget = {
    id: STD_INTERNAL_ID,
    base_key: 'TCVN9143',
    detail_level: 'full',
    distribution_scope: 'internal_only'
  };
  const stdRestricted: StandardAccessTarget = {
    id: STD_RESTRICTED_ID,
    base_key: 'TCVN9386-1',
    detail_level: 'full',
    distribution_scope: 'restricted_external'
  };
  const stdPublic: StandardAccessTarget = {
    id: STD_PUBLIC_ID,
    base_key: 'TCVN1',
    detail_level: 'summary',
    distribution_scope: 'public'
  };
  const stdStub: StandardAccessTarget = {
    id: STD_STUB_ID,
    base_key: 'TCVN9999',
    detail_level: 'stub',
    distribution_scope: 'public'
  };

  it('không có document gắn kèm: internal mặc định xem mọi scope; external chỉ public hoặc restricted_external có grant', () => {
    const activeGrants = [
      makeGrant({ user_id: EXT_GRANTED_ID, standard_id: STD_RESTRICTED_ID }),
      // Grant cố tình gắn vào internal_only vẫn KHÔNG mở được cho external
      makeGrant({ user_id: EXT_GRANTED_ID, standard_id: STD_INTERNAL_ID })
    ];

    expect(canAccessStandardContent(USERS.anonymous, stdInternal, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.anonymous, stdRestricted, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.anonymous, stdPublic, activeGrants, [], { now: NOW })).toBe(true);

    expect(canAccessStandardContent(USERS.disabled, stdInternal, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.pending, stdRestricted, activeGrants, [], { now: NOW })).toBe(false);

    expect(canAccessStandardContent(USERS.internalViewer, stdInternal, activeGrants, [], { now: NOW })).toBe(true);
    expect(canAccessStandardContent(USERS.internalViewer, stdRestricted, activeGrants, [], { now: NOW })).toBe(true);
    expect(canAccessStandardContent(USERS.internalViewer, stdPublic, activeGrants, [], { now: NOW })).toBe(true);

    expect(canAccessStandardContent(USERS.extNoGrant, stdInternal, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extNoGrant, stdRestricted, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extNoGrant, stdPublic, activeGrants, [], { now: NOW })).toBe(true);

    expect(canAccessStandardContent(USERS.extGranted, stdInternal, activeGrants, [], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, activeGrants, [], { now: NOW })).toBe(true);
    expect(canAccessStandardContent(USERS.extGranted, stdPublic, activeGrants, [], { now: NOW })).toBe(true);
  });

  it('hỗ trợ grant theo base_key, hạn dùng expires_at và thu hồi revoked_at', () => {
    const byBaseKey = makeGrant({
      standard_id: null,
      standard_base_key: 'TCVN9386-1',
      expires_at: FUTURE
    });
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, [byBaseKey], [], { now: NOW })).toBe(true);

    const expired = makeGrant({ standard_id: STD_RESTRICTED_ID, expires_at: PAST });
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, [expired], [], { now: NOW })).toBe(false);

    const revoked = makeGrant({ standard_id: STD_RESTRICTED_ID, revoked_at: NOW });
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, [revoked], [], { now: NOW })).toBe(false);
  });

  it('bản stub luôn bị loại khỏi truy xuất nội dung (kể cả public + admin)', () => {
    expect(canAccessStandardContent(USERS.admin, stdStub, [], [], { now: NOW })).toBe(false);
    expect(
      canAccessStandardContent(USERS.admin, stdStub, [], [], { now: NOW, excludeStub: false })
    ).toBe(true);
  });

  it('ghép với documents.visibility: draft/hidden/private chặn chặt, published+internal cho phép external có grant đọc nội dung', () => {
    const grants = [makeGrant({ user_id: EXT_GRANTED_ID, standard_id: STD_RESTRICTED_ID })];

    const draftDoc: DocumentAccessRow = {
      status: 'draft',
      visibility: 'internal',
      created_by: OWNER_ID,
      standard_id: STD_RESTRICTED_ID
    };
    expect(canAccessStandardContent(USERS.internalViewer, stdRestricted, grants, [draftDoc], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, grants, [draftDoc], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.editor, stdRestricted, grants, [draftDoc], { now: NOW })).toBe(true);
    expect(canAccessStandardContent(USERS.admin, stdRestricted, grants, [draftDoc], { now: NOW })).toBe(true);

    const hiddenDoc: DocumentAccessRow = { ...draftDoc, status: 'hidden' };
    expect(canAccessStandardContent(USERS.internalViewer, stdRestricted, grants, [hiddenDoc], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, grants, [hiddenDoc], { now: NOW })).toBe(false);

    const privateDoc: DocumentAccessRow = {
      status: 'published',
      visibility: 'private',
      created_by: OWNER_ID,
      standard_id: STD_RESTRICTED_ID
    };
    expect(canAccessStandardContent(USERS.internalViewer, stdRestricted, grants, [privateDoc], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, grants, [privateDoc], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.admin, stdRestricted, grants, [privateDoc], { now: NOW })).toBe(true);

    const publishedInternal: DocumentAccessRow = {
      status: 'published',
      visibility: 'internal',
      created_by: OWNER_ID,
      standard_id: STD_RESTRICTED_ID
    };
    expect(canAccessStandardContent(USERS.anonymous, stdRestricted, grants, [publishedInternal], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extNoGrant, stdRestricted, grants, [publishedInternal], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdRestricted, grants, [publishedInternal], { now: NOW })).toBe(true);
    expect(canAccessStandardContent(USERS.internalViewer, stdRestricted, grants, [publishedInternal], { now: NOW })).toBe(true);

    // Chặt nhất thắng: document published+public nhưng standard là internal_only -> anonymous/external vẫn bị chặn
    const publishedPublic: DocumentAccessRow = {
      status: 'published',
      visibility: 'public',
      created_by: OWNER_ID,
      standard_id: STD_INTERNAL_ID
    };
    expect(canAccessStandardContent(USERS.anonymous, stdInternal, grants, [publishedPublic], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.extGranted, stdInternal, grants, [publishedPublic], { now: NOW })).toBe(false);
    expect(canAccessStandardContent(USERS.internalViewer, stdInternal, grants, [publishedPublic], { now: NOW })).toBe(true);
  });
});

interface FakeStandardRecord extends Record<string, unknown> {
  id: string;
  normalized_code: string;
  base_key: string;
  code_key_raw: string | null;
  code_display: string;
  title_vi: string | null;
  title_en: string | null;
  year: number | null;
  status: 'Active' | 'Withdrawn' | 'Unknown';
  detail_level: 'stub' | 'summary' | 'full' | 'manual';
  distribution_scope: DistributionScope;
  is_amendment: boolean;
  is_draft: boolean;
  needs_review: boolean;
  created_at: Date;
  updated_at: Date;
}

class AccessFakePool {
  tokens = new Map<string, CurrentUser>();
  users = new Map<string, { id: string; email: string; user_type: CurrentUser['userType']; status: CurrentUser['status'] }>();
  standards: FakeStandardRecord[] = [];
  documents: Array<DocumentAccessRow & { id: string; title: string; price: string | null; current_file_id: string | null; created_at: Date; updated_at: Date }> = [];
  grants: StandardAccessGrantRow[] = [];
  lastSqlLog: string[] = [];

  addUser(user: CurrentUser): string {
    this.users.set(user.id, {
      id: user.id,
      email: user.email,
      user_type: user.userType,
      status: user.status
    });
    const raw = `token-${user.id}`;
    this.tokens.set(hashToken(raw), user);
    return raw;
  }

  private userFromParams(params: unknown[], startIdx: number): CurrentUser | null {
    const id = params[startIdx] as string | null;
    if (!id) return null;
    const role = (params[startIdx + 1] as UserRole | null) ?? 'viewer';
    const userType = (params[startIdx + 2] as CurrentUser['userType']) ?? null;
    return makeUser(role, id, userType, 'active');
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    this.lastSqlLog.push(s);

    if (s.includes('FROM sessions')) {
      const user = this.tokens.get(String(params[0]));
      return {
        rows: user
          ? [{
              id: user.id,
              username: user.username,
              email: user.email,
              role: user.role,
              display_name: user.displayName,
              status: user.status,
              user_type: user.userType,
              must_change_password: user.mustChangePassword
            }]
          : []
      };
    }

    if (s.startsWith('SELECT id, user_type, status FROM users WHERE id = $1')) {
      const u = this.users.get(String(params[0]));
      return { rows: u ? [u] : [] };
    }

    if (s.startsWith('SELECT id FROM users WHERE lower(email) = lower($1)')) {
      const target = String(params[0]).toLowerCase();
      const u = [...this.users.values()].find((x) => x.email.toLowerCase() === target);
      return { rows: u ? [{ id: u.id }] : [] };
    }

    if (s.startsWith('SELECT id, normalized_code, distribution_scope FROM standards WHERE id = $1')) {
      const std = this.standards.find((x) => x.id === params[0]);
      return {
        rows: std
          ? [{ id: std.id, normalized_code: std.normalized_code, distribution_scope: std.distribution_scope }]
          : []
      };
    }

    if (s.startsWith('SELECT id, distribution_scope, detail_level FROM standards WHERE base_key = $1')) {
      const matches = this.standards
        .filter((x) => x.base_key === params[0])
        .map((x) => ({ id: x.id, distribution_scope: x.distribution_scope, detail_level: x.detail_level }));
      return { rows: matches };
    }

    if (s.startsWith('INSERT INTO standard_access_grants')) {
      const row: StandardAccessGrantRow = {
        id: randomUUID(),
        user_id: String(params[0]),
        standard_id: (params[1] as string | null) ?? null,
        standard_base_key: (params[2] as string | null) ?? null,
        granted_by: (params[3] as string | null) ?? null,
        granted_at: new Date(),
        expires_at: params[4] ? new Date(String(params[4])) : null,
        revoked_at: null,
        revoked_by: null,
        note: (params[5] as string | null) ?? null
      };
      this.grants.push(row);
      return { rows: [row as unknown as Record<string, unknown>] };
    }

    if (s.startsWith('UPDATE standard_access_grants')) {
      const revokedIds: Array<{ id: string }> = [];
      for (const g of this.grants) {
        if (g.revoked_at !== null) continue;
        const match =
          s.includes('WHERE id = $1')
            ? g.id === params[0]
            : s.includes('AND standard_id = $2')
              ? g.user_id === params[0] && g.standard_id === params[1]
              : g.user_id === params[0] && g.standard_base_key === params[1];
        if (match) {
          g.revoked_at = new Date();
          g.revoked_by = (s.includes('WHERE id = $1') ? params[1] : params[2]) as string | null;
          revokedIds.push({ id: g.id });
        }
      }
      return { rows: revokedIds };
    }

    // Pre-check của grantStandardAccess: grant chưa thu hồi cho cùng (user, target)
    if (s.startsWith('SELECT id, expires_at FROM standard_access_grants')) {
      const rows = this.grants
        .filter(
          (g) =>
            g.user_id === params[0] &&
            g.revoked_at === null &&
            (g.standard_id ?? null) === (params[1] ?? null) &&
            (g.standard_base_key ?? null) === (params[2] ?? null)
        )
        .sort((a, b) => b.granted_at.getTime() - a.granted_at.getTime())
        .slice(0, 1);
      return { rows: rows as unknown as Record<string, unknown>[] };
    }

    if (s.startsWith('SELECT * FROM standard_access_grants')) {
      let rows = [...this.grants];
      if (s.includes('revoked_at IS NULL')) {
        const now = Date.now();
        rows = rows.filter((g) => g.revoked_at === null && (!g.expires_at || g.expires_at.getTime() > now));
      }
      return { rows: rows as unknown as Record<string, unknown>[] };
    }

    // Truy vấn findStandardByCode (không enforceAccess -> không có alias s)
    if (s.startsWith('SELECT * FROM standards WHERE normalized_code = ANY($1)')) {
      const candidates = params[0] as string[];
      const matches = this.standards.filter(
        (x) => candidates.includes(x.normalized_code) || (x.code_key_raw !== null && candidates.includes(x.code_key_raw))
      );
      return { rows: matches.slice(0, 1) };
    }

    // Truy vấn findStandardByCode (có enforceAccess -> SELECT s.* FROM standards s)
    if (s.startsWith('SELECT s.* FROM standards s WHERE (s.normalized_code = ANY($1)')) {
      const candidates = params[0] as string[];
      const user = this.userFromParams(params, 2);
      const matches = this.standards.filter((std) => {
        if (!candidates.includes(std.normalized_code) && !(std.code_key_raw && candidates.includes(std.code_key_raw))) {
          return false;
        }
        const docs = this.documents.filter((d) => d.standard_id === std.id);
        return canAccessStandardContent(user, std, this.grants, docs);
      });
      return { rows: matches.slice(0, 1) };
    }

    // Truy vấn lookupByCode (không enforceAccess -> giữ nguyên SQL cũ)
    if (s.startsWith('SELECT * FROM standards WHERE normalized_code = $1 OR code_key_raw = $1')) {
      const matches = this.standards.filter(
        (std) => std.normalized_code === params[0] || std.code_key_raw === params[0]
      );
      return { rows: matches };
    }

    // Truy vấn lookupByCode (có enforceAccess -> SELECT s.* FROM standards s)
    if (s.startsWith('SELECT s.* FROM standards s WHERE (s.normalized_code = $1 OR s.code_key_raw = $1)')) {
      const user = this.userFromParams(params, 1);
      const matches = this.standards.filter((std) => {
        if (std.normalized_code !== params[0] && std.code_key_raw !== params[0]) return false;
        const docs = this.documents.filter((d) => d.standard_id === std.id);
        return canAccessStandardContent(user, std, this.grants, docs);
      });
      return { rows: matches };
    }

    if (s.startsWith('SELECT s.* FROM standards s WHERE s.normalized_code LIKE $1')) {
      return { rows: [] };
    }

    if (s.startsWith('SELECT s.* FROM standards s WHERE (s.base_key = $1 OR s.code_key_raw = $2)')) {
      const user = this.userFromParams(params, 2);
      const matches = this.standards.filter((std) => {
        if (std.base_key !== params[0] && std.code_key_raw !== params[1]) return false;
        const docs = this.documents.filter((d) => d.standard_id === std.id);
        return canAccessStandardContent(user, std, this.grants, docs);
      });
      return { rows: matches };
    }

    if (s.startsWith('SELECT s.* FROM standards s WHERE (')) {
      return { rows: [] };
    }

    if (s.startsWith('SELECT source, detail_url, fetched_at FROM standard_sources')) return { rows: [] };
    if (s.includes('FROM standard_relations r') && s.includes('UNION ALL')) return { rows: [] };

    if (s.startsWith('SELECT count(*)::int AS total FROM standards s WHERE')) {
      const user = this.userFromParams(params, 0);
      const total = this.standards.filter((std) => {
        const docs = this.documents.filter((d) => d.standard_id === std.id);
        return canAccessStandardContent(user, std, this.grants, docs);
      }).length;
      return { rows: [{ total }] };
    }

    // Route GET /api/standards/:code/files và GET /api/documents/:id/preview
    if (s.includes('FROM documents WHERE standard_id = $1')) {
      const doc = this.documents.find((d) => d.standard_id === params[0]);
      return { rows: doc ? [doc as unknown as Record<string, unknown>] : [] };
    }
    if (s.includes('FROM documents d LEFT JOIN LATERAL')) {
      const doc = this.documents.find((d) => d.id === params[0]);
      return {
        rows: doc
          ? [{
              doc_id: doc.id,
              status: doc.status,
              visibility: doc.visibility,
              standard_id: doc.standard_id,
              created_by: doc.created_by,
              file_id: 'file-1',
              version: 1,
              storage_path: 'doc/1.pdf',
              original_filename: 'std.pdf',
              mime_type: 'application/pdf',
              file_size: '100',
              checksum_sha256: 'a'.repeat(64),
              page_count: 5,
              preview_path: null,
              preview_pages: null,
              preview_status: 'pending'
            }]
          : []
      };
    }

    throw new Error(`AccessFakePool: SQL chưa mô phỏng: ${s}`);
  }

  asPool(): pg.Pool {
    return this as unknown as pg.Pool;
  }
}

function makeFakeStd(overrides: Partial<FakeStandardRecord> = {}): FakeStandardRecord {
  const now = new Date('2026-12-08T00:00:00Z');
  return {
    id: STD_RESTRICTED_ID,
    normalized_code: 'TCVN9386-1:2012',
    base_key: 'TCVN9386-1',
    code_key_raw: 'TCVN9386-1:2012',
    code_display: 'TCVN 9386-1:2012',
    title_vi: 'Thiết kế công trình chịu động đất',
    title_en: null,
    year: 2012,
    status: 'Active',
    detail_level: 'full',
    distribution_scope: 'restricted_external',
    is_amendment: false,
    is_draft: false,
    needs_review: false,
    created_at: now,
    updated_at: now,
    ...overrides
  };
}

describe('grantStandardAccess / revokeStandardAccess / CLI standard-grants (FakePool)', () => {
  it('chặn cấp quyền cho external khi distribution_scope = internal_only, cho phép khi restricted_external', async () => {
    const db = new AccessFakePool();
    db.addUser(USERS.admin);
    db.addUser(USERS.extGranted);
    db.standards.push(
      makeFakeStd({
        id: STD_INTERNAL_ID,
        normalized_code: 'TCVN9143:2022',
        base_key: 'TCVN9143',
        distribution_scope: 'internal_only'
      }),
      makeFakeStd({
        id: STD_RESTRICTED_ID,
        normalized_code: 'TCVN9386-1:2012',
        base_key: 'TCVN9386-1',
        distribution_scope: 'restricted_external'
      })
    );

    await expect(
      grantStandardAccess(db.asPool(), {
        userId: EXT_GRANTED_ID,
        standardId: STD_INTERNAL_ID,
        grantedBy: ADMIN_ID
      })
    ).rejects.toThrow(/internal_only/);

    await expect(
      grantStandardAccess(db.asPool(), {
        userId: EXT_GRANTED_ID,
        standardBaseKey: 'TCVN9143',
        grantedBy: ADMIN_ID
      })
    ).rejects.toThrow(/không có phiên bản nào/);

    await expect(
      grantStandardAccess(db.asPool(), {
        userId: EXT_GRANTED_ID,
        standardId: STD_RESTRICTED_ID,
        standardBaseKey: 'TCVN9386-1'
      })
    ).rejects.toThrow(/đúng một trong hai/);

    await expect(
      grantStandardAccess(db.asPool(), {
        userId: EXT_GRANTED_ID,
        standardId: STD_RESTRICTED_ID,
        expiresAt: PAST,
        now: NOW
      })
    ).rejects.toThrow(/lớn hơn thời điểm hiện tại/);

    const grant = await grantStandardAccess(db.asPool(), {
      userId: EXT_GRANTED_ID,
      standardId: STD_RESTRICTED_ID,
      grantedBy: ADMIN_ID,
      expiresAt: FUTURE,
      now: NOW
    });
    expect(grant.user_id).toBe(EXT_GRANTED_ID);
    expect(grant.standard_id).toBe(STD_RESTRICTED_ID);

    const active = await listStandardAccessGrants(db.asPool(), { userId: EXT_GRANTED_ID });
    expect(active).toHaveLength(1);

    const revoked = await revokeStandardAccess(db.asPool(), {
      userId: EXT_GRANTED_ID,
      standardId: STD_RESTRICTED_ID,
      revokedBy: ADMIN_ID
    });
    expect(revoked.revokedCount).toBe(1);
    expect(await listStandardAccessGrants(db.asPool(), { userId: EXT_GRANTED_ID })).toHaveLength(0);
  });

  it('cấp lại sau khi hết hạn: thu hồi grant cũ rồi cấp mới; cấp trùng khi còn hiệu lực bị từ chối rõ nghĩa', async () => {
    const db = new AccessFakePool();
    db.addUser(USERS.admin);
    db.addUser(USERS.extGranted);
    db.standards.push(makeFakeStd());

    const first = await grantStandardAccess(db.asPool(), {
      userId: EXT_GRANTED_ID,
      standardId: STD_RESTRICTED_ID,
      grantedBy: ADMIN_ID,
      expiresAt: FUTURE,
      now: NOW
    });

    // Cấp trùng khi grant cũ còn hiệu lực -> lỗi rõ nghĩa, không phải lỗi PG thô
    await expect(
      grantStandardAccess(db.asPool(), {
        userId: EXT_GRANTED_ID,
        standardId: STD_RESTRICTED_ID,
        grantedBy: ADMIN_ID,
        now: NOW
      })
    ).rejects.toThrow(/đang hiệu lực/);

    // Hết hạn -> cấp lại được, grant cũ bị thu hồi (không chặn INSERT mới)
    db.grants[0].expires_at = PAST;
    const second = await grantStandardAccess(db.asPool(), {
      userId: EXT_GRANTED_ID,
      standardId: STD_RESTRICTED_ID,
      grantedBy: ADMIN_ID,
      now: NOW
    });
    expect(second.id).not.toBe(first.id);
    expect(db.grants.find((g) => g.id === first.id)?.revoked_at).not.toBeNull();
    expect(await listStandardAccessGrants(db.asPool(), { userId: EXT_GRANTED_ID })).toHaveLength(1);
  });

  it('parseStandardGrantsArgs và executeStandardGrantsCommand hoạt động cho grant / revoke / list', async () => {
    const parsed = parseStandardGrantsArgs([
      'grant',
      '--user-email',
      USERS.extGranted.email,
      '--standard-code',
      'TCVN 9386-1:2012',
      '--granted-by-email',
      USERS.admin.email,
      '--note',
      'Hợp đồng số 01'
    ]);
    expect(parsed.command).toBe('grant');
    expect(parsed.standardCode).toBe('TCVN 9386-1:2012');

    expect(() => parseStandardGrantsArgs(['grant', '--user-id', EXT_GRANTED_ID])).toThrow();
    expect(() => parseStandardGrantsArgs(['unknown'])).toThrow();

    const db = new AccessFakePool();
    db.addUser(USERS.admin);
    db.addUser(USERS.extGranted);
    db.standards.push(makeFakeStd());

    const created = (await executeStandardGrantsCommand(db.asPool(), parsed)) as StandardAccessGrantRow;
    expect(created.standard_id).toBe(STD_RESTRICTED_ID);

    const listed = (await executeStandardGrantsCommand(
      db.asPool(),
      parseStandardGrantsArgs(['list', '--user-email', USERS.extGranted.email])
    )) as StandardAccessGrantRow[];
    expect(listed).toHaveLength(1);

    const revoked = (await executeStandardGrantsCommand(
      db.asPool(),
      parseStandardGrantsArgs(['revoke', '--grant-id', created.id, '--revoked-by-id', ADMIN_ID])
    )) as { revokedCount: number };
    expect(revoked.revokedCount).toBe(1);
  });
});

describe('Ranh giới A2: grant không lộ PDF gốc & thông điệp không tiết lộ sự tồn tại (app.inject + FakePool)', () => {
  it('external có grant xem được nội dung restricted_external nhưng GET /api/standards/:code/files vẫn ẩn document và /preview bị 403', async () => {
    const db = new AccessFakePool();
    const extToken = db.addUser(USERS.extGranted);
    db.standards.push(makeFakeStd());
    db.documents.push({
      id: DOC_RESTRICTED_ID,
      title: 'TCVN 9386-1:2012',
      visibility: 'internal',
      status: 'published',
      price: null,
      standard_id: STD_RESTRICTED_ID,
      current_file_id: 'file-1',
      created_by: OWNER_ID,
      created_at: new Date(),
      updated_at: new Date()
    });
    await grantStandardAccess(db.asPool(), {
      userId: EXT_GRANTED_ID,
      standardId: STD_RESTRICTED_ID
    });

    // 1. Đường đọc nội dung tiêu chuẩn: CHO PHÉP với external có grant
    const accessible = await findAccessibleStandardByCode(
      db.asPool(),
      USERS.extGranted,
      'TCVN 9386-1:2012'
    );
    expect(accessible?.id).toBe(STD_RESTRICTED_ID);
    const lookupOk = await lookupAccessibleStandardByCode(
      db.asPool(),
      USERS.extGranted,
      'TCVN 9386-1:2012'
    );
    expect(lookupOk?.standard.id).toBe(STD_RESTRICTED_ID);

    // 2. Đường đọc file PDF gốc / bản xem trước: VẪN CHẶN hoàn toàn
    const docRow = db.documents[0];
    expect(visibleInList(USERS.extGranted, docRow)).toBe(false);
    expect(canPreview(USERS.extGranted, docRow)).toBe(false);
    expect(canViewFull(USERS.extGranted, docRow)).toBe(false);
    expect(canDownloadOriginal(USERS.extGranted, docRow)).toBe(false);

    const app = await createApp({
      pool: db.asPool(),
      config: { ...loadConfig(), logLevel: 'silent' }
    });
    try {
      const filesRes = await app.inject({
        method: 'GET',
        url: '/api/standards/TCVN%209386-1:2012/files',
        headers: { cookie: `${SESSION_COOKIE}=${extToken}` }
      });
      expect(filesRes.statusCode).toBe(200);
      expect(filesRes.json().document).toBeNull();
      expect(filesRes.json().versions).toEqual([]);

      const previewRes = await app.inject({
        method: 'GET',
        url: `/api/documents/${DOC_RESTRICTED_ID}/preview`,
        headers: { cookie: `${SESSION_COOKIE}=${extToken}` }
      });
      expect(previewRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('tiêu chuẩn ngoài quyền và tiêu chuẩn không tồn tại trả về cùng null & thông điệp thống nhất', async () => {
    const db = new AccessFakePool();
    db.standards.push(
      makeFakeStd({
        id: STD_INTERNAL_ID,
        normalized_code: 'TCVN9143:2022',
        base_key: 'TCVN9143',
        distribution_scope: 'internal_only'
      })
    );

    const unauthorized = await findAccessibleStandardByCode(
      db.asPool(),
      USERS.extNoGrant,
      'TCVN 9143:2022'
    );
    const missing = await findAccessibleStandardByCode(
      db.asPool(),
      USERS.extNoGrant,
      'TCVN 999999:2099'
    );
    expect(unauthorized).toBeNull();
    expect(missing).toBeNull();

    // Đường không bật enforceAccess (nội bộ / metadata) vẫn giữ nguyên hành vi
    const unguarded = await findStandardByCode(db.asPool(), 'TCVN 9143:2022');
    expect(unguarded?.id).toBe(STD_INTERNAL_ID);
    const unguardedLookup = await lookupByCode(db.asPool(), 'TCVN 9143:2022');
    expect(unguardedLookup?.standard.id).toBe(STD_INTERNAL_ID);
    expect(STANDARD_NOT_FOUND_MESSAGE).toBe('Không tìm thấy tiêu chuẩn');
  });
});

// =============================================================================
// Kiểm thử SQL thật trên PostgreSQL TEST (chỉ chạy khi ELIB_RUN_DB_TESTS=1)
// =============================================================================
const testDbUrl = resolveTestDatabaseUrl();
const hasDb = !!testDbUrl && process.env.ELIB_RUN_DB_TESTS === '1';

describe.skipIf(!hasDb)('Standards RAG A1/A2 — kiểm thử SQL thật trên PostgreSQL TEST', () => {
  it('lọc 3 loại tài khoản trước COUNT/LIMIT, không nhân dòng khi trùng grant, xử lý draft vs published và chunks', async () => {
    const pool = createPool(testDbUrl!);
    const migrationsDir = path.resolve(process.cwd(), 'migrations');

    try {
      await assertSafeTestDatabase(pool, testDbUrl!);

      const stdReg = await pool.query<{ tbl: string | null }>("SELECT to_regclass('public.standards') AS tbl");
      if (stdReg.rows[0]?.tbl) {
        const realStd = await pool.query<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM standards WHERE normalized_code NOT LIKE 'TEST%'"
        );
        if (realStd.rows[0].cnt > 0) {
          throw new Error(
            `[AN TOÀN DB] Từ chối chạy test A2 trên DB có ${realStd.rows[0].cnt} bản ghi standards thật.`
          );
        }
      }

      const files = ['001_init.sql', '002_search.sql', '003_standards.sql', '004_previews.sql', '005_user_registration.sql', '006_members_visibility.sql', '007_standard_files.sql', '013_standards_rag_stage_a.sql'];
      for (const f of files) {
        await pool.query(readFileSync(path.join(migrationsDir, f), 'utf8'));
      }

      // Tạo 3 loại tài khoản thật: nội bộ, external có grant, external không có grant
      const insertUser = async (email: string, userType: 'internal' | 'external') => {
        const res = await pool.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, role, status, user_type)
           VALUES ($1, 'hash', 'viewer', 'active', $2)
           RETURNING id`,
          [email, userType]
        );
        return makeUser('viewer', res.rows[0].id, userType, 'active');
      };
      const uInternal = await insertUser('test-a2-int@example.invalid', 'internal');
      const uExtGranted = await insertUser('test-a2-ext1@example.invalid', 'external');
      const uExtNoGrant = await insertUser('test-a2-ext2@example.invalid', 'external');
      // Chủ sở hữu riêng của 2 document dưới đây (khác uInternal): để draft chặn đúng
      // "internal không phải chủ" theo visibleDocumentsWhere. Nếu để created_by =
      // uInternal thì chính uInternal là chủ draft nên vẫn thấy TESTA2-3 (count ra 3).
      const uOwner = await insertUser('test-a2-owner@example.invalid', 'internal');

      // Tạo 4 tiêu chuẩn: internal_only, restricted_external (published), restricted_external (draft), stub
      const insertStd = async (code: string, base: string, scope: DistributionScope, detail: 'full' | 'stub' = 'full') => {
        const r = await pool.query<{ id: string }>(
          `INSERT INTO standards (normalized_code, base_key, code_display, status, detail_level, distribution_scope)
           VALUES ($1, $2, $1, 'Active', $3, $4)
           RETURNING id`,
          [code, base, detail, scope]
        );
        return r.rows[0].id;
      };
      const idInt = await insertStd('TESTA2-1:2024', 'TESTA2-1', 'internal_only');
      const idPubExt = await insertStd('TESTA2-2:2024', 'TESTA2-2', 'restricted_external');
      const idDraftExt = await insertStd('TESTA2-3:2024', 'TESTA2-3', 'restricted_external');
      const idStub = await insertStd('TESTA2-4:2024', 'TESTA2-4', 'public', 'stub');

      // Gắn document published+internal cho TESTA2-2 và draft+internal cho TESTA2-3
      // (created_by = uOwner, khác uInternal, để draft chặn internal không phải chủ)
      await pool.query(
        `INSERT INTO documents (title, slug, visibility, status, standard_id, created_by)
         VALUES ('Doc Published', 'test-a2-pub', 'internal', 'published', $1, $3),
                ('Doc Draft', 'test-a2-draft', 'internal', 'draft', $2, $3)`,
        [idPubExt, idDraftExt, uOwner.id]
      );

      // Chèn chunk cho TESTA2-1 và TESTA2-2
      await pool.query(
        `INSERT INTO standard_chunks
           (standard_id, chunk_key, position, chunk_type, section_role, heading_path, content, token_count, pdf_page_start, pdf_page_end, pipeline_version)
         VALUES ($1, 'c1', 1, 'text', 'main', '4.1', 'Nội dung nội bộ', 10, 1, 1, 'v1'),
                ($2, 'c1', 1, 'text', 'main', '4.1', 'Nội dung được cấp quyền', 12, 1, 1, 'v1')`,
        [idInt, idPubExt]
      );

      // Cấp CẢ HAI grant (standard_id + base_key) cho TESTA2-2 để xác minh EXISTS không nhân đôi COUNT
      await grantStandardAccess(pool, { userId: uExtGranted.id, standardId: idPubExt });
      await grantStandardAccess(pool, { userId: uExtGranted.id, standardBaseKey: 'TESTA2-2' });
      await grantStandardAccess(pool, { userId: uExtGranted.id, standardId: idDraftExt });

      // Kiểm tra counts:
      // - uInternal: thấy TESTA2-1 và TESTA2-2 (2 tiêu chuẩn; bị chặn ở TESTA2-3 vì draft và TESTA2-4 vì stub)
      expect(await countAccessibleStandards(pool, uInternal, { search: 'TESTA2-' })).toBe(2);
      // - uExtGranted: chỉ thấy TESTA2-2 (đúng 1 — không bị nhân đôi thành 2 bởi 2 grants)
      expect(await countAccessibleStandards(pool, uExtGranted, { search: 'TESTA2-' })).toBe(1);
      // - uExtNoGrant & anonymous: 0
      expect(await countAccessibleStandards(pool, uExtNoGrant, { search: 'TESTA2-' })).toBe(0);
      expect(await countAccessibleStandards(pool, null, { search: 'TESTA2-' })).toBe(0);

      const listExt = await listAccessibleStandards(pool, uExtGranted, { search: 'TESTA2-' });
      expect(listExt.map((r) => r.id)).toEqual([idPubExt]);

      // Kiểm tra chunk access
      expect(await listAccessibleStandardChunks(pool, uExtGranted, idPubExt)).toHaveLength(1);
      expect(await listAccessibleStandardChunks(pool, uExtNoGrant, idPubExt)).toHaveLength(0);
      expect(await listAccessibleStandardChunks(pool, uExtGranted, idInt)).toHaveLength(0);
      expect(await listAccessibleStandardChunks(pool, uInternal, idInt)).toHaveLength(1);
      expect(await findAccessibleStandardByCode(pool, uExtNoGrant, 'TESTA2-2:2024')).toBeNull();
      expect(await lookupAccessibleStandardByCode(pool, uExtNoGrant, 'TESTA2-2:2024')).toBeNull();
      expect((await lookupAccessibleStandardByCode(pool, uExtGranted, 'TESTA2-2:2024'))?.standard.id).toBe(idPubExt);
      expect(await findAccessibleStandardByCode(pool, uInternal, 'TESTA2-4:2024')).toBeNull();

      // Relations không được lộ mã ngoài quyền: TESTA2-2 (restricted, đã grant cho
      // external) replaces TESTA2-1 (internal_only, external không có grant).
      await pool.query(
        `INSERT INTO standard_relations (from_id, to_id, type, to_code_raw, to_norm, to_base_key, source)
         VALUES ($1, $2, 'replaces', 'TESTA2-1:2024', 'TESTA2-1:2024', 'TESTA2-1', 'test')`,
        [idPubExt, idInt]
      );
      const lookupExt = await lookupAccessibleStandardByCode(pool, uExtGranted, 'TESTA2-2:2024');
      expect(lookupExt?.relations ?? []).toHaveLength(0);
      expect(lookupExt?.replaces ?? []).toEqual([]);
      expect(lookupExt?.replacedBy).toBeNull();
      const lookupInt = await lookupAccessibleStandardByCode(pool, uInternal, 'TESTA2-2:2024');
      expect(lookupInt?.relations.map((r) => r.to_id)).toContain(idInt);
      expect(lookupInt?.replaces).toContain('TESTA2-1:2024');

      // Dọn dữ liệu test
      await pool.query('DELETE FROM documents WHERE standard_id IN ($1, $2)', [idPubExt, idDraftExt]);
      await pool.query('DELETE FROM standards WHERE id IN ($1, $2, $3, $4)', [idInt, idPubExt, idDraftExt, idStub]);
      await pool.query('DELETE FROM users WHERE id IN ($1, $2, $3, $4)', [uInternal.id, uExtGranted.id, uExtNoGrant.id, uOwner.id]);
    } finally {
      await pool.end();
    }
    // Test DB này áp dụng 8 migration rồi mới chạy: chạy riêng đã mất ~5 giây
    // nên timeout mặc định 5 giây của Vitest là quá chặt.
  }, 60_000);
});
