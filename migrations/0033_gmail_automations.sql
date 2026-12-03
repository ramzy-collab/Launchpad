-- Connections (a person's outside accounts, Gmail first) and background automations
-- (docs/specs/2026-12-03-background-automation.md, src/gmail.ts, src/automations.ts).

-- One row per connected account. Tokens are encrypted with SECRETS_KEK (AAD "connection:<id>:tokens").
CREATE TABLE connections (
  id            TEXT PRIMARY KEY,
  owner_email   TEXT NOT NULL REFERENCES users(email),
  provider      TEXT NOT NULL,                 -- 'gmail'
  account_email TEXT NOT NULL,                 -- the mailbox, verified by Google
  scopes        TEXT NOT NULL,                 -- space-separated scopes Google granted
  iv            TEXT NOT NULL,
  ciphertext    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active', -- active | needs_reconnect
  history_id    TEXT,                          -- Gmail history cursor
  lease_until   INTEGER,                       -- one background worker at a time
  backoff_until INTEGER,
  failures      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  last_poll_at  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (owner_email, provider, account_email)
);

-- Which of the owner's apps may use a connection, and how.
CREATE TABLE connection_grants (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  site_id       TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  can_read      INTEGER NOT NULL DEFAULT 0,
  can_send      INTEGER NOT NULL DEFAULT 0,
  background    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (connection_id, site_id)
);
CREATE INDEX connection_grants_site ON connection_grants(site_id);

-- Gmail messages seen once per connection (ids only: no content), so overlapping history is a no-op.
CREATE TABLE gmail_messages (
  connection_id TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  thread_id     TEXT NOT NULL,
  internal_date INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (connection_id, message_id)
);

-- Threads an app's automation handled: later messages in them are replies (trigger gmail.reply).
CREATE TABLE gmail_threads (
  site_id       TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  thread_id     TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (site_id, connection_id, thread_id)
);

-- One run per (message, app): its execution history, retries and dead letters. No email content.
CREATE TABLE automation_runs (
  id            TEXT PRIMARY KEY,
  site_id       TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  thread_id     TEXT NOT NULL,
  trigger       TEXT NOT NULL,                 -- gmail.message | gmail.reply
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | skipped | failed | dead
  automation    TEXT,                          -- the automation that matched
  progress      TEXT NOT NULL DEFAULT '{}',    -- steps done, so a retry doesn't repeat them
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_at       INTEGER NOT NULL,
  lease_until   INTEGER,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (connection_id, message_id, site_id)
);
CREATE INDEX automation_runs_due ON automation_runs(connection_id, status, next_at);
CREATE INDEX automation_runs_site ON automation_runs(site_id, created_at);

-- Per app and automation: dry run or live, paused, consecutive failures.
CREATE TABLE automation_settings (
  site_id    TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  mode       TEXT NOT NULL DEFAULT 'dry_run',  -- dry_run | live
  paused     INTEGER NOT NULL DEFAULT 0,
  failures   INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (site_id, name)
);

-- Emails automations send (or would send, in dry run). State machine in src/automations.ts:
-- dry_run | pending | sending | sent | failed | uncertain | needs_review | cancelled.
CREATE TABLE outbox (
  id               TEXT PRIMARY KEY,
  site_id          TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  connection_id    TEXT NOT NULL,
  automation       TEXT NOT NULL,
  run_id           TEXT NOT NULL,
  once_key         TEXT NOT NULL,
  to_email         TEXT NOT NULL,
  subject          TEXT NOT NULL,
  body             TEXT,                       -- purged 30 days after the email is settled
  thread_id        TEXT,
  in_reply_to      TEXT,
  refs             TEXT,
  send_id          TEXT NOT NULL,              -- X-Formelab-Send-Id, for reconciliation
  status           TEXT NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  lease_until      INTEGER,
  checks           INTEGER NOT NULL DEFAULT 0, -- reconciliation searches made
  gmail_message_id TEXT,
  error            TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (site_id, connection_id, once_key)
);
CREATE INDEX outbox_work ON outbox(connection_id, status);
CREATE INDEX outbox_site ON outbox(site_id, created_at);

-- Usage per owner, app and UTC day (site_id '' for mailbox polling).
CREATE TABLE usage_daily (
  day          TEXT NOT NULL,
  owner_email  TEXT NOT NULL,
  site_id      TEXT NOT NULL DEFAULT '',
  runs         INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  emails       INTEGER NOT NULL DEFAULT 0,
  gmail_calls  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, owner_email, site_id)
);
