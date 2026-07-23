# Cloudflare Email Sending vs MailFlare

**Cloudflare Email Sending** (part of Cloudflare Email Service, currently **beta**) is a managed
transactional email service: you hand Cloudflare a message, Cloudflare's infrastructure and IPs
deliver it. **MailFlare** is a self-run Worker that relays mail through **your own SMTP server**,
with a queue, R2-backed attachments, and a template engine in front of it.

The two are not competitors so much as different layers: Cloudflare Email Sending is *transport*;
MailFlare is *orchestration around a transport*.

> Sources: [Cloudflare Email Service docs](https://developers.cloudflare.com/email-service/) ·
> [Limits](https://developers.cloudflare.com/email-service/platform/limits/) ·
> [Pricing](https://developers.cloudflare.com/email-service/platform/pricing/) ·
> [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) ·
> [Private beta announcement](https://blog.cloudflare.com/email-service/) ·
> this repo's [README.md](../README.md), [API.md](../API.md), [PLAN.md](../PLAN.md).

---

## 1. At a glance

| | **Cloudflare Email Sending** | **MailFlare** |
|---|---|---|
| Type | Managed service (beta) | Self-hosted Worker you deploy |
| Layer | Transport / MTA | Application layer on top of SMTP |
| Who delivers | Cloudflare's sending IPs | Your SMTP provider |
| Reputation & IP warm-up | Managed automatically by Cloudflare | Entirely yours |
| Interfaces | Workers binding, REST API, authenticated SMTP | REST API only |
| Requires a Cloudflare-verified domain | ✅ yes (DKIM/return-path DNS) | ❌ no — just SMTP credentials |
| Cost model | Workers Paid + per-message (packaging still being finalised); 3,000 emails/month included per account | Workers Paid (Queues) + D1/KV/R2 usage + whatever your SMTP provider charges |
| Free path | Sending to **verified destination addresses** is free on all plans | Free if your SMTP provider is free (e.g. Gmail app password) |
| Status | Beta | Pre-production (SMTP integration tests pending) |

---

## 2. What each one actually gives you

| Capability | **CF Email Sending** | **MailFlare** |
|---|---|---|
| Send an email | ✅ `env.EMAIL.send({...})`, REST, or SMTP | ✅ `POST /send` |
| Deliverability engineering (IP pools, reputation, throttling) | ✅ managed | ❌ inherited from your SMTP host |
| DKIM / SPF / DMARC setup | ✅ guided, dashboard-verified | ❌ your SMTP provider's problem |
| HTML + plain text | ✅ | ✅ |
| cc / bcc | ✅ | ✅ Cc + Bcc (Bcc never emitted in headers) |
| replyTo | ✅ | ❌ (not yet) |
| Multiple recipients | ✅ up to 50 combined | ✅ up to 50 combined (To + Cc + Bcc) |
| Attachments | ✅ within the 5 MiB message cap, incl. inline `content-id` | ✅ 10 files / ~7 MB base64, streamed from R2 |
| Large files (GB scale) | ❌ | ✅ `POST /downloads` → presigned link, up to 5 GiB, 7-day validity |
| Templates | ❌ bring your own HTML string | ✅ versioned, validated, KV-cached, `{{var}}` / `{{{raw}}}` |
| Queueing + retries | ❌ you build it (Workers + Queues yourself) | ✅ Queues + DLQ + error classification (4xx retry, 5xx fail) |
| Idempotency across retries | ❌ your responsibility | ✅ `Idempotency-Key` header + D1 job state machine (`queued → sending → sent`) |
| Job status / history API | Analytics + alerts in the dashboard | ✅ `GET /jobs/:id` + `GET /jobs`, `jobs` table, 120-day retention |
| Multi-tenant API keys for your own users | ❌ (Cloudflare API tokens, not end-user tokens) | ✅ per-account `mf_live_…` tokens, account-scoped KV/R2 keys |
| Inbound email (Email Routing) | ✅ (separate, GA, free) | ❌ |
| Rate limiting for *your* callers | ❌ | ✅ burst (per account + per IP) + durable daily quota |

---

## 3. Limits side by side

| Limit | **CF Email Sending** | **MailFlare** |
|---|---|---|
| Message size | 5 MiB (25 MiB to verified destinations) | ~7 MB combined base64 attachments |
| Header size | 16 KB total custom headers | Not separately capped |
| Subject | 998 chars (RFC 5322) | No control chars; UTF-8 OK |
| Recipients per message | 50 across `to`/`cc`/`bcc` | 50 combined across `to`/`cc`/`bcc` |
| Attachments per message | Bounded by message size | 10 |
| Domains per zone | 30 (Routing + Sending combined) | N/A |
| Daily send quota | Conservative on new accounts, scales with reputation | `accounts.daily_quota` (default 500) + your SMTP provider's own cap |
| Request body | N/A | 256 KB |
| Variables payload | N/A | 64 KB serialized (Queue message cap 128 KB) |
| Large file ceiling | — | 5 GiB via `/downloads` |
| Rate limit | Account-level, reputation-driven | 60/min per account, 10/min per IP (register/token) |

---

## 4. Integration effort

| | **CF Email Sending** | **MailFlare** |
|---|---|---|
| Setup steps | Add domain → verify DKIM/return-path DNS → add `send_email` binding → deploy | Create D1 + KV + R2 + 2 Queues → set `ENCRYPTION_KEY` → migrate → deploy → `POST /register` |
| Minimal wrangler config | `[[send_email]]`<br>`name = "EMAIL"` | ~6 bindings (D1, KV, R2, producer queue, consumer queue, cron) + secrets |
| Minimal send code | `await env.EMAIL.send({ to, from, subject, html, text })` | `POST /send { to, subject, templateId, variables }` |
| Non-Workers clients | REST API or authenticated SMTP | REST API from anywhere |
| Time to first email | Minutes (once DNS propagates) | Provisioning + SMTP registration |

---

## 5. Failure & reliability model

| Concern | **CF Email Sending** | **MailFlare** |
|---|---|---|
| Send semantics | Synchronous call, immediate result | Async; `202` then queue-driven delivery |
| Retry on transient failure | Not automatic — you wrap it (e.g. in Queues) | Built in: 4xx/network/timeout → `retry()` with backoff |
| Permanent failure (5xx) | Returned to your code | Classified → `failed`, acked, not retried |
| Duplicate protection | You implement it | Job row read at consumer start; already-`sent` jobs skip SMTP |
| Dead letters | N/A | `mailflare-dlq` configured, alert on depth |
| Blast radius of an outage | Cloudflare's sending pipeline | Your SMTP host (and the queue absorbs downtime) |

---

## 6. Trade-off summary

| Axis | **CF Email Sending** wins | **MailFlare** wins |
|---|---|---|
| Deliverability | ✅ managed IP reputation, DKIM tooling | |
| Time to integrate | ✅ one binding, five lines | |
| `reply-to` header | ✅ | (not yet in MailFlare) |
| Inbound email | ✅ (Email Routing) | |
| Multi-recipient (To/Cc/Bcc) | ✅ | ✅ up to 50 combined |
| Attachment size / large files | | ✅ 5 GiB download links, R2 streaming |
| Templating with versions + validation | | ✅ |
| Durable async delivery + audit trail | | ✅ |
| Multi-tenant API for your own customers | | ✅ |
| Using an existing/corporate SMTP relay | | ✅ |
| No domain verification needed | | ✅ |
| Vendor independence of transport | | ✅ (swap SMTP host any time) |
| Production readiness today | ✅ (beta, but Cloudflare-run) | ⚠️ SMTP integration tests + register-time verify pending |

---

## 7. Decision guide

| Situation | Use |
|---|---|
| Standard transactional email from a domain you control | **CF Email Sending** |
| You want Cloudflare to own deliverability and DNS setup | **CF Email Sending** |
| You need cc/bcc or up to 50 recipients per message | **CF Email Sending** |
| You also need to *receive* email into a Worker | **CF Email Routing** |
| You must send through an existing SMTP relay (SES, Postmark, corporate Exchange, Gmail) | **MailFlare** |
| You send multi-MB attachments, or GB-scale files as links | **MailFlare** |
| You need a versioned template engine with validation | **MailFlare** |
| You're building an email API *for your own users*, each with their own credentials | **MailFlare** |
| You need durable retries and a queryable job history | **MailFlare** |

**Best of both:** point MailFlare's SMTP configuration at Cloudflare Email Sending's authenticated
SMTP endpoint. You keep MailFlare's queue, idempotency, R2 attachment streaming, templates, and
multi-tenant tokens — while Cloudflare handles the actual delivery and IP reputation. In that
setup Cloudflare's 5 MiB / 50-recipient / 998-char limits become MailFlare's effective ceiling,
and `/downloads` links remain the escape hatch for anything larger.

---

## 8. Caveats

| Item | Note |
|---|---|
| Beta status | Email Sending is beta; limits, pricing packaging, and API surface may change |
| Pricing | 3,000 emails/month included per account; per-message charging is still being finalised, with notice before billing starts |
| Free tier nuance | Sending to *verified destination addresses* is free on all plans; sending to arbitrary recipients needs Workers Paid |
| MailFlare gaps | Register-time SMTP `AUTH` verification, R2 CORS/lifecycle rules, and SMTP integration tests are still outstanding (rate limiting, quota, multi-recipient, and the job-status API are done) |
| Port 25 | Blocked on Workers — MailFlare's SMTP client only supports 587/STARTTLS and 465/TLS |
