-- Past mailboxes from Activity too: threads and runs expire, a grant's Activity entry lasts a year.
-- They start with AI tools off, so the gate stays closed until each one's owner allows it.
INSERT OR IGNORE INTO app_mail_sources (site_id, owner, account, ai_read, updated_at)
  SELECT a.site_id, a.actor, json_extract(a.detail, '$.account'), 0, a.at
    FROM audit a JOIN sites s ON s.id = a.site_id
   WHERE a.action = 'gmail_grant' AND json_valid(a.detail) AND json_extract(a.detail, '$.read') = 1
     AND json_extract(a.detail, '$.account') IS NOT NULL;
