// Template CRUD. D1 is source of truth; KV caches compiled HTML under versioned
// keys so updates never serve stale content (PLAN.md I2/I3). All keys are
// account-scoped to prevent cross-tenant reads.

import type { AccountRow } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import { parseTemplate, validateTemplate } from '../template-engine';

const kvKey = (acct: string, id: string, ver: number | 'latest') => `tmpl:${acct}:${id}:${ver}`;

function assertTemplateId(id: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    throw new ApiError('BAD_REQUEST', 'template id must be 1-128 chars [A-Za-z0-9._-]');
  }
  return id;
}

// PUT /templates/:id
export async function putTemplate(
  req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  assertTemplateId(id);
  const body = await readJson<{ html?: unknown; required_vars?: unknown }>(req);
  const html = typeof body.html === 'string' ? body.html : '';
  const requiredVars = Array.isArray(body.required_vars)
    ? body.required_vars.filter((v): v is string => typeof v === 'string')
    : [];

  const issues = validateTemplate(html, requiredVars);
  const errors = issues.filter((i) => i.severity === 'error');
  if (errors.length > 0) {
    throw new ApiError('VALIDATION_FAILED', 'template failed validation', { issues });
  }

  const declaredVars = parseTemplate(html).vars;
  const now = Date.now();

  const prev = await env.DB.prepare(
    'SELECT MAX(version) AS v FROM templates WHERE account_id = ? AND id = ?'
  )
    .bind(account.id, id)
    .first<{ v: number | null }>();
  const version = (prev?.v ?? 0) + 1;

  await env.DB.prepare(
    `INSERT INTO templates (id, account_id, version, html, size_bytes, declared_vars, required_vars, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  )
    .bind(
      id, account.id, version, html,
      new TextEncoder().encode(html).length,
      JSON.stringify(declaredVars), JSON.stringify(requiredVars), now
    )
    .run();

  // Warm cache: versioned key (immutable) + latest pointer.
  await Promise.all([
    env.TEMPLATES_KV.put(kvKey(account.id, id, version), html),
    env.TEMPLATES_KV.put(kvKey(account.id, id, 'latest'), html),
  ]);

  const warnings = issues.filter((i) => i.severity === 'warning');
  return json({ id, version, declared_vars: declaredVars, warnings }, 201);
}

// GET /templates/:id  (latest metadata)
export async function getTemplate(
  _req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, version, size_bytes, declared_vars, required_vars, created_at
       FROM templates WHERE account_id = ? AND id = ? ORDER BY version DESC LIMIT 1`
  )
    .bind(account.id, id)
    .first<Record<string, unknown>>();
  if (!row) throw new ApiError('NOT_FOUND', 'template not found');
  return json({
    ...row,
    declared_vars: JSON.parse(String(row.declared_vars)),
    required_vars: JSON.parse(String(row.required_vars)),
  });
}

// DELETE /templates/:id  (all versions)
export async function deleteTemplate(
  _req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  await env.DB.prepare('DELETE FROM templates WHERE account_id = ? AND id = ?')
    .bind(account.id, id)
    .run();
  // Purge KV: latest pointer + every versioned key under the prefix.
  const prefix = `tmpl:${account.id}:${id}:`;
  const list = await env.TEMPLATES_KV.list({ prefix });
  await Promise.all(list.keys.map((k) => env.TEMPLATES_KV.delete(k.name)));
  return json({ deleted: true });
}
