import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey
} from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { CurrentUser, UserRole, UserStatus, UserType } from './session.js';

export const OIDC_TX_COOKIE = 'elib_oidc_tx';
export const OIDC_BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

const DEFAULT_TX_MAX_AGE_SECONDS = 600;
const MAX_SEEN_JTIS = 10_000;

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  /** Rewritten server-to-server endpoints when OIDC_INTERNAL_URL is set. */
  token_endpoint_internal: string;
  jwks_uri_internal: string;
  userinfo_endpoint_internal?: string;
}

export interface OidcTokenSet {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  token_type?: string;
}

export interface OidcTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
}

export interface OidcJwtClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
  nonce?: string;
  sid?: string;
  acr?: string;
  auth_time?: number;
  email?: string;
  preferred_username?: string;
  groups?: string[] | string;
  events?: Record<string, unknown>;
  [key: string]: unknown;
}

export class OidcUnreachableError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'OidcUnreachableError';
  }
}

export class OidcTokenRejectedError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly errorCode?: string
  ) {
    super(message);
    this.name = 'OidcTokenRejectedError';
  }
}

export class OidcJwtValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcJwtValidationError';
  }
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64url');
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function deriveKey(secretMaterial: string, purpose: string): Buffer {
  return createHash('sha256').update(`${purpose}|${secretMaterial}`, 'utf8').digest();
}

export function getOidcEncryptionKey(cfg: Pick<AppConfig, 'oidcTokenEncKey' | 'sessionSecret'>): Buffer {
  return deriveKey(cfg.oidcTokenEncKey || cfg.sessionSecret, 'elib-oidc-token-enc-v1');
}

export function getOidcTxSigningKey(cfg: Pick<AppConfig, 'oidcTokenEncKey' | 'sessionSecret'>): Buffer {
  return deriveKey(cfg.oidcTokenEncKey || cfg.sessionSecret, 'elib-oidc-tx-sign-v1');
}

/** Mã hóa token OIDC (AES-256-GCM) trước khi lưu vào bảng sessions phía server. */
export function encryptOidcSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(tag)}.${base64UrlEncode(ciphertext)}`;
}

/** Giải mã token OIDC đã lưu phía server (AES-256-GCM). */
export function decryptOidcSecret(encoded: string, key: Buffer): string {
  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Định dạng token mã hóa không hợp lệ.');
  }
  const iv = base64UrlDecode(parts[1]);
  const tag = base64UrlDecode(parts[2]);
  const ciphertext = base64UrlDecode(parts[3]);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = base64UrlEncode(createHash('sha256').update(codeVerifier, 'ascii').digest());
  return { codeVerifier, codeChallenge };
}

export function signOidcTransaction(tx: OidcTransaction, signingKey: Buffer): string {
  const payload = base64UrlEncode(Buffer.from(JSON.stringify(tx), 'utf8'));
  const sig = base64UrlEncode(createHmac('sha256', signingKey).update(payload, 'ascii').digest());
  return `${payload}.${sig}`;
}

export function verifyOidcTransaction(
  cookieVal: string | undefined,
  signingKey: Buffer,
  nowMs: number = Date.now(),
  maxAgeSeconds: number = DEFAULT_TX_MAX_AGE_SECONDS
): OidcTransaction | null {
  if (!cookieVal) return null;
  const dot = cookieVal.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = cookieVal.slice(0, dot);
  const sig = cookieVal.slice(dot + 1);
  const expected = base64UrlEncode(createHmac('sha256', signingKey).update(payload, 'ascii').digest());
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(payload).toString('utf8')) as OidcTransaction;
    if (!parsed.state || !parsed.nonce || !parsed.codeVerifier) return null;
    if (typeof parsed.createdAt !== 'number' || nowMs - parsed.createdAt > maxAgeSeconds * 1000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Chuẩn hóa đường dẫn redirect nội bộ (chặn open-redirect). */
export function sanitizeReturnTo(raw: string | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  return raw;
}

export function extractGroupsClaim(claims: OidcJwtClaims): string[] {
  const raw = claims.groups;
  if (Array.isArray(raw)) {
    return raw.filter((g): g is string => typeof g === 'string').map((g) => g.replace(/^\/+/, '').trim());
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return [raw.replace(/^\/+/, '').trim()];
  }
  return [];
}

/**
 * Ánh xạ claim `groups` của elib sang role hiện có.
 * Thiếu cả 3 group `elib-viewer` / `elib-editor` / `elib-admin` -> trả null (từ chối 403).
 */
export function resolveElibRoleFromGroups(groups: readonly string[]): UserRole | null {
  const normalized = new Set(groups.map((g) => g.replace(/^\/+/, '').trim().toLowerCase()));
  if (normalized.has('elib-admin')) return 'admin';
  if (normalized.has('elib-editor')) return 'editor';
  if (normalized.has('elib-viewer')) return 'viewer';
  return null;
}

function mapJwtAlg(alg: string): { digest: string; isPss: boolean; isEc: boolean } {
  switch (alg) {
    case 'RS256':
      return { digest: 'RSA-SHA256', isPss: false, isEc: false };
    case 'RS384':
      return { digest: 'RSA-SHA384', isPss: false, isEc: false };
    case 'RS512':
      return { digest: 'RSA-SHA512', isPss: false, isEc: false };
    case 'PS256':
      return { digest: 'RSA-SHA256', isPss: true, isEc: false };
    case 'ES256':
      return { digest: 'SHA256', isPss: false, isEc: true };
    case 'ES384':
      return { digest: 'SHA384', isPss: false, isEc: true };
    case 'ES512':
      return { digest: 'SHA512', isPss: false, isEc: true };
    default:
      throw new OidcJwtValidationError(`Thuật toán chữ ký JWT không được hỗ trợ: ${alg}`);
  }
}

export function isOidcConfigured(cfg: AppConfig): boolean {
  return (
    cfg.oidcEnabled &&
    Boolean(cfg.oidcIssuer) &&
    Boolean(cfg.oidcClientId) &&
    Boolean(cfg.oidcClientSecret) &&
    Boolean(cfg.oidcRedirectUri)
  );
}

export interface OidcClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface JwkEntry extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

/**
 * OIDC client thuần Node (`fetch` + `node:crypto`), không thêm thư viện ngoài.
 * Hỗ trợ split-horizon: discovery/token/JWKS đi qua `oidcInternalUrl`, nhưng `iss`
 * và URL redirect trình duyệt luôn giữ `oidcIssuer` public.
 */
export class OidcClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private discoveryCache: OidcDiscovery | null = null;
  private jwksCache: JwkEntry[] | null = null;
  private readonly seenJtis = new Set<string>();
  private readonly refreshLocks = new Map<string, Promise<RefreshSessionOutcome>>();

  constructor(private readonly cfg: AppConfig, opts: OidcClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? (() => Date.now());
  }

  nowMs(): number {
    return this.now();
  }

  private getIssuer(): string {
    if (!this.cfg.oidcIssuer) {
      throw new AppError(503, 'OIDC_NOT_CONFIGURED', 'Chưa cấu hình OIDC_ISSUER.');
    }
    return this.cfg.oidcIssuer.replace(/\/+$/, '');
  }

  private getInternalBase(): string {
    return (this.cfg.oidcInternalUrl || this.getIssuer()).replace(/\/+$/, '');
  }

  /**
   * Đổi prefix URL endpoint nội bộ khi bật split-horizon (`OIDC_INTERNAL_URL`).
   * Chấp nhận cả trường hợp `OIDC_INTERNAL_URL` gồm `/realms/<realm>` hoặc chỉ là origin.
   */
  rewriteInternalUrl(publicUrl: string): string {
    const internalUrl = this.cfg.oidcInternalUrl?.replace(/\/+$/, '');
    if (!internalUrl) return publicUrl;
    const issuer = this.getIssuer();
    if (publicUrl.startsWith(issuer)) {
      const suffix = publicUrl.slice(issuer.length);
      if (internalUrl.includes('/realms/')) {
        return `${internalUrl}${suffix}`;
      }
      const issuerOrigin = new URL(issuer).origin;
      return `${internalUrl}${publicUrl.slice(issuerOrigin.length)}`;
    }
    const issuerOrigin = new URL(issuer).origin;
    if (publicUrl.startsWith(issuerOrigin)) {
      return `${internalUrl}${publicUrl.slice(issuerOrigin.length)}`;
    }
    return publicUrl;
  }

  private async fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.oidcHttpTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      throw new OidcUnreachableError(`Không kết nối được tới IAM (${url}).`, err);
    } finally {
      clearTimeout(timer);
    }
  }

  async getDiscovery(forceRefresh = false): Promise<OidcDiscovery> {
    if (this.discoveryCache && !forceRefresh) return this.discoveryCache;
    const internalBase = this.getInternalBase();
    const issuer = this.getIssuer();
    const discoveryUrl = internalBase.includes('/realms/')
      ? `${internalBase}/.well-known/openid-configuration`
      : `${internalBase}${new URL(issuer).pathname}/.well-known/openid-configuration`;

    const resp = await this.fetchWithTimeout(discoveryUrl);
    if (resp.status >= 500) {
      throw new OidcUnreachableError(`IAM discovery trả HTTP ${resp.status}.`);
    }
    if (!resp.ok) {
      throw new OidcTokenRejectedError(`OIDC discovery thất bại (HTTP ${resp.status}).`, resp.status);
    }
    const doc = (await resp.json()) as Partial<OidcDiscovery>;
    if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new OidcUnreachableError('OIDC discovery thiếu trường bắt buộc.');
    }
    const discovery: OidcDiscovery = {
      issuer: doc.issuer.replace(/\/+$/, ''),
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
      userinfo_endpoint: doc.userinfo_endpoint,
      end_session_endpoint: doc.end_session_endpoint,
      token_endpoint_internal: this.rewriteInternalUrl(doc.token_endpoint),
      jwks_uri_internal: this.rewriteInternalUrl(doc.jwks_uri),
      userinfo_endpoint_internal: doc.userinfo_endpoint
        ? this.rewriteInternalUrl(doc.userinfo_endpoint)
        : undefined
    };
    this.discoveryCache = discovery;
    return discovery;
  }

  private async getJwks(forceRefresh = false): Promise<JwkEntry[]> {
    if (this.jwksCache && !forceRefresh) return this.jwksCache;
    const disc = await this.getDiscovery(false);
    const resp = await this.fetchWithTimeout(disc.jwks_uri_internal);
    if (resp.status >= 500) {
      throw new OidcUnreachableError(`IAM JWKS trả HTTP ${resp.status}.`);
    }
    if (!resp.ok) {
      throw new OidcUnreachableError(`Không tải được JWKS (HTTP ${resp.status}).`);
    }
    const body = (await resp.json()) as { keys?: JwkEntry[] };
    if (!Array.isArray(body.keys)) {
      throw new OidcUnreachableError('JWKS response không có mảng keys.');
    }
    this.jwksCache = body.keys;
    return body.keys;
  }

  async verifyJwt(
    token: string,
    opts: {
      expectedAudience?: string;
      verifyAudience?: boolean;
      expectedNonce?: string;
      forbidNonce?: boolean;
    } = {}
  ): Promise<OidcJwtClaims> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new OidcJwtValidationError('JWT không đúng cấu trúc 3 phần.');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    let header: { alg?: string; kid?: string };
    let claims: OidcJwtClaims;
    try {
      header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as { alg?: string; kid?: string };
      claims = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as OidcJwtClaims;
    } catch {
      throw new OidcJwtValidationError('Không giải mã được header/payload JWT.');
    }
    if (!header.alg || header.alg === 'none') {
      throw new OidcJwtValidationError('Thiếu hoặc không cho phép alg=none.');
    }
    const algInfo = mapJwtAlg(header.alg);

    let keys = await this.getJwks(false);
    let jwk = keys.find((k) => (header.kid ? k.kid === header.kid : k.use === 'sig' || !k.use));
    if (!jwk && header.kid) {
      // Retry once after refreshing JWKS (supports key rotation).
      keys = await this.getJwks(true);
      jwk = keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) {
      throw new OidcJwtValidationError(`Không tìm thấy JWK phù hợp (kid=${header.kid ?? 'none'}).`);
    }

    const publicKey = createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const signature = base64UrlDecode(sigB64);

    let sigOk = false;
    if (algInfo.isPss) {
      sigOk = cryptoVerify(
        algInfo.digest,
        signingInput,
        { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
        signature
      );
    } else if (algInfo.isEc) {
      sigOk = cryptoVerify(
        algInfo.digest,
        signingInput,
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature
      );
    } else {
      sigOk = cryptoVerify(algInfo.digest, signingInput, publicKey, signature);
    }
    if (!sigOk) {
      throw new OidcJwtValidationError('Chữ ký JWT không hợp lệ.');
    }

    const expectedIssuer = this.getIssuer();
    if (claims.iss !== expectedIssuer) {
      throw new OidcJwtValidationError(`iss không khớp (got=${claims.iss}, expected=${expectedIssuer}).`);
    }

    const nowSec = Math.floor(this.now() / 1000);
    const skew = 30;
    if (typeof claims.exp === 'number' && claims.exp + skew <= nowSec) {
      throw new OidcJwtValidationError('JWT đã hết hạn.');
    }
    if (typeof claims.nbf === 'number' && claims.nbf - skew > nowSec) {
      throw new OidcJwtValidationError('JWT chưa có hiệu lực.');
    }

    if (opts.verifyAudience !== false) {
      const expectedAud = opts.expectedAudience ?? this.cfg.oidcClientId ?? '';
      const audList = Array.isArray(claims.aud)
        ? claims.aud
        : typeof claims.aud === 'string'
          ? [claims.aud]
          : [];
      if (!expectedAud || !audList.includes(expectedAud)) {
        throw new OidcJwtValidationError(`aud không khớp client_id (${expectedAud}).`);
      }
    }

    if (opts.expectedNonce !== undefined && claims.nonce !== opts.expectedNonce) {
      throw new OidcJwtValidationError('nonce không khớp.');
    }
    if (opts.forbidNonce && 'nonce' in claims) {
      throw new OidcJwtValidationError('logout_token không được chứa nonce.');
    }

    return claims;
  }

  async verifyLogoutToken(logoutToken: string): Promise<{ claims: OidcJwtClaims; jti: string }> {
    const claims = await this.verifyJwt(logoutToken, {
      expectedAudience: this.cfg.oidcClientId ?? '',
      verifyAudience: true,
      forbidNonce: true
    });
    const events = claims.events;
    if (!events || typeof events !== 'object' || !(OIDC_BACKCHANNEL_LOGOUT_EVENT in events)) {
      throw new OidcJwtValidationError('logout_token thiếu claim events backchannel-logout.');
    }
    if (!claims.jti || typeof claims.jti !== 'string') {
      throw new OidcJwtValidationError('logout_token thiếu jti.');
    }
    if (this.seenJtis.has(claims.jti)) {
      throw new OidcJwtValidationError('logout_token bị replay (trùng jti).');
    }
    if (!claims.sid && !claims.sub) {
      throw new OidcJwtValidationError('logout_token phải có sid hoặc sub.');
    }
    if (this.seenJtis.size >= MAX_SEEN_JTIS) {
      this.seenJtis.clear();
    }
    this.seenJtis.add(claims.jti);
    return { claims, jti: claims.jti };
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<OidcTokenSet> {
    const disc = await this.getDiscovery(false);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.cfg.oidcRedirectUri ?? '',
      client_id: this.cfg.oidcClientId ?? '',
      client_secret: this.cfg.oidcClientSecret ?? '',
      code_verifier: codeVerifier
    });
    const resp = await this.fetchWithTimeout(disc.token_endpoint_internal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (resp.status >= 500) {
      throw new OidcUnreachableError(`IAM token endpoint trả HTTP ${resp.status}.`);
    }
    const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      throw new OidcTokenRejectedError(
        String(json.error_description ?? json.error ?? 'Đổi authorization code thất bại.'),
        resp.status,
        typeof json.error === 'string' ? json.error : undefined
      );
    }
    if (typeof json.access_token !== 'string') {
      throw new OidcTokenRejectedError('Token response thiếu access_token.', 502);
    }
    return json as unknown as OidcTokenSet;
  }

  async refreshToken(refreshTokenValue: string): Promise<OidcTokenSet> {
    const disc = await this.getDiscovery(false);
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshTokenValue,
      client_id: this.cfg.oidcClientId ?? '',
      client_secret: this.cfg.oidcClientSecret ?? ''
    });
    const resp = await this.fetchWithTimeout(disc.token_endpoint_internal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (resp.status >= 500) {
      throw new OidcUnreachableError(`IAM refresh endpoint trả HTTP ${resp.status}.`);
    }
    const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      throw new OidcTokenRejectedError(
        String(json.error_description ?? json.error ?? 'Refresh token bị từ chối.'),
        resp.status,
        typeof json.error === 'string' ? json.error : undefined
      );
    }
    if (typeof json.access_token !== 'string') {
      throw new OidcTokenRejectedError('Refresh response thiếu access_token.', 502);
    }
    return json as unknown as OidcTokenSet;
  }

  /** Chạy refresh với khóa theo session tokenHash để tránh race condition khi mở nhiều tab. */
  withRefreshLock(tokenHash: string, fn: () => Promise<RefreshSessionOutcome>): Promise<RefreshSessionOutcome> {
    const existing = this.refreshLocks.get(tokenHash);
    if (existing) return existing;
    const promise = fn().finally(() => {
      if (this.refreshLocks.get(tokenHash) === promise) {
        this.refreshLocks.delete(tokenHash);
      }
    });
    this.refreshLocks.set(tokenHash, promise);
    return promise;
  }
}

export interface OidcSessionDbRow {
  id: string;
  username: string | null;
  email: string;
  role: UserRole;
  display_name: string | null;
  status: UserStatus | null;
  user_type: UserType | null;
  must_change_password: boolean | null;
  auth_method?: 'local' | 'oidc' | null;
  oidc_issuer?: string | null;
  oidc_sub?: string | null;
  oidc_sid?: string | null;
  access_token_enc?: string | null;
  refresh_token_enc?: string | null;
  id_token_enc?: string | null;
  last_iam_verified_at?: Date | string | null;
  iam_status?: 'ok' | 'unreachable' | null;
}

export interface RefreshSessionOutcome {
  user: CurrentUser | null;
  iamReachable: boolean;
  revoked: boolean;
  reason?: string;
}

function rowToCurrentUser(row: OidcSessionDbRow, roleOverride?: UserRole, iamReachable = true): CurrentUser {
  return {
    id: row.id,
    username: row.username ?? null,
    email: row.email,
    role: roleOverride ?? row.role,
    displayName: row.display_name,
    userType: row.user_type ?? null,
    status: row.status ?? 'active',
    mustChangePassword: row.must_change_password === true,
    authMethod: row.auth_method ?? 'local',
    oidcIssuer: row.oidc_issuer ?? null,
    oidcSub: row.oidc_sub ?? null,
    oidcSid: row.oidc_sid ?? null,
    iamReachable
  };
}

/**
 * Kiểm tra độ tươi của phiên OIDC (chu kỳ tối đa `oidcRefreshCheckSeconds` = 5 phút).
 * - Khi IAM sập: phiên đang mở được đọc tiếp tối đa `oidcOfflineGraceSeconds` = 4 giờ.
 * - Khi IAM từ chối (`invalid_grant`/disabled/thiếu group `elib-*`): xóa phiên ngay lập tức.
 * - `force=true` dùng cho thao tác admin/nhạy cảm (fail-closed ngay khi IAM sập).
 */
export async function verifyOidcSessionFreshness(
  pool: pg.Pool,
  tokenHash: string,
  row: OidcSessionDbRow,
  cfg: AppConfig,
  oidcClient: OidcClient,
  opts: { force?: boolean } = {}
): Promise<RefreshSessionOutcome> {
  const nowMs = oidcClient.nowMs();
  const lastVerifiedMs = row.last_iam_verified_at ? new Date(row.last_iam_verified_at).getTime() : 0;
  const ageMs = nowMs - lastVerifiedMs;
  const refreshIntervalMs = cfg.oidcRefreshCheckSeconds * 1000;
  const offlineGraceMs = cfg.oidcOfflineGraceSeconds * 1000;

  if (!opts.force && lastVerifiedMs > 0 && ageMs < refreshIntervalMs) {
    return {
      user: rowToCurrentUser(row, undefined, row.iam_status !== 'unreachable'),
      iamReachable: row.iam_status !== 'unreachable',
      revoked: false
    };
  }

  return oidcClient.withRefreshLock(tokenHash, async () => {
    // Sau khi chờ lock, đọc lại DB xem tab khác vừa refresh xong chưa.
    if (!opts.force && row.last_iam_verified_at) {
      const fresh = await pool.query(
        `SELECT last_iam_verified_at, iam_status, access_token_enc, refresh_token_enc, id_token_enc
         FROM sessions WHERE token_hash = $1`,
        [tokenHash]
      );
      const latest = fresh.rows[0] as
        | {
            last_iam_verified_at?: Date | string | null;
            iam_status?: 'ok' | 'unreachable' | null;
            access_token_enc?: string | null;
            refresh_token_enc?: string | null;
            id_token_enc?: string | null;
          }
        | undefined;
      if (!latest) {
        return { user: null, iamReachable: true, revoked: true, reason: 'session_deleted' };
      }
      if (latest.last_iam_verified_at) {
        const latestMs = new Date(latest.last_iam_verified_at).getTime();
        if (oidcClient.nowMs() - latestMs < refreshIntervalMs && latest.iam_status === 'ok') {
          return {
            user: rowToCurrentUser({ ...row, ...latest }, undefined, true),
            iamReachable: true,
            revoked: false
          };
        }
        row = { ...row, ...latest };
      }
    }

    if (!row.refresh_token_enc) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
      return { user: null, iamReachable: true, revoked: true, reason: 'missing_refresh_token' };
    }

    const encKey = getOidcEncryptionKey(cfg);
    let plainRefresh: string;
    try {
      plainRefresh = decryptOidcSecret(row.refresh_token_enc, encKey);
    } catch {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
      return { user: null, iamReachable: true, revoked: true, reason: 'decrypt_failed' };
    }

    try {
      const tokens = await oidcClient.refreshToken(plainRefresh);
      const accessClaims = await oidcClient.verifyJwt(tokens.access_token, { verifyAudience: false });
      const idClaims = tokens.id_token
        ? await oidcClient.verifyJwt(tokens.id_token, {
            expectedAudience: cfg.oidcClientId ?? '',
            verifyAudience: true
          })
        : null;

      const accessGroups = extractGroupsClaim(accessClaims);
      const idGroups = idClaims ? extractGroupsClaim(idClaims) : [];
      const groups = accessGroups.length > 0 ? accessGroups : idGroups;
      const mappedRole = resolveElibRoleFromGroups(groups);
      if (!mappedRole) {
        await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
        return { user: null, iamReachable: true, revoked: true, reason: 'missing_elib_group' };
      }

      const newAccessEnc = encryptOidcSecret(tokens.access_token, encKey);
      const newRefreshEnc = tokens.refresh_token
        ? encryptOidcSecret(tokens.refresh_token, encKey)
        : row.refresh_token_enc;
      const newIdEnc = tokens.id_token ? encryptOidcSecret(tokens.id_token, encKey) : row.id_token_enc ?? null;
      const verifiedIso = new Date(oidcClient.nowMs()).toISOString();

      await pool.query(
        `UPDATE sessions
         SET access_token_enc = $2,
             refresh_token_enc = $3,
             id_token_enc = $4,
             last_iam_verified_at = $5,
             iam_status = 'ok'
         WHERE token_hash = $1`,
        [tokenHash, newAccessEnc, newRefreshEnc, newIdEnc, verifiedIso]
      );

      // Đồng bộ lại role + user_type='internal' theo group mới nhất từ Keycloak.
      if (row.role !== mappedRole || row.user_type !== 'internal') {
        await pool.query(
          "UPDATE users SET role = $2, user_type = 'internal', updated_at = now() WHERE id = $1",
          [row.id, mappedRole]
        );
      }

      return {
        user: rowToCurrentUser({ ...row, user_type: 'internal', iam_status: 'ok' }, mappedRole, true),
        iamReachable: true,
        revoked: false
      };
    } catch (err) {
      if (err instanceof OidcTokenRejectedError || err instanceof OidcJwtValidationError) {
        await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
        return { user: null, iamReachable: true, revoked: true, reason: err.message };
      }
      // IAM không phản hồi / timeout / 5xx
      await pool.query("UPDATE sessions SET iam_status = 'unreachable' WHERE token_hash = $1", [tokenHash]);
      if (lastVerifiedMs > 0 && oidcClient.nowMs() - lastVerifiedMs <= offlineGraceMs) {
        return {
          user: rowToCurrentUser({ ...row, iam_status: 'unreachable' }, undefined, false),
          iamReachable: false,
          revoked: false,
          reason: err instanceof Error ? err.message : 'iam_unreachable'
        };
      }
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
      return { user: null, iamReachable: false, revoked: true, reason: 'offline_grace_exceeded' };
    }
  });
}
