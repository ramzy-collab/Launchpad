-- App Data (docs/specs/2026-12-06-app-data-tables.md, section 4.1): which App Data database (shard)
-- holds each app's tables, and the "tables" schema last applied there. The tables themselves live in
-- the shard databases (APPDATA_0, ...), never in this one. No foreign key to sites: a new app's
-- tables are made before its sites row, and removeSite and housekeeping clean up.
CREATE TABLE app_data (
  site_id      TEXT PRIMARY KEY,
  shard        INTEGER NOT NULL,
  site_key     TEXT NOT NULL UNIQUE,
  schema       TEXT NOT NULL,
  schema_hash  TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'ready',
  rows         INTEGER NOT NULL DEFAULT 0,
  bytes        INTEGER NOT NULL DEFAULT 0,
  row_limit    INTEGER NOT NULL DEFAULT 100000,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
