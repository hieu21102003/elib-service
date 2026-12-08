import type pg from 'pg';
import {
  canAccessInternal,
  isActiveUser,
  type CurrentUser,
  type DocumentAccessRow,
  type UserStatus,
  type UserType
} from '../auth/session.js';
import { escapeLikeKeyword } from '../documents/search.js';
import { visibleDocumentsWhere, visibleInList, type SqlFragment } from '../documents/visibility.js';
import type { DetailLevel, StandardRow } from './repository.js';

type Queryable = pg.Pool | pg.PoolClient;

export type DistributionScope = 'internal_only' | 'restricted_external' | 'public';

/**
 * Thông điệp thống nhất khi không tìm thấy hoặc không có quyền xem tiêu chuẩn —
 * không bao giờ tiết lộ tiêu chuẩn có tồn tại trong DB hay không (tiêu chí A2).
 */
export const STANDARD_NOT_FOUND_MESSAGE = 'Không tìm thấy tiêu chuẩn';

export interface StandardAccessGrantRow {
  id: string;
  user_id: string;
  standard_id: string | null;
  standard_base_key: string | null;
  granted_by: string | null;
  granted_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  revoked_by: string | null;
  note: string | null;
}

export interface StandardAccessTarget {
  id: string;
  base_key: string;
  detail_level: DetailLevel;
  distribution_scope?: DistributionScope | null;
}

export interface StandardAccessOptions {
  /** Mặc định true (theo A4: bản stub không đưa vào truy xuất nội dung). */
  excludeStub?: boolean;
}

export interface StandardChunkRow {
  id: string | number;
  standard_id: string;
  job_id: string | null;
  section_id: string | null;
  chunk_key: string;
  position: number;
  chunk_type: 'text' | 'table' | 'formula' | 'figure_caption';
  section_role: 'main' | 'annex' | 'commentary' | 'foreword' | 'other';
  heading_path: string;
  content: string;
  token_count: number;
  pdf_page_start: number;
  pdf_page_end: number;
  printed_page_label: string | null;
  bbox: unknown;
  extraction_confidence: string | null;
  flags: string[];
  pipeline_version: string;
  created_at: Date;
}

/**
 * Một hàm điều kiện SQL DUY NHẤT cho mọi đường đọc nội dung tiêu chuẩn (A2),
 * áp dụng ngay trong mệnh đề WHERE trước khi xếp hạng, đếm tổng hoặc giới hạn.
 *
 * Quyết định thiết kế có chủ ý (đã chốt P2/A1/A2):
 * 1) Default-deny áp dụng cho tài khoản bên ngoài (`external`), chưa kích hoạt và chưa
 *    đăng nhập. Tài khoản nội bộ đang hoạt động (`user_type='internal'` hoặc `editor`/`admin`)
 *    mặc định xem được cả 3 mức `distribution_scope` (khớp mô hình `documents.visibility='internal'`),
 *    không yêu cầu cấp grant thủ công từng tiêu chuẩn.
 * 2) Quy tắc ghép với `documents.visibility` (bất kỳ document nào thỏa điều kiện
 *    cũng mở khóa — EXISTS-any, KHÔNG phải "chặt nhất thắng"):
 *    - Nếu edition chưa có document gắn kèm -> chỉ xét Cổng 1 (`distribution_scope` + `standard_access_grants`).
 *    - Nếu edition có document `draft`/`hidden`/`private` -> bắt buộc thỏa `visibleDocumentsWhere`
 *      (chặn cả người nội bộ không phải chủ/editor/admin và chặn cả external có grant).
 *    - Ngoại lệ `published + internal`: cho phép người dùng `external` đã vượt qua Cổng 1
 *      (`restricted_external` + grant hợp lệ) đọc nội dung/chunk; ngoại lệ này CHỈ áp dụng
 *      cho nội dung/chunk tại hàm này, KHÔNG được phép lan sang `/preview`, `/view`,
 *      `/download` hay phần `document`/`versions` của `GET /api/standards/:code/files`.
 *    Lưu ý: với một edition có 2 document (ví dụ một `draft` và một `published+internal`),
 *    document published sẽ mở khóa nội dung — hành vi có chủ ý của EXISTS-any (và của
 *    `canAccessStandardContent` dùng `.some()` bên dưới). Quy ước "một tiêu chuẩn — một
 *    document" chỉ được giữ ở luồng upload, chưa có UNIQUE trên `documents.standard_id`,
 *    nên đừng đọc Gate 2 như "chặt nhất thắng".
 * 3) Dùng `EXISTS` trên `standard_access_grants` (KHÔNG `JOIN`) để tránh nhân dòng làm sai
 *    `COUNT(*)` khi một tài khoản vừa có grant theo `standard_id` vừa có grant theo `base_key`.
 */
export function visibleStandardContentsWhere(
  user: CurrentUser | null,
  startParam = 1,
  stdAlias = 's',
  options: StandardAccessOptions = {}
): SqlFragment {
  const active = isActiveUser(user) ? user : null;
  const uid = `$${startParam}`;
  const role = `$${startParam + 1}`;
  const userType = `$${startParam + 2}`;
  const excludeStub = options.excludeStub !== false;

  const hasActiveGrant = `EXISTS (
    SELECT 1 FROM standard_access_grants g
    WHERE g.user_id = ${uid}::uuid
      AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
      AND (g.standard_id = ${stdAlias}.id OR g.standard_base_key = ${stdAlias}.base_key)
  )`;

  const docVis = visibleDocumentsWhere(active, startParam, 'd');

  const gate1 = `(
    ${stdAlias}.distribution_scope = 'public'
    OR (
      ${uid}::uuid IS NOT NULL
      AND (${userType}::text = 'internal' OR ${role}::text IN ('editor', 'admin'))
    )
    OR (
      ${uid}::uuid IS NOT NULL
      AND ${stdAlias}.distribution_scope = 'restricted_external'
      AND ${hasActiveGrant}
    )
  )`;

  const gate2 = `(
    NOT EXISTS (SELECT 1 FROM documents d WHERE d.standard_id = ${stdAlias}.id)
    OR EXISTS (
      SELECT 1 FROM documents d
      WHERE d.standard_id = ${stdAlias}.id
        AND (
          ${docVis.sql}
          OR (
            d.status = 'published'
            AND d.visibility = 'internal'
            AND ${uid}::uuid IS NOT NULL
            AND ${stdAlias}.distribution_scope = 'restricted_external'
            AND ${hasActiveGrant}
          )
        )
    )
  )`;

  const stubGuard = excludeStub ? `${stdAlias}.detail_level <> 'stub' AND ` : '';
  const sql = `(${stubGuard}${gate1} AND ${gate2})`;

  return {
    sql,
    params: [active?.id ?? null, active?.role ?? null, active?.userType ?? null]
  };
}

/**
 * Bản sao logic phía JS của `visibleStandardContentsWhere` để unit-test đối chiếu
 * và kiểm tra đơn lẻ. Ngoại lệ `published + internal` chỉ dùng cho quyền đọc nội dung
 * tiêu chuẩn, không cấp quyền tải/xem PDF gốc.
 */
export function canAccessStandardContent(
  user: CurrentUser | null,
  standard: StandardAccessTarget,
  grants: readonly Pick<
    StandardAccessGrantRow,
    'user_id' | 'standard_id' | 'standard_base_key' | 'expires_at' | 'revoked_at'
  >[],
  linkedDocuments: readonly DocumentAccessRow[],
  options: StandardAccessOptions & { now?: Date } = {}
): boolean {
  const excludeStub = options.excludeStub !== false;
  if (excludeStub && standard.detail_level === 'stub') {
    return false;
  }

  const nowMs = (options.now ?? new Date()).getTime();
  const active = isActiveUser(user) ? user : null;
  const scope: DistributionScope = standard.distribution_scope ?? 'internal_only';

  const hasActiveGrant =
    active !== null &&
    grants.some((g) => {
      if (g.user_id !== active.id) return false;
      if (g.revoked_at !== null) return false;
      if (g.expires_at !== null && new Date(g.expires_at).getTime() <= nowMs) return false;
      return g.standard_id === standard.id || g.standard_base_key === standard.base_key;
    });

  const gate1 =
    scope === 'public' ||
    (active !== null && canAccessInternal(active)) ||
    (active !== null && scope === 'restricted_external' && hasActiveGrant);

  if (!gate1) return false;

  if (linkedDocuments.length === 0) return true;

  return linkedDocuments.some(
    (doc) =>
      visibleInList(active, doc) ||
      (doc.status === 'published' &&
        doc.visibility === 'internal' &&
        active !== null &&
        scope === 'restricted_external' &&
        hasActiveGrant)
  );
}

export interface GrantStandardAccessInput {
  userId: string;
  standardId?: string | null;
  standardBaseKey?: string | null;
  grantedBy?: string | null;
  expiresAt?: Date | string | null;
  note?: string | null;
  now?: Date;
}

export async function grantStandardAccess(
  db: Queryable,
  input: GrantStandardAccessInput
): Promise<StandardAccessGrantRow> {
  const standardId = input.standardId?.trim() || null;
  const standardBaseKey = input.standardBaseKey?.trim() || null;
  if ((standardId !== null) === (standardBaseKey !== null)) {
    throw new Error('Phải chỉ định đúng một trong hai: standardId hoặc standardBaseKey.');
  }

  const now = input.now ?? new Date();
  let expiresAtIso: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
    const parsed = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error('expiresAt không hợp lệ (cần định dạng ngày giờ ISO 8601).');
    }
    if (parsed.getTime() <= now.getTime()) {
      throw new Error('expiresAt phải lớn hơn thời điểm hiện tại.');
    }
    expiresAtIso = parsed.toISOString();
  }

  const userRes = await db.query<{
    id: string;
    user_type: UserType | null;
    status: UserStatus | null;
  }>('SELECT id, user_type, status FROM users WHERE id = $1', [input.userId]);
  const targetUser = userRes.rows[0];
  if (!targetUser) {
    throw new Error(`Không tìm thấy người dùng với id=${input.userId}.`);
  }
  if ((targetUser.status ?? 'active') !== 'active') {
    throw new Error(
      `Không thể cấp quyền cho tài khoản chưa kích hoạt (status=${targetUser.status}).`
    );
  }

  const isExternalOrUnscoped = targetUser.user_type !== 'internal';

  if (standardId !== null) {
    const stdRes = await db.query<{
      id: string;
      normalized_code: string;
      distribution_scope: DistributionScope;
    }>('SELECT id, normalized_code, distribution_scope FROM standards WHERE id = $1', [standardId]);
    const std = stdRes.rows[0];
    if (!std) {
      throw new Error(`${STANDARD_NOT_FOUND_MESSAGE} (id=${standardId}).`);
    }
    if (isExternalOrUnscoped && std.distribution_scope === 'internal_only') {
      throw new Error(
        `Không thể cấp quyền cho tài khoản bên ngoài: tiêu chuẩn ${std.normalized_code} đang có distribution_scope='internal_only'.`
      );
    }
  } else if (standardBaseKey !== null) {
    const stdsRes = await db.query<{
      id: string;
      distribution_scope: DistributionScope;
      detail_level: DetailLevel;
    }>('SELECT id, distribution_scope, detail_level FROM standards WHERE base_key = $1', [
      standardBaseKey
    ]);
    if (stdsRes.rows.length === 0) {
      throw new Error(`${STANDARD_NOT_FOUND_MESSAGE} (base_key=${standardBaseKey}).`);
    }
    if (isExternalOrUnscoped) {
      const hasShareableEdition = stdsRes.rows.some(
        (r) =>
          r.detail_level !== 'stub' &&
          (r.distribution_scope === 'restricted_external' || r.distribution_scope === 'public')
      );
      if (!hasShareableEdition) {
        throw new Error(
          `Không thể cấp quyền cho tài khoản bên ngoài: nhóm tiêu chuẩn ${standardBaseKey} không có phiên bản nào cho phép phân phối ngoài nội bộ (restricted_external/public).`
        );
      }
    }
  }

  // Cấp lại sau khi hết hạn: partial unique index chỉ bao `revoked_at IS NULL`
  // nên grant hết hạn nhưng chưa revoke vẫn chặn INSERT mới bằng lỗi PG thô
  // (23505). Kiểm tra trước: grant đang hiệu lực -> lỗi rõ nghĩa; grant hết
  // hạn -> thu hồi hàng cũ rồi cấp mới. Khối try/catch 23505 dưới đây là lưới
  // an toàn cho trường hợp hai lần cấp chạy song song.
  const existing = await db.query<{ id: string; expires_at: Date | null }>(
    `SELECT id, expires_at FROM standard_access_grants
      WHERE user_id = $1
        AND standard_id IS NOT DISTINCT FROM $2
        AND standard_base_key IS NOT DISTINCT FROM $3
        AND revoked_at IS NULL
      ORDER BY granted_at DESC
      LIMIT 1`,
    [input.userId, standardId, standardBaseKey]
  );
  const old = existing.rows[0];
  if (old && (old.expires_at === null || new Date(old.expires_at).getTime() > now.getTime())) {
    throw new Error(
      'Đã có quyền truy cập đang hiệu lực cho tài khoản này với tiêu chuẩn/nhóm này. Thu hồi quyền cũ trước khi cấp lại.'
    );
  }
  if (old) {
    await db.query(
      `UPDATE standard_access_grants
          SET revoked_at = now(), revoked_by = $2
        WHERE id = $1 AND revoked_at IS NULL`,
      [old.id, input.grantedBy ?? null]
    );
  }

  let inserted;
  try {
    inserted = await db.query<StandardAccessGrantRow>(
      `INSERT INTO standard_access_grants (
         user_id, standard_id, standard_base_key, granted_by, expires_at, note
       ) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        input.userId,
        standardId,
        standardBaseKey,
        input.grantedBy ?? null,
        expiresAtIso,
        input.note?.trim() || null
      ]
    );
  } catch (err) {
    if ((err as { code?: unknown })?.code === '23505') {
      throw new Error(
        'Đã có quyền truy cập đang hiệu lực cho tài khoản này với tiêu chuẩn/nhóm này. Thu hồi quyền cũ trước khi cấp lại.'
      );
    }
    throw err;
  }
  return inserted.rows[0];
}

export interface RevokeStandardAccessInput {
  grantId?: string | null;
  userId?: string | null;
  standardId?: string | null;
  standardBaseKey?: string | null;
  revokedBy?: string | null;
}

export async function revokeStandardAccess(
  db: Queryable,
  input: RevokeStandardAccessInput
): Promise<{ revokedCount: number; grantIds: string[] }> {
  const grantId = input.grantId?.trim() || null;
  const revokedBy = input.revokedBy ?? null;

  if (grantId !== null) {
    const res = await db.query<{ id: string }>(
      `UPDATE standard_access_grants
          SET revoked_at = now(),
              revoked_by = $2
        WHERE id = $1
          AND revoked_at IS NULL
        RETURNING id`,
      [grantId, revokedBy]
    );
    return { revokedCount: res.rows.length, grantIds: res.rows.map((r) => r.id) };
  }

  const userId = input.userId?.trim() || null;
  const standardId = input.standardId?.trim() || null;
  const standardBaseKey = input.standardBaseKey?.trim() || null;
  if (!userId || (standardId !== null) === (standardBaseKey !== null)) {
    throw new Error(
      'Phải chỉ định grantId, hoặc (userId cùng đúng một trong standardId / standardBaseKey).'
    );
  }

  const res =
    standardId !== null
      ? await db.query<{ id: string }>(
          `UPDATE standard_access_grants
              SET revoked_at = now(),
                  revoked_by = $3
            WHERE user_id = $1
              AND standard_id = $2
              AND revoked_at IS NULL
            RETURNING id`,
          [userId, standardId, revokedBy]
        )
      : await db.query<{ id: string }>(
          `UPDATE standard_access_grants
              SET revoked_at = now(),
                  revoked_by = $3
            WHERE user_id = $1
              AND standard_base_key = $2
              AND revoked_at IS NULL
            RETURNING id`,
          [userId, standardBaseKey, revokedBy]
        );
  return { revokedCount: res.rows.length, grantIds: res.rows.map((r) => r.id) };
}

export interface ListStandardGrantsFilter {
  userId?: string;
  standardId?: string;
  standardBaseKey?: string;
  includeInactive?: boolean;
}

export async function listStandardAccessGrants(
  db: Queryable,
  filter: ListStandardGrantsFilter = {}
): Promise<StandardAccessGrantRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (!filter.includeInactive) {
    clauses.push('revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())');
  }
  if (filter.userId) {
    params.push(filter.userId);
    clauses.push(`user_id = $${params.length}`);
  }
  if (filter.standardId) {
    params.push(filter.standardId);
    clauses.push(`standard_id = $${params.length}`);
  }
  if (filter.standardBaseKey) {
    params.push(filter.standardBaseKey);
    clauses.push(`standard_base_key = $${params.length}`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.query<StandardAccessGrantRow>(
    `SELECT * FROM standard_access_grants ${where} ORDER BY granted_at DESC`,
    params
  );
  return res.rows;
}

function buildSearchClause(
  search: string | undefined,
  paramIdx: number,
  alias = 's'
): SqlFragment | null {
  const trimmed = (search ?? '').trim();
  if (!trimmed) return null;
  const p = `$${paramIdx}`;
  const sql = `(
    ${alias}.normalized_code ILIKE ${p} ESCAPE '\\'
    OR ${alias}.code_display ILIKE ${p} ESCAPE '\\'
    OR f_unaccent(lower(COALESCE(${alias}.title_vi, ''))) LIKE f_unaccent(lower(${p})) ESCAPE '\\'
    OR f_unaccent(lower(COALESCE(${alias}.title_en, ''))) LIKE f_unaccent(lower(${p})) ESCAPE '\\'
  )`;
  return { sql, params: [`%${escapeLikeKeyword(trimmed)}%`] };
}

/**
 * Đếm số tiêu chuẩn hợp lệ quyền xem của `user` (lọc ngay trong SQL, A2).
 */
export async function countAccessibleStandards(
  db: Queryable,
  user: CurrentUser | null,
  options: { search?: string; excludeStub?: boolean } = {}
): Promise<number> {
  const access = visibleStandardContentsWhere(user, 1, 's', {
    excludeStub: options.excludeStub
  });
  const searchClause = buildSearchClause(options.search, access.params.length + 1, 's');
  const where = searchClause ? `${access.sql} AND ${searchClause.sql}` : access.sql;
  const params = searchClause ? [...access.params, ...searchClause.params] : access.params;

  const res = await db.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM standards s WHERE ${where}`,
    params
  );
  return Number(res.rows[0]?.total ?? 0);
}

/**
 * Liệt kê các tiêu chuẩn hợp lệ quyền xem (lọc trong SQL trước ORDER BY / LIMIT, A2).
 */
export async function listAccessibleStandards(
  db: Queryable,
  user: CurrentUser | null,
  options: { search?: string; limit?: number; offset?: number; excludeStub?: boolean } = {}
): Promise<StandardRow[]> {
  const access = visibleStandardContentsWhere(user, 1, 's', {
    excludeStub: options.excludeStub
  });
  const searchClause = buildSearchClause(options.search, access.params.length + 1, 's');
  const where = searchClause ? `${access.sql} AND ${searchClause.sql}` : access.sql;
  const params: unknown[] = searchClause ? [...access.params, ...searchClause.params] : [...access.params];

  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const offset = Math.max(0, options.offset ?? 0);
  params.push(limit, offset);
  const limitParam = `$${params.length - 1}`;
  const offsetParam = `$${params.length}`;

  const res = await db.query<StandardRow>(
    `SELECT s.* FROM standards s
      WHERE ${where}
      ORDER BY s.year DESC NULLS LAST, s.is_amendment ASC, s.is_draft ASC, s.updated_at DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params
  );
  return res.rows;
}

/**
 * Đọc các chunk nội dung của một tiêu chuẩn đã lọc quyền trong SQL trước khi xếp hạng/cắt trang
 * (sẵn sàng cho chặng C). Tiêu chuẩn ngoài quyền hoặc không tồn tại đều trả mảng rỗng.
 */
export async function listAccessibleStandardChunks(
  db: Queryable,
  user: CurrentUser | null,
  standardId: string,
  options: { pipelineVersion?: string; limit?: number; offset?: number; excludeStub?: boolean } = {}
): Promise<StandardChunkRow[]> {
  const access = visibleStandardContentsWhere(user, 2, 's', {
    excludeStub: options.excludeStub
  });
  const params: unknown[] = [standardId, ...access.params];
  let extra = '';
  if (options.pipelineVersion) {
    params.push(options.pipelineVersion);
    extra += ` AND c.pipeline_version = $${params.length}`;
  }
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const offset = Math.max(0, options.offset ?? 0);
  params.push(limit, offset);
  const limitParam = `$${params.length - 1}`;
  const offsetParam = `$${params.length}`;

  const res = await db.query<StandardChunkRow>(
    `SELECT c.*
       FROM standard_chunks c
       JOIN standards s ON s.id = c.standard_id
      WHERE c.standard_id = $1
        AND ${access.sql}${extra}
      ORDER BY c.position ASC
      LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params
  );
  return res.rows;
}
