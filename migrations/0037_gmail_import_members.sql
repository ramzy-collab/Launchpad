-- Gmail import and members' mailboxes (docs/specs/2026-12-06-gmail-import.md).

-- Members' mailboxes (section 8): a grant is in use once the app's owner accepted it. The owner's
-- own mailboxes count as accepted from the start.
ALTER TABLE connection_grants ADD COLUMN accepted_at INTEGER;
UPDATE connection_grants SET accepted_at = created_at;

-- One import (or its check-first dry run) of past email from a mailbox into an app (section 7).
-- Thread ids and counts only; `samples` holds up to 10 example values for the mailbox owner,
-- deleted when the import starts, is cancelled, or after 7 days.
CREATE TABLE gmail_imports (
  id             TEXT PRIMARY KEY,
  connection_id  TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  site_id        TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  created_by     TEXT NOT NULL,
  after_ms       INTEGER NOT NULL,
  before_ms      INTEGER NOT NULL,
  senders        TEXT NOT NULL,           -- JSON list of domains or addresses
  automations    TEXT NOT NULL,           -- JSON list of automation names
  hash           TEXT NOT NULL,           -- the app's approval hash when it was checked
  mode           TEXT NOT NULL,           -- dry_run | import
  checked_by     TEXT,                    -- an import: the dry run it started from
  status         TEXT NOT NULL,           -- listing | running | paused | done | cancelled | failed | undone
  page_token     TEXT,
  listed         INTEGER NOT NULL DEFAULT 0,
  done_threads   INTEGER NOT NULL DEFAULT 0,
  added          INTEGER NOT NULL DEFAULT 0,
  updated        INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  failed         INTEGER NOT NULL DEFAULT 0,
  report         TEXT NOT NULL DEFAULT '{}',
  samples        TEXT,
  error          TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  finished_at    INTEGER
);
CREATE INDEX gmail_imports_conn ON gmail_imports(connection_id, status);
CREATE INDEX gmail_imports_site ON gmail_imports(site_id, created_at);

CREATE TABLE gmail_import_threads (
  import_id   TEXT NOT NULL REFERENCES gmail_imports(id) ON DELETE CASCADE,
  thread_id   TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | skipped | failed
  progress    TEXT NOT NULL DEFAULT '{}',
  attempts    INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  error       TEXT,
  PRIMARY KEY (import_id, thread_id)
);
CREATE INDEX gmail_import_threads_next ON gmail_import_threads(import_id, status, seq);
