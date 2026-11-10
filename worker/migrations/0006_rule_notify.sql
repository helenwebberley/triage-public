-- Lets a rule forward without a Telegram note (docs/DECISIONS.md 19).
--   npx wrangler d1 execute triage --remote --file migrations/0006_rule_notify.sql
-- Not idempotent: SQLite has no ADD COLUMN IF NOT EXISTS. Run it once.
ALTER TABLE rules ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
