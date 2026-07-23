// Account lifecycle: register, refresh token (forgot), update creds, delete.
// SMTP credentials are the root secret; the API token is derived and revocable.
//
// SECURITY NOTE (PLAN.md C5): these endpoints are a credential oracle, so both
// are rate-limited per client IP (AUTH_LIMITER). Still open: verifying creds
// against the live SMTP server at register/update time — hooked as verifySmtp().

import type { AccountRow } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import {
  encryptSecret,
  decryptSecret,
  issueToken,
  sha256Hex,
  timingSafeEqual,
} from '../lib/crypto';
import { assertEmail, assertHeaderSafe, assertPort } from '../lib/validate';
import { authenticate } from '../lib/auth';
import { clientIp, enforceBurst } from '../lib/ratelimit';

// These endpoints are a credential oracle (PLAN.md C5) — compare passwords via
// hashes in constant time, never with `!==` (length/prefix timing leaks).
async function passwordsMatch(stored: string, provided: string): Promise<boolean> {
  return timingSafeEqual(await sha256Hex(stored), await sha256Hex(provided));
}

interface Creds {
  smtp_host: string;
  smtp_port: number;
  smtp_secure: 'starttls' | 'tls';
  smtp_username: string;
  smtp_password: string;
  from_address: string;
}

function parseCreds(body: Record<string, unknown>): Creds {
  const secure = body.smtp_secure;
  if (secure !== 'starttls' && secure !== 'tls') {
    throw new ApiError('BAD_REQUEST', 'smtp_secure must be "starttls" or "tls"');
  }
  const port = assertPort(body.smtp_port);
  if ((port === 465) !== (secure === 'tls')) {
    throw new ApiError('BAD_REQUEST', 'use port 587 with starttls, port 465 with tls');
  }
  return {
    smtp_host: assertHeaderSafe('smtp_host', body.smtp_host),
    smtp_port: port,
    smtp_secure: secure,
    smtp_username: assertHeaderSafe('smtp_username', body.smtp_username),
    smtp_password: typeof body.smtp_password === 'string' && body.smtp_password.length > 0
      ? body.smtp_password
      : (() => { throw new ApiError('BAD_REQUEST', 'smtp_password required'); })(),
    from_address: assertEmail('from_address', body.from_address),
  };
}

async function upsertRow(env: Env, id: string, c: Creds, now: number) {
  const { ciphertext, iv } = await encryptSecret(c.smtp_password, env.ENCRYPTION_KEY);
  const { token, prefix, hash } = await issueToken();
  await env.DB.prepare(
    `INSERT INTO accounts
       (id, smtp_host, smtp_port, smtp_secure, smtp_username, smtp_password_enc,
        smtp_password_iv, from_address, token_hash, token_prefix, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       smtp_host=excluded.smtp_host, smtp_port=excluded.smtp_port,
       smtp_secure=excluded.smtp_secure, smtp_username=excluded.smtp_username,
       smtp_password_enc=excluded.smtp_password_enc, smtp_password_iv=excluded.smtp_password_iv,
       from_address=excluded.from_address, token_hash=excluded.token_hash,
       token_prefix=excluded.token_prefix, updated_at=excluded.updated_at`
  )
    .bind(
      id, c.smtp_host, c.smtp_port, c.smtp_secure, c.smtp_username,
      ciphertext.buffer, iv.buffer, c.from_address, hash, prefix, now, now
    )
    .run();
  return token;
}

// Look up an existing account by SMTP identity (host + username).
async function findByIdentity(env: Env, host: string, username: string): Promise<AccountRow | null> {
  return env.DB.prepare(
    'SELECT * FROM accounts WHERE smtp_host = ? AND smtp_username = ?'
  )
    .bind(host, username)
    .first<AccountRow>();
}

// POST /register — new identity only (use /token for existing).
export async function register(req: Request, env: Env): Promise<Response> {
  await enforceBurst(env.AUTH_LIMITER, clientIp(req), 'registration');
  const body = await readJson<Record<string, unknown>>(req);
  const c = parseCreds(body);
  if (await findByIdentity(env, c.smtp_host, c.smtp_username)) {
    throw new ApiError('CONFLICT', 'identity already registered; use POST /token to re-issue');
  }
  // TODO(step5): await verifySmtp(c)  — reject bad creds before storing.
  const id = crypto.randomUUID();
  const token = await upsertRow(env, id, c, Date.now());
  return json({ account_id: id, token }, 201);
}

// POST /token — forgot-token OR password-changed. Verify against stored password
// (creds are the root secret), overwrite the record, return a fresh token.
export async function reissueToken(req: Request, env: Env): Promise<Response> {
  await enforceBurst(env.AUTH_LIMITER, clientIp(req), 'token');
  const body = await readJson<Record<string, unknown>>(req);
  const c = parseCreds(body);
  const row = await findByIdentity(env, c.smtp_host, c.smtp_username);
  if (!row) throw new ApiError('NOT_FOUND', 'identity not registered');

  const stored = await decryptSecret(
    new Uint8Array(row.smtp_password_enc),
    new Uint8Array(row.smtp_password_iv),
    env.ENCRYPTION_KEY
  );
  // Allow the new password to differ from stored ONLY when the caller also proves
  // ownership via a valid token (password-change flow).
  if (!(await passwordsMatch(stored, c.smtp_password))) {
    const authed = await authenticate(req, env).catch(() => null);
    if (!authed || authed.id !== row.id) {
      throw new ApiError('UNAUTHORIZED', 'credentials do not match');
    }
  }
  const token = await upsertRow(env, row.id, c, Date.now());
  return json({ account_id: row.id, token });
}

// DELETE /account — verify token + creds, then erase (cascades templates/jobs).
export async function deleteAccount(req: Request, env: Env): Promise<Response> {
  const account = await authenticate(req, env);
  const body = await readJson<Record<string, unknown>>(req);
  const c = parseCreds(body);
  const stored = await decryptSecret(
    new Uint8Array(account.smtp_password_enc),
    new Uint8Array(account.smtp_password_iv),
    env.ENCRYPTION_KEY
  );
  if (
    account.smtp_host !== c.smtp_host ||
    account.smtp_username !== c.smtp_username ||
    !(await passwordsMatch(stored, c.smtp_password))
  ) {
    throw new ApiError('UNAUTHORIZED', 'credentials do not match');
  }
  await env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(account.id).run();
  return json({ deleted: true });
}
