import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import {
  grantStandardAccess,
  listStandardAccessGrants,
  revokeStandardAccess
} from '../standards/access.js';
import { lightNormalizeCode } from '../standards/light-normalize.js';
import { findStandardByCode } from '../standards/repository.js';

export type GrantCliCommand = 'grant' | 'revoke' | 'list';

export interface ParsedGrantCliArgs {
  command: GrantCliCommand;
  userId?: string;
  userEmail?: string;
  standardId?: string;
  standardCode?: string;
  baseKey?: string;
  grantedById?: string;
  grantedByEmail?: string;
  revokedById?: string;
  revokedByEmail?: string;
  grantId?: string;
  expiresAt?: string;
  note?: string;
  includeInactive: boolean;
}

function readFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Thiếu giá trị cho tham số ${flag}.`);
  }
  return next.trim();
}

/**
 * Phân tích tham số CLI quản lý quyền xem tiêu chuẩn (`grant` | `revoke` | `list`).
 * Ví dụ:
 *   npm run standard:grants -- grant --user-email khach@dn.vn --standard-code "TCVN 9143:2022" --granted-by-email admin@congty.vn --expires-at 2027-01-01T00:00:00Z
 *   npm run standard:grants -- revoke --user-email khach@dn.vn --standard-code "TCVN 9143:2022" --revoked-by-email admin@congty.vn
 *   npm run standard:grants -- list --user-email khach@dn.vn
 */
export function parseStandardGrantsArgs(argv: string[]): ParsedGrantCliArgs {
  const cmd = argv[0];
  if (cmd !== 'grant' && cmd !== 'revoke' && cmd !== 'list') {
    throw new Error(
      'Lệnh không hợp lệ. Dùng: standard:grants -- <grant|revoke|list> [tùy chọn]'
    );
  }

  const parsed: ParsedGrantCliArgs = {
    command: cmd,
    userId: readFlagValue(argv, '--user-id'),
    userEmail: readFlagValue(argv, '--user-email'),
    standardId: readFlagValue(argv, '--standard-id'),
    standardCode: readFlagValue(argv, '--standard-code'),
    baseKey: readFlagValue(argv, '--base-key'),
    grantedById: readFlagValue(argv, '--granted-by-id'),
    grantedByEmail: readFlagValue(argv, '--granted-by-email'),
    revokedById: readFlagValue(argv, '--revoked-by-id'),
    revokedByEmail: readFlagValue(argv, '--revoked-by-email'),
    grantId: readFlagValue(argv, '--grant-id'),
    expiresAt: readFlagValue(argv, '--expires-at'),
    note: readFlagValue(argv, '--note'),
    includeInactive: argv.includes('--include-inactive')
  };

  if (parsed.userId && parsed.userEmail) {
    throw new Error('Chỉ chọn một trong --user-id hoặc --user-email.');
  }
  const targetCount = [parsed.standardId, parsed.standardCode, parsed.baseKey].filter(
    (v) => v !== undefined
  ).length;
  if (targetCount > 1) {
    throw new Error('Chỉ chọn tối đa một trong --standard-id, --standard-code hoặc --base-key.');
  }

  if (cmd === 'grant') {
    if (!parsed.userId && !parsed.userEmail) {
      throw new Error('Lệnh grant cần --user-id hoặc --user-email.');
    }
    if (targetCount !== 1) {
      throw new Error('Lệnh grant cần đúng một trong --standard-id, --standard-code hoặc --base-key.');
    }
  } else if (cmd === 'revoke') {
    if (!parsed.grantId) {
      if (!parsed.userId && !parsed.userEmail) {
        throw new Error('Lệnh revoke cần --grant-id hoặc (--user-id/--user-email và đích tiêu chuẩn).');
      }
      if (targetCount !== 1) {
        throw new Error('Lệnh revoke theo user cần đúng một trong --standard-id, --standard-code hoặc --base-key.');
      }
    }
  }

  return parsed;
}

async function resolveUserId(
  pool: pg.Pool,
  idArg: string | undefined,
  emailArg: string | undefined,
  label: string
): Promise<string | undefined> {
  if (idArg) return idArg;
  if (!emailArg) return undefined;
  const res = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE lower(email) = lower($1)',
    [emailArg]
  );
  if (!res.rows[0]) {
    throw new Error(`Không tìm thấy ${label} với email ${emailArg}.`);
  }
  return res.rows[0].id;
}

async function resolveTarget(
  pool: pg.Pool,
  parsed: ParsedGrantCliArgs
): Promise<{ standardId?: string; standardBaseKey?: string }> {
  if (parsed.standardId) {
    return { standardId: parsed.standardId };
  }
  if (parsed.standardCode) {
    const std = await findStandardByCode(pool, parsed.standardCode);
    if (!std) {
      throw new Error(`Không tìm thấy tiêu chuẩn với mã "${parsed.standardCode}".`);
    }
    return { standardId: std.id };
  }
  if (parsed.baseKey) {
    const norm = lightNormalizeCode(parsed.baseKey)?.base_key ?? parsed.baseKey.trim();
    return { standardBaseKey: norm };
  }
  return {};
}

export async function executeStandardGrantsCommand(
  pool: pg.Pool,
  parsed: ParsedGrantCliArgs
): Promise<unknown> {
  if (parsed.command === 'grant') {
    const userId = await resolveUserId(pool, parsed.userId, parsed.userEmail, 'người dùng');
    if (!userId) throw new Error('Thiếu thông tin người dùng.');
    const grantedBy = await resolveUserId(
      pool,
      parsed.grantedById,
      parsed.grantedByEmail,
      'người cấp quyền'
    );
    const target = await resolveTarget(pool, parsed);
    return grantStandardAccess(pool, {
      userId,
      standardId: target.standardId,
      standardBaseKey: target.standardBaseKey,
      grantedBy: grantedBy ?? null,
      expiresAt: parsed.expiresAt ?? null,
      note: parsed.note ?? null
    });
  }

  if (parsed.command === 'revoke') {
    const revokedBy = await resolveUserId(
      pool,
      parsed.revokedById,
      parsed.revokedByEmail,
      'người thu hồi'
    );
    if (parsed.grantId) {
      return revokeStandardAccess(pool, {
        grantId: parsed.grantId,
        revokedBy: revokedBy ?? null
      });
    }
    const userId = await resolveUserId(pool, parsed.userId, parsed.userEmail, 'người dùng');
    const target = await resolveTarget(pool, parsed);
    return revokeStandardAccess(pool, {
      userId,
      standardId: target.standardId,
      standardBaseKey: target.standardBaseKey,
      revokedBy: revokedBy ?? null
    });
  }

  const userId = await resolveUserId(pool, parsed.userId, parsed.userEmail, 'người dùng');
  const target = await resolveTarget(pool, parsed);
  return listStandardAccessGrants(pool, {
    userId,
    standardId: target.standardId,
    standardBaseKey: target.standardBaseKey,
    includeInactive: parsed.includeInactive
  });
}

async function main(): Promise<void> {
  const parsed = parseStandardGrantsArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl);
  try {
    const result = await executeStandardGrantsCommand(pool, parsed);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
