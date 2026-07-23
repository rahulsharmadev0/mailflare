// Abuse controls (PLAN.md C5). Two layers, because they answer different questions:
//
//   burst  — Workers Rate Limiting binding. Per-colo, permissive, eventually
//            consistent; Cloudflare documents it as NOT an accounting system.
//            Right tool for "stop hammering", wrong tool for "how many today".
//   quota  — an indexed COUNT over jobs. Accurate, durable, one query per send.
//
// Fail CLOSED: a missing binding is a misconfiguration, and the secret behind a
// MailFlare token is the user's real mailbox password. Waving requests through
// when the limiter is absent is exactly the failure mode C5 exists to prevent.

import { ApiError } from './http';

const DAY_MS = 24 * 60 * 60 * 1000;

export function clientIp(req: Request): string {
  return req.headers.get('cf-connecting-ip') ?? req.headers.get('x-real-ip') ?? 'unknown';
}

export async function enforceBurst(
  limiter: RateLimit | undefined,
  key: string,
  what: string
): Promise<void> {
  if (!limiter) {
    throw new ApiError('INTERNAL', 'rate limiter unavailable');
  }
  const { success } = await limiter.limit({ key });
  if (!success) {
    throw new ApiError('RATE_LIMITED', `too many ${what} requests; slow down`);
  }
}

// Durable daily cap. Counts today's job rows for the account — rides
// idx_jobs_account (account_id, created_at) from migrations/0001_init.sql, so
// this stays a single index scan as the table grows.
export async function enforceDailyQuota(env: Env, accountId: string, quota: number): Promise<void> {
  const startOfDay = Math.floor(Date.now() / DAY_MS) * DAY_MS; // midnight UTC
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM jobs WHERE account_id = ? AND created_at >= ?'
  )
    .bind(accountId, startOfDay)
    .first<{ n: number }>();

  if ((row?.n ?? 0) >= quota) {
    const resets = new Date(startOfDay + DAY_MS).toISOString();
    throw new ApiError('RATE_LIMITED', `daily quota of ${quota} sends reached; resets at ${resets}`);
  }
}
