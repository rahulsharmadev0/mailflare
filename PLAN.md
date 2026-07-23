# MailFlare — Production Plan & Design Review

Reviewed against the Cloudflare platform as of July 2026. The core idea is sound: a
producer–consumer pipeline where the client pays the CPU cost of encoding and the Worker
only orchestrates. The two facts the whole design leans on both check out — Workers
`connect()` can speak SMTP on **587 (STARTTLS)** or **465 (implicit TLS)** but **port 25
is blocked**, and Queue messages are capped at **128 KB**, so "store the payload, pass the
reference" is the correct instinct.

But several parts will break or leak in production. Below, everything is categorized. Fix
the Criticals before writing send code.

---

## Critical

### C1. At-least-once queue + delete-after-send = duplicate emails

Cloudflare Queues is **at-least-once**, not exactly-once. Any message can be redelivered
(consumer timeout, partial batch failure, a crash after SMTP `250` but before `ack`). SMTP
is not idempotent, so redelivery re-sends the email. The draft's "retry handled by Queue"
plus "delete R2 after send" makes this worse: on retry the R2 object may already be gone,
so the job dead-letters even though the mail was delivered.

**Fix.** Make the job a state machine in D1 keyed by `jobId` (also the queue message id):
`queued → sending → sent → purged`. At the top of the consumer, read the row; if already
`sent`, skip SMTP, ack, and just do cleanup. Only delete the R2 object *after* the row is
`sent`. This turns at-least-once delivery into effectively-once sending.

### C2. Streaming raw base64 to SMTP violates MIME line rules

The centerpiece "stream base64 from R2 straight to the socket, zero CPU" is only correct if
the base64 is already **RFC 2045-wrapped at 76 chars per line with CRLF**. A single
multi-MB base64 line breaks the SMTP line limit (RFC 5321: 1000 octets/line incl. CRLF) and
many servers reject or corrupt it. If the client uploads one unbroken base64 string, the
Worker must re-chunk it — which reintroduces CPU and defeats the claim.

**Fix.** Make the contract explicit: **the client produces canonical, 76-column
CRLF-wrapped base64** and stores exactly that in R2. The Worker streams it verbatim into the
`DATA` body. Reject uploads whose line length exceeds 76 (cheap check). Dot-stuffing (RFC
5321 §4.5.2) is a non-issue for the base64 region — the base64 alphabet has no `.` — but the
Worker still must ensure no header/boundary line it injects begins with `.`.

Also: SMTP is a lock-step protocol, not a hose. The real send is a state machine —
greeting → `EHLO` → `STARTTLS` → `startTls()` → `EHLO` → `AUTH` → `MAIL FROM` → `RCPT TO`
→ `DATA` → stream body → `CRLF.CRLF` → read `250` → `QUIT`, checking the response code at
each step with timeouts. Design for that, not fire-and-forget.

### C3. SMTP passwords stored in plaintext

The plan stores SMTP credentials in D1 and never mentions encryption. D1's at-rest
encryption is disk-level; anything with DB read access or a SQL-injection sees live
passwords to the user's real mailbox — full account takeover.

**Fix.** Encrypt the SMTP password with **AES-256-GCM** using a key held in a Worker Secret
(`ENCRYPTION_KEY`), decrypt only in-memory at send time. Store the **API token hashed**
(SHA-256), never raw — a token is a bearer credential and a DB leak shouldn't hand out live
tokens. Keep a short `token_prefix` for lookup/display. (Schema in `migrations/0001_init.sql`
already reflects this.)

### C4. Email header injection

`to`, `from`, and `subject` come from the caller and get written into SMTP headers. Without
sanitization, a `\r\n` in `subject` injects arbitrary headers — silent BCCs, extra
recipients, spoofed `Reply-To`. Classic SMTP injection.

**Fix.** Validate email syntax; reject any CR/LF (and control chars) in `to`/`from`/
`subject`. Encode the subject as RFC 2047 if non-ASCII. Enforce that `from` matches the
account's verified `from_address` — otherwise this is an open spoofing relay.

### C5. Credential oracle + no abuse controls — RESOLVED

"Forgot token: send SMTP credentials → new token" makes the SMTP credentials the root
secret and the endpoint an oracle. With no rate limiting, register/forgot can be hammered,
and a stolen token is an uncapped sending machine (phishing from the victim's mailbox). The
draft lists rate limiting as out of scope; for a service holding real mailbox credentials it
can't be.

**Fix — implemented in `src/lib/ratelimit.ts`.** Two layers, because they answer different
questions. **Burst**: the Workers Rate Limiting binding (`SEND_LIMITER` 60/min per account,
`AUTH_LIMITER` 10/min per client IP on `/register` + `/token`). It is per-colo and documented as
*not* an accounting system, so it can throttle hammering but cannot enforce a quota — and it
**fails closed**: a missing binding raises `INTERNAL` rather than waving the request through.
**Quota**: `accounts.daily_quota` (default 500) enforced by an indexed `COUNT` over `jobs` on
`idx_jobs_account`, checked before any R2 or queue work. Audit-logging was already covered by the
`jobs` table, now readable via `GET /jobs`. Still open: the register-time SMTP `AUTH` probe
(`verifySmtp()`).

---

## Important

### I1. Lifecycle contradiction (120 days vs. delete-after-send)

Rule 2 says mails + attachments live 120 days; Flow A deletes the R2 object right after
send. Reconcile: **inline attachments are ephemeral** (deleted on `sent`, or auto-expired in
1–2 days if never sent — use an R2 lifecycle rule, not manual crons). What persists 120 days
is the **`jobs` metadata row** plus **Flow-B download files**. Drive job-row expiry with a
`scheduled` cron over `expires_at`; drive R2 expiry with bucket lifecycle policies.

### I2. Config/creds must not be read from KV

KV is eventually consistent (up to ~60s global propagation). Fine for templates; dangerous
for credentials — a rotated password or a deleted account could still be served from a stale
edge. **Creds/token lookups go to D1 (strongly consistent).** Only templates cache in KV,
under **versioned keys** (`tmpl:{accountId}:{id}:{version}`) so an update is a new key, not
an overwrite — no stale reads, natural cache-busting.

### I3. Multi-tenant template & object scoping

The draft keys templates globally (`template:{id}`), so two accounts collide and can read
each other's templates. Scope everything by account: `tmpl:{accountId}:{id}:{version}` in KV,
`att/{accountId}/{jobId}/...` in R2. On send, verify the token's account owns the referenced
template. The consumer's batch grouping must also group by `(accountId, templateId, version)`
— fixed in `src/index.ts`.

### I4. Variable payload is unbounded inside the message

Attachments correctly go by reference, but `variables` ride inline in the 128 KB message. A
large variable set blows the cap and the enqueue fails opaquely. **Validate serialized
message size before enqueue** (e.g. reject > ~64 KB of variables; spill larger sets to R2/D1
by reference like attachments).

### I5. Retry policy needs error classification + DLQ

"Retries handled by Queue" is too blunt. Permanent SMTP failures (5xx: bad recipient,
mailbox full, auth rejected) must **not** retry — they'll exhaust attempts and dead-letter
for nothing. Classify: **5xx / policy → ack + mark `failed`; 4xx / network / timeout →
`retry()` with backoff.** Configure a **dead-letter queue** (`mailflare-dlq`, already in
`wrangler.jsonc`) and alert on its depth.

### I6. Build-vs-reuse the SMTP client

"Implement your own SMTP wrapper" is, in full, an SMTP client: EHLO/STARTTLS/AUTH/MAIL/RCPT/
DATA state machine, response parsing, timeouts, line handling, MIME multipart assembly. The
`worker-mailer` library already does the handshake on Workers `connect()`. Decide: reuse and
extend it for streamed attachments (faster, tested) vs. build zero-dep (matches the
philosophy, but real, error-prone work). **Open decision D2 below.**

---

## Nice to improve

- **N1. Missing-variable behavior.** Render currently substitutes `''` for unknown
  variables, silently shipping "Hi ," emails. Offer a strict mode that errors when a declared
  `required_var` is absent at render time (schema already stores `required_vars`).
- **N2. Type safety is asserted, not specified.** No validation library named. Use a tiny
  runtime validator at the boundary (valibot is ~2 KB and fits the zero-dep spirit) or a
  hand-rolled guard; share request/response types across API and consumer.
- **N3. Observability.** Even with bounce/open tracking out of scope, record per-send SMTP
  response, latency, and outcome (the `jobs` row does this), and enable Workers observability
  + a DLQ-depth alert. Already turned on in `wrangler.jsonc`.
- **N4. Validation regex can't self-enforce V3/V8.** The happy-path token regex can't detect
  unclosed or nested tokens — needs the dedicated `validateTemplate()` scan (added in
  `src/template-engine.ts`, covering V1–V8 with error/warning severities).
- **N5. Upload path.** Presigned-direct-to-R2 vs. upload-through-Worker is a real tradeoff
  (**open decision D1**). Presign needs R2 S3 keys + CORS + SigV4; passthrough is simpler and
  well within the 7 MB cap.

---

## Corrected architecture

### Flow A — inline attachment
```
Client (base64-encode + 76-col CRLF wrap)
  → POST /uploads          → R2 put (att/{acct}/{jobId})   [text/plain]
  → POST /send             → D1 job row (status=queued) → Queue { jobId, r2Key, ... }
Consumer
  → read job row; if 'sent' → ack (idempotency guard, C1)
  → set 'sending' → SMTP handshake → stream R2 base64 into DATA (C2)
  → on 250: set 'sent', delete R2 object; on 5xx: 'failed'+ack; on 4xx/net: retry()
```

### Flow B — download link
```
Client → POST /uploads (permanent, lifecycle TTL) → R2
       → POST /send → D1 job → Queue { jobId, downloadUrl }
Consumer → render template with {{downloadUrl}} → SMTP plain HTML → 'sent'
```

### Recipients (multi-recipient send)
One `/send` is one message to up to 50 combined `to`/`cc`/`bcc` addresses. The envelope
(`RCPT TO`) is the deduped union of all three; the `To:`/`Cc:` headers carry only the visible
lists and **no `Bcc:` header is ever emitted** (mime.ts `recipientHeaders`). Delivery is
best-effort: ≥1 accepted → `sent` with any refusals in `failed_recipients`; all rejected → the
`envelope()` throw flows through the normal 5xx/transient classifier. Added in
`migrations/0003_multi_recipient.sql` (`cc_addrs`, `bcc_addrs`, `failed_recipients`).

### Data model
See `migrations/0001_init.sql` + `0002`/`0003`: `accounts` (encrypted password, hashed token,
`daily_quota`), `templates` (versioned, declared/required vars), `jobs` (idempotency + lifecycle +
audit + recipients).

### Security model
AES-256-GCM for stored SMTP passwords; SHA-256-hashed tokens with a display prefix;
`from`-address pinning; CR/LF header sanitization; per-token rate limits + quota; SMTP
`AUTH` verification at register.

---

## Open decisions (need your call)

- **D1 — Upload path: DECIDED → presigned direct-to-R2.** MailFlare is a *framework* for
  orchestrating email delivery, not a file-upload gateway. The client PUTs base64 straight to
  R2 via a SigV4 presigned URL; the Worker never touches attachment bytes on the way in. Cost:
  R2 S3 API keys as secrets + SigV4 signing (implemented zero-dep in `src/lib/sigv4.ts`) +
  CORS on the bucket. Size/shape is enforced at `/send` via `R2.head()` before enqueue.
- **D2 — SMTP client: DECIDED → build custom, raw `connect()`, zero-dependency.**
  Rationale: (a) streaming base64 from R2 straight into the `DATA` socket in chunks —
  worker-mailer buffers the full MIME message in memory; (b) zero-dep philosophy; (c) full
  control of line handling / dot-stuffing / 76-col streaming (C2). NOT chosen for CPU
  reasons: Cloudflare's 10 ms/30 s limit is **CPU time**, and SMTP is I/O-bound (waiting on
  round-trips doesn't count), so both options cost ~the same CPU. Justified instead by
  streaming, protocol control, and long-term ownership. Cost of building: a real SMTP state
  machine — must test against a mock + a live server.
- **D3 — Security scope:** confirm C3/C4/C5 controls are in scope for v1 (recommended) or
  explicitly deferred to a later milestone.
- **D4 — Variable escaping:** auto-escape `{{var}}` with raw `{{{var}}}` opt-out (implemented
  as the default) vs. raw injection.

---

## Build order

1. Provision resources + apply migration (`README.md`). — pending (needs your CF account)
2. [x] Crypto helpers (AES-GCM, token hash) + `register`/`token`/`account` delete — `src/lib/crypto.ts`, `src/routes/account.ts`, `src/lib/auth.ts`.
3. [x] Template CRUD + `validateTemplate` + KV versioned cache — `src/routes/templates.ts`, `src/template-engine.ts`.
4. [x] `/uploads` presigned (D1) + `/send` (job row + enqueue, size-guarded via R2.head) — `src/lib/sigv4.ts`, `src/routes/uploads.ts`, `src/routes/send.ts`.
5. [x] SMTP client (D2): response-code state machine + streamed attachments — `src/smtp/client.ts`, `src/smtp/mime.ts`, `src/smtp/deliver.ts`.
6. [x] Consumer: idempotency guard, render, send, error classification, cleanup — `src/index.ts`.
7. [x] Cleanup cron (`scheduled()`) — R2 lifecycle rules still to add at provision time (README).
8. [x] Rate limiting + quotas + DLQ alerting — `src/lib/ratelimit.ts`, `ratelimits` bindings in
   `wrangler.jsonc`, `accounts.daily_quota` (migration 0002). DLQ configured; depth alerting TODO.
9. [x] Developer-facing API — `GET /health`; job status/history (`GET /jobs/:id`, `GET /jobs`,
   `src/routes/jobs.ts`); `Idempotency-Key` on `/send` (migration 0002); template list + preview +
   `?include=html` (`src/routes/templates.ts`, `src/lib/template-store.ts`); multi-recipient
   To/Cc/Bcc with best-effort partial delivery (migration 0003, `src/smtp/*`).
10. Tests: template engine (verified), SigV4 (cross-checked vs node:crypto), MIME wrap +
    Bcc-privacy + best-effort truth table (verified). TODO: SMTP state machine vs. mock server and
    the full replay/rate-limit suite in vitest.

Status: steps 2–9 implemented. `tsc --noEmit` clean; `wrangler deploy --dry-run` bundles with all
bindings + `cloudflare:sockets` resolved. SigV4 signature verified against an independent
implementation; base64/MIME wrapping, Bcc-privacy, and best-effort semantics verified. Rate
limiting, quotas, `GET /jobs`, `GET /health`, `Idempotency-Key`, and multi-recipient send verified
end-to-end against `wrangler dev`. Remaining before prod: register-time SMTP verification
(`verifySmtp()` hook), R2 bucket CORS + lifecycle rules, DLQ-depth alerting, and the SMTP
integration tests.
