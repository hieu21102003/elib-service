import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomUUID,
  type KeyObject
} from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { LocalDiskStorage } from '../src/storage/local-disk.js';
import { hashPassword } from '../src/auth/password.js';
import {
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  OIDC_TX_COOKIE,
  OidcClient,
  decryptOidcSecret,
  encryptOidcSecret,
  getOidcEncryptionKey,
  resolveElibRoleFromGroups
} from '../src/auth/oidc.js';
import { SESSION_COOKIE } from '../src/auth/session.js';

const ISSUER = 'https://auth.smart-rail.vn/realms/smartrail';
const INTERNAL_URL = 'http://keycloak:8080';
const CLIENT_ID = 'elib-lab';
const CLIENT_SECRET = 'test-client-secret-for-vitest';
const REDIRECT_URI = 'http://127.0.0.1:3200/auth/callback';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: 'test-key-1',
  use: 'sig',
  alg: 'RS256'
};

function signJwt(payload: Record<string, unknown>, priv: KeyObject = privateKey, kid = 'test-key-1'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  const sig = signer.sign(priv).toString('base64url');
  return `${header}.${body}.${sig}`;
}

function parseSetCookies(res: { headers: Record<string, unknown> }): Record<string, { value: string; raw: string }> {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const out: Record<string, { value: string; raw: string }> = {};
  for (const line of list) {
    const first = line.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      out[first.slice(0, eq).trim()] = { value: first.slice(eq + 1), raw: line };
    }
  }
  return out;
}

interface FakeUser {
  id: string;
  username: string | null;
  email: string;
  password_hash: string;
  role: string;
  display_name: string | null;
  status: string;
  user_type: string | null;
  must_change_password: boolean;
}

interface FakeSession {
  user_id: string;
  token_hash: string;
  expires_at: Date;
  auth_method: string;
  oidc_issuer: string | null;
  oidc_sub: string | null;
  oidc_sid: string | null;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  id_token_enc: string | null;
  last_iam_verified_at: Date | null;
  iam_status: string;
}

interface FakeIdentity {
  id: string;
  user_id: string;
  issuer: string;
  subject: string;
  linked_by: string | null;
  linked_at: Date;
}

interface FakeDoc {
  id: string;
  status: string;
  visibility: string;
  created_by: string | null;
  file_id: string;
  storage_path: string;
  original_filename: string;
  mime_type: string;
  file_size: string;
}

class OidcFakePool {
  users: FakeUser[] = [];
  identities: FakeIdentity[] = [];
  sessions = new Map<string, FakeSession>();
  docs: FakeDoc[] = [];

  async addUser(input: {
    email: string;
    password: string;
    role?: string;
    status?: string;
    userType?: string | null;
    username?: string | null;
  }): Promise<FakeUser> {
    const u: FakeUser = {
      id: randomUUID(),
      username: input.username ?? null,
      email: input.email,
      password_hash: await hashPassword(input.password),
      role: input.role ?? 'viewer',
      display_name: 'Test User',
      status: input.status ?? 'active',
      user_type: input.userType === undefined ? 'internal' : input.userType,
      must_change_password: false
    };
    this.users.push(u);
    return u;
  }

  linkIdentity(userId: string, issuer: string, subject: string): FakeIdentity {
    const id: FakeIdentity = {
      id: randomUUID(),
      user_id: userId,
      issuer,
      subject,
      linked_by: null,
      linked_at: new Date()
    };
    this.identities.push(id);
    return id;
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> {
    const s = sql.replace(/\s+/g, ' ').trim();

    // --- user_identities ---
    if (s.includes('FROM user_identities ui JOIN users u ON u.id = ui.user_id WHERE ui.issuer = $1 AND ui.subject = $2')) {
      const ui = this.identities.find((x) => x.issuer === params[0] && x.subject === params[1]);
      if (!ui) return { rows: [] };
      const u = this.users.find((x) => x.id === ui.user_id);
      return { rows: u ? [{ ...u }] : [] };
    }
    if (s.startsWith('SELECT issuer, subject FROM user_identities WHERE user_id = $1')) {
      const rows = this.identities
        .filter((x) => x.user_id === params[0])
        .map((x) => ({ issuer: x.issuer, subject: x.subject }));
      return { rows };
    }
    if (s.startsWith('SELECT id, user_id, issuer, subject, linked_by, linked_at FROM user_identities')) {
      return { rows: this.identities.filter((x) => x.user_id === params[0]).map((x) => ({ ...x })) };
    }
    if (s.startsWith('INSERT INTO user_identities')) {
      const dup = this.identities.find(
        (x) =>
          (x.issuer === params[1] && x.subject === params[2]) ||
          (x.user_id === params[0] && x.issuer === params[1])
      );
      if (dup) {
        const err = Object.assign(new Error('duplicate key'), { code: '23505' });
        throw err;
      }
      const created: FakeIdentity = {
        id: randomUUID(),
        user_id: String(params[0]),
        issuer: String(params[1]),
        subject: String(params[2]),
        linked_by: (params[3] as string) ?? null,
        linked_at: new Date()
      };
      this.identities.push(created);
      return { rows: [{ ...created }] };
    }
    if (s.startsWith('DELETE FROM user_identities WHERE id = $1 AND user_id = $2')) {
      const idx = this.identities.findIndex((x) => x.id === params[0] && x.user_id === params[1]);
      if (idx < 0) return { rows: [] };
      const [removed] = this.identities.splice(idx, 1);
      return { rows: [{ issuer: removed.issuer, subject: removed.subject }] };
    }

    // --- sessions ---
    if (s.includes('FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1')) {
      const sess = this.sessions.get(String(params[0]));
      if (!sess || sess.expires_at.getTime() <= Date.now()) return { rows: [] };
      const u = this.users.find((x) => x.id === sess.user_id);
      if (!u) return { rows: [] };
      return { rows: [{ ...u, ...sess }] };
    }
    if (s.startsWith('SELECT last_iam_verified_at, iam_status, access_token_enc')) {
      const sess = this.sessions.get(String(params[0]));
      return { rows: sess ? [{ ...sess }] : [] };
    }
    if (s.startsWith('SELECT auth_method, id_token_enc, oidc_issuer, oidc_sub FROM sessions')) {
      const sess = this.sessions.get(String(params[0]));
      return { rows: sess ? [{ ...sess }] : [] };
    }
    if (s.startsWith('INSERT INTO sessions ( user_id, token_hash, expires_at, auth_method,')) {
      const sess: FakeSession = {
        user_id: String(params[0]),
        token_hash: String(params[1]),
        expires_at: new Date(String(params[2])),
        auth_method: 'oidc',
        oidc_issuer: (params[3] as string) ?? null,
        oidc_sub: (params[4] as string) ?? null,
        oidc_sid: (params[5] as string) ?? null,
        access_token_enc: (params[6] as string) ?? null,
        refresh_token_enc: (params[7] as string) ?? null,
        id_token_enc: (params[8] as string) ?? null,
        last_iam_verified_at: new Date(String(params[9])),
        iam_status: 'ok'
      };
      this.sessions.set(sess.token_hash, sess);
      return { rows: [] };
    }
    if (s.startsWith('INSERT INTO sessions (user_id, token_hash, expires_at)')) {
      const sess: FakeSession = {
        user_id: String(params[0]),
        token_hash: String(params[1]),
        expires_at: new Date(String(params[2])),
        auth_method: 'local',
        oidc_issuer: null,
        oidc_sub: null,
        oidc_sid: null,
        access_token_enc: null,
        refresh_token_enc: null,
        id_token_enc: null,
        last_iam_verified_at: null,
        iam_status: 'ok'
      };
      this.sessions.set(sess.token_hash, sess);
      return { rows: [] };
    }
    if (s.startsWith('UPDATE sessions SET access_token_enc = $2')) {
      const sess = this.sessions.get(String(params[0]));
      if (sess) {
        sess.access_token_enc = String(params[1]);
        sess.refresh_token_enc = (params[2] as string) ?? sess.refresh_token_enc;
        sess.id_token_enc = (params[3] as string) ?? sess.id_token_enc;
        sess.last_iam_verified_at = new Date(String(params[4]));
        sess.iam_status = 'ok';
      }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE sessions SET iam_status = 'unreachable'")) {
      const sess = this.sessions.get(String(params[0]));
      if (sess) sess.iam_status = 'unreachable';
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM sessions WHERE token_hash = $1')) {
      this.sessions.delete(String(params[0]));
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM sessions WHERE oidc_issuer = $1 AND oidc_sid = $2')) {
      const deleted: Record<string, unknown>[] = [];
      for (const [k, v] of this.sessions) {
        if (v.oidc_issuer === params[0] && v.oidc_sid === params[1]) {
          this.sessions.delete(k);
          deleted.push({ token_hash: k });
        }
      }
      return { rows: deleted, rowCount: deleted.length };
    }
    if (s.startsWith('DELETE FROM sessions WHERE oidc_issuer = $1 AND oidc_sub = $2')) {
      const deleted: Record<string, unknown>[] = [];
      for (const [k, v] of this.sessions) {
        if (v.oidc_issuer === params[0] && v.oidc_sub === params[1]) {
          this.sessions.delete(k);
          deleted.push({ token_hash: k });
        }
      }
      return { rows: deleted, rowCount: deleted.length };
    }
    if (s.startsWith('DELETE FROM sessions WHERE user_id = $1')) {
      for (const [k, v] of this.sessions) {
        if (v.user_id === params[0]) this.sessions.delete(k);
      }
      return { rows: [] };
    }

    // --- users ---
    if (s.includes('FROM users WHERE lower(email) = $1')) {
      const id = String(params[0]).toLowerCase();
      const u = this.users.find((x) => x.email.toLowerCase() === id);
      return { rows: u ? [{ ...u }] : [] };
    }
    if (s.startsWith('SELECT id, username, email, role, display_name, full_name, organization, status, user_type, must_change_password, reject_reason, created_at, updated_at FROM users WHERE status = $1')) {
      return { rows: this.users.filter((u) => u.status === params[0]).map((u) => ({ ...u, full_name: null, organization: null, reject_reason: null, created_at: new Date(), updated_at: new Date() })) };
    }
    if (s.startsWith('SELECT id, username, email, role, display_name, full_name, organization, status, user_type, must_change_password, reject_reason, created_at, updated_at FROM users WHERE id = $1')) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ ...u, full_name: null, organization: null, reject_reason: null, created_at: new Date(), updated_at: new Date() }] : [] };
    }
    if (s.startsWith("SELECT COUNT(*)::int AS total FROM users WHERE status = 'pending'")) {
      return { rows: [{ total: this.users.filter((u) => u.status === 'pending').length }] };
    }
    if (s.startsWith("UPDATE users SET role = $2, user_type = 'internal'")) {
      const u = this.users.find((x) => x.id === params[0]);
      if (u) {
        u.role = String(params[1]);
        u.user_type = 'internal';
      }
      return { rows: [] };
    }

    // --- login_attempts ---
    if (s.includes('FROM login_attempts')) return { rows: [] };
    if (s.includes('INTO login_attempts') || s.includes('UPDATE login_attempts') || s.includes('DELETE FROM login_attempts')) {
      return { rows: [] };
    }

    // --- documents ---
    if (s.includes('FROM documents d JOIN document_files f ON f.document_id = d.id')) {
      const doc = this.docs.find((d) => d.id === params[0] && d.file_id === params[1]);
      return {
        rows: doc
          ? [
              {
                doc_id: doc.id,
                status: doc.status,
                visibility: doc.visibility,
                created_by: doc.created_by,
                file_id: doc.file_id,
                storage_path: doc.storage_path,
                original_filename: doc.original_filename,
                mime_type: doc.mime_type,
                file_size: doc.file_size
              }
            ]
          : []
      };
    }
    if (s.startsWith('SELECT COUNT(*)::int AS total FROM documents d')) {
      return { rows: [{ total: this.docs.length }] };
    }
    if (s.includes('FROM documents d LEFT JOIN LATERAL')) {
      return { rows: [] };
    }

    throw new Error(`Unhandled SQL in OidcFakePool: ${s}`);
  }
}

describe('OIDC SSO (elib-service Phase 2)', () => {
  let tmpRoot: string;
  let storage: LocalDiskStorage;
  let cfg: AppConfig;
  let logs: Record<string, unknown>[];
  let logStream: Writable;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(tmpdir(), 'elib-oidc-test-'));
    storage = new LocalDiskStorage(tmpRoot);
    await mkdir(path.join(tmpRoot, 'originals'), { recursive: true });
    cfg = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://unused',
      STORAGE_ROOT: tmpRoot,
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      COOKIE_SECURE: 'true',
      TRUST_PROXY: '1',
      OIDC_ENABLED: 'true',
      OIDC_ISSUER: ISSUER,
      OIDC_INTERNAL_URL: INTERNAL_URL,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      OIDC_REDIRECT_URI: REDIRECT_URI,
      OIDC_POST_LOGOUT_REDIRECT_URI: 'http://127.0.0.1:3200/',
      OIDC_TOKEN_ENC_KEY: 'test-oidc-enc-key-0123456789abcdef',
      OIDC_REFRESH_CHECK_SECONDS: '300',
      OIDC_OFFLINE_GRACE_SECONDS: '14400',
      OIDC_HTTP_TIMEOUT_MS: '2000',
      OIDC_LOCAL_BREAK_GLASS_EMAILS: 'breakglass@tecco1.vn'
    });
    // Existing config helpers read process.env directly; enforce explicitly for test determinism.
    cfg.cookieSecure = true;
    cfg.trustProxy = 1;
  });

  afterAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    logs = [];
    logStream = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            logs.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-json
          }
        }
        cb();
      }
    });
  });

  function makeMockOidc(opts: {
    clock?: () => number;
    groups?: () => string[];
    sub?: string;
    email?: string;
    sid?: string;
    refreshHandler?: (callCount: number) => { status: number; body?: Record<string, unknown>; throwNetwork?: boolean };
  }) {
    let nowVal = opts.clock ? opts.clock() : Date.now();
    const getNow = () => (opts.clock ? opts.clock() : nowVal);
    let refreshCalls = 0;
    const requestedUrls: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);

      if (url.endsWith('/.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
            token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
            jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
            end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/protocol/openid-connect/certs')) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      if (url.endsWith('/protocol/openid-connect/token')) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        const grantType = body.get('grant_type');
        const nowSec = Math.floor(getNow() / 1000);
        const groups = opts.groups ? opts.groups() : ['elib-editor'];

        if (grantType === 'authorization_code') {
          const nonce = lastNonce;
          const idToken = signJwt({
            iss: ISSUER,
            sub: opts.sub ?? 'kc-sub-1',
            aud: CLIENT_ID,
            sid: opts.sid ?? 'kc-sid-1',
            nonce,
            email: opts.email ?? 'staff@tecco1.vn',
            groups,
            iat: nowSec,
            exp: nowSec + 300
          });
          const accessToken = signJwt({
            iss: ISSUER,
            sub: opts.sub ?? 'kc-sub-1',
            aud: 'account',
            sid: opts.sid ?? 'kc-sid-1',
            groups,
            iat: nowSec,
            exp: nowSec + 300
          });
          return new Response(
            JSON.stringify({
              access_token: accessToken,
              id_token: idToken,
              refresh_token: 'refresh-v1',
              expires_in: 300,
              token_type: 'Bearer'
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (grantType === 'refresh_token') {
          refreshCalls += 1;
          // Small delay to exercise concurrent refresh locking across tabs.
          await new Promise((r) => setTimeout(r, 30));
          if (opts.refreshHandler) {
            const out = opts.refreshHandler(refreshCalls);
            if (out.throwNetwork) {
              throw new TypeError('connect ECONNREFUSED');
            }
            if (out.status !== 200) {
              return new Response(JSON.stringify(out.body ?? { error: 'invalid_grant' }), {
                status: out.status,
                headers: { 'Content-Type': 'application/json' }
              });
            }
            return new Response(JSON.stringify(out.body), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          const accessToken = signJwt({
            iss: ISSUER,
            sub: opts.sub ?? 'kc-sub-1',
            sid: opts.sid ?? 'kc-sid-1',
            groups,
            iat: nowSec,
            exp: nowSec + 300
          });
          const idToken = signJwt({
            iss: ISSUER,
            sub: opts.sub ?? 'kc-sub-1',
            aud: CLIENT_ID,
            sid: opts.sid ?? 'kc-sid-1',
            groups,
            iat: nowSec,
            exp: nowSec + 300
          });
          return new Response(
            JSON.stringify({
              access_token: accessToken,
              id_token: idToken,
              refresh_token: `refresh-v${refreshCalls + 1}`,
              expires_in: 300
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }

      return new Response('not found', { status: 404 });
    };

    let lastNonce = '';
    const client = new OidcClient(cfg, { fetchImpl, now: getNow });

    return {
      client,
      requestedUrls,
      getRefreshCalls: () => refreshCalls,
      setLastNonce: (n: string) => {
        lastNonce = n;
      },
      advanceMs: (ms: number) => {
        nowVal += ms;
      }
    };
  }

  async function performSsoLogin(app: Awaited<ReturnType<typeof createApp>>, mock: ReturnType<typeof makeMockOidc>, ip = '203.0.113.10') {
    const loginRes = await app.inject({
      method: 'GET',
      url: '/auth/login?return_to=/',
      headers: { 'x-forwarded-for': ip }
    });
    expect(loginRes.statusCode).toBe(302);
    const location = new URL(String(loginRes.headers.location));
    expect(location.origin).toBe(new URL(ISSUER).origin);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    const state = location.searchParams.get('state') ?? '';
    const nonce = location.searchParams.get('nonce') ?? '';
    mock.setLastNonce(nonce);

    const txCookies = parseSetCookies(loginRes);
    expect(txCookies[OIDC_TX_COOKIE]).toBeDefined();
    expect(txCookies[OIDC_TX_COOKIE].raw.toLowerCase()).toContain('samesite=lax');
    expect(txCookies[OIDC_TX_COOKIE].raw.toLowerCase()).toContain('httponly');

    const cbRes = await app.inject({
      method: 'GET',
      url: `/auth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
      headers: {
        cookie: `${OIDC_TX_COOKIE}=${txCookies[OIDC_TX_COOKIE].value}`,
        'x-forwarded-for': ip
      }
    });
    return { loginRes, cbRes };
  }

  it('encrypts/decrypts OIDC tokens and maps elib groups accurately', () => {
    const key = getOidcEncryptionKey(cfg);
    const cipher = encryptOidcSecret('super-secret-refresh-token', key);
    expect(cipher).not.toContain('super-secret-refresh-token');
    expect(decryptOidcSecret(cipher, key)).toBe('super-secret-refresh-token');

    expect(resolveElibRoleFromGroups(['/elib-viewer'])).toBe('viewer');
    expect(resolveElibRoleFromGroups(['elib-viewer', 'elib-editor'])).toBe('editor');
    expect(resolveElibRoleFromGroups(['elib-editor', 'elib-admin'])).toBe('admin');
    expect(resolveElibRoleFromGroups(['esign-admin', 'iam-admin'])).toBeNull();
    expect(resolveElibRoleFromGroups([])).toBeNull();
  });

  it('logs in manually linked (iss, sub) user with split-horizon URLs, encrypted server-side tokens, and audit log', async () => {
    const pool = new OidcFakePool();
    const user = await pool.addUser({ email: 'staff@tecco1.vn', password: 'StrongPassword123!', role: 'viewer', userType: 'internal' });
    pool.linkIdentity(user.id, ISSUER, 'kc-sub-staff');

    const mock = makeMockOidc({ sub: 'kc-sub-staff', email: 'staff@tecco1.vn', groups: () => ['elib-editor'] });
    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock, '87.81.226.56');
      expect(cbRes.statusCode).toBe(302);
      const cookies = parseSetCookies(cbRes);
      const sessionTok = cookies[SESSION_COOKIE]?.value;
      expect(sessionTok).toBeTruthy();
      expect(cookies[SESSION_COOKIE].raw.toLowerCase()).toContain('httponly');

      // Split-horizon: discovery/token/jwks must use INTERNAL_URL, never public ISSUER.
      expect(mock.requestedUrls.some((u) => u.startsWith(INTERNAL_URL))).toBe(true);
      expect(mock.requestedUrls.every((u) => !u.startsWith(ISSUER))).toBe(true);

      // Role synced to editor from elib-editor group
      expect(user.role).toBe('editor');
      expect(user.user_type).toBe('internal');

      // Stored tokens in DB are encrypted (never plaintext)
      const tokenHash = createHash('sha256').update(sessionTok!).digest('hex');
      const stored = pool.sessions.get(tokenHash)!;
      expect(stored.refresh_token_enc).toBeTruthy();
      expect(stored.refresh_token_enc).not.toContain('refresh-v1');
      expect(stored.access_token_enc?.startsWith('v1.')).toBe(true);

      // Audit log recorded login with IP, iss, sub
      const loginAudit = logs.find((l) => l.audit === 'login' && l.method === 'oidc');
      expect(loginAudit).toMatchObject({ userId: user.id, iss: ISSUER, sub: 'kc-sub-staff', ip: '87.81.226.56', result: 'ok' });
    } finally {
      await app.close();
    }
  });

  it('rejects unlinked user even when email matches (no auto-link by email)', async () => {
    const pool = new OidcFakePool();
    await pool.addUser({ email: 'same@tecco1.vn', password: 'StrongPassword123!', role: 'viewer' });

    const mock = makeMockOidc({ sub: 'kc-unlinked-sub', email: 'same@tecco1.vn', groups: () => ['elib-viewer'] });
    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock);
      expect(cbRes.statusCode).toBe(403);
      expect(cbRes.json().error.code).toBe('IDENTITY_NOT_LINKED');
      expect(pool.sessions.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('rejects valid user missing elib-* group with 403 and creates no session', async () => {
    const pool = new OidcFakePool();
    const user = await pool.addUser({ email: 'nogroup@tecco1.vn', password: 'StrongPassword123!', role: 'viewer' });
    pool.linkIdentity(user.id, ISSUER, 'kc-nogroup');

    const mock = makeMockOidc({ sub: 'kc-nogroup', email: 'nogroup@tecco1.vn', groups: () => ['esign-admin'] });
    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock);
      expect(cbRes.statusCode).toBe(403);
      expect(cbRes.json().error.code).toBe('MISSING_ELIB_GROUP');
      expect(pool.sessions.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('blocks local password login for IAM-linked user, while external and break-glass users still login locally', async () => {
    const pool = new OidcFakePool();
    const linked = await pool.addUser({ email: 'staff@tecco1.vn', password: 'StaffPassword123!', userType: 'internal' });
    pool.linkIdentity(linked.id, ISSUER, 'kc-staff');
    await pool.addUser({ email: 'guest@partner.vn', password: 'GuestPassword123!', userType: 'external' });
    const bg = await pool.addUser({ email: 'breakglass@tecco1.vn', password: 'BreakGlassPassword123!', userType: 'internal' });
    pool.linkIdentity(bg.id, ISSUER, 'kc-bg');

    const mock = makeMockOidc({});
    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '87.81.226.56' },
        payload: { identifier: 'staff@tecco1.vn', password: 'StaffPassword123!' }
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.code).toBe('SSO_REQUIRED');
      expect(logs.some((l) => l.audit === 'login_failed' && l.result === 'sso_required' && l.ip === '87.81.226.56')).toBe(true);

      const ext = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '87.81.226.56' },
        payload: { identifier: 'guest@partner.vn', password: 'GuestPassword123!' }
      });
      expect(ext.statusCode).toBe(200);
      expect(logs.some((l) => l.audit === 'login' && l.method === 'local' && l.ip === '87.81.226.56')).toBe(true);

      const bgRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'breakglass@tecco1.vn', password: 'BreakGlassPassword123!' }
      });
      expect(bgRes.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('locks concurrent refresh rotation, syncs role, and revokes on invalid_grant', async () => {
    const pool = new OidcFakePool();
    const user = await pool.addUser({ email: 'multi@tecco1.vn', password: 'StrongPassword123!', role: 'viewer' });
    pool.linkIdentity(user.id, ISSUER, 'kc-multi');

    let nowMs = Date.now();
    let currentGroups = ['elib-viewer'];
    let revokeRefresh = false;

    const mock = makeMockOidc({
      clock: () => nowMs,
      sub: 'kc-multi',
      groups: () => currentGroups,
      refreshHandler: () => {
        if (revokeRefresh) return { status: 400, body: { error: 'invalid_grant' } };
        const nowSec = Math.floor(nowMs / 1000);
        return {
          status: 200,
          body: {
            access_token: signJwt({ iss: ISSUER, sub: 'kc-multi', sid: 'kc-sid-1', groups: currentGroups, iat: nowSec, exp: nowSec + 300 }),
            id_token: signJwt({ iss: ISSUER, sub: 'kc-multi', aud: CLIENT_ID, sid: 'kc-sid-1', groups: currentGroups, iat: nowSec, exp: nowSec + 300 }),
            refresh_token: 'refresh-rotated'
          }
        };
      }
    });

    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock);
      const tok = parseSetCookies(cbRes)[SESSION_COOKIE].value;

      // Advance past 5-minute refresh-check interval & elevate group in Keycloak.
      nowMs += 301_000;
      currentGroups = ['elib-admin'];

      // 3 concurrent tab requests must trigger only 1 upstream refresh call.
      const responses = await Promise.all([
        app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `${SESSION_COOKIE}=${tok}` } }),
        app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `${SESSION_COOKIE}=${tok}` } }),
        app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `${SESSION_COOKIE}=${tok}` } })
      ]);
      expect(responses.every((r) => r.statusCode === 200)).toBe(true);
      expect(mock.getRefreshCalls()).toBe(1);
      expect(user.role).toBe('admin');

      // Disable user in Keycloak -> next refresh-check fails and revokes session immediately.
      nowMs += 301_000;
      revokeRefresh = true;
      const afterDisable = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `${SESSION_COOKIE}=${tok}` }
      });
      expect(afterDisable.statusCode).toBe(401);
      expect(pool.sessions.size).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('allows read-only access for up to 4h when IAM is down, but fails closed on admin routes', async () => {
    const pool = new OidcFakePool();
    const admin = await pool.addUser({ email: 'admin@tecco1.vn', password: 'StrongPassword123!', role: 'admin' });
    pool.linkIdentity(admin.id, ISSUER, 'kc-admin');

    let nowMs = Date.now();
    let iamDown = false;
    const mock = makeMockOidc({
      clock: () => nowMs,
      sub: 'kc-admin',
      groups: () => ['elib-admin'],
      refreshHandler: () => {
        if (iamDown) return { status: 0, throwNetwork: true };
        const nowSec = Math.floor(nowMs / 1000);
        return {
          status: 200,
          body: {
            access_token: signJwt({ iss: ISSUER, sub: 'kc-admin', sid: 'kc-sid-1', groups: ['elib-admin'], iat: nowSec, exp: nowSec + 300 }),
            id_token: signJwt({ iss: ISSUER, sub: 'kc-admin', aud: CLIENT_ID, sid: 'kc-sid-1', groups: ['elib-admin'], iat: nowSec, exp: nowSec + 300 }),
            refresh_token: 'refresh-ok'
          }
        };
      }
    });

    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock);
      const tok = parseSetCookies(cbRes)[SESSION_COOKIE].value;

      iamDown = true;
      // Within 4h grace (e.g. 2h later): reading /api/auth/me works, admin fails closed with 503.
      nowMs += 2 * 60 * 60 * 1000;
      const readRes = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `${SESSION_COOKIE}=${tok}` }
      });
      expect(readRes.statusCode).toBe(200);
      expect(readRes.json().user.iamReachable).toBe(false);

      const adminRes = await app.inject({
        method: 'GET',
        url: '/api/admin/users?status=pending',
        headers: { cookie: `${SESSION_COOKIE}=${tok}` }
      });
      expect(adminRes.statusCode).toBe(503);
      expect(adminRes.json().error.code).toBe('IAM_UNAVAILABLE');

      // Past 4h grace: even read sessions are rejected.
      nowMs += 3 * 60 * 60 * 1000;
      const expiredRead = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `${SESSION_COOKIE}=${tok}` }
      });
      expect(expiredRead.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('verifies Backchannel Logout JWT, revokes matching session, rejects replays, and audits download', async () => {
    const pool = new OidcFakePool();
    const user = await pool.addUser({ email: 'dl@tecco1.vn', password: 'StrongPassword123!', role: 'admin' });
    pool.linkIdentity(user.id, ISSUER, 'kc-dl');

    const docId = randomUUID();
    const fileId = randomUUID();
    const relPath = `originals/${docId}/v1/${fileId}.txt`;
    await mkdir(path.dirname(path.join(tmpRoot, relPath)), { recursive: true });
    await writeFile(path.join(tmpRoot, relPath), 'hello world');
    pool.docs.push({
      id: docId,
      status: 'published',
      visibility: 'internal',
      created_by: user.id,
      file_id: fileId,
      storage_path: relPath,
      original_filename: 'hello.txt',
      mime_type: 'text/plain',
      file_size: '11'
    });

    const mock = makeMockOidc({ sub: 'kc-dl', sid: 'sid-bc-1', groups: () => ['elib-admin'] });
    const app = await createApp({ pool: pool as unknown as pg.Pool, storage, config: cfg, oidcClient: mock.client, logStream });
    try {
      const { cbRes } = await performSsoLogin(app, mock, '87.81.226.56');
      const tok = parseSetCookies(cbRes)[SESSION_COOKIE].value;

      // Download original -> emits audit: 'download' with real IP
      const dlRes = await app.inject({
        method: 'GET',
        url: `/api/documents/${docId}/files/${fileId}/download`,
        headers: { cookie: `${SESSION_COOKIE}=${tok}`, 'x-forwarded-for': '87.81.226.56' }
      });
      expect(dlRes.statusCode).toBe(200);
      expect(logs.some((l) => l.audit === 'download' && l.userId === user.id && l.ip === '87.81.226.56')).toBe(true);

      const nowSec = Math.floor(Date.now() / 1000);
      const logoutToken = signJwt({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'kc-dl',
        sid: 'sid-bc-1',
        jti: 'jti-unique-1',
        iat: nowSec,
        exp: nowSec + 120,
        events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} }
      });

      const bcRes = await app.inject({
        method: 'POST',
        url: '/auth/backchannel-logout',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: `logout_token=${encodeURIComponent(logoutToken)}`
      });
      expect(bcRes.statusCode).toBe(200);
      expect(pool.sessions.size).toBe(0);
      expect(logs.some((l) => l.audit === 'logout' && l.method === 'backchannel' && l.result === 'ok')).toBe(true);

      // Replay must be rejected
      const replayRes = await app.inject({
        method: 'POST',
        url: '/auth/backchannel-logout',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: `logout_token=${encodeURIComponent(logoutToken)}`
      });
      expect(replayRes.statusCode).toBe(400);

      // nonce in logout_token must be rejected
      const nonceToken = signJwt({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'kc-dl',
        jti: 'jti-nonce-bad',
        nonce: 'forbidden',
        iat: nowSec,
        exp: nowSec + 120,
        events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} }
      });
      const badNonceRes = await app.inject({
        method: 'POST',
        url: '/auth/backchannel-logout',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: `logout_token=${encodeURIComponent(nonceToken)}`
      });
      expect(badNonceRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
