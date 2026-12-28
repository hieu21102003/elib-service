import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../config.js';
import { AppError, forbidden, unauthorized } from '../errors.js';
import {
  verifyOidcSessionFreshness,
  type OidcClient,
  type OidcSessionDbRow
} from './oidc.js';

export const SESSION_COOKIE = 'elib_session';

export type UserRole = 'admin' | 'editor' | 'viewer';
export type UserType = 'internal' | 'external';
export type UserStatus = 'pending' | 'active' | 'rejected' | 'disabled';

export interface CurrentUser {
  id: string;
  /** Tên đăng nhập (NULL với tài khoản cũ tạo trước migration 005 — đăng nhập bằng email). */
  username: string | null;
  email: string;
  role: UserRole;
  displayName: string | null;
  /** internal = người công ty, external = khách ngoài, null = chưa được gán (chỉ có ở pending). */
  userType: UserType | null;
  status: UserStatus;
  /** Đang dùng mật khẩu tạm (admin đặt lại) — chỉ được vào màn hình đổi mật khẩu. */
  mustChangePassword: boolean;
  /** Phương thức xác thực của phiên hiện tại ('local' hoặc 'oidc'). */
  authMethod?: 'local' | 'oidc';
  oidcIssuer?: string | null;
  oidcSub?: string | null;
  oidcSid?: string | null;
  /** Trạng thái kết nối tới IAM của phiên OIDC (false = đang đọc trong cửa sổ ân hạn 4h). */
  iamReachable?: boolean;
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function hashToken(rawToken: string): string {
  return hashSessionToken(rawToken);
}

export function newRawToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Session phía server: cookie chứa token ngẫu nhiên, DB chỉ lưu SHA-256 của token.
 * Cookie: httpOnly, SameSite=Lax, Secure cấu hình qua COOKIE_SECURE (tắt khi chạy HTTP trong LAN).
 */
export async function createSession(pool: pg.Pool, userId: string, ttlDays: number): Promise<string> {
  const raw = newRawToken();
  const expires = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(raw), expires.toISOString()]
  );
  return raw;
}

export interface CreateOidcSessionInput {
  userId: string;
  ttlSeconds: number;
  issuer: string;
  sub: string;
  sid: string | null;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  idTokenEnc: string | null;
  verifiedAtIso: string;
}

/** Tạo session OIDC phía server (token đã mã hóa AES-256-GCM, không trả xuống trình duyệt). */
export async function createOidcSession(
  pool: pg.Pool,
  input: CreateOidcSessionInput
): Promise<string> {
  const raw = newRawToken();
  const expires = new Date(Date.now() + input.ttlSeconds * 1000);
  await pool.query(
    `INSERT INTO sessions (
       user_id, token_hash, expires_at,
       auth_method, oidc_issuer, oidc_sub, oidc_sid,
       access_token_enc, refresh_token_enc, id_token_enc,
       last_iam_verified_at, iam_status
     ) VALUES ($1,$2,$3,'oidc',$4,$5,$6,$7,$8,$9,$10,'ok')`,
    [
      input.userId,
      hashToken(raw),
      expires.toISOString(),
      input.issuer,
      input.sub,
      input.sid,
      input.accessTokenEnc,
      input.refreshTokenEnc,
      input.idTokenEnc,
      input.verifiedAtIso
    ]
  );
  return raw;
}

export interface UserFromSessionOptions {
  cfg?: AppConfig;
  oidcClient?: OidcClient;
  /** Bắt buộc kiểm tra sống với IAM cho phiên OIDC (thao tác admin / nhạy cảm). */
  requireLiveIam?: boolean;
}

/**
 * Tra người dùng từ session token — LUÔN đọc role/status/user_type từ DB ở
 * mỗi request (không tin giá trị cache trong cookie), nên vô hiệu hóa/từ chối/
 * đổi role/đổi user_type có hiệu lực ngay ở request kế tiếp.
 * Với phiên OIDC (`auth_method='oidc'`), tự động chạy refresh-check (mỗi 5 phút)
 * và cho phép đọc tiếp tối đa 4 giờ khi IAM sập (`iamReachable=false`).
 */
export async function userFromSessionToken(
  pool: pg.Pool,
  rawToken: string | undefined,
  opts: UserFromSessionOptions = {}
): Promise<CurrentUser | null> {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const result = await pool.query(
    `SELECT u.id, u.username, u.email, u.role, u.display_name, u.status, u.user_type, u.must_change_password,
            s.auth_method, s.oidc_issuer, s.oidc_sub, s.oidc_sid,
            s.access_token_enc, s.refresh_token_enc, s.id_token_enc,
            s.last_iam_verified_at, s.iam_status
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash]
  );
  const row = result.rows[0] as OidcSessionDbRow | undefined;
  if (!row) return null;
  const status = row.status ?? 'active';
  if (status !== 'active') return null;

  if (row.auth_method === 'oidc' && opts.cfg && opts.oidcClient) {
    const checked = await verifyOidcSessionFreshness(pool, tokenHash, row, opts.cfg, opts.oidcClient, {
      force: opts.requireLiveIam === true
    });
    if (opts.requireLiveIam && !checked.iamReachable && !checked.revoked) {
      throw new AppError(
        503,
        'IAM_UNAVAILABLE',
        'Hệ thống xác thực tập trung (IAM) tạm thời không khả dụng. Thao tác quản trị bị chặn.'
      );
    }
    return checked.user;
  }

  return {
    id: row.id,
    username: row.username ?? null,
    email: row.email,
    role: row.role,
    displayName: row.display_name,
    userType: row.user_type ?? null,
    status,
    mustChangePassword: row.must_change_password === true,
    authMethod: row.auth_method ?? 'local',
    oidcIssuer: row.oidc_issuer ?? null,
    oidcSub: row.oidc_sub ?? null,
    oidcSid: row.oidc_sid ?? null,
    iamReachable: row.iam_status !== 'unreachable'
  };
}

/**
 * Kiểm tra quyền admin tập trung (fail-closed):
 * Với phiên OIDC, bắt buộc xác minh trực tiếp với IAM trước khi cho chạy thao tác admin.
 * Nếu IAM sập -> trả 503 IAM_UNAVAILABLE; nếu phiên bị thu hồi -> trả 401.
 */
export async function requireAdminUser(
  pool: pg.Pool,
  cookies: Record<string, string | undefined>,
  opts: { cfg?: AppConfig; oidcClient?: OidcClient } = {},
  forbiddenMessage = 'Chỉ quản trị viên mới thực hiện được thao tác này'
): Promise<CurrentUser> {
  const user = await userFromSessionToken(pool, cookies[SESSION_COOKIE], {
    cfg: opts.cfg,
    oidcClient: opts.oidcClient,
    requireLiveIam: true
  });
  if (!user) throw unauthorized();
  if (user.role !== 'admin') throw forbidden(forbiddenMessage);
  return user;
}

export async function getOidcSessionTokens(
  pool: pg.Pool,
  rawToken: string | undefined
): Promise<{ idTokenEnc: string | null; oidcIssuer: string | null; oidcSub: string | null; authMethod: string | null } | null> {
  if (!rawToken) return null;
  const res = await pool.query(
    `SELECT auth_method, id_token_enc, oidc_issuer, oidc_sub
     FROM sessions WHERE token_hash = $1`,
    [hashToken(rawToken)]
  );
  const row = res.rows[0] as
    | { auth_method?: string | null; id_token_enc?: string | null; oidc_issuer?: string | null; oidc_sub?: string | null }
    | undefined;
  if (!row) return null;
  return {
    authMethod: row.auth_method ?? 'local',
    idTokenEnc: row.id_token_enc ?? null,
    oidcIssuer: row.oidc_issuer ?? null,
    oidcSub: row.oidc_sub ?? null
  };
}

export async function deleteSession(pool: pg.Pool, rawToken: string | undefined): Promise<void> {
  if (!rawToken) return;
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(rawToken)]);
}

/** Xóa mọi phiên OIDC khớp `sid` (phục vụ Backchannel Logout). */
export async function deleteSessionsByOidcSid(
  pool: pg.Pool,
  issuer: string,
  sid: string
): Promise<number> {
  const res = await pool.query(
    'DELETE FROM sessions WHERE oidc_issuer = $1 AND oidc_sid = $2 RETURNING token_hash',
    [issuer, sid]
  );
  return res.rowCount ?? res.rows.length;
}

/** Xóa mọi phiên OIDC khớp `(iss, sub)` (phục vụ Backchannel Logout). */
export async function deleteSessionsByOidcSub(
  pool: pg.Pool,
  issuer: string,
  sub: string
): Promise<number> {
  const res = await pool.query(
    'DELETE FROM sessions WHERE oidc_issuer = $1 AND oidc_sub = $2 RETURNING token_hash',
    [issuer, sub]
  );
  return res.rowCount ?? res.rows.length;
}

/** Xóa mọi phiên của một người dùng (khi admin đặt lại mật khẩu / vô hiệu hóa). */
export async function deleteAllSessions(pool: pg.Pool, userId: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

/** Xóa mọi phiên trừ phiên hiện tại (khi người dùng tự đổi mật khẩu). */
export async function deleteOtherSessions(
  pool: pg.Pool,
  userId: string,
  currentRawToken: string | undefined
): Promise<void> {
  if (!currentRawToken) {
    await deleteAllSessions(pool, userId);
    return;
  }
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
    userId,
    hashToken(currentRawToken)
  ]);
}

export function canUpload(user: CurrentUser | null): boolean {
  return !!user && (user.role === 'admin' || user.role === 'editor');
}

/**
 * Quyền tải FILE TIÊU CHUẨN lên (upload có standard_code): admin hoặc
 * người trong tổ chức (user_type=internal, mọi role kể cả viewer nội bộ),
 * và phải đang status=active. Upload tài liệu thường vẫn dùng canUpload
 * (admin/editor) như cũ.
 */
export function canUploadStandardFile(user: CurrentUser | null): boolean {
  return isActiveUser(user) && (user.role === 'admin' || user.userType === 'internal');
}

export interface DocumentAccessRow {
  status: string;
  visibility: string;
  created_by: string | null;
  /** Mã tiêu chuẩn đã gắn (documents.standard_id); null/không có = tài liệu thường. */
  standard_id?: string | null;
}

/** Người dùng có tài khoản đang hoạt động (status='active') hay không. */
export function isActiveUser(user: CurrentUser | null): user is CurrentUser {
  return !!user && user.status === 'active';
}

/** Người dùng có quyền với tài liệu 'members' không: đã đăng nhập và status=active (gồm cả external). */
export function canAccessMembers(user: CurrentUser | null): boolean {
  return isActiveUser(user);
}

/** Người dùng có quyền với tài liệu 'internal' không: status=active và (nội bộ hoặc editor/admin). */
export function canAccessInternal(user: CurrentUser | null): boolean {
  return isActiveUser(user) && (user.userType === 'internal' || user.role === 'editor' || user.role === 'admin');
}

/**
 * Ma trận quyền "thấy tài liệu" (danh sách + bản xem trước):
 * - draft/hidden: người tạo, editor, admin (viewer không bao giờ; cần status=active).
 * - published + public: mọi người (kể cả chưa đăng nhập).
 * - published + members: mọi tài khoản đã đăng nhập và status=active (gồm cả external).
 * - published + internal: CHỈ người nội bộ (user_type=internal) hoặc editor/admin (status=active).
 *   Khách ngoài (external) đã đăng nhập cũng không thấy được.
 * - published + private: người tạo hoặc admin (status=active).
 *
 * LƯU Ý: đây KHÔNG còn là quyền tải bản gốc. Tải file gốc dùng quy tắc chặt
 * hơn ở canDownloadOriginal() bên dưới; ma trận này chỉ còn quyết định ai
 * thấy tài liệu trong danh sách và ai xem được bản xem trước.
 */
export function canDownload(user: CurrentUser | null, doc: DocumentAccessRow): boolean {
  const active = isActiveUser(user) ? user : null;
  if (doc.status === 'draft' || doc.status === 'hidden') {
    return !!active && (active.id === doc.created_by || active.role === 'editor' || active.role === 'admin');
  }
  // published
  if (doc.visibility === 'public') return true;
  if (!active) return false;
  if (doc.visibility === 'members') return canAccessMembers(active);
  if (doc.visibility === 'internal') return canAccessInternal(active);
  // private
  return active.id === doc.created_by || active.role === 'admin';
}

/**
 * Quyền tải BẢN GỐC (file gốc qua .../download) — chặt hơn ma trận
 * "thấy tài liệu" ở trên: CHỈ người tạo tài liệu (documents.created_by)
 * hoặc admin (và phải đang status=active). Editor không phải người tạo,
 * viewer nội bộ/ngoài đều KHÔNG tải được bản gốc (họ vẫn thấy tài liệu
 * trong danh sách và xem bản xem trước theo ma trận trên). Quy tắc không
 * phụ thuộc status/visibility. /view (xem toàn bộ online) dùng chung quy tắc
 * này qua canViewFull.
 *
 * Điểm mở rộng tương lai: khi có tính năng mua tài liệu, kiểm tra quyền
 * của người đã mua (purchaser) sẽ được thêm TẠI ĐÂY — chỉ sửa một chỗ này.
 */
export function canDownloadOriginal(user: CurrentUser | null, doc: DocumentAccessRow): boolean {
  if (!isActiveUser(user)) return false;
  return user.id === doc.created_by || user.role === 'admin';
}
