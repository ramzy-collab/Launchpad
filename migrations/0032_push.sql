-- Push notifications (src/push.ts). One VAPID key pair per environment, made on first use: the
-- private half is encrypted with SECRETS_KEK like saved keys and never leaves the Worker.
CREATE TABLE platform_keys (
  name TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per device (browser push subscription) per person per app. The endpoint is unique: a
-- browser makes a separate one for each app's origin, and re-subscribing replaces the row.
CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device TEXT,
  created_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_push_site_email ON push_subscriptions(site_id, email);
CREATE INDEX idx_push_email ON push_subscriptions(email);

-- Each person's notification settings in an app: everything off (muted), or some topics off.
CREATE TABLE push_prefs (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  muted INTEGER NOT NULL DEFAULT 0,
  topics_off TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, email)
);
