-- Lets a rule tell a guest of each forward (docs/DECISIONS.md 20).
--   npx wrangler d1 execute triage --remote --command "ALTER TABLE rules ADD COLUMN tell_user_id INTEGER"
-- (--command, not --file: the file route fails with an authentication error.)
-- Not idempotent: run it once.
ALTER TABLE rules ADD COLUMN tell_user_id INTEGER;
