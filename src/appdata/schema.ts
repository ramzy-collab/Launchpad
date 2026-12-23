// App Data tables declared in formelab.json ("tables"): parsing and checks at publish.
// Design: docs/specs/2026-12-06-app-data-tables.md, section 3.
import { err } from "../errors";

export const MAX_TABLES = 30;
export const MAX_COLUMNS = 60;
export const MAX_INDEXES = 10;
export const MAX_INDEX_COLUMNS = 4;
export const DEFAULT_TEXT_MAX = 2000;
export const MAX_TEXT = 64 * 1024;
export const MAX_JSON = 16 * 1024;
const MAX_PATTERN = 500;

export const TYPES = ["text", "email", "integer", "real", "boolean", "timestamp", "date", "json", "ref", "file"] as const;
export type ColumnType = (typeof TYPES)[number];
export const SOURCES = ["user", "gmail", "system"] as const;
export type Source = (typeof SOURCES)[number];
const LEVELS = ["all", "own", "none"] as const;
export type Level = (typeof LEVELS)[number];
export const OPS = ["read", "create", "update", "delete"] as const;
export type Op = (typeof OPS)[number];

export interface Column {
  type: ColumnType;
  required?: boolean;
  default?: string | number | boolean | null;
  unique?: boolean;
  max?: number;
  min?: number;
  enum?: string[];
  pattern?: string;
  /** For ref: the table it points to, in the same app, and what happens when that row is deleted. */
  table?: string;
  on_delete?: "restrict" | "cascade" | "set_null";
  source?: Source;
  /** For file: the types it takes (FILE_ACCEPT), the most a file may be, how long files are kept, and whether AI tools may read them. */
  accept?: string[];
  max_mb?: number;
  keep_days?: number;
  ai?: boolean;
}

// ---------------------------------------------------------------------------
// Files (docs/specs/2026-12-19-app-files.md, decisions 3 and 10)
// ---------------------------------------------------------------------------

/** The most a file may be (decision 3); a column may set less with max_mb. */
export const FILE_MAX_MB = 10;
const OFFICE = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
/** Every type a file can be, with the name it downloads under when it has none. Never HTML, SVG, scripts, archives, executables, macro formats or media. */
export const FILE_TYPES: Record<string, { ext: string; inline: boolean; label: string }> = {
  "image/png": { ext: "png", inline: true, label: "PNG image" },
  "image/jpeg": { ext: "jpg", inline: true, label: "JPEG image" },
  "image/gif": { ext: "gif", inline: true, label: "GIF image" },
  "image/webp": { ext: "webp", inline: true, label: "WebP image" },
  "image/heic": { ext: "heic", inline: false, label: "HEIC photo" },
  "application/pdf": { ext: "pdf", inline: false, label: "PDF" },
  "text/plain": { ext: "txt", inline: false, label: "text file" },
  "text/csv": { ext: "csv", inline: false, label: "CSV file" },
  [OFFICE.docx]: { ext: "docx", inline: false, label: "Word document" },
  [OFFICE.xlsx]: { ext: "xlsx", inline: false, label: "Excel spreadsheet" },
  [OFFICE.pptx]: { ext: "pptx", inline: false, label: "PowerPoint presentation" },
};
/** What a file column's accept may list: a type, "image/*", or an Office file's extension. */
const ACCEPT_ALIASES: Record<string, string[]> = {
  "image/*": ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic"],
  ".docx": [OFFICE.docx],
  ".xlsx": [OFFICE.xlsx],
  ".pptx": [OFFICE.pptx],
};
export const FILE_ACCEPT = [...Object.keys(ACCEPT_ALIASES), ...Object.keys(FILE_TYPES)];
/** The types a file column (or action input) takes. */
export const acceptedTypes = (c: Column): string[] => [...new Set((c.accept ?? []).flatMap((a) => ACCEPT_ALIASES[a] ?? [a]))];
/** The most bytes a file column takes. */
export const maxFileBytes = (c: Column) => Math.round((c.max_mb ?? FILE_MAX_MB) * 1024 * 1024);
export const FILE_ID_RE = /^fl_[a-z2-7]{20}$/;
/** Tables with at least one file column. */
export const fileColumns = (t: Table): string[] => Object.keys(t.columns).filter((n) => t.columns[n]!.type === "file");

export interface Table {
  columns: Record<string, Column>;
  indexes?: string[][];
  owner_column?: string;
  owner_via?: string;
  access: Partial<Record<Op, Record<string, Level>>>;
  readonly?: Record<string, string[]>;
  hidden?: Record<string, string[]>;
  /** Every read by an AI tool shows in the app's activity (backlog E-10). */
  audit_reads?: boolean;
}

/** Tables whose reads by AI tools are recorded: marked audit_reads, or holding columns made from email. */
export const auditsReads = (t: Table) => !!t.audit_reads || Object.values(t.columns).some((c) => c.source === "gmail");

export type Tables = Record<string, Table>;

/** Columns every table has; none can be declared or written. */
export const SYSTEM_COLUMNS = ["id", "created_at", "updated_at", "created_by", "updated_by", "_version"] as const;
/** System columns naming people: hidden from guests always, and from roles that list them in hidden. */
export const PERSON_COLUMNS = ["created_by", "updated_by"] as const;
/** Columns that can be filtered and sorted on without being declared indexes. */
export const SORTABLE_SYSTEM = ["id", "created_at", "updated_at"] as const;

const HINT = "Fix the tables in formelab.json and publish again. The guide's Tables section shows the format.";
const bad = (message: string) => err(400, "rules_invalid", `formelab.json: tables${message}`, HINT);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => JSON.stringify(v)?.slice(0, 60) ?? String(v);
const TABLE_RE = /^[a-z][a-z0-9_]{0,39}$/;
const COLUMN_RE = /^[a-z][a-z0-9_]{0,39}$/;
const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function onlyKeys(o: Record<string, unknown>, where: string, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${where}.${k} isn't a known setting. Use ${allowed.map((a) => `"${a}"`).join(", ")}.`);
}

/** The same safety check automations use: a repeated group that itself repeats can take forever. */
export function pattern(v: unknown, where: string, fail: (m: string) => Error = bad): string {
  if (typeof v !== "string" || !v || v.length > MAX_PATTERN) throw fail(`${where} must be a pattern (a regular expression) of 1 to ${MAX_PATTERN} characters.`);
  try {
    new RegExp(v);
  } catch {
    throw fail(`${where} isn't a valid regular expression.`);
  }
  if (/\([^()]*[+*}][^()]*\)[+*{]/.test(v)) throw fail(`${where} repeats a group that already repeats, like (a+)+. Simplify it.`);
  return v;
}

/** One column (or, for actions and queries, one input field) checked; `where` names its place in formelab.json. */
export function parseColumn(name: string, c: unknown, where: string, tableNames: string[], fail: (m: string) => Error = bad, extraKeys: string[] = []): Column {
  if (!COLUMN_RE.test(name) || (SYSTEM_COLUMNS as readonly string[]).includes(name)) {
    throw fail(`${where}: the column name ${show(name)} must use lowercase letters, digits or "_", start with a letter, be at most 40 characters, and not be ${SYSTEM_COLUMNS.join(", ")}.`);
  }
  const w = `${where}.${name}`;
  if (!isObject(c)) throw fail(`${w} must be an object, like {"type": "text"}.`);
  const keys = ["type", "required", "default", "unique", "max", "min", "enum", "pattern", "table", "on_delete", "source", "accept", "max_mb", "keep_days", "ai", ...extraKeys];
  for (const k of Object.keys(c)) if (!keys.includes(k)) throw fail(`${w}.${k} isn't a known setting. Use ${keys.map((a) => `"${a}"`).join(", ")}.`);
  const type = c.type as ColumnType;
  if (!TYPES.includes(type)) throw fail(`${w}.type is ${show(c.type)}. Use ${TYPES.map((t) => `"${t}"`).join(", ")}.`);
  for (const k of ["required", "unique"] as const) if (c[k] !== undefined && typeof c[k] !== "boolean") throw fail(`${w}.${k} must be true or false.`);
  for (const k of ["max", "min"] as const) if (c[k] !== undefined && (typeof c[k] !== "number" || !Number.isFinite(c[k]))) throw fail(`${w}.${k} must be a number.`);
  if ((c.max !== undefined || c.min !== undefined) && !["text", "integer", "real"].includes(type)) throw fail(`${w}: max and min are for text, integer and real columns.`);
  if (type === "text" && c.max !== undefined && ((c.max as number) < 1 || (c.max as number) > MAX_TEXT)) throw fail(`${w}.max must be 1 to ${MAX_TEXT}.`);
  if (c.enum !== undefined) {
    if (type !== "text") throw fail(`${w}.enum is for text columns.`);
    if (!Array.isArray(c.enum) || !c.enum.length || c.enum.length > 100 || !c.enum.every((x) => typeof x === "string" && x.length > 0 && x.length <= 100)) {
      throw fail(`${w}.enum must be a list of 1 to 100 texts.`);
    }
    if (new Set(c.enum).size !== c.enum.length) throw fail(`${w}.enum lists a value twice.`);
  }
  if (c.pattern !== undefined) {
    if (type !== "text") throw fail(`${w}.pattern is for text columns.`);
    pattern(c.pattern, `${w}.pattern`, fail);
  }
  if (type === "ref") {
    if (typeof c.table !== "string" || !tableNames.includes(c.table)) throw fail(`${w}.table must name one of this app's tables (${tableNames.join(", ")}).`);
    if (c.on_delete !== undefined && !["restrict", "cascade", "set_null"].includes(c.on_delete as string)) throw fail(`${w}.on_delete must be "restrict", "cascade" or "set_null".`);
    if (c.on_delete === "set_null" && c.required) throw fail(`${w}: a required column can't be set to empty when its row is deleted. Use "restrict" or "cascade".`);
  } else if (c.table !== undefined || c.on_delete !== undefined) {
    throw fail(`${w}: table and on_delete are for ref columns.`);
  }
  if (type === "file") {
    if (!Array.isArray(c.accept) || !c.accept.length || !c.accept.every((x) => typeof x === "string" && FILE_ACCEPT.includes(x))) {
      throw fail(`${w}.accept must list the types the column takes, from ${FILE_ACCEPT.map((a) => `"${a}"`).join(", ")}. Other types (HTML, SVG, scripts, archives, programs, video) can't be stored.`);
    }
    if (c.max_mb !== undefined && (typeof c.max_mb !== "number" || !Number.isFinite(c.max_mb) || c.max_mb < 0.01 || c.max_mb > FILE_MAX_MB)) throw fail(`${w}.max_mb must be a number of megabytes up to ${FILE_MAX_MB}.`);
    if (c.keep_days !== undefined && (typeof c.keep_days !== "number" || !Number.isInteger(c.keep_days) || c.keep_days < 1 || c.keep_days > 3650)) throw fail(`${w}.keep_days must be a whole number of days from 1 to 3650.`);
    if (c.ai !== undefined && typeof c.ai !== "boolean") throw fail(`${w}.ai must be true or false.`);
    if (c.unique) throw fail(`${w}: file columns can't be unique.`);
    if (c.source !== undefined && c.source !== "user") throw fail(`${w}: file columns hold files people upload, so source can only be "user".`);
    if (c.default !== undefined && c.default !== null) throw fail(`${w}: file columns can't have a default.`);
  } else if (c.accept !== undefined || c.max_mb !== undefined || c.keep_days !== undefined || c.ai !== undefined) {
    throw fail(`${w}: accept, max_mb, keep_days and ai are for file columns.`);
  }
  if (c.source !== undefined && !SOURCES.includes(c.source as Source)) throw fail(`${w}.source must be "user", "gmail" or "system".`);
  if (c.unique && type === "json") throw fail(`${w}: json columns can't be unique.`);
  const col = c as unknown as Column;
  if (c.default !== undefined && c.default !== null) {
    try {
      checkValue(col, c.default, `${w}.default`);
    } catch (e) {
      throw fail(`${w}.default doesn't fit the column: ${e instanceof Error ? e.message : ""}`);
    }
    if (type === "ref" || type === "json") throw fail(`${w}: ${type} columns can't have a default.`);
  }
  return col;
}

function levelMap(v: unknown, where: string, roles: Set<string>): Record<string, Level> {
  if (v === undefined) return {};
  if (!isObject(v)) throw bad(`${where} must be an object of roles, like {"admin": "all"}.`);
  for (const [role, level] of Object.entries(v)) {
    if (!ROLE_RE.test(role)) throw bad(`${where}: the role ${show(role)} must use lowercase letters, digits, "_" or "-".`);
    if (!LEVELS.includes(level as Level)) throw bad(`${where}.${role} is ${show(level)}. Use "all", "own" or "none".`);
    roles.add(role);
  }
  return v as Record<string, Level>;
}

function roleColumns(v: unknown, where: string, cols: string[], roles: Set<string>): Record<string, string[]> | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) throw bad(`${where} must be an object of roles and column lists, like {"agent": ["assigned_to"]}.`);
  for (const [role, list] of Object.entries(v)) {
    if (!ROLE_RE.test(role)) throw bad(`${where}: the role ${show(role)} must use lowercase letters, digits, "_" or "-".`);
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string" && cols.includes(x))) throw bad(`${where}.${role} must list this table's columns.`);
    roles.add(role);
  }
  return v as Record<string, string[]>;
}

/** Checks formelab.json's "tables". Returns them and the roles they name (for default_role and manage_roles). */
export function parseTables(v: unknown): { tables: Tables; roles: string[] } {
  if (!isObject(v)) throw bad(` must be an object of named tables, like {"leads": {"columns": {...}, "access": {...}}}.`);
  const names = Object.keys(v);
  if (!names.length) throw bad(" is empty. Remove it, or declare a table.");
  if (names.length > MAX_TABLES) throw bad(` has ${names.length} tables; the most is ${MAX_TABLES}.`);
  const roles = new Set<string>();
  const tables: Tables = {};
  for (const name of names) {
    if (!TABLE_RE.test(name)) throw bad(`: the table name ${show(name)} must use lowercase letters, digits or "_", start with a letter and be at most 40 characters.`);
    const t = v[name];
    const where = `.${name}`;
    if (!isObject(t)) throw bad(`${where} must be an object.`);
    onlyKeys(t, where, ["columns", "indexes", "owner_column", "owner_via", "access", "readonly", "hidden", "audit_reads"]);
    if (t.audit_reads !== undefined && typeof t.audit_reads !== "boolean") throw bad(`${where}.audit_reads must be true or false.`);
    if (!isObject(t.columns) || !Object.keys(t.columns).length) throw bad(`${where}.columns must name at least one column, like {"name": {"type": "text"}}.`);
    const colNames = Object.keys(t.columns);
    if (colNames.length > MAX_COLUMNS) throw bad(`${where} has ${colNames.length} columns; the most is ${MAX_COLUMNS}.`);
    const columns: Record<string, Column> = {};
    for (const c of colNames) columns[c] = parseColumn(c, t.columns[c], `${where}.columns`, names);
    const all = [...colNames, ...SYSTEM_COLUMNS];

    let indexes: string[][] | undefined;
    if (t.indexes !== undefined) {
      if (!Array.isArray(t.indexes) || t.indexes.length > MAX_INDEXES) throw bad(`${where}.indexes must be a list of at most ${MAX_INDEXES} column lists, like [["stage"], ["assigned_to", "stage"]].`);
      indexes = [];
      const seen = new Set<string>();
      for (const ix of t.indexes) {
        if (!Array.isArray(ix) || !ix.length || ix.length > MAX_INDEX_COLUMNS || !ix.every((x) => typeof x === "string" && all.includes(x))) {
          throw bad(`${where}.indexes: each index is a list of 1 to ${MAX_INDEX_COLUMNS} of this table's columns.`);
        }
        if (ix.some((x) => columns[x]?.type === "json")) throw bad(`${where}.indexes: json columns can't be indexed.`);
        if (ix.some((x) => columns[x]?.type === "file")) throw bad(`${where}.indexes: file columns can't be indexed.`);
        if (new Set(ix).size !== ix.length) throw bad(`${where}.indexes: an index lists a column twice.`);
        const key = ix.join(",");
        if (seen.has(key)) throw bad(`${where}.indexes lists [${key}] twice.`);
        seen.add(key);
        indexes.push(ix as string[]);
      }
    }

    if (t.owner_column !== undefined && t.owner_via !== undefined) throw bad(`${where}: use owner_column or owner_via, not both.`);
    if (t.owner_column !== undefined) {
      if (typeof t.owner_column !== "string" || columns[t.owner_column]?.type !== "email") throw bad(`${where}.owner_column must name one of its email columns (the person each row belongs to).`);
    }
    if (t.owner_via !== undefined) {
      if (typeof t.owner_via !== "string" || columns[t.owner_via]?.type !== "ref") throw bad(`${where}.owner_via must name one of its ref columns (a row is yours when the row it points to is yours).`);
    }

    if (!isObject(t.access)) throw bad(`${where}.access is missing: say who may read, create, update and delete rows, like {"read": {"admin": "all"}}.`);
    onlyKeys(t.access, `${where}.access`, [...OPS]);
    const access: Table["access"] = {};
    for (const op of OPS) access[op] = levelMap(t.access[op], `${where}.access.${op}`, roles);
    const ownUsed = OPS.some((op) => Object.values(access[op] ?? {}).includes("own"));
    if (ownUsed && !t.owner_column && !t.owner_via) throw bad(`${where} gives "own" access but has no owner_column or owner_via (how Formelab tells whose row it is).`);
    for (const op of OPS) if (access[op]?.guest && access[op]!.guest !== "none" && op !== "read") throw bad(`${where}.access.${op}.guest: people who open the app through its public link can only read.`);
    if (access.read?.guest === "own") throw bad(`${where}.access.read.guest can't be "own": people who open the app through its public link aren't signed in.`);

    tables[name] = {
      columns,
      ...(indexes ? { indexes } : {}),
      ...(t.owner_column !== undefined ? { owner_column: t.owner_column as string } : {}),
      ...(t.owner_via !== undefined ? { owner_via: t.owner_via as string } : {}),
      access,
      ...(t.readonly !== undefined ? { readonly: roleColumns(t.readonly, `${where}.readonly`, colNames, roles) } : {}),
      ...(t.hidden !== undefined ? { hidden: roleColumns(t.hidden, `${where}.hidden`, [...colNames, ...PERSON_COLUMNS], roles) } : {}),
      ...(t.audit_reads ? { audit_reads: true } : {}),
    };
  }
  // owner_via points at a table that itself says whose rows are whose, one hop only.
  for (const [name, t] of Object.entries(tables)) {
    if (!t.owner_via) continue;
    const target = tables[t.columns[t.owner_via]!.table!]!;
    if (!target.owner_column) throw bad(`.${name}.owner_via points at ${t.columns[t.owner_via]!.table}, which has no owner_column. owner_via goes one step, to a table with an owner_column.`);
  }
  roles.delete("guest");
  return { tables, roles: [...roles] };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Checks a value against its column and returns what's stored (booleans as 0/1, timestamps as
 * ms, emails lower-cased, json as text). null is allowed unless the column is required. Throws Error
 * with a plain reason; callers wrap it with the column's name.
 */
export function checkValue(c: Column, v: unknown, _where = ""): string | number | null {
  if (v === null || v === undefined) {
    if (c.required) throw new Error("it's required");
    return null;
  }
  switch (c.type) {
    case "text": {
      if (typeof v !== "string") throw new Error("it must be text");
      const max = c.max ?? DEFAULT_TEXT_MAX;
      if (v.length > max) throw new Error(`it's longer than ${max} characters`);
      if (c.min !== undefined && v.length < c.min) throw new Error(`it's shorter than ${c.min} characters`);
      if (c.enum && !c.enum.includes(v)) throw new Error(`it must be one of ${c.enum.join(", ")}`);
      if (c.pattern && !new RegExp(c.pattern).test(v)) throw new Error("it doesn't match the column's pattern");
      return v;
    }
    case "email": {
      if (typeof v !== "string") throw new Error("it must be an email address");
      const e = v.trim().toLowerCase();
      if (e.length > 254 || !EMAIL_RE.test(e)) throw new Error("it must be an email address");
      return e;
    }
    case "integer":
    case "real": {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("it must be a number");
      if (c.type === "integer" && !Number.isSafeInteger(v)) throw new Error("it must be a whole number");
      if (c.min !== undefined && v < c.min) throw new Error(`it must be at least ${c.min}`);
      if (c.max !== undefined && v > c.max) throw new Error(`it must be at most ${c.max}`);
      return v;
    }
    case "boolean":
      if (typeof v !== "boolean") throw new Error("it must be true or false");
      return v ? 1 : 0;
    case "timestamp": {
      const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
      if (!Number.isSafeInteger(Math.round(ms)) || Number.isNaN(ms)) throw new Error("it must be a time: milliseconds since 1970, or a date and time like 2026-12-06T09:30:00Z");
      return Math.round(ms);
    }
    case "date":
      if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
        throw new Error("it must be a date like 2026-12-06");
      }
      return v;
    case "json": {
      const s = JSON.stringify(v);
      if (s.length > MAX_JSON) throw new Error(`it's larger than ${MAX_JSON / 1024} KB`);
      return s;
    }
    case "ref":
      if (typeof v !== "string" || !/^r_[a-z2-7]{20}$/.test(v)) throw new Error("it must be the id of a row");
      return v;
    case "file": {
      // The id formelab.files.upload returned, or the file as a row reads ({id, name, ...}).
      const id = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>).id : v;
      if (typeof id !== "string" || !FILE_ID_RE.test(id)) throw new Error("it must be a file's id, from formelab.files.upload");
      return id;
    }
  }
}

/** A stored value back to what apps see. */
export function fromStored(c: Column | undefined, v: unknown): unknown {
  if (v === null || v === undefined || !c) return v ?? null;
  if (c.type === "boolean") return v === 1;
  if (c.type === "json") {
    try {
      return JSON.parse(v as string);
    } catch {
      return null;
    }
  }
  return v;
}

/** The role's level for an operation on a table (owners and editors: "all"). */
export function tableLevel(t: Table, op: Op, who: { manages: boolean; guest: boolean; role: string | null; system?: boolean }): Level {
  if (who.manages || who.system) return "all";
  const role = who.guest ? "guest" : who.role;
  return (role && roleEntry(t.access[op], role)) || "none";
}

/** A role's entry in a map from formelab.json, never something inherited (a role called "constructor"). */
export function roleEntry<T>(map: Record<string, T> | undefined, role: string | null): T | undefined {
  return map && role && Object.hasOwn(map, role) ? map[role] : undefined;
}

// ---------------------------------------------------------------------------
// Automations saving to tables (section 11)
// ---------------------------------------------------------------------------

const EMAIL_TEXT = /\{\{\s*message\.(body|snippet)\s*\}\}/i;

/**
 * A filled-in automation value (always text after placeholders) as the column's type: "" is empty,
 * numbers lose thousands separators and currency signs, booleans accept yes/no. Throws Error.
 */
export function fromText(c: Column, v: string | number | boolean | null): unknown {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return null;
  switch (c.type) {
    case "integer":
    case "real": {
      const n = Number(s.replace(/[,\s$£€]/g, ""));
      if (!Number.isFinite(n)) throw new Error("it must be a number");
      return c.type === "integer" ? Math.round(n) : n;
    }
    case "boolean":
      if (/^(true|yes|y|1)$/i.test(s)) return true;
      if (/^(false|no|n|0)$/i.test(s)) return false;
      throw new Error("it must be true or false");
    case "timestamp":
      return /^\d+$/.test(s) ? Number(s) : s;
    case "json":
      try {
        return JSON.parse(s);
      } catch {
        return s;
      }
    default:
      return s;
  }
}

/** Checks an automation's table save against the app's tables, at publish. */
export function checkTableSave(automation: string, save: { table: string; upsert_on?: string; values: Record<string, string | number | boolean | null> }, tables: Tables | undefined) {
  const w = `formelab.json: automations.${automation}.save`;
  const fail = (m: string) => err(400, "rules_invalid", `${w}${m}`, "Fix the automation in formelab.json and publish again. The guide's Automations section shows the format.");
  const t = tables && Object.hasOwn(tables, save.table) ? tables[save.table]! : null;
  if (!t) throw fail(`.table ${show(save.table)} isn't one of this app's tables${tables ? ` (${Object.keys(tables).join(", ")})` : ""}.`);
  if (save.upsert_on !== undefined && (!Object.hasOwn(t.columns, save.upsert_on) || !t.columns[save.upsert_on]!.unique)) {
    throw fail(`.upsert_on must name a unique column of ${save.table}, so each email updates the same row.`);
  }
  if (save.upsert_on !== undefined && !Object.hasOwn(save.values, save.upsert_on)) throw fail(`.values must set ${save.upsert_on}, the column it updates by.`);
  // The row an email updates is found by this value, so it must be one the sender can't choose:
  // anything from the email (a name, the sender) could be forged to overwrite another lead's row.
  if (save.upsert_on !== undefined && !/^\s*\{\{\s*message\.thread_id\s*\}\}\s*$/.test(String(save.values[save.upsert_on]))) {
    throw fail(`.values.${save.upsert_on} must be exactly "{{message.thread_id}}": the row an email updates is found by it, and anything else in an email can be made up by its sender.`);
  }
  for (const [name, v] of Object.entries(save.values)) {
    if (!Object.hasOwn(t.columns, name)) throw fail(`.values.${name}: ${save.table} has no column called ${show(name)}.`);
    const c = t.columns[name]!;
    if (c.type === "file") throw fail(`.values.${name} is a file column. Automations have no file to put there: files are uploaded by people in the app.`);
    if (typeof v === "string" && EMAIL_TEXT.test(v) && c.source !== "gmail") {
      throw fail(`.values.${name} holds the email's own text, which only goes into columns marked "source": "gmail" (AI tools never see those).`);
    }
    if (typeof v !== "string" || !/\{\{/.test(v)) {
      try {
        checkValue(c, fromText(c, v));
      } catch (e) {
        throw fail(`.values.${name}: ${e instanceof Error ? e.message : "not a valid value"}.`);
      }
    }
  }
}
