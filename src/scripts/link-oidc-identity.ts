import { loadConfig } from '../config.js';
import { createPool } from '../db.js';

/**
 * CLI liên kết / gỡ liên kết thủ công (issuer, subject) <-> user_id trong bảng user_identities.
 * KHÔNG bao giờ tự ghép theo email lúc runtime.
 *
 * Ví dụ:
 *   npm run link-oidc -- --user-id <uuid> --issuer http://<TAILSCALE_IP>:8080/realms/smartrail --sub <kc-sub>
 *   npm run link-oidc -- --email nhanvien@tecco1.vn --issuer http://<TAILSCALE_IP>:8080/realms/smartrail --sub <kc-sub>
 *   npm run link-oidc -- --unlink --issuer <iss> --sub <kc-sub>
 *   npm run link-oidc -- --list --email nhanvien@tecco1.vn
 */
function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const cfg = loadConfig();
const pool = createPool(cfg.databaseUrl);

try {
  const issuer = (argValue('--issuer') ?? cfg.oidcIssuer ?? '').trim().replace(/\/+$/, '');
  const sub = (argValue('--sub') ?? '').trim();
  const userIdArg = (argValue('--user-id') ?? '').trim();
  const emailArg = (argValue('--email') ?? '').trim().toLowerCase();
  const unlink = process.argv.includes('--unlink');
  const list = process.argv.includes('--list');

  if (list) {
    const res = emailArg
      ? await pool.query(
          `SELECT ui.id, ui.user_id, u.email, ui.issuer, ui.subject, ui.linked_at
           FROM user_identities ui JOIN users u ON u.id = ui.user_id
           WHERE lower(u.email) = $1 ORDER BY ui.linked_at DESC`,
          [emailArg]
        )
      : await pool.query(
          `SELECT ui.id, ui.user_id, u.email, ui.issuer, ui.subject, ui.linked_at
           FROM user_identities ui JOIN users u ON u.id = ui.user_id
           ORDER BY ui.linked_at DESC LIMIT 200`
        );
    console.table(res.rows);
    process.exit(0);
  }

  if (unlink) {
    if (!issuer || !sub) {
      console.error('Thiếu --issuer hoặc --sub để gỡ liên kết.');
      process.exit(1);
    }
    const res = await pool.query(
      'DELETE FROM user_identities WHERE issuer = $1 AND subject = $2 RETURNING id, user_id',
      [issuer, sub]
    );
    if (res.rows.length === 0) {
      console.error('Không tìm thấy liên kết khớp (issuer, subject).');
      process.exit(1);
    }
    console.log(`Đã gỡ liên kết OIDC: issuer=${issuer} sub=${sub}`);
    process.exit(0);
  }

  if (!issuer || !sub || (!userIdArg && !emailArg)) {
    console.error('Cách dùng: npm run link-oidc -- (--user-id <uuid> | --email <email>) --issuer <url> --sub <kc-sub>');
    process.exit(1);
  }

  const userRes = userIdArg
    ? await pool.query('SELECT id, email, status, role FROM users WHERE id = $1', [userIdArg])
    : await pool.query("SELECT id, email, status, role FROM users WHERE lower(email) = $1 AND status <> 'rejected'", [emailArg]);

  const target = userRes.rows[0] as { id: string; email: string; status: string; role: string } | undefined;
  if (!target) {
    console.error('Không tìm thấy người dùng elib tương ứng.');
    process.exit(1);
  }

  const inserted = await pool.query(
    `INSERT INTO user_identities (user_id, issuer, subject)
     VALUES ($1, $2, $3)
     RETURNING id, user_id, issuer, subject, linked_at`,
    [target.id, issuer, sub]
  );
  console.log('Đã liên kết thủ công OIDC identity:', inserted.rows[0]);
} finally {
  await pool.end();
}
