// App Actions: named business operations an app declares in formelab.json ("actions"), named
// read queries ("queries") and time-limited access grants ("grants"). The platform checks them at
// publish and runs them on the server, atomically: no app code ever runs here.
// Design: docs/specs/2026-12-06-app-actions.md.
import type { Env } from "../env";
import { now } from "../env";
import { ApiError, err } from "../errors";
import { flagOnForOwner } from "../flags";
import { siteOrigin } from "../hosts";
import { sendNotification } from "../push";
import type { SiteRow } from "../sites";
import { normEmail, parseJsonArray, sortableId } from "../util";
import {
  colOf,
  compileWhere,
  constraintError,
  count as dbCount,
  filterValue,
  get as dbGet,
  MAX_CONDITIONS,
  MAX_ROW_BYTES,
  ownerPredicate,
  readFilter,
  select as dbSelect,
  visibleColumns,
  type AppDb,
  type Caller,
} from "./db";
import { checkValue, fromStored, parseColumn, roleEntry, SYSTEM_COLUMNS, type Column, type ColumnType, type Level, type Table, type Tables } from "./schema";
import { auditFileOps, explainFile, failedFileGuard, fileDeletes, fileWrites, type FileGuardInfo, type FileOp } from "./files";
import { auditName, guard, q, sortable, tableName } from "./store";
import { addOptOut, optedOut, queueEmails } from "./sending";
import {
  duration,
  EVERY,
  MAX_DELAY_MS,
  MAX_FOR_EACH,
  MAX_JOBS,
  MAX_LATE_MS,
  MAX_PENDING,
  MAX_SCHEDULE_EFFECTS,
  type EmailEffect,
  type JobDef,
} from "./schedule";

export const MAX_ACTIONS = 40;
export const MAX_QUERIES = 20;
export const MAX_EFFECTS = 10;
export const MAX_PRECONDITIONS = 10;
export const MAX_INPUTS = 15;
const MAX_DESCRIPTION = 300;
const MAX_MESSAGE = 500;
const MAX_GRANT_DAYS = 365;
const KEY_MS = 86_400_000;
/** The read-only table of the app's people (decision 5), for exists and not_exists. */
export const MEMBERS = "members";

// ---------------------------------------------------------------------------
// Types (section 3)
// ---------------------------------------------------------------------------

export type Condition = Record<string, unknown>;

export interface Precondition {
  transition?: { column: string; to: unknown; allowed: Record<string, string[]> };
  where?: Condition;
  exists?: { table: string; where: Condition };
  not_exists?: { table: string; where: Condition };
  input?: Condition;
  then_required?: string[];
  /** The address isn't on the app's opt-out list (scheduled jobs spec, section 7). */
  not_optedout?: string;
  /** Only for these roles. */
  for?: string[];
  message?: string;
}

export interface NotifyEffect {
  to: string | string[] | { role: string };
  title: string;
  body?: string;
  url?: string;
}

export interface Effect {
  update?: string;
  insert?: string;
  upsert?: string;
  delete?: string;
  notify?: NotifyEffect;
  id?: string;
  set?: Record<string, unknown>;
  values?: Record<string, unknown>;
  on?: string;
  as?: string;
  if?: Condition;
  /** Scheduled jobs (docs/specs/2026-12-06-scheduled-jobs.md, sections 4, 5 and 7). */
  schedule?: string;
  cancel?: string;
  subject?: string;
  in?: string;
  at?: string;
  before?: string;
  input?: Record<string, unknown>;
  optout?: string;
  reason?: string;
  email?: EmailEffect;
}

export interface ActionDef {
  description: string;
  input?: Record<string, Column>;
  roles: Record<string, Level>;
  subject?: string;
  require?: Precondition[];
  do: Effect[];
  audit?: string[];
  returns?: string | Record<string, unknown>;
  destructive?: boolean;
  idempotent?: boolean;
}

export interface QueryDef {
  description: string;
  table: string;
  params?: Record<string, Column>;
  where?: Condition;
  order?: string[];
  include?: Record<string, unknown>;
  select?: string[];
  limit?: number;
  count?: { group?: string };
}

export interface GrantDef {
  by: string[];
  level: ("read" | "write")[];
  max_days: number;
}

/** What an app with tables may declare next to them. */
export interface Logic {
  actions?: Record<string, ActionDef>;
  queries?: Record<string, QueryDef>;
  grants?: Record<string, GrantDef>;
  jobs?: Record<string, JobDef>;
  mcp?: { generic?: boolean };
  timezone?: string;
}

// ---------------------------------------------------------------------------
// Templates (section 3.2)
// ---------------------------------------------------------------------------

const TEMPLATE_RE = /\{\{\s*([a-z_][a-z0-9_.]*)\s*\}\}/g;
const EXACT_RE = /^\{\{\s*([a-z_][a-z0-9_.]*)\s*\}\}$/;
const hasTemplate = (v: unknown): v is string => typeof v === "string" && /\{\{/.test(v);
const namesIn = (v: string) => [...v.matchAll(TEMPLATE_RE)].map((m) => m[1]!);

export interface Ctx {
  input: Record<string, unknown>;
  subject: Record<string, unknown> | null;
  user: { email: string | null; role: string | null };
  now: number;
  today: string;
  inserted: Record<string, string>;
  params?: Record<string, unknown>;
}

function lookup(ctx: Ctx, name: string): unknown {
  const [head, a, b] = name.split(".");
  switch (head) {
    case "input":
      return ctx.input[a!] ?? null;
    case "params":
      return ctx.params?.[a!] ?? null;
    case "subject":
      return ctx.subject?.[a!] ?? null;
    case "user":
      return a === "email" ? ctx.user.email : ctx.user.role;
    case "now":
      return ctx.now;
    case "today":
      return ctx.today;
    case "inserted":
      return b === "id" ? (ctx.inserted[a!] ?? null) : null;
  }
  return null;
}

const asText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** A value with its templates filled in: one template alone keeps its type, mixed text becomes text. */
export function resolve(v: unknown, ctx: Ctx): unknown {
  if (!hasTemplate(v)) return v;
  const exact = EXACT_RE.exec(v);
  if (exact) return lookup(ctx, exact[1]!);
  return v.replace(TEMPLATE_RE, (_, n: string) => asText(lookup(ctx, n)));
}

/** A condition object with its templates filled in (operator values and lists included). */
function resolveCondition(cond: Condition, ctx: Ctx): Condition {
  const one = (o: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(o).map(([k, v]) => {
        if (k === "or" && Array.isArray(v)) return [k, v.map((x) => one(x as Record<string, unknown>))];
        if (isObject(v)) return [k, Object.fromEntries(Object.entries(v).map(([op, x]) => [op, Array.isArray(x) ? x.map((y) => resolve(y, ctx)) : resolve(x, ctx)]))];
        return [k, resolve(v, ctx)];
      }),
    );
  return one(cond);
}

/** Today's date in a time zone (decision 4: the app's "timezone", UTC by default). */
export function todayIn(timezone: string | undefined, at = now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
}

// ---------------------------------------------------------------------------
// Conditions evaluated in the Worker, over values already read (subject, input)
// ---------------------------------------------------------------------------

const OPERATORS = ["eq", "ne", "in", "lt", "lte", "gt", "gte", "null", "prefix"] as const;

/** Whether `get(name)` meets the condition, App Data's where language (stored forms compared). */
function holds(cond: Condition, get: (name: string) => { col: Column | undefined; value: unknown }): boolean {
  const norm = (col: Column | undefined, v: unknown) => (col ? filterValue(col, v, "a condition") : (v as string | number));
  const test = (name: string, v: unknown): boolean => {
    const { col, value } = get(name);
    const ops: [string, unknown][] = isObject(v) ? Object.entries(v) : [["eq", v]];
    return ops.every(([op, x]) => {
      const isNull = value === null || value === undefined;
      if (op === "null") return x ? isNull : !isNull;
      if ((op === "eq" || op === "ne") && (x === null || x === undefined)) return op === "eq" ? isNull : !isNull;
      if (isNull) return op === "ne";
      const actual = norm(col, value);
      if (op === "in") return Array.isArray(x) && x.some((y) => y !== null && norm(col, y) === actual);
      const want = norm(col, x);
      switch (op) {
        case "eq":
          return actual === want;
        case "ne":
          return actual !== want;
        case "lt":
          return actual < want;
        case "lte":
          return actual <= want;
        case "gt":
          return actual > want;
        case "gte":
          return actual >= want;
        case "prefix":
          return String(actual).startsWith(String(want));
      }
      return false;
    });
  };
  const parts = Object.entries(cond).filter(([k]) => k !== "or");
  if (!parts.every(([k, v]) => test(k, v))) return false;
  if (Array.isArray(cond.or)) return (cond.or as Condition[]).some((alt) => holds(alt, get));
  return true;
}

// ---------------------------------------------------------------------------
// Publish-time checks (section 10)
// ---------------------------------------------------------------------------

const HINT = "Fix formelab.json and publish again. The guide's Actions section shows the format.";
const bad = (message: string) => err(400, "rules_invalid", `formelab.json: ${message}`, HINT);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => JSON.stringify(v)?.slice(0, 60) ?? String(v);
const NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function onlyKeys(o: Record<string, unknown>, where: string, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${where}.${k} isn't a known setting. Use ${allowed.map((a) => `"${a}"`).join(", ")}.`);
}

/** The type of a template name, for checking what it may fill. */
interface Typed {
  type: ColumnType | "any";
  table?: string;
  enum?: string[];
  gmail?: boolean;
}

/** Tool names an app's tables and record types already have (src/appmcp.ts), which actions and queries can't take. */
export function generatedNames(tables: Tables, recordTypes: string[], grants: string[]): Set<string> {
  const names = new Set<string>();
  for (const t of Object.keys(tables)) for (const p of ["search", "get", "count", "create", "update", "delete"]) names.add(`${p}_${t}`);
  for (const t of grants) names.add(grantName(t)).add(revokeName(t));
  for (const r of recordTypes) for (const p of ["list", "get", "save", "delete"]) names.add(`${p}_${r}`);
  return names;
}

export const grantName = (t: string) => `grant_${t}_access`;
export const revokeName = (t: string) => `revoke_${t}_access`;

const SYSTEM_TYPED: Record<string, Typed> = {
  created_at: { type: "timestamp" },
  updated_at: { type: "timestamp" },
  created_by: { type: "text" },
  updated_by: { type: "text" },
  _version: { type: "integer" },
};

/** Whether a value of type `src` may go into `col`. */
function fits(src: Typed, col: Column): boolean {
  if (src.type === "any") return true;
  switch (col.type) {
    case "text":
      if (!["text", "email", "date", "ref"].includes(src.type)) return false;
      return !(col.enum && src.enum && src.enum.some((v) => !col.enum!.includes(v)));
    case "email":
      return src.type === "email" || src.type === "text";
    case "real":
      return src.type === "real" || src.type === "integer";
    case "integer":
      return src.type === "integer";
    case "timestamp":
      return src.type === "timestamp" || src.type === "integer";
    case "date":
      return src.type === "date" || src.type === "text";
    case "ref":
      return src.type === "ref" && (!src.table || src.table === col.table);
    default:
      return src.type === col.type;
  }
}

const describeType = (t: Typed) => (t.type === "ref" && t.table ? `a ${t.table} id` : t.type);

/**
 * Checks `actions`, `queries`, `grants`, `mcp` and `timezone` against the app's tables. Returns the
 * roles they name. Throws rules_invalid with the exact problem.
 */
export function parseLogic(raw: Record<string, unknown>, tables: Tables | undefined, recordTypes: string[]): string[] {
  const roles = new Set<string>();
  const declared = ["actions", "queries", "grants", "jobs"].filter((k) => raw[k] !== undefined);
  if (declared.length && !tables) throw bad(`${declared[0]} need tables: declare the app's "tables" first.`);
  if (raw.timezone !== undefined) {
    try {
      if (typeof raw.timezone !== "string" || raw.timezone.length > 64) throw new Error();
      new Intl.DateTimeFormat("en-US", { timeZone: raw.timezone });
    } catch {
      throw bad(`timezone must be a time zone name like "America/New_York" or "UTC".`);
    }
  }
  if (raw.mcp !== undefined) {
    if (!isObject(raw.mcp)) throw bad(`mcp must be an object, like {"generic": true}.`);
    onlyKeys(raw.mcp, "mcp", ["generic"]);
    if (raw.mcp.generic !== undefined && typeof raw.mcp.generic !== "boolean") throw bad("mcp.generic must be true or false.");
  }
  if (!tables) return [];
  const tableNames = Object.keys(tables);

  // Grants first: their built-in actions take names.
  const grantTables: string[] = [];
  if (raw.grants !== undefined) {
    if (!isObject(raw.grants)) throw bad(`grants must be an object of tables, like {"leads": {"by": ["admin"], "level": ["read"], "max_days": 30}}.`);
    for (const [tn, g] of Object.entries(raw.grants)) {
      const w = `grants.${tn}`;
      const t = Object.hasOwn(tables, tn) ? tables[tn]! : null;
      if (!t) throw bad(`${w}: the app has no table called ${show(tn)}.`);
      if (!t.owner_column) throw bad(`${w}: only tables with an owner_column can share rows with grants.`);
      if (!isObject(g)) throw bad(`${w} must be an object.`);
      onlyKeys(g, w, ["by", "level", "max_days"]);
      if (!Array.isArray(g.by) || !g.by.length || !g.by.every((r) => typeof r === "string" && ROLE_RE.test(r) && r !== "guest" && r !== "system")) {
        throw bad(`${w}.by must list the roles that may share rows, like ["admin"].`);
      }
      for (const r of g.by as string[]) roles.add(r);
      if (!Array.isArray(g.level) || !g.level.length || !g.level.every((l) => l === "read" || l === "write") || new Set(g.level).size !== g.level.length) {
        throw bad(`${w}.level must list "read", "write" or both.`);
      }
      if (typeof g.max_days !== "number" || !Number.isInteger(g.max_days) || g.max_days < 1 || g.max_days > MAX_GRANT_DAYS) throw bad(`${w}.max_days must be a whole number of days from 1 to ${MAX_GRANT_DAYS}.`);
      grantTables.push(tn);
    }
  }
  const taken = generatedNames(tables, recordTypes, grantTables);

  const inputFields = (v: unknown, w: string, systemOnly: boolean): Record<string, Column> => {
    if (v === undefined) return {};
    if (!isObject(v)) throw bad(`${w} must be an object of fields, like {"lead_id": {"type": "ref", "table": "leads", "required": true}}.`);
    const names = Object.keys(v);
    if (names.length > MAX_INPUTS) throw bad(`${w} has ${names.length} fields; the most is ${MAX_INPUTS}.`);
    const out: Record<string, Column> = {};
    for (const n of names) {
      const c = parseColumn(n, v[n], w, tableNames, bad, ["description"]);
      if (c.unique || c.on_delete) throw bad(`${w}.${n}: unique and on_delete are for table columns.`);
      if (c.source === "system") throw bad(`${w}.${n}.source can only be "gmail" on an input.`);
      if (c.source === "gmail" && !systemOnly) throw bad(`${w}.${n} holds Gmail data, which only actions run by automations (roles {"system": "all"} alone) can take.`);
      const d = (v[n] as Record<string, unknown>).description;
      if (d !== undefined && (typeof d !== "string" || d.length > MAX_DESCRIPTION)) throw bad(`${w}.${n}.description must be text of at most ${MAX_DESCRIPTION} characters.`);
      out[n] = c;
    }
    return out;
  };

  // ---- actions ----
  const actionNames = new Set<string>();
  /** What jobs need to know about each action. */
  const actionInfo = new Map<string, { input: Record<string, Column>; subjectField: string | null; subjectTable: string | null; system: boolean }>();
  /** Checks that need the jobs, which are read after the actions. */
  const deferred: (() => void)[] = [];
  const rawJobs = isObject(raw.jobs) ? raw.jobs : {};
  const jobOf = (n: unknown) => (typeof n === "string" && Object.hasOwn(rawJobs, n) && isObject(rawJobs[n]) ? (rawJobs[n] as Record<string, unknown>) : null);
  if (raw.actions !== undefined) {
    if (!isObject(raw.actions)) throw bad(`actions must be an object of named actions, like {"update_lead_stage": {...}}.`);
    const names = Object.keys(raw.actions);
    if (names.length > MAX_ACTIONS) throw bad(`actions has ${names.length} actions; the most is ${MAX_ACTIONS}.`);
    for (const name of names) {
      const w = `actions.${name}`;
      if (!NAME_RE.test(name)) throw bad(`the action name ${show(name)} must use lowercase letters, digits or "_", start with a letter and be at most 48 characters.`);
      if (taken.has(name)) throw bad(`the action ${name} has the same name as a tool Formelab makes for the app's tables or records. Pick another name.`);
      actionNames.add(name);
      const a = raw.actions[name];
      if (!isObject(a)) throw bad(`${w} must be an object.`);
      onlyKeys(a, w, ["description", "input", "roles", "subject", "require", "do", "audit", "returns", "destructive", "idempotent"]);
      if (typeof a.description !== "string" || !a.description.trim() || a.description.length > MAX_DESCRIPTION) {
        throw bad(`${w}.description must say what the action does, in at most ${MAX_DESCRIPTION} characters (AI tools read it).`);
      }
      for (const k of ["destructive", "idempotent"] as const) if (a[k] !== undefined && typeof a[k] !== "boolean") throw bad(`${w}.${k} must be true or false.`);

      // Roles
      if (!isObject(a.roles) || !Object.keys(a.roles).length) throw bad(`${w}.roles must say which roles may run it, like {"admin": "all", "agent": "own"}.`);
      for (const [r, l] of Object.entries(a.roles)) {
        if (!ROLE_RE.test(r)) throw bad(`${w}.roles: the role ${show(r)} must use lowercase letters, digits, "_" or "-".`);
        if (r === "guest") throw bad(`${w}.roles.guest: people who open the app through its public link can't run actions.`);
        if (!["all", "own", "none"].includes(l as string)) throw bad(`${w}.roles.${r} is ${show(l)}. Use "all", "own" or "none".`);
        if (r === "system" && l === "own") throw bad(`${w}.roles.system: automations act for nobody in particular, so use "all".`);
        if (r !== "system") roles.add(r);
      }
      const runners = Object.entries(a.roles).filter(([, l]) => l !== "none").map(([r]) => r);
      const systemOnly = runners.length === 1 && runners[0] === "system";
      const ownUsed = Object.values(a.roles).includes("own");

      const input = inputFields(a.input, `${w}.input`, systemOnly);
      actionInfo.set(name, {
        input,
        subjectField: typeof a.subject === "string" ? a.subject : null,
        subjectTable: typeof a.subject === "string" && input[a.subject]?.type === "ref" ? input[a.subject]!.table! : null,
        system: (a.roles as Record<string, unknown>).system === "all",
      });

      // Subject
      let subjectTable: string | null = null;
      if (a.subject !== undefined) {
        const f = typeof a.subject === "string" && Object.hasOwn(input, a.subject) ? input[a.subject]! : null;
        if (!f || f.type !== "ref") throw bad(`${w}.subject must name one of its ref inputs (the row the action is about).`);
        if (!f.required) throw bad(`${w}.subject: the input ${a.subject} must be required.`);
        subjectTable = f.table!;
        if (ownUsed && !tables[subjectTable]!.owner_column && !tables[subjectTable]!.owner_via) {
          throw bad(`${w} gives "own" to a role, but ${subjectTable} has no owner_column or owner_via (how Formelab tells whose row it is).`);
        }
      }
      const st = subjectTable ? tables[subjectTable]! : null;

      // The types of template names in this action, filled in as effects add "as" names.
      const inserted = new Map<string, string>();
      const typeOf = (name: string, at: string): Typed => {
        const [head, x, y, ...rest] = name.split(".");
        const fail = () => bad(`${at}: {{${name}}} isn't a value this action has.`);
        if (head === "input" && x && !y && Object.hasOwn(input, x)) {
          const c = input[x]!;
          return { type: c.type, table: c.table, enum: c.enum, gmail: c.source === "gmail" };
        }
        if (head === "subject" && x && !y) {
          if (!st) throw bad(`${at}: {{${name}}} needs a subject (the input naming the row the action is about).`);
          if (x === "id") return { type: "ref", table: subjectTable! };
          if (Object.hasOwn(SYSTEM_TYPED, x)) return SYSTEM_TYPED[x]!;
          if (!Object.hasOwn(st.columns, x)) throw fail();
          const c = st.columns[x]!;
          return { type: c.type, table: c.table, enum: c.enum, gmail: c.source === "gmail" };
        }
        if (head === "user" && (x === "email" || x === "role") && !y) return { type: x === "email" ? "email" : "text" };
        if (head === "now" && !x) return { type: "timestamp" };
        if (head === "today" && !x) return { type: "date" };
        if (head === "inserted" && x && y === "id" && !rest.length) {
          if (!inserted.has(x)) throw bad(`${at}: {{${name}}} names no row added by an earlier step with "as": "${x}".`);
          return { type: "ref", table: inserted.get(x)! };
        }
        throw fail();
      };
      /** Text shown to people or AI tools: names must exist, and nothing from Gmail. */
      const text = (v: unknown, at: string, max: number) => {
        if (typeof v !== "string" || !v.trim() || v.length > max) throw bad(`${at} must be text of 1 to ${max} characters.`);
        for (const n of namesIn(v)) if (typeOf(n, at).gmail) throw bad(`${at} uses {{${n}}}, which holds Gmail data: it can only go into columns marked "source": "gmail".`);
      };
      /** A value written into a column: names exist, types fit, Gmail data only into gmail columns. */
      const valueFor = (col: Column, colName: string, v: unknown, at: string) => {
        if (hasTemplate(v)) {
          const names = namesIn(v);
          for (const n of names) {
            const t = typeOf(n, at);
            if (t.gmail && col.source !== "gmail") throw bad(`${at} uses {{${n}}}, which holds Gmail data: it can only go into columns marked "source": "gmail".`);
          }
          const exact = EXACT_RE.exec(v);
          if (exact) {
            const t = typeOf(exact[1]!, at);
            if (!fits(t, col)) throw bad(`${at}: {{${exact[1]}}} is ${describeType(t)}, which doesn't fit ${colName} (${col.type === "ref" ? `a ${col.table} id` : col.type}${col.enum ? ` of ${col.enum.join(", ")}` : ""}).`);
          } else if (col.type !== "text") {
            throw bad(`${at} mixes text and {{…}}, which makes text, but ${colName} is ${col.type}.`);
          }
          return;
        }
        try {
          checkValue(col, v);
        } catch (e) {
          throw bad(`${at}: ${e instanceof Error ? e.message : "not a valid value"}.`);
        }
      };
      /** A where condition on a table's columns (or the members table), values may be templates. */
      const condition = (cond: unknown, cols: (n: string) => Column | undefined, at: string, gmailOk: boolean) => {
        if (!isObject(cond) || !Object.keys(cond).length) throw bad(`${at} must be an object of columns, like {"stage": "new"}.`);
        let n = 0;
        const one = (o: Record<string, unknown>, w2: string) => {
          for (const [k, v] of Object.entries(o)) {
            if (k === "or") {
              if (w2 !== at || !Array.isArray(v) || !v.length || v.length > 5 || !v.every(isObject)) throw bad(`${at}.or must be a list of 1 to 5 objects of columns.`);
              v.forEach((alt, i) => one(alt as Record<string, unknown>, `${at}.or[${i}]`));
              continue;
            }
            const col = cols(k);
            if (!col) throw bad(`${w2}: ${show(k)} isn't a column here.`);
            if (col.type === "json") throw bad(`${w2}.${k}: json columns can't be in conditions.`);
            if (col.source === "gmail" && !gmailOk) throw bad(`${w2}.${k} holds Gmail data, which only actions run by automations can check.`);
            const ops: [string, unknown][] = isObject(v) ? Object.entries(v) : [["eq", v]];
            if (!ops.length) throw bad(`${w2}.${k} is an empty object.`);
            for (const [op, x] of ops) {
              if (++n > MAX_CONDITIONS) throw bad(`${at} has more than ${MAX_CONDITIONS} conditions.`);
              if (!(OPERATORS as readonly string[]).includes(op)) throw bad(`${w2}.${k}.${op} isn't an operator. Use ${OPERATORS.join(", ")}.`);
              if (op === "null" && typeof x !== "boolean") throw bad(`${w2}.${k}.null must be true or false.`);
              if (op === "in" && (!Array.isArray(x) || !x.length || x.length > 50)) throw bad(`${w2}.${k}.in must be a list of 1 to 50 values.`);
              for (const val of Array.isArray(x) ? x : [x]) {
                if (hasTemplate(val)) {
                  for (const name2 of namesIn(val)) if (typeOf(name2, `${w2}.${k}`).gmail && !gmailOk) throw bad(`${w2}.${k} uses {{${name2}}}, which holds Gmail data.`);
                } else if (val !== null && op !== "null") {
                  try {
                    filterValue(col, val, `${w2}.${k}`);
                  } catch (e) {
                    throw bad(e instanceof ApiError ? e.message : `${w2}.${k} doesn't fit the column.`);
                  }
                }
              }
            }
          }
        };
        one(cond, at);
      };
      const tableCols = (tn: string) => (n: string) => {
        const t = tables[tn]!;
        if (n === "id") return { type: "ref", table: tn } as Column;
        return Object.hasOwn(SYSTEM_TYPED, n) ? ({ type: SYSTEM_TYPED[n]!.type } as Column) : Object.hasOwn(t.columns, n) ? t.columns[n] : undefined;
      };
      const memberCols = (n: string): Column | undefined => (n === "email" ? { type: "email" } : n === "role" ? { type: "text" } : undefined);
      /** Conditions on input and subject ("if", input preconditions): keys like "input.stage". */
      const valueCols = (n: string): Column | undefined => {
        const [head, x, more] = n.split(".");
        if (more || !x) return undefined;
        if (head === "input" && Object.hasOwn(input, x)) return input[x];
        if (head === "subject" && st) return tableCols(subjectTable!)(x);
        return undefined;
      };

      // Preconditions
      const require = a.require ?? [];
      if (!Array.isArray(require) || require.length > MAX_PRECONDITIONS) throw bad(`${w}.require must be a list of at most ${MAX_PRECONDITIONS} conditions.`);
      require.forEach((p, i) => {
        const at = `${w}.require[${i}]`;
        if (!isObject(p)) throw bad(`${at} must be an object.`);
        const kinds = ["transition", "where", "exists", "not_exists", "input", "not_optedout"].filter((k) => p[k] !== undefined);
        if (kinds.length !== 1) throw bad(`${at} must have exactly one of transition, where, exists, not_exists, input or not_optedout.`);
        onlyKeys(p, at, [kinds[0]!, "message", "for", ...(kinds[0] === "input" ? ["then_required"] : [])]);
        if (p.message !== undefined) text(p.message, `${at}.message`, MAX_MESSAGE);
        if (p.for !== undefined && (!Array.isArray(p.for) || !p.for.length || !p.for.every((r) => typeof r === "string" && Object.hasOwn(a.roles as object, r)))) {
          throw bad(`${at}.for must list roles that run this action.`);
        }
        if (p.transition !== undefined) {
          if (!st) throw bad(`${at}: a transition needs a subject.`);
          const tr = p.transition;
          if (!isObject(tr)) throw bad(`${at}.transition must be an object like {"column": "stage", "to": "{{input.stage}}", "allowed": {...}}.`);
          onlyKeys(tr, `${at}.transition`, ["column", "to", "allowed"]);
          const col = typeof tr.column === "string" && Object.hasOwn(st.columns, tr.column) ? st.columns[tr.column]! : null;
          if (!col?.enum) throw bad(`${at}.transition.column must name a column of ${subjectTable} with an enum.`);
          if (col.source === "gmail" && !systemOnly) throw bad(`${at}.transition.column holds Gmail data.`);
          valueFor(col, tr.column as string, tr.to, `${at}.transition.to`);
          if (!isObject(tr.allowed) || !Object.keys(tr.allowed).length) throw bad(`${at}.transition.allowed must map each state to the states it may move to.`);
          for (const [from, tos] of Object.entries(tr.allowed)) {
            if (!col.enum.includes(from)) throw bad(`${at}.transition.allowed: ${show(from)} isn't one of ${tr.column}'s values (${col.enum.join(", ")}).`);
            if (!Array.isArray(tos) || !tos.every((x) => typeof x === "string" && col.enum!.includes(x))) throw bad(`${at}.transition.allowed.${from} must list values of ${tr.column} (${col.enum.join(", ")}).`);
          }
        }
        if (p.where !== undefined) {
          if (!st) throw bad(`${at}: where checks the subject row, so the action needs a subject.`);
          condition(p.where, tableCols(subjectTable!), `${at}.where`, systemOnly);
        }
        for (const k of ["exists", "not_exists"] as const) {
          if (p[k] === undefined) continue;
          const e = p[k];
          if (!isObject(e)) throw bad(`${at}.${k} must be an object like {"table": "showings", "where": {...}}.`);
          onlyKeys(e, `${at}.${k}`, ["table", "where"]);
          const tn = e.table;
          if (typeof tn !== "string" || (!Object.hasOwn(tables, tn) && tn !== MEMBERS)) throw bad(`${at}.${k}.table must name one of the app's tables, or "${MEMBERS}".`);
          condition(e.where, Object.hasOwn(tables, tn) ? tableCols(tn) : memberCols, `${at}.${k}.where`, systemOnly);
        }
        if (p.not_optedout !== undefined) {
          if (typeof p.not_optedout !== "string" || !hasTemplate(p.not_optedout)) throw bad(`${at}.not_optedout must be an email address from the action, like "{{subject.email}}".`);
          // Only compared on the server with the opt-out list: Gmail addresses may be checked.
          valueFor({ type: "email", source: "gmail" }, "an email", p.not_optedout, `${at}.not_optedout`);
        }
        if (p.input !== undefined) {
          const ic = p.input;
          if (!isObject(ic)) throw bad(`${at}.input must be an object of input fields.`);
          condition(Object.fromEntries(Object.entries(ic).map(([k2, v2]) => [k2 === "or" ? k2 : `input.${k2}`, v2])), valueCols, `${at}.input`, systemOnly);
          if (p.then_required !== undefined && (!Array.isArray(p.then_required) || !p.then_required.every((f) => typeof f === "string" && Object.hasOwn(input, f)))) {
            throw bad(`${at}.then_required must list the action's input fields.`);
          }
        }
      });

      // Effects
      if (!Array.isArray(a.do) || !a.do.length || a.do.length > MAX_EFFECTS) throw bad(`${w}.do must be a list of 1 to ${MAX_EFFECTS} steps.`);
      let deletes = false;
      let scheduling = 0;
      const asNames = new Set<string>();
      a.do.forEach((e, i) => {
        const at = `${w}.do[${i}]`;
        if (!isObject(e)) throw bad(`${at} must be an object.`);
        const kind = ["update", "insert", "upsert", "delete", "notify", "schedule", "cancel", "email", "optout"].filter((k) => e[k] !== undefined);
        if (kind.length !== 1) throw bad(`${at} must have exactly one of update, insert, upsert, delete, notify, schedule, cancel, email or optout.`);
        const k = kind[0]!;
        if (e.if !== undefined) condition(e.if, valueCols, `${at}.if`, systemOnly);
        if (k === "schedule" || k === "cancel") {
          onlyKeys(e, at, k === "schedule" ? ["schedule", "subject", "in", "at", "before", "input", "if"] : ["cancel", "subject", "if"]);
          if (++scheduling > MAX_SCHEDULE_EFFECTS) throw bad(`${w} has more than ${MAX_SCHEDULE_EFFECTS} schedule and cancel steps.`);
          if (typeof e.subject !== "string" || !EXACT_RE.test(e.subject)) throw bad(`${at}.subject must be one {{…}} value naming the row, like "{{subject.id}}".`);
          const subjectName = EXACT_RE.exec(e.subject)![1]!;
          const subjectType = typeOf(subjectName, `${at}.subject`);
          if (subjectType.type !== "ref") throw bad(`${at}.subject: {{${subjectName}}} is ${describeType(subjectType)}, not a row's id.`);
          if (k === "cancel" && e.cancel === "*") return;
          const jn = e[k];
          deferred.push(() => {
            const job = jobOf(jn);
            if (!job) throw bad(`${at}.${k}: the app has no job called ${show(jn)}${k === "cancel" ? ' (use "*" for all of the row\'s jobs)' : ""}.`);
            if (job.every !== undefined) throw bad(`${at}.${k}: ${jn} repeats on its own (it has "every"), so actions don't ${k} it.`);
            if (subjectType.table !== job.subject) throw bad(`${at}.subject must be a ${show(job.subject)} id, the table ${jn} is about; {{${subjectName}}} is ${describeType(subjectType)}.`);
            if (k === "cancel") return;
            const target = actionInfo.get(job.action as string);
            const fixed = isObject(job.input) ? job.input : {};
            if (e.input !== undefined && !isObject(e.input)) throw bad(`${at}.input must be an object of ${job.action}'s inputs.`);
            const given = (e.input ?? {}) as Record<string, unknown>;
            for (const [f, v] of Object.entries(given)) {
              if (!target || !Object.hasOwn(target.input, f) || f === target.subjectField) throw bad(`${at}.input.${f} isn't one of ${job.action}'s inputs (the row is given by "subject").`);
              valueFor(target.input[f]!, `${job.action}.${f}`, v, `${at}.input.${f}`);
            }
            if (target) {
              for (const [f, col] of Object.entries(target.input)) {
                if (f !== target.subjectField && col.required && col.default === undefined && !Object.hasOwn(given, f) && !Object.hasOwn(fixed, f)) throw bad(`${at}.input must give ${f}, which ${job.action} requires.`);
              }
            }
          });
          if (k === "schedule") {
            if ((e.in === undefined) === (e.at === undefined)) throw bad(`${at} needs either "in" (a delay like "P1D") or "at" (a time, like "{{subject.starts_at}}").`);
            if (e.in !== undefined) {
              const ms = duration(e.in);
              if (ms === null || ms < 60_000 || ms > MAX_DELAY_MS) throw bad(`${at}.in must be a delay from 1 minute to 365 days, like "PT30M", "PT2H" or "P1D".`);
              if (e.before !== undefined) throw bad(`${at}.before goes with "at", not "in".`);
            } else {
              valueFor({ type: "timestamp" }, "a time", e.at, `${at}.at`);
              if (e.before !== undefined) {
                const ms = duration(e.before);
                if (ms === null || ms > MAX_DELAY_MS) throw bad(`${at}.before must be a duration up to 365 days, like "PT2H".`);
              }
            }
          }
          return;
        }
        if (k === "optout") {
          onlyKeys(e, at, ["optout", "reason", "if"]);
          if (typeof e.optout !== "string" || !hasTemplate(e.optout)) throw bad(`${at}.optout must be the address to stop emailing, like "{{subject.email}}".`);
          valueFor({ type: "email", source: "gmail" }, "an email", e.optout, `${at}.optout`);
          if (e.reason !== undefined) text(e.reason, `${at}.reason`, 200);
          return;
        }
        if (k === "email") {
          onlyKeys(e, at, ["email", "if"]);
          const m = e.email;
          if (!isObject(m)) throw bad(`${at}.email must be an object like {"from": "{{subject.assigned_to}}", "to": "{{subject.email}}", "subject": "...", "body": "..."}.`);
          onlyKeys(m, `${at}.email`, ["from", "to", "subject", "body", "thread"]);
          for (const f of ["from", "to"] as const) if (typeof m[f] !== "string" || !m[f] || (!hasTemplate(m[f]) && !String(m[f]).includes("@"))) throw bad(`${at}.email.${f} must be an email address, or a {{…}} value holding one.`);
          // From: a mailbox granted to the app. To and thread may come from Gmail (decision 3): used to send, never shown.
          valueFor({ type: "email" }, "the sending mailbox", m.from, `${at}.email.from`);
          valueFor({ type: "email", source: "gmail" }, "the recipient", m.to, `${at}.email.to`);
          if (m.thread !== undefined) valueFor({ type: "text", source: "gmail" }, "the thread", m.thread, `${at}.email.thread`);
          // The words of the email: Gmail data only in actions run by automations, as for any text.
          const words = (v: unknown, f: string, max: number) => {
            if (typeof v !== "string" || !v.trim() || v.length > max) throw bad(`${at}.email.${f} must be text of 1 to ${max} characters.`);
            for (const n of namesIn(v)) typeOf(n, `${at}.email.${f}`);
            if (!systemOnly) text(v, `${at}.email.${f}`, max);
          };
          words(m.subject, "subject", 200);
          words(m.body, "body", 4000);
          return;
        }
        if (k === "notify") {
          onlyKeys(e, at, ["notify", "if"]);
          const n = e.notify;
          if (!isObject(n)) throw bad(`${at}.notify must be an object like {"to": "{{subject.assigned_to}}", "title": "..."}.`);
          onlyKeys(n, `${at}.notify`, ["to", "title", "body", "url"]);
          const to = n.to;
          if (isObject(to)) {
            if (Object.keys(to).length !== 1 || typeof to.role !== "string" || !ROLE_RE.test(to.role)) throw bad(`${at}.notify.to must be an email, a list of emails, or {"role": "<role>"} for everyone with that role.`);
          } else {
            const list = Array.isArray(to) ? to : [to];
            if (!list.length || list.length > 10 || !list.every((x) => typeof x === "string" && x.trim())) throw bad(`${at}.notify.to must be an email, a list of up to 10 emails, or {"role": "<role>"}.`);
            for (const x of list as string[]) if (hasTemplate(x)) valueFor({ type: "email" }, "an email", x, `${at}.notify.to`);
          }
          text(n.title, `${at}.notify.title`, 100);
          if (n.body !== undefined) text(n.body, `${at}.notify.body`, 500);
          if (n.url !== undefined) text(n.url, `${at}.notify.url`, 500);
          return;
        }
        const target = e[k];
        let tn: string;
        if ((k === "update" || k === "delete") && target === "subject") {
          if (!st) throw bad(`${at}: "subject" needs the action to have a subject.`);
          tn = subjectTable!;
          onlyKeys(e, at, k === "update" ? ["update", "set", "if"] : ["delete", "if"]);
        } else {
          if (typeof target !== "string" || !Object.hasOwn(tables, target)) throw bad(`${at}.${k} must name one of the app's tables${k === "update" || k === "delete" ? ', or "subject"' : ""}.`);
          tn = target;
          onlyKeys(e, at, k === "update" ? ["update", "id", "set", "if"] : k === "delete" ? ["delete", "id", "if"] : k === "insert" ? ["insert", "values", "as", "if"] : ["upsert", "on", "values", "if"]);
          if (k === "update" || k === "delete") {
            if (typeof e.id !== "string") throw bad(`${at}.id must say which ${tn} row, like "{{input.note_id}}".`);
            valueFor({ type: "ref", table: tn, required: true }, `${tn}.id`, e.id, `${at}.id`);
          }
        }
        const t = tables[tn]!;
        if (k === "delete") {
          deletes = true;
          return;
        }
        const values = k === "update" ? e.set : e.values;
        if (!isObject(values) || !Object.keys(values).length) throw bad(`${at}.${k === "update" ? "set" : "values"} must give at least one of ${tn}'s columns.`);
        for (const [cn, v] of Object.entries(values)) {
          if ((SYSTEM_COLUMNS as readonly string[]).includes(cn)) throw bad(`${at}: ${cn} is set by Formelab and can't be written.`);
          if (!Object.hasOwn(t.columns, cn)) throw bad(`${at}: ${tn} has no column called ${show(cn)}.`);
          const col = t.columns[cn]!;
          if (col.source && col.source !== "user" && !systemOnly) {
            throw bad(`${at}: ${tn}.${cn} holds ${col.source === "gmail" ? "data from Gmail" : "data Formelab sets"}, which only actions run by automations (roles {"system": "all"} alone) can write.`);
          }
          valueFor(col, `${tn}.${cn}`, v, `${at}.${k === "update" ? "set" : "values"}.${cn}`);
        }
        if (k === "insert") {
          for (const [cn, col] of Object.entries(t.columns)) {
            if (col.required && col.default === undefined && !Object.hasOwn(values, cn) && cn !== t.owner_column) throw bad(`${at}.values must set ${tn}.${cn}, which is required.`);
          }
          if (e.as !== undefined) {
            if (typeof e.as !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(e.as) || asNames.has(e.as)) throw bad(`${at}.as must be a new short name for the row, like "showing".`);
            asNames.add(e.as);
          }
        }
        if (k === "upsert") {
          if (typeof e.on !== "string" || !Object.hasOwn(t.columns, e.on) || !t.columns[e.on]!.unique) throw bad(`${at}.on must name a unique column of ${tn}.`);
          for (const cn of Object.keys(values)) if (t.columns[cn]?.type === "file") throw bad(`${at}.values.${cn} is a file column, which upsert can't set. Use insert or update.`);
          if (!Object.hasOwn(values, e.on)) throw bad(`${at}.values must set ${e.on}, the column it matches rows by.`);
        }
        if (k === "insert" && typeof e.as === "string") inserted.set(e.as, tn);
      });
      if (deletes && a.destructive !== true) throw bad(`${w} deletes rows, so it must say "destructive": true (AI tools then ask before running it).`);

      // Audit and returns
      if (a.audit !== undefined) {
        if (!st) throw bad(`${w}.audit lists columns of the subject, so the action needs a subject.`);
        if (!Array.isArray(a.audit) || !a.audit.every((c) => typeof c === "string" && Object.hasOwn(st.columns, c))) throw bad(`${w}.audit must list columns of ${subjectTable}.`);
        for (const c of a.audit as string[]) if (st.columns[c]!.source === "gmail") throw bad(`${w}.audit: ${c} holds Gmail data, whose values are never copied into the audit.`);
      }
      if (a.returns !== undefined) {
        const ret = (v: unknown, at: string) => {
          if (v === "subject") {
            if (!st) throw bad(`${at}: "subject" needs the action to have a subject.`);
          } else if (typeof v === "string" && /^inserted\.[a-z][a-z0-9_]*$/.test(v)) {
            if (!inserted.has(v.slice(9))) throw bad(`${at}: ${v} names no row added with "as".`);
          } else if (hasTemplate(v)) {
            text(v, at, 1000);
          } else if (v !== null && !["string", "number", "boolean"].includes(typeof v)) {
            throw bad(`${at} must be "subject", "inserted.<name>", a {{…}} value or a fixed value.`);
          }
        };
        if (typeof a.returns === "string") ret(a.returns, `${w}.returns`);
        else if (isObject(a.returns) && Object.keys(a.returns).length <= 10) for (const [k, v] of Object.entries(a.returns)) ret(v, `${w}.returns.${k}`);
        else throw bad(`${w}.returns must be "subject" or an object of up to 10 named values, like {"lead": "subject"}.`);
      }
    }
  }

  // ---- queries ----
  if (raw.queries !== undefined) {
    if (!isObject(raw.queries)) throw bad(`queries must be an object of named queries, like {"search_leads": {...}}.`);
    const names = Object.keys(raw.queries);
    if (names.length > MAX_QUERIES) throw bad(`queries has ${names.length} queries; the most is ${MAX_QUERIES}.`);
    for (const name of names) {
      const w = `queries.${name}`;
      if (!NAME_RE.test(name)) throw bad(`the query name ${show(name)} must use lowercase letters, digits or "_", start with a letter and be at most 48 characters.`);
      // A query may take the name of a generated read tool (search_leads): it replaces that tool for AI clients.
      const replacesRead = /^(search|get|count)_/.test(name) && Object.hasOwn(tables, name.replace(/^(search|get|count)_/, ""));
      if ((taken.has(name) && !replacesRead) || actionNames.has(name)) throw bad(`the query ${name} has the same name as an action or a tool Formelab makes for the app's tables or records. Pick another name.`);
      const qd = raw.queries[name];
      if (!isObject(qd)) throw bad(`${w} must be an object.`);
      onlyKeys(qd, w, ["description", "table", "params", "where", "order", "include", "select", "limit", "count"]);
      if (typeof qd.description !== "string" || !qd.description.trim() || qd.description.length > MAX_DESCRIPTION) throw bad(`${w}.description must say what it finds, in at most ${MAX_DESCRIPTION} characters.`);
      const tn = qd.table;
      if (typeof tn !== "string" || !Object.hasOwn(tables, tn)) throw bad(`${w}.table must name one of the app's tables.`);
      const t = tables[tn]!;
      const params = inputFields(qd.params, `${w}.params`, false);
      for (const p of Object.keys(params)) if (["after", "limit"].includes(p)) throw bad(`${w}.params.${p}: "after" and "limit" are kept for paging.`);
      const cols = (n: string): Column | undefined => (n === "id" ? { type: "ref", table: tn } : Object.hasOwn(SYSTEM_TYPED, n) ? ({ type: SYSTEM_TYPED[n]!.type } as Column) : t.columns[n]);
      const usable = (n: string, at: string) => {
        const c = cols(n);
        if (!c) throw bad(`${at}: ${tn} has no column called ${show(n)}.`);
        if (c.source === "gmail") throw bad(`${at}: ${n} holds Gmail data, which queries can't use (AI tools never see it).`);
        if (c.type === "json") throw bad(`${at}: json columns like ${n} can't be filtered, sorted or grouped.`);
        return c;
      };
      if (qd.where !== undefined) {
        if (!isObject(qd.where)) throw bad(`${w}.where must be an object of columns.`);
        let n = 0;
        const one = (o: Record<string, unknown>, at: string) => {
          for (const [k, v] of Object.entries(o)) {
            if (k === "or") {
              if (at !== `${w}.where` || !Array.isArray(v) || !v.length || v.length > 5 || !v.every(isObject)) throw bad(`${w}.where.or must be a list of 1 to 5 objects of columns.`);
              v.forEach((alt, i) => one(alt as Record<string, unknown>, `${w}.where.or[${i}]`));
              continue;
            }
            const col = usable(k, at);
            const ops: [string, unknown][] = isObject(v) ? Object.entries(v) : [["eq", v]];
            for (const [op, x] of ops) {
              if (++n > MAX_CONDITIONS) throw bad(`${w}.where has more than ${MAX_CONDITIONS} conditions.`);
              if (!(OPERATORS as readonly string[]).includes(op)) throw bad(`${at}.${k}.${op} isn't an operator. Use ${OPERATORS.join(", ")}.`);
              for (const val of Array.isArray(x) ? x : [x]) {
                if (hasTemplate(val)) {
                  for (const tName of namesIn(val)) {
                    const [head, f, more] = tName.split(".");
                    const ok = (head === "params" && f && !more && Object.hasOwn(params, f)) || tName === "user.email" || tName === "user.role" || tName === "now" || tName === "today";
                    if (!ok) throw bad(`${at}.${k}: {{${tName}}} isn't one of the query's params.`);
                  }
                } else if (val !== null && op !== "null") {
                  try {
                    filterValue(col, val, `${at}.${k}`);
                  } catch (e) {
                    throw bad(e instanceof ApiError ? e.message : `${at}.${k} doesn't fit the column.`);
                  }
                }
              }
            }
          }
        };
        one(qd.where, `${w}.where`);
      }
      if (qd.count !== undefined) {
        if (!isObject(qd.count)) throw bad(`${w}.count must be an object, like {"group": "stage"} or {}.`);
        onlyKeys(qd.count, `${w}.count`, ["group"]);
        if (qd.count.group !== undefined) {
          if (typeof qd.count.group !== "string") throw bad(`${w}.count.group must name a column.`);
          usable(qd.count.group, `${w}.count.group`);
        }
        for (const k of ["order", "include", "select", "limit"]) if (qd[k] !== undefined) throw bad(`${w}: a count query has no ${k}.`);
      } else {
        if (qd.order !== undefined) {
          if (!Array.isArray(qd.order) || qd.order.length > 2 || !qd.order.every((x) => typeof x === "string")) throw bad(`${w}.order must be a list of at most 2 columns, like ["-updated_at"].`);
          for (const o of qd.order as string[]) {
            const c = o.replace(/^-/, "");
            usable(c, `${w}.order`);
            if (!sortable(t, c)) throw bad(`${w}.order: ${c} can't be sorted on because it isn't the first column of an index.`);
          }
        }
        if (qd.select !== undefined && (!Array.isArray(qd.select) || !qd.select.every((x) => typeof x === "string" && !!cols(x)))) throw bad(`${w}.select must list ${tn}'s columns.`);
        if (qd.limit !== undefined && (typeof qd.limit !== "number" || !Number.isInteger(qd.limit) || qd.limit < 1 || qd.limit > 100)) throw bad(`${w}.limit must be a whole number from 1 to 100.`);
        if (qd.include !== undefined) {
          if (!isObject(qd.include) || Object.keys(qd.include).length > 3) throw bad(`${w}.include must be an object of up to 3 entries.`);
          for (const [k, v] of Object.entries(qd.include)) {
            if (typeof v === "string") {
              if (t.columns[v]?.type !== "ref") throw bad(`${w}.include.${k} must name one of ${tn}'s ref columns.`);
            } else if (!isObject(v) || typeof v.from !== "string" || !Object.hasOwn(tables, v.from) || typeof v.by !== "string" || tables[v.from]!.columns[v.by]?.table !== tn) {
              throw bad(`${w}.include.${k} must be a ref column's name, or {"from": table, "by": its column pointing at ${tn}}.`);
            }
          }
        }
      }
    }
  }
  // ---- jobs (scheduled jobs spec, section 3) ----
  if (raw.jobs !== undefined) {
    if (!isObject(raw.jobs)) throw bad(`jobs must be an object of named jobs, like {"lead_follow_up": {...}}.`);
    const names = Object.keys(raw.jobs);
    if (names.length > MAX_JOBS) throw bad(`jobs has ${names.length} jobs; the most is ${MAX_JOBS}.`);
    const queries = isObject(raw.queries) ? raw.queries : {};
    for (const name of names) {
      const w = `jobs.${name}`;
      if (!NAME_RE.test(name)) throw bad(`the job name ${show(name)} must use lowercase letters, digits or "_", start with a letter and be at most 48 characters.`);
      const j = raw.jobs[name];
      if (!isObject(j)) throw bad(`${w} must be an object.`);
      onlyKeys(j, w, ["description", "action", "subject", "input", "every", "at", "for_each", "late"]);
      if (typeof j.description !== "string" || !j.description.trim() || j.description.length > MAX_DESCRIPTION) throw bad(`${w}.description must say what the job does, in at most ${MAX_DESCRIPTION} characters (owners see it).`);
      const info = typeof j.action === "string" ? actionInfo.get(j.action) : undefined;
      if (!info) throw bad(`${w}.action must name one of the app's actions.`);
      if (!info.system) throw bad(`${w}: ${j.action} must give "system": "all" in its roles to be run by a job.`);
      if (j.late !== undefined) {
        const ms = duration(j.late);
        if (ms === null || ms < 60_000 || ms > MAX_LATE_MS) throw bad(`${w}.late must be a duration from 1 minute to 7 days, like "PT6H".`);
      }
      const repeating = j.every !== undefined || j.at !== undefined;
      if (repeating) {
        if (!(EVERY as readonly string[]).includes(j.every as string)) throw bad(`${w}.every must be one of ${EVERY.map((x) => `"${x}"`).join(", ")}.`);
        const atRe = j.every === "hour" ? /^:[0-5]\d$/ : /^([01]\d|2[0-3]):[0-5]\d$/;
        if (typeof j.at !== "string" || !atRe.test(j.at)) throw bad(j.every === "hour" ? `${w}.at must be the minute past each hour, like ":15".` : `${w}.at must be a time of day in the app's time zone, like "08:00".`);
        if (j.subject !== undefined) throw bad(`${w}.subject is for jobs that actions schedule for a row. A repeating job goes through rows with "for_each".`);
        if (j.for_each !== undefined) {
          const fe = j.for_each;
          if (!isObject(fe)) throw bad(`${w}.for_each must be an object like {"query": "stale_leads", "max": 500}.`);
          onlyKeys(fe, `${w}.for_each`, ["query", "max"]);
          const qd = typeof fe.query === "string" && Object.hasOwn(queries, fe.query) ? (queries[fe.query] as Record<string, unknown>) : null;
          if (!qd) throw bad(`${w}.for_each.query must name one of the app's queries.`);
          if (qd.count !== undefined) throw bad(`${w}.for_each.query: ${fe.query} counts rows; a job needs a query that lists them.`);
          if (isObject(qd.params) && Object.values(qd.params).some((p) => isObject(p) && p.required === true)) throw bad(`${w}.for_each.query: ${fe.query} has required params, which a job can't give.`);
          if (!info.subjectTable) throw bad(`${w}: for_each runs ${j.action} once per row, so ${j.action} needs a subject.`);
          if (qd.table !== info.subjectTable) throw bad(`${w}.for_each.query lists ${qd.table} rows, but ${j.action} is about ${info.subjectTable}.`);
          if (fe.max !== undefined && (typeof fe.max !== "number" || !Number.isInteger(fe.max) || fe.max < 1 || fe.max > MAX_FOR_EACH)) throw bad(`${w}.for_each.max must be a whole number from 1 to ${MAX_FOR_EACH}.`);
        } else if (info.subjectTable) {
          throw bad(`${w}: ${j.action} is about one ${info.subjectTable} row. Add "for_each" with a query listing the rows, or use an action without a subject.`);
        }
      } else {
        if (j.for_each !== undefined) throw bad(`${w}.for_each goes with "every": it's for repeating jobs.`);
        if (!info.subjectTable) throw bad(`${w}: a job without "every" runs for one row that an action schedules, so ${j.action} needs a subject.`);
        if (j.subject !== info.subjectTable) throw bad(`${w}.subject must be "${info.subjectTable}", the table ${j.action} is about.`);
      }
      if (j.input !== undefined) {
        if (!isObject(j.input)) throw bad(`${w}.input must be an object of ${j.action}'s inputs.`);
        for (const [f, v] of Object.entries(j.input)) {
          if (!Object.hasOwn(info.input, f) || f === info.subjectField) throw bad(`${w}.input.${f} isn't one of ${j.action}'s inputs${info.subjectField ? " (the row is given when the job runs)" : ""}.`);
          if (hasTemplate(v)) throw bad(`${w}.input.${f}: a job's own inputs are fixed values. Give {{…}} values in the action that schedules it.`);
          try {
            checkValue(info.input[f]!, v);
          } catch (e) {
            throw bad(`${w}.input.${f}: ${e instanceof Error ? e.message : "not a valid value"}.`);
          }
        }
      }
      if (repeating) {
        const fixed = isObject(j.input) ? j.input : {};
        for (const [f, col] of Object.entries(info.input)) {
          if (f !== info.subjectField && col.required && col.default === undefined && !Object.hasOwn(fixed, f)) throw bad(`${w}.input must give ${f}, which ${j.action} requires.`);
        }
      }
    }
  }
  for (const check of deferred) check();
  return [...roles];
}

/** Checks an automation's action step against the app's actions, at publish. */
export function checkActionStep(automation: string, step: { name: string; input?: Record<string, unknown> }, logic: Logic) {
  const w = `automations.${automation}.action`;
  const actions = logic.actions ?? {};
  const def = Object.hasOwn(actions, step.name) ? actions[step.name]! : null;
  if (!def) throw bad(`${w}.name: the app has no action called ${show(step.name)}.`);
  if (roleEntry(def.roles, "system") !== "all") throw bad(`${w}: ${step.name} must give "system": "all" in its roles to be run by an automation.`);
  const fields = def.input ?? {};
  const given = step.input ?? {};
  for (const [k, v] of Object.entries(given)) {
    if (!Object.hasOwn(fields, k)) throw bad(`${w}.input.${k} isn't one of ${step.name}'s inputs (${Object.keys(fields).join(", ") || "none"}).`);
    if (typeof v === "string" && /\{\{\s*message\.(body|snippet)\s*\}\}/i.test(v) && fields[k]!.source !== "gmail") {
      throw bad(`${w}.input.${k} holds the email's own text, which only goes into inputs marked "source": "gmail".`);
    }
  }
  for (const [k, f] of Object.entries(fields)) if (f.required && f.default === undefined && !Object.hasOwn(given, k)) throw bad(`${w}.input must give ${k}, which ${step.name} requires.`);
}

// ---------------------------------------------------------------------------
// Running an action (section 6)
// ---------------------------------------------------------------------------

/** What a run needs: the app, its rules and tables, who is calling and through what. */
export interface Run {
  env: Env;
  site: SiteRow;
  logic: Logic & { default_role?: string };
  a: AppDb;
  caller: Caller;
  waitUntil?: (p: Promise<unknown>) => void;
}

export interface RunOptions {
  /** Leave out the action's email, notify and schedule steps. */
  recordOnly?: boolean;
  idempotency_key?: unknown;
  /** A job's run: its key is accepted even when the action doesn't take idempotency keys. */
  job?: boolean;
  /** The person confirmed a destructive action (the SDK's { confirm: true }; AI tools ask through destructiveHint). */
  confirm?: boolean;
  /**
   * A Gmail import's check-first run (Gmail import spec, section 6): every check runs against the data
   * for real, then the batch is rolled back, so nothing is written, logged, queued or sent.
   */
  dryRun?: boolean;
}

/** What an import's run left out: imports never email, notify or schedule (Gmail import spec, decision 4). */
export interface Dropped {
  email: number;
  notify: number;
  schedule: number;
}

export const platform = (c: Caller) => c.via === "automation" || c.via === "import" || c.via === "job";
const invalid = (message: string, details?: Record<string, unknown>) => err(400, "invalid_input", message, "Check the action's inputs in the guide or the tool's description.", details);
const notAllowed = (message: string) => err(403, "not_allowed", message, "The app's access rules (formelab.json) don't let your role do that. Ask the app's owner.");
const notFoundRow = (table: string, id: unknown) => err(404, "not_found", `There's no ${table} row ${show(id)} that you can see.`, "Check the id; the row may have been deleted.");

/** The caller's level for an action. Automations are the "system" role; only they run system-only actions. */
export function actionLevel(def: ActionDef, c: Caller): Level {
  const runners = Object.entries(def.roles).filter(([, l]) => l !== "none").map(([r]) => r);
  const systemOnly = runners.length === 1 && runners[0] === "system";
  if (platform(c)) return roleEntry(def.roles, "system") ?? "none";
  // "system" is the automations' role: a person given a role of that name gets nothing from it.
  if (systemOnly || c.who.guest || c.who.role === "system") return "none";
  if (c.who.manages) return "all";
  return roleEntry(def.roles, c.who.role) ?? "none";
}

/** Checks a run's input against the action's fields; returns app-facing values (null for left out). */
export function checkInput(fields: Record<string, Column>, raw: unknown, what = "input"): Record<string, unknown> {
  if (raw === undefined || raw === null) raw = {};
  if (!isObject(raw)) throw invalid(`The ${what} must be an object of fields.`);
  for (const k of Object.keys(raw)) if (!Object.hasOwn(fields, k)) throw invalid(`${show(k)} isn't one of the ${what} fields. They are: ${Object.keys(fields).join(", ") || "none"}.`, { field: k });
  const out: Record<string, unknown> = {};
  for (const [k, col] of Object.entries(fields)) {
    let v = raw[k];
    if ((v === undefined || v === null) && col.default !== undefined) v = col.default;
    try {
      out[k] = fromStored(col, checkValue(col, v === "" && !col.required && col.type !== "text" ? null : v));
    } catch (e) {
      throw invalid(`${k}: ${e instanceof Error ? e.message : "not a valid value"}.`, { field: k });
    }
  }
  return out;
}

/** The app's people as rows of the members table: email and role (null for the owner and editors). */
async function membersOf(env: Env, site: SiteRow, defaultRole: string | undefined): Promise<{ email: string; role: string | null }[]> {
  const people = new Map<string, string | null>();
  people.set(normEmail(site.owner_email), null);
  for (const e of parseJsonArray(site.editors ?? "[]")) people.set(normEmail(e), null);
  for (const e of parseJsonArray(site.allowed_emails ?? "[]")) if (!people.has(normEmail(e))) people.set(normEmail(e), defaultRole ?? null);
  const { results } = await env.DB.prepare("SELECT email, role FROM app_members WHERE site_id = ?").bind(site.id).all<{ email: string; role: string }>();
  for (const r of results) if (people.get(r.email) !== null) people.set(r.email, r.role);
  return [...people].map(([email, role]) => ({ email, role }));
}

interface GuardInfo {
  kind: "conflict" | "precondition" | "step" | "limit" | "dry";
  message?: string;
  table?: string;
  id?: unknown;
  step?: number;
}

/** Writes an audit row for a run that was refused, outside the failed batch. Best effort. */
async function logRefused(r: Run, op: string, outcome: string, tbl: string, rowId: unknown) {
  try {
    await r.a.db
      .prepare(`INSERT INTO ${q(auditName(r.a.key))} (at, actor, via, client, op, tbl, row_id, columns, vals, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
      .bind(now(), r.caller.actor, r.caller.via, r.caller.client ?? null, op, tbl, typeof rowId === "string" ? rowId.slice(0, 40) : null, outcome)
      .run();
  } catch (e) {
    console.error("action audit failed", e instanceof Error ? e.message : "");
  }
}

/** A stored row as apps see it, every column (templates may use any; results are filtered later). */
function appRow(t: Table, raw: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) row[k] = fromStored(colOf(t, k), v);
  return row;
}

/** Values for a write, checked against their columns (and the table's defaults for a new row). */
function stored(t: Table, tn: string, values: Record<string, unknown>, ctx: Ctx, insert: boolean, step: number): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const [cn, v] of Object.entries(values)) {
    try {
      out[cn] = checkValue(t.columns[cn]!, resolve(v, ctx));
    } catch (e) {
      throw invalid(`Step ${step + 1}, ${tn}.${cn}: ${e instanceof Error ? e.message : "not a valid value"}.`, { table: tn, column: cn });
    }
  }
  if (insert) {
    if (t.owner_column && out[t.owner_column] === undefined && ctx.user.email) out[t.owner_column] = ctx.user.email;
    for (const [cn, col] of Object.entries(t.columns)) {
      if (cn in out) continue;
      if (col.default !== undefined && col.default !== null) out[cn] = checkValue(col, col.default);
      else if (col.required) throw invalid(`Step ${step + 1}: ${tn}.${cn} is required.`, { table: tn, column: cn });
    }
  }
  if (JSON.stringify(out).length > MAX_ROW_BYTES) throw err(413, "value_too_large", `Step ${step + 1} makes a ${tn} row larger than ${MAX_ROW_BYTES / 1024} KB.`, "Send shorter values.");
  return out;
}

/** Runs one action for the caller. Returns { result } (and repeated: true for a known idempotency key). */
export async function runAction(r: Run, name: unknown, rawInput: unknown, opts: RunOptions = {}): Promise<{ ok: true; result: unknown; repeated?: boolean; dropped?: Dropped; dryRun?: true }> {
  if (typeof name !== "string") throw err(404, "not_found", "Name the action to run.", "Use one of the app's actions.");
  const grantTable = Object.keys(r.logic.grants ?? {}).find((t) => name === grantName(t) || name === revokeName(t));
  if (grantTable) return runGrant(r, grantTable, name === grantName(grantTable), rawInput);
  const actions = r.logic.actions ?? {};
  if (!Object.hasOwn(actions, name)) throw err(404, "not_found", `This app has no action called ${show(name)}.`, `Its actions: ${Object.keys(actions).join(", ") || "none"}.`);
  // Imports, and automations on sent mail, only record: no email, notification or job.
  const importing = r.caller.via === "import" || !!opts.recordOnly;
  const dropped: Dropped = { email: 0, notify: 0, schedule: 0 };
  const def = actions[name]!;
  const { a, caller } = r;
  const op = `action:${name}`;
  const subjectTable = def.subject ? def.input![def.subject]!.table! : null;
  const rawSubjectId = def.subject && isObject(rawInput) ? rawInput[def.subject] : null;

  // 1-2. Who, and may they run it.
  const lv = actionLevel(def, caller);
  if (lv === "none") {
    if (!opts.dryRun) await logRefused(r, op, "not_allowed", subjectTable ?? "", rawSubjectId);
    const own = Object.keys(def.roles).every((k) => k === "system");
    throw notAllowed(`You can't run ${name} in this app.${own ? " Only Formelab's jobs and automations run it." : ""}`);
  }
  if (def.destructive && caller.via === "app" && !opts.confirm) {
    throw err(400, "confirm_required", `${name} can't be undone, so it needs confirm: true.`, `Ask the person first, then call formelab.actions.run("${name}", input, { confirm: true }).`);
  }

  // 3. Input.
  const input = checkInput(def.input ?? {}, rawInput);

  // Idempotency (section 6.4): a repeat with the same key and caller gets the first run's result.
  let key: string | null = null;
  if (opts.idempotency_key !== undefined && opts.idempotency_key !== null) {
    if (!def.idempotent && !opts.job) throw invalid(`${name} doesn't take an idempotency_key.`);
    if (typeof opts.idempotency_key !== "string" || !opts.idempotency_key || opts.idempotency_key.length > 200) throw invalid("idempotency_key must be text of 1 to 200 characters.");
    key = opts.idempotency_key;
    const seen = await a.db
      .prepare("SELECT result FROM _action_keys WHERE site_key = ? AND action = ? AND email = ? AND key = ? AND at > ?")
      .bind(a.key, name, caller.actor, key, now() - KEY_MS)
      .first<{ result: string | null }>();
    if (seen) return { ok: true, result: seen.result ? JSON.parse(seen.result) : null, repeated: true };
  }

  // 4. Subject: read with the caller's read access; for "own", theirs or shared with them for writing.
  let subjectRaw: Record<string, unknown> | null = null;
  const st = subjectTable ? a.tables[subjectTable] : null;
  if (subjectTable && !st) throw err(409, "not_available", `${name} needs the table ${subjectTable}, which the app doesn't have now.`, "Ask the app's owner to publish the app again.");
  if (st) {
    const T = q(tableName(a.key, subjectTable!));
    const filter = readFilter(a, st, caller);
    const id = input[def.subject!];
    if (filter) subjectRaw = await a.db.prepare(`SELECT * FROM ${T} WHERE ${q("id")} = ? AND ${filter.sql}`).bind(id, ...filter.binds).first<Record<string, unknown>>();
    if (!subjectRaw) {
      if (!opts.dryRun) await logRefused(r, op, "not_found", subjectTable!, id);
      throw notFoundRow(subjectTable!, id);
    }
    if (lv === "own") {
      const own = ownerPredicate(a, st, caller, "write");
      const mine = await a.db.prepare(`SELECT 1 FROM ${T} WHERE ${q("id")} = ? AND ${own.sql}`).bind(id, ...own.binds).first();
      if (!mine) {
        if (!opts.dryRun) await logRefused(r, op, "not_allowed", subjectTable!, id);
        throw notAllowed(`You can only run ${name} on ${subjectTable} rows that are yours.`);
      }
    }
  }
  const subject = st && subjectRaw ? appRow(st, subjectRaw) : null;
  const ctx: Ctx = {
    input,
    subject,
    user: { email: caller.who.email, role: platform(caller) ? "system" : caller.who.manages ? null : caller.who.role },
    now: now(),
    today: todayIn(r.logic.timezone),
    inserted: {},
  };
  const role = platform(caller) ? "system" : caller.who.role;
  const valueOf = (n: string) => {
    const [head, x] = n.split(".");
    if (head === "input") return { col: def.input?.[x!], value: input[x!] };
    return { col: st ? colOf(st, x!) : undefined, value: subject?.[x!] };
  };
  const refuse = async (p: Precondition) => {
    if (!opts.dryRun) await logRefused(r, op, "precondition_failed", subjectTable ?? "", subjectRaw?.id ?? null);
    const message = p.message ? asText(resolve(p.message, ctx)) : `${name} can't run on this ${subjectTable ?? "input"} now.`;
    return err(409, "precondition_failed", message, "Nothing was changed.");
  };

  // The batch starts with the subject's version check (guard item 1): nothing read above may change before the writes.
  const guards: GuardInfo[] = [];
  const fileGuards: FileGuardInfo[] = [];
  const fileOps: FileOp[] = [];
  const stmts: D1PreparedStatement[] = [];
  if (subjectRaw) {
    guards.push({ kind: "conflict" });
    stmts.push(
      a.db
        .prepare(`INSERT INTO _guard (item) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM ${q(tableName(a.key, subjectTable!))} WHERE ${q("id")} = ? AND ${q("_version")} = ?)`)
        .bind(subjectRaw.id, subjectRaw._version),
    );
  }

  // 5. Preconditions over what's already read; exists and not_exists become guards in the batch.
  let members: { email: string; role: string | null }[] | null = null;
  for (const p of def.require ?? []) {
    if (p.for && !(role && p.for.includes(role))) continue;
    let ok = true;
    if (p.transition) {
      const from = subject?.[p.transition.column];
      const to = resolve(p.transition.to, ctx);
      ok = typeof from === "string" && Object.hasOwn(p.transition.allowed, from) && p.transition.allowed[from]!.includes(to as string);
    } else if (p.where) {
      ok = holds(resolveCondition(p.where, ctx), (n) => ({ col: colOf(st!, n), value: subject?.[n] }));
    } else if (p.not_optedout !== undefined) {
      const email = normEmail(asText(resolve(p.not_optedout, ctx)));
      ok = !email || !(await optedOut(r.env, r.site.id, email));
    } else if (p.input) {
      const cond = Object.fromEntries(Object.entries(resolveCondition(p.input, ctx)).map(([k, v]) => [k === "or" ? k : `input.${k}`, v]));
      const matched = holds(cond, valueOf);
      ok = p.then_required ? !matched || p.then_required.every((f) => input[f] !== null && input[f] !== "") : matched;
    } else {
      const spec = (p.exists ?? p.not_exists)!;
      const want = !!p.exists;
      const where = resolveCondition(spec.where, ctx);
      if (spec.table === MEMBERS && !Object.hasOwn(a.tables, MEMBERS)) {
        members ??= await membersOf(r.env, r.site, r.logic.default_role);
        const memberCol = (n: string): Column | undefined => (n === "email" ? { type: "email" } : { type: "text" });
        ok = members.some((m) => holds(where, (n) => ({ col: memberCol(n), value: (m as Record<string, unknown>)[n] }))) === want;
      } else {
        const t = a.tables[spec.table]!;
        const sys: Caller = { who: { manages: true, guest: false, email: null, role: null }, via: "automation", actor: caller.actor };
        const c = compileWhere(t, sys, where);
        guards.push({ kind: "precondition", message: p.message ? asText(resolve(p.message, ctx)) : undefined });
        stmts.push(
          a.db
            .prepare(`INSERT INTO _guard (item) SELECT ? WHERE ${want ? "NOT " : ""}EXISTS (SELECT 1 FROM ${q(tableName(a.key, spec.table))} WHERE ${c.sql})`)
            .bind(guards.length, ...c.binds),
        );
      }
    }
    if (!ok) throw await refuse(p);
  }

  // 6. Effects into the same batch: row room, writes (each followed by a guard), the audit row.
  const effects = (def.do ?? []).map((e, i) => ({ e, i })).filter(({ e }) => !e.if || holds(resolveCondition(e.if, ctx), valueOf));
  for (const { e, i } of effects) if (e.insert) ctx.inserted[e.as ?? `_${i}`] = `r_${sortableId()}`;
  const changed = new Set<string>();
  const newValues: Record<string, unknown> = {};
  const notifies: NotifyEffect[] = [];
  const emails: { e: EmailEffect; i: number }[] = [];
  const optouts: { email: string; reason: string | null }[] = [];
  let pendingCap = false;
  let reserve = 0;
  let firstRow: [string, string] | null = null;
  const writes: D1PreparedStatement[] = [];
  const at = ctx.now;
  const deletes: string[] = [];
  const insertIds = Object.values(ctx.inserted);
  let insertN = 0;
  /** The table of the row a {{…}} ref value names (checked at publish to be a row id). */
  const refTable = (template: string): string | null => {
    const [head, x, y] = EXACT_RE.exec(template)![1]!.split(".");
    if (head === "subject") return x === "id" ? subjectTable : (st?.columns[x!]?.table ?? null);
    if (head === "input") return def.input?.[x!]?.table ?? null;
    if (head === "inserted" && y === "id") return def.do.find((d) => d.as === x)?.insert ?? null;
    return null;
  };
  /** For "own" runs: a row a job is scheduled or cancelled for must be the caller's (or shared with them to change). */
  const ownsRow = (tn: string, id: string, step: number) => {
    const t = a.tables[tn];
    if (lv !== "own" || !t || (!t.owner_column && !t.owner_via) || (tn === subjectTable && id === subjectRaw?.id)) return;
    const p = ownerPredicate(a, t, caller, "write");
    guards.push({ kind: "step", step, table: tn, id });
    writes.push(a.db.prepare(`INSERT INTO _guard (item) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ${q(tableName(a.key, tn))} WHERE ${q("id")} = ? AND ${p.sql})`).bind(guards.length, id, ...p.binds));
  };
  for (const { e, i } of effects) {
    if (e.notify) {
      if (importing) dropped.notify++;
      else notifies.push(e.notify);
      continue;
    }
    if (e.email) {
      if (importing) dropped.email++;
      else emails.push({ e: e.email, i });
      continue;
    }
    // An import never schedules: no follow-ups to old leads (cancel still runs).
    if (importing && e.schedule !== undefined) {
      dropped.schedule++;
      continue;
    }
    if (e.optout !== undefined) {
      const email = normEmail(asText(resolve(e.optout, ctx)));
      if (email.includes("@")) optouts.push({ email, reason: e.reason ? asText(resolve(e.reason, ctx)).slice(0, 200) : null });
      continue;
    }
    if (e.schedule !== undefined || e.cancel !== undefined) {
      const rowId = resolve(e.subject, ctx);
      if (typeof rowId !== "string" || !rowId) throw invalid(`Step ${i + 1}: there's no row to ${e.schedule ? "schedule" : "cancel"} a job for.`);
      const jobName = (e.schedule ?? e.cancel)!;
      const job = jobName === "*" ? null : r.logic.jobs?.[jobName];
      if (jobName !== "*" && (!job || !Object.hasOwn(r.logic.jobs!, jobName))) throw err(409, "not_available", `${name} uses the job ${jobName}, which the app doesn't have now.`, "Ask the app's owner to publish the app again.");
      const rowTable = job?.subject ?? refTable(e.subject!);
      if (rowTable) ownsRow(rowTable, rowId, i);
      if (e.cancel !== undefined) {
        writes.push(
          a.db
            .prepare(`UPDATE _jobs SET status = 'cancelled', reason = ?, updated_at = ? WHERE site_key = ? AND row_id = ? AND status IN ('pending', 'paused')${jobName === "*" ? "" : " AND job = ?"}`)
            .bind(`Cancelled by ${name}`, ctx.now, a.key, rowId, ...(jobName === "*" ? [] : [jobName])),
        );
        changed.add(`jobs.${jobName === "*" ? "all" : jobName} cancelled`);
        continue;
      }
      let due: number;
      if (e.in !== undefined) due = ctx.now + duration(e.in)!;
      else {
        const t = resolve(e.at, ctx);
        if (typeof t !== "number" || !Number.isFinite(t)) throw invalid(`Step ${i + 1}: there's no time to schedule ${jobName} at.`);
        due = t - (e.before ? duration(e.before)! : 0);
      }
      const target = actions[job!.action];
      const jobInput: Record<string, unknown> = {};
      for (const [f, v] of Object.entries(e.input ?? {})) {
        const col = target?.input?.[f];
        if (!col) continue;
        try {
          jobInput[f] = fromStored(col, checkValue(col, resolve(v, ctx)));
        } catch (x) {
          throw invalid(`Step ${i + 1}, ${jobName} input ${f}: ${x instanceof Error ? x.message : "not a valid value"}.`);
        }
        // The job runs as system: a row it is handed must be one this caller may change now.
        if (col.type === "ref" && col.table && typeof jobInput[f] === "string") ownsRow(col.table, jobInput[f] as string, i);
      }
      if (!pendingCap) {
        pendingCap = true;
        guards.push({ kind: "limit", message: `This app has ${MAX_PENDING.toLocaleString("en-US")} jobs waiting, the most it can have.` });
        writes.push(a.db.prepare("INSERT INTO _guard (item) SELECT ? WHERE (SELECT COUNT(*) FROM _jobs WHERE site_key = ? AND status IN ('pending', 'paused')) >= ?").bind(guards.length, a.key, MAX_PENDING));
      }
      writes.push(
        a.db
          .prepare(
            `INSERT INTO _jobs (id, site_key, job, row_id, due_at, input, status, attempts, scheduled_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
             ON CONFLICT (site_key, job, row_id) WHERE status IN ('pending', 'paused') DO UPDATE SET due_at = excluded.due_at, input = excluded.input, scheduled_by = excluded.scheduled_by, attempts = 0, reason = NULL, updated_at = excluded.updated_at`,
          )
          .bind(`j_${sortableId()}`, a.key, jobName, rowId, Math.max(due, ctx.now), JSON.stringify(jobInput), `action:${name}`, ctx.now, ctx.now),
      );
      changed.add(`jobs.${jobName} scheduled`);
      continue;
    }
    const kind = e.update ? "update" : e.insert ? "insert" : e.upsert ? "upsert" : "delete";
    const target = (e.update ?? e.insert ?? e.upsert ?? e.delete)!;
    const tn = target === "subject" ? subjectTable! : target;
    const t = a.tables[tn];
    if (!t) throw err(409, "not_available", `${name} needs the table ${tn}, which the app doesn't have now.`, "Ask the app's owner to publish the app again.");
    const T = q(tableName(a.key, tn));
    const label = (c: string) => (tn === subjectTable ? c : `${tn}.${c}`);
    // Rows other than the subject: for "own" runs, only the caller's (or shared with them) in tables that have owners.
    const scope = lv === "own" && target !== "subject" && (t.owner_column || t.owner_via) ? ownerPredicate(a, t, caller, "write") : { sql: "1", binds: [] };
    const guardNext = (info: GuardInfo) => {
      guards.push(info);
      writes.push(guard(a.db, guards.length));
    };
    // For "own" runs, a new row in an owner_via table must link to a row of the caller's (or shared with them to change).
    // The subject was checked before any step ran, and its version is guarded: a step may hand it on and still add to it.
    const linked = (vals: Record<string, string | number | null>) => {
      if (lv !== "own" || !t.owner_via) return { sql: "1", binds: [] as unknown[] };
      const parent = t.columns[t.owner_via]!.table!;
      if (parent === subjectTable && vals[t.owner_via] === subjectRaw?.id) return { sql: "1", binds: [] as unknown[] };
      const p = ownerPredicate(a, a.tables[parent]!, caller, "write");
      return { sql: `EXISTS (SELECT 1 FROM ${q(tableName(a.key, parent))} WHERE ${q("id")} = ? AND ${p.sql})`, binds: [vals[t.owner_via] ?? null, ...p.binds] };
    };
    if (kind === "insert") {
      const vals = stored(t, tn, e.values!, ctx, true, i);
      const id = insertIds[insertN++]!;
      const cols = ["id", "created_at", "updated_at", "created_by", "updated_by", "_version", ...Object.keys(vals)];
      const link = linked(vals);
      writes.push(
        a.db
          .prepare(`INSERT INTO ${T} (${cols.map(q).join(", ")}) SELECT ${cols.map(() => "?").join(", ")} WHERE ${link.sql}`)
          .bind(id, at, at, caller.actor, caller.actor, 1, ...Object.values(vals), ...link.binds),
      );
      if (link.sql !== "1") guardNext({ kind: "step", step: i, table: t.columns[t.owner_via!]!.table!, id: vals[t.owner_via!] });
      writes.push(...fileWrites(a, caller, tn, t, id, vals, true, fileGuards, at, fileOps));
      reserve++;
      firstRow ??= [tn, id];
      for (const c of Object.keys(vals)) changed.add(label(c));
    } else if (kind === "upsert") {
      const vals = stored(t, tn, e.values!, ctx, true, i);
      const id = `r_${sortableId()}`;
      const cols = ["id", "created_at", "updated_at", "created_by", "updated_by", "_version", ...Object.keys(vals)];
      const sets = [...Object.keys(e.values!).filter((c) => c !== e.on).map((c) => `${q(c)} = excluded.${q(c)}`), `${q("updated_at")} = excluded.${q("updated_at")}`, `${q("updated_by")} = excluded.${q("updated_by")}`, `${q("_version")} = ${q("_version")} + 1`];
      const link = linked(vals);
      writes.push(
        a.db
          .prepare(`INSERT INTO ${T} (${cols.map(q).join(", ")}) SELECT ${cols.map(() => "?").join(", ")} WHERE ${link.sql} ON CONFLICT(${q(e.on!)}) DO UPDATE SET ${sets.join(", ")} WHERE ${scope.sql}`)
          .bind(id, at, at, caller.actor, caller.actor, 1, ...Object.values(vals), ...link.binds, ...scope.binds),
      );
      guardNext({ kind: "step", step: i, table: tn, id: vals[e.on!] });
      reserve++;
      for (const c of Object.keys(vals)) changed.add(label(c));
    } else {
      const id = target === "subject" ? subjectRaw!.id : resolve(e.id, ctx);
      if (typeof id !== "string") throw invalid(`Step ${i + 1}: there's no ${tn} row to ${kind}.`);
      let fileVals: Record<string, string | number | null> | undefined;
      if (kind === "update") {
        const vals = stored(t, tn, e.set!, ctx, false, i);
        fileVals = vals;
        const sets = [...Object.keys(vals).map((c) => `${q(c)} = ?`), `${q("updated_at")} = ?`, `${q("updated_by")} = ?`, `${q("_version")} = ${q("_version")} + 1`];
        writes.push(a.db.prepare(`UPDATE ${T} SET ${sets.join(", ")} WHERE ${q("id")} = ? AND ${scope.sql}`).bind(...Object.values(vals), at, caller.actor, id, ...scope.binds));
        for (const c of Object.keys(vals)) changed.add(label(c));
        if (tn === subjectTable && id === subjectRaw?.id) for (const c of Object.keys(vals)) newValues[c] = fromStored(t.columns[c], vals[c]);
      } else {
        writes.push(a.db.prepare(`DELETE FROM ${T} WHERE ${q("id")} = ? AND ${scope.sql}`).bind(id, ...scope.binds));
        writes.push(a.db.prepare("UPDATE _counts SET rows = MAX(rows - 1, 0) WHERE site_key = ?").bind(a.key));
        deletes.push(tn);
      }
      guardNext({ kind: "step", step: i, table: tn, id });
      if (kind === "update") writes.push(...fileWrites(a, caller, tn, t, id, fileVals!, false, fileGuards, at, fileOps));
      // The guard checks the write itself, so it goes right after it (before the count update).
      if (kind === "delete") {
        const g = writes.pop()!;
        const count = writes.pop()!;
        writes.push(g, count, ...fileDeletes(a, tn, t, id, at, fileOps));
        // A deleted row's jobs go with it (scheduled jobs spec, section 4).
        writes.push(a.db.prepare("UPDATE _jobs SET status = 'cancelled', reason = 'The row was deleted', updated_at = ? WHERE site_key = ? AND row_id = ? AND status IN ('pending', 'paused')").bind(at, a.key, id));
      }
      firstRow ??= [tn, id];
    }
  }
  if (reserve) {
    stmts.push(a.db.prepare("UPDATE _counts SET rows = rows + ?1 WHERE site_key = ?2 AND rows + ?1 <= ?3").bind(reserve, a.key, a.row.row_limit), guard(a.db, 0));
  }
  stmts.push(...writes);

  const vals: Record<string, [unknown, unknown]> = {};
  for (const c of def.audit ?? []) if (Object.hasOwn(newValues, c)) vals[c] = [subject?.[c] ?? null, newValues[c]];
  const [tbl, rowId] = subjectRaw ? [subjectTable!, subjectRaw.id as string] : (firstRow ?? ["", null]);
  stmts.push(
    a.db
      .prepare(`INSERT INTO ${q(auditName(a.key))} (at, actor, via, client, op, tbl, row_id, columns, vals, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok')`)
      .bind(at, caller.actor, caller.via, caller.client ?? null, op, tbl, rowId, changed.size ? JSON.stringify([...changed]) : null, Object.keys(vals).length ? JSON.stringify(vals) : null),
  );
  if (key) {
    stmts.push(a.db.prepare("DELETE FROM _action_keys WHERE site_key = ? AND action = ? AND email = ? AND key = ? AND at <= ?").bind(a.key, name, caller.actor, key, at - KEY_MS));
    stmts.push(a.db.prepare("INSERT INTO _action_keys (site_key, action, key, email, result, at) VALUES (?, ?, ?, ?, NULL, ?)").bind(a.key, name, key, caller.actor, at));
  }

  // A check-first run: a last statement that always fails rolls back everything before it.
  if (opts.dryRun) {
    guards.push({ kind: "dry" });
    stmts.push(a.db.prepare("INSERT INTO _guard (item) SELECT ?").bind(guards.length));
  }

  // 7. Run it; a failed guard names the precondition or step.
  let batchResults: D1Result<unknown>[];
  try {
    batchResults = await a.db.batch(stmts);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const file = failedFileGuard(message, fileGuards);
    if (file) {
      if (!opts.dryRun) await logRefused(r, op, "file_refused", file.table, null);
      throw await explainFile(a, caller, file);
    }
    const item = /CHECK constraint failed: batch_item_(\d+)/.exec(message);
    if (item) {
      const g = guards[Number(item[1]) - 1];
      if (g?.kind === "dry") return { ok: true, result: null, dryRun: true, ...(importing ? { dropped } : {}) };
      if (g?.kind === "conflict") {
        if (!opts.dryRun) await logRefused(r, op, "conflict", subjectTable!, subjectRaw!.id);
        throw err(409, "conflict", `This ${subjectTable} row was changed by someone else while ${name} ran.`, "Run the action again: it will use the new version.");
      }
      if (g?.kind === "precondition") {
        if (!opts.dryRun) await logRefused(r, op, "precondition_failed", tbl, rowId);
        throw err(409, "precondition_failed", g.message ?? `${name} can't run now.`, "Nothing was changed.");
      }
      if (g?.kind === "limit") {
        if (!opts.dryRun) await logRefused(r, op, "limit", tbl, rowId);
        throw err(429, "limit", g.message!, "Wait for jobs to run, or cancel some, then try again.");
      }
      if (g?.kind === "step") {
        if (!opts.dryRun) await logRefused(r, op, "not_found", g.table!, g.id);
        throw err(404, "not_found", `Step ${g.step! + 1} of ${name} found no ${g.table} row ${show(g.id)} it may change, so nothing was changed.`, "Check the id; the row may have been deleted, or it isn't yours.");
      }
    }
    if (/UNIQUE constraint failed: _action_keys/.test(message) && key) {
      return { ok: true, result: null, repeated: true };
    }
    const mapped = constraintError(a, message, deletes.length > 0);
    if (mapped) throw mapped;
    console.error("action failed", name, message);
    throw err(500, "internal", `Formelab couldn't run ${name}.`, "Try again. Nothing was changed.");
  }

  // 8. After the commit: the result, notifications.
  if (fileOps.length) await auditFileOps(a, caller, stmts, batchResults, fileOps);
  const result = await results(r, def, ctx, subjectTable, subjectRaw?.id as string | undefined);
  if (key) {
    await a.db.prepare("UPDATE _action_keys SET result = ? WHERE site_key = ? AND action = ? AND email = ? AND key = ?").bind(JSON.stringify(result ?? null).slice(0, 64 * 1024), a.key, name, caller.actor, key).run().catch(() => {});
  }
  const after: Promise<unknown>[] = [];
  for (const o of optouts) after.push(addOptOut(r.env, r.site.id, o.email, o.reason ?? `Added by ${name}`, caller.actor).catch((e) => console.error("opt-out failed", e instanceof Error ? e.message : "")));
  if (emails.length) after.push(queueEmails(r, name, emails, ctx, tbl, rowId).catch((e) => console.error("action email failed", e instanceof Error ? e.message : "")));
  // Opt-outs and emails are part of the action's outcome: done before it returns.
  await Promise.all(after);
  if (notifies.length) {
    const send = notify(r, notifies, ctx).catch((e) => console.error("action notify failed", e instanceof Error ? e.message : ""));
    if (r.waitUntil) r.waitUntil(send);
    else await send;
  }
  return { ok: true, result, ...(importing ? { dropped } : {}) };
}

/** What the caller gets back (section 3.1): rows as the caller may see them now. */
async function results(r: Run, def: ActionDef, ctx: Ctx, subjectTable: string | null, subjectId: string | undefined): Promise<unknown> {
  const tableOfAs = (n: string) => def.do.find((e) => e.as === n)?.insert;
  const one = async (v: unknown): Promise<unknown> => {
    if (v === "subject") return subjectTable && subjectId ? dbGet(r.a, r.caller, subjectTable, subjectId) : null;
    if (typeof v === "string" && /^inserted\.[a-z][a-z0-9_]*$/.test(v)) {
      const n = v.slice(9);
      const id = ctx.inserted[n];
      const tn = tableOfAs(n);
      return id && tn ? dbGet(r.a, r.caller, tn, id) : null;
    }
    return resolve(v, ctx);
  };
  if (def.returns === undefined) {
    const named = Object.keys(ctx.inserted).filter((k) => !k.startsWith("_"));
    return named.length ? { inserted: Object.fromEntries(named.map((k) => [k, ctx.inserted[k]])) } : {};
  }
  if (typeof def.returns === "string") return one(def.returns);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(def.returns)) out[k] = await one(v);
  return out;
}

/** notify steps, after the commit: never fail the action. Only people who can open the app get them. */
async function notify(r: Run, list: NotifyEffect[], ctx: Ctx) {
  if (!(await flagOnForOwner(r.env, "notifications", r.site.owner_email))) return;
  const origin = siteOrigin(r.env, r.site.host_label);
  for (const n of list) {
    let to: string[];
    if (isObject(n.to) && !Array.isArray(n.to)) {
      const role = (n.to as { role: string }).role;
      to = (await membersOf(r.env, r.site, r.logic.default_role)).filter((m) => m.role === role).map((m) => m.email).slice(0, 50);
    } else {
      to = (Array.isArray(n.to) ? n.to : [n.to]).map((x) => asText(resolve(x, ctx))).filter((x) => x.includes("@"));
    }
    if (!to.length) continue;
    const message = {
      to,
      title: asText(resolve(n.title, ctx)).slice(0, 100) || "Update",
      ...(n.body ? { body: asText(resolve(n.body, ctx)).slice(0, 500) } : {}),
      ...(n.url ? { url: asText(resolve(n.url, ctx)) } : {}),
    };
    const sender = { email: r.caller.who.email ?? r.site.owner_email, manages: true, role: null, via: "api" as const };
    try {
      await sendNotification(r.env, r.site, sender, message, origin);
    } catch (e) {
      console.error("action notify failed", e instanceof ApiError ? e.code : "");
    }
  }
}

// ---------------------------------------------------------------------------
// Access grants (section 8)
// ---------------------------------------------------------------------------

export function grantInput(tn: string, g: GrantDef): Record<string, Column> {
  return {
    id: { type: "ref", table: tn, required: true },
    email: { type: "email", required: true },
    ...(g.level.length > 1 ? { level: { type: "text", enum: g.level } } : {}),
    days: { type: "integer", required: true, min: 1, max: g.max_days },
    reason: { type: "text", max: 500 },
  };
}
export const revokeInput = (tn: string): Record<string, Column> => ({ id: { type: "ref", table: tn, required: true }, email: { type: "email", required: true } });

/** Whether the caller may share rows of the table: owners and editors, and the roles in "by". */
export function mayGrant(g: GrantDef, c: Caller): boolean {
  if (platform(c) || c.who.guest) return false;
  return c.who.manages || (!!c.who.role && g.by.includes(c.who.role));
}

/** Whether the caller can see the row to share it: for "own" readers, one that's theirs (not one shared with them). */
async function sharable(r: Run, tn: string, id: string) {
  const { a, caller } = r;
  const t = a.tables[tn]!;
  const lv = caller.who.manages ? "all" : (roleEntry(t.access.read, caller.who.role) ?? "none");
  const scope = lv === "own" ? ownerPredicate(a, t, caller, "read", false) : lv === "all" ? { sql: "1", binds: [] } : { sql: "0", binds: [] };
  const row = await a.db.prepare(`SELECT ${q("id")} FROM ${q(tableName(a.key, tn))} WHERE ${q("id")} = ? AND ${scope.sql}`).bind(id, ...scope.binds).first();
  return { lv, row };
}

async function runGrant(r: Run, tn: string, granting: boolean, rawInput: unknown): Promise<{ ok: true; result: unknown }> {
  const { a, caller } = r;
  const g = r.logic.grants![tn]!;
  const name = granting ? grantName(tn) : revokeName(tn);
  const op = `action:${name}`;
  const t = a.tables[tn];
  if (!t) throw err(409, "not_available", `${name} needs the table ${tn}, which the app doesn't have now.`, "Ask the app's owner to publish the app again.");
  if (!mayGrant(g, caller)) {
    await logRefused(r, op, "not_allowed", tn, isObject(rawInput) ? rawInput.id : null);
    throw notAllowed(`You can't share ${tn} rows in this app.`);
  }
  const input = checkInput(granting ? grantInput(tn, g) : revokeInput(tn), rawInput);
  const id = input.id as string;
  const email = input.email as string;
  const { lv, row } = await sharable(r, tn, id);
  if (!row) {
    await logRefused(r, op, lv === "none" ? "not_allowed" : "not_found", tn, id);
    throw lv === "none" ? notAllowed(`You can't share ${tn} rows in this app.`) : notFoundRow(tn, id);
  }
  const at = now();
  const audit = (vals: Record<string, [unknown, unknown]>) =>
    a.db
      .prepare(`INSERT INTO ${q(auditName(a.key))} (at, actor, via, client, op, tbl, row_id, columns, vals, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'ok')`)
      .bind(at, caller.actor, caller.via, caller.client ?? null, op, tn, id, JSON.stringify(vals));
  if (!granting) {
    const [res] = await a.db.batch([a.db.prepare("DELETE FROM _grants WHERE site_key = ? AND tbl = ? AND row_id = ? AND email = ?").bind(a.key, tn, id, email), audit({ email: [email, null] })]);
    return { ok: true, result: { revoked: (res!.meta.changes ?? 0) > 0, id, email } };
  }
  if (email === caller.who.email) throw invalid("You can't share a row with yourself.");
  // Only someone who can open the app: removing them from it later makes the grant useless at once.
  const { isAppMember } = await import("../members");
  if (!(await isAppMember(r.env, r.site, email))) throw invalid(`${email} can't open this app. Add them to it first, then share the row.`, { field: "email" });
  const level = (input.level as string | null) ?? g.level[0]!;
  const expires = at + (input.days as number) * KEY_MS;
  await a.db.batch([
    a.db
      .prepare(
        `INSERT INTO _grants (site_key, tbl, row_id, email, level, expires_at, granted_by, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_key, tbl, email, row_id) DO UPDATE SET level = excluded.level, expires_at = excluded.expires_at, granted_by = excluded.granted_by, reason = excluded.reason, at = excluded.at`,
      )
      .bind(a.key, tn, id, email, level, expires, caller.actor, (input.reason as string | null) ?? null, at),
    audit({ email: [null, email], level: [null, level], expires_at: [null, expires] }),
  ]);
  return { ok: true, result: { granted: { id, email, level, expires_at: expires } } };
}

/** The people a row is shared with now (for the app's screens): owners, editors and "by" roles. */
export async function listGrants(r: Run, tn: string, id: unknown) {
  const g = r.logic.grants?.[tn];
  if (!g || !Object.hasOwn(r.logic.grants!, tn)) throw err(404, "not_found", `${tn} rows can't be shared in this app.`, "Declare grants for the table in formelab.json.");
  if (!mayGrant(g, r.caller)) throw notAllowed(`You can't see who ${tn} rows are shared with.`);
  if (typeof id !== "string") throw invalid("id must be a row's id.");
  if (!r.a.tables[tn]) throw notFoundRow(tn, id);
  const { lv, row } = await sharable(r, tn, id);
  if (!row) throw lv === "none" ? notAllowed(`You can't see who ${tn} rows are shared with.`) : notFoundRow(tn, id);
  const { results } = await r.a.db
    .prepare("SELECT email, level, expires_at, granted_by, reason, at FROM _grants WHERE site_key = ? AND tbl = ? AND row_id = ? AND expires_at > ? ORDER BY at DESC")
    .bind(r.a.key, tn, id, now())
    .all();
  return results;
}

// ---------------------------------------------------------------------------
// Named queries (section 7)
// ---------------------------------------------------------------------------

/** A query's where with params filled in; conditions whose param was left out are dropped. */
function queryWhere(where: Condition | undefined, ctx: Ctx): Condition | undefined {
  if (!where) return undefined;
  const missing = (v: unknown) => hasTemplate(v) && namesIn(v).some((n) => n.startsWith("params.") && (ctx.params?.[n.slice(7)] ?? null) === null);
  const one = (o: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "or") {
        const alts = (v as Condition[]).map(one).filter((x) => Object.keys(x).length);
        if (alts.length) out.or = alts;
        continue;
      }
      if (isObject(v)) {
        const ops = Object.entries(v).filter(([, x]) => !(Array.isArray(x) ? x.some(missing) : missing(x)));
        if (ops.length) out[k] = Object.fromEntries(ops.map(([op, x]) => [op, Array.isArray(x) ? x.map((y) => resolve(y, ctx)) : resolve(x, ctx)]));
      } else if (!missing(v)) {
        out[k] = resolve(v, ctx);
      }
    }
    return out;
  };
  return one(where);
}

/** Runs a named query with the caller's read access. */
export async function runQuery(r: Run, name: unknown, rawParams: unknown, page: { after?: unknown; limit?: unknown } = {}) {
  const queries = r.logic.queries ?? {};
  if (typeof name !== "string" || !Object.hasOwn(queries, name)) throw err(404, "not_found", `This app has no query called ${show(name)}.`, `Its queries: ${Object.keys(queries).join(", ") || "none"}.`);
  const qd = queries[name]!;
  const params = checkInput(qd.params ?? {}, rawParams, "params");
  const ctx: Ctx = { input: {}, subject: null, user: { email: r.caller.who.email, role: r.caller.who.role }, now: now(), today: todayIn(r.logic.timezone), inserted: {}, params };
  const where = queryWhere(qd.where, ctx);
  if (qd.count) return { count: await dbCount(r.a, r.caller, qd.table, { where, ...(qd.count.group ? { group: qd.count.group } : {}) }) };
  const t = r.a.tables[qd.table];
  if (!t) throw err(409, "not_available", `${name} needs the table ${qd.table}, which the app doesn't have now.`, "Ask the app's owner to publish the app again.");
  const visible = visibleColumns(t, r.caller);
  return dbSelect(r.a, r.caller, qd.table, {
    ...(where ? { where } : {}),
    ...(qd.order ? { order: qd.order } : {}),
    ...(qd.select ? { select: qd.select.filter((c) => visible.includes(c)) } : {}),
    ...(qd.include ? { include: qd.include } : {}),
    limit: page.limit ?? qd.limit ?? 50,
    ...(page.after !== undefined && page.after !== null ? { after: page.after } : {}),
  });
}
