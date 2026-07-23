// Template CRUD. D1 is source of truth; KV caches compiled HTML under versioned
// keys so updates never serve stale content (PLAN.md I2/I3). All keys are
// account-scoped to prevent cross-tenant reads.

import type { AccountRow } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import { kvKey, loadTemplateHtml, resolveVersion } from '../lib/template-store';
import { parseTemplate, renderTemplate, validateTemplate } from '../template-engine';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function assertTemplateId(id: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    throw new ApiError('BAD_REQUEST', 'template id must be 1-128 chars [A-Za-z0-9._-]');
  }
  return id;
}

// `version` query param / body field: a positive integer, or undefined for latest.
function parseVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ApiError('BAD_REQUEST', 'version must be a positive integer');
  }
  return n;
}

// Rows store declared_vars/required_vars as JSON text.
function inflate(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    declared_vars: JSON.parse(String(row.declared_vars)),
    required_vars: JSON.parse(String(row.required_vars)),
  };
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

// GET /templates  (latest version of each template, keyset-paginated by id)
export async function listTemplates(
  req: Request,
  env: Env,
  account: AccountRow
): Promise<Response> {
  const url = new URL(req.url);
  const cursor = url.searchParams.get('cursor');
  const rawLimit = url.searchParams.get('limit');

  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
      throw new ApiError('BAD_REQUEST', `limit must be an integer 1-${MAX_LIMIT}`);
    }
    limit = n;
  }

  // Bare columns alongside MAX(version) come from the row that produced the
  // maximum (SQLite guarantee), so each entry describes the latest version.
  // Fetch one extra row to detect whether another page exists.
  const rows = await env.DB.prepare(
    `SELECT id, MAX(version) AS version, size_bytes, declared_vars, required_vars, created_at
       FROM templates
      WHERE account_id = ? ${cursor ? 'AND id > ?' : ''}
      GROUP BY id ORDER BY id LIMIT ?`
  )
    .bind(...(cursor ? [account.id, cursor, limit + 1] : [account.id, limit + 1]))
    .all<Record<string, unknown>>();

  const results = rows.results ?? [];
  const page = results.slice(0, limit);
  const nextCursor = results.length > limit ? String(page[page.length - 1]!.id) : null;

  return json({ templates: page.map(inflate), next_cursor: nextCursor });
}

// GET /templates/:id  (latest metadata; ?version=n pins, ?include=html adds source)
export async function getTemplate(
  req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  const url = new URL(req.url);
  const version = parseVersion(url.searchParams.get('version'));
  const includeHtml = url.searchParams.get('include') === 'html';

  const row = await env.DB.prepare(
    `SELECT id, version, size_bytes, declared_vars, required_vars, created_at
       FROM templates WHERE account_id = ? AND id = ?
        ${version !== undefined ? 'AND version = ?' : ''}
      ORDER BY version DESC LIMIT 1`
  )
    .bind(...(version !== undefined ? [account.id, id, version] : [account.id, id]))
    .first<Record<string, unknown>>();
  if (!row) throw new ApiError('NOT_FOUND', 'template not found');

  const out = inflate(row);
  if (includeHtml) {
    out.html = await loadTemplateHtml(env, account.id, id, Number(row.version));
  }
  return json(out);
}

// POST /templates/:id/preview — render with variables, without sending anything.
export async function previewTemplate(
  req: Request,
  env: Env,
  account: AccountRow,
  id: string
): Promise<Response> {
  const body = await readJson<{ variables?: unknown; version?: unknown }>(req);
  const variables: Record<string, string> =
    body.variables && typeof body.variables === 'object'
      ? (body.variables as Record<string, string>)
      : {};

  // Resolve first so the read always hits the immutable versioned key rather
  // than the mutable ':latest' pointer, and so the response can report which
  // version was actually rendered.
  const version = await resolveVersion(env, account.id, id, parseVersion(body.version));

  const meta = await env.DB.prepare(
    'SELECT required_vars FROM templates WHERE account_id = ? AND id = ? AND version = ?'
  )
    .bind(account.id, id, version)
    .first<{ required_vars: string }>();
  const requiredVars = JSON.parse(meta?.required_vars ?? '[]') as string[];

  const html = await loadTemplateHtml(env, account.id, id, version);
  // Unknown variables render as '' (PLAN.md N1) — missing_vars surfaces that here
  // so a "Hi ," email is caught before it is ever queued.
  const missing = requiredVars.filter((v) => variables[v] === undefined || variables[v] === '');

  return json({
    id,
    version,
    html: renderTemplate(parseTemplate(html), variables),
    missing_vars: missing,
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
