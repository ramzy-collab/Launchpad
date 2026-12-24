-- Multi-user Gmail phase 2 (docs/specs/2026-12-06-multi-user-gmail.md, section 4.6): emails people
-- send by hand from an app (formelab.gmail.send), from their own mailbox. Additive only.
-- recipients: JSON {"to": [...], "cc": [...], "bcc": [...]} for manual sends; NULL for automation
-- rows, which keep to_email alone. Purged with the body.
ALTER TABLE outbox ADD COLUMN recipients TEXT;
-- The Gmail thread a sent email landed in, so the app can show it in that conversation.
ALTER TABLE outbox ADD COLUMN gmail_thread_id TEXT;
