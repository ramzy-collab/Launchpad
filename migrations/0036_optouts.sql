-- Opt-outs (docs/specs/2026-12-06-scheduled-jobs.md, section 7): addresses an app never emails.
-- Checked before every send from the outbox, so it covers Gmail reply automations of apps without
-- tables too. Removing an address is the app owner's, and audited.
CREATE TABLE optouts (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  email   TEXT NOT NULL,
  reason  TEXT,
  by      TEXT NOT NULL,           -- who or what added it: an email, formelab:job:<name>, formelab:reply
  at      INTEGER NOT NULL,
  PRIMARY KEY (site_id, email)
);
