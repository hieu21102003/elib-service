import { isActiveUser, type CurrentUser } from '../auth/session.js';
import type { Queryable } from './embeddings.js';
import { resolveAllowDevOnly } from './retrieve.js';

export const DEFAULT_LEGAL_WIDGET_ENABLED = false;
export const DEFAULT_LEGAL_WIDGET_ALLOWED_USER_TYPES = ['internal'] as const;
export const DEFAULT_LEGAL_DAILY_LIMIT_PER_USER = 30;
export const DEFAULT_LEGAL_DAILY_LIMIT_ADMIN_EXEMPT = true;

/** Múi giờ Việt Nam cố định UTC+7 (không dùng DST). */
export const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;

export interface LegalWidgetRuntimeConfig {
  enabled: boolean;
  allowedUserTypes: string[];
  dailyLimit: number;
  adminExempt: boolean;
}

export interface LegalWidgetConfigResponse {
  enabled: boolean;
  allowed: boolean;
  dailyLimit: number | null;
  remainingToday: number | null;
}

export interface LegalDocumentListItem {
  so_hieu: string;
  ten_ngan: string | null;
}

export interface DailyLegalQuotaStatus {
  exempt: boolean;
  dailyLimit: number;
  usedToday: number;
  remainingToday: number | null;
  exceeded: boolean;
}

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const norm = raw.trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  return fallback;
}

/**
 * Đọc cấu hình widget & hạn mức ngày cho Legal RAG từ biến môi trường:
 * - LEGAL_WIDGET_ENABLED (mặc định false)
 * - LEGAL_WIDGET_ALLOWED_USER_TYPES (mặc định internal)
 * - LEGAL_DAILY_LIMIT_PER_USER (mặc định 30)
 * - LEGAL_DAILY_LIMIT_ADMIN_EXEMPT (mặc định true)
 */
export function parseLegalWidgetConfig(env: NodeJS.ProcessEnv = process.env): LegalWidgetRuntimeConfig {
  const enabled = parseBooleanFlag(env.LEGAL_WIDGET_ENABLED, DEFAULT_LEGAL_WIDGET_ENABLED);

  const rawAllowed = env.LEGAL_WIDGET_ALLOWED_USER_TYPES;
  const parsedTypes = rawAllowed
    ? rawAllowed
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0)
    : [];
  const allowedUserTypes =
    parsedTypes.length > 0 ? [...new Set(parsedTypes)] : [...DEFAULT_LEGAL_WIDGET_ALLOWED_USER_TYPES];

  const rawLimit = env.LEGAL_DAILY_LIMIT_PER_USER?.trim();
  let dailyLimit = DEFAULT_LEGAL_DAILY_LIMIT_PER_USER;
  if (rawLimit && /^\d+$/.test(rawLimit)) {
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
      dailyLimit = parsedLimit;
    }
  }

  const adminExempt = parseBooleanFlag(
    env.LEGAL_DAILY_LIMIT_ADMIN_EXEMPT,
    DEFAULT_LEGAL_DAILY_LIMIT_ADMIN_EXEMPT
  );

  return {
    enabled,
    allowedUserTypes,
    dailyLimit,
    adminExempt,
  };
}

/**
 * Cơ chế kiểm tra quyền dùng widget Legal RAG:
 * Chọn lọc theo `users.user_type` nằm trong LEGAL_WIDGET_ALLOWED_USER_TYPES (mặc định ['internal'])
 * kèm ngoại lệ `role === 'admin'` (nhất quán với `canUploadStandardFile` trong auth/session.ts).
 * Mọi tài khoản không ở trạng thái 'active' hoặc chưa đăng nhập đều trả false.
 */
export function isUserAllowedForLegalWidget(
  user: CurrentUser | null,
  allowedUserTypes: readonly string[]
): boolean {
  if (!isActiveUser(user)) return false;
  if (user.role === 'admin') return true;
  if (!user.userType) return false;
  return allowedUserTypes.includes(user.userType.toLowerCase());
}

/**
 * Tính khoảng [startUtc, endUtc) tương ứng [00:00:00.000, 24:00:00.000) của ngày hiện tại
 * theo giờ Việt Nam (UTC+7), độc lập hoàn toàn với biến TZ của máy chủ.
 */
export function getVietnamDayBounds(now: Date = new Date()): {
  startUtc: Date;
  endUtc: Date;
  vnDate: string;
} {
  const shifted = new Date(now.getTime() + VIETNAM_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const startUtcMs = Date.UTC(year, month, day, 0, 0, 0, 0) - VIETNAM_UTC_OFFSET_MS;
  const startUtc = new Date(startUtcMs);
  const endUtc = new Date(startUtcMs + 24 * 60 * 60 * 1000);
  const vnDate = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { startUtc, endUtc, vnDate };
}

/**
 * Đếm số lượt hỏi-đáp của người dùng trong ngày giờ Việt Nam hiện tại từ bảng `legal_chat_logs`
 * (tận dụng index sargable `legal_chat_logs_user_created_idx (user_id, created_at DESC)`).
 */
export async function countUserLegalChatsToday(
  pool: Queryable,
  userId: string,
  now: Date = new Date()
): Promise<number> {
  const { startUtc, endUtc } = getVietnamDayBounds(now);
  const res = await pool.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM legal_chat_logs
      WHERE user_id = $1
        AND created_at >= $2::timestamptz
        AND created_at < $3::timestamptz`,
    [userId, startUtc.toISOString(), endUtc.toISOString()]
  );
  const raw = res.rows[0]?.cnt;
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? '0'), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Kiểm tra hạn mức lượt hỏi-đáp trong ngày cho một người dùng active. */
export async function checkUserDailyLegalQuota(
  pool: Queryable,
  user: CurrentUser,
  cfg: LegalWidgetRuntimeConfig,
  now: Date = new Date()
): Promise<DailyLegalQuotaStatus> {
  if (cfg.adminExempt && user.role === 'admin') {
    return {
      exempt: true,
      dailyLimit: cfg.dailyLimit,
      usedToday: 0,
      remainingToday: null,
      exceeded: false,
    };
  }

  const usedToday = await countUserLegalChatsToday(pool, user.id, now);
  return {
    exempt: false,
    dailyLimit: cfg.dailyLimit,
    usedToday,
    remainingToday: Math.max(0, cfg.dailyLimit - usedToday),
    exceeded: usedToday >= cfg.dailyLimit,
  };
}

/**
 * Lấy danh sách văn bản pháp luật hiện có phục vụ widget (CHỈ gồm `so_hieu` và `ten_ngan`).
 *
 * Lưu ý hiện tại: route gọi hàm này lọc đơn giản theo điều kiện người dùng đã đăng nhập active,
 * đồng thời áp dụng cổng `dev_only` nhất quán với `retrieveLegal` (production luôn ẩn `dev_only = true`).
 * TODO: Lọc theo visibility của tài liệu (`documents.visibility` / `canDownload` / quyền mua / vai trò)
 * khi `legal_documents.elib_document_id` được gắn kết với bảng `documents`.
 */
export async function listLegalDocumentsForUser(
  pool: Queryable,
  _user: CurrentUser,
  env: NodeJS.ProcessEnv = process.env
): Promise<LegalDocumentListItem[]> {
  const allowDevOnly = resolveAllowDevOnly(env);
  const devFilter = allowDevOnly ? 'TRUE' : 'dev_only = false';
  const res = await pool.query<{ so_hieu: string; ten_ngan: string | null }>(
    `SELECT so_hieu, ten_ngan
       FROM legal_documents
      WHERE ${devFilter}
      ORDER BY so_hieu ASC`
  );
  return res.rows.map((r) => ({
    so_hieu: String(r.so_hieu),
    ten_ngan: r.ten_ngan ?? null,
  }));
}
