# Template Layer: MailFlare vs EmailFlare

A file-level comparison of MailFlare's [`src/routes/templates.ts`](../src/routes/templates.ts) +
[`src/template-engine.ts`](../src/template-engine.ts) against EmailFlare's
[`services/backend/src/routes/templates.ts`](https://github.com/0xdps/emailflare/blob/trunk/services/backend/src/routes/templates.ts).

Short version: **ours is stricter, theirs is friendlier.** Ours had correctness properties theirs
lacks (versioning, tenant scoping, escaping, validation) but was missing the three routes that make
a template layer usable. Those three are now implemented — see §7.

---

## 1. Route inventory

| Route | **MailFlare** | **EmailFlare** |
|---|---|---|
| List | `GET /templates` ✅ *(added)* | `GET /` with `?domainId=` filter |
| Read one | `GET /templates/:id` (`?version=`, `?include=html`) | `GET /:idOrSlug` (full row) |
| Create | `PUT /templates/:id` → version 1 | `POST /` (server-generated id + slug) |
| Update | `PUT /templates/:id` → version *n+1* | `PUT /:id` (in-place overwrite) |
| Delete | `DELETE /templates/:id` (all versions) | `DELETE /:id` |
| Preview | `POST /templates/:id/preview` ✅ *(added)* | `POST /:id/preview` |
| Themes | — | `GET /themes` |

---

## 2. Storage model

| | **MailFlare** | **EmailFlare** |
|---|---|---|
| Primary key | `(account_id, id, version)` | `id` (nanoid), unique `slug` |
| Identity | caller-supplied `[A-Za-z0-9._-]{1,128}` | `name` → auto-slug (`toSlug`), collision → `-{nanoid(4)}` |
| Body fields | `html` | `html_body`, `text_body`, `layout` |
| Subject | ❌ per-send only | ✅ stored, variable-substituted |
| Metadata | `size_bytes`, `declared_vars`, `required_vars`, `created_at` | `name`, `domain_id`, `is_system`, `created_at`, `updated_at` |
| System templates | — | `is_system` rows are 403-protected from update/delete |
| Cache | KV `tmpl:{acct}:{id}:{ver}` + `:latest` pointer | none |

---

## 3. Versioning

| | **MailFlare** | **EmailFlare** |
|---|---|---|
| Model | Immutable. `MAX(version)+1` on every PUT | Mutable. `UPDATE … SET … updated_at` |
| History | Every version retained and addressable | None — the previous body is gone |
| Send pinning | `templateVersion` on `/send`; id+version travel together on the job | n/a — sends always get "whatever is current" |
| Rollback | Possible (`?version=n` → PUT it back) | Impossible |
| Audit | You can prove what HTML a given job rendered | You cannot |

Immutability is also what makes the KV cache safe: a versioned key can never go stale, so there's
no invalidation problem to get wrong (PLAN.md I2).

---

## 4. Validation & escaping — the substantive difference

| | **MailFlare** | **EmailFlare** |
|---|---|---|
| Upload validation | `validateTemplate()` — 8 codes, errors block the write with `422 + issues[]` | none |
| Unclosed `{{` | `UNCLOSED_TOKEN` → rejected | ships to production |
| Nested `{{{{ }}}}` | `NESTED_TOKEN` → rejected | ships |
| Size cap | 100 KB → `TEMPLATE_TOO_LARGE` | unbounded |
| Required vars | `required_vars` checked against the body at upload | n/a |
| **Variable rendering** | `{{v}}` **HTML-escaped**; `{{{v}}}` raw opt-out | raw `String.replace` — no escaping |
| Unknown variable | renders `''` (now surfaced by `missing_vars` in preview) | leaves `{{key}}` visible |

Theirs:

```js
template.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`)
```

A `name` variable containing `<img src=x onerror=…>` lands in the email verbatim. Ours escapes by
default and requires the author to write `{{{name}}}` to opt out — the safe default is the short one.

Their one advantage here: leaving `{{key}}` visible for an unknown variable is louder than our
silent empty string. We keep the empty-string render (changing it would break existing sends) but
now report it — see `missing_vars` below.

---

## 5. Multi-tenancy

| | **MailFlare** | **EmailFlare** |
|---|---|---|
| Query scoping | every statement carries `WHERE account_id = ?` | none — single-tenant deployment |
| Cache scoping | `tmpl:{accountId}:…` | n/a |
| Ownership on send | `/send` re-resolves the template under the caller's account | n/a |
| Cross-tenant read | returns `404 NOT_FOUND`, never another tenant's row | n/a |

Not a flaw in theirs — one deployment serves one organization by design. It just means their route
file is not reusable as a multi-tenant API.

---

## 6. What we adopt, what we don't

| Their idea | Verdict |
|---|---|
| `GET /` list route | ✅ **adopted** — you could not discover your own templates |
| `POST /:id/preview` | ✅ **adopted** — render engine was already in-process |
| Return the body on read | ✅ **adopted** as opt-in `?include=html` |
| Stored `subject` with variables | ⏸ deferred — needs a schema migration |
| `text_body` → `multipart/alternative` | ⏸ deferred — same migration |
| `layout` + `themes` + 50 React Email designs | ❌ out of scope — MailFlare ships no design system |
| Human `name` + auto-`slug` | ❌ our caller-supplied id already serves this |
| In-place `PUT` overwrite | ❌ **rejected** — destroys history and auditability |
| Slug-collision behavior | ❌ **rejected** — `POST` silently renames, `PUT` 409s; inconsistent |
| Raw variable substitution | ❌ **rejected** — HTML-injection path |

---

## 7. What changed in this repo

| Route | Behavior |
|---|---|
| `GET /templates` | Latest version of each template, keyset-paginated: `?limit=` (1–200, default 50), `?cursor=` (last id of the previous page). Returns `{ templates: [...], next_cursor }`. |
| `POST /templates/:id/preview` | Body `{ variables?, version? }` → `{ id, version, html, missing_vars }`. Resolves the version first so it always reads the immutable versioned key, never the mutable `:latest` pointer. `missing_vars` lists declared `required_vars` that were absent or empty — the fix for silently shipping "Hi ,". |
| `GET /templates/:id` | Now accepts `?version=n` to pin and `?include=html` to return the source. The default response is unchanged, so nothing existing breaks. |

Supporting change: the KV-then-D1 read path and version resolution moved out of `src/index.ts` into
[`src/lib/template-store.ts`](../src/lib/template-store.ts) (`loadTemplateHtml`, `resolveVersion`,
`kvKey`), so the API routes, `/send`, and the queue consumer now share one implementation instead of
three copies.

Still deferred: stored subject, `text_body`, a version-listing route, and a strict render mode that
errors instead of substituting `''`.
