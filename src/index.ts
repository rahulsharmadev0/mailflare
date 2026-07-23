// MailFlare entrypoint: API Worker (fetch) + queue consumer (queue) + cleanup (scheduled).

import type { EmailJob, MessageBody, SmtpConfig, AccountRow } from './types';
import { parseTemplate, renderTemplate, type ParsedTemplate } from './template-engine';
import { ApiError, fail, json } from './lib/http';
import { authenticate } from './lib/auth';
import { decryptSecret } from './lib/crypto';
import { register, reissueToken, deleteAccount } from './routes/account';
import {
  putTemplate,
  getTemplate,
  listTemplates,
  previewTemplate,
  deleteTemplate,
} from './routes/templates';
import { loadTemplateHtml } from './lib/template-store';
import { getJob, listJobs } from './routes/jobs';
import { createUploads } from './routes/uploads';
import { createDownload } from './routes/downloads';
import { send } from './routes/send';
import { sendOn } from './smtp/deliver';
import { SmtpSession, SmtpError } from './smtp/client';

const TEMPLATE_RE = /^\/templates\/([^/]+)$/;
const TEMPLATE_PREVIEW_RE = /^\/templates\/([^/]+)\/preview$/;
const JOB_RE = /^\/jobs\/([^/]+)$/;

// wrangler.jsonc max_retries=3 → 4 deliveries total. On the final delivery,
// retry() routes the message to the DLQ; we mark the job row 'dead' so D1
// reflects what the queue decided (keep in sync with wrangler.jsonc).
const MAX_DELIVERIES = 4;

// Reused SMTP sessions per batch invocation. GLOBAL parallelism is this times
// the queue's max_concurrency (wrangler.jsonc), not this alone — at 2 x 2 = 4
// warm sessions we push ~8 msg/s, just inside Resend's 10 req/s team cap.
const SMTP_CONCURRENCY = 2;
// Transactions before a session is recycled (servers commonly cap this).
const MAX_PER_CONNECTION = 50;

type Item = {
  msg: Message<EmailJob>;
  job: EmailJob;
  body: MessageBody;
};

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (method === 'GET' && path === '/health') {
    return json({ ok: true, service: 'mailflare', ts: Date.now() });
  }

  if (method === 'POST' && path === '/register') return register(req, env);
  if (method === 'POST' && path === '/token') return reissueToken(req, env);
  if (method === 'DELETE' && path === '/account') return deleteAccount(req, env);

  // Authenticated endpoints.
  if (method === 'POST' && path === '/uploads') {
    return createUploads(req, env, await authenticate(req, env));
  }
  if (method === 'POST' && path === '/downloads') {
    return createDownload(req, env, await authenticate(req, env));
  }
  if (method === 'POST' && path === '/send') {
    return send(req, env, await authenticate(req, env));
  }

  if (method === 'GET' && path === '/jobs') {
    return listJobs(req, env, await authenticate(req, env));
  }
  const job = JOB_RE.exec(path);
  if (job && method === 'GET') {
    const id = decodeURIComponent(job[1]!);
    return getJob(req, env, await authenticate(req, env), id);
  }

  if (method === 'GET' && path === '/templates') {
    return listTemplates(req, env, await authenticate(req, env));
  }

  // Checked before TEMPLATE_RE, which only matches a single path segment.
  const preview = TEMPLATE_PREVIEW_RE.exec(path);
  if (preview && method === 'POST') {
    const id = decodeURIComponent(preview[1]!);
    return previewTemplate(req, env, await authenticate(req, env), id);
  }

  const tmpl = TEMPLATE_RE.exec(path);
  if (tmpl) {
    const id = decodeURIComponent(tmpl[1]!);
    const account = await authenticate(req, env);
    if (method === 'PUT') return putTemplate(req, env, account, id);
    if (method === 'GET') return getTemplate(req, env, account, id);
    if (method === 'DELETE') return deleteTemplate(req, env, account, id);
  }

  return fail('NOT_FOUND', 'no such route');
}

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env);
    } catch (err) {
      if (err instanceof ApiError) return err.toResponse();
      console.error('unhandled', err);
      return fail('INTERNAL', 'internal error');
    }
  },

  // Consumer: parse each unique template ONCE, then deliver the batch through a
  // small pool of REUSED SMTP sessions.
  //
  // Why a pool: the batch loop used to open one connection per email and await
  // each in turn, so a 25-message batch was 25 serial handshakes (~2.2 s each)
  // and `max_concurrency` only parallelised across batches, never within one.
  // Now SMTP_CONCURRENCY workers each hold an authenticated session and run
  // MAIL/RCPT/DATA transactions back-to-back over it.
  async queue(batch: MessageBatch<EmailJob>, env: Env, _ctx: ExecutionContext): Promise<void> {
    // ── 1. Resolve every distinct template once ──
    const parsedByKey = new Map<string, ParsedTemplate>();
    const unresolvable = new Set<string>();
    for (const msg of batch.messages) {
      const j = msg.body;
      if (!j.templateId) continue;
      const key = templateKey(j);
      if (parsedByKey.has(key) || unresolvable.has(key)) continue;
      try {
        parsedByKey.set(key, await loadTemplate(env, j.accountId, j.templateId, j.templateVersion));
      } catch {
        unresolvable.add(key);
      }
    }

    // ── 2. Build work items, bucketed by account (one SMTP identity each) ──
    const byAccount = new Map<string, Item[]>();
    for (const msg of batch.messages) {
      const job = msg.body;
      if (job.templateId && unresolvable.has(templateKey(job))) {
        // Transient: retry. On the final delivery retry() dead-letters it.
        if (msg.attempts >= MAX_DELIVERIES) {
          await markDead(env, job.jobId, 'template unresolvable');
        }
        msg.retry({ delaySeconds: 30 });
        continue;
      }
      const parsed = job.templateId ? parsedByKey.get(templateKey(job))! : null;
      const list = byAccount.get(job.accountId) ?? [];
      list.push({ msg, job, body: resolveBody(job, parsed) });
      byAccount.set(job.accountId, list);
    }

    // ── 3. Drain each account's work through its own connection pool ──
    for (const [accountId, items] of byAccount) {
      let cfg: SmtpConfig;
      try {
        cfg = await loadSmtpConfig(env, accountId);
      } catch (err) {
        for (const it of items) await failItem(env, it.msg, it.job, err);
        continue;
      }
      await runPool(env, cfg, items);
    }
  },

  // Daily cleanup: purge jobs past 120-day retention + any lingering R2 objects.
  // Batched so we only DELETE rows whose R2 objects we just removed — a blanket
  // `DELETE WHERE expires_at < ?` would drop rows beyond the SELECT window and
  // orphan their R2 objects forever. Batch size 100 = D1's bound-parameter cap.
  async scheduled(_e: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const now = Date.now();
    const BATCH = 100;
    const MAX_BATCHES = 100; // safety cap; leftovers roll to the next run
    for (let i = 0; i < MAX_BATCHES; i++) {
      const expired = await env.DB.prepare(
        `SELECT id, r2_key FROM jobs WHERE expires_at < ? LIMIT ${BATCH}`
      )
        .bind(now)
        .all<{ id: string; r2_key: string | null }>();
      const rows = expired.results ?? [];
      if (rows.length === 0) break;

      for (const row of rows) {
        if (row.r2_key) {
          for (const key of JSON.parse(row.r2_key) as string[]) {
            await env.ATTACHMENTS.delete(key).catch(() => {});
          }
        }
      }
      await env.DB.prepare(
        `DELETE FROM jobs WHERE id IN (${rows.map(() => '?').join(',')})`
      )
        .bind(...rows.map((r) => r.id))
        .run();
    }
  },
};

const templateKey = (j: EmailJob) =>
  `${j.accountId}:${j.templateId}:${j.templateVersion ?? 'latest'}`;

// Body: rendered template, or the literal body carried on the job.
function resolveBody(job: EmailJob, parsed: ParsedTemplate | null): MessageBody {
  if (parsed) {
    const vars =
      job.flow === 'link' && job.downloadUrl
        ? { ...(job.variables ?? {}), downloadUrl: job.downloadUrl }
        : job.variables ?? {};
    return { content: renderTemplate(parsed, vars), contentType: 'text/html' };
  }
  if (job.bodyHtml !== undefined) return { content: job.bodyHtml, contentType: 'text/html' };
  return { content: job.bodyText ?? '', contentType: 'text/plain' };
}

async function markDead(env: Env, jobId: string, reason: string): Promise<void> {
  await env.DB.prepare("UPDATE jobs SET status = 'dead', last_error = ? WHERE id = ?")
    .bind(reason, jobId)
    .run();
}

// Classify a delivery error: permanent 5xx → ack + 'failed'; anything else → retry.
async function failItem(
  env: Env,
  msg: Message<EmailJob>,
  job: EmailJob,
  err: unknown
): Promise<void> {
  const permanent = err instanceof SmtpError && err.permanent;
  const code = err instanceof SmtpError ? err.code : null;
  const emsg = err instanceof Error ? err.message : String(err);
  if (permanent) {
    await env.DB.prepare(
      "UPDATE jobs SET status = 'failed', last_error = ?, last_smtp_code = ? WHERE id = ?"
    )
      .bind(emsg, code, job.jobId)
      .run();
    msg.ack(); // don't retry a permanent 5xx
  } else {
    // Final delivery → 'dead' (retry() dead-letters past max_retries).
    const status = msg.attempts >= MAX_DELIVERIES ? 'dead' : 'queued';
    await env.DB.prepare('UPDATE jobs SET status = ?, last_error = ? WHERE id = ?')
      .bind(status, emsg, job.jobId)
      .run();
    msg.retry({ delaySeconds: 30 });
  }
}

// Fan the batch across a bounded set of reused SMTP sessions.
// Concurrency is deliberately modest: the upstream provider rate-limits per
// team (Resend: 10 req/s), and each worker can push a message every ~0.5 s once
// its session is warm, so 4 workers stay comfortably inside that budget.
async function runPool(env: Env, cfg: SmtpConfig, items: Item[]): Promise<void> {
  let next = 0; // single-threaded event loop → `next++` needs no lock
  const workers = Math.min(SMTP_CONCURRENCY, items.length);

  const worker = async (): Promise<void> => {
    let session: SmtpSession | null = null;
    let onSession = 0;

    for (;;) {
      const i = next++;
      if (i >= items.length) break;
      const { msg, job, body } = items[i]!;

      try {
        // Idempotency guard (C1): never re-send an already-sent job.
        const row = await env.DB.prepare('SELECT status FROM jobs WHERE id = ?')
          .bind(job.jobId)
          .first<{ status: string }>();
        if (row?.status === 'sent') {
          msg.ack();
          continue;
        }
        await env.DB.prepare(
          "UPDATE jobs SET status = 'sending', attempts = attempts + 1 WHERE id = ?"
        )
          .bind(job.jobId)
          .run();

        // Recycle long-lived connections — many servers cap transactions per session.
        if (session && onSession >= MAX_PER_CONNECTION) {
          await session.quit().catch(() => {});
          session = null;
        }
        if (!session) {
          session = new SmtpSession(cfg);
          await session.open();
          onSession = 0;
        }

        const { code, rejected } = await sendOn(session, env, job, body);
        onSession++;

        // Best-effort: the message went out to everyone the server accepted;
        // record any refused addresses without failing the job (≥1 delivered).
        await env.DB.prepare(
          "UPDATE jobs SET status = 'sent', sent_at = ?, last_smtp_code = ?, failed_recipients = ? WHERE id = ?"
        )
          .bind(Date.now(), code, rejected.length ? JSON.stringify(rejected) : null, job.jobId)
          .run();
        if (job.attachments?.length) {
          await Promise.all(job.attachments.map((a) => env.ATTACHMENTS.delete(a.key)));
        }
        msg.ack();
      } catch (err) {
        // Session state is undefined after a mid-transaction failure — drop it
        // so the next item starts from a clean handshake.
        if (session) {
          await session.close().catch(() => {});
          session = null;
        }
        await failItem(env, msg, job, err);
      }
    }

    if (session) await session.quit().catch(() => {});
  };

  await Promise.all(Array.from({ length: workers }, () => worker()));
}

async function loadTemplate(
  env: Env,
  accountId: string,
  id: string,
  version?: number
): Promise<ParsedTemplate> {
  return parseTemplate(await loadTemplateHtml(env, accountId, id, version));
}

async function loadSmtpConfig(env: Env, accountId: string): Promise<SmtpConfig> {
  const row = await env.DB.prepare('SELECT * FROM accounts WHERE id = ?')
    .bind(accountId)
    .first<AccountRow>();
  if (!row) throw new Error(`account not found: ${accountId}`);
  const password = await decryptSecret(
    new Uint8Array(row.smtp_password_enc),
    new Uint8Array(row.smtp_password_iv),
    env.ENCRYPTION_KEY
  );
  return {
    host: row.smtp_host,
    port: row.smtp_port,
    secure: row.smtp_secure,
    username: row.smtp_username,
    password,
    fromAddress: row.from_address,
  };
}
