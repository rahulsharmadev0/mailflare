# Routes, Responses & Developer Experience

A route-by-route, response-by-response comparison of the three options, and a straight answer to
"which is easiest to develop against?"

Everything below for EmailFlare is read from its actual source
([`services/worker/src`](https://github.com/0xdps/emailflare/tree/trunk/services/worker/src)),
not from marketing copy. Cloudflare shapes come from the
[REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) and
[Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) docs.
MailFlare shapes come from [API.md](../API.md).

---

## 1. Route inventory

### Public / app-facing API

| Purpose | **Cloudflare Email Sending** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Send | `POST /client/v4/accounts/{account_id}/email/sending/send` | `POST /v1/send` | `POST /send` |
| Send (native) | `env.EMAIL.send({...})` binding | — | — |
| Send (SMTP) | authenticated SMTP endpoint | — | — |
| Health | — | `GET /health` | `GET /health` |
| Register identity | — (Cloudflare dashboard) | — (admin UI) | `POST /register` |
| Rotate credentials | — | — (admin UI) | `POST /token` |
| Delete account | — | — | `DELETE /account` |
| Create template | — | `POST /api/templates` (admin) | `PUT /templates/:id` |
| Read template | — | `GET /api/templates/:idOrSlug` (admin) | `GET /templates/:id` (`?include=html`) |
| List templates | — | `GET /api/templates` (admin) | `GET /templates` |
| Delete template | — | `DELETE /api/templates/:id` (admin) | `DELETE /templates/:id` |
| Preview template | — | `POST /api/templates/:id/preview` (admin) | `POST /templates/:id/preview` |
| Job status | — | (logs UI) | `GET /jobs/:id` |
| Job history | — | `GET /api/logs` (admin) | `GET /jobs` |
| Attachment upload | inline in the send body | inline in the send body | `POST /uploads` (presigned R2) |
| Large-file link | — | — | `POST /downloads` (presigned, 5 GiB) |

**Total public routes:** Cloudflare **1** · EmailFlare **1** (+ health) · MailFlare **14**

### Admin API (EmailFlare only — session-cookie protected, `/api/*`)

| Area | Routes |
|---|---|
| Auth | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` |
| Domains | `GET /`, `GET /:id`, `POST /`, `GET /:id/dns`, `POST /:id/verify`, `DELETE /:id` |
| Templates | `GET /`, `GET /themes`, `GET /:idOrSlug`, `POST /`, `PUT /:id`, `DELETE /:id`, `POST /:id/preview` |
| Keys | `GET /`, `POST /`, `DELETE /:id` |
| Logs | `GET /api/logs`, `GET /api/logs/:id` |
| Stats | `GET /api/stats` |
| Layouts | `GET /api/layouts`, `POST /api/layouts/:id/preview` |
| Cloudflare link | `GET /api/cloudflare/status` |
| Seed | `POST /api/_seed` |

MailFlare has **no admin surface** — templates and accounts are managed through the same token-authenticated public API. Cloudflare's admin surface is the Cloudflare dashboard.

---

## 2. Auth

| | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Header | `Authorization: Bearer <CF_API_TOKEN>` | `Authorization: Bearer <eflive_… \| eftest_…>` | `Authorization: Bearer mf_live_…` |
| Credential scope | Full Cloudflare API token (account-wide) | Per-key, optionally domain-scoped (`scope !== 'global'` → allow-list) | Per-account, one active token |
| Storage at rest | Yours to protect | SHA-256 hash (`key_hash`) | SHA-256 hash + display prefix |
| Test vs live | Same token | `key_type = 'test' \| 'live'` (worker build still sends live; flag is audit-only) | No test mode |
| Admin auth | Cloudflare dashboard login | JWT session cookie (`jose`), login rate-limited | None |
| Bootstrap | Create token in dashboard | `POST /api/keys` from the UI | `POST /register` with SMTP credentials |

---

## 3. The send request, side by side

**Cloudflare (Workers binding)** — the whole thing:

```ts
await env.EMAIL.send({
  to: "user@example.com",
  from: "hi@yourdomain.com",
  subject: "Welcome",
  html: "<h1>Welcome!</h1>",
  text: "Welcome!",
});
```

**EmailFlare** — `POST /v1/send`:

```json
{
  "from": "hi@yourdomain.com",
  "fromName": "Acme",
  "to": ["user@example.com"],
  "replyTo": "support@yourdomain.com",
  "subject": "Welcome",
  "templateSlug": "welcome",
  "variables": { "name": "Rahul" },
  "themeId": "indigo"
}
```

**MailFlare** — `POST /send`:

```json
{
  "to": ["user@example.com", "team@example.com"],
  "cc": ["manager@example.com"],
  "bcc": ["archive@example.com"],
  "subject": "Welcome",
  "templateId": "welcome",
  "templateVersion": 3,
  "variables": { "name": "Rahul" },
  "attachments": [{ "key": "att/…/0", "filename": "r.pdf", "contentType": "application/pdf" }]
}
```

| Field | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| `to` | string or array, ≤ 50 | string or array, ≤ 50 | string or array, ≤ 50 combined |
| `from` | required | required (Zod `.email()`) | optional; must equal registered `from_address` |
| `fromName` / display name | via `from` object | ✅ `fromName` | ❌ |
| `cc` / `bcc` | ✅ | ❌ | ✅ (Bcc never emitted in headers) |
| `replyTo` | ✅ | ✅ | ❌ |
| `subject` | required | optional (falls back to template subject) | required |
| `html` / `text` | ✅ | ✅ | ✅ (≤ 32 KB each) |
| Template reference | ❌ | `templateId` **or** `templateSlug` | `templateId` + optional `templateVersion` |
| Variables | ❌ | `variables` (`{{word}}`) | `variables`, ≤ 64 KB, `{{esc}}` / `{{{raw}}}` |
| Theme switch | ❌ | ✅ `themeId` | ❌ |
| Attachments | ✅ inline, ≤ 5 MiB total | ❌ **not supported in `/v1/send`** | ✅ by R2 key (pre-uploaded) |
| Custom headers | ✅ (16 KB) | ❌ | ❌ |
| Validation | server-side, Cloudflare error codes | Zod schema → 400 with details | hand-rolled → typed error codes |

> Worth flagging: **EmailFlare's send schema has no attachment field at all.** Attachments are a
> Cloudflare Email Sending capability that EmailFlare does not expose.

---

## 4. The send response, side by side

| | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Success code | `200` | `200` | `202` |
| Semantics | Synchronous, per-recipient outcome | Synchronous, per-recipient outcome | Accepted for async delivery |
| Envelope | Cloudflare standard `{success, errors, messages, result}` | Bare `{ results: [...] }` | Bare `{ jobId, status }` |

**Cloudflare**

```json
{
  "success": true,
  "errors": [],
  "messages": [],
  "result": { "delivered": ["user@example.com"], "permanent_bounces": [], "queued": [] }
}
```

**EmailFlare**

```json
{ "results": [ { "to": "user@example.com", "cfId": "abc123" } ] }
```

Partial failure → same `200` with `{"to": "...", "error": "..."}` entries mixed in.
**All** recipients failing → `502` with the same body. Idempotent replay →
`{ "cached": true, "results": [ { "to": "...", "cfId": "..." } ] }`.

**MailFlare**

```json
{ "jobId": "uuid", "status": "queued" }
```

Terminal outcome is **not** in the response — it lands in the `jobs` row
(`queued → sending → sent | failed | dead`).

| Response trait | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Message ID returned | ✅ per recipient | ✅ `cfId` | ❌ (`jobId` only) |
| Bounce classification | ✅ `permanent_bounces` vs `queued` | ❌ collapsed to `error` string | ✅ `failed_recipients` on the job (best-effort) |
| Partial success signal | ✅ arrays | ⚠️ mixed array, still `200` | ✅ `failed_recipients[]`, job stays `sent` |
| Idempotent replay marker | ❌ | ✅ `cached: true` | ✅ `idempotent_replay: true` (via `Idempotency-Key`) |
| Knowing it actually sent | ✅ in the response | ✅ in the response | ✅ poll `GET /jobs/:id` for the outcome |

---

## 5. Error shapes

| | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Shape | `{success:false, errors:[{code, message}], result:null}` | `{ "error": "human string" }` | `{ "error": "CODE", "message": "detail" }` |
| Machine-readable code | ✅ numeric (`10101`) + dotted key | ❌ prose only | ✅ stable `SCREAMING_SNAKE` code |
| Validation detail | error list | Zod issues on `400` | `issues[]` on `422` for templates |
| 401 | `10101 … authentication.unauthorized` | `{"error":"Missing API key"}` / `Invalid or revoked API key` | `{"error":"UNAUTHORIZED", …}` |
| 403 | plan/domain errors | `{"error":"API key not authorized for this domain"}` | — |
| 404 | — | `{"error":"Template not found"}` | `{"error":"NOT_FOUND", …}` |
| 429 | account-level | `{"error":"Rate limit exceeded"}` | `{"error":"RATE_LIMITED", …}` (burst + daily quota) |
| 5xx | Cloudflare codes | `{"error":"Internal server error"}` | `INTERNAL` / `SMTP_AUTH_FAILED` (502) |

Two practical notes:

- **`X-RateLimit-*` headers**: the docs site advertises them, but the Workers build returns a bare
  `429 {"error":"Rate limit exceeded"}` with no headers (the Node build computes
  `limit/remaining/resetAt` internally but the Workers path uses the Rate Limiting binding). Don't
  build client backoff around those headers on the Workers deployment.
- **EmailFlare's `502` on all-failed** means a transport failure and a bad recipient produce the
  same status. You must read `results[].error` strings to tell them apart — and they're raw
  upstream messages, not codes.

---

## 6. Status-code semantics

| Situation | **Cloudflare** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Accepted, delivery pending | `200` with `queued[]` | n/a | `202` |
| Delivered | `200` `delivered[]` | `200` `results[].cfId` | (async) |
| Some recipients failed | `200`, split arrays | `200`, mixed array | n/a |
| All recipients failed | `200` with `permanent_bounces[]` | `502` | n/a |
| Bad input | `400` + code | `400` Zod | `400` / `413` / `422` |
| Duplicate request | n/a | `200` `cached:true` | `202` same `jobId`, no re-send |

---

## 7. Developer-experience scorecard

Scored for *building an app against it*, 1–5 (higher is better).

| Criterion | **CF Email Sending** | **EmailFlare** | **MailFlare** |
|---|---|---|---|
| Time to first email | 5 — one binding, 5 lines | 4 — one container, one POST | 2 — 6 bindings, migrations, register |
| Number of calls to send one email | 5 — 1 | 5 — 1 | 3 — 1 (3 with an attachment) |
| Local dev loop | 4 — `wrangler dev`, but DNS must be real | 5 — Docker + test mailbox + playground | 3 — `wrangler dev` + a real SMTP host |
| Type safety for the caller | 5 — typed binding | 4 — Zod-validated, no published SDK | 3 — documented JSON, no SDK |
| Error debuggability | 5 — numeric codes | 3 — prose strings | 4 — stable codes + `message` |
| Knowing whether it sent | 5 — in the response | 5 — in the response | 4 — async, but `GET /jobs/:id` returns the outcome |
| Templating ergonomics | 1 — none | 5 — 50 layouts, themes, preview, playground | 3 — versioned + validated + preview, but write your own HTML |
| Visibility / logs | 3 — dashboard analytics | 5 — logs UI + `GET /api/logs` | 3 — `GET /jobs` with filters, but no UI |
| Attachment ergonomics | 4 — inline in the body | 1 — unsupported | 3 — powerful, but client must base64 + 76-col wrap + presigned PUT |
| Multi-tenant support | 1 — not the model | 3 — scoped keys, single tenant per deploy | 5 — per-account tokens, scoped storage |
| Ops burden | 5 — none | 3 — one container + a CF token | 2 — D1 + KV + R2 + 2 queues + cron + secret |
| **Total (of 55)** | **43** | **43** | **35** |

---

## 8. Straight answer

**Easiest to develop against: Cloudflare Email Sending — if the binding fits your case.**
It is one config line and one typed call, no service to run, no schema, and the response tells you
what happened. Nothing else here can beat five lines of code.

**Easiest to build a *product* against: EmailFlare.**
The moment you need templates, a logs screen, per-customer keys, or a way to eyeball an email
before shipping it, EmailFlare's dashboard + playground + test mailbox saves you the week you'd
otherwise spend building them. Its API is a thin, pleasant single endpoint — but its errors are
prose, not codes, and it can't send attachments at all.

**MailFlare is the least "easy" and knowingly so.**
It trades DX for capability: async queue delivery with idempotency, R2-streamed multi-MB
attachments, 5 GiB download links, versioned+validated templates, multi-recipient To/Cc/Bcc, and
true multi-tenancy through your own SMTP relay. Since the first draft of this doc, the job-status
API (`GET /jobs/:id`, `GET /jobs`) and multi-recipient sends have shipped; the rough edges that
remain if DX matters to you:

| Rough edge | Fix |
|---|---|
| Client must hand-roll base64 + 76-col CRLF wrapping | Ship a tiny JS/Dart client that does the encode + presigned PUT in one call |
| No `replyTo` / `fromName` | Cheap additions that close the last header-shape gap with the other two |
| No SDK; JSON contract only | A typed client would lift type-safety and time-to-first-email |

### Pick by scenario

| You are… | Use |
|---|---|
| Adding "email the user" to a Worker | **Cloudflare Email Sending** binding |
| Sending from Node/Python/Go with no Worker | **Cloudflare REST API** |
| Building a SaaS that needs templates, logs, and a UI today | **EmailFlare** |
| Wanting to preview an email before sending it | **EmailFlare** (playground) |
| Sending attachments over ~1 MB, or GB-scale files | **MailFlare** |
| Relaying through a corporate/existing SMTP server | **MailFlare** |
| Serving many tenants, each with their own credentials | **MailFlare** |
| Needing durable retries and an audit trail | **MailFlare** |
