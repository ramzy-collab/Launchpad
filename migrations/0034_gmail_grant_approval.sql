-- The automations an owner approved when giving an app a mailbox (SHA-256 of the app's "automations").
-- If an editor publishes different automations, runs stop until the owner approves them again.
ALTER TABLE connection_grants ADD COLUMN approved_hash TEXT;
