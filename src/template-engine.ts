// template-engine.ts
// Zero dependencies. Parse once per batch, render N times.
//
// Corrections vs. draft:
//  - {{var}}  => HTML-escaped by default (prevents injection into email HTML)
//  - {{{var}}} => raw (explicit opt-out for trusted HTML)
//  - validate() enforces V1..V8 as a separate scan (the happy-path regex alone
//    cannot detect unclosed/nested tokens)

// ── Token Types (discriminated union) ──
type Token =
  | { type: 'static'; text: string }
  | { type: 'variable'; name: string; raw: boolean };

interface ParsedTemplate {
  tokens: Token[];
  tokenCount: number;
  vars: string[]; // unique variable names, in first-seen order
}

// Combined scanner: raw (triple-brace) alternative first so it wins over the
// escaped (double-brace) match at the same position.
const TOKEN_PATTERN = /\{\{\{\s*(\w+)\s*}}}|\{\{\s*(\w+)\s*}}/g;

function escapeHtml(s: string): string {
  // Order matters: & first.
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Parse: runs ONCE per batch ──
function parseTemplate(rawHtml: string): ParsedTemplate {
  const tokens: Token[] = [];
  const seen = new Set<string>();
  const vars: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  TOKEN_PATTERN.lastIndex = 0;
  while ((match = TOKEN_PATTERN.exec(rawHtml)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'static', text: rawHtml.substring(lastIndex, match.index) });
    }
    const raw = match[1] !== undefined;
    const name = (match[1] ?? match[2]) as string;
    tokens.push({ type: 'variable', name, raw });
    if (!seen.has(name)) {
      seen.add(name);
      vars.push(name);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < rawHtml.length) {
    tokens.push({ type: 'static', text: rawHtml.substring(lastIndex) });
  }

  return { tokens, tokenCount: tokens.length, vars };
}

// ── Render: runs per email (O(n), zero regex) ──
function renderTemplate(parsed: ParsedTemplate, variables: Record<string, string>): string {
  const parts: string[] = new Array(parsed.tokenCount);
  let i = 0;
  for (const token of parsed.tokens) {
    if (token.type === 'static') {
      parts[i++] = token.text;
    } else {
      const val = variables[token.name] ?? '';
      parts[i++] = token.raw ? val : escapeHtml(val);
    }
  }
  return parts.join('');
}

// ── Validate (V1..V8) — run at template upload time ──
type ValidationCode =
  | 'EMPTY_TEMPLATE' | 'TEMPLATE_TOO_LARGE' | 'UNCLOSED_TOKEN' | 'INVALID_VARIABLE_NAME'
  | 'DUPLICATE_VARIABLE' | 'NO_VARIABLES' | 'MISSING_REQUIRED_VARIABLE' | 'NESTED_TOKEN';

interface ValidationIssue { code: ValidationCode; severity: 'error' | 'warning'; detail?: string }

const MAX_TEMPLATE_BYTES = 100 * 1024; // V2

function validateTemplate(html: string, requiredVars: string[] = []): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (html.length === 0) {
    issues.push({ code: 'EMPTY_TEMPLATE', severity: 'error' }); // V1
    return issues;
  }
  if (new TextEncoder().encode(html).length > MAX_TEMPLATE_BYTES) {
    issues.push({ code: 'TEMPLATE_TOO_LARGE', severity: 'error' }); // V2
  }

  // V8: nested tokens like {{{{name}}}} (4+ braces) — flag before other checks.
  if (/\{\{\{\{|}}}}/.test(html)) {
    issues.push({ code: 'NESTED_TOKEN', severity: 'error' });
  }

  // V3: every {{ must have a matching }}. Strip valid tokens, then look for
  // orphan braces.
  const stripped = html.replace(TOKEN_PATTERN, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    issues.push({ code: 'UNCLOSED_TOKEN', severity: 'error' });
  }

  // V4: token-like sequences with invalid names (non \w between braces).
  // Scan the STRIPPED text: valid raw tokens ({{{name}}}) contain a brace that
  // this pattern would otherwise false-flag as an invalid name char.
  if (/\{\{\s*[^}]*[^\w\s}][^}]*}}/.test(stripped)) {
    issues.push({ code: 'INVALID_VARIABLE_NAME', severity: 'error' });
  }

  const parsed = parseTemplate(html);

  // V6: at least one variable (warning).
  if (parsed.vars.length === 0) {
    issues.push({ code: 'NO_VARIABLES', severity: 'warning' });
  }

  // V5: duplicate variable usage (warning) — parsed.vars is deduped, so compare
  // against raw token count of variable tokens.
  const varTokenCount = parsed.tokens.filter((t) => t.type === 'variable').length;
  if (varTokenCount > parsed.vars.length) {
    issues.push({ code: 'DUPLICATE_VARIABLE', severity: 'warning' });
  }

  // V7: required variables declared by caller must appear in template.
  for (const req of requiredVars) {
    if (!parsed.vars.includes(req)) {
      issues.push({ code: 'MISSING_REQUIRED_VARIABLE', severity: 'error', detail: req });
    }
  }

  return issues;
}

export {
  parseTemplate,
  renderTemplate,
  validateTemplate,
  escapeHtml,
  type ParsedTemplate,
  type Token,
  type ValidationIssue,
  type ValidationCode,
};
