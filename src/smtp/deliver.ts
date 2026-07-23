// Ties client + MIME + R2 streaming into one delivery.
//
// Split in two so a single authenticated SMTP session can carry many messages:
//   sendOn()  — one MAIL/RCPT/DATA transaction on an already-open session
//   deliver() — open + one transaction + quit (single-shot convenience)
// Reuse matters: the handshake (TCP, STARTTLS, EHLO x2, AUTH) is ~7 round trips,
// while a follow-up transaction on a live session is ~3.

import type { EmailJob, MessageBody, SmtpConfig } from '../types';
import { SmtpSession, SmtpError, type RejectedRecipient } from './client';
import {
  MIME_CRLF as CRLF,
  boundary,
  topHeaders,
  bodyPart,
  attachmentHeader,
  closeBoundary,
  singlePartMessage,
  type Envelope,
} from './mime';

export interface SendResult {
  code: number;
  rejected: RejectedRecipient[]; // best-effort: recipients the server refused
}

// One MAIL FROM -> RCPT TO (per recipient) -> DATA transaction on an open,
// authenticated session. Envelope recipients are to + cc + bcc (deduped); the
// visible To:/Cc: headers come only from to/cc — bcc is delivered blind.
export async function sendOn(
  session: SmtpSession,
  env: Env,
  job: EmailJob,
  body: MessageBody
): Promise<SendResult> {
  const cc = job.cc ?? [];
  const bcc = job.bcc ?? [];
  const envelope: Envelope = {
    from: job.from,
    to: job.to.join(', '),
    subject: job.subject,
    ...(cc.length ? { cc: cc.join(', ') } : {}),
  };

  // Dedupe the RCPT set across all three lists (an address in both to and bcc
  // is delivered once) while the header lists above stay as authored.
  const rcpts = [...new Set([...job.to, ...cc, ...bcc])];
  const { rejected } = await session.envelope(job.from, rcpts);
  await session.dataBegin();

  if (job.flow === 'inline' && job.attachments?.length) {
    const b = boundary();
    await session.writeRaw(topHeaders(envelope, `multipart/mixed; boundary="${b}"`));
    await session.writeRaw(bodyPart(b, body));
    for (const a of job.attachments) {
      const obj = await env.ATTACHMENTS.get(a.key);
      if (!obj) throw new SmtpError(0, `attachment missing in R2: ${a.key}`, true);
      await session.writeRaw(attachmentHeader(b, a.filename, a.contentType));
      await session.writeStream(obj.body); // pre-wrapped base64, streamed
      await session.writeRaw(CRLF);
    }
    await session.writeRaw(closeBoundary(b));
  } else {
    await session.writeRaw(singlePartMessage(envelope, body));
  }

  const r = await session.dataEnd();
  return { code: r.code, rejected };
}

// Single-shot: open a session, send one message, quit.
export async function deliver(
  env: Env,
  cfg: SmtpConfig,
  job: EmailJob,
  body: MessageBody
): Promise<SendResult> {
  const session = new SmtpSession(cfg);
  await session.open();
  try {
    const result = await sendOn(session, env, job, body);
    await session.quit();
    return result;
  } catch (err) {
    await session.close();
    throw err;
  }
}
