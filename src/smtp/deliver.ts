// Ties client + MIME + R2 streaming into one delivery.
//
// Split in two so a single authenticated SMTP session can carry many messages:
//   sendOn()  — one MAIL/RCPT/DATA transaction on an already-open session
//   deliver() — open + one transaction + quit (single-shot convenience)
// Reuse matters: the handshake (TCP, STARTTLS, EHLO x2, AUTH) is ~7 round trips,
// while a follow-up transaction on a live session is ~3.

import type { EmailJob, MessageBody, SmtpConfig } from '../types';
import { SmtpSession, SmtpError } from './client';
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

// One MAIL FROM -> RCPT TO -> DATA transaction on an open, authenticated session.
export async function sendOn(
  session: SmtpSession,
  env: Env,
  job: EmailJob,
  body: MessageBody
): Promise<number> {
  const envelope: Envelope = { from: job.from, to: job.to, subject: job.subject };
  await session.envelope(job.from, job.to);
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
  return r.code;
}

// Single-shot: open a session, send one message, quit.
export async function deliver(
  env: Env,
  cfg: SmtpConfig,
  job: EmailJob,
  body: MessageBody
): Promise<number> {
  const session = new SmtpSession(cfg);
  await session.open();
  try {
    const code = await sendOn(session, env, job, body);
    await session.quit();
    return code;
  } catch (err) {
    await session.close();
    throw err;
  }
}
