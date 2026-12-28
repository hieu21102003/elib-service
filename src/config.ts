import 'dotenv/config';
import path from 'node:path';
import { parseLegalWidgetConfig } from './legal/widget.js';

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function boolFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw.toLowerCase() === 'true' || raw === '1';
}

function floatFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * TRUST_PROXY: số hop proxy tin cậy phía trước (Fastify trustProxy dạng số).
 * - Không đặt / 'false' / '0' -> false (không tin X-Forwarded-For).
 * - 'true' / '1' -> 1 (đúng một lớp Reverse_proxy/Caddy).
 * - Số nguyên dương khác -> đúng số hop đó.
 * Giá trị lạ -> false (an toàn: không tin header giả mạo).
 */
function trustProxyFromEnv(name: string): boolean | number {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0') return false;
  if (raw === 'true') return 1;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : false;
}

function listFromEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

export interface AppConfig {
  databaseUrl: string;
  storageRoot: string;
  maxUploadBytes: number;
  maxUploadMb: number;
  port: number;
  host: string;
  sessionSecret: string;
  cookieSecure: boolean;
  sessionTtlDays: number;
  logLevel: string;
  /**
   * Số hop proxy tin cậy (Fastify trustProxy): chỉ tin X-Forwarded-For từ
   * đúng số lớp Reverse_proxy/Caddy này (ảnh hưởng IP dùng cho rate limit).
   * Mặc định false; TRUST_PROXY=true hoặc =1 khi đứng sau đúng một lớp proxy.
   */
  trustProxy: boolean | number;
  /** Trần số tài khoản đang chờ duyệt (MAX_PENDING_USERS, mặc định 200). */
  maxPendingUsers: number;
  /** Sai mật khẩu tối đa theo (username+IP) trước khi khóa tạm (LOGIN_MAX_FAILED, mặc định 5). */
  loginMaxFailed: number;
  /** Thời gian khóa tạm đăng nhập, phút (LOGIN_LOCK_MINUTES, mặc định 15). */
  loginLockMinutes: number;
  /** Rate limit đăng ký theo IP (REGISTER_RATE_MAX / REGISTER_RATE_WINDOW_MINUTES, mặc định 5 / 60 phút). */
  registerRateMax: number;
  registerRateWindowMs: number;
  /** Rate limit đăng nhập theo IP (LOGIN_RATE_MAX / LOGIN_RATE_WINDOW_MINUTES, mặc định 20 / 15 phút). */
  loginRateMax: number;
  loginRateWindowMs: number;
  /**
   * Danh sách tên miền email nội bộ (INTERNAL_EMAIL_DOMAINS, phân cách dấu phẩy).
   * Chỉ dùng để gợi ý trên trang duyệt của admin — không tự duyệt/tự gán user_type.
   */
  internalEmailDomains: string[];
  /**
   * Bí mật dùng chung cho API nội bộ /internal/standards/* (Reverse_proxy
   * gửi qua header X-Internal-Token). Chưa đặt → API nội bộ tắt (503).
   * Không bao giờ log giá trị này.
   */
  standardsInternalToken: string | null;
  /** Tỉ lệ số trang được xem trước (PREVIEW_RATIO, mặc định 0.2, validate ở previews/page-count.ts). */
  previewRatio: number;
  /** Trần số trang xem trước (PREVIEW_MAX_PAGES, mặc định 10). */
  previewMaxPages: number;
  /** File gốc lớn hơn mức này (MB) sẽ không tạo bản xem trước (PREVIEW_MAX_FILE_MB, mặc định 50). */
  previewMaxFileMb: number;
  /** Chu kỳ poll của job tạo bản xem trước, ms (PREVIEW_JOB_INTERVAL_MS, mặc định 5000). */
  previewJobIntervalMs: number;
  /** Job 'processing' quá số phút này được nhả lại thành 'pending' (PREVIEW_LOCK_STALE_MINUTES, mặc định 15). */
  previewLockStaleMinutes: number;
  /** Timeout xử lý mỗi file, ms (PREVIEW_FILE_TIMEOUT_MS, mặc định 60000). */
  previewFileTimeoutMs: number;
  /** Bật job nền tạo bản xem trước trong server (PREVIEW_JOB_ENABLED, mặc định true). */
  previewJobEnabled: boolean;
  /** Đường dẫn binary qpdf để xử lý PDF mã hóa có user password rỗng (QPDF_PATH, mặc định 'qpdf'). */
  qpdfPath: string;
  /** Đường dẫn binary LibreOffice headless để chuyển DOCX tiêu chuẩn sang PDF (LIBREOFFICE_PATH, mặc định 'soffice'). */
  libreofficePath: string;
  /** Bật job nền chuyển đổi DOCX tiêu chuẩn sang PDF trong server (DOCX_RENDER_JOB_ENABLED, mặc định true). */
  docxRenderJobEnabled: boolean;
  /** Chu kỳ poll của job chuyển đổi DOCX sang PDF, ms (DOCX_RENDER_JOB_INTERVAL_MS, mặc định 5000). */
  docxRenderJobIntervalMs: number;
  /** Job chuyển đổi DOCX 'processing' quá số phút này được nhả lại thành 'pending' (DOCX_RENDER_LOCK_STALE_MINUTES, mặc định 15). */
  docxRenderLockStaleMinutes: number;
  /** Timeout chuyển đổi DOCX sang PDF cho mỗi file, ms (DOCX_RENDER_TIMEOUT_MS, mặc định 120000). */
  docxRenderTimeoutMs: number;
  /** File DOCX gốc lớn hơn mức này (MB) sẽ không chuyển đổi sang PDF (DOCX_RENDER_MAX_FILE_MB, mặc định 50). */
  docxRenderMaxFileMb: number;
  /** URL nội bộ của sidecar GPU OCR (`elib-ocr`), ví dụ http://elib-ocr:8100 (PDF_OCR_SERVICE_URL, mặc định null). */
  pdfOcrServiceUrl: string | null;
  /** Bật job nền OCR PDF scan thành Searchable PDF (PDF_OCR_JOB_ENABLED, mặc định false). */
  pdfOcrJobEnabled: boolean;
  /** Chu kỳ poll của job OCR PDF scan, ms (PDF_OCR_JOB_INTERVAL_MS, mặc định 5000). */
  pdfOcrJobIntervalMs: number;
  /** Job OCR PDF 'processing' quá số phút này được nhả lại thành 'pending' (PDF_OCR_LOCK_STALE_MINUTES, mặc định 30). */
  pdfOcrLockStaleMinutes: number;
  /** Timeout gọi sidecar OCR cho mỗi file PDF, ms (PDF_OCR_TIMEOUT_MS, mặc định 600000). */
  pdfOcrTimeoutMs: number;
  /** File PDF gốc lớn hơn mức này (MB) sẽ không gửi sang OCR (PDF_OCR_MAX_FILE_MB, mặc định 100). */
  pdfOcrMaxFileMb: number;
  /** DPI render khi OCR PDF scan thành Searchable PDF (PDF_OCR_DPI, clamp 150..300, mặc định 220). */
  pdfOcrDpi: number;
  /** Chỉ tự động OCR PDF gắn tiêu chuẩn khi upload mới (PDF_OCR_STANDARDS_ONLY, mặc định true). */
  pdfOcrStandardsOnly: boolean;
  /** Số trang đầu được trích chữ để kiểm tra mã chuẩn (CODE_CHECK_PAGES, mặc định 3). */
  codeCheckPages: number;
  /** Chu kỳ poll của job kiểm tra mã chuẩn, ms (CODE_CHECK_JOB_INTERVAL_MS, mặc định 5000). */
  codeCheckJobIntervalMs: number;
  /** Job kiểm tra mã 'processing' quá số phút này được nhả lại thành 'pending' (CODE_CHECK_LOCK_STALE_MINUTES, mặc định 15). */
  codeCheckLockStaleMinutes: number;
  /** Timeout kiểm tra mã cho mỗi file, ms (CODE_CHECK_TIMEOUT_MS, mặc định 60000). */
  codeCheckTimeoutMs: number;
  /** Bật job nền kiểm tra mã chuẩn trong server (CODE_CHECK_JOB_ENABLED, mặc định true). */
  codeCheckJobEnabled: boolean;
  /** Bật job nền trích xuất mục lục PDF trong server (TOC_JOB_ENABLED, mặc định true). */
  tocJobEnabled: boolean;
  /** Chu kỳ poll hàng đợi mục lục, ms (TOC_JOB_INTERVAL_MS, mặc định 5000). */
  tocJobIntervalMs: number;
  /** Job mục lục 'processing' quá số phút này được nhả/xử lý treo (TOC_LOCK_STALE_MINUTES, mặc định 15). */
  tocLockStaleMinutes: number;
  /** Timeout xử lý mục lục cho mỗi file, ms (TOC_FILE_TIMEOUT_MS, mặc định 240000). */
  tocFileTimeoutMs: number;
  /** Giới hạn dung lượng tối đa cho job mục lục, MB (TOC_MAX_FILE_MB, mặc định 50). */
  tocMaxFileMb: number;
  /** Chỉ tự động trích xuất mục lục cho file gắn tiêu chuẩn (TOC_STANDARDS_ONLY, mặc định true). */
  tocStandardsOnly: boolean;
  /** Bật OCR cục bộ dự phòng (pdftoppm + tesseract) cho PDF scan không có text layer (TOC_OCR_ENABLED, mặc định true). */
  tocOcrEnabled: boolean;
  /** Đường dẫn binary pdftoppm của Poppler (TOC_OCR_PDFTOPPM_PATH, mặc định 'pdftoppm'). */
  tocOcrPdfToPpmPath: string;
  /** Đường dẫn binary tesseract (TOC_OCR_TESSERACT_PATH, mặc định 'tesseract'). */
  tocOcrTesseractPath: string;
  /** Ngôn ngữ Tesseract (TOC_OCR_LANG, mặc định 'vie+eng'). */
  tocOcrLang: string;
  /** Độ phân giải render trang PDF sang PNG khi OCR, clamp 150..300 (TOC_OCR_DPI, mặc định 250). */
  tocOcrDpi: number;
  /** Số trang đầu quét tìm trang Mục lục in khi OCR (TOC_OCR_FRONT_PAGES, mặc định 10). */
  tocOcrFrontPages: number;
  /** Trần số trang tối đa cho phép OCR toàn văn nếu không có trang Mục lục in tin cậy (TOC_OCR_MAX_BODY_PAGES, mặc định 150). */
  tocOcrMaxBodyPages: number;
  /** Số worker chạy song song khi OCR nhiều trang (TOC_OCR_CONCURRENCY, mặc định 2, clamp 1..8). */
  tocOcrConcurrency: number;
  /** Ưu tiên chạy OCR toàn văn để dựng cây body_headings đa cấp thay vì dừng ở Mục lục in (TOC_OCR_PREFER_BODY_HEADINGS, mặc định false). */
  tocOcrPreferBodyHeadings: boolean;
  /** Timeout OCR tối đa cho mỗi trang PDF, ms (TOC_OCR_PAGE_TIMEOUT_MS, mặc định 15000). */
  tocOcrPageTimeoutMs: number;
  /** Bật/tắt widget trợ lý pháp luật ở frontend (LEGAL_WIDGET_ENABLED, mặc định false). */
  legalWidgetEnabled: boolean;
  /** Các user_type được phép dùng widget (LEGAL_WIDGET_ALLOWED_USER_TYPES, mặc định ['internal']). */
  legalWidgetAllowedUserTypes: string[];
  /** Hạn mức lượt hỏi đáp mỗi ngày theo giờ VN (LEGAL_DAILY_LIMIT_PER_USER, mặc định 30). */
  legalDailyLimitPerUser: number;
  /** Miễn hạn mức ngày cho admin hay không (LEGAL_DAILY_LIMIT_ADMIN_EXEMPT, mặc định true). */
  legalDailyLimitAdminExempt: boolean;
  /** Bật/tắt đăng nhập SSO OIDC qua Keycloak (OIDC_ENABLED, mặc định false). */
  oidcEnabled: boolean;
  /** Public issuer URL dùng để xác thực claim `iss` và redirect trình duyệt (OIDC_ISSUER). */
  oidcIssuer: string | null;
  /** URL nội bộ (split-horizon) cho discovery/token/JWKS server-to-server (OIDC_INTERNAL_URL). */
  oidcInternalUrl: string | null;
  /** Client ID confidential đã đăng ký trên Keycloak (OIDC_CLIENT_ID). */
  oidcClientId: string | null;
  /** Client Secret confidential (OIDC_CLIENT_SECRET). Không bao giờ log giá trị này. */
  oidcClientSecret: string | null;
  /** Redirect URI đăng ký trên Keycloak trỏ tới /auth/callback (OIDC_REDIRECT_URI). */
  oidcRedirectUri: string | null;
  /** Đường dẫn quay về sau khi logout (OIDC_POST_LOGOUT_REDIRECT_URI, mặc định '/'). */
  oidcPostLogoutRedirectUri: string;
  /** Khóa mã hóa AES-256-GCM cho token OIDC lưu server-side (OIDC_TOKEN_ENC_KEY; mặc định suy từ SESSION_SECRET). */
  oidcTokenEncKey: string | null;
  /** Chu kỳ kiểm tra lại/refresh token với IAM, giây (OIDC_REFRESH_CHECK_SECONDS, mặc định 300 = 5 phút). */
  oidcRefreshCheckSeconds: number;
  /** Cửa sổ đọc tiếp tối đa khi IAM sập, giây (OIDC_OFFLINE_GRACE_SECONDS, mặc định 14400 = 4 giờ). */
  oidcOfflineGraceSeconds: number;
  /** Timeout gọi HTTP tới IAM, ms (OIDC_HTTP_TIMEOUT_MS, mặc định 5000). */
  oidcHttpTimeoutMs: number;
  /** Danh sách email break-glass được phép giữ login mật khẩu local dù đã liên kết IAM. */
  oidcLocalBreakGlassEmails: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const maxUploadMb = intFromEnv('MAX_UPLOAD_MB', 200);
  // Validate PREVIEW_RATIO: chỉ chấp nhận (0, 1]; giá trị sai rơi về mặc định 0.2.
  const previewRatioRaw = floatFromEnv('PREVIEW_RATIO', 0.2);
  const previewRatio = previewRatioRaw > 0 && previewRatioRaw <= 1 ? previewRatioRaw : 0.2;
  const storageRootRaw = env.STORAGE_ROOT ?? path.join(process.cwd(), 'storage');
  const legalWidget = parseLegalWidgetConfig(env);
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://elib:change-me@localhost:5432/elib',
    // Luôn resolve thành đường dẫn tuyệt đối; mọi join đều qua path.join.
    storageRoot: path.resolve(storageRootRaw),
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    maxUploadMb,
    port: intFromEnv('PORT', 3200),
    host: env.HOST ?? '0.0.0.0',
    sessionSecret: env.SESSION_SECRET ?? 'dev-only-change-me',
    cookieSecure: boolFromEnv('COOKIE_SECURE', false),
    sessionTtlDays: intFromEnv('SESSION_TTL_DAYS', 7),
    logLevel: env.LOG_LEVEL ?? 'info',
    trustProxy: trustProxyFromEnv('TRUST_PROXY'),
    maxPendingUsers: intFromEnv('MAX_PENDING_USERS', 200),
    loginMaxFailed: intFromEnv('LOGIN_MAX_FAILED', 5),
    loginLockMinutes: intFromEnv('LOGIN_LOCK_MINUTES', 15),
    registerRateMax: intFromEnv('REGISTER_RATE_MAX', 5),
    registerRateWindowMs: intFromEnv('REGISTER_RATE_WINDOW_MINUTES', 60) * 60 * 1000,
    loginRateMax: intFromEnv('LOGIN_RATE_MAX', 20),
    loginRateWindowMs: intFromEnv('LOGIN_RATE_WINDOW_MINUTES', 15) * 60 * 1000,
    internalEmailDomains: listFromEnv('INTERNAL_EMAIL_DOMAINS'),
    standardsInternalToken: env.STANDARDS_INTERNAL_TOKEN?.trim() || null,
    previewRatio,
    previewMaxPages: intFromEnv('PREVIEW_MAX_PAGES', 10),
    previewMaxFileMb: intFromEnv('PREVIEW_MAX_FILE_MB', 50),
    previewJobIntervalMs: intFromEnv('PREVIEW_JOB_INTERVAL_MS', 5000),
    previewLockStaleMinutes: intFromEnv('PREVIEW_LOCK_STALE_MINUTES', 15),
    previewFileTimeoutMs: intFromEnv('PREVIEW_FILE_TIMEOUT_MS', 60000),
    previewJobEnabled: boolFromEnv('PREVIEW_JOB_ENABLED', true),
    qpdfPath: env.QPDF_PATH?.trim() || 'qpdf',
    libreofficePath: env.LIBREOFFICE_PATH?.trim() || 'soffice',
    docxRenderJobEnabled: boolFromEnv('DOCX_RENDER_JOB_ENABLED', true),
    docxRenderJobIntervalMs: intFromEnv('DOCX_RENDER_JOB_INTERVAL_MS', 5000),
    docxRenderLockStaleMinutes: intFromEnv('DOCX_RENDER_LOCK_STALE_MINUTES', 15),
    docxRenderTimeoutMs: intFromEnv('DOCX_RENDER_TIMEOUT_MS', 120000),
    docxRenderMaxFileMb: intFromEnv('DOCX_RENDER_MAX_FILE_MB', 50),
    pdfOcrServiceUrl: env.PDF_OCR_SERVICE_URL?.trim() || null,
    pdfOcrJobEnabled: boolFromEnv('PDF_OCR_JOB_ENABLED', false),
    pdfOcrJobIntervalMs: intFromEnv('PDF_OCR_JOB_INTERVAL_MS', 5000),
    pdfOcrLockStaleMinutes: intFromEnv('PDF_OCR_LOCK_STALE_MINUTES', 45),
    pdfOcrTimeoutMs: intFromEnv('PDF_OCR_TIMEOUT_MS', 1800000),
    pdfOcrMaxFileMb: intFromEnv('PDF_OCR_MAX_FILE_MB', 100),
    pdfOcrDpi: Math.max(150, Math.min(300, intFromEnv('PDF_OCR_DPI', 220))),
    pdfOcrStandardsOnly: boolFromEnv('PDF_OCR_STANDARDS_ONLY', true),
    codeCheckPages: intFromEnv('CODE_CHECK_PAGES', 3),
    codeCheckJobIntervalMs: intFromEnv('CODE_CHECK_JOB_INTERVAL_MS', 5000),
    codeCheckLockStaleMinutes: intFromEnv('CODE_CHECK_LOCK_STALE_MINUTES', 15),
    codeCheckTimeoutMs: intFromEnv('CODE_CHECK_TIMEOUT_MS', 60000),
    codeCheckJobEnabled: boolFromEnv('CODE_CHECK_JOB_ENABLED', true),
    tocJobEnabled: boolFromEnv('TOC_JOB_ENABLED', true),
    tocJobIntervalMs: intFromEnv('TOC_JOB_INTERVAL_MS', 5000),
    tocLockStaleMinutes: intFromEnv('TOC_LOCK_STALE_MINUTES', 15),
    tocFileTimeoutMs: intFromEnv('TOC_FILE_TIMEOUT_MS', 240000),
    tocMaxFileMb: intFromEnv('TOC_MAX_FILE_MB', 50),
    tocStandardsOnly: boolFromEnv('TOC_STANDARDS_ONLY', true),
    tocOcrEnabled: boolFromEnv('TOC_OCR_ENABLED', true),
    tocOcrPdfToPpmPath: env.TOC_OCR_PDFTOPPM_PATH?.trim() || 'pdftoppm',
    tocOcrTesseractPath: env.TOC_OCR_TESSERACT_PATH?.trim() || 'tesseract',
    tocOcrLang: env.TOC_OCR_LANG?.trim() || 'vie+eng',
    tocOcrDpi: Math.max(150, Math.min(300, intFromEnv('TOC_OCR_DPI', 250))),
    tocOcrFrontPages: intFromEnv('TOC_OCR_FRONT_PAGES', 10),
    tocOcrMaxBodyPages: intFromEnv('TOC_OCR_MAX_BODY_PAGES', 150),
    tocOcrConcurrency: Math.max(1, Math.min(8, intFromEnv('TOC_OCR_CONCURRENCY', 2))),
    tocOcrPreferBodyHeadings: boolFromEnv('TOC_OCR_PREFER_BODY_HEADINGS', false),
    tocOcrPageTimeoutMs: intFromEnv('TOC_OCR_PAGE_TIMEOUT_MS', 15000),
    legalWidgetEnabled: legalWidget.enabled,
    legalWidgetAllowedUserTypes: legalWidget.allowedUserTypes,
    legalDailyLimitPerUser: legalWidget.dailyLimit,
    legalDailyLimitAdminExempt: legalWidget.adminExempt,
    oidcEnabled:
      env.OIDC_ENABLED !== undefined
        ? env.OIDC_ENABLED.toLowerCase() === 'true' || env.OIDC_ENABLED === '1'
        : false,
    oidcIssuer: env.OIDC_ISSUER?.trim().replace(/\/+$/, '') || null,
    oidcInternalUrl: env.OIDC_INTERNAL_URL?.trim().replace(/\/+$/, '') || null,
    oidcClientId: env.OIDC_CLIENT_ID?.trim() || null,
    oidcClientSecret: env.OIDC_CLIENT_SECRET?.trim() || null,
    oidcRedirectUri: env.OIDC_REDIRECT_URI?.trim() || null,
    oidcPostLogoutRedirectUri: env.OIDC_POST_LOGOUT_REDIRECT_URI?.trim() || '/',
    oidcTokenEncKey: env.OIDC_TOKEN_ENC_KEY?.trim() || null,
    oidcRefreshCheckSeconds: (() => {
      const n = Number.parseInt(env.OIDC_REFRESH_CHECK_SECONDS ?? '', 10);
      return Number.isFinite(n) && n > 0 ? n : 300;
    })(),
    oidcOfflineGraceSeconds: (() => {
      const n = Number.parseInt(env.OIDC_OFFLINE_GRACE_SECONDS ?? '', 10);
      return Number.isFinite(n) && n > 0 ? n : 14400;
    })(),
    oidcHttpTimeoutMs: (() => {
      const n = Number.parseInt(env.OIDC_HTTP_TIMEOUT_MS ?? '', 10);
      return Number.isFinite(n) && n > 0 ? n : 5000;
    })(),
    oidcLocalBreakGlassEmails: (env.OIDC_LOCAL_BREAK_GLASS_EMAILS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0)
  };
}

export const config: AppConfig = loadConfig();
