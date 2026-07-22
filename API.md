# MailFlare API Reference

REST API for registering SMTP identities, managing HTML templates, and sending emails
(with optional attachments) through your own SMTP server.

## Basics

| | |
|---|---|
| Base URL | `https://<your-worker>.workers.dev` |
| Content type | `application/json` (request & response) |
| Auth | `Authorization: Bearer mf_live_...` (except `/register`, `/token`) |
| Max request body | 256 KB |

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

### `GET /templates/:id` — latest version metadata

Auth required. **200** (HTML itself is not returned):

```json
{
  "id": "welcome", "version": 3, "size_bytes": 1284,
  "declared_vars": ["name"], "required_vars": ["name"], "created_at": 1753142400000
}
```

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

Auth required. One recipient per call.

The body comes from **either** a template (`templateId` + `variables`) **or** a
literal body (`text` and/or `html`) — never both. `text` sends `text/plain`,
`html` sends `text/html`.

```json
{
  "to": "user@example.com",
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
| `to` | yes | Single email address |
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

**202**:

```json
{ "jobId": "uuid", "status": "queued" }
```

Delivery is asynchronous. Transient SMTP failures retry up to 3 times; permanent
failures (5xx) do not retry. Job status lifecycle: `queued → sending → sent | failed | dead`.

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
PUT  /templates/welcome        → version 1
POST /send                     → { jobId, "queued" }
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
