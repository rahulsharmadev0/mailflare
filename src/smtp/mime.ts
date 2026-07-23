// MIME helpers. All SMTP lines use CRLF. The HTML part is base64-encoded so its
// lines are always in the base64 alphabet (never start with '.', so no
// dot-stuffing is needed); attachment bodies are streamed from R2 as pre-wrapped
// base64 (PLAN.md C2).

import type { MessageBody } from '../types';

const CRLF = String.fromCharCode(13, 10);
const enc = new TextEncoder();

export function base64Utf8(s: string): string {
  // Encode UTF-8 → base64 (btoa is latin1-only, so widen bytes first).
  let bin = '';
  for (const b of enc.encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

// Insert CRLF every 76 chars (RFC 2045).
export function wrap76(b64: string): string {
  const parts: string[] = [];
  for (let i = 0; i < b64.length; i += 76) parts.push(b64.slice(i, i + 76));
  return parts.join(CRLF);
}

export function boundary(): string {
  const r = crypto.getRandomValues(new Uint8Array(16));
  return '----mailflare_' + Array.from(r, (b) => b.toString(16).padStart(2, '0')).join('');
}

// RFC 2047 encoded-word for non-ASCII subjects; plain otherwise.
export function encodeSubject(s: string): string {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(s) ? `=?UTF-8?B?${base64Utf8(s)}?=` : s;
}

export interface Envelope {
  from: string;
  to: string; // To: header value, addresses joined by ", "
  cc?: string; // Cc: header value; omitted when absent
  subject: string;
}

// Address (recipient) headers shared by both message shapes. Emits To: and,
// when present, Cc:. NEVER emits Bcc: — blind recipients are delivered via
// RCPT TO only; a Bcc: header would leak the blind list to every recipient.
function recipientHeaders(env: Envelope): string[] {
  const lines = [`From: ${env.from}`, `To: ${env.to}`];
  if (env.cc) lines.push(`Cc: ${env.cc}`);
  return lines;
}

export function topHeaders(env: Envelope, contentType: string): string {
  const date = new Date().toUTCString();
  const msgId = `<${crypto.randomUUID()}@mailflare>`;
  return [
    ...recipientHeaders(env),
    `Subject: ${encodeSubject(env.subject)}`,
    `Date: ${date}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    `Content-Type: ${contentType}`,
    '', // blank line terminates headers
    '',
  ].join(CRLF);
}

// Body part of a multipart message. Always base64 so no line in the part can
// exceed the SMTP limit or start with '.' (no dot-stuffing needed).
export function bodyPart(b: string, body: MessageBody): string {
  return [
    `--${b}`,
    `Content-Type: ${body.contentType}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(base64Utf8(body.content)),
    '',
  ].join(CRLF);
}

export function attachmentHeader(b: string, filename: string, contentType: string): string {
  return [
    `--${b}`,
    `Content-Type: ${contentType}; name="${filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${filename}"`,
    '',
    '', // body (streamed base64) follows immediately
  ].join(CRLF);
}

export function closeBoundary(b: string): string {
  return `--${b}--` + CRLF;
}

// Full single-part message (link/plain flows — no attachments).
export function singlePartMessage(env: Envelope, body: MessageBody): string {
  const date = new Date().toUTCString();
  const msgId = `<${crypto.randomUUID()}@mailflare>`;
  return [
    ...recipientHeaders(env),
    `Subject: ${encodeSubject(env.subject)}`,
    `Date: ${date}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    `Content-Type: ${body.contentType}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(base64Utf8(body.content)),
    '',
  ].join(CRLF);
}

export const MIME_CRLF = CRLF;
