# App Data: relational tables for Formelab apps

Status: **design approved (decisions in section 15, Dec 6, 2026); first phase built (section 18).** Written Dec 6, 2026. Implements backlog item E-1 (FL-01) of
the [AXCRM platform investigation](2026-12-05-axcrm-platform-investigation.md), and lays the ground
for Actions (E-2, FL-06), Jobs (E-4, FL-05), Gmail import (E-6, FL-04) and App Files (E-9, FL-07).

Labels: **repo** (read in this repository), **docs** (Cloudflare documentation, to re-check before
building: marked *verify*), **decision** (needs Ramzy's approval, collected in section 15).

---

## 1. Goals and non-goals

**Goals**

1. An app declares tables in `formelab.json` and gets real SQLite tables: typed columns, primary
   keys, foreign keys, unique constraints, indexes.
2. Filtered, sorted, paged queries with one level of related rows, in the browser SDK and on the
   app's MCP address, with the access rules applied **inside the SQL**.
3. Atomic multi-row writes.
4. Strict isolation: an app can never reach another app's rows, and app data never shares a database
   with Formelab's own tables.
5. Column provenance (`user`, `gmail`, `system`), so Gmail-derived values are filtered for AI tools
   by property, not by key name (FL-03).
6. Schema changes on publish that never break the live app, with destructive changes confirmed.
7. Every write audited.
8. No change for existing apps: `formelab.kv` stays as it is.

**Non-goals (this phase)**

- Raw SQL from apps, the browser or AI tools. Never.
- App code running on the server. Business rules come with Actions (E-2), still declarative.
- Cross-app queries, full-text search, aggregates beyond `count` and `group by` one column, views.
- Real-time subscriptions.

---

## 2. Decisions in brief

| Topic | Choice | Why |
|---|---|---|
| Where tables live | A **pool of App Data D1 databases** (`APPDATA_0` … `APPDATA_n`), bound in `wrangler.toml`; each app is assigned one | Bindings are fixed at deploy (docs, *verify*), so per-app databases would mean the HTTP API with an account token in the Worker. A pool keeps native bindings and keeps app data out of the control plane |
| Table names | Generated: `t_<site key>_<table>` | No input ever becomes an SQL identifier |
| Schema source | `formelab.json` `"tables"`, checked at publish, stored in the control plane | Same file and flow as access rules (`src/rules.ts`) |
| Schema changes | Additive changes applied on publish **before** the new version goes live; destructive ones need the owner's confirmation and a snapshot | Additive is safe for the old version still being served |
| Queries | A small JSON query language compiled to parameterized SQL | Expressive enough for a CRM, impossible to inject |
| Access | Per-table levels by role (`all`/`own`/`none`) for read, create, update, delete; `own` through an owner column, enforced as a SQL predicate | Extends today's rules model; one mental model for owners |
| Atomicity | D1 `batch()` (atomic, tested in `test/d1batch.test.ts`); optimistic concurrency with a `_version` column | D1 bindings have no interactive transactions |
| Audit | An audit table per shard, written in the same batch as the change | Can't be skipped; doesn't grow the control plane |
| Feature flag | `app_tables`, follows the app's owner | Like `app_mcp` and `gmail` (`src/flags.ts`) |

---

## 3. Declaring tables

`formelab.json` gains `"tables"`, next to `records`, `sources` and `automations`. An app can have
both `records` (kv) and `tables`. A trimmed AXCRM example:

```json
{
  "default_role": "agent",
  "manage_roles": ["admin"],
  "tables": {
    "properties": {
      "columns": {
        "name":    { "type": "text", "required": true, "max": 200 },
        "address": { "type": "text", "max": 300 }
      },
      "access": { "read": { "admin": "all", "agent": "all" }, "create": { "admin": "all" }, "update": { "admin": "all" }, "delete": { "admin": "all" } }
    },
    "listings": {
      "columns": {
        "property_id": { "type": "ref", "table": "properties", "on_delete": "restrict", "required": true },
        "unit":        { "type": "text", "max": 40 },
        "rent":        { "type": "integer", "min": 0 },
        "status":      { "type": "text", "enum": ["draft", "active", "inactive"], "default": "draft" }
      },
      "indexes": [["status"], ["property_id", "status"]],
      "access": { "read": { "admin": "all", "agent": "all" }, "create": { "admin": "all" }, "update": { "admin": "all" }, "delete": { "admin": "none" } }
    },
    "leads": {
      "owner_column": "assigned_to",
      "columns": {
        "assigned_to":    { "type": "email" },
        "listing_id":     { "type": "ref", "table": "listings", "on_delete": "set_null" },
        "stage":          { "type": "text", "enum": ["new", "contacted", "showing", "applied", "won", "lost"], "default": "new" },
        "display_name":   { "type": "text", "max": 120 },
        "source_site":    { "type": "text", "enum": ["zillow", "mls", "ygl", "apartments", "other"] },
        "inquiry_thread": { "type": "text", "max": 64, "unique": true },
        "prospect_email": { "type": "email", "source": "gmail" },
        "prospect_phone": { "type": "text", "max": 40, "source": "gmail" },
        "opted_out":      { "type": "boolean", "default": false },
        "last_contact":   { "type": "timestamp" }
      },
      "indexes": [["assigned_to", "stage"], ["stage", "updated_at"], ["listing_id"]],
      "access": {
        "read":   { "admin": "all", "agent": "own" },
        "create": { "admin": "all" },
        "update": { "admin": "all", "agent": "own" },
        "delete": { "admin": "all" }
      },
      "readonly": { "agent": ["assigned_to", "source_site", "inquiry_thread"] }
    },
    "notes": {
      "columns": {
        "lead_id": { "type": "ref", "table": "leads", "on_delete": "cascade", "required": true },
        "text":    { "type": "text", "required": true, "max": 4000 }
      },
      "owner_via": "lead_id",
      "access": { "read": { "admin": "all", "agent": "own" }, "create": { "admin": "all", "agent": "own" }, "update": { "admin": "all" }, "delete": { "admin": "all" } }
    }
  }
}
```

### 3.1 Columns

| Type | SQLite storage | Checked on write |
|---|---|---|
| `text` | `TEXT` | string; `max` length (default 2,000, at most 64 KB); `enum`; `pattern` (same safety check as automations, `src/automationspec.ts:43-53`) |
| `email` | `TEXT` | lower-cased and trimmed; must look like an email |
| `integer` | `INTEGER` | safe integer; `min`/`max` |
| `real` | `REAL` | finite number; `min`/`max` |
| `boolean` | `INTEGER` 0/1 | true/false |
| `timestamp` | `INTEGER` (ms since epoch) | number, or an ISO 8601 string converted on write |
| `date` | `TEXT` `YYYY-MM-DD` | valid date |
| `json` | `TEXT` | valid JSON, at most 16 KB; can't be filtered or sorted |
| `ref` | `TEXT` + `REFERENCES` | the id of a row in `table`, same app; `on_delete`: `restrict` (default), `cascade`, `set_null` |

Column options: `required`, `default`, `unique`, `source` (`user` default, `gmail`, `system`),
`hidden` (never returned to some roles: `{"hidden": {"agent": true}}` is the table-level form, see
3.3). Names: lowercase letters, digits and `_`, start with a letter, at most 40 characters, not
starting with `_`.

### 3.2 System columns (every table, not declarable)

`id TEXT PRIMARY KEY` (a sortable random id, `r_` + 20 characters), `created_at`, `updated_at`
(ms), `created_by`, `updated_by` (email, or `formelab:automation:<name>`, `formelab:import`),
`_version INTEGER` (incremented on every update, for optimistic writes). All readable, none writable.

### 3.3 Access

- Levels per role and operation: `read`, `create`, `update`, `delete`, each `all`, `own` or
  `none`. Roles missing from a map get `none`. Owners, editors and space editors get `all` on every
  table (`who.manages`, `src/rules.ts:305-312`). Public-link guests use the `guest` role, as today.
- `own` needs an **owner column**: `owner_column` (an `email` column naming the person), or
  `owner_via` (a `ref` column: the row is yours when the referenced row is yours; one hop only).
- `readonly`: columns a role can't set even where it may update the row.
- `hidden`: columns a role never receives (`"hidden": {"agent": ["prospect_phone"]}`).
- Rows a person may not read are invisible: `get` answers not found, as kv does today.
- Roles come from the same place as now: `app_members`, `default_role`, `manage_roles`
  (`src/members.ts`). `rolesIn` (`src/rules.ts:291`) learns to read tables, so roles named only in
  tables can be given.

### 3.4 Limits (defaults, decision 2)

| Limit | Value |
|---|---|
| Tables per app | 30 |
| Columns per table | 60 |
| Indexes per table | 10 (columns per index: 4) |
| Rows per app | 100,000 (raisable per app by an admin) |
| Bytes per app | 500 MB |
| Row size | 64 KB |
| Rows returned per query | 200 (default 50) |
| Writes per batch | 50 |
| Calls per person per app per minute | 120 (like `PROXY_RATE_PER_MINUTE`) |

---

## 4. Storage

### 4.1 The shard pool

```toml
[[d1_databases]]
binding = "APPDATA_0"
database_name = "formelab-appdata-0"
database_id = "<created by Ramzy>"
```

Staging gets its own (`formelab-staging-appdata-0`). One shard at the start; more are added by a
deploy. A control-plane table maps apps to shards:

```sql
CREATE TABLE app_data (
  site_id      TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  shard        INTEGER NOT NULL,           -- APPDATA_<shard>
  site_key     TEXT NOT NULL UNIQUE,       -- 10 random base32 characters, used in table names
  schema       TEXT NOT NULL,              -- the applied "tables" JSON, normalized
  schema_hash  TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'ready', -- ready | migrating | moving | dropping
  rows         INTEGER NOT NULL DEFAULT 0, -- approximate, refreshed by housekeeping
  bytes        INTEGER NOT NULL DEFAULT 0,
  row_limit    INTEGER NOT NULL DEFAULT 100000,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
```

A new app goes to the shard with the most room (bytes). The `site_key` is random, not the site id,
so table names reveal nothing and survive moves.

### 4.2 Inside a shard

- App tables: `t_<site_key>_<table>`, created `STRICT` (supported, section 7). STRICT still allows
  lossless conversions, so the compiler's own type checks remain the real guard.
- Per-app audit: `a_<site_key>` (section 9).
- Schema history: one shared `_migrations(site_key, at, from_hash, to_hash, statements, by)` table.
- Foreign keys: D1 enforces them (tested, section 7), and generated refs only ever point inside the
  same app's tables.
- Indexes: declared ones, plus one per `ref` column, per owner column, and on `updated_at`.

### 4.3 Why not the other options (from the investigation)

| | Database per app | Tables in the control-plane DB | **Shard pool** |
|---|---|---|---|
| Binding | HTTP API + account token in the Worker | native | native |
| Isolation | strongest | app data next to sign-in and grants | separate from the control plane; per-app tables |
| Growth | per-account database cap (*verify*) | one 10 GB database for everything (*verify*) | add shards; give a big app its own |
| Ops | provisioning per app | none | a deploy per new shard |

### 4.4 Moving an app between shards

Later, not in the first release: `state = 'moving'` makes writes fail with a retryable error,
rows are copied in pages, counts and a checksum compared, `shard` flipped, old tables dropped.
Needed only when a shard approaches its size limit.

---

## 5. Schema changes

### 5.1 When

Publish already parses `formelab.json` (`scanAccess`, `src/sites.ts:783`). With `tables` present
and `app_tables` on for the owner:

1. Parse and check the declaration (section 3), as `parseRules` does today; errors are
   `rules_invalid` with the exact problem.
2. Diff it against `app_data.schema`.
3. Refuse destructive changes unless the publish carries `confirm_schema: "<hash of the change>"`
   (the publish response for the refused attempt gives the hash and a plain list of what would be
   lost, the same pattern as `confirmPublic`, `src/rules.ts:274`).
4. Apply the statements in one shard `batch()`, record them in `_migrations`, update `app_data`.
5. Only then switch `sites.current_version` (the `UPDATE sites` in publish, `src/sites.ts`). If step 4 fails, the publish
   fails and the old version stays live with the old schema.

### 5.2 What's automatic and what's confirmed

| Change | Handling |
|---|---|
| New table | automatic |
| New column with a default, or not required | automatic (`ALTER TABLE … ADD COLUMN`) |
| New required column without a default | refused: add a default, or add it optional then fill it |
| New or removed index | automatic |
| Widening (`max` up, enum value added, `min`/`max` relaxed, `required` dropped) | automatic (checks are the compiler's, not SQL's) |
| Narrowing (`max` down, enum value removed, `required` added) | automatic only if every existing row already satisfies it (checked with a count), else refused with the number of rows that don't |
| Access, `readonly`, `hidden`, `source` changes | automatic (not storage) |
| Column removed | **confirmed**; the column is renamed to `_dropped_<name>_<time>` and kept 30 days, then removed by housekeeping |
| Table removed | **confirmed**; renamed and kept 30 days |
| Rename | not supported directly: add the new column, copy (an Action or import), remove the old one. Avoids guessing intent from a diff |
| Type change | **confirmed**; done as new column, copy with conversion, swap, keep the old one 30 days; refused if any value can't convert |
| `unique` added | automatic only if no duplicates exist, else refused |
| `ref` target changed, `on_delete` changed | **confirmed** (SQLite needs a table rebuild: create, copy, swap in one batch) |

Kept-for-30-days columns and tables let an owner undo with a republish of the old schema.

### 5.3 Size of a rebuild

A table rebuild copies every row in one batch. Above a threshold (20,000 rows, decision 5) it runs
as a background job in pages, the table being read-only meanwhile. First release: refuse rebuilds
above the threshold and say so.

---

## 6. Reading

### 6.1 SDK

```js
const { rows, next } = await formelab.db.select("leads", {
  where: { stage: { in: ["new", "contacted"] }, listing_id: id, last_contact: { lt: Date.now() - 3 * 864e5 } },
  order: ["-updated_at"],
  limit: 50,
  after: cursor,                 // from the previous page's next
  include: { listing: "listing_id", notes: { from: "notes", by: "lead_id", limit: 5, order: ["-created_at"] } },
});
const lead = await formelab.db.get("leads", id, { include: { listing: "listing_id" } });   // null if missing or not visible
const n = await formelab.db.count("leads", { where: { stage: "new" } });
const byStage = await formelab.db.count("leads", { group: "stage" });                        // [{ stage, count }]
```

### 6.2 HTTP (what the SDK calls, on the app host like `/_api/kv`)

`POST /_api/db/select`, `/_api/db/get`, `/_api/db/count` with the JSON above, and
`/_api/db/write`, `/_api/db/batch` (section 7). POST for reads too, so queries never sit in URLs or
logs.

### 6.3 The query language

- `where`: an object of columns (implicit AND); values are a literal (equals) or one operator
  object: `eq`, `ne`, `in` (at most 50 values), `lt`, `lte`, `gt`, `gte`, `null` (true/false),
  `prefix` (text starts with). `or`: an array of up to 5 such objects. At most 10 conditions.
- `order`: up to 2 columns, `-` for descending; `id` is always appended so paging is stable. Order
  columns must be indexed (or `created_at`/`updated_at`), so a query can't force a full sort of a
  big table.
- Paging: keyset (`after` is an opaque, signed cursor holding the last row's order values and id),
  never `OFFSET`.
- `include`: up to 3 entries. To-one through a `ref` column (`"listing": "listing_id"`), or to-many
  from a table whose `ref` points here (`{from, by, limit ≤ 20, order}`). Included rows pass the
  same access check as top-level ones; one level deep.
- `select`: optional column list; `hidden` columns are removed regardless.
- `json` columns can't be filtered or sorted.

### 6.4 Compilation

Every query becomes one parameterized statement (a to-many include becomes a second statement in
the same batch, joined in the Worker by id):

```sql
SELECT id, created_at, updated_at, stage, listing_id, display_name, … FROM t_k3j9…_leads
 WHERE stage IN (?1, ?2) AND listing_id = ?3 AND last_contact < ?4
   AND assigned_to = ?5                      -- added for an `own` reader, from their sign-in
   AND (updated_at, id) < (?6, ?7)           -- the cursor
 ORDER BY updated_at DESC, id DESC LIMIT 51
```

- Identifiers come only from the stored, validated schema; values only as bound parameters.
- The access predicate is added by the compiler, never by the caller. For `owner_via`, it's
  `AND lead_id IN (SELECT id FROM t_…_leads WHERE assigned_to = ?)`.
- D1 allows at most 100 bound parameters per statement (tested, section 7); the language
  limits (`in` ≤ 50, 10 conditions) keep every query under it.
- A query plan check in tests (`EXPLAIN QUERY PLAN`) asserts that every allowed `order` and the
  owner predicate use an index.

---

## 7. Writing

```js
const { row } = await formelab.db.insert("notes", { lead_id: id, text: "Called, left voicemail" });
const { row } = await formelab.db.update("leads", id, { stage: "contacted" }, { ifVersion: lead._version });
await formelab.db.delete("leads", id);
await formelab.db.batch([
  { insert: "showings", values: { lead_id: id, starts_at: t } },
  { update: "leads", id, values: { stage: "showing" }, ifVersion: v },
]);  // all or nothing
```

Per write, the server:

1. Checks the role's level for the operation, and `readonly` columns (`not_allowed`, 403).
2. Validates every value against the schema (`bad_request` naming the column and the rule).
3. Strips nothing silently: unknown columns, system columns and `source: "gmail"` / `"system"`
   columns from the browser or MCP are refused (`not_allowed` naming the column). Only automations,
   imports and Actions running under the platform write those.
4. For `own`: an insert must name the person in the owner column (or reference a row they own);
   an update or delete adds `AND <owner predicate>` to the statement, and an update can't move the
   row out of their ownership unless their role may update the owner column.
5. `ifVersion` adds `AND _version = ?`. Zero rows changed means `conflict` (409) when the row
   exists, else not found.
6. Checks the row limit with the same "insert … select … where count < limit" pattern as kv
   (`src/kv.ts:126-141`), so a full app fails cleanly (`too_many_rows`, 409).
7. Writes the change and its audit row in one batch (section 9).

A batch compiles all of its writes, with their checks and audit rows, into one D1 `batch()`. If any
statement fails or any optimistic check changes zero rows, the batch reports which item failed and
nothing is written.

**The zero-rows guard (tested, `test/d1batch.test.ts`).** SQLite doesn't fail a statement that
changes nothing, and `raise()` only works inside triggers. Each shard therefore has a guard table
with one named constraint per batch item:

```sql
CREATE TABLE _guard (item INTEGER NOT NULL,
  CONSTRAINT batch_item_1 CHECK (item <> 1), …, CONSTRAINT batch_item_50 CHECK (item <> 50));
```

After each conditional write `n`, the compiler adds
`INSERT INTO _guard (item) SELECT n WHERE changes() = 0`. When the write changed nothing, the insert
breaks constraint `batch_item_n`, D1 rolls back the whole batch, and the error names the item; the
server then reads that row once to say `not_found` or `conflict`. When the write changed something,
the insert writes nothing, so the table stays empty. A passing guard resets `changes()` to 0, so the
audit row written after it is unconditional (if the guard failed, it's rolled back with the rest).
The order per item is: write, guard, audit.

Checked locally on Dec 6, 2026 (the D1 that tests run on, not production D1):

| Behavior | Result |
|---|---|
| A failing statement rolls back the whole batch | yes |
| `changes()` in a batch reports the previous statement | yes |
| Guard fails the batch, names the item, undoes earlier writes | yes |
| `raise()` outside a trigger | refused (why the guard is a constraint) |
| Bound parameters per statement | at most 100 |
| `STRICT` tables | supported (lossless conversions still allowed, so the compiler's own type checks stay) |
| Foreign keys | enforced, `ON DELETE CASCADE` works |
| `RETURNING`, row values `(a, b) < (?, ?)` | supported |
| `ADD`, `RENAME`, `DROP COLUMN` | supported |
| Functions outside D1's allowlist (for example `sqlite_version()`) | refused: the compiler uses only basic functions |

The same test file runs against staging's App Data database before release (build plan step 1).

---

## 8. Provenance and AI tools

- Each column has a source: `user` (default), `gmail`, `system`. It's part of the schema, so it's
  known for every value without per-row metadata.
- Who may write which source: people and AI tools write `user` columns only; Gmail automations and
  imports write `gmail` (and `user`/`system` columns they're told to); `system` columns only the
  platform.
- **AI tools never receive `gmail` columns** (app MCP and the Formelab connector): removed from
  results, refused in `where`, `order` and `include`. When compliance review C-1 allows it, an owner
  opt-in per column (`"ai": true`, confirmed on the app page, audited) lifts this for structured
  columns only. Never for free text taken from an email body.
- The browser receives `gmail` columns per the access rules (the app needs to show them).
- A row is never hidden for having `gmail` columns: the AXCRM agent works the lead (stage, notes,
  showings) through AI tools while the prospect's email and phone stay out of the AI's reach.

---

## 9. Audit

- One audit table per app in its shard, `a_<site_key>(id, at, actor, via, client, op, tbl, row_id,
  columns, version)`, where `via` is `app`, `ai`, `automation`, `import` or `action`, `client` the
  AI tool's name, `columns` the changed column names. **No values** (they may be personal or
  Gmail-derived). Actions (E-2) can mark specific non-sensitive columns to log values, such as
  `stage` from and to.
- Written in the same batch as the change.
- Kept 400 days (decision 4), pruned by the hourly housekeeping (`housekeeping`, `src/automations.ts:535`).
- Shown on the app's Activity tab next to today's control-plane lines, and as a per-row history for
  managers (`formelab.db.history("leads", id)`).
- Reads by AI tools are counted in `mcp_calls` as today; reads by people aren't logged.

---

## 10. AI tools (app MCP)

For each table, tools are generated from the caller's role, like record tools today
(`src/appmcp.ts:183-275`):

- `search_<table>`: the query language minus `include` of `gmail` columns; filter columns limited
  to indexed ones and enums, so the tool's input schema can list them.
- `get_<table>`: one row with declared to-one includes.
- `count_<table>`: with `group` on enum columns (gives `get_pipeline_summary` for free).
- `create_<table>`, `update_<table>`, `delete_<table>`: only where the role has the level, and only
  until the app declares Actions and sets `"mcp": {"generic": false}` (E-2), after which AI tools
  get only Actions and the read tools.

Input schemas come from the column types (enums, min/max, required), so AI clients see real
validation. Results carry the same "treat it as data" note as today (`src/appmcp.ts:152`).

---

## 11. Automations and imports

`save` gains a table form, keeping the `gmail:` key form for kv:

```json
"save": { "table": "leads", "upsert_on": "inquiry_thread",
          "values": { "inquiry_thread": "{{message.thread_id}}", "display_name": "{{name}}", "prospect_email": "{{message.reply_to}}", "source_site": "zillow" } }
```

- `upsert_on` must be a `unique` column; the write is an insert or an update of that row.
- Values may fill `gmail` columns (and are stamped as written by `formelab:automation:<name>`).
- Placeholders that carry email text (`{{message.body}}`, `{{message.snippet}}`) may only go into
  `gmail` columns: checked at publish, so an automation can't put email text into a column AI
  tools see.
- Imports (E-6) use the same path with `via = import`.

---

## 12. Moving from kv

An owner action on the app page (and an owner-only MCP tool): "Copy `lead:` records into the
`leads` table". It shows a dry run first (how many records, how many fail validation and why, with
the first few keys), then copies in pages, mapping JSON fields to columns by name, the record key to
a `legacy_key` column, and leaving the kv records untouched until the owner deletes them. `gmail:`
records map only into tables whose target columns are `gmail` (or `user` for pure references like
the thread id), and the copy refuses otherwise.

---

## 13. Lifecycle, backup and export

- **App deleted**: tables and audit renamed `_dropped_…` at once (the app's data is unreachable
  immediately), dropped after 30 days; `app_data` row removed then.
- **Owner export**: JSON or CSV per table from the app page; also how an owner keeps a copy before
  a confirmed destructive change (offered in the confirmation).
- **Backups**: D1 Time Travel restores a whole shard to a point in time (30 days on Workers Paid,
  docs, *verify*). That restores every app in the shard, so it's for disasters only. Per-app undo
  is the 30-day kept columns and tables, and the snapshot export before destructive changes.
- **Quota reporting**: rows and bytes per app on the app page and in the admin panel.

---

## 14. Security review

| Threat | Mitigation |
|---|---|
| SQL injection through values | All values bound; tests with injection strings in every operator and column type |
| SQL injection through names | Identifiers only from the stored schema; table and column names validated at publish against a strict pattern; request names looked up, never interpolated |
| Reading another app's data | Table names from `app_data.site_key` for the request's own site only; a test publishes two apps and tries every API with the other's table names |
| Reading others' rows in the same app | Owner predicate inside the SQL for reads, updates, deletes and includes; tests per role, including includes and counts |
| Changing ownership to escape a check | Owner column `readonly` for `own` roles unless explicitly writable; update predicate checks the old row |
| Forging Gmail provenance or laundering it | Clients can't write `gmail` columns; email-text placeholders only into `gmail` columns; AI tools never get `gmail` columns |
| Expensive queries | Order only on indexes; limits on conditions, `in`, includes and page size; per-person rate limit; plan checks in tests |
| Noisy tenant fills a shard | Row and byte limits per app; shard size monitoring; moves (4.4) |
| Destructive migration by an editor | Only owners can confirm (decision 3); confirmation hash; kept columns and tables 30 days |
| Audit tampering | Audit table not reachable by any API write; same-batch writes |
| Concurrent writes | `ifVersion`; atomic batches |

---

## 15. Decisions (made by Ramzy, Dec 6, 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Where tables live | **Separate shard pool**: one App Data database per environment to start (`formelab-appdata-0`, `formelab-staging-appdata-0`), created when building starts |
| 2 | Default limits | **As in section 3.4** (30 tables, 60 columns, 100,000 rows and 500 MB per app, raisable per app by an admin; 200 rows per query; 50 writes per batch; 120 calls per person per minute) |
| 3 | Who confirms destructive schema changes | **Owners only**. Editors can add tables, columns and indexes |
| 4 | Audit retention | **400 days** |
| 5 | Table rebuilds in the first release | **Refused above 20,000 rows**; background rebuilds come later |
| 6 | Grouped counts | **In the first release** (`count` with `group` on one column) |

## 16. Build plan

| Step | Content | Size |
|---|---|---|
| 1 | Schema parser and checks; `app_data` migration; `app_tables` flag; shard binding on staging; run `test/d1batch.test.ts`'s checks against the staging shard | 1 week |
| 2 | DDL diff and apply on publish; destructive confirmation; kept columns; `_migrations` | 1 week |
| 3 | Query compiler (select, get, count, include, paging) with access predicates | 1.5 weeks |
| 4 | Writes, batches, `ifVersion`, row limits, audit-in-batch, provenance enforcement | 1 week |
| 5 | SDK `formelab.db`, HTTP routes, app MCP tools, guide section | 1 week |
| 6 | Automation `save` to tables; kv copy tool; export; Activity and history views | 1 week |
| 7 | Browser test plan, staging test with the AXCRM Integration Lab on synthetic data | 0.5 week |

About 7 weeks of build. The batch guard (section 7), the riskiest assumption, already passes locally;
step 1 confirms it on staging's database before anything is built on it.

## 17. Tests

- Parser: every type and option, every limit, bad names, refs to missing tables, cycles of
  `owner_via`, `source` rules, email-text placeholders into non-`gmail` columns.
- Diff: each row of the table in 5.2, idempotent re-publish, failure leaves the old version live.
- Compiler: every operator, injection strings, identifier lookups, cursor tampering (signature),
  plan checks on indexes, parameter counts under the D1 limit.
- Access: owner, editor, each role, `own` via column and via ref, guest, removed member, `hidden`
  and `readonly`, includes and counts respecting rows.
- Writes: validation per type, refused system and `gmail` columns, `ifVersion` conflicts, batch
  all-or-nothing including zero-row guards, row limit, audit row per change.
- Isolation: two apps, every API with the other's names; two shards.
- Provenance: AI tools never receive or filter on `gmail` columns; automations stamp them.
- Lifecycle: app delete hides at once and drops after 30 days; export matches the data.
- Browser test plan per `CLAUDE.md` when it ships.

## 18. What the first phase built (Dec 6, 2026)

Code: `src/appdata/schema.ts` (parser), `src/appdata/store.ts` (shards, schema changes, housekeeping),
`src/appdata/db.ts` (queries and writes), `/_api/db/*` in `src/runtime.ts`, `formelab.db` in
`src/sdk.js`, table tools in `src/appmcp.ts`, migration `0035_app_data.sql`, flag `app_tables`.
Tests: `test/appdata.test.ts`, the table tools in `test/appmcp.test.ts`. Browser test plan:
`docs/test-plans/2026-12-06-app-data-tables.md`.

Built as designed (sections 3 to 10, 13, 14), with these differences:

| Item | First phase |
|---|---|
| Schema diff | Against the stored schema (for what's lost and narrowing checks) **and** the shard's real tables (for what to make), so a publish that failed half way is finished by the next one. Additive changes go in before the version switch; removals after it, best effort |
| Removing a link (`ref`) column, changing a type, a link's target or `on_delete` | Refused with a plain message ("add a new column instead"); rebuilds come later |
| Removing a table that links to kept tables | Copied without its links (`CREATE TABLE … AS SELECT`), refused above 20,000 rows; otherwise renamed |
| Bringing data back | Publishing a schema that has a removed column or table again (within 30 days) restores it with its data |
| Only owners remove data | Enforced on the owner's email, whatever confirmation code is sent (the code only proves they saw the change) |
| Row limit | A per-app counter in the shard (`_counts`), reserved in the same batch as inserts, recounted hourly (cascade deletes drift until then) |
| `bytes` and the 500 MB limit | Not measured yet (D1 has no per-table size); `bytes` stays 0 |
| Guests | Never receive `created_by` / `updated_by`; `hidden` can name them for roles |
| Role lookups | Only own entries of formelab.json's maps (also fixed for records and sources) |
| Automations saving to tables (section 11) | Built: `upsert_on` a unique column, values converted from text to each column's type, email-text placeholders only into `gmail` columns (checked at publish), refusals fail the run at once and tell the owner |
| Not built yet | Section 12 (copy from kv), owner export, Activity tab view of table changes, moves between shards (4.4), staging and production shard databases (Ramzy creates them; `[env.dev]` has a local one) |

