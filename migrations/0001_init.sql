-- MailFlare initial schema (D1 = source of truth)
-- Apply: wrangler d1 migrations apply mailflare --remote

-- ── accounts: one registered SMTP identity ──
CREATE TABLE accounts (
  id                TEXT PRIMARY KEY,          -- ulid/uuid
  smtp_host         TEXT NOT NULL,
  smtp_port         INTEGER NOT NULL,          -- 587 (STARTTLS) or 465 (implicit TLS)
  smtp_secure       TEXT NOT NULL,             -- 'starttls' | 'tls'
  smtp_username     TEXT NOT NULL,
  smtp_password_enc BLOB NOT NULL,             -- AES-256-GCM ciphertext (never plaintext)
  smtp_password_iv  BLOB NOT NULL,             -- 12-byte GCM nonce
  from_address      TEXT NOT NULL,             -- verified sender identity
  token_hash        TEXT NOT NULL,             -- SHA-256 of the API token (never store raw)
  token_prefix      TEXT NOT NULL,             -- e.g. 'mf_live_ab12' for lookup + display
  status            TEXT NOT NULL DEFAULT 'active', -- active | disabled
  created_at        INTEGER NOT NULL,          -- epoch ms
  updated_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_accounts_token_prefix ON accounts(token_prefix);
CREATE INDEX idx_accounts_smtp_ident ON accounts(smtp_host, smtp_username);

-- ── templates: HTML source of truth; KV caches compiled/versioned copies ──
CREATE TABLE templates (
  id            TEXT NOT NULL,                 -- caller-supplied template id
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,             -- monotonically increasing per (account,id)
  html          TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  declared_vars TEXT NOT NULL DEFAULT '[]',    -- JSON: variable names discovered at parse
  required_vars TEXT NOT NULL DEFAULT '[]',    -- JSON: subset the caller marks required (V7)
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (account_id, id, version)
);

-- ── jobs: one row per queued email (idempotency + lifecycle + audit) ──
CREATE TABLE jobs (
  id             TEXT PRIMARY KEY,             -- also the idempotency key / queue msg id
  account_id     TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  template_id    TEXT,
  template_ver   INTEGER,
  to_addr        TEXT NOT NULL,
  from_addr      TEXT NOT NULL,
  subject        TEXT NOT NULL,
  flow           TEXT NOT NULL,                -- 'inline' | 'link' | 'plain'
  r2_key         TEXT,                         -- inline attachment(s) manifest key
  variables_json TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'queued', -- queued|sending|sent|failed|dead
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_smtp_code INTEGER,
  last_error     TEXT,
  created_at     INTEGER NOT NULL,
  sent_at        INTEGER,
  expires_at     INTEGER NOT NULL              -- created_at + 120d; drives cleanup cron
);
CREATE INDEX idx_jobs_account ON jobs(account_id, created_at);
CREATE INDEX idx_jobs_expires ON jobs(expires_at);
CREATE INDEX idx_jobs_status ON jobs(status);
