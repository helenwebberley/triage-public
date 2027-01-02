-- Photos passed to another app (docs/DECISIONS.md 28). Same as schema.sql; idempotent.
CREATE TABLE IF NOT EXISTS photo_batches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  started_ms   INTEGER NOT NULL,
  bot          TEXT NOT NULL,             -- main or nudges: whose chat message_id is in
  asked        INTEGER NOT NULL DEFAULT 0,
  asked_ms     INTEGER,
  message_id   INTEGER,                   -- the question, once sent
  prompt_id    INTEGER,                   -- "Type the place", if asked for
  text         TEXT,
  options      TEXT,                      -- JSON list of the places offered
  place        TEXT
);
CREATE TABLE IF NOT EXISTS photos (
  batch        INTEGER NOT NULL,
  id           TEXT NOT NULL,             -- its id in the other app
  type         TEXT NOT NULL,
  state        TEXT NOT NULL,             -- coming, saved or failed
  why          TEXT,
  caption      TEXT NOT NULL DEFAULT '',  -- the owner's own caption, offered as the place
  PRIMARY KEY (batch, id)
);
