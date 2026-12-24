-- Multi-user Gmail, phase 3 (docs/specs/2026-12-06-multi-user-gmail.md, 4.3 and 4.4).
-- The RFC Message-ID of every email an app handled or sent, with the app's conversation key, so a
-- reply that reaches any of the app's mailboxes is linked to its conversation. Ids only, no content.
CREATE TABLE gmail_rfc_ids (
  site_id       TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  rfc_id        TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  thread_id     TEXT,                          -- that mailbox's Gmail thread, for replies without headers
  conversation  TEXT,
  participants  TEXT NOT NULL DEFAULT '[]',   -- JSON addresses the email was from or to: only they can reply into it
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (site_id, rfc_id)
);
CREATE INDEX gmail_rfc_ids_connection ON gmail_rfc_ids(connection_id, thread_id);

-- The conversation an email belongs to, and for "reply.from": "assignee:{{record.<field>}}" who it is
-- sent as and the record field checked again just before sending.
ALTER TABLE outbox ADD COLUMN conversation TEXT;
ALTER TABLE outbox ADD COLUMN send_as TEXT;
ALTER TABLE outbox ADD COLUMN send_as_field TEXT;
