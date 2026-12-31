-- The mailbox each email goes out from, recorded when it is made, so the Emails list needn't guess
-- once that mailbox is disconnected. '' means it has none (an assignee reply with no mailbox); NULL
-- means older emails whose mailbox can't be told any more.
ALTER TABLE outbox ADD COLUMN from_mailbox TEXT;

-- Connection still there: its mailbox, unless the email was meant for someone else's (no mailbox).
UPDATE outbox SET from_mailbox = (
    SELECT CASE WHEN outbox.send_as IS NOT NULL AND outbox.send_as <> c.owner_email THEN '' ELSE c.account_email END
      FROM connections c WHERE c.id = outbox.connection_id)
  WHERE EXISTS (SELECT 1 FROM connections c WHERE c.id = outbox.connection_id);

-- Connection gone: made with no mailbox, when its reason says so.
UPDATE outbox SET from_mailbox = '' WHERE from_mailbox IS NULL AND error LIKE 'Not sent: % has no mailbox %';

-- Connection gone, meant for a person who has a Gmail connection now: most likely theirs (a reconnect).
-- shortcut: a one-off guess for older emails only; new ones are recorded when they are made.
UPDATE outbox SET from_mailbox = send_as
  WHERE from_mailbox IS NULL AND send_as IS NOT NULL
    AND EXISTS (SELECT 1 FROM connections c WHERE c.provider = 'gmail' AND c.account_email = outbox.send_as);
