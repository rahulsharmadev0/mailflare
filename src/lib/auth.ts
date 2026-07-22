// Bearer-token authentication. Tokens are stored hashed (SHA-256) with a short
// prefix for lookup; creds are read from D1 (strongly consistent — PLAN.md I2).

import type { AccountRow } from '../types';
import { ApiError } from './http';
import { sha256Hex, timingSafeEqual } from './crypto';

function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

export async function authenticate(req: Request, env: Env): Promise<AccountRow> {
  const token = bearer(req);
  if (!token.startsWith('mf_live_')) throw new ApiError('UNAUTHORIZED', 'missing or malformed token');

  const prefix = token.slice(0, 14);
  const row = await env.DB.prepare(
    'SELECT * FROM accounts WHERE token_prefix = ? AND status = ?'
  )
    .bind(prefix, 'active')
    .first<AccountRow>();

  if (!row) throw new ApiError('UNAUTHORIZED', 'invalid token');
  const hash = await sha256Hex(token);
  if (!timingSafeEqual(hash, row.token_hash)) throw new ApiError('UNAUTHORIZED', 'invalid token');
  return row;
}
