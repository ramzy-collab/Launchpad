// App Data reads and writes: the query language compiled to parameterized SQL, with each person's
// access added on the server. Design: docs/specs/2026-12-06-app-data-tables.md, sections 6 to 9.
import type { Env } from "../env";
import { now } from "../env";
import { ApiError, err } from "../errors";
import { flagOnForOwner } from "../flags";
import type { Rules, Who } from "../rules";
import type { SiteRow } from "../sites";
import { b64decode, b64url, sortableId } from "../util";
import { checkValue, fromStored, PERSON_COLUMNS, roleEntry, SYSTEM_COLUMNS, tableLevel, type Column, type Op, type Table, type Tables } from "./schema";
import { appDataOf, auditName, ensureShard, guard, MAX_BATCH, q, schemaOf, shardDb, sortable, tableName, type AppDataRow } from "./store";
import { auditFileOps, explainFile, failedFileGuard, fileDeletes, fileWrites, withFiles, type FileGuardInfo, type FileOp } from "./files";

export const MAX_LIMIT = 200;
export const DEFAULT_LIMIT = 50;
export const MAX_CONDITIONS = 10;
export const MAX_IN = 50;
export const MAX_OR = 5;
export const MAX_INCLUDES = 3;
export const MAX_INCLUDE_LIMIT = 20;
export const MAX_GROUPS = 200;
export const MAX_ROW_BYTES = 64 * 1024;
/** Calls per person per app per minute (decision 2). */
export const DB_PER_MINUTE = 120;

/** Who is calling, and through what (for access, provenance and the audit). */
export interface Caller {
  who: Who;
  /** app: the app's page; ai: an AI tool (never sees or filters on gmail columns); automation, import and job: the platform. */
  via: "app" | "ai" | "automation" | "import" | "job";
  /** The AI tool's name, for the audit. */
  client?: string | null;
  /** An AI tool every source mailbox lets see gmail columns (src/gmailai.ts). Reading only. */
  mail?: boolean;
  /** Who the audit and created_by/updated_by name: an email, "guest", or formelab:automation:<name>. */
  actor: string;
}

const platform = (c: Caller) => c.via === "automation" || c.via === "import" || c.via === "job";

export interface AppDb {
  env: Env;
  site: Pick<SiteRow, "id" | "owner_email">;
  row: AppDataRow;
  tables: Tables;
  db: D1Database;
  key: string;
  /** Tables whose rows can be shared for a while with access grants (formelab.json "grants"). */
  grants: Set<string>;
}

/** The app's tables, if it has any and Tables is on for its owner. `rules` turns on its access grants. */
export async function openDb(env: Env, site: Pick<SiteRow, "id" | "owner_email">, rules?: Rules | null): Promise<AppDb> {
  if (!(await flagOnForOwner(env, "app_tables", site.owner_email))) {
    throw err(404, "not_available", "Tables aren't available to this app.", "Ask a Formelab admin to turn on Tables for the app's owner.");
  }
  const row = await appDataOf(env, site.id);
  if (!row) throw err(404, "no_tables", "This app has no tables.", "Declare them in formelab.json (\"tables\") and publish the app again.");
  const db = shardDb(env, row.shard);
  await ensureShard(db, row.shard);
  const grants = new Set(rules && "records" in rules ? Object.keys(rules.grants ?? {}) : []);
  return { env, site, row, tables: schemaOf(row), db, key: row.site_key, grants };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const HINT = "The guide's Tables section shows how to call formelab.db.";
const bad = (message: string, hint = HINT) => err(400, "bad_request", message, hint);
const notAllowed = (message: string, hint = "The app's access rules (formelab.json) don't let your role do that. Ask the app's owner.") => err(403, "not_allowed", message, hint);
const notFound = (table: string, id: string) => err(404, "not_found", `There's no ${table} row ${id} that you can see.`, "Check the id; the row may have been deleted.");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => JSON.stringify(v)?.slice(0, 60) ?? String(v);

// ---------------------------------------------------------------------------
// Columns and access
// ---------------------------------------------------------------------------

/** System columns, typed for filters and results. */
const SYSTEM: Record<string, Column> = {
  id: { type: "ref" },
  created_at: { type: "timestamp" },
  updated_at: { type: "timestamp" },
  created_by: { type: "text" },
  updated_by: { type: "text" },
  _version: { type: "integer" },
};

function table(a: AppDb, name: unknown): [string, Table] {
  if (typeof name !== "string" || !Object.hasOwn(a.tables, name)) {
    throw bad(`This app has no table called ${show(name)}. Its tables: ${Object.keys(a.tables).join(", ")}.`);
  }
  return [name, a.tables[name]!];
}

/** The columns this caller may see: hidden ones for their role go, and gmail ones for AI tools. */
export function visibleColumns(t: Table, c: Caller): string[] {
  const role = c.who.manages || platform(c) ? null : c.who.guest ? "guest" : c.who.role;
  const hidden = new Set<string>(roleEntry(t.hidden, role) ?? []);
  // Who made or changed a row is an email: never for people who aren't signed in.
  if (c.who.guest) for (const p of PERSON_COLUMNS) hidden.add(p);
  return [...SYSTEM_COLUMNS, ...Object.keys(t.columns)].filter((n) => !hidden.has(n) && !(c.via === "ai" && !c.mail && t.columns[n]?.source === "gmail"));
}

export const colOf = (t: Table, name: string): Column | undefined => (Object.hasOwn(SYSTEM, name) ? SYSTEM[name] : t.columns[name]);

export function level(t: Table, op: Op, c: Caller) {
  return tableLevel(t, op, { manages: c.who.manages, guest: c.who.guest, role: c.who.role, system: platform(c) });
}

const nameOf = (a: AppDb, t: Table) => Object.keys(a.tables).find((n) => a.tables[n] === t)!;

/**
 * Rows of a table with an owner_column that are the person's: theirs, or shared with them by an
 * unexpired access grant (section 8 of the actions spec) at `op` level ("write" grants include "read").
 */
function ownedRows(a: AppDb, tname: string, email: string, op: "read" | "write", grants = true): Compiled {
  const t = a.tables[tname]!;
  if (!grants || !a.grants.has(tname)) return { sql: `${q(t.owner_column!)} = ?`, binds: [email] };
  return {
    sql: `(${q(t.owner_column!)} = ? OR ${q("id")} IN (SELECT row_id FROM _grants WHERE site_key = ? AND tbl = ? AND email = ? AND expires_at > ? AND level IN (SELECT value FROM json_each(?))))`,
    binds: [email, a.key, tname, email, now(), JSON.stringify(op === "read" ? ["read", "write"] : ["write"])],
  };
}

/** SQL limiting rows to the caller's own, for "own" access: through owner_column, or the row owner_via points at. */
export function ownerPredicate(a: AppDb, t: Table, c: Caller, op: "read" | "write" = "read", grants = true): Compiled {
  const email = c.who.email;
  if (!email) return { sql: "0", binds: [] };
  if (t.owner_column) return ownedRows(a, nameOf(a, t), email, op, grants);
  const parent = t.columns[t.owner_via!]!.table!;
  const p = ownedRows(a, parent, email, op, grants);
  return { sql: `${q(t.owner_via!)} IN (SELECT ${q("id")} FROM ${q(tableName(a.key, parent))} WHERE ${p.sql})`, binds: p.binds };
}

/** The read filter for a table: null when the caller can't read it at all. */
export function readFilter(a: AppDb, t: Table, c: Caller): Compiled | null {
  const l = level(t, "read", c);
  if (l === "none") return null;
  return l === "own" ? ownerPredicate(a, t, c) : { sql: "1", binds: [] };
}

export function out(t: Table, raw: Record<string, unknown>, visible: string[]): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const n of visible) if (n in raw) row[n] = fromStored(colOf(t, n), raw[n]);
  return row;
}

// ---------------------------------------------------------------------------
// The query language (section 6.3)
// ---------------------------------------------------------------------------

/** A filter value as stored, or a refusal naming where it came from. */
export function filterValue(col: Column, v: unknown, where: string): string | number {
  const fail = (what: string) => bad(`${where} must be ${what}.`);
  switch (col.type) {
    case "integer":
    case "real":
      if (typeof v !== "number" || !Number.isFinite(v)) throw fail("a number");
      return v;
    case "boolean":
      if (typeof v !== "boolean") throw fail("true or false");
      return v ? 1 : 0;
    case "timestamp": {
      const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
      if (!Number.isFinite(ms)) throw fail("a time (milliseconds, or a date and time like 2026-12-06T09:30:00Z)");
      return Math.round(ms);
    }
    case "email":
      if (typeof v !== "string") throw fail("an email address");
      return v.trim().toLowerCase();
    default:
      if (typeof v !== "string") throw fail("text");
      return v;
  }
}

const OPERATORS = ["eq", "ne", "in", "lt", "lte", "gt", "gte", "null", "prefix"] as const;

export interface Compiled {
  sql: string;
  binds: unknown[];
}

/** Columns a caller may filter, sort or group on: visible, and not json. */
function usable(t: Table, c: Caller, name: string, where: string): Column {
  const col = colOf(t, name);
  if (!col || !visibleColumns(t, c).includes(name)) throw bad(`${where}: ${show(name)} isn't a column you can use here.`);
  if (col.type === "json") throw bad(`${where}: json columns like ${name} can't be filtered, sorted or grouped.`);
  return col;
}

/** File columns: only whether they're empty ({"null": true} or a null value). */
function fileFilter(col: Column, op: string, val: unknown, w: string) {
  if (col.type === "file" && !(op === "null" || ((op === "eq" || op === "ne") && val === null))) {
    throw bad(`${w}: file columns can only be filtered on whether they're empty, like {"null": true}.`);
  }
}

export function compileWhere(t: Table, c: Caller, where: unknown): Compiled {
  if (where === undefined || where === null) return { sql: "1", binds: [] };
  if (!isObject(where)) throw bad("where must be an object of columns, like {\"stage\": \"new\"}.");
  let conditions = 0;
  const binds: unknown[] = [];
  const one = (obj: Record<string, unknown>, at: string): string[] => {
    const parts: string[] = [];
    for (const [name, v] of Object.entries(obj)) {
      if (name === "or") continue;
      const w = `${at}.${name}`;
      const col = usable(t, c, name, at);
      const C = q(name);
      const ops: [string, unknown][] = isObject(v) ? Object.entries(v) : [["eq", v]];
      if (!ops.length) throw bad(`${w} is an empty object. Give a value, or an operator like {"in": [...]}.`);
      for (const [op, val] of ops) {
        if (++conditions > MAX_CONDITIONS) throw bad(`A query can have at most ${MAX_CONDITIONS} conditions.`);
        if (!(OPERATORS as readonly string[]).includes(op)) throw bad(`${w}.${op} isn't an operator. Use ${OPERATORS.join(", ")}.`);
        fileFilter(col, op, val, w);
        if (op === "null") {
          if (typeof val !== "boolean") throw bad(`${w}.null must be true or false.`);
          parts.push(`${C} IS ${val ? "" : "NOT "}NULL`);
        } else if ((op === "eq" || op === "ne") && val === null) {
          parts.push(`${C} IS ${op === "eq" ? "" : "NOT "}NULL`);
        } else if (op === "in") {
          if (!Array.isArray(val) || !val.length || val.length > MAX_IN) throw bad(`${w}.in must be a list of 1 to ${MAX_IN} values.`);
          parts.push(`${C} IN (SELECT value FROM json_each(?))`);
          binds.push(JSON.stringify(val.map((x, i) => filterValue(col, x, `${w}.in[${i}]`))));
        } else if (op === "prefix") {
          if (!["text", "email", "date", "ref"].includes(col.type)) throw bad(`${w}.prefix is for text columns.`);
          const p = filterValue(col, val, `${w}.prefix`) as string;
          parts.push(`substr(${C}, 1, ?) = ?`);
          binds.push([...p].length, p);
        } else {
          const sym = { eq: "=", ne: "IS NOT", lt: "<", lte: "<=", gt: ">", gte: ">=" }[op as "eq"];
          parts.push(`${C} ${sym} ?`);
          binds.push(filterValue(col, val, `${w}.${op}`));
        }
      }
    }
    return parts;
  };
  const parts = one(where, "where");
  if (where.or !== undefined) {
    if (!Array.isArray(where.or) || !where.or.length || where.or.length > MAX_OR || !where.or.every(isObject)) {
      throw bad(`where.or must be a list of 1 to ${MAX_OR} objects of columns.`);
    }
    const alts = where.or.map((o, i) => {
      if ("or" in o) throw bad("where.or can't hold another or.");
      const p = one(o, `where.or[${i}]`);
      return p.length ? `(${p.join(" AND ")})` : "1";
    });
    parts.push(`(${alts.join(" OR ")})`);
  }
  return { sql: parts.length ? parts.join(" AND ") : "1", binds };
}

interface OrderKey {
  col: string;
  desc: boolean;
}

function parseOrder(t: Table, c: Caller, order: unknown, where: string): OrderKey[] {
  const list = order === undefined ? ["-created_at"] : typeof order === "string" ? [order] : order;
  if (!Array.isArray(list) || list.length > 2 || !list.every((x) => typeof x === "string" && x.length > 0)) {
    throw bad(`${where} must be a list of at most 2 columns, like ["-updated_at"] ("-" for newest or largest first).`);
  }
  const keys = list.map((s) => ({ col: s.replace(/^-/, ""), desc: s.startsWith("-") }));
  for (const k of keys) {
    if (usable(t, c, k.col, where).type === "file") throw bad(`${where}: file columns like ${k.col} can't be sorted on.`);
    if (!sortable(t, k.col)) {
      throw bad(`${where}: ${k.col} can't be sorted on because it isn't the first column of an index.`, `Add an index starting with ${k.col} to the table in formelab.json, or sort on created_at or updated_at.`);
    }
  }
  if (!keys.some((k) => k.col === "id")) keys.push({ col: "id", desc: keys[0]?.desc ?? false });
  return keys;
}

/** Strictly after (in the sort's direction) a key's value, with NULL first in ascending order, as SQLite sorts. */
function after(k: OrderKey, v: unknown): Compiled {
  const C = q(k.col);
  if (v === null) return k.desc ? { sql: "0", binds: [] } : { sql: `${C} IS NOT NULL`, binds: [] };
  return k.desc ? { sql: `(${C} < ? OR ${C} IS NULL)`, binds: [v] } : { sql: `${C} > ?`, binds: [v] };
}

function keyset(keys: OrderKey[], values: unknown[]): Compiled {
  const alts: string[] = [];
  const binds: unknown[] = [];
  keys.forEach((k, i) => {
    const parts: string[] = [];
    for (let j = 0; j < i; j++) {
      parts.push(`${q(keys[j]!.col)} IS ?`);
      binds.push(values[j]);
    }
    const a = after(k, values[i]);
    parts.push(a.sql);
    binds.push(...a.binds);
    alts.push(`(${parts.join(" AND ")})`);
  });
  return { sql: `(${alts.join(" OR ")})`, binds };
}

const orderSql = (keys: OrderKey[]) => keys.map((k) => `${q(k.col)} ${k.desc ? "DESC" : "ASC"}`).join(", ");

// Cursors are signed, so a page can only continue a query the server itself paged.
async function cursorKey(env: Env) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`appdata-cursor:${env.SECRETS_KEK}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signCursor(a: AppDb, tname: string, keys: OrderKey[], values: unknown[]): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify({ o: keys.map((k) => (k.desc ? "-" : "") + k.col), v: values })));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await cursorKey(a.env), new TextEncoder().encode(`${a.key}:${tname}:${body}`)));
  return `${body}.${b64url(mac.slice(0, 16))}`;
}
async function readCursor(a: AppDb, tname: string, keys: OrderKey[], cursor: unknown): Promise<unknown[]> {
  const fail = () => bad("after isn't a cursor from this query. Pass the next value the previous page returned, with the same order.");
  if (typeof cursor !== "string" || cursor.length > 4096) throw fail();
  const [body, mac] = cursor.split(".");
  if (!body || !mac) throw fail();
  const unb64 = (s: string) => b64decode(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  let parsed: { o: string[]; v: unknown[] };
  try {
    const expected = new Uint8Array(await crypto.subtle.sign("HMAC", await cursorKey(a.env), new TextEncoder().encode(`${a.key}:${tname}:${body}`))).slice(0, 16);
    const given = unb64(mac);
    if (given.length !== 16 || !given.every((b, i) => b === expected[i])) throw fail();
    parsed = JSON.parse(new TextDecoder().decode(unb64(body)));
  } catch {
    throw fail();
  }
  if (parsed.o.join(",") !== keys.map((k) => (k.desc ? "-" : "") + k.col).join(",") || parsed.v.length !== keys.length) throw fail();
  return parsed.v;
}

function parseLimit(v: unknown, max: number, dflt: number, where: string): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) throw bad(`${where} must be a whole number from 1 to ${max}.`);
  return v;
}

/** The optional `select` list: columns to return besides the system ones. */
function selectColumns(t: Table, c: Caller, select: unknown): string[] {
  const visible = visibleColumns(t, c);
  if (select === undefined) return visible;
  if (!Array.isArray(select) || !select.every((s) => typeof s === "string")) throw bad("select must be a list of column names.");
  for (const s of select) if (!visible.includes(s)) throw bad(`select: ${show(s)} isn't a column you can see.`);
  return visible.filter((n) => (SYSTEM_COLUMNS as readonly string[]).includes(n) || select.includes(n));
}

interface Include {
  name: string;
  /** To-one through a ref column of the queried table. */
  ref?: string;
  /** To-many: rows of `from` whose `by` column points at the queried row. */
  from?: string;
  by?: string;
  limit?: number;
  order?: OrderKey[];
}

function parseIncludes(a: AppDb, t: Table, tname: string, c: Caller, include: unknown, visible: string[]): Include[] {
  if (include === undefined) return [];
  if (!isObject(include)) throw bad("include must be an object, like {\"listing\": \"listing_id\"}.");
  const entries = Object.entries(include);
  if (entries.length > MAX_INCLUDES) throw bad(`include can have at most ${MAX_INCLUDES} entries.`);
  return entries.map(([name, spec]) => {
    const w = `include.${name}`;
    if (visible.includes(name) || Object.hasOwn(t.columns, name)) throw bad(`${w}: ${name} is already a column; pick another name.`);
    if (typeof spec === "string") {
      const col = t.columns[spec];
      if (!col || col.type !== "ref" || !visible.includes(spec)) throw bad(`${w} must name one of ${tname}'s link (ref) columns that you can see.`);
      return { name, ref: spec };
    }
    if (!isObject(spec) || typeof spec.from !== "string" || typeof spec.by !== "string") {
      throw bad(`${w} must be a link column's name, or {"from": table, "by": its link column} for the rows that point here.`);
    }
    const [from, ft] = table(a, spec.from);
    const by = ft.columns[spec.by];
    if (!by || by.type !== "ref" || by.table !== tname || !visibleColumns(ft, c).includes(spec.by)) throw bad(`${w}.by must name a link column of ${from} that points at ${tname}.`);
    for (const k of Object.keys(spec)) if (!["from", "by", "limit", "order"].includes(k)) throw bad(`${w}.${k} isn't a known setting. Use from, by, limit and order.`);
    return { name, from, by: spec.by, limit: parseLimit(spec.limit, MAX_INCLUDE_LIMIT, 5, `${w}.limit`), order: parseOrder(ft, c, spec.order, `${w}.order`) };
  });
}

async function attachIncludes(a: AppDb, t: Table, c: Caller, rows: Record<string, unknown>[], includes: Include[]) {
  if (!rows.length) return;
  for (const inc of includes) {
    if (inc.ref) {
      const target = t.columns[inc.ref]!.table!;
      const tt = a.tables[target]!;
      const filter = readFilter(a, tt, c);
      const ids = [...new Set(rows.map((r) => r[inc.ref!]).filter((x): x is string => typeof x === "string"))];
      const found = new Map<string, Record<string, unknown>>();
      if (filter && ids.length) {
        const vis = visibleColumns(tt, c);
        const { results } = await a.db
          .prepare(`SELECT * FROM ${q(tableName(a.key, target))} WHERE ${q("id")} IN (SELECT value FROM json_each(?)) AND ${filter.sql}`)
          .bind(JSON.stringify(ids), ...filter.binds)
          .all<Record<string, unknown>>();
        for (const r of results) found.set(r.id as string, out(tt, r, vis));
        await withFiles(a, c, target, [...found.values()]);
      }
      for (const r of rows) r[inc.name] = found.get(r[inc.ref] as string) ?? null;
    } else {
      const ft = a.tables[inc.from!]!;
      const filter = readFilter(a, ft, c);
      const lists = new Map<string, Record<string, unknown>[]>();
      if (filter) {
        const vis = visibleColumns(ft, c);
        const { results } = await a.db
          .prepare(
            `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${q(inc.by!)} ORDER BY ${orderSql(inc.order!)}) AS _n FROM ${q(tableName(a.key, inc.from!))}
              WHERE ${q(inc.by!)} IN (SELECT value FROM json_each(?)) AND ${filter.sql}) WHERE _n <= ? ORDER BY _n`,
          )
          .bind(JSON.stringify(rows.map((r) => r.id)), ...filter.binds, inc.limit)
          .all<Record<string, unknown>>();
        for (const r of results) {
          const k = r[inc.by!] as string;
          if (!lists.has(k)) lists.set(k, []);
          lists.get(k)!.push(out(ft, r, vis));
        }
        await withFiles(a, c, inc.from!, [...lists.values()].flat());
      }
      for (const r of rows) r[inc.name] = lists.get(r.id as string) ?? [];
    }
  }
}

const QUERY_KEYS = ["where", "order", "limit", "after", "include", "select"];
const onlyKeys = (o: Record<string, unknown>, allowed: string[], what: string) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${what}: ${show(k)} isn't a known setting. Use ${allowed.join(", ")}.`);
};

function cannotRead(tname: string) {
  return notAllowed(`You can't see ${tname} in this app.`);
}

export async function select(a: AppDb, c: Caller, tname: unknown, query: unknown = {}): Promise<{ rows: Record<string, unknown>[]; next: string | null }> {
  const [name, t] = table(a, tname);
  if (!isObject(query)) throw bad("The query must be an object, like {\"where\": {...}}.");
  onlyKeys(query, QUERY_KEYS, "select");
  const filter = readFilter(a, t, c);
  if (!filter) throw cannotRead(name);
  const where = compileWhere(t, c, query.where);
  const keys = parseOrder(t, c, query.order, "order");
  const limit = parseLimit(query.limit, MAX_LIMIT, DEFAULT_LIMIT, "limit");
  const cols = selectColumns(t, c, query.select);
  const includes = parseIncludes(a, t, name, c, query.include, cols);
  const page = query.after === undefined || query.after === null ? null : keyset(keys, await readCursor(a, name, keys, query.after));
  const sql =
    `SELECT ${cols.map(q).join(", ")} FROM ${q(tableName(a.key, name))} WHERE ${where.sql} AND ${filter.sql}` +
    (page ? ` AND ${page.sql}` : "") +
    ` ORDER BY ${orderSql(keys)} LIMIT ?`;
  const { results } = await a.db
    .prepare(sql)
    .bind(...where.binds, ...filter.binds, ...(page?.binds ?? []), limit + 1)
    .all<Record<string, unknown>>();
  const more = results.length > limit;
  const raw = results.slice(0, limit);
  const rows = raw.map((r) => out(t, r, cols));
  await withFiles(a, c, name, rows);
  await attachIncludes(a, t, c, rows, includes);
  const last = raw[raw.length - 1];
  return { rows, next: more && last ? await signCursor(a, name, keys, keys.map((k) => last[k.col] ?? null)) : null };
}

export async function get(a: AppDb, c: Caller, tname: unknown, id: unknown, opts: unknown = {}): Promise<Record<string, unknown> | null> {
  const [name, t] = table(a, tname);
  if (typeof id !== "string" || !id) throw bad("id must be a row's id.");
  if (!isObject(opts)) throw bad("The options must be an object, like {\"include\": {...}}.");
  onlyKeys(opts, ["include", "select"], "get");
  const filter = readFilter(a, t, c);
  if (!filter) return null;
  const cols = selectColumns(t, c, opts.select);
  const includes = parseIncludes(a, t, name, c, opts.include, cols);
  const raw = await a.db
    .prepare(`SELECT ${cols.map(q).join(", ")} FROM ${q(tableName(a.key, name))} WHERE ${q("id")} = ? AND ${filter.sql}`)
    .bind(id, ...filter.binds)
    .first<Record<string, unknown>>();
  if (!raw) return null;
  const row = out(t, raw, cols);
  await withFiles(a, c, name, [row]);
  await attachIncludes(a, t, c, [row], includes);
  return row;
}

export async function count(a: AppDb, c: Caller, tname: unknown, query: unknown = {}): Promise<number | Record<string, unknown>[]> {
  const [name, t] = table(a, tname);
  if (!isObject(query)) throw bad("The query must be an object, like {\"where\": {...}}.");
  onlyKeys(query, ["where", "group"], "count");
  const filter = readFilter(a, t, c);
  if (!filter) throw cannotRead(name);
  const where = compileWhere(t, c, query.where);
  const T = q(tableName(a.key, name));
  if (query.group === undefined) {
    const r = await a.db.prepare(`SELECT COUNT(*) AS n FROM ${T} WHERE ${where.sql} AND ${filter.sql}`).bind(...where.binds, ...filter.binds).first<{ n: number }>();
    return r?.n ?? 0;
  }
  if (typeof query.group !== "string") throw bad("group must be one column's name.");
  const g = query.group;
  const col = usable(t, c, g, "group");
  if (col.type === "file") throw bad(`group: file columns like ${g} can't be grouped on.`);
  const { results } = await a.db
    .prepare(`SELECT ${q(g)} AS g, COUNT(*) AS n FROM ${T} WHERE ${where.sql} AND ${filter.sql} GROUP BY ${q(g)} ORDER BY n DESC LIMIT ${MAX_GROUPS}`)
    .bind(...where.binds, ...filter.binds)
    .all<{ g: unknown; n: number }>();
  return results.map((r) => ({ [g]: fromStored(col, r.g), count: r.n }));
}

/** A row's change history (managers only): who changed which columns when. Values are kept only for an action's "audit" columns. */
export async function history(a: AppDb, c: Caller, tname: unknown, id: unknown) {
  const [name] = table(a, tname);
  if (!c.who.manages) throw notAllowed("Only the app's owner and editors can see a row's history.");
  if (typeof id !== "string" || !id) throw bad("id must be a row's id.");
  const { results } = await a.db
    .prepare(`SELECT at, actor, via, client, op, columns, vals, outcome FROM ${q(auditName(a.key))} WHERE tbl = ? AND row_id = ? ORDER BY at DESC, id DESC LIMIT 100`)
    .bind(name, id)
    .all<{ at: number; actor: string; via: string; client: string | null; op: string; columns: string | null; vals: string | null; outcome: string | null }>();
  return results.map((r) => ({
    ...r,
    columns: r.columns ? (JSON.parse(r.columns) as string[]) : [],
    vals: r.vals ? (JSON.parse(r.vals) as Record<string, [unknown, unknown]>) : null,
    outcome: r.outcome ?? "ok",
  }));
}

// ---------------------------------------------------------------------------
// Writes (section 7)
// ---------------------------------------------------------------------------

export type WriteItem =
  | { insert: string; values: Record<string, unknown> }
  | { update: string; id: string; values: Record<string, unknown>; ifVersion?: number }
  | { delete: string; id: string; ifVersion?: number };

interface Planned {
  op: "insert" | "update" | "delete";
  table: string;
  t: Table;
  id: string;
  /** The statement whose RETURNING gives the row. */
  write: D1PreparedStatement;
  /** For explaining a failed guard: whether the row exists for this caller. */
  probe?: () => Promise<boolean>;
  ifVersion?: number;
  columns: string[];
  /** The values written, for the file columns among them. */
  stored?: Record<string, string | number | null>;
}

/** Checks and stores the values a caller writes, naming the first column that's wrong. */
function writeValues(t: Table, tname: string, c: Caller, values: unknown, op: "insert" | "update"): Record<string, string | number | null> {
  if (!isObject(values)) throw bad(`values must be an object of ${tname}'s columns.`);
  const role = c.who.manages || platform(c) ? null : c.who.role;
  const readonly = new Set(roleEntry(t.readonly, role) ?? []);
  const hidden = new Set(roleEntry(t.hidden, role) ?? []);
  const stored: Record<string, string | number | null> = {};
  for (const [name, v] of Object.entries(values)) {
    if ((SYSTEM_COLUMNS as readonly string[]).includes(name)) throw notAllowed(`${name} is set by Formelab and can't be written.`, "Leave it out of values.");
    const col = t.columns[name];
    if (!col) throw bad(`${tname} has no column called ${show(name)}.`);
    if (!platform(c) && col.source && col.source !== "user") {
      throw notAllowed(`${tname}.${name} holds ${col.source === "gmail" ? "data from Gmail" : "data Formelab sets"}, which only the app's automations can write.`, "Leave it out of values.");
    }
    if (readonly.has(name) || hidden.has(name)) throw notAllowed(`Your role can't change ${tname}.${name}.`);
    try {
      stored[name] = checkValue(col, v);
    } catch (e) {
      throw bad(`${tname}.${name}: ${e instanceof Error ? e.message : "not a valid value"}.`);
    }
  }
  if (op === "insert") {
    for (const [name, col] of Object.entries(t.columns)) {
      if (name in stored) continue;
      if (col.default !== undefined && col.default !== null) stored[name] = checkValue(col, col.default);
      else if (col.required) throw bad(`${tname}.${name} is required.`);
    }
  }
  const size = JSON.stringify(stored).length;
  if (size > MAX_ROW_BYTES) throw err(413, "value_too_large", `This ${tname} row is ${Math.ceil(size / 1024)} KB; a row can be at most ${MAX_ROW_BYTES / 1024} KB.`, "Keep large text out of rows, or split it.");
  return stored;
}

/** Turns one write into its statement, after the access checks that don't need the database. */
function planWrite(a: AppDb, c: Caller, item: unknown, i: number): Planned {
  if (!isObject(item)) throw bad(`Write ${i + 1} must be an object like {"insert": "notes", "values": {...}}.`);
  const op = (["insert", "update", "delete"] as const).find((k) => k in item);
  if (!op) throw bad(`Write ${i + 1} must say insert, update or delete.`);
  onlyKeys(item, op === "insert" ? ["insert", "values"] : op === "update" ? ["update", "id", "values", "ifVersion"] : ["delete", "id", "ifVersion"], `write ${i + 1}`);
  const [tname, t] = table(a, item[op]);
  const T = q(tableName(a.key, tname));
  const lv = level(t, op === "insert" ? "create" : op, c);
  const verb = op === "insert" ? "add" : op === "update" ? "change" : "delete";
  if (lv === "none") throw notAllowed(`You can't ${verb} ${tname} rows in this app.`);
  const at = now();
  const ifVersion = op === "insert" ? undefined : item.ifVersion;
  if (ifVersion !== undefined && (typeof ifVersion !== "number" || !Number.isInteger(ifVersion))) throw bad(`ifVersion must be the row's _version, a whole number.`);

  // The person a row belongs to, for "own" access: must be the caller.
  const ownerCheck = (stored: Record<string, string | number | null>): Compiled | null => {
    if (lv !== "own") return null;
    if (t.owner_column) {
      if (op === "insert" && stored[t.owner_column] === undefined) stored[t.owner_column] = c.who.email;
      if (t.owner_column in stored && stored[t.owner_column] !== c.who.email) throw notAllowed(`You can only ${verb} ${tname} rows that are yours: ${t.owner_column} must be your email.`);
      return null;
    }
    // owner_via: the row it links to must be the caller's.
    const via = t.owner_via!;
    if (!(via in stored)) {
      if (op === "insert") throw notAllowed(`You can only add ${tname} rows linked to a ${t.columns[via]!.table} row of yours: set ${via}.`);
      return null;
    }
    if (stored[via] === null) throw notAllowed(`You can only ${verb} ${tname} rows linked to a ${t.columns[via]!.table} row of yours.`);
    const p = ownedRows(a, t.columns[via]!.table!, c.who.email!, "write");
    return { sql: `EXISTS (SELECT 1 FROM ${q(tableName(a.key, t.columns[via]!.table!))} WHERE ${q("id")} = ? AND ${p.sql})`, binds: [stored[via], ...p.binds] };
  };

  if (op === "insert") {
    const stored = writeValues(t, tname, c, item.values, "insert");
    const own = ownerCheck(stored);
    const id = `r_${sortableId()}`;
    const cols = ["id", "created_at", "updated_at", "created_by", "updated_by", "_version", ...Object.keys(stored)];
    const vals = [id, at, at, c.actor, c.actor, 1, ...Object.values(stored)];
    const write = a.db
      .prepare(`INSERT INTO ${T} (${cols.map(q).join(", ")}) SELECT ${vals.map(() => "?").join(", ")} WHERE ${own?.sql ?? "1"} RETURNING *`)
      .bind(...vals, ...(own?.binds ?? []));
    return { op, table: tname, t, id, write, columns: Object.keys(stored), ifVersion: undefined, stored };
  }

  if (typeof item.id !== "string" || !item.id) throw bad(`Write ${i + 1}: id must be a row's id.`);
  const id = item.id;
  const scope = lv === "own" ? ownerPredicate(a, t, c, "write") : { sql: "1", binds: [] };
  const probe = async () =>
    !!(await a.db.prepare(`SELECT 1 FROM ${T} WHERE ${q("id")} = ? AND ${scope.sql}`).bind(id, ...scope.binds).first());
  const version: Compiled = ifVersion !== undefined ? { sql: `${q("_version")} = ?`, binds: [ifVersion] } : { sql: "1", binds: [] };
  if (op === "update") {
    const stored = writeValues(t, tname, c, item.values, "update");
    if (!Object.keys(stored).length) throw bad(`Write ${i + 1}: values must change at least one column.`);
    const own = ownerCheck(stored);
    const sets = [...Object.keys(stored).map((k) => `${q(k)} = ?`), `${q("updated_at")} = ?`, `${q("updated_by")} = ?`, `${q("_version")} = ${q("_version")} + 1`];
    const write = a.db
      .prepare(`UPDATE ${T} SET ${sets.join(", ")} WHERE ${q("id")} = ? AND ${scope.sql} AND ${version.sql} AND ${own?.sql ?? "1"} RETURNING *`)
      .bind(...Object.values(stored), at, c.actor, id, ...scope.binds, ...version.binds, ...(own?.binds ?? []));
    return { op, table: tname, t, id, write, probe, ifVersion, columns: Object.keys(stored), stored };
  }
  const write = a.db.prepare(`DELETE FROM ${T} WHERE ${q("id")} = ? AND ${scope.sql} AND ${version.sql} RETURNING ${q("id")}`).bind(id, ...scope.binds, ...version.binds);
  return { op, table: tname, t, id, write, probe, ifVersion, columns: [] };
}

/** Why a guard failed: the row isn't there (for this caller), or it changed since ifVersion. */
async function explain(a: AppDb, p: Planned, i: number, batch: boolean): Promise<ApiError> {
  const where = batch ? `Write ${i + 1} (nothing was saved): ` : "";
  if (p.op === "insert") {
    const via = p.t.owner_via!;
    return notAllowed(`${where}${p.table}.${via} must link to a ${p.t.columns[via]!.table} row of yours.`);
  }
  if (p.probe && (await p.probe())) {
    if (p.ifVersion !== undefined) {
      return err(409, "conflict", `${where}This ${p.table} row was changed by someone else since you read it.`, "Read the row again, then make your change on the new version.", { item: i, table: p.table, id: p.id });
    }
    return notAllowed(`${where}${p.table}.${p.t.owner_via} must link to a row of yours.`);
  }
  const e = notFound(p.table, p.id);
  if (batch) e.message = where + e.message;
  return e;
}

/** Maps a constraint error from D1 to what the caller did wrong. */
export function constraintError(a: AppDb, message: string, deletes: boolean): ApiError | null {
  const unique = /UNIQUE constraint failed: t_[a-z2-7]{10}_([a-z0-9_]+)\.([a-z0-9_]+)/.exec(message);
  if (unique) return err(409, "duplicate", `Another ${unique[1]} row already has this ${unique[2]}.`, `${unique[1]}.${unique[2]} must be unique. Use a different value, or update the existing row.`, { table: unique[1], column: unique[2] });
  if (/FOREIGN KEY constraint failed/.test(message)) {
    if (deletes) {
      return err(409, "in_use", "Other rows link to this row, so it can't be deleted.", "Delete or change the rows that link to it first.");
    }
    return bad("A link (ref) column names a row that doesn't exist.", "Use the id of an existing row in the table the column links to.");
  }
  if (/CHECK constraint failed: row_limit/.test(message)) {
    return err(409, "too_many_rows", `This app has reached its limit of ${a.row.row_limit.toLocaleString("en-US")} rows.`, "Delete rows it no longer needs, or ask a Formelab admin to raise the limit.");
  }
  return null;
}

/**
 * Runs writes as one D1 batch: all or nothing. Per write: the write, its guard (fails the batch
 * when it changed nothing), its audit row. Inserts first reserve room under the row limit.
 */
export async function write(a: AppDb, c: Caller, items: unknown, single = false): Promise<Record<string, unknown>[]> {
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH) throw bad(`A batch must have 1 to ${MAX_BATCH} writes.`);
  const planned = items.map((it, i) => planWrite(a, c, it, i));
  const stmts: D1PreparedStatement[] = [];
  const inserts = planned.filter((p) => p.op === "insert").length;
  if (inserts) {
    stmts.push(a.db.prepare("UPDATE _counts SET rows = rows + ?1 WHERE site_key = ?2 AND rows + ?1 <= ?3").bind(inserts, a.key, a.row.row_limit), guard(a.db, 0));
  }
  const writeAt: number[] = [];
  const auditSql = `INSERT INTO ${q(auditName(a.key))} (at, actor, via, client, op, tbl, row_id, columns) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
  const fileGuards: FileGuardInfo[] = [];
  const fileOps: FileOp[] = [];
  const fileAt = new Map<FileGuardInfo, number>();
  planned.forEach((p, i) => {
    writeAt.push(stmts.length);
    stmts.push(p.write, guard(a.db, i + 1));
    stmts.push(a.db.prepare(auditSql).bind(now(), c.actor, c.via, c.client ?? null, p.op, p.table, p.id, p.columns.length ? JSON.stringify(p.columns) : null));
    if (p.op === "delete") {
      stmts.push(a.db.prepare("UPDATE _counts SET rows = MAX(rows - 1, 0) WHERE site_key = ?").bind(a.key));
      stmts.push(...fileDeletes(a, p.table, p.t, p.id, undefined, fileOps));
    } else if (p.stored) {
      const before = fileGuards.length;
      stmts.push(...fileWrites(a, c, p.table, p.t, p.id, p.stored, p.op === "insert", fileGuards, undefined, fileOps));
      for (const g of fileGuards.slice(before)) fileAt.set(g, i);
    }
  });
  let results: D1Result<Record<string, unknown>>[];
  try {
    results = await a.db.batch<Record<string, unknown>>(stmts);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const item = /CHECK constraint failed: batch_item_(\d+)/.exec(message);
    if (item) {
      const i = Number(item[1]) - 1;
      throw await explain(a, planned[i]!, i, !single);
    }
    const file = failedFileGuard(message, fileGuards);
    if (file) throw await explainFile(a, c, file, single ? "" : `Write ${fileAt.get(file)! + 1} (nothing was saved): `);
    const mapped = constraintError(a, message, planned.some((p) => p.op === "delete"));
    if (mapped) throw mapped;
    console.error("app data write failed", message);
    throw err(500, "internal", "Formelab couldn't save this.", "Try again.");
  }
  if (fileOps.length) await auditFileOps(a, c, stmts, results, fileOps);
  const done = planned.map((p, i) => {
    if (p.op === "delete") return { deleted: true, id: p.id };
    const raw = results[writeAt[i]!]!.results[0]!;
    return { row: out(p.t, raw, visibleColumns(p.t, c)) };
  });
  for (const [i, d] of done.entries()) if (d.row) await withFiles(a, c, planned[i]!.table, [d.row]);
  return done;
}

export const insert = async (a: AppDb, c: Caller, tname: unknown, values: unknown) =>
  (await write(a, c, [{ insert: tname, values }], true))[0]!;
export const update = async (a: AppDb, c: Caller, tname: unknown, id: unknown, values: unknown, ifVersion?: unknown) =>
  (await write(a, c, [{ update: tname, id, values, ...(ifVersion !== undefined ? { ifVersion } : {}) }], true))[0]!;
export const remove = async (a: AppDb, c: Caller, tname: unknown, id: unknown, ifVersion?: unknown) =>
  (await write(a, c, [{ delete: tname, id, ...(ifVersion !== undefined ? { ifVersion } : {}) }], true))[0]!;
