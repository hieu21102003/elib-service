import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../config.js';
import { AppError, badRequest, forbidden, unauthorized } from '../errors.js';
import {
  OIDC_TX_COOKIE,
  OidcJwtValidationError,
  OidcTokenRejectedError,
  OidcUnreachableError,
  createPkcePair,
  decryptOidcSecret,
  encryptOidcSecret,
  extractGroupsClaim,
  getOidcEncryptionKey,
  getOidcTxSigningKey,
  isOidcConfigured,
  resolveElibRoleFromGroups,
  sanitizeReturnTo,
  signOidcTransaction,
  verifyOidcTransaction,
  type OidcClient
} from '../auth/oidc.js';
import {
  SESSION_COOKIE,
  createOidcSession,
  deleteSession,
  deleteSessionsByOidcSid,
  deleteSessionsByOidcSub,
  getOidcSessionTokens,
  type UserRole,
  type UserStatus,
  type UserType
} from '../auth/session.js';

interface LinkedUserRow {
  id: string;
  username: string | null;
  email: string;
  role: UserRole;
  display_name: string | null;
  status: UserStatus;
  user_type: UserType | null;
  must_change_password: boolean;
}

function assertOidcReady(cfg: AppConfig): void {
  if (!isOidcConfigured(cfg)) {
    throw new AppError(
      503,
      'OIDC_NOT_CONFIGURED',
      'Đăng nhập SSO chưa được bật hoặc thiếu cấu hình OIDC.'
    );
  }
}

/**
 * Đăng ký các endpoint OIDC chuẩn của elib-service:
 * - GET  /auth/login              — Khởi tạo Auth Code + PKCE (S256), cookie state/nonce SameSite=Lax
 * - GET  /auth/callback           — Đổi code, verify JWT/nonce/iss/aud, kiểm (iss, sub) thủ công & group elib-*
 * - GET  /auth/logout             — Xóa session local + redirect end_session của Keycloak
 * - POST /auth/logout             — Xóa session local + trả logoutUrl (hoặc redirect nếu form)
 * - POST /auth/backchannel-logout — Nhận logout_token (x-www-form-urlencoded), verify JWKS & thu hồi session
 *
 * Lưu ý: /auth/backchannel-logout nằm ngoài hook CSRF /api/* trong app.ts vì Keycloak gọi
 * server-to-server không có Origin/cookie; xác thực bằng chữ ký JWT logout_token qua JWKS.
 */
export function registerOidcAuthRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  cfg: AppConfig,
  oidcClient: OidcClient
): void {
  // Hỗ trợ application/x-www-form-urlencoded (Backchannel Logout 1.0) mà không cần thêm plugin.
  if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_request, body, done) => {
        try {
          const parsed = Object.fromEntries(new URLSearchParams(String(body ?? '')));
          done(null, parsed);
        } catch (err) {
          done(err as Error, undefined);
        }
      }
    );
  }

  app.get('/auth/login', async (request, reply) => {
    assertOidcReady(cfg);
    const query = (request.query ?? {}) as { return_to?: string };
    const returnTo = sanitizeReturnTo(query.return_to);

    let disc;
    try {
      disc = await oidcClient.getDiscovery();
    } catch (err) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', stage: 'discovery', ip: request.ip, result: 'iam_unavailable' },
        'oidc discovery failed'
      );
      if (err instanceof OidcUnreachableError) {
        throw new AppError(503, 'IAM_UNAVAILABLE', 'Hệ thống xác thực tập trung (IAM) tạm thời không khả dụng.');
      }
      throw err;
    }

    const { codeVerifier, codeChallenge } = createPkcePair();
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const txCookieVal = signOidcTransaction(
      { state, nonce, codeVerifier, returnTo, createdAt: oidcClient.nowMs() },
      getOidcTxSigningKey(cfg)
    );

    const params = new URLSearchParams({
      client_id: cfg.oidcClientId ?? '',
      redirect_uri: cfg.oidcRedirectUri ?? '',
      response_type: 'code',
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    });

    reply.setCookie(OIDC_TX_COOKIE, txCookieVal, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cfg.cookieSecure,
      path: '/auth',
      maxAge: 600
    });
    return reply.redirect(`${disc.authorization_endpoint}?${params.toString()}`, 302);
  });

  app.get('/auth/callback', async (request, reply) => {
    assertOidcReady(cfg);
    const ip = request.ip;
    const query = (request.query ?? {}) as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };

    const tx = verifyOidcTransaction(
      request.cookies[OIDC_TX_COOKIE],
      getOidcTxSigningKey(cfg),
      oidcClient.nowMs()
    );
    reply.clearCookie(OIDC_TX_COOKIE, { path: '/auth' });

    if (query.error) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', ip, result: 'idp_error', errorCode: query.error },
        'oidc callback error from idp'
      );
      throw unauthorized('Đăng nhập SSO bị từ chối hoặc đã bị hủy.');
    }

    if (!tx || !query.state || query.state !== tx.state || !query.code) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', ip, result: 'invalid_state_or_code' },
        'oidc callback invalid state or missing code'
      );
      throw badRequest('OIDC_INVALID_STATE', 'Phiên đăng nhập SSO không hợp lệ hoặc đã hết hạn.');
    }

    let tokens;
    try {
      tokens = await oidcClient.exchangeCode(query.code, tx.codeVerifier);
    } catch (err) {
      request.log.warn(
        {
          audit: 'login_failed',
          method: 'oidc',
          ip,
          result: err instanceof OidcUnreachableError ? 'iam_unavailable' : 'token_exchange_failed'
        },
        'oidc code exchange failed'
      );
      if (err instanceof OidcUnreachableError) {
        throw new AppError(503, 'IAM_UNAVAILABLE', 'Hệ thống xác thực tập trung (IAM) tạm thời không khả dụng.');
      }
      throw unauthorized('Không đổi được mã xác thực SSO.');
    }

    if (!tokens.id_token) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', ip, result: 'missing_id_token' },
        'oidc token response missing id_token'
      );
      throw unauthorized('Phản hồi SSO thiếu id_token.');
    }

    let idClaims;
    let accessClaims;
    try {
      idClaims = await oidcClient.verifyJwt(tokens.id_token, {
        expectedAudience: cfg.oidcClientId ?? '',
        verifyAudience: true,
        expectedNonce: tx.nonce
      });
      accessClaims = await oidcClient.verifyJwt(tokens.access_token, {
        verifyAudience: false
      });
    } catch (err) {
      request.log.warn(
        {
          audit: 'login_failed',
          method: 'oidc',
          ip,
          result: err instanceof OidcJwtValidationError ? 'invalid_jwt' : 'jwt_verify_error'
        },
        'oidc jwt validation failed'
      );
      if (err instanceof OidcUnreachableError) {
        throw new AppError(503, 'IAM_UNAVAILABLE', 'Không tải được khóa xác minh JWKS từ IAM.');
      }
      throw unauthorized('Token SSO không hợp lệ.');
    }

    const iss = idClaims.iss ?? '';
    const sub = idClaims.sub ?? '';
    if (!iss || !sub) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', iss: iss || null, sub: sub || null, ip, result: 'missing_iss_sub' },
        'oidc token missing iss or sub'
      );
      throw unauthorized('Token SSO thiếu thông tin định danh.');
    }

    // Kiểm tra group elib-* bắt buộc (chấp nhận từ access_token hoặc id_token đã verify chữ ký).
    const accessGroups = extractGroupsClaim(accessClaims);
    const idGroups = extractGroupsClaim(idClaims);
    const groups = accessGroups.length > 0 ? accessGroups : idGroups;
    const mappedRole = resolveElibRoleFromGroups(groups);
    if (!mappedRole) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', iss, sub, ip, result: 'missing_elib_group' },
        'oidc login rejected: missing elib-* group'
      );
      throw new AppError(
        403,
        'MISSING_ELIB_GROUP',
        'Tài khoản IAM của bạn chưa được cấp quyền truy cập elib (thiếu group elib-*).'
      );
    }

    // CHỈ liên kết thủ công theo (issuer, subject) — TUYỆT ĐỐI không ghép/fallback theo email.
    const linked = await pool.query(
      `SELECT u.id, u.username, u.email, u.role, u.display_name, u.status, u.user_type, u.must_change_password
       FROM user_identities ui
       JOIN users u ON u.id = ui.user_id
       WHERE ui.issuer = $1 AND ui.subject = $2`,
      [iss, sub]
    );
    const userRow = linked.rows[0] as LinkedUserRow | undefined;
    if (!userRow) {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', iss, sub, ip, result: 'identity_not_linked' },
        'oidc login rejected: identity not manually linked'
      );
      throw new AppError(
        403,
        'IDENTITY_NOT_LINKED',
        'Tài khoản IAM chưa được liên kết thủ công với người dùng elib. Vui lòng liên hệ quản trị viên.'
      );
    }

    if (userRow.status !== 'active') {
      request.log.warn(
        { audit: 'login_failed', method: 'oidc', userId: userRow.id, iss, sub, ip, result: 'account_not_active' },
        'oidc login rejected: local account not active'
      );
      throw forbidden('Tài khoản elib đang bị khóa hoặc chưa kích hoạt.');
    }

    // Đồng bộ role từ group elib-* và giữ user_type='internal'.
    await pool.query(
      "UPDATE users SET role = $2, user_type = 'internal', updated_at = now() WHERE id = $1",
      [userRow.id, mappedRole]
    );

    const encKey = getOidcEncryptionKey(cfg);
    const sessionTtlSeconds = cfg.sessionTtlDays * 24 * 60 * 60;
    const rawSessionToken = await createOidcSession(pool, {
      userId: userRow.id,
      ttlSeconds: sessionTtlSeconds,
      issuer: iss,
      sub,
      sid: typeof idClaims.sid === 'string' ? idClaims.sid : null,
      accessTokenEnc: encryptOidcSecret(tokens.access_token, encKey),
      refreshTokenEnc: tokens.refresh_token ? encryptOidcSecret(tokens.refresh_token, encKey) : null,
      idTokenEnc: encryptOidcSecret(tokens.id_token, encKey),
      verifiedAtIso: new Date(oidcClient.nowMs()).toISOString()
    });

    reply.setCookie(SESSION_COOKIE, rawSessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cfg.cookieSecure,
      path: '/',
      maxAge: sessionTtlSeconds
    });

    request.log.info(
      {
        audit: 'login',
        method: 'oidc',
        userId: userRow.id,
        iss,
        sub,
        role: mappedRole,
        ip,
        result: 'ok'
      },
      'user logged in via oidc'
    );

    return reply.redirect(sanitizeReturnTo(tx.returnTo), 302);
  });

  const handleLogout = async (request: { cookies: Record<string, string | undefined>; ip: string; log: { info: (o: unknown, m: string) => void } }, reply: { clearCookie: (n: string, o: object) => void; redirect: (u: string, c: number) => unknown; send: (b: unknown) => unknown }, asRedirect: boolean) => {
    const rawToken = request.cookies[SESSION_COOKIE];
    const info = await getOidcSessionTokens(pool, rawToken);
    await deleteSession(pool, rawToken);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });

    request.log.info(
      {
        audit: 'logout',
        method: info?.authMethod === 'oidc' ? 'oidc' : 'local',
        iss: info?.oidcIssuer ?? null,
        sub: info?.oidcSub ?? null,
        ip: request.ip,
        result: 'ok'
      },
      'user logged out'
    );

    let logoutUrl: string | null = null;
    if (info?.authMethod === 'oidc' && isOidcConfigured(cfg)) {
      try {
        const disc = await oidcClient.getDiscovery();
        if (disc.end_session_endpoint) {
          const params = new URLSearchParams({
            client_id: cfg.oidcClientId ?? '',
            post_logout_redirect_uri: cfg.oidcPostLogoutRedirectUri
          });
          if (info.idTokenEnc) {
            try {
              const plainIdToken = decryptOidcSecret(info.idTokenEnc, getOidcEncryptionKey(cfg));
              params.set('id_token_hint', plainIdToken);
            } catch {
              // ignore undecryptable historical token during logout
            }
          }
          logoutUrl = `${disc.end_session_endpoint}?${params.toString()}`;
        }
      } catch {
        // IAM unreachable during logout — local session is already deleted.
      }
    }

    if (asRedirect) {
      return reply.redirect(logoutUrl ?? cfg.oidcPostLogoutRedirectUri, 302);
    }
    return reply.send({ ok: true, logoutUrl });
  };

  app.get('/auth/logout', async (request, reply) => handleLogout(request, reply, true));
  app.post('/auth/logout', async (request, reply) => handleLogout(request, reply, false));

  app.post('/auth/backchannel-logout', async (request, reply) => {
    assertOidcReady(cfg);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const logoutToken = typeof body.logout_token === 'string' ? body.logout_token.trim() : '';
    if (!logoutToken) {
      request.log.warn(
        { audit: 'logout', method: 'backchannel', ip: request.ip, result: 'missing_logout_token' },
        'backchannel logout missing logout_token'
      );
      throw badRequest('MISSING_LOGOUT_TOKEN', 'Thiếu logout_token.');
    }

    let verified;
    try {
      verified = await oidcClient.verifyLogoutToken(logoutToken);
    } catch (err) {
      request.log.warn(
        {
          audit: 'logout',
          method: 'backchannel',
          ip: request.ip,
          result: err instanceof OidcTokenRejectedError ? 'rejected' : 'invalid_logout_token'
        },
        'backchannel logout token rejected'
      );
      if (err instanceof OidcUnreachableError) {
        throw new AppError(503, 'IAM_UNAVAILABLE', 'Không tải được JWKS từ IAM.');
      }
      throw badRequest('INVALID_LOGOUT_TOKEN', 'logout_token không hợp lệ.');
    }

    const iss = verified.claims.iss ?? '';
    const sid = typeof verified.claims.sid === 'string' ? verified.claims.sid : null;
    const sub = typeof verified.claims.sub === 'string' ? verified.claims.sub : null;

    let revoked = 0;
    if (sid) {
      revoked = await deleteSessionsByOidcSid(pool, iss, sid);
    } else if (sub) {
      revoked = await deleteSessionsByOidcSub(pool, iss, sub);
    }

    request.log.info(
      {
        audit: 'logout',
        method: 'backchannel',
        iss,
        sub,
        sid,
        revokedSessions: revoked,
        ip: request.ip,
        result: 'ok'
      },
      'backchannel logout processed'
    );

    return reply.code(200).send({ ok: true });
  });
}
