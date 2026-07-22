# MailFlare Template Builder Guide

Everything you need to author, validate, version, and ship HTML email templates.
For endpoint details (auth, request/response), see [API.md](API.md).

## 1. What a template is

A template is a single HTML document with **tokens** that get replaced per email at
send time. There is no logic — no loops, no conditionals, no filters, no includes.
If you need "if premium user show X", make two templates.

```html
<h1>Hello {{name}}!</h1>
<p>Your order {{order_id}} has shipped.</p>
{{{footer_html}}}
```

| | |
|---|---|
| Max size | 100 KB (UTF-8 bytes) |
| Encoding | UTF-8 — emoji and any language work |
| Applies to | HTML **body only** — the subject line is *not* templated |
| Text alternative | Not supported; emails are HTML-only |

## 2. Token syntax

| Syntax | Output | Use for |
|---|---|---|
| `{{name}}` | Value, **HTML-escaped** | Everything by default — names, emails, any user data |
| `{{{name}}}` | Value, **raw / unescaped** | Trusted HTML fragments you control (a footer block, a styled button) |

**Rules:**

- Variable names: letters, digits, underscore only (`\w`). `{{first_name}}` ✔, `{{first-name}}` ✘, `{{user.name}}` ✘.
- Whitespace inside braces is fine: `{{ name }}` ≡ `{{name}}`.
- Same variable may appear any number of times.
- A **missing variable renders as an empty string** — silently. `Hi {{name},` becomes
  `Hi ,` if `name` isn't sent. Guard against this with `required_vars` (§4).

**Escaping** (`{{name}}`): `&` `<` `>` `"` `'` become HTML entities. A value of
`<script>` renders as visible text, not markup.

**Security:** never put user-supplied or external data through `{{{triple}}}`. Raw
tokens are for HTML *you* wrote. Escaped `{{double}}` is always the safe default.

## 3. Sharp edges — read before you build

1. **No literal `{{` or `}}` anywhere.** The validator rejects any brace pair that
   isn't a valid token (`UNCLOSED_TOKEN`). This includes CSS or JS inside the
   template — e.g. minified CSS emitting `}}` back-to-back, or JS template syntax.
   Email clients strip `<script>` anyway; if CSS closing braces collide, add
   whitespace between them (`} }`).
2. **No 4+ consecutive braces.** `{{{{name}}}}` (or any `{{{{` / `}}}}` sequence,
   even in CSS) fails with `NESTED_TOKEN`.
3. **Token-like garbage fails.** `{{user.name}}`, `{{first name}}`, `{{a-b}}` →
   `INVALID_VARIABLE_NAME`. Only `\w` names are tokens.
4. **`downloadUrl` is reserved in the link flow.** When a send includes a
   `downloadUrl`, the system injects it as the `{{downloadUrl}}` variable —
   **overwriting** any caller-supplied variable of the same name. Design link-flow
   templates around it:

   ```html
   <a href="{{downloadUrl}}">Download your file</a>
   ```

5. **Values are plain strings.** No numbers, arrays, or objects — the sender
   formats (`"total": "₹1,499.00"`), the template only places.

## 4. Declaring required variables

When uploading, list variables that must exist in the HTML:

```json
{ "html": "<h1>Hi {{name}}</h1>", "required_vars": ["name"] }
```

If a listed name is missing from the template, the upload fails
(`MISSING_REQUIRED_VARIABLE`). This protects you from typos — `{{nmae}}` in the HTML
would otherwise upload fine and render blank forever.

> Note: `required_vars` is checked at **upload time** (template contains the token),
> not at send time. A send that omits the variable still goes out with an empty
> string. Coordinate with the sending side on which variables every send must include.

## 5. Validation reference

Uploads run all checks and return every issue at once. `error` blocks the upload;
`warning` doesn't.

| Code | Severity | Trigger | Fix |
|---|---|---|---|
| `EMPTY_TEMPLATE` | error | Empty `html` | Provide content |
| `TEMPLATE_TOO_LARGE` | error | > 100 KB | Trim; move images to hosted URLs |
| `UNCLOSED_TOKEN` | error | Stray `{{` or `}}` | Close the token or remove literal braces |
| `INVALID_VARIABLE_NAME` | error | Non-`\w` chars in a token | Rename: `[A-Za-z0-9_]` only |
| `NESTED_TOKEN` | error | `{{{{` or `}}}}` | Un-nest; max 3 braces (raw token) |
| `MISSING_REQUIRED_VARIABLE` | error | `required_vars` name absent (`detail` = which) | Add the token or drop the declaration |
| `DUPLICATE_VARIABLE` | warning | Same variable used 2+ times | Informational — reuse is fine |
| `NO_VARIABLES` | warning | Zero tokens | Fine for fully static emails |

Failed upload → HTTP 422:

```json
{ "error": "VALIDATION_FAILED", "message": "template failed validation",
  "issues": [ { "code": "UNCLOSED_TOKEN", "severity": "error" } ] }
```

## 6. Naming & versioning

- **Template id**: you choose it — 1–128 chars of `A-Z a-z 0-9 . _ -`. Pick stable,
  descriptive ids: `welcome`, `order-shipped`, `password-reset`.
- **Every upload to the same id creates a new version** (1, 2, 3…). Versions are
  immutable — you can never edit or overwrite one.
- Sends use the **latest version by default**; a send may pin `templateVersion` for
  reproducibility.
- `DELETE /templates/:id` removes **all** versions. There is no single-version delete
  and no rollback — to "roll back", re-upload the old HTML as a new version.

## 7. Workflow

```
1. Author HTML locally (see §8 for email-client constraints)
2. PUT /templates/<id>        { html, required_vars }
     ├─ 422 → fix issues[], re-upload
     └─ 201 → note "version", check "warnings", verify "declared_vars"
              matches exactly what you expect (typos show up here)
3. POST /send to yourself with real-shaped variables
4. Eyeball in real clients (Gmail, Outlook, iOS Mail at minimum)
5. Hand off: template id + version + variable list (name → meaning → example)
```

The `declared_vars` array in the upload response is your contract with the sending
side — publish it with the template.

## 8. HTML that survives email clients

Email rendering is ~2005-era. The engine doesn't enforce these, but clients will:

- **Layout with `<table>`**, not flexbox/grid. Single column, max width ~600 px.
- **Inline all CSS** (`style="..."`). `<style>` blocks are stripped by some clients;
  external stylesheets almost always.
- **No JavaScript, no forms, no video** — stripped nearly everywhere.
- **Images**: absolute `https://` URLs, always with `alt` text; many clients block
  images until the user opts in.
- **Fonts**: stick to system stacks (`Arial, Helvetica, sans-serif`); web fonts are
  unreliable.
- Keep critical content as text, not baked into images.

## 9. Worked example

```html
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"
       style="max-width:600px;margin:0 auto;font-family:Arial,Helvetica,sans-serif;color:#222;">
  <tr><td style="padding:24px;">
    <h1 style="margin:0 0 16px;font-size:22px;">Hi {{name}},</h1>
    <p style="margin:0 0 16px;line-height:1.5;">
      Your report for {{period}} is ready.
    </p>
    <p style="margin:0 0 24px;">
      <a href="{{downloadUrl}}"
         style="background:#1a73e8;color:#fff;text-decoration:none;
                padding:12px 24px;border-radius:4px;display:inline-block;">
        Download report
      </a>
    </p>
    {{{footer_html}}}
  </td></tr>
</table>
```

Upload:

```json
{ "html": "<!-- above -->", "required_vars": ["name", "period"] }
```

Send (link flow — `downloadUrl` injected automatically):

```json
{
  "to": "user@example.com",
  "subject": "Your report is ready",
  "templateId": "report-ready",
  "variables": { "name": "Rahul", "period": "June 2026",
                 "footer_html": "<p style=\"color:#888;font-size:12px;\">Sent by MailFlare</p>" },
  "downloadUrl": "https://files.example.com/report-june.pdf"
}
```

Renders: `name`/`period` escaped, `footer_html` raw (it's HTML we authored),
`downloadUrl` filled by the system.
