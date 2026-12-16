-- Forwarding memory (docs/DECISIONS.md 22). Same as schema.sql; idempotent.
CREATE TABLE IF NOT EXISTS forward_memory (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL,
  from_key     TEXT NOT NULL,
  domain_key   TEXT NOT NULL,
  to_key       TEXT NOT NULL,
  from_addr    TEXT NOT NULL,
  to_addr      TEXT NOT NULL,
  times        INTEGER NOT NULL DEFAULT 1,
  last_ms      INTEGER NOT NULL,
  UNIQUE (user_id, from_key, to_key)
);
CREATE INDEX IF NOT EXISTS forward_memory_user ON forward_memory (user_id);
