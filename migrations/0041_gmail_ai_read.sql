-- AI tools and email details (docs/specs/2026-12-29-ai-email-access.md): which mailboxes have fed
-- each app, and whether each one's owner lets AI tools see what came from it. A row stays when the
-- mailbox is disconnected, because the app keeps what it saved.
CREATE TABLE app_mail_sources (
  site_id    TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  owner      TEXT NOT NULL,
  account    TEXT NOT NULL,
  ai_read    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, owner, account)
);

INSERT OR IGNORE INTO app_mail_sources (site_id, owner, account, ai_read, updated_at)
  SELECT g.site_id, c.owner_email, c.account_email, 0, g.updated_at
    FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE g.can_read = 1;

-- Mailboxes disconnected before this: their threads are kept as gone:<owner>:<account>.
INSERT OR IGNORE INTO app_mail_sources (site_id, owner, account, ai_read, updated_at)
  SELECT site_id, substr(substr(connection_id, 6), 1, instr(substr(connection_id, 6), ':') - 1),
         substr(substr(connection_id, 6), instr(substr(connection_id, 6), ':') + 1), 0, created_at
    FROM gmail_threads WHERE connection_id LIKE 'gone:%';
