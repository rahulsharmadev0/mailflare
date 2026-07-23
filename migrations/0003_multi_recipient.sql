-- Multi-recipient sends: To / Cc / Bcc in a single message.
-- Apply: wrangler d1 migrations apply mailflare --remote
--
-- Delivery reads recipients from the queue message, not these columns, so they
-- exist for audit + GET /jobs display only. `to_addr` (existing) now holds the
-- To list joined by ", " (addresses never contain ", ", so it re-splits cleanly;
-- single-recipient rows are unchanged). Cc/Bcc and any per-recipient rejections
-- are stored as JSON. Bcc is retained for the sender's own audit — it is never
-- emitted into message headers (that is enforced in the MIME builder).

ALTER TABLE jobs ADD COLUMN cc_addrs TEXT;          -- JSON string[] | NULL
ALTER TABLE jobs ADD COLUMN bcc_addrs TEXT;         -- JSON string[] | NULL
ALTER TABLE jobs ADD COLUMN failed_recipients TEXT; -- JSON {addr,code}[] | NULL (best-effort)
