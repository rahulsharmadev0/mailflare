// Zero-dependency SMTP client over Workers' raw connect() (D2).
// Lock-step state machine: greeting → EHLO → [STARTTLS → EHLO] → AUTH LOGIN →
// MAIL FROM → RCPT TO → DATA → stream body → CRLF.CRLF. Response codes checked at
// every step; 5xx are classified permanent, everything else transient.

import { connect } from 'cloudflare:sockets';
import type { SmtpConfig } from '../types';
import { MIME_CRLF as CRLF } from './mime';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Per-step I/O timeouts (PLAN.md C2: "checking the response code at each step
// with timeouts"). Without these a stalled server hangs the whole batch until
// the runtime kills the invocation and everything retries.
const CMD_TIMEOUT_MS = 30_000;
// Servers may legitimately take longer to accept the message after CRLF.CRLF
// (spam scanning etc.); RFC 5321 §4.5.3.2.6 suggests up to 10 min — 2 is plenty.
const DATA_TIMEOUT_MS = 120_000;

export class SmtpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly permanent: boolean
  ) {
    super(message);
    this.name = 'SmtpError';
  }
}

// Timeouts are transient (permanent=false): the message is retried later.
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new SmtpError(0, `smtp timeout after ${ms}ms: ${what}`, false)),
      ms
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

export interface SmtpResponse {
  code: number;
  text: string;
}

export interface RejectedRecipient {
  addr: string;
  code: number;
  text: string;
}

export interface EnvelopeResult {
  accepted: string[];
  rejected: RejectedRecipient[];
}

export class SmtpSession {
  private socket!: Socket;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private buf = '';

  constructor(private readonly cfg: SmtpConfig) {}

  async open(): Promise<void> {
    const secureTransport = this.cfg.secure === 'tls' ? 'on' : 'starttls';
    this.socket = connect(
      { hostname: this.cfg.host, port: this.cfg.port },
      { secureTransport, allowHalfOpen: false }
    );
    this.bind();

    await this.expect(220);
    await this.cmd('EHLO mailflare', 250);

    if (this.cfg.secure === 'starttls') {
      await this.cmd('STARTTLS', 220);
      this.reader.releaseLock();
      this.writer.releaseLock();
      this.socket = this.socket.startTls({ expectedServerHostname: this.cfg.host });
      this.bind();
      await this.cmd('EHLO mailflare', 250);
    }

    await this.authenticate();
  }

  private bind(): void {
    this.writer = this.socket.writable.getWriter();
    this.reader = this.socket.readable.getReader();
    this.buf = '';
  }

  private async authenticate(): Promise<void> {
    // Try AUTH PLAIN first (RFC 4616: \0username\0password).
    const plainToken = btoa(`\0${this.cfg.username}\0${this.cfg.password}`);
    const r = await this.send(`AUTH PLAIN ${plainToken}`);

    if (r.code === 235) return;

    // If PLAIN is not supported by the server (504/500/502), fall back to AUTH LOGIN.
    if (r.code === 504 || r.code === 500 || r.code === 502) {
      await this.cmd('AUTH LOGIN', 334);
      await this.cmd(btoa(this.cfg.username), 334);
      const loginRes = await this.send(btoa(this.cfg.password));
      if (loginRes.code !== 235) {
        throw new SmtpError(loginRes.code, `auth failed: ${loginRes.text}`, loginRes.code >= 500);
      }
      return;
    }

    throw new SmtpError(r.code, `auth failed: ${r.text}`, r.code >= 500);
  }

  // MAIL FROM + one RCPT TO per recipient. Best-effort: individual rejections are
  // collected, not fatal — the caller proceeds to DATA as long as ≥1 was accepted.
  // Throws only when EVERY recipient is rejected (permanent iff all were 5xx, so a
  // wholly-bad batch fails fast while a transient 4xx still retries).
  async envelope(from: string, recipients: string[]): Promise<EnvelopeResult> {
    await this.cmd(`MAIL FROM:<${from}>`, 250);

    const accepted: string[] = [];
    const rejected: RejectedRecipient[] = [];
    for (const addr of recipients) {
      const r = await this.send(`RCPT TO:<${addr}>`);
      if (r.code === 250 || r.code === 251) accepted.push(addr);
      else rejected.push({ addr, code: r.code, text: r.text });
    }

    if (accepted.length === 0) {
      const allPermanent = rejected.every((x) => x.code >= 500);
      const detail = rejected.map((x) => `${x.addr} (${x.code})`).join(', ');
      throw new SmtpError(rejected[0]?.code ?? 0, `all recipients rejected: ${detail}`, allPermanent);
    }
    return { accepted, rejected };
  }

  async dataBegin(): Promise<void> {
    await this.cmd('DATA', 354);
  }

  async writeRaw(s: string): Promise<void> {
    await this.write(encoder.encode(s));
  }

  // Stream an R2 body (pre-wrapped base64) straight to the socket — the point of
  // the whole design (C2). No buffering, no re-encoding.
  async writeStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    const rr = stream.getReader();
    for (;;) {
      const { value, done } = await withTimeout(rr.read(), CMD_TIMEOUT_MS, 'source read');
      if (done) break;
      if (value) await this.write(value);
    }
  }

  async dataEnd(): Promise<SmtpResponse> {
    await this.write(encoder.encode(CRLF + '.' + CRLF));
    const r = await this.readResponse(DATA_TIMEOUT_MS);
    if (r.code !== 250) throw new SmtpError(r.code, `message rejected: ${r.text}`, r.code >= 500);
    return r;
  }

  async quit(): Promise<void> {
    try {
      await this.send('QUIT');
    } catch {
      /* ignore */
    }
    await this.close();
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.writer.close();
    } catch {
      /* ignore */
    }
    try {
      await this.socket.close();
    } catch {
      /* ignore */
    }
  }

  private async cmd(line: string, expect: number): Promise<SmtpResponse> {
    const r = await this.send(line);
    if (r.code !== expect) {
      throw new SmtpError(r.code, `expected ${expect}, got ${r.code}: ${r.text}`, r.code >= 500);
    }
    return r;
  }

  private async write(bytes: Uint8Array): Promise<void> {
    await withTimeout(this.writer.write(bytes), CMD_TIMEOUT_MS, 'socket write');
  }

  private async send(line: string): Promise<SmtpResponse> {
    await this.write(encoder.encode(line + CRLF));
    return this.readResponse();
  }

  private async expect(code: number): Promise<void> {
    const r = await this.readResponse();
    if (r.code !== code) throw new SmtpError(r.code, r.text, r.code >= 500);
  }

  private async readResponse(timeoutMs = CMD_TIMEOUT_MS): Promise<SmtpResponse> {
    for (;;) {
      const reply = this.takeCompleteReply();
      if (reply) return reply;
      const { value, done } = await withTimeout(this.reader.read(), timeoutMs, 'response read');
      if (done) throw new SmtpError(0, 'connection closed by server', true);
      this.buf += decoder.decode(value, { stream: true });
    }
  }

  // A reply is complete once a CRLF-terminated line matches "NNN <text>"
  // (space after the code = final line; "NNN-text" = continuation).
  private takeCompleteReply(): SmtpResponse | null {
    const lines = this.buf.split(CRLF);
    for (let i = 0; i < lines.length - 1; i++) {
      const m = /^(\d{3}) (.*)$/.exec(lines[i]!);
      if (m) {
        const consumed = lines.slice(0, i + 1).join(CRLF).length + CRLF.length;
        this.buf = this.buf.slice(consumed);
        return { code: Number(m[1]), text: m[2]! };
      }
    }
    return null;
  }
}
