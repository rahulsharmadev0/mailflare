-- Per-account daily send quota (PLAN.md C5) + caller-supplied idempotency keys.
-- Apply: wrangler d1 migrations apply mailflare --remote

-- ── accounts: durable daily cap ──
-- The Workers Rate Limiting binding is per-colo and explicitly "not an accurate
-- accounting system", so the burst limiter cannot enforce a daily quota. This
-- column drives an indexed COUNT over jobs instead (idx_jobs_account).
ALTER TABLE accounts ADD COLUMN daily_quota INTEGER NOT NULL DEFAULT 500;

-- ── jobs: dedupe caller retries ──
-- A client that retries POST /send after a network timeout must not send twice.
-- The partial index leaves ordinary (key-less) sends unconstrained while making
-- (account_id, idempotency_key) unique — which also settles the concurrent
-- duplicate race: the loser of the INSERT re-reads the winner's row.
ALTER TABLE jobs ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_jobs_idem ON jobs(account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
