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
import { MAX_ATTACHMENTS, MAX_TOTAL_B64 } from './uploads';

const MAX_VARIABLES_BYTES = 64 * 1024; // keep the queue message well under 128 KB
const RETENTION_MS = 120 * 24 * 60 * 60 * 1000; // 120 days
const B64_PROBE_BYTES = 1024; // spot-check window for wrapped-base64 shape (C2)

interface SendBody {
  to?: unknown;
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

// Literal (template-less) body. Kept small — it rides the queue message.
const MAX_BODY_BYTES = 32 * 1024;
// Hard ceiling for the assembled queue message (Cloudflare cap is 128 KB).
const MAX_MESSAGE_BYTES = 100 * 1024;

function assertBody(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError('BAD_REQUEST', `${field} must be a non-empty string`);
  }
  if (new TextEncoder().encode(value).length > MAX_BODY_BYTES) {
    throw new ApiError('PAYLOAD_TOO_LARGE', `${field} exceeds ${MAX_BODY_BYTES} bytes`);
  }
  return value;
}

export async function send(req: Request, env: Env, account: AccountRow): Promise<Response> {
  const body = await readJson<SendBody>(req);

  const to = assertEmail('to', body.to);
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
    const tmpl = await env.DB.prepare(
      `SELECT version FROM templates WHERE account_id = ? AND id = ?
         ${typeof body.templateVersion === 'number' ? 'AND version = ?' : ''}
       ORDER BY version DESC LIMIT 1`
    )
      .bind(...(typeof body.templateVersion === 'number'
        ? [account.id, templateId, body.templateVersion]
        : [account.id, templateId]))
      .first<{ version: number }>();
    if (!tmpl) throw new ApiError('NOT_FOUND', 'template not found');
    templateRef = { templateId, templateVersion: tmpl.version };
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

  await env.DB.prepare(
    `INSERT INTO jobs (id, account_id, template_id, template_ver, to_addr, from_addr,
        subject, flow, r2_key, variables_json, status, attempts, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'queued', 0, ?, ?)`
  )
    .bind(
      jobId, account.id, templateRef?.templateId ?? null, templateRef?.templateVersion ?? null,
      to, from, subject, flow,
      attachments.length ? JSON.stringify(attachments.map((a) => a.key)) : null,
      JSON.stringify(variables), now, now + RETENTION_MS
    )
    .run();

  const message: EmailJob = {
    jobId,
    accountId: account.id,
    flow,
    to,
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
