// Shared template reads. Used by the API routes, /send, and the queue consumer
// so version resolution and the KV-then-D1 read path exist in exactly one place.
//
// Cache keys are account-scoped and versioned (PLAN.md I2/I3): a versioned key is
// immutable, so it can never serve stale HTML. The ':latest' pointer is rewritten
// on every PUT and is only ever a hint — callers that care resolve the version
// through D1 first.

import { ApiError } from './http';

export const kvKey = (acct: string, id: string, ver: number | 'latest') =>
  `tmpl:${acct}:${id}:${ver}`;

// Latest version for (account, id), or the given version if it exists.
// Throws NOT_FOUND rather than returning null — every caller treats a miss the
// same way, and this keeps ownership enforcement in one place.
export async function resolveVersion(
  env: Env,
  accountId: string,
  id: string,
  version?: number
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT version FROM templates WHERE account_id = ? AND id = ?
       ${version !== undefined ? 'AND version = ?' : ''}
     ORDER BY version DESC LIMIT 1`
  )
    .bind(...(version !== undefined ? [accountId, id, version] : [accountId, id]))
    .first<{ version: number }>();
  if (!row) throw new ApiError('NOT_FOUND', 'template not found');
  return row.version;
}

// Read-through: KV first, D1 as the consistent fallback, then warm the cache.
export async function loadTemplateHtml(
  env: Env,
  accountId: string,
  id: string,
  version?: number
): Promise<string> {
  const key = kvKey(accountId, id, version ?? 'latest');
  const cached = await env.TEMPLATES_KV.get(key);
  if (cached != null) return cached;

  const row = await env.DB.prepare(
    `SELECT html FROM templates WHERE account_id = ? AND id = ?
       ${version !== undefined ? 'AND version = ?' : 'ORDER BY version DESC'} LIMIT 1`
  )
    .bind(...(version !== undefined ? [accountId, id, version] : [accountId, id]))
    .first<{ html: string }>();
  if (!row) throw new ApiError('NOT_FOUND', `template not found: ${id}`);

  await env.TEMPLATES_KV.put(key, row.html);
  return row.html;
}
