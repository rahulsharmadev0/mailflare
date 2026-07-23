# EmailFlare vs MailFlare

Both are open-source, Cloudflare-adjacent email projects with similar names — but they solve
different problems. **EmailFlare** is a *product*: a self-hosted email platform (API + admin UI +
templates) that sits on top of **Cloudflare Email Sending**. **MailFlare** is a *pipeline*: a
zero-dependency Worker that relays mail through **your own SMTP server**, optimised for
attachments and asynchronous delivery.

> Sources: [emailflare.dev](https://www.emailflare.dev/) · [github.com/0xdps/emailflare](https://github.com/0xdps/emailflare) · this repo's [README.md](../README.md), [API.md](../API.md), [PLAN.md](../PLAN.md).

---

## 1. At a glance

| | **EmailFlare** | **MailFlare** |
|---|---|---|
| One-liner | Self-hosted email sending platform (Resend-like) | Producer–consumer email delivery pipeline on Workers |
| Transport | Cloudflare Email Sending (managed) | Your SMTP server (Gmail, SES, Postmark, in-house…) |
| Who sends the mail | Cloudflare's infrastructure | Your mailbox / relay, over raw `connect()` |
| Deliverability owner | Cloudflare (IP reputation managed) | You (your SMTP provider's reputation) |
| Primary UI | React 19 admin dashboard + playground | None — API only |
| Deployment targets | Docker (single image), Cloudflare Workers, Railway | Cloudflare Workers only |
| License | MIT | (this repo) |
| Maturity | Published image on GHCR, docs site, sponsors | Pre-production; core + abuse controls + multi-recipient done, SMTP integration tests pending |

---

## 2. Architecture

| Concern | **EmailFlare** | **MailFlare** |
|---|---|---|
| API framework | Hono (TypeScript) | Hand-rolled Worker router, zero deps |
| Frontend | React 19 + TanStack Router + Vite | — |
| Database | Embedded SQLite (mesahub-core); D1 in the Workers deployment | D1 (`accounts`, `templates`, `jobs`) |
| Cache | KV (Workers deployment) | KV, versioned keys `tmpl:{acct}:{id}:{ver}` |
| Object storage | Not used | R2 (attachments `att/`, downloads `dl/`) |
| Async / queueing | None — send is synchronous in the request | Cloudflare Queues + dead-letter queue |
| Background jobs | None documented | Cron `scheduled()` cleanup + R2 lifecycle rules |
| SMTP client | N/A (Cloudflare handles it) | Custom state machine over `cloudflare:sockets` `connect()` |
| Reverse proxy | Caddy (Docker image) | N/A |
| External services required | None (self-contained image) | None beyond your SMTP host |

**Request shape**

| | **EmailFlare** | **MailFlare** |
|---|---|---|
| Flow | `POST /v1/send` → render React Email → Cloudflare Email Sending → response | `POST /uploads` (presign) → client PUTs to R2 → `POST /send` → D1 job row → Queue → consumer streams base64 into SMTP `DATA` |
| Response semantics | Synchronous result + Cloudflare message ID | `202 { jobId, status: "queued" }`; delivery is asynchronous |
| Failure visibility | Immediate error in the response + logs | Job state machine `queued → sending → sent \| failed \| dead` |

---

## 3. Feature matrix

| Feature | **EmailFlare** | **MailFlare** |
|---|---|---|
| REST send endpoint | ✅ `POST /v1/send` | ✅ `POST /send` |
| Admin dashboard | ✅ React SPA | ❌ |
| Template playground / preview | ✅ | ❌ |
| Pre-built templates | ✅ 50 React Email layouts + 5 color themes | ❌ (bring your own HTML) |
| Custom templates | ✅ HTML with `{{variable}}` | ✅ HTML, versioned, `{{var}}` escaped / `{{{var}}}` raw |
| Template versioning | ❌ (not documented) | ✅ Immutable versions, `n+1` per PUT |
| Template validation | ❌ (not documented) | ✅ 8 checks (unclosed/nested tokens, size, required vars…) |
| Plain-text fallback | ✅ | ✅ (`text` and/or `html`) |
| Attachments | ✅ up to Cloudflare's 5 MiB message cap | ✅ 10 files / 7 MB base64, streamed from R2 |
| Large-file delivery | ❌ | ✅ `POST /downloads` → presigned link up to 5 GiB, 7-day URL |
| Batch / multi-recipient | ✅ up to 50 addresses per request | ✅ To/Cc/Bcc, up to 50 combined per message |
| Idempotency | ✅ `Idempotency-Key` header | ✅ `Idempotency-Key` header **and** internal `jobId` state machine (survives at-least-once queue redelivery) |
| Rate limiting | ✅ 100 req/min per key, `X-RateLimit-*` headers | ✅ burst (60/min per account, 10/min per IP) + durable daily quota |
| Send history / logs | ✅ recipient, sender, template, key, CF message ID, error | ✅ `jobs` table (120-day retention), SMTP response + outcome |
| Domain management UI | ✅ DKIM + return-path DNS + verification status | ❌ (no domains — you authenticate to SMTP) |
| Test mailbox / sandbox | ✅ built-in test mailbox, `eftest_` keys | ❌ |
| Scoped API keys | ✅ `eflive_` / `eftest_` prefixes, multiple per account | ⚠️ one token per account, re-issuable |
| Webhooks / bounce tracking | ❌ | ❌ (explicitly out of scope) |
| Inbound email / routing | ❌ | ❌ |

---

## 4. Auth & security model

| | **EmailFlare** | **MailFlare** |
|---|---|---|
| Client credential | Scoped bearer token (`eflive_…`, `eftest_…`) | Bearer token `mf_live_…`, SHA-256 hashed at rest + display prefix |
| Root secret | Cloudflare API token held server-side, never exposed to apps | The user's **SMTP password**, AES-256-GCM encrypted in D1 |
| Token recovery | Issue a new key from the dashboard | `POST /token` with SMTP credentials (credential oracle — rate-limited 10/min per IP) |
| Sender spoofing control | Cloudflare verifies the domain (DKIM/SPF/DMARC) | `from` pinned to the registered `from_address` |
| Header injection defence | Handled upstream by Cloudflare's API | Explicit CR/LF + control-char rejection on every recipient, `from`, and `subject` |
| Multi-tenancy | Single-tenant per deployment (self-hosted) | Multi-tenant by design; all KV/R2 keys scoped by `accountId` |
| Biggest risk | A compromised deployment leaks scoped keys | A DB/key compromise exposes real mailbox credentials |

---

## 5. Limits

| Limit | **EmailFlare** | **MailFlare** |
|---|---|---|
| Message size | Inherits Cloudflare: 5 MiB (25 MiB to verified destinations) | ~7 MB base64 attachments; body 32 KB literal / 100 KB template |
| Attachments per email | Bounded by message size | 10 |
| Recipients per request | 50 | 50 combined (To + Cc + Bcc) |
| Rate limit | 100 req/min per API key | 60/min per account + 10/min per IP (register/token) + daily quota (default 500) |
| Request body | Not documented | 256 KB |
| Variables payload | Not documented | 64 KB serialized (queue message cap is 128 KB) |
| Retention | Full history in SQLite (unbounded) | Jobs 120 days; attachments deleted on send; orphan uploads ~2 days |
| Large-file ceiling | — | 5 GiB via `/downloads` |

---

## 6. Operations

| | **EmailFlare** | **MailFlare** |
|---|---|---|
| Setup | `docker compose up` with `/data` volume, or one-command Workers deploy | Provision D1 + KV + R2 + 2 Queues, set `ENCRYPTION_KEY`, apply migrations |
| Config surface | Environment variables | `wrangler.jsonc` bindings + secrets |
| Ongoing infra cost | One container (or Workers free/paid) + Cloudflare Email Sending | Workers Paid (Queues) + D1/KV/R2 usage + your SMTP provider |
| Schema management | Auto-bootstrapping on startup | Explicit `wrangler d1 migrations` |
| Scaling story | Vertical (one container) or Workers edge; optional external mesahub | Horizontal by construction — queue-backed, edge-native |
| Observability | Logs UI in the dashboard | Workers observability + DLQ depth + `jobs` audit rows |
| Vendor lock-in | Cloudflare Email Sending (beta) + Cloudflare account | Cloudflare Workers platform; SMTP transport is portable |

---

## 7. Design philosophy — where they actually differ

| Axis | **EmailFlare** | **MailFlare** |
|---|---|---|
| Product shape | Batteries-included platform you *run* | Framework you *build on* |
| CPU model | Server renders React Email templates per send | Client does the expensive work (base64 encode + 76-col CRLF wrap); Worker only orchestrates and streams |
| Delivery model | Synchronous, request/response | Asynchronous, durable, retryable |
| Dependencies | Hono, React, Vite, React Email, mesahub, Caddy | Zero runtime dependencies (own SMTP client, own SigV4 signer) |
| Attachment path | Through the app process | Client → presigned R2 PUT → streamed to socket; bytes never buffered in the Worker |
| Who owns deliverability | Cloudflare | You |

---

## 8. Which one to pick

| If you… | Pick |
|---|---|
| Want a dashboard, logs UI, and 50 ready-made templates today | **EmailFlare** |
| Want Cloudflare to manage IP reputation and DKIM for you | **EmailFlare** |
| Need scoped test/live API keys and a built-in test mailbox | **EmailFlare** |
| Want to run outside Cloudflare (Docker/Railway) | **EmailFlare** |
| Must send through an existing SMTP relay (corporate, SES, Gmail) | **MailFlare** |
| Ship multi-MB attachments or 5 GiB download links | **MailFlare** |
| Need durable, queue-backed, retryable delivery with a job audit trail | **MailFlare** |
| Serve many tenants from one deployment | **MailFlare** |
| Want zero dependencies and full control of the SMTP wire protocol | **MailFlare** |

**They compose.** Nothing prevents pointing MailFlare's SMTP config at Cloudflare Email Sending's
authenticated SMTP endpoint — you would get MailFlare's queue, attachment streaming, and
multi-tenancy on top of Cloudflare-managed deliverability.

---

## 9. Honest gaps in MailFlare (as of this commit)

| Gap | Status |
|---|---|
| Register-time SMTP `AUTH` verification | `verifySmtp()` hook pending |
| R2 bucket CORS + lifecycle rules | Must be applied at provision time |
| SMTP state-machine integration tests | TODO (mock + live server) |
| Multiple scoped API keys per account | One token per account today (multi-key deferred) |
| Any UI | Not planned |
| Webhooks, bounce/open tracking, inbound routing | Out of scope |
