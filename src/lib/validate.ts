// Input validation + SMTP header-injection guards (PLAN.md C4).

import { ApiError } from './http';

// Pragmatic email check: single address, no whitespace/controls, one @, sane parts.
const EMAIL_RE = /^[^\s@<>",;]{1,64}@[^\s@<>",;]{1,255}\.[^\s@<>",;]{2,}$/;

export function assertEmail(field: string, value: unknown): string {
  if (typeof value !== 'string' || !EMAIL_RE.test(value)) {
    throw new ApiError('BAD_REQUEST', `invalid ${field} address`);
  }
  return value;
}

// Reject CR/LF and other control chars in anything written into SMTP headers.
// Char-code scan avoids escape-sequence pitfalls; spaces/punctuation are allowed.
export function assertHeaderSafe(field: string, value: unknown): string {
  if (typeof value !== 'string') throw new ApiError('BAD_REQUEST', `${field} must be a string`);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      throw new ApiError('BAD_REQUEST', `${field} contains illegal control characters`);
    }
  }
  return value;
}

// MIME parameter values (filename, content-type) are written inside quoted
// strings in attachment headers — beyond control chars, `"` and `\` would
// escape the quoting. Non-ASCII is also rejected (headers are 7-bit).
export function assertMimeParamSafe(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    throw new ApiError('BAD_REQUEST', `${field} must be a 1-255 char string`);
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 /* " */ || c === 0x5c /* \ */) {
      throw new ApiError('BAD_REQUEST', `${field} contains illegal characters for a MIME header`);
    }
  }
  return value;
}

// Base64 body sanity (PLAN.md C2): correct alphabet AND canonical 76-col CRLF
// line wrapping, so the consumer can stream it straight into DATA.
// `truncated` marks a partial probe (e.g. the first KB of a larger object):
// the trailing partial line is dropped before checking, and the probe must
// contain at least one CRLF — a multi-KB object with none is unwrapped.
const B64_LINE_RE = /^[A-Za-z0-9+/]{0,76}={0,2}$/;
const CRLF = String.fromCharCode(13, 10);

export function assertWrappedBase64(field: string, value: string, truncated = false): void {
  let text = value;
  if (truncated) {
    const cut = text.lastIndexOf(CRLF);
    if (cut < 0) {
      throw new ApiError(
        'ATTACHMENT_NOT_BASE64',
        `${field} must be canonical base64, CRLF-wrapped at 76 columns`
      );
    }
    text = text.slice(0, cut);
  }
  for (const line of text.split(CRLF)) {
    if (line.length > 76 || !B64_LINE_RE.test(line)) {
      throw new ApiError(
        'ATTACHMENT_NOT_BASE64',
        `${field} must be canonical base64, CRLF-wrapped at 76 columns`
      );
    }
  }
}

export function assertPort(value: unknown): number {
  const n = Number(value);
  // Port 25 is blocked on Workers; only submission/implicit-TLS ports allowed.
  if (n !== 587 && n !== 465) {
    throw new ApiError('BAD_REQUEST', 'smtp_port must be 587 (STARTTLS) or 465 (TLS)');
  }
  return n;
}
