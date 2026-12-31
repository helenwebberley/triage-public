-- Nudges: jobs in the owner's projects that are waiting on the owner
-- (docs/DECISIONS.md 25). A database of its own, bound as NUDGES, so that a
-- project adding a job never goes near the one that holds mail. Apply with:
--   npx wrangler d1 execute nudges --remote --file nudges.sql
-- Every statement is idempotent. All times are Unix seconds.

CREATE TABLE IF NOT EXISTS projects (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT NOT NULL UNIQUE,       -- short name in SQL, e.g. garden-app
  name         TEXT NOT NULL,              -- as the owner says it, shown in the chat
  created_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

-- One row per thing a project needs from the owner.
CREATE TABLE IF NOT EXISTS jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project       TEXT NOT NULL REFERENCES projects(slug),
  key           TEXT NOT NULL,             -- the project's own name for the job, so it is never added twice
  need          TEXT NOT NULL,             -- what is needed, one or two plain sentences
  link          TEXT NOT NULL,             -- the thread, https://claude.ai/...
  deadline      TEXT,                      -- YYYY-MM-DD, only when there is a real one
  urgent        INTEGER NOT NULL DEFAULT 0,
  yes_in_project INTEGER NOT NULL DEFAULT 0, -- 1: spends money, deletes or contacts someone
  test          INTEGER NOT NULL DEFAULT 0,  -- 1: sent once on the next run, not at the usual times
  status        TEXT NOT NULL DEFAULT 'waiting', -- waiting | answered | done | dropped (owner) | closed (project)
  waiting_since INTEGER NOT NULL DEFAULT (unixepoch()),
  snooze_until  INTEGER,
  nudges        INTEGER NOT NULL DEFAULT 0, -- sent since the owner last responded
  asked_drop    INTEGER NOT NULL DEFAULT 0,
  last_nudge    INTEGER,
  UNIQUE (project, key)
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status);

-- Which Telegram message was about which job, so a Reply finds its job.
CREATE TABLE IF NOT EXISTS sent (
  message_id   INTEGER PRIMARY KEY,
  job_id       INTEGER NOT NULL
);

-- What the owner said, waiting for the project to collect it. taken_at is set
-- when a project picks it up, outcome when it has acted on it.
CREATE TABLE IF NOT EXISTS answers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project      TEXT,                       -- null only while an idea has no project yet
  job_id       INTEGER,                    -- null for an idea
  kind         TEXT NOT NULL,              -- reply | done | dropped | idea
  text         TEXT,
  voice        INTEGER NOT NULL DEFAULT 0, -- 1: written down from a voice note, so may have slips
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  taken_at     INTEGER,
  outcome      TEXT
);
CREATE INDEX IF NOT EXISTS answers_open ON answers (project, outcome);

-- What each project is told about Nudges, in one place they can all read.
CREATE TABLE IF NOT EXISTS guides (
  name         TEXT PRIMARY KEY,           -- how-to | setup
  text         TEXT NOT NULL,
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch())
);
