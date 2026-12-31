// Automations an app declares in formelab.json ("automations"): what happens, on the server, when
// something arrives in a mailbox the owner connected and granted to the app, with nobody in the app.
// Declarative only: a trigger, a match, values pulled out with patterns, then fixed steps (save a
// record, reply in the thread, notify the owner). No app code runs on the server.
// Checked when the app is published (src/rules.ts); run by src/automations.ts.
import { err } from "./errors";

export const TRIGGERS = ["gmail.message", "gmail.reply", "gmail.sent"] as const;
export type Trigger = (typeof TRIGGERS)[number];
/** Gmail-derived records live under this key prefix, which MCP never reads or writes (src/kv.ts). */
export const GMAIL_KEY_PREFIX = "gmail:";
/** Placeholders Formelab fills, which an email's extracted values can never stand in for. */
const RESERVED_VARS = ["message", "mailbox", "mailbox_user", "conversation", "record"];
/** A gmail.reply automation's save into the conversation it answers. */
export const INTO_CONVERSATION = /^\{\{\s*conversation\s*\}\}$/;
export const MAX_AUTOMATIONS = 10;
const MAX_PATTERN = 500;
const MAX_TEMPLATE = 4000;
const MAX_VALUE_JSON = 8 * 1024;
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const VAR_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** reply_to*: the Reply-To header as sent ("" without one). labels: the names of the labels you made, tested one by one. */
const MATCH_FIELDS = ["from", "reply_to", "reply_to_email", "reply_to_name", "to", "subject", "body", "labels"] as const;
type Field = (typeof MATCH_FIELDS)[number];

export interface Extract {
  in: Field;
  pattern: string;
}
export interface Automation {
  on: Trigger;
  /** Patterns on the email's fields, and on "mailbox" (the receiving address), all of which must match. */
  match?: Partial<Record<Field | "mailbox", string>>;
  /** Patterns like match's: an email any one of them matches is left out. */
  unless?: Partial<Record<Field | "mailbox", string>>;
  extract?: Record<string, Extract>;
  save?: KvSave | TableSave;
  /** Run one of the app's actions (src/appdata/actions.ts) as "system", with inputs filled from the email. */
  action?: ActionStep;
  /** from: "receiving" (default, the mailbox the email arrived in) or "assignee:{{record.<field>}}". */
  reply?: { body: string; subject?: string; to?: string; once_per: string; from?: string };
  notify?: { title: string; body?: string; url?: string };
}
export type Automations = Record<string, Automation>;
/** Save into a kv record under gmail:. */
export interface KvSave {
  key: string;
  value?: Record<string, unknown>;
  merge?: boolean;
  append?: Record<string, Record<string, unknown>>;
}
/** Save into an App Data table: a new row, or the row whose upsert_on column has the same value. */
export interface TableSave {
  table: string;
  upsert_on?: string;
  values: Record<string, string | number | boolean | null>;
}
/** An automation step that runs an action: its inputs are text with placeholders, numbers, booleans or null. */
export interface ActionStep {
  name: string;
  input?: Record<string, string | number | boolean | null>;
}
export const isTableSave = (s: KvSave | TableSave): s is TableSave => "table" in s;
/** Placeholders holding the email's own text: only for columns marked "source": "gmail". */
export const EMAIL_TEXT_RE = /\{\{\s*message\.(body|snippet)\s*\}\}/i;

const HINT = "Fix the automations in formelab.json and publish again. The guide's Automations section shows the format.";
const bad = (message: string) => err(400, "rules_invalid", `formelab.json: automations${message}`, HINT);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(o: Record<string, unknown>, where: string, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${where}.${k} isn't a known setting. Use ${allowed.map((a) => `"${a}"`).join(", ")}.`);
}

function pattern(v: unknown, where: string): string {
  if (typeof v !== "string" || !v || v.length > MAX_PATTERN) throw bad(`${where} must be a pattern (a regular expression) of 1 to ${MAX_PATTERN} characters.`);
  try {
    new RegExp(v, "i");
  } catch {
    throw bad(`${where} isn't a valid regular expression.`);
  }
  // A repeated group that itself repeats, like (a+)+ or (\w*)*, can take forever on some emails.
  if (/\([^()]*[+*}][^()]*\)[+*{]/.test(v)) throw bad(`${where} repeats a group that already repeats, like (a+)+. Simplify it, for example a+.`);
  return v;
}

function template(v: unknown, where: string, required = true): void {
  if (v === undefined && !required) return;
  if (typeof v !== "string" || (required && !v.trim()) || v.length > MAX_TEMPLATE) throw bad(`${where} must be text of at most ${MAX_TEMPLATE} characters.`);
}

function valueTemplate(v: unknown, where: string): void {
  if (!isObject(v)) throw bad(`${where} must be an object, like {"name": "{{name}}"}.`);
  if (JSON.stringify(v).length > MAX_VALUE_JSON) throw bad(`${where} is larger than 8 KB.`);
}

/** Checks formelab.json's "automations". Throws rules_invalid with the exact problem. */
export function parseAutomations(v: unknown): Automations {
  if (!isObject(v)) throw bad(` must be an object of named automations, like {"new_lead": {"on": "gmail.message", ...}}.`);
  const names = Object.keys(v);
  if (names.length > MAX_AUTOMATIONS) throw bad(` has ${names.length} automations; the most is ${MAX_AUTOMATIONS}.`);
  for (const [name, a] of Object.entries(v)) {
    const w = `.${name.slice(0, 32)}`;
    if (!NAME_RE.test(name)) throw bad(` name ${JSON.stringify(name).slice(0, 40)} must use lowercase letters, digits, "_" or "-", start with a letter and be at most 32 characters.`);
    if (!isObject(a)) throw bad(`${w} must be an object.`);
    onlyKeys(a, w, ["on", "match", "unless", "extract", "save", "action", "reply", "notify"]);
    if (!TRIGGERS.includes(a.on as Trigger)) throw bad(`${w}.on must be "gmail.message" (a new email), "gmail.reply" (a reply in a thread the app handled) or "gmail.sent" (an email sent from the mailbox in such a thread).`);
    // Sent mail is only recorded: replying to or announcing your own email would make no sense.
    if (a.on === "gmail.sent" && (a.reply !== undefined || a.notify !== undefined)) throw bad(`${w} is on "gmail.sent", which can only save or run an action.`);
    for (const k of ["match", "unless"] as const) {
      const m = a[k];
      if (m === undefined) continue;
      if (!isObject(m)) throw bad(`${w}.${k} must be an object, like {"from": "zillow\\\\.com"}.`);
      onlyKeys(m, `${w}.${k}`, [...MATCH_FIELDS, "mailbox"]);
      for (const [f, p] of Object.entries(m)) pattern(p, `${w}.${k}.${f}`);
    }
    if (a.extract !== undefined) {
      if (!isObject(a.extract)) throw bad(`${w}.extract must be an object of names and patterns, like {"name": "Name:\\\\s*(.+)"}.`);
      for (const [k, x] of Object.entries(a.extract)) {
        if (!VAR_RE.test(k) || RESERVED_VARS.includes(k)) throw bad(`${w}.extract name ${JSON.stringify(k).slice(0, 40)} must be lowercase letters, digits or "_", and not ${RESERVED_VARS.map((x) => `"${x}"`).join(", ")}.`);
        const spec = typeof x === "string" ? { in: "body", pattern: x } : x;
        if (!isObject(spec)) throw bad(`${w}.extract.${k} must be a pattern, or {"in": "subject", "pattern": "..."}.`);
        onlyKeys(spec, `${w}.extract.${k}`, ["in", "pattern"]);
        if (!MATCH_FIELDS.includes(spec.in as Field)) throw bad(`${w}.extract.${k}.in must be one of ${MATCH_FIELDS.map((f) => `"${f}"`).join(", ")}.`);
        const p = pattern(spec.pattern, `${w}.extract.${k}.pattern`);
        if (!/\((?!\?)/.test(p) && !/\(\?<[a-z]/i.test(p)) throw bad(`${w}.extract.${k} needs one group in parentheses around the part to keep.`);
        (a.extract as Record<string, unknown>)[k] = spec;
      }
    }
    if (a.save !== undefined) {
      const s = a.save;
      if (!isObject(s)) throw bad(`${w}.save must be an object, like {"key": "gmail:lead:{{message.thread_id}}", "value": {...}}.`);
      if ("table" in s) {
        // Checked against the app's tables in src/rules.ts, once both are parsed.
        onlyKeys(s, `${w}.save`, ["table", "upsert_on", "values"]);
        if (typeof s.table !== "string") throw bad(`${w}.save.table must name one of the app's tables.`);
        if (s.upsert_on !== undefined && typeof s.upsert_on !== "string") throw bad(`${w}.save.upsert_on must name a unique column of ${s.table}.`);
        if (!isObject(s.values) || !Object.keys(s.values).length) throw bad(`${w}.save.values must be an object of columns, like {"name": "{{name}}"}.`);
        if (JSON.stringify(s.values).length > MAX_VALUE_JSON) throw bad(`${w}.save.values is larger than 8 KB.`);
        for (const [c, v] of Object.entries(s.values)) {
          if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw bad(`${w}.save.values.${c} must be text (with placeholders), a number, true, false or null.`);
          if (typeof v === "string") template(v, `${w}.save.values.${c}`, false);
        }
      } else {
        onlyKeys(s, `${w}.save`, ["key", "value", "merge", "append"]);
        template(s.key, `${w}.save.key`);
        // A reply may save to the conversation it answers, always a gmail: record (an automation's key or a manual send's).
        const intoConversation = (a.on === "gmail.reply" || a.on === "gmail.sent") && INTO_CONVERSATION.test(s.key as string);
        if (!intoConversation && !(s.key as string).startsWith(GMAIL_KEY_PREFIX)) throw bad(`${w}.save.key must start with "${GMAIL_KEY_PREFIX}": records made from email are kept apart (AI tools can't read them).`);
        if (s.value !== undefined) valueTemplate(s.value, `${w}.save.value`);
        if (s.merge !== undefined && typeof s.merge !== "boolean") throw bad(`${w}.save.merge must be true or false.`);
        if (s.append !== undefined) {
          if (!isObject(s.append)) throw bad(`${w}.save.append must be an object of list fields, like {"messages": {"at": "{{message.date}}"}}.`);
          for (const [f, item] of Object.entries(s.append)) valueTemplate(item, `${w}.save.append.${f}`);
        }
        if (s.value === undefined && s.append === undefined) throw bad(`${w}.save needs "value" or "append".`);
      }
    }
    if (a.action !== undefined) {
      const s = a.action;
      if (!isObject(s)) throw bad(`${w}.action must be an object, like {"name": "create_lead_from_email", "input": {"name": "{{name}}"}}.`);
      onlyKeys(s, `${w}.action`, ["name", "input"]);
      if (typeof s.name !== "string" || !s.name) throw bad(`${w}.action.name must name one of the app's actions.`);
      if (s.input !== undefined) {
        if (!isObject(s.input)) throw bad(`${w}.action.input must be an object of the action's inputs.`);
        if (JSON.stringify(s.input).length > MAX_VALUE_JSON) throw bad(`${w}.action.input is larger than 8 KB.`);
        for (const [c, v] of Object.entries(s.input)) {
          if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw bad(`${w}.action.input.${c} must be text (with placeholders), a number, true, false or null.`);
          if (typeof v === "string") template(v, `${w}.action.input.${c}`, false);
        }
      }
    }
    if (a.reply !== undefined) {
      const r = a.reply;
      if (!isObject(r)) throw bad(`${w}.reply must be an object, like {"body": "Hi {{name}}...", "once_per": "{{message.thread_id}}"}.`);
      onlyKeys(r, `${w}.reply`, ["body", "subject", "to", "once_per", "from"]);
      if (r.from !== undefined && r.from !== "receiving" && !assigneeField(r.from))
        throw bad(`${w}.reply.from must be "receiving" (the mailbox the email arrived in) or "assignee:{{record.<field>}}" (the mailbox of the person named in that field of the conversation's record).`);
      template(r.body, `${w}.reply.body`);
      template(r.subject, `${w}.reply.subject`, false);
      template(r.to, `${w}.reply.to`, false);
      template(r.once_per, `${w}.reply.once_per`);
    }
    if (a.notify !== undefined) {
      const n = a.notify;
      if (!isObject(n)) throw bad(`${w}.notify must be an object, like {"title": "New lead", "body": "{{name}}"}.`);
      onlyKeys(n, `${w}.notify`, ["title", "body", "url"]);
      template(n.title, `${w}.notify.title`);
      template(n.body, `${w}.notify.body`, false);
      template(n.url, `${w}.notify.url`, false);
    }
  }
  return v as Automations;
}

/** Fills {{name}} and {{message.subject}} placeholders; unknown names become "". */
/** The record field a reply's "from": "assignee:{{record.<field>}}" names, or null. */
export function assigneeField(from: unknown): string | null {
  return typeof from === "string" ? (/^assignee:\{\{\s*record\.([a-z][a-z0-9_]{0,63})\s*\}\}$/i.exec(from)?.[1] ?? null) : null;
}

export function render(t: string, vars: Record<string, unknown>): string {
  return t.replace(/\{\{\s*([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)?)\s*\}\}/gi, (_, path: string) => {
    let v: unknown = vars;
    for (const part of path.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[part] : undefined;
    return v === undefined || v === null ? "" : String(v);
  });
}

/** render() over every string in an object (record values and list items). */
export function renderValue(v: unknown, vars: Record<string, unknown>): unknown {
  if (typeof v === "string") return render(v, vars);
  if (Array.isArray(v)) return v.map((x) => renderValue(x, vars));
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renderValue(x, vars)]));
  return v;
}

/** Whether these automations may read Gmail labels, which takes one more request to Gmail to get their names. */
export const usesLabels = (a: Automations) => JSON.stringify(a).includes("labels");

/** What the owner approves when giving an app a mailbox: a digest of its automations. */
export async function automationsHash(a: Automations): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(a)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
