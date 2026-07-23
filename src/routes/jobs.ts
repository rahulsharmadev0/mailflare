// Job status + history. POST /send is asynchronous, so this is the only way a
// caller can learn what actually happened to an email. Every query is scoped by
// account_id, and a miss is NOT_FOUND (never FORBIDDEN) so job ids stay
// unenumerable across tenants.

import type { AccountRow } from '../types';
import { ApiError, json } from '../lib/http';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const COLUMNS = `id, status, attempts, to_addr, cc_addrs, bcc_addrs, from_addr,
                 subject, flow, template_id, template_ver, last_smtp_code,
                 last_error, failed_recipients, idempotency_key,
                 created_at, sent_at, expires_at`;

const STATUSES = new Set(['queued', 'sending', 'sent', 'failed', 'dead']);

// Nullable JSON columns → parsed value, or the fallback for NULL/garbage.
function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function shape(row: Record<string, unknown>): Record<string, unknown> {
  const {
    id, to_addr, cc_addrs, bcc_addrs, from_addr, failed_recipients, ...rest
  } = row;
  return {
    jobId: id,
    to: typeof to_addr === 'string' ? to_addr.split(', ') : [],
    cc: parseJson<string[]>(cc_addrs, []),
    bcc: parseJson<string[]>(bcc_addrs, []),
    from: from_addr,
    failed_recipients: parseJson(failed_recipients, null),
    ...rest,
  };
}

function parseTimestamp(field: string, raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  // Accept epoch ms (what we store) or an ISO-8601 string.
  const n = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isFinite(n)) {
    throw new ApiError('BAD_REQUEST', `${field} must be epoch ms or an ISO-8601 timestamp`);
  }
  return n;
}

// GET /jobs/:id
export async function getJob(
  _req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM jobs WHERE id = ? AND account_id = ?`
  )
    .bind(id, account.id)
    .first<Record<string, unknown>>();
  if (!row) throw new ApiError('NOT_FOUND', 'job not found');
  return json(shape(row));
}

// GET /jobs — newest first, keyset-paginated on (created_at, id).
// Offset pagination degrades as the table grows and skips rows when new jobs
// land mid-scan; the cursor is stable under concurrent inserts.
export async function listJobs(req: Request, env: Env, account: AccountRow): Promise<Response> {
  const q = new URL(req.url).searchParams;

  let limit = DEFAULT_LIMIT;
  const rawLimit = q.get('limit');
  if (rawLimit !== null) {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
      throw new ApiError('BAD_REQUEST', `limit must be an integer 1-${MAX_LIMIT}`);
    }
    limit = n;
  }

  const conditions = ['account_id = ?'];
  const params: unknown[] = [account.id];

  const status = q.get('status');
  if (status !== null) {
    if (!STATUSES.has(status)) {
      throw new ApiError('BAD_REQUEST', `status must be one of ${[...STATUSES].join(', ')}`);
    }
    conditions.push('status = ?');
    params.push(status);
  }

  const to = q.get('to');
  if (to !== null && to !== '') {
    // to_addr is the To list joined by ", "; match membership at any position
    // (only / first / last / middle) so a single address matches a group send
    // without the substring false-positives a bare LIKE '%addr%' would allow.
    // Escape LIKE wildcards — an address local-part may legitimately contain '_'.
    const e = to.replace(/[\\%_]/g, (c) => `\\${c}`);
    conditions.push(
      "(to_addr = ? OR to_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\')"
    );
    params.push(to, `${e}, %`, `%, ${e}`, `%, ${e}, %`);
  }

  const search = q.get('search');
  if (search !== null && search !== '') {
    // LIKE wildcards in user input would widen the match, so escape them.
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conditions.push("(to_addr LIKE ? ESCAPE '\\' OR subject LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }

  const from = parseTimestamp('from', q.get('from'));
  if (from !== undefined) {
    conditions.push('created_at >= ?');
    params.push(from);
  }
  const until = parseTimestamp('until', q.get('until'));
  if (until !== undefined) {
    conditions.push('created_at <= ?');
    params.push(until);
  }

  // Cursor: "<created_at>.<id>" from the previous page's last row.
  const cursor = q.get('cursor');
  if (cursor !== null && cursor !== '') {
    const dot = cursor.indexOf('.');
    const ts = Number(cursor.slice(0, dot));
    const id = cursor.slice(dot + 1);
    if (dot < 0 || !Number.isFinite(ts) || id === '') {
      throw new ApiError('BAD_REQUEST', 'malformed cursor');
    }
    conditions.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(ts, ts, id);
  }

  // One extra row tells us whether another page exists.
  const rows = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM jobs
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC LIMIT ?`
  )
    .bind(...params, limit + 1)
    .all<Record<string, unknown>>();

  const results = rows.results ?? [];
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    results.length > limit && last ? `${last.created_at}.${last.id}` : null;

  return json({ jobs: page.map(shape), next_cursor: nextCursor });
}
