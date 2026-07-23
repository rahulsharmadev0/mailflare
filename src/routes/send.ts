// POST /send — validate, persist a job row (idempotency + lifecycle), enqueue a
// reference. No payloads on the queue (PLAN.md Rule 4 / I4).

import type { AccountRow, EmailJob, AttachmentRef } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import {
  assertEmail,
  assertHeaderSafe,
  assertMimeParamSafe,
  assertWrappedBase64,
} from '../lib/validate';
import { resolveVersion } from '../lib/template-store';
import { enforceBurst, enforceDailyQuota } from '../lib/ratelimit';
import { MAX_ATTACHMENTS, MAX_TOTAL_B64 } from './uploads';

const MAX_VARIABLES_BYTES = 64 * 1024; // keep the queue message well under 128 KB
const RETENTION_MS = 120 * 24 * 60 * 60 * 1000; // 120 days
const B64_PROBE_BYTES = 1024; // spot-check window for wrapped-base64 shape (C2)

interface SendBody {
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  from?: unknown;
  subject?: unknown;
  templateId?: unknown;
  templateVersion?: unknown;
  variables?: Record<string, string>;
  text?: unknown;
  html?: unknown;
  attachments?: AttachmentRef[];
  downloadUrl?: unknown;
}

// To + Cc + Bcc combined. Matches Cloudflare/EmailFlare; your SMTP provider caps
// lower (smtp.gmail.com well under this, Workspace relay 100/txn).
const MAX_RECIPIENTS = 50;

// Validate a recipient field into a clean address list. Accepts a bare string
// (back-compat) or an array; every address is syntax- and header-checked, so a
// CR/LF injection attempt is rejected here (C4).
function parseAddrList(field: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  return raw.map((v) => assertEmail(field, v));
}

// Literal (template-less) body. Kept small — it rides the queue message.
const MAX_BODY_BYTES = 32 * 1024;
// Hard ceiling for the assembled queue message (Cloudflare cap is 128 KB).
const MAX_MESSAGE_BYTES = 100 * 1024;

// An earlier job filed under the same (account, Idempotency-Key), if any.
async function findByIdempotencyKey(
  env: Env,
  accountId: string,
  key: string
): Promise<{ jobId: string; status: string } | null> {
  const row = await env.DB.prepare(
    'SELECT id, status FROM jobs WHERE account_id = ? AND idempotency_key = ?'
  )
    .bind(accountId, key)
    .first<{ id: string; status: string }>();
  return row ? { jobId: row.id, status: row.status } : null;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

function assertBody(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError('BAD_REQUEST', `${field} must be a non-empty string`);
  }
  if (new TextEncoder().encode(value).length > MAX_BODY_BYTES) {
    throw new ApiError('PAYLOAD_TOO_LARGE', `${field} exceeds ${MAX_BODY_BYTES} bytes`);
  }
  return value;
}

const MAX_IDEMPOTENCY_KEY = 255;

export async function send(req: Request, env: Env, account: AccountRow): Promise<Response> {
  // Abuse controls first — cheapest rejection, and it must precede any work that
  // touches R2 or the queue (PLAN.md C5).
  await enforceBurst(env.SEND_LIMITER, account.id, 'send');

  // Caller-supplied dedupe key: a retry after a network timeout must not send
  // the email a second time. Replays return the ORIGINAL job, unchanged.
  const rawKey = req.headers.get('idempotency-key');
  let idempotencyKey: string | null = null;
  if (rawKey !== null && rawKey !== '') {
    idempotencyKey = assertHeaderSafe('Idempotency-Key', rawKey);
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY) {
      throw new ApiError('BAD_REQUEST', `Idempotency-Key exceeds ${MAX_IDEMPOTENCY_KEY} chars`);
    }
    const replay = await findByIdempotencyKey(env, account.id, idempotencyKey);
    if (replay) return json({ ...replay, idempotent_replay: true });
  }

  await enforceDailyQuota(env, account.id, account.daily_quota);

  const body = await readJson<SendBody>(req);

  const to = parseAddrList('to', body.to);
  const cc = parseAddrList('cc', body.cc);
  const bcc = parseAddrList('bcc', body.bcc);
  if (to.length === 0) {
    throw new ApiError('BAD_REQUEST', 'at least one "to" recipient is required');
  }
  // Cap the deduped envelope set (an address repeated across lists counts once).
  const uniqueRecipients = new Set([...to, ...cc, ...bcc]);
  if (uniqueRecipients.size > MAX_RECIPIENTS) {
    throw new ApiError('PAYLOAD_TOO_LARGE', `too many recipients (max ${MAX_RECIPIENTS} combined)`);
  }

  const subject = assertHeaderSafe('subject', body.subject);
  const from = body.from === undefined ? account.from_address : assertEmail('from', body.from);
  if (from !== account.from_address) {
    throw new ApiError('BAD_REQUEST', 'from must match the registered from_address');
  }
  // Body source: a template reference OR a literal text/html body — not both.
  const templateId = body.templateId === undefined ? undefined : String(body.templateId);
  const bodyText = body.text === undefined ? undefined : assertBody('text', body.text);
  const bodyHtml = body.html === undefined ? undefined : assertBody('html', body.html);
  const hasLiteral = bodyText !== undefined || bodyHtml !== undefined;

  if (templateId === undefined && !hasLiteral) {
    throw new ApiError('BAD_REQUEST', 'provide templateId, or a literal text/html body');
  }
  if (templateId !== undefined && hasLiteral) {
    throw new ApiError('BAD_REQUEST', 'templateId and literal text/html are mutually exclusive');
  }

  const variables = body.variables ?? {};
  if (JSON.stringify(variables).length > MAX_VARIABLES_BYTES) {
    throw new ApiError('PAYLOAD_TOO_LARGE', 'variables too large; use a download link');
  }

  // Resolve template version (defaults to latest) and confirm ownership.
  // id + version travel together so they can never disagree on the job.
  let templateRef: { templateId: string; templateVersion: number } | undefined;
  if (templateId !== undefined) {
    const templateVersion = await resolveVersion(
      env,
      account.id,
      templateId,
      typeof body.templateVersion === 'number' ? body.templateVersion : undefined
    );
    templateRef = { templateId, templateVersion };
  }

  // Validate + size-check attachments by HEAD-ing R2 (D1 enforcement point).
  // filename/contentType land in MIME headers verbatim (mime.ts), so they get
  // the same injection guard as to/from/subject (C4).
  const attachments = body.attachments ?? [];
  if (attachments.length > MAX_ATTACHMENTS) throw new ApiError('BAD_REQUEST', 'too many attachments');
  let total = 0;
  for (const a of attachments) {
    if (!a.key?.startsWith(`att/${account.id}/`)) {
      throw new ApiError('UNAUTHORIZED', 'attachment key not owned by account');
    }
    assertMimeParamSafe('attachment filename', a.filename);
    assertMimeParamSafe('attachment contentType', a.contentType);

    const head = await env.ATTACHMENTS.head(a.key);
    if (!head) throw new ApiError('BAD_REQUEST', `attachment not uploaded: ${a.key}`);
    if (head.size === 0) throw new ApiError('BAD_REQUEST', `attachment is empty: ${a.key}`);
    total += head.size;

    // C2 enforcement: the consumer streams this object verbatim into SMTP DATA,
    // so it MUST be canonical 76-col CRLF-wrapped base64. Probe the first KB —
    // raw binary or unwrapped base64 fails immediately; full validation would
    // reintroduce the CPU cost the streaming design exists to avoid.
    const truncated = head.size > B64_PROBE_BYTES;
    const probe = truncated
      ? await env.ATTACHMENTS.get(a.key, { range: { offset: 0, length: B64_PROBE_BYTES } })
      : await env.ATTACHMENTS.get(a.key);
    if (!probe) throw new ApiError('BAD_REQUEST', `attachment not uploaded: ${a.key}`);
    assertWrappedBase64(`attachment ${a.filename}`, await probe.text(), truncated);
  }
  if (total > MAX_TOTAL_B64) throw new ApiError('PAYLOAD_TOO_LARGE', 'combined base64 exceeds 7 MB');

  const downloadUrl = body.downloadUrl === undefined ? undefined : assertHeaderSafe('downloadUrl', body.downloadUrl);
  const flow: EmailJob['flow'] =
    attachments.length > 0 ? 'inline' : downloadUrl ? 'link' : 'plain';

  const jobId = crypto.randomUUID();
  const now = Date.now();

  try {
    await env.DB.prepare(
      `INSERT INTO jobs (id, account_id, template_id, template_ver, to_addr, cc_addrs,
          bcc_addrs, from_addr, subject, flow, r2_key, variables_json, status, attempts,
          idempotency_key, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'queued', 0, ?,?,?)`
    )
      .bind(
        jobId, account.id, templateRef?.templateId ?? null, templateRef?.templateVersion ?? null,
        to.join(', '), cc.length ? JSON.stringify(cc) : null, bcc.length ? JSON.stringify(bcc) : null,
        from, subject, flow,
        attachments.length ? JSON.stringify(attachments.map((a) => a.key)) : null,
        JSON.stringify(variables), idempotencyKey, now, now + RETENTION_MS
      )
      .run();
  } catch (err) {
    // Concurrent duplicate: idx_jobs_idem rejected the loser of the race. The
    // winner's job is the real one — return it instead of erroring.
    if (idempotencyKey !== null && isUniqueViolation(err)) {
      const replay = await findByIdempotencyKey(env, account.id, idempotencyKey);
      if (replay) return json({ ...replay, idempotent_replay: true });
    }
    throw err;
  }

  const message: EmailJob = {
    jobId,
    accountId: account.id,
    flow,
    to,
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    from,
    subject,
    ...(templateRef ?? {}),
    variables,
    ...(bodyText !== undefined ? { bodyText } : {}),
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
  };

  // Never enqueue past the 128 KB queue cap — fail loudly here, not opaquely
  // inside send() (PLAN.md I4).
  if (new TextEncoder().encode(JSON.stringify(message)).length > MAX_MESSAGE_BYTES) {
    throw new ApiError('PAYLOAD_TOO_LARGE', 'message too large; shrink body or variables');
  }
  await env.SEND_QUEUE.send(message);

  return json({ jobId, status: 'queued' }, 202);
}
