// Automations an app declares in formelab.json ("automations"): what happens, on the server, when
// something arrives in a mailbox the owner connected and granted to the app, with nobody in the app.
// Declarative only: a trigger, a match, values pulled out with patterns, then fixed steps (save a
// record, reply in the thread, notify the owner). No app code runs on the server.
// Checked when the app is published (src/rules.ts); run by src/automations.ts.
import { err } from "./errors";

export const TRIGGERS = ["gmail.message", "gmail.reply"] as const;
export type Trigger = (typeof TRIGGERS)[number];
/** Gmail-derived records live under this key prefix, which MCP never reads or writes (src/kv.ts). */
export const GMAIL_KEY_PREFIX = "gmail:";
export const MAX_AUTOMATIONS = 10;
const MAX_PATTERN = 500;
const MAX_TEMPLATE = 4000;
const MAX_VALUE_JSON = 8 * 1024;
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const VAR_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MATCH_FIELDS = ["from", "to", "subject", "body"] as const;
type Field = (typeof MATCH_FIELDS)[number];

export interface Extract {
  in: Field;
  pattern: string;
}
export interface Automation {
  on: Trigger;
  /** Patterns on the email's fields, and on "mailbox" (the receiving address), all of which must match. */
  match?: Partial<Record<Field | "mailbox", string>>;
  extract?: Record<string, Extract>;
  save?: { key: string; value?: Record<string, unknown>; merge?: boolean; append?: Record<string, Record<string, unknown>> };
  reply?: { body: string; subject?: string; to?: string; once_per: string };
  notify?: { title: string; body?: string; url?: string };
}
export type Automations = Record<string, Automation>;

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
    onlyKeys(a, w, ["on", "match", "extract", "save", "reply", "notify"]);
    if (!TRIGGERS.includes(a.on as Trigger)) throw bad(`${w}.on must be "gmail.message" (a new email) or "gmail.reply" (a reply in a thread the app handled).`);
    if (a.match !== undefined) {
      if (!isObject(a.match)) throw bad(`${w}.match must be an object, like {"from": "zillow\\\\.com"}.`);
      onlyKeys(a.match, `${w}.match`, [...MATCH_FIELDS, "mailbox"]);
      for (const [f, p] of Object.entries(a.match)) pattern(p, `${w}.match.${f}`);
    }
    if (a.extract !== undefined) {
      if (!isObject(a.extract)) throw bad(`${w}.extract must be an object of names and patterns, like {"name": "Name:\\\\s*(.+)"}.`);
      for (const [k, x] of Object.entries(a.extract)) {
        if (!VAR_RE.test(k) || k === "message" || k === "mailbox" || k === "mailbox_user") throw bad(`${w}.extract name ${JSON.stringify(k).slice(0, 40)} must be lowercase letters, digits or "_", and not "message", "mailbox" or "mailbox_user".`);
        const spec = typeof x === "string" ? { in: "body", pattern: x } : x;
        if (!isObject(spec)) throw bad(`${w}.extract.${k} must be a pattern, or {"in": "subject", "pattern": "..."}.`);
        onlyKeys(spec, `${w}.extract.${k}`, ["in", "pattern"]);
        if (!MATCH_FIELDS.includes(spec.in as Field)) throw bad(`${w}.extract.${k}.in must be "from", "to", "subject" or "body".`);
        const p = pattern(spec.pattern, `${w}.extract.${k}.pattern`);
        if (!/\((?!\?)/.test(p) && !/\(\?<[a-z]/i.test(p)) throw bad(`${w}.extract.${k} needs one group in parentheses around the part to keep.`);
        (a.extract as Record<string, unknown>)[k] = spec;
      }
    }
    if (a.save !== undefined) {
      const s = a.save;
      if (!isObject(s)) throw bad(`${w}.save must be an object, like {"key": "gmail:lead:{{message.thread_id}}", "value": {...}}.`);
      onlyKeys(s, `${w}.save`, ["key", "value", "merge", "append"]);
      template(s.key, `${w}.save.key`);
      if (!(s.key as string).startsWith(GMAIL_KEY_PREFIX)) throw bad(`${w}.save.key must start with "${GMAIL_KEY_PREFIX}": records made from email are kept apart (AI tools can't read them).`);
      if (s.value !== undefined) valueTemplate(s.value, `${w}.save.value`);
      if (s.merge !== undefined && typeof s.merge !== "boolean") throw bad(`${w}.save.merge must be true or false.`);
      if (s.append !== undefined) {
        if (!isObject(s.append)) throw bad(`${w}.save.append must be an object of list fields, like {"messages": {"at": "{{message.date}}"}}.`);
        for (const [f, item] of Object.entries(s.append)) valueTemplate(item, `${w}.save.append.${f}`);
      }
      if (s.value === undefined && s.append === undefined) throw bad(`${w}.save needs "value" or "append".`);
    }
    if (a.reply !== undefined) {
      const r = a.reply;
      if (!isObject(r)) throw bad(`${w}.reply must be an object, like {"body": "Hi {{name}}...", "once_per": "{{message.thread_id}}"}.`);
      onlyKeys(r, `${w}.reply`, ["body", "subject", "to", "once_per"]);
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

/** What the owner approves when giving an app a mailbox: a digest of its automations. */
export async function automationsHash(a: Automations): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(a)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
