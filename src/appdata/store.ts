// App Data storage: shards, the app_data control-plane row, and schema changes on publish.
// Design: docs/specs/2026-12-06-app-data-tables.md, sections 4, 5 and 13.
import type { Env } from "../env";
import { now } from "../env";
import { ApiError, err } from "../errors";
import { randomId, sha256Hex } from "../util";
import type { Column, Table, Tables } from "./schema";

const DAY = 86_400_000;
/** How long removed columns and tables (and a deleted app's tables) are kept before they're dropped. */
export const KEEP_MS = 30 * DAY;
/** Audit rows are kept this long (decision 4). */
export const AUDIT_MS = 400 * DAY;
/** Copies of a table bigger than this are refused in the first release (decision 5). */
export const MAX_REBUILD_ROWS = 20_000;
/** Guard constraints per shard: one per batch item, plus "row_limit" (item 0). */
export const MAX_BATCH = 50;
/** Files a batch can attach (one guard each, in _file_guard). */
export const MAX_FILE_GUARDS = 50;
/** A publish holding the schema lock longer than this is assumed to have died. */
const LOCK_MS = 5 * 60_000;

export interface AppDataRow {
  site_id: string;
  shard: number;
  site_key: string;
  schema: string;
  schema_hash: string;
  state: "ready" | "migrating" | "dropping";
  rows: number;
  bytes: number;
  row_limit: number;
  created_at: number;
  updated_at: number;
}

// ---------------------------------------------------------------------------
// Shards
// ---------------------------------------------------------------------------

/** The App Data databases bound to this Worker, by number (APPDATA_0, APPDATA_1, ...). */
export function shards(env: Env): number[] {
  return Object.keys(env)
    .map((k) => /^APPDATA_(\d+)$/.exec(k)?.[1])
    .filter((n): n is string => n !== undefined && !!(env as unknown as Record<string, unknown>)[`APPDATA_${n}`])
    .map(Number)
    .sort((a, b) => a - b);
}

export function shardDb(env: Env, shard: number): D1Database {
  const db = (env as unknown as Record<string, D1Database | undefined>)[`APPDATA_${shard}`];
  if (!db) throw notSetUp();
  return db;
}

export const notSetUp = () =>
  err(503, "not_available", "Tables aren't set up on this Formelab server yet.", "Ask a Formelab admin to bind an App Data database (APPDATA_0).");

const ready = new Set<string>();

/** The shard's own tables: the batch guard, per-app row counts and schema history. Made once per isolate. */
export async function ensureShard(db: D1Database, shard: number) {
  if (ready.has(String(shard))) return;
  const checks = Array.from({ length: MAX_BATCH }, (_, i) => `CONSTRAINT batch_item_${i + 1} CHECK (item <> ${i + 1})`).join(", ");
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS _guard (item INTEGER NOT NULL, CONSTRAINT row_limit CHECK (item <> 0), ${checks})`),
    db.prepare("CREATE TABLE IF NOT EXISTS _counts (site_key TEXT PRIMARY KEY, rows INTEGER NOT NULL DEFAULT 0)"),
    db.prepare(
      "CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, site_key TEXT NOT NULL, at INTEGER NOT NULL, from_hash TEXT, to_hash TEXT NOT NULL, statements TEXT NOT NULL, by TEXT NOT NULL)",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS _migrations_site ON _migrations (site_key, at)"),
    // Access grants (actions spec, section 8): a row shared with one person until expires_at.
    db.prepare(
      "CREATE TABLE IF NOT EXISTS _grants (site_key TEXT NOT NULL, tbl TEXT NOT NULL, row_id TEXT NOT NULL, email TEXT NOT NULL, level TEXT NOT NULL, expires_at INTEGER NOT NULL, granted_by TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL, PRIMARY KEY (site_key, tbl, email, row_id))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS _grants_expiry ON _grants (expires_at)"),
    // Idempotency keys of action runs (section 6.4), kept a day.
    db.prepare(
      "CREATE TABLE IF NOT EXISTS _action_keys (site_key TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL, email TEXT NOT NULL, result TEXT, at INTEGER NOT NULL, PRIMARY KEY (site_key, action, email, key))",
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS _action_keys_at ON _action_keys (at)"),
    // Scheduled jobs (docs/specs/2026-12-06-scheduled-jobs.md, section 6): one pending (or paused) run per job and row.
    db.prepare(
      "CREATE TABLE IF NOT EXISTS _jobs (id TEXT PRIMARY KEY, site_key TEXT NOT NULL, job TEXT NOT NULL, row_id TEXT NOT NULL, due_at INTEGER NOT NULL, input TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, progress TEXT, reason TEXT, scheduled_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    ),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS _jobs_one_pending ON _jobs (site_key, job, row_id) WHERE status IN ('pending', 'paused')"),
    db.prepare("CREATE INDEX IF NOT EXISTS _jobs_due ON _jobs (status, due_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS _jobs_site ON _jobs (site_key, status, due_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS _jobs_row ON _jobs (site_key, row_id)"),
    // App Files (docs/specs/2026-12-19-app-files.md, section 5): one row per uploaded file; the bytes are in the FILES bucket.
    db.prepare(
      "CREATE TABLE IF NOT EXISTS _files (id TEXT PRIMARY KEY, site_key TEXT NOT NULL, status TEXT NOT NULL, tbl TEXT, row_id TEXT, col TEXT, name TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at INTEGER NOT NULL, attached_at INTEGER, deleted_at INTEGER, purge_after INTEGER)",
    ),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS _files_slot ON _files (site_key, tbl, row_id, col) WHERE status = 'attached'"),
    db.prepare("CREATE INDEX IF NOT EXISTS _files_purge ON _files (status, purge_after)"),
    db.prepare("CREATE INDEX IF NOT EXISTS _files_site ON _files (site_key, status, created_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS _file_guard (item INTEGER NOT NULL, ${Array.from({ length: MAX_FILE_GUARDS }, (_, i) => `CONSTRAINT file_item_${i + 1} CHECK (item <> ${i + 1})`).join(", ")})`),
  ]);
  ready.add(String(shard));
}

/** The guard after a conditional write: breaks constraint batch_item_<item> when it changed nothing. */
export const guard = (db: D1Database, item: number) => db.prepare("INSERT INTO _guard (item) SELECT ? WHERE changes() = 0").bind(item);
/** The same for attaching a file: breaks file_item_<item>. */
export const fileGuard = (db: D1Database, item: number) => db.prepare("INSERT INTO _file_guard (item) SELECT ? WHERE changes() = 0").bind(item);

// ---------------------------------------------------------------------------
// Names: only ever built from validated names (schema.ts) and the random site_key.
// ---------------------------------------------------------------------------

export const q = (name: string) => `"${name}"`;
export const tableName = (key: string, table: string) => `t_${key}_${table}`;
export const auditName = (key: string) => `a_${key}`;
/** The audit table: per write, who, through what and which columns; vals and outcome are for actions. */
export const auditTableSql = (key: string) => [
  `CREATE TABLE ${q(auditName(key))} (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL, client TEXT, op TEXT NOT NULL, tbl TEXT NOT NULL, row_id TEXT, columns TEXT, vals TEXT, outcome TEXT)`,
  `CREATE INDEX ${q(`${auditName(key)}_row`)} ON ${q(auditName(key))} (tbl, row_id, at)`,
  `CREATE INDEX ${q(`${auditName(key)}_at`)} ON ${q(auditName(key))} (at)`,
];
const indexName = (key: string, table: string, cols: string[]) => `i_${key}_${table}__${cols.join("__")}`;
const uniqueName = (key: string, table: string, col: string) => `u_${key}_${table}__${col}`;

const SYSTEM_COLUMN_SQL = ["id", "created_at", "updated_at", "created_by", "updated_by", "_version"];

export const sqlType = (c: Column) => (c.type === "integer" || c.type === "boolean" || c.type === "timestamp" ? "INTEGER" : c.type === "real" ? "REAL" : "TEXT");

/** A literal for a DDL DEFAULT (DDL can't take bound values). Values were checked by parseTables. */
function literal(c: Column): string | null {
  const v = c.default;
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return String(c.type === "timestamp" ? Math.round(v) : v);
  if (c.type === "timestamp") return String(Date.parse(v));
  return `'${(c.type === "email" ? v.trim().toLowerCase() : v).replace(/'/g, "''")}'`;
}

function columnSql(key: string, name: string, c: Column): string {
  let s = `${q(name)} ${sqlType(c)}`;
  const d = literal(c);
  if (d !== null) s += ` DEFAULT ${d}`;
  if (c.type === "ref") s += ` REFERENCES ${q(tableName(key, c.table!))}(${q("id")}) ON DELETE ${(c.on_delete ?? "restrict").replace("_", " ").toUpperCase()}`;
  return s;
}

/** The indexes a table gets: declared ones, one per ref column and owner column, and on the times. */
export function wantedIndexes(t: Table): string[][] {
  const out: string[][] = [...(t.indexes ?? [])];
  const add = (cols: string[]) => {
    if (!out.some((ix) => ix[0] === cols[0] && ix.length >= cols.length && cols.every((c, i) => ix[i] === c))) out.push(cols);
  };
  for (const [name, c] of Object.entries(t.columns)) if (c.type === "ref") add([name]);
  if (t.owner_column) add([t.owner_column]);
  add(["updated_at"]);
  add(["created_at"]);
  return out;
}

/** Whether `col` can lead an ORDER BY: it starts an index (declared or automatic), or is the id. */
export const sortable = (t: Table, col: string) => col === "id" || wantedIndexes(t).some((ix) => ix[0] === col);

// ---------------------------------------------------------------------------
// The control-plane row
// ---------------------------------------------------------------------------

export async function appDataOf(env: Env, siteId: string): Promise<AppDataRow | null> {
  return env.DB.prepare("SELECT * FROM app_data WHERE site_id = ? AND state <> 'dropping'").bind(siteId).first<AppDataRow>();
}

export const schemaOf = (row: AppDataRow) => JSON.parse(row.schema) as Tables;

/** Stable JSON (sorted keys), so the same declaration always hashes the same. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

// ---------------------------------------------------------------------------
// Schema changes (section 5)
// ---------------------------------------------------------------------------

interface Physical {
  tables: Map<string, Map<string, string>>; // declared table name -> column -> SQL type
  indexes: Set<string>;
  /** Removed tables still kept: physical name -> column -> SQL type. */
  kept: Map<string, Map<string, string>>;
}

const STAMP_RE = /^[a-z0-9]+$/;
/** The newest kept copy named `prefix` + a time stamp, if any. */
function newestKept(names: Iterable<string>, prefix: string): string | null {
  const found = [...names].filter((n) => n.startsWith(prefix) && STAMP_RE.test(n.slice(prefix.length)));
  return found.sort((a, b) => parseInt(b.slice(prefix.length), 36) - parseInt(a.slice(prefix.length), 36))[0] ?? null;
}

async function physical(db: D1Database, key: string): Promise<Physical> {
  const prefix = `t_${key}_`;
  const { results } = await db
    .prepare(
      `SELECT m.name AS tbl, p.name AS col, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p
       WHERE m.type = 'table' AND substr(m.name, 1, ?1) = ?2`,
    )
    .bind(prefix.length, prefix)
    .all<{ tbl: string; col: string; type: string }>();
  const tables = new Map<string, Map<string, string>>();
  for (const r of results) {
    const name = r.tbl.slice(prefix.length);
    if (!tables.has(name)) tables.set(name, new Map());
    tables.get(name)!.set(r.col, r.type.toUpperCase());
  }
  const idx = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND (substr(name, 1, ?1) = ?2 OR substr(name, 1, ?1) = ?3)")
    .bind(key.length + 3, `i_${key}_`, `u_${key}_`)
    .all<{ name: string }>();
  const keptPrefix = `_dropped_${key}_`;
  const { results: keptCols } = await db
    .prepare(
      `SELECT m.name AS tbl, p.name AS col, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p
       WHERE m.type = 'table' AND substr(m.name, 1, ?1) = ?2`,
    )
    .bind(keptPrefix.length, keptPrefix)
    .all<{ tbl: string; col: string; type: string }>();
  const kept = new Map<string, Map<string, string>>();
  for (const r of keptCols) {
    if (!kept.has(r.tbl)) kept.set(r.tbl, new Map());
    kept.get(r.tbl)!.set(r.col, r.type.toUpperCase());
  }
  return { tables, indexes: new Set(idx.results.map((r) => r.name)), kept };
}

/** What a publish would change, worked out before anything is written. */
export interface SchemaPlan {
  siteId: string;
  shard: number;
  key: string;
  isNew: boolean;
  fromHash: string | null;
  toHash: string;
  schema: string;
  /** Made before the new version goes live: new tables, columns and indexes. */
  additive: string[];
  /** Made after it's live: removed columns and tables, renamed and kept 30 days. */
  destructive: string[];
  /** What the destructive part loses, in plain words, for the confirmation. */
  lost: string[];
  confirmHash: string | null;
  changed: boolean;
}

const refuse = (message: string, hint: string) => err(400, "schema_change_refused", message, hint);
const SHAPE_HINT = "Add a new column with the new settings instead, copy the values across, then remove the old column in a later publish.";

/**
 * Works out the schema change for a publish: compares the declaration with what was last applied
 * (for what's lost and what must be checked) and with the shard's actual tables (for what to make,
 * so a publish that failed half way is finished by the next one). Refuses what the first release
 * can't do, and checks narrowing changes against the rows already there.
 */
export async function planSchema(env: Env, siteId: string, next: Tables | null): Promise<SchemaPlan | null> {
  const row = await appDataOf(env, siteId);
  if (!row && !next) return null;
  const shard = row?.shard ?? (await pickShard(env));
  const db = shardDb(env, shard);
  await ensureShard(db, shard);
  const key = row?.site_key ?? randomId("", 10);
  const prev: Tables = row ? schemaOf(row) : {};
  const want: Tables = next ?? {};
  const schema = stable(want);
  const toHash = (await sha256Hex(schema)).slice(0, 32);
  const phys: Physical = row ? await physical(db, key) : { tables: new Map(), indexes: new Set<string>(), kept: new Map() };
  let restoring = false;
  const additive: string[] = [];
  const destructive: string[] = [];
  const lost: string[] = [];
  const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;
  const stamp = now().toString(36);

  for (const [name, t] of Object.entries(want)) {
    const T = q(tableName(key, name));
    const have = phys.tables.get(name);
    const old = prev[name];
    if (!have) {
      const cols = Object.entries(t.columns).map(([c, col]) => columnSql(key, c, col));
      additive.push(
        `CREATE TABLE ${T} (${q("id")} TEXT PRIMARY KEY, ${q("created_at")} INTEGER NOT NULL, ${q("updated_at")} INTEGER NOT NULL, ` +
          `${q("created_by")} TEXT NOT NULL, ${q("updated_by")} TEXT NOT NULL, ${q("_version")} INTEGER NOT NULL DEFAULT 1, ${cols.join(", ")}) STRICT`,
      );
      // A table removed in the last 30 days comes back with its rows (the columns both have).
      const keptName = newestKept(phys.kept.keys(), `_dropped_${key}_${name}_`);
      if (keptName) {
        const n = await count(`SELECT COUNT(*) AS n FROM ${q(keptName)}`);
        if (n > MAX_REBUILD_ROWS) throw refuse(`Bringing back ${name} means copying its ${n} rows, and copies of more than ${MAX_REBUILD_ROWS} rows aren't supported yet.`, "Use a new table name instead.");
        const keptCols = phys.kept.get(keptName)!;
        const common = [...SYSTEM_COLUMN_SQL, ...Object.keys(t.columns)].filter((c) => keptCols.has(c) && (c in t.columns ? keptCols.get(c) === sqlType(t.columns[c]!) : true));
        additive.push(`INSERT INTO ${T} (${common.map(q).join(", ")}) SELECT ${common.map(q).join(", ")} FROM ${q(keptName)}`, `DROP TABLE ${q(keptName)}`);
        restoring = true;
      }
    } else {
      const rows = await count(`SELECT COUNT(*) AS n FROM ${T}`);
      for (const [c, col] of Object.entries(t.columns)) {
        const before = old?.columns[c];
        const physType = have.get(c);
        if (physType && physType !== sqlType(col)) throw refuse(`Changing the type of ${name}.${c} isn't supported yet.`, SHAPE_HINT);
        if (before && before.type !== col.type) throw refuse(`Changing the type of ${name}.${c} (${before.type} to ${col.type}) isn't supported yet.`, SHAPE_HINT);
        if (before?.type === "ref" && (before.table !== col.table || (before.on_delete ?? "restrict") !== (col.on_delete ?? "restrict"))) {
          throw refuse(`Changing what ${name}.${c} points to, or what happens when that row is deleted, isn't supported yet.`, SHAPE_HINT);
        }
        if (!physType) {
          if (col.required && col.default === undefined && rows > 0) {
            throw refuse(`The new column ${name}.${c} is required but has no default, and ${name} already has rows.`, "Give it a default, or add it as optional, fill it in, then make it required.");
          }
          // A column removed in the last 30 days comes back with its values.
          const keptCol = newestKept(have.keys(), `_dropped_${c}_`);
          if (keptCol && have.get(keptCol) === sqlType(col)) additive.push(`ALTER TABLE ${T} RENAME COLUMN ${q(keptCol)} TO ${q(c)}`);
          else additive.push(`ALTER TABLE ${T} ADD COLUMN ${columnSql(key, c, col)}`);
          continue;
        }
        if (!rows) continue;
        // Narrowing: allowed only when every row already fits (checks are the server's, not SQL's).
        const C = q(c);
        const checks: [boolean, string, unknown[], string][] = [
          [!!col.required && !before?.required, `${C} IS NULL`, [], "are empty"],
          [!!col.enum && (!before?.enum || before.enum.some((v) => !col.enum!.includes(v))), `${C} IS NOT NULL AND ${C} NOT IN (SELECT value FROM json_each(?))`, [JSON.stringify(col.enum)], `aren't one of ${col.enum?.join(", ")}`],
          [col.type === "text" && col.max !== undefined && col.max < (before?.max ?? Infinity), `length(${C}) > ?`, [col.max], `are longer than ${col.max} characters`],
          [col.type === "text" && col.min !== undefined && col.min > (before?.min ?? -Infinity), `length(${C}) < ?`, [col.min], `are shorter than ${col.min} characters`],
          [col.type !== "text" && col.max !== undefined && col.max < (before?.max ?? Infinity), `${C} > ?`, [col.max], `are above ${col.max}`],
          [col.type !== "text" && col.min !== undefined && col.min > (before?.min ?? -Infinity), `${C} < ?`, [col.min], `are below ${col.min}`],
        ];
        for (const [applies, where, binds, what] of checks) {
          if (!applies) continue;
          const n = await count(`SELECT COUNT(*) AS n FROM ${T} WHERE ${where}`, ...binds);
          if (n) throw refuse(`${n} ${n === 1 ? "row" : "rows"} of ${name} ${n === 1 ? what.replace(/^are/, "is").replace(/^aren't/, "isn't") : what} in ${c}, so the new rule for ${c} can't apply yet.`, "Fix those rows first, or keep the old rule.");
        }
        if (col.unique && !before?.unique) {
          const n = await count(`SELECT COUNT(*) AS n FROM (SELECT ${C} FROM ${T} WHERE ${C} IS NOT NULL GROUP BY ${C} HAVING COUNT(*) > 1)`);
          if (n) throw refuse(`${name}.${c} can't be unique yet: ${n} ${n === 1 ? "value appears" : "values appear"} more than once.`, "Fix the duplicates first.");
        }
      }
    }
    // Indexes: unique ones per column, then the rest.
    const wanted = new Map<string, string>();
    for (const [c, col] of Object.entries(t.columns)) if (col.unique) wanted.set(uniqueName(key, name, c), `CREATE UNIQUE INDEX ${q(uniqueName(key, name, c))} ON ${T} (${q(c)})`);
    for (const ix of wantedIndexes(t)) wanted.set(indexName(key, name, ix), `CREATE INDEX ${q(indexName(key, name, ix))} ON ${T} (${ix.map(q).join(", ")})`);
    for (const [n, sql] of wanted) if (!phys.indexes.has(n)) additive.push(sql);
    for (const n of phys.indexes) if ((n.startsWith(`i_${key}_${name}__`) || n.startsWith(`u_${key}_${name}__`)) && !wanted.has(n)) additive.unshift(`DROP INDEX ${q(n)}`);

    // Columns removed from a kept table: renamed and kept 30 days.
    for (const c of Object.keys(old?.columns ?? {})) {
      if (t.columns[c] || !have?.has(c)) continue;
      if (old!.columns[c]!.type === "ref") throw refuse(`Removing the link column ${name}.${c} isn't supported yet.`, "Keep the column in formelab.json for now.");
      destructive.push(`ALTER TABLE ${T} RENAME COLUMN ${q(c)} TO ${q(`_dropped_${c}_${stamp}`)}`);
      lost.push(`the column ${name}.${c} and its values`);
    }
  }

  // Tables removed: kept 30 days under another name (a copy without links when it links elsewhere).
  const removed = Object.keys(prev).filter((n) => !want[n] && phys.tables.has(n));
  for (const name of removed) {
    const T = q(tableName(key, name));
    const kept = q(`_dropped_${key}_${name}_${stamp}`);
    const links = Object.values(prev[name]!.columns).some((c) => c.type === "ref" && want[c.table!]);
    const n = await count(`SELECT COUNT(*) AS n FROM ${T}`);
    if (links) {
      if (n > MAX_REBUILD_ROWS) throw refuse(`Removing ${name} means copying its ${n} rows, and copies of more than ${MAX_REBUILD_ROWS} rows aren't supported yet.`, "Keep the table for now.");
      destructive.push(`CREATE TABLE ${kept} AS SELECT * FROM ${T}`, `DROP TABLE ${T}`);
    } else {
      destructive.push(`ALTER TABLE ${T} RENAME TO ${kept}`);
    }
    lost.push(`the table ${name} and its ${n} ${n === 1 ? "row" : "rows"}`);
  }
  if (destructive.length) destructive.unshift("PRAGMA defer_foreign_keys = ON");
  if (restoring) additive.unshift("PRAGMA defer_foreign_keys = ON");
  if (!row) {
    additive.unshift(...auditTableSql(key));
  } else {
    // Audit tables made before actions get their two new columns.
    const { results: auditCols } = await db.prepare("SELECT name FROM pragma_table_info(?)").bind(auditName(key)).all<{ name: string }>();
    if (auditCols.length && !auditCols.some((c) => c.name === "vals")) {
      additive.push(`ALTER TABLE ${q(auditName(key))} ADD COLUMN vals TEXT`, `ALTER TABLE ${q(auditName(key))} ADD COLUMN outcome TEXT`);
    }
  }
  const confirmHash = lost.length ? (await sha256Hex(`${siteId}\n${row?.schema_hash}\n${toHash}\n${lost.join("\n")}`)).slice(0, 12) : null;
  return {
    siteId,
    shard,
    key,
    isNew: !row,
    fromHash: row?.schema_hash ?? null,
    toHash,
    schema,
    additive,
    destructive,
    lost,
    confirmHash,
    changed: !row || row.schema_hash !== toHash || additive.length > 0,
  };
}

/** The refusal for a change that loses data, naming what's lost and the hash that confirms it. */
export function confirmSchema(plan: SchemaPlan, isOwner: boolean): ApiError {
  const list = plan.lost.join("; ");
  if (!isOwner) {
    return err(403, "owner_must_confirm", `This publish removes ${list}. Only the app's owner can publish a change that removes data.`, "Ask the app's owner to publish this version, or keep those tables and columns in formelab.json.", { lost: plan.lost });
  }
  return err(
    409,
    "confirm_schema",
    `This publish removes ${list}. Removed data is kept for 30 days, and publishing the old formelab.json again within that time brings it back.`,
    `Ask the person whether to remove it. Only if they say yes, publish again with confirm_schema set to "${plan.confirmHash}".`,
    { title: "This publish removes data", lost: plan.lost, confirm_schema: plan.confirmHash },
  );
}

async function pickShard(env: Env): Promise<number> {
  const list = shards(env);
  if (!list.length) throw notSetUp();
  if (list.length === 1) return list[0]!;
  const { results } = await env.DB.prepare("SELECT shard, SUM(bytes) AS bytes FROM app_data GROUP BY shard").all<{ shard: number; bytes: number }>();
  const used = new Map(results.map((r) => [r.shard, r.bytes]));
  return list.reduce((best, s) => ((used.get(s) ?? 0) < (used.get(best) ?? 0) ? s : best), list[0]!);
}

/**
 * Takes the app's schema lock and makes the additive part (before the new version goes live).
 * A new app gets its app_data row here.
 */
export async function applyAdditive(env: Env, plan: SchemaPlan) {
  const t = now();
  if (plan.isNew) {
    const res = await env.DB.prepare(
      `INSERT INTO app_data (site_id, shard, site_key, schema, schema_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, '{}', 'new', 'migrating', ?, ?) ON CONFLICT(site_id) DO NOTHING`,
    )
      .bind(plan.siteId, plan.shard, plan.key, t, t)
      .run();
    if (!res.meta.changes) throw busy();
  } else {
    const res = await env.DB.prepare(
      "UPDATE app_data SET state = 'migrating', updated_at = ? WHERE site_id = ? AND schema_hash = ? AND (state = 'ready' OR updated_at < ?)",
    )
      .bind(t, plan.siteId, plan.fromHash, t - LOCK_MS)
      .run();
    if (!res.meta.changes) throw busy();
  }
  const db = shardDb(env, plan.shard);
  try {
    const stmts = plan.additive.map((s) => db.prepare(s));
    if (plan.isNew) stmts.push(db.prepare("INSERT INTO _counts (site_key, rows) VALUES (?, 0) ON CONFLICT(site_key) DO NOTHING").bind(plan.key));
    if (stmts.length) await db.batch(stmts);
  } catch (e) {
    await unlock(env, plan);
    console.error("app data: schema change failed", e instanceof Error ? e.message : "");
    throw err(500, "schema_change_failed", "Formelab couldn't change this app's tables, so the publish was stopped and the live version is unchanged.", "Publish again. If it keeps failing, simplify the change.");
  }
}

/** Releases the lock without recording a change (the publish failed after applyAdditive). */
export async function unlock(env: Env, plan: SchemaPlan) {
  await env.DB.prepare("UPDATE app_data SET state = 'ready' WHERE site_id = ? AND state = 'migrating'").bind(plan.siteId).run();
}

/**
 * After the new version is live: records the schema, then removes what's gone (renamed and kept).
 * A failure in the removal leaves the old columns in place, unused; the next publish tries nothing
 * more with them, and nothing reads them.
 */
export async function finishSchema(env: Env, plan: SchemaPlan, by: string) {
  const t = now();
  await env.DB.prepare("UPDATE app_data SET schema = ?, schema_hash = ?, state = 'ready', updated_at = ? WHERE site_id = ?")
    .bind(plan.schema, plan.toHash, t, plan.siteId)
    .run();
  const db = shardDb(env, plan.shard);
  try {
    if (plan.destructive.length) await db.batch(plan.destructive.map((s) => db.prepare(s)));
  } catch (e) {
    console.error("app data: removing columns or tables failed", e instanceof Error ? e.message : "");
  }
  if (plan.additive.length || plan.destructive.length) {
    await db
      .prepare("INSERT INTO _migrations (site_key, at, from_hash, to_hash, statements, by) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(plan.key, t, plan.fromHash, plan.toHash, JSON.stringify([...plan.additive, ...plan.destructive]), by)
      .run();
  }
}

const busy = () => err(409, "conflict", "This app's tables are being changed by another publish.", "Wait a moment and publish again.");

/** App deleted: its tables are renamed away at once (unreachable) and dropped after 30 days. */
export async function dropAppData(env: Env, siteId: string) {
  const row = await env.DB.prepare("SELECT * FROM app_data WHERE site_id = ?").bind(siteId).first<AppDataRow>();
  if (!row || row.state === "dropping") return;
  await env.DB.prepare("UPDATE app_data SET state = 'dropping', updated_at = ? WHERE site_id = ?").bind(now(), siteId).run();
  const db = shardDb(env, row.shard);
  const stamp = now().toString(36);
  const phys = await physical(db, row.site_key);
  const stmts = [db.prepare("PRAGMA defer_foreign_keys = ON")];
  for (const name of phys.tables.keys()) stmts.push(db.prepare(`ALTER TABLE ${q(tableName(row.site_key, name))} RENAME TO ${q(`_dropped_${row.site_key}_${name}_${stamp}`)}`));
  stmts.push(db.prepare(`ALTER TABLE ${q(auditName(row.site_key))} RENAME TO ${q(`_dropped_${row.site_key}__audit_${stamp}`)}`));
  stmts.push(db.prepare("DELETE FROM _counts WHERE site_key = ?").bind(row.site_key));
  stmts.push(db.prepare("DELETE FROM _grants WHERE site_key = ?").bind(row.site_key), db.prepare("DELETE FROM _action_keys WHERE site_key = ?").bind(row.site_key));
  // Nothing runs for a deleted app.
  stmts.push(db.prepare("DELETE FROM _jobs WHERE site_key = ?").bind(row.site_key));
  // Its files are purged by the cron (src/appdata/files.ts), at once rather than after the grace period.
  stmts.push(db.prepare("UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?1 WHERE site_key = ?2").bind(now(), row.site_key));
  await db.batch(stmts);
}

/**
 * Hourly (automations' housekeeping): drops what was kept 30 days, prunes audit past 400 days,
 * refreshes row counts, and cleans up after publishes of new apps that never finished.
 */
export async function appDataHousekeeping(env: Env) {
  const t = now();
  const { results: apps } = await env.DB.prepare("SELECT * FROM app_data").all<AppDataRow>();
  for (const s of shards(env)) {
    const db = shardDb(env, s);
    await ensureShard(db, s);
    const stmts: D1PreparedStatement[] = [];
    const old = (name: string) => {
      const m = /_([a-z0-9]+)$/.exec(name);
      return !!m && t - parseInt(m[1]!, 36) > KEEP_MS;
    };
    const { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 9) = '_dropped_'").all<{ name: string }>();
    for (const { name } of tables) if (old(name)) stmts.push(db.prepare(`DROP TABLE ${q(name)}`));
    const { results: cols } = await db
      .prepare("SELECT m.name AS tbl, p.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND substr(m.name, 1, 2) = 't_' AND substr(p.name, 1, 9) = '_dropped_'")
      .all<{ tbl: string; col: string }>();
    for (const { tbl, col } of cols) if (old(col)) stmts.push(db.prepare(`ALTER TABLE ${q(tbl)} DROP COLUMN ${q(col)}`));
    stmts.push(db.prepare("DELETE FROM _grants WHERE expires_at < ?").bind(t), db.prepare("DELETE FROM _action_keys WHERE at < ?").bind(t - DAY));
    // Finished job runs are kept 30 days for the Jobs list; the audit keeps their outcome longer.
    stmts.push(db.prepare("DELETE FROM _jobs WHERE status IN ('done', 'skipped', 'failed', 'cancelled') AND updated_at < ?").bind(t - KEEP_MS));
    for (const stmt of stmts) {
      try {
        await db.batch([db.prepare("PRAGMA defer_foreign_keys = ON"), stmt]);
      } catch (e) {
        console.error("app data housekeeping: drop failed", e instanceof Error ? e.message : "");
      }
    }
    for (const app of apps.filter((a) => a.shard === s && a.state !== "dropping")) {
      const phys = await physical(db, app.site_key);
      const names = [...phys.tables.keys()];
      let rows = 0;
      if (names.length) {
        const r = await db.prepare(`SELECT ${names.map((n) => `(SELECT COUNT(*) FROM ${q(tableName(app.site_key, n))})`).join(" + ")} AS n`).first<{ n: number }>();
        rows = r?.n ?? 0;
      }
      await db.batch([
        db.prepare(`DELETE FROM ${q(auditName(app.site_key))} WHERE at < ?`).bind(t - AUDIT_MS),
        db.prepare("INSERT INTO _counts (site_key, rows) VALUES (?1, ?2) ON CONFLICT(site_key) DO UPDATE SET rows = ?2").bind(app.site_key, rows),
      ]);
      await env.DB.prepare("UPDATE app_data SET rows = ? WHERE site_id = ?").bind(rows, app.site_id).run();
    }
  }
  // Apps deleted 30 days ago, and new apps whose first publish never finished.
  await env.DB.prepare("DELETE FROM app_data WHERE state = 'dropping' AND updated_at < ?").bind(t - KEEP_MS).run();
  const { results: orphans } = await env.DB.prepare("SELECT site_id FROM app_data WHERE state <> 'dropping' AND created_at < ? AND site_id NOT IN (SELECT id FROM sites)")
    .bind(t - DAY)
    .all<{ site_id: string }>();
  for (const o of orphans) await dropAppData(env, o.site_id);
}
