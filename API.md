# MailFlare API Reference

REST API for registering SMTP identities, managing HTML templates, and sending emails
(with optional attachments) through your own SMTP server.

## Basics

| | |
|---|---|
| Base URL | `https://<your-worker>.workers.dev` |
| Content type | `application/json` (request & response) |
| Auth | `Authorization: Bearer mf_live_...` (except `/health`, `/register`, `/token`) |
| Max request body | 256 KB |

### Limits

| Scope | Limit |
|---|---|
| `POST /send` burst | 60 requests / minute per account |
| `POST /register`, `POST /token` burst | 10 requests / minute per client IP |
| Daily sends | 500 per account per UTC day (`accounts.daily_quota`) |

Exceeding any of these returns `429 RATE_LIMITED`; the quota message names the UTC reset time.
Burst limits are enforced per Cloudflare location and are deliberately approximate — the daily
quota is the exact one.

### `GET /health`

No auth. **200**: `{ "ok": true, "service": "mailflare", "ts": 1753142400000 }`

**Error envelope** (all non-2xx responses):

```json
{ "error": "ERROR_CODE", "message": "human readable detail" }
```

| Code | HTTP | Meaning |
|---|---|---|
| `BAD_REQUEST` | 400 | Malformed/missing field |
| `ATTACHMENT_NOT_BASE64` | 400 | Attachment is not canonical 76-col CRLF-wrapped base64 |
| `UNAUTHORIZED` | 401 | Missing/invalid token, or credentials don't match |
| `NOT_FOUND` | 404 | Route, template, or identity not found |
| `CONFLICT` | 409 | Identity already registered |
| `PAYLOAD_TOO_LARGE` | 413 | Body, variables, or attachments over limit |
| `VALIDATION_FAILED` | 422 | Template failed validation (`issues[]` included) |
| `RATE_LIMITED` | 429 | Too many requests |
| `INTERNAL` | 500 | Unexpected server error |
| `SMTP_AUTH_FAILED` | 502 | Upstream SMTP rejected credentials |

---

## Accounts

SMTP credentials are the root secret. The API token is derived from them, shown **once**,
and revocable by re-issuing.

### `POST /register` — register an SMTP identity

No auth. Body:

```json
{
  "smtp_host": "smtp.gmail.com",
  "smtp_port": 587,
  "smtp_secure": "starttls",
  "smtp_username": "me@gmail.com",
  "smtp_password": "app-password",
  "from_address": "me@gmail.com"
}
```

| Field | Type | Rules |
|---|---|---|
| `smtp_port` | number | `587` or `465` only |
| `smtp_secure` | string | `"starttls"` (port 587) or `"tls"` (port 465) — must pair |
| `from_address` | string | Single valid email; pinned for all sends |

**201**:

```json
{ "account_id": "uuid", "token": "mf_live_..." }
```

Store the token — it is never shown again. **409** if `(smtp_host, smtp_username)` already registered.

### `POST /token` — re-issue token

No auth for forgot-token; token required for password change. Body: same as `/register`.

- **Forgot token**: send current credentials → old token invalidated, new one returned.
- **Password changed**: send *new* credentials **plus** `Authorization: Bearer <old token>`.

**200**: `{ "account_id": "uuid", "token": "mf_live_..." }`

### `DELETE /account` — delete everything

Auth required **and** body: same as `/register` (credentials must match). Deletes the
account, all templates, and all job history.

**200**: `{ "deleted": true }`

---

## Templates

Token syntax: `{{name}}` renders HTML-escaped, `{{{name}}}` renders raw. Names:
`[A-Za-z0-9_]`. Unknown variables render as empty string. Full authoring guide:
[TEMPLATES.md](TEMPLATES.md).

### `PUT /templates/:id` — create a new version

Auth required. `:id`: 1–128 chars of `[A-Za-z0-9._-]`. Versions are immutable;
every PUT creates version `n+1`. Body:

```json
{
  "html": "<h1>Hi {{name}}</h1><a href=\"{{downloadUrl}}\">Download</a>",
  "required_vars": ["name"]
}
```

**201**:

```json
{ "id": "welcome", "version": 3, "declared_vars": ["name", "downloadUrl"], "warnings": [] }
```

**422** `VALIDATION_FAILED` with `issues: [{ code, severity, detail? }]`:

| Code | Severity |
|---|---|
| `EMPTY_TEMPLATE` | error |
| `TEMPLATE_TOO_LARGE` (> 100 KB) | error |
| `UNCLOSED_TOKEN` | error |
| `INVALID_VARIABLE_NAME` | error |
| `NESTED_TOKEN` (`{{{{...}}}}`) | error |
| `MISSING_REQUIRED_VARIABLE` | error |
| `DUPLICATE_VARIABLE` | warning |
| `NO_VARIABLES` | warning |

### `GET /templates` — list your templates

Auth required. Returns the **latest version of each template**, ordered by id.

| Query param | Default | Notes |
|---|---|---|
| `limit` | 50 | Integer 1–200; outside that range → `400` |
| `cursor` | — | Last `id` of the previous page (keyset pagination) |

**200**:

```json
{
  "templates": [
    { "id": "invoice", "version": 1, "size_bytes": 23,
      "declared_vars": ["amount"], "required_vars": [], "created_at": 1753142400000 },
    { "id": "welcome", "version": 2, "size_bytes": 32,
      "declared_vars": ["name"], "required_vars": ["name"], "created_at": 1753142400001 }
  ],
  "next_cursor": null
}
```

`next_cursor` is `null` on the last page; otherwise pass it back as `?cursor=`.

### `GET /templates/:id` — version metadata

Auth required.

| Query param | Notes |
|---|---|
| `version` | Positive integer; defaults to the latest version |
| `include` | `html` adds the template source to the response |

**200**:

```json
{
  "id": "welcome", "version": 3, "size_bytes": 1284,
  "declared_vars": ["name"], "required_vars": ["name"], "created_at": 1753142400000
}
```

With `?include=html&version=1` the response also carries `"html": "<h1>Hi {{name}}</h1>"`, so a
client can fetch → edit → `PUT` a template it no longer holds the source for.

### `POST /templates/:id/preview` — render without sending

Auth required. Renders the template with the supplied variables and returns the HTML — nothing is
queued and no email is sent.

```json
{ "variables": { "name": "Rahul" }, "version": 1 }
```

| Field | Required | Notes |
|---|---|---|
| `variables` | no | Same shape as `/send`; unknown names render as `""` |
| `version` | no | Positive integer; defaults to the latest version |

**200**:

```json
{
  "id": "welcome",
  "version": 2,
  "html": "<h1>Hello &lt;b&gt;Rahul&lt;/b&gt;</h1>",
  "missing_vars": []
}
```

`missing_vars` lists the template's declared `required_vars` that were absent or empty in the
request — use it to catch "Hi ," emails before queueing them. Escaping is identical to a real send:
`{{name}}` is HTML-escaped, `{{{name}}}` is raw.

### `DELETE /templates/:id` — delete all versions

Auth required. **200**: `{ "deleted": true }`

---

## Attachments

Two-step: request presigned URLs, upload directly to storage, then reference the keys
in `/send`.

**Client-side encoding contract (mandatory):**

1. Base64-encode the file **on the client**.
2. Wrap at **76 characters per line, CRLF (`\r\n`) line endings** (RFC 2045).
3. `PUT` the result to `uploadUrl` with header `Content-Type: text/plain`.

Raw binary or unwrapped base64 is rejected at `/send` with `ATTACHMENT_NOT_BASE64`.

| Limit | Value |
|---|---|
| Max attachments per email | 10 |
| Max combined size (base64) | 7 MB |
| Upload URL validity | 15 minutes |
| Unused uploads auto-expire | ~2 days |

### `POST /uploads` — get presigned upload URLs

Auth required. `size` = byte length of the **wrapped base64** text. Body:

```json
{ "attachments": [ { "filename": "report.pdf", "contentType": "application/pdf", "size": 183500 } ] }
```

**201**:

```json
{
  "uploadId": "uuid",
  "storedContentType": "text/plain",
  "uploads": [
    { "key": "att/<accountId>/<uploadId>/0",
      "filename": "report.pdf",
      "contentType": "application/pdf",
      "uploadUrl": "https://...r2.cloudflarestorage.com/...&X-Amz-Signature=..." }
  ]
}
```

`filename` / `contentType`: printable ASCII, no `"` or `\`, max 255 chars.

### `POST /downloads` — host a large file and get a link

Auth required. For files too big to attach (> 7 MB base64). Upload the **raw**
file — no base64, no wrapping — then put `downloadUrl` in the email.

```json
{ "filename": "large-file.mp4", "contentType": "video/mp4", "size": 28071083 }
```

**201**:

```json
{
  "key": "dl/<accountId>/<uuid>/large-file.mp4",
  "filename": "large-file.mp4",
  "contentType": "video/mp4",
  "uploadUrl": "https://...",
  "downloadUrl": "https://...",
  "uploadExpiresIn": 900,
  "downloadExpiresIn": 604800
}
```

`PUT` the raw bytes to `uploadUrl` with the matching `Content-Type`, then pass
`downloadUrl` to `/send`.

| Limit | Value |
|---|---|
| Max file size | 5 GiB |
| Upload URL validity | 15 minutes |
| Download link validity | 7 days (SigV4 maximum) |

Stored under the `dl/` prefix, so the 2-day `att/` expiry rule does not apply.

---

## Sending

### `POST /send` — queue an email

Auth required. One email, delivered to one or many recipients across `to`/`cc`/`bcc`.

The body comes from **either** a template (`templateId` + `variables`) **or** a
literal body (`text` and/or `html`) — never both. `text` sends `text/plain`,
`html` sends `text/html`.

```json
{
  "to": ["user@example.com", "team@example.com"],
  "cc": ["manager@example.com"],
  "bcc": ["archive@example.com"],
  "subject": "Welcome!",
  "templateId": "welcome",
  "templateVersion": 3,
  "variables": { "name": "Rahul" },
  "attachments": [
    { "key": "att/<accountId>/<uploadId>/0",
      "filename": "report.pdf",
      "contentType": "application/pdf" }
  ],
  "downloadUrl": "https://files.example.com/big.zip"
}
```

| Field | Required | Notes |
|---|---|---|
| `to` | yes | One address (string) **or** an array; ≥ 1 required |
| `cc` | no | Array of visible carbon-copy addresses |
| `bcc` | no | Array of blind-copy addresses — delivered but **never shown in any header** |
| `subject` | yes | No control characters; UTF-8 OK |
| `templateId` | one of | Must belong to your account; excludes `text`/`html` |
| `text` | one of | Literal plain-text body, ≤ 32 KB; excludes `templateId` |
| `html` | one of | Literal HTML body, ≤ 32 KB; excludes `templateId` |
| `templateVersion` | no | Defaults to latest |
| `from` | no | If present, must equal registered `from_address` |
| `variables` | no | `Record<string, string>`, ≤ 64 KB serialized (templates only) |
| `attachments` | no | Keys from `/uploads`; already uploaded; validated on this call |
| `downloadUrl` | no | Injected into the template as `{{downloadUrl}}` |

Delivery mode is inferred: `attachments` present → MIME multipart with embedded files;
else `downloadUrl` present → plain HTML with the link variable; else plain HTML.

**Recipients.** `to` + `cc` + `bcc` combined must be ≤ **50** unique addresses (your SMTP
provider's own limit is usually lower). Every address is syntax- and injection-checked; a CR/LF in
any recipient is rejected. `to`/`cc` appear in the message headers; `bcc` recipients receive the
mail but are never written into a header. An address that appears in more than one list is
delivered once.

**Partial delivery is best-effort.** If the SMTP server accepts at least one recipient, the message
is sent and the job is `sent`; any addresses the server refused are recorded in the job's
`failed_recipients`. The job is only `failed` when **every** recipient is rejected.

**202**:

```json
{ "jobId": "uuid", "status": "queued" }
```

Delivery is asynchronous — poll `GET /jobs/:id` for the outcome (including `failed_recipients`).
Transient SMTP failures retry up to 3 times; permanent failures (5xx) do not retry. Job status
lifecycle: `queued → sending → sent | failed | dead`.

#### `Idempotency-Key` header (optional)

Send a unique key (≤ 255 chars, no control characters) to make retries safe. If a job already
exists for that key on your account, the original job is returned with **200** and no second email
is queued:

```json
{ "jobId": "uuid", "status": "sent", "idempotent_replay": true }
```

Two concurrent requests with the same key resolve to one job — the loser of the race reads back
the winner. Keys are scoped per account and retained for the life of the job row (120 days).

---

## Jobs

Delivery is asynchronous, so these endpoints are how you learn what happened.

### `GET /jobs/:id` — one job

Auth required. **200**:

```json
{
  "jobId": "uuid", "status": "sent", "attempts": 1,
  "to": ["user@example.com", "team@example.com"], "cc": ["manager@example.com"], "bcc": [],
  "from": "me@gmail.com", "subject": "Welcome!",
  "flow": "plain", "template_id": "welcome", "template_ver": 3,
  "last_smtp_code": 250, "last_error": null, "failed_recipients": null,
  "idempotency_key": null,
  "created_at": 1753142400000, "sent_at": 1753142401200, "expires_at": 1763510400000
}
```

`to`/`cc`/`bcc` are always arrays. `failed_recipients` is `null` unless the server refused some
addresses, in which case it is `[{ "addr": "...", "code": 550, "text": "..." }]`. A job belonging
to another account returns **404** (never 403), so ids are not enumerable.

### `GET /jobs` — history, newest first

Auth required.

| Query param | Notes |
|---|---|
| `status` | `queued` \| `sending` \| `sent` \| `failed` \| `dead` |
| `to` | Match a recipient in the To list |
| `search` | Substring of To recipients **or** subject (`%`/`_` are treated literally) |
| `from`, `until` | Epoch ms or ISO-8601, filtering on `created_at` |
| `limit` | Integer 1–200, default 50 |
| `cursor` | `next_cursor` from the previous page |

**200**:

```json
{ "jobs": [ /* same shape as GET /jobs/:id */ ], "next_cursor": "1753142400000.uuid" }
```

Pagination is keyset-based on `(created_at, id)`, so pages never skip or repeat rows when new
jobs are queued mid-scan. `next_cursor` is `null` on the last page.

---

## Data lifecycle

| Data | Retention |
|---|---|
| Job records | 120 days |
| Inline attachments | Deleted immediately after successful send |
| Uploads never referenced by `/send` | ~2 days |
| Templates, accounts | Until deleted by you |

## Typical flows

**Simple templated email**

```
PUT  /templates/welcome              → version 1
POST /templates/welcome/preview      → check the rendered HTML + missing_vars
POST /send                           → { jobId, "queued" }
GET  /jobs/{jobId}                   → { status: "sent", last_smtp_code: 250 }
```

**Edit an existing template**

```
GET  /templates/welcome?include=html → current source
PUT  /templates/welcome              → version n+1 (previous versions stay addressable)
```

**Email with attachment**

```
POST /uploads                  → presigned uploadUrl + key
PUT  <uploadUrl>               (wrapped base64, Content-Type: text/plain)
POST /send  { attachments:[{key,...}] }
```

**Large file via download link**

```
POST /downloads                → uploadUrl + downloadUrl
PUT  <uploadUrl>               (raw bytes, real Content-Type)
POST /send  { downloadUrl }    → template renders {{downloadUrl}},
                                 or put the URL in your own text/html body
```

**No template at all**

```
POST /send  { to, subject, text: "plain text body" }
POST /send  { to, subject, html: "<p>html body</p>", attachments: [...] }
```

**One message to many recipients**

```
POST /send  { to: ["a@x.com","b@x.com"], cc: ["c@x.com"], bcc: ["d@x.com"], subject, text }
GET  /jobs/{jobId}   → { status: "sent", failed_recipients: null }
                       (or [{addr,code}] if the server refused some addresses)
```
