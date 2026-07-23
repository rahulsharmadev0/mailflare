# MailFlare

Producer–consumer email delivery on Cloudflare Workers. The client does the heavy
lifting (base64 encoding); the Worker only orchestrates: accept → store payload in R2 →
enqueue a reference → stream to SMTP.

Docs: **API.md** — API reference (endpoints, request/response shapes, limits) ·
**TEMPLATES.md** — complete guide for template builders ·
**PLAN.md** — full architecture, design review, and open decisions ·
**docs/** — comparisons with [EmailFlare](docs/emailflare-vs-mailflare.md),
[Cloudflare Email Sending](docs/cloudflare-email-sending-vs-mailflare.md),
[routes & DX](docs/routes-responses-and-dx.md), and
[template layers](docs/templates-comparison.md).

## Stack

| Piece       | Role                                                       |
| ----------- | ---------------------------------------------------------- |
| Worker      | API (fetch) + queue consumer + cleanup cron                |
| D1 (`DB`)   | Source of truth: accounts, jobs, template metadata         |
| KV          | Read-through cache for compiled templates (versioned keys) |
| R2          | Attachment + download-file storage                         |
| Queue       | Job queue (references only — 128 KB message cap)           |
| Rate limits | Burst protection per account + per IP (config-only binding) |
| `connect()` | SMTP over 587/STARTTLS or 465/TLS (port 25 is blocked)     |

## First-time provisioning

Run under your own Cloudflare account (requires `wrangler login`). Copy the printed
IDs into `wrangler.jsonc`.

```sh
npm install

# D1
npx wrangler d1 create mailflare
#   → paste database_id into wrangler.jsonc

# KV
npx wrangler kv namespace create TEMPLATES_KV
#   → paste id into wrangler.jsonc

# R2
npx wrangler r2 bucket create mailflare-attachments
# Lifecycle rule: auto-expire orphaned uploads (presigned PUTs that never reach
# /send). Uploads are keyed att/{accountId}/{uploadId}/{i} — the prefix MUST
# match, or orphans accumulate forever. Sent attachments are deleted by the
# consumer; expired job leftovers by the cleanup cron.
npx wrangler r2 bucket lifecycle add mailflare-attachments expire-orphan-uploads "att/" --expire-days 2 --force

# Queues (main + dead-letter)
npx wrangler queues create mailflare-send
npx wrangler queues create mailflare-dlq

# Rate limiting needs no provisioning — the `ratelimits` bindings in
# wrangler.jsonc are config only. The durable daily cap lives in D1
# (accounts.daily_quota, default 500).

# Secret: 32-byte AES key for encrypting stored SMTP passwords
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY

# Schema
npm run db:migrate:remote
```

## Develop

```sh
cp .dev.vars.example .dev.vars   # fill ENCRYPTION_KEY
npm run cf-typegen               # generate worker-configuration.d.ts
npm run db:migrate:local
npm run dev
```

## Deploy

```sh
npm run typecheck && npm run deploy
```
