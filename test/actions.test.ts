// App Actions (docs/specs/2026-12-06-app-actions.md): declaring actions, queries and grants, and
// running them through the app's runtime API as each kind of person.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parseLogic, runAction, todayIn } from "../src/appdata/actions";
import { openDb, type Caller } from "../src/appdata/db";
import { parseTables } from "../src/appdata/schema";
import { parseRules } from "../src/rules";
import { appAt, call, OWNER, PAGE, publishZip, uniq } from "./helpers";
import FIXTURE from "../docs/test-plans/fixtures/app-actions/formelab.json";

const ADMIN = "boss@example.com";
const AGENT = "agent@example.com";
const AGENT2 = "agent2@example.com";

type Err = { error: { code: string; message: string; details?: Record<string, unknown> } };
type Row = Record<string, unknown> & { id: string; _version: number };

const TABLES = {
  leads: {
    owner_column: "assigned_to",
    columns: {
      assigned_to: { type: "email" },
      display_name: { type: "text", max: 120 },
      stage: { type: "text", enum: ["new", "contacted", "showing", "applied", "won", "lost"], default: "new" },
      opted_out: { type: "boolean", default: false },
      last_contact: { type: "timestamp" },
      inquiry_thread: { type: "text", max: 64, unique: true },
      prospect_email: { type: "email", source: "gmail" },
    },
    indexes: [["stage"]],
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all" }, update: { admin: "all" }, delete: { admin: "all" } },
  },
  notes: {
    owner_via: "lead_id",
    columns: { lead_id: { type: "ref", table: "leads", on_delete: "cascade", required: true }, text: { type: "text", required: true, max: 4000 } },
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all" }, update: { admin: "all" }, delete: { admin: "all" } },
  },
  showings: {
    owner_via: "lead_id",
    columns: { lead_id: { type: "ref", table: "leads", on_delete: "cascade", required: true }, at: { type: "timestamp", required: true }, status: { type: "text", enum: ["invited", "confirmed", "declined"], default: "invited" } },
    access: { read: { admin: "all", agent: "own" } },
  },
};

const ACTIONS = {
  update_lead_stage: {
    description: "Move a lead to another pipeline stage.",
    input: {
      lead_id: { type: "ref", table: "leads", required: true },
      stage: { type: "text", enum: ["contacted", "showing", "applied", "won", "lost"], required: true },
      reason: { type: "text", max: 500 },
    },
    roles: { admin: "all", agent: "own" },
    subject: "lead_id",
    require: [
      { transition: { column: "stage", to: "{{input.stage}}", allowed: { new: ["contacted", "lost"], contacted: ["showing", "lost"], showing: ["applied", "lost"], applied: ["won", "lost"] } }, message: "A lead can't move from {{subject.stage}} to {{input.stage}}." },
      { where: { opted_out: false }, message: "This lead opted out." },
      { input: { stage: "lost" }, then_required: ["reason"], message: "Say why the lead was lost." },
    ],
    do: [
      { update: "subject", set: { stage: "{{input.stage}}", last_contact: "{{now}}" } },
      { insert: "notes", values: { lead_id: "{{input.lead_id}}", text: "Stage: {{subject.stage}} to {{input.stage}}. {{input.reason}}" }, if: { "input.reason": { null: false } } },
    ],
    audit: ["stage"],
    returns: { lead: "subject", day: "{{today}}" },
    idempotent: true,
  },
  add_lead_note: {
    description: "Add a note to a lead.",
    input: { lead_id: { type: "ref", table: "leads", required: true }, text: { type: "text", required: true, max: 4000 } },
    roles: { admin: "all", agent: "own" },
    subject: "lead_id",
    do: [{ insert: "notes", values: { lead_id: "{{input.lead_id}}", text: "{{input.text}}" }, as: "note" }],
    returns: { note: "inserted.note" },
  },
  note_without_subject: {
    description: "Adds a note to the lead named by an input that isn't the subject.",
    input: { lead_id: { type: "ref", table: "leads", required: true }, text: { type: "text", required: true } },
    roles: { admin: "all", agent: "own" },
    do: [{ insert: "notes", values: { lead_id: "{{input.lead_id}}", text: "{{input.text}}" } }],
  },
  assign_lead: {
    description: "Give a lead to an agent.",
    input: { lead_id: { type: "ref", table: "leads", required: true }, assignee: { type: "email", required: true } },
    roles: { admin: "all" },
    subject: "lead_id",
    require: [{ exists: { table: "members", where: { email: "{{input.assignee}}", role: "agent" } }, message: "{{input.assignee}} isn't an agent in this app." }],
    do: [
      { update: "subject", set: { assigned_to: "{{input.assignee}}" } },
      { notify: { to: "{{input.assignee}}", title: "New lead: {{subject.display_name}}" } },
    ],
    returns: "subject",
  },
  schedule_showing: {
    description: "Invite a lead to a showing.",
    input: { lead_id: { type: "ref", table: "leads", required: true }, at: { type: "timestamp", required: true } },
    roles: { admin: "all", agent: "own" },
    subject: "lead_id",
    require: [{ not_exists: { table: "showings", where: { lead_id: "{{input.lead_id}}", status: "invited" } }, message: "This lead already has a showing waiting for an answer." }],
    do: [
      { insert: "showings", values: { lead_id: "{{input.lead_id}}", at: "{{input.at}}" }, as: "showing" },
      { update: "subject", set: { stage: "showing" } },
    ],
  },
  delete_lead: {
    description: "Delete a lead for good.",
    input: { lead_id: { type: "ref", table: "leads", required: true } },
    roles: { admin: "all" },
    subject: "lead_id",
    do: [{ delete: "subject" }],
    destructive: true,
  },
  touch_and_fix_note: {
    description: "Two steps, for checking that a failing step undoes the first.",
    input: { lead_id: { type: "ref", table: "leads", required: true }, note_id: { type: "ref", table: "notes", required: true } },
    roles: { admin: "all" },
    subject: "lead_id",
    do: [
      { update: "subject", set: { display_name: "Touched" } },
      { update: "notes", id: "{{input.note_id}}", set: { text: "fixed" } },
    ],
  },
  create_lead_from_email: {
    description: "Make a lead from an email (automations only).",
    input: { thread: { type: "text", required: true, max: 64 }, email: { type: "email", source: "gmail" }, name: { type: "text", max: 120 } },
    roles: { system: "all" },
    require: [{ not_exists: { table: "leads", where: { inquiry_thread: "{{input.thread}}" } } }],
    do: [{ insert: "leads", values: { inquiry_thread: "{{input.thread}}", prospect_email: "{{input.email}}", display_name: "{{input.name}}" }, as: "lead" }],
    returns: { lead: "inserted.lead" },
  },
};

const QUERIES = {
  search_leads: {
    description: "Find leads by stage or name.",
    table: "leads",
    params: { stage: { type: "text", enum: ["new", "contacted", "showing", "applied", "won", "lost"] }, name: { type: "text", max: 60 } },
    where: { stage: "{{params.stage}}", display_name: { prefix: "{{params.name}}" } },
    order: ["-updated_at"],
    select: ["display_name", "stage", "assigned_to"],
  },
  pipeline: { description: "Leads per stage.", table: "leads", count: { group: "stage" } },
};

const RULES = {
  default_role: "agent",
  manage_roles: ["admin"],
  timezone: "America/New_York",
  tables: TABLES,
  actions: ACTIONS,
  queries: QUERIES,
  grants: { leads: { by: ["admin"], level: ["read", "write"], max_days: 30 } },
};

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
});

async function app(rules: unknown = RULES) {
  const ns = uniq();
  const res = await publishZip(OWNER, ns, "crm", { "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(rules) }, { confirm_public: "true", allowed_emails: `${ADMIN}, ${AGENT}, ${AGENT2}` });
  expect(res.status, await res.clone().text()).toBe(201);
  const { site } = await res.json<{ site: { id: string } }>();
  const origin = await appAt(ns, "crm");
  const post = (as: string | null, path: string, body: unknown) => call(`${origin}/_api/${path}`, { ...(as ? { as } : {}), mount: "/", method: "POST", json: body });
  const act = async (as: string | null, name: string, input: unknown, extra: Record<string, unknown> = {}) => {
    const r = await post(as, `actions/${name}`, { input, ...extra });
    const body = await r.json<Record<string, unknown> & Err>();
    return { status: r.status, body, error: body.error };
  };
  const insert = async (values: unknown, table = "leads") => {
    const r = await post(OWNER, "db/write", { writes: [{ insert: table, values }], single: true });
    expect(r.status, await r.clone().text()).toBe(200);
    return (await r.json<{ results: { row: Row }[] }>()).results[0]!.row;
  };
  const rows = async (as: string, table: string, query: unknown = {}) => {
    const r = await post(as, "db/select", { table, query });
    expect(r.status, await r.clone().text()).toBe(200);
    return (await r.json<{ rows: Row[] }>()).rows;
  };
  const store = () => openDb(env, { id: site.id, owner_email: OWNER });
  const audit = async (op: string) =>
    (await env.APPDATA_0!.prepare(`SELECT actor, via, op, tbl, row_id, columns, vals, outcome FROM "a_${(await store()).key}" WHERE op = ? ORDER BY id`).bind(op).all<Record<string, string | null>>()).results;
  await call(`${origin}/_api/roles/${encodeURIComponent(ADMIN)}`, { as: OWNER, mount: "/", method: "PUT", json: { role: "admin" } });
  return { id: site.id, origin, post, act, insert, rows, store, audit };
}

describe("Actions: declaring them", () => {
  const tables = parseTables(TABLES).tables;
  const check = (logic: Record<string, unknown>) => {
    try {
      parseLogic(logic, tables, []);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const action = (over: Record<string, unknown>) => ({ actions: { a: { ...ACTIONS.add_lead_note, ...over } } });

  it("accepts the full example and names its roles", () => {
    expect(check(RULES)).toBeNull();
    expect(parseLogic(RULES, tables, []).sort()).toEqual(["admin", "agent"]);
    expect(() => parseRules(new TextEncoder().encode(JSON.stringify(RULES)))).not.toThrow();
  });

  it("refuses each problem section 10 lists, saying exactly what's wrong", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [action({ do: [{ insert: "nope", values: { a: 1 } }] }), /do\[0\]\.insert must name one of the app's tables/],
      [action({ do: [{ insert: "notes", values: { lead_id: "{{input.lead_id}}", text: "{{input.nope}}" } }] }), /\{\{input\.nope\}\} isn't a value this action has/],
      [action({ do: [{ insert: "notes", values: { lead_id: "{{input.text}}", text: "x" } }] }), /\{\{input\.text\}\} is text, which doesn't fit notes\.lead_id/],
      [action({ do: [{ update: "subject", set: { last_contact: "at {{now}}" } }] }), /mixes text and \{\{…\}\}, which makes text, but leads\.last_contact is timestamp/],
      [
        { actions: { a: { ...ACTIONS.update_lead_stage, require: [{ transition: { column: "stage", to: "{{input.stage}}", allowed: { new: ["sold"] } } }] } } },
        /allowed\.new must list values of stage/,
      ],
      [action({ do: [{ update: "subject", set: { prospect_email: "a@b.co" } }] }), /holds data from Gmail, which only actions run by automations/],
      [action({ do: [{ delete: "subject" }] }), /deletes rows, so it must say "destructive": true/],
      [action({ do: [{ schedule: "reminder", subject: "x", at: "{{now}}" }] }), /subject must be one \{\{…\}\} value naming the row/],
      [action({ do: [{ email: { to: "x" } }] }), /email\.from must be an email address/],
      [action({ do: Array.from({ length: 11 }, () => ({ notify: { to: "a@b.co", title: "x" } })) }), /1 to 10 steps/],
      [action({ description: "" }), /description must say what the action does/],
      [action({ roles: { guest: "all" } }), /can't run actions/],
      [action({ roles: { system: "own" } }), /use "all"/],
      [action({ input: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`f${i}`, { type: "text" }])) }), /the most is 15/],
      [action({ require: [{ where: { stage: "new" }, message: "From {{subject.prospect_email}}" }] }), /holds Gmail data/],
      [{ actions: { search_leads: ACTIONS.add_lead_note } }, /same name as a tool Formelab makes/],
      [{ actions: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`a${i}`, ACTIONS.add_lead_note])) }, /the most is 40/],
      [{ actions: { x: ACTIONS.add_lead_note }, queries: { x: QUERIES.pipeline } }, /same name as an action/],
      [{ queries: { q: { ...QUERIES.search_leads, where: { prospect_email: "{{params.name}}" } } } }, /holds Gmail data, which queries can't use/],
      [{ queries: { q: { ...QUERIES.search_leads, order: ["display_name"] } } }, /isn't the first column of an index/],
      [{ queries: { q: { ...QUERIES.search_leads, where: { stage: "{{params.zzz}}" } } } }, /isn't one of the query's params/],
      [{ grants: { notes: { by: ["admin"], level: ["read"], max_days: 5 } } }, /only tables with an owner_column/],
      [{ grants: { leads: { by: ["admin"], level: ["read"], max_days: 900 } } }, /max_days must be a whole number of days from 1 to 365/],
      [{ timezone: "Mars/Olympus" }, /timezone must be a time zone name/],
      [{ actions: { a: { ...ACTIONS.create_lead_from_email, roles: { system: "all", admin: "all" } } } }, /holds Gmail data, which only actions run by automations/],
    ];
    for (const [logic, re] of cases) expect(check(logic), JSON.stringify(logic).slice(0, 200)).toMatch(re);
    expect(() => parseLogic({ actions: ACTIONS }, undefined, [])).toThrow(/need tables/);
  });

  it("refuses Gmail data copied into a column AI tools can see", () => {
    const launder = { actions: { a: { ...ACTIONS.create_lead_from_email, do: [{ insert: "leads", values: { inquiry_thread: "{{input.thread}}", display_name: "{{input.email}}" } }] } } };
    expect(check(launder)).toMatch(/uses \{\{input\.email\}\}, which holds Gmail data: it can only go into columns marked "source": "gmail"/);
  });

  it("accepts the browser test plan's fixture", () => {
    expect(() => parseRules(new TextEncoder().encode(JSON.stringify(FIXTURE)))).not.toThrow();
  });

  it("treats the system role as the automations' alone", async () => {
    const parsed = parseRules(new TextEncoder().encode(JSON.stringify(RULES)));
    const { rolesIn } = await import("../src/rules");
    expect(rolesIn(parsed)).toEqual(["admin", "agent"]);
  });
});

describe("Actions: running them", () => {
  it("moves a lead through allowed stages only, as one all-or-nothing change, and audits it", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada", assigned_to: AGENT });

    const bad = await x.act(AGENT, "update_lead_stage", { lead_id: lead.id, stage: "won" });
    expect(bad.status).toBe(409);
    expect(bad.error).toMatchObject({ code: "precondition_failed", message: "A lead can't move from new to won." });

    const lost = await x.act(AGENT, "update_lead_stage", { lead_id: lead.id, stage: "lost" });
    expect(lost.error).toMatchObject({ code: "precondition_failed", message: "Say why the lead was lost." });

    const ok = await x.act(AGENT, "update_lead_stage", { lead_id: lead.id, stage: "contacted", reason: "Called back" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const result = ok.body.result as { lead: Row; day: string };
    expect(result.lead).toMatchObject({ stage: "contacted", _version: 2, updated_by: AGENT });
    expect(result.day).toBe(todayIn("America/New_York"));
    const notes = await x.rows(AGENT, "notes");
    expect(notes.map((n) => n.text)).toEqual(["Stage: new to contacted. Called back"]);

    const runs = await x.audit("action:update_lead_stage");
    expect(runs.map((r) => r.outcome)).toEqual(["precondition_failed", "precondition_failed", "ok"]);
    expect(runs[2]).toMatchObject({ actor: AGENT, via: "app", tbl: "leads", row_id: lead.id });
    expect(JSON.parse(runs[2]!.vals!)).toEqual({ stage: ["new", "contacted"] });
    expect(JSON.parse(runs[2]!.columns!)).toEqual(expect.arrayContaining(["stage", "last_contact", "notes.lead_id", "notes.text"]));
    // The row's history shows the run, with the audited values, to managers.
    const hist = await x.post(OWNER, "db/history", { table: "leads", id: lead.id });
    const changes = (await hist.json<{ changes: { op: string; vals: unknown; outcome: string }[] }>()).changes;
    expect(changes[0]).toMatchObject({ op: "action:update_lead_stage", vals: { stage: ["new", "contacted"] }, outcome: "ok" });
  });

  it("lets agents run actions only on their own leads, and other roles not at all", async () => {
    const x = await app();
    const mine = await x.insert({ display_name: "Mine", assigned_to: AGENT });
    const theirs = await x.insert({ display_name: "Theirs", assigned_to: AGENT2 });
    // Someone else's lead looks missing, as in the app.
    expect((await x.act(AGENT, "add_lead_note", { lead_id: theirs.id, text: "hi" })).error).toMatchObject({ code: "not_found" });
    // An agent has no generic write on notes, but the action is the narrower permission (decision 1).
    const note = await x.act(AGENT, "add_lead_note", { lead_id: mine.id, text: "hi" });
    expect((note.body.result as { note: Row }).note).toMatchObject({ text: "hi", lead_id: mine.id, created_by: AGENT });
    expect((await x.post(AGENT, "db/write", { writes: [{ insert: "notes", values: { lead_id: mine.id, text: "direct" } }] })).status).toBe(403);
    // Without a subject, an "own" run still only adds notes to the caller's own leads.
    expect((await x.act(AGENT, "note_without_subject", { lead_id: theirs.id, text: "sneaky" })).status).toBe(404);
    expect((await x.act(AGENT, "note_without_subject", { lead_id: mine.id, text: "fine" })).status).toBe(200);
    expect((await x.rows(OWNER, "notes")).map((n) => n.text).sort()).toEqual(["fine", "hi"]);
    // Admin-only actions.
    expect((await x.act(AGENT, "assign_lead", { lead_id: mine.id, assignee: AGENT2 })).error).toMatchObject({ code: "not_allowed" });
    // Signed-out visitors can't run actions.
    expect((await x.act(null, "add_lead_note", { lead_id: mine.id, text: "x" })).status).toBe(401);
    // Inputs are checked and named.
    const wrong = await x.act(AGENT, "add_lead_note", { lead_id: mine.id, text: 5 });
    expect(wrong.error).toMatchObject({ code: "invalid_input", details: { field: "text" } });
    expect((await x.act(AGENT, "add_lead_note", { lead_id: mine.id, text: "x", extra: 1 })).error.code).toBe("invalid_input");
    expect((await x.act(AGENT, "nope", {})).error.code).toBe("not_found");
    const refused = await x.audit("action:assign_lead");
    expect(refused).toEqual([expect.objectContaining({ actor: AGENT, outcome: "not_allowed", vals: null })]);
  });

  it("checks the members table, and only system runs automation-only actions", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada" });
    const notAgent = await x.act(ADMIN, "assign_lead", { lead_id: lead.id, assignee: "stranger@example.com" });
    expect(notAgent.error).toMatchObject({ code: "precondition_failed", message: "stranger@example.com isn't an agent in this app." });
    // The admin is a member, but not an agent.
    expect((await x.act(OWNER, "assign_lead", { lead_id: lead.id, assignee: ADMIN })).error.code).toBe("precondition_failed");
    const ok = await x.act(OWNER, "assign_lead", { lead_id: lead.id, assignee: AGENT2 });
    expect(ok.body.result).toMatchObject({ assigned_to: AGENT2 });

    // Even the owner can't run an action that writes Gmail columns: only automations do.
    expect((await x.act(OWNER, "create_lead_from_email", { thread: "t1" })).error.code).toBe("not_allowed");
    const a = await x.store();
    const sys: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: "automation", actor: "formelab:automation:inbox" };
    const site = (await env.DB.prepare("SELECT * FROM sites WHERE id = ?").bind(x.id).first())!;
    const logic = parseRules(new TextEncoder().encode(JSON.stringify(RULES))) as never;
    const made = await runAction({ env, site: site as never, logic, a, caller: sys }, "create_lead_from_email", { thread: "t1", email: "p@example.net", name: "Pat" });
    expect((made.result as { lead: Row }).lead).toMatchObject({ inquiry_thread: "t1", prospect_email: "p@example.net", created_by: "formelab:automation:inbox" });
    // Its not_exists precondition holds the second time.
    await expect(runAction({ env, site: site as never, logic, a, caller: sys }, "create_lead_from_email", { thread: "t1" })).rejects.toMatchObject({ code: "precondition_failed" });
    // A person given a role named "system" gets nothing from it.
    const fake: Caller = { who: { manages: false, guest: false, email: AGENT, role: "system" }, via: "app", actor: AGENT };
    await expect(runAction({ env, site: site as never, logic, a, caller: fake }, "create_lead_from_email", { thread: "t2" })).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("guards preconditions inside the batch: two runs at once, one wins", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada", assigned_to: AGENT });
    const [a, b] = await Promise.all([
      x.act(AGENT, "schedule_showing", { lead_id: lead.id, at: Date.now() + 86_400_000 }),
      x.act(AGENT, "schedule_showing", { lead_id: lead.id, at: Date.now() + 2 * 86_400_000 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(["conflict", "precondition_failed"]).toContain((a.status === 409 ? a : b).error.code);
    expect(await x.rows(AGENT, "showings")).toHaveLength(1);
    const again = await x.act(AGENT, "schedule_showing", { lead_id: lead.id, at: Date.now() });
    expect(again.error).toMatchObject({ code: "precondition_failed", message: "This lead already has a showing waiting for an answer." });
  });

  it("undoes every step when a later one fails", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada" });
    const res = await x.act(OWNER, "touch_and_fix_note", { lead_id: lead.id, note_id: "r_aaaaaaaaaaaaaaaaaaaa" });
    expect(res.status).toBe(404);
    expect(res.error.message).toMatch(/Step 2 of touch_and_fix_note found no notes row/);
    expect((await x.rows(OWNER, "leads"))[0]).toMatchObject({ display_name: "Ada", _version: 1 });
  });

  it("lets an agent hand their lead back: the note after letting go still goes on it, and only on it", async () => {
    const release_lead = {
      description: "Hand your lead back, with a reason.",
      input: { lead_id: { type: "ref", table: "leads", required: true }, note_lead: { type: "ref", table: "leads", required: true }, reason: { type: "text", required: true } },
      roles: { admin: "all", agent: "own" },
      subject: "lead_id",
      do: [{ update: "subject", set: { assigned_to: null } }, { insert: "notes", values: { lead_id: "{{input.note_lead}}", text: "Handed back: {{input.reason}}" } }],
    };
    const x = await app({ ...RULES, actions: { ...ACTIONS, release_lead } });
    const mine = await x.insert({ display_name: "Ada", assigned_to: AGENT });
    const theirs = await x.insert({ display_name: "Grace", assigned_to: AGENT2 });
    // A note for someone else's lead is still refused, and nothing is let go.
    const other = await x.act(AGENT, "release_lead", { lead_id: mine.id, note_lead: theirs.id, reason: "x" });
    expect(other.status).toBe(404);
    expect(await x.rows(AGENT, "leads")).toHaveLength(1);
    const res = await x.act(AGENT, "release_lead", { lead_id: mine.id, note_lead: mine.id, reason: "Moving away" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await x.rows(AGENT, "leads")).toHaveLength(0);
    expect((await x.rows(OWNER, "notes")).map((n) => [n.lead_id, n.text])).toEqual([[mine.id, "Handed back: Moving away"]]);
    expect((await x.act(AGENT, "release_lead", { lead_id: mine.id, note_lead: mine.id, reason: "again" })).status).toBe(404);
  });

  it("returns the first result again for a repeated idempotency key", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada", assigned_to: AGENT });
    const first = await x.act(AGENT, "update_lead_stage", { lead_id: lead.id, stage: "contacted", reason: "r" }, { idempotency_key: "k1" });
    const second = await x.act(AGENT, "update_lead_stage", { lead_id: lead.id, stage: "contacted", reason: "r" }, { idempotency_key: "k1" });
    expect(second.body).toMatchObject({ ok: true, repeated: true });
    expect((second.body.result as { lead: Row }).lead._version).toBe((first.body.result as { lead: Row }).lead._version);
    expect(await x.rows(AGENT, "notes")).toHaveLength(1);
    expect((await x.act(AGENT, "add_lead_note", { lead_id: lead.id, text: "x" }, { idempotency_key: "k" })).error.code).toBe("invalid_input");
  });

  it("asks the app to confirm destructive actions", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada" });
    expect((await x.act(OWNER, "delete_lead", { lead_id: lead.id })).error.code).toBe("confirm_required");
    expect((await x.act(OWNER, "delete_lead", { lead_id: lead.id }, { confirm: true })).status).toBe(200);
    expect(await x.rows(OWNER, "leads")).toEqual([]);
  });
});

describe("Actions: named queries", () => {
  it("drop conditions whose params are left out, and read only what the caller may see", async () => {
    const x = await app();
    await x.insert({ display_name: "Ada", assigned_to: AGENT, stage: "contacted" });
    await x.insert({ display_name: "Alan", assigned_to: AGENT });
    await x.insert({ display_name: "Grace", assigned_to: AGENT2 });
    const run = async (as: string | null, name: string, params: unknown) => {
      const r = await x.post(as, `queries/${name}`, { params });
      return { status: r.status, body: await r.json<{ rows: Row[]; count: unknown } & Err>() };
    };
    expect((await run(AGENT, "search_leads", {})).body.rows.map((r) => r.display_name).sort()).toEqual(["Ada", "Alan"]);
    expect((await run(AGENT, "search_leads", { stage: "contacted" })).body.rows.map((r) => r.display_name)).toEqual(["Ada"]);
    expect((await run(AGENT, "search_leads", { name: "Al" })).body.rows.map((r) => r.display_name)).toEqual(["Alan"]);
    expect((await run(OWNER, "search_leads", { name: "G" })).body.rows.map((r) => r.display_name)).toEqual(["Grace"]);
    // Only the selected columns (and the system ones) come back.
    expect(Object.keys((await run(OWNER, "search_leads", {})).body.rows[0]!)).not.toContain("prospect_email");
    expect((await run(AGENT, "pipeline", {})).body.count).toEqual(expect.arrayContaining([{ stage: "new", count: 1 }, { stage: "contacted", count: 1 }]));
    expect((await run(AGENT, "search_leads", { stage: "sold" })).body.error.code).toBe("invalid_input");
    // Signed-out visitors without the public link can't read at all.
    expect((await run(null, "search_leads", {})).status).toBe(401);
  });
});

describe("Actions: access grants", () => {
  it("share one row for a while, at read or write level, and take it back", async () => {
    const x = await app();
    const lead = await x.insert({ display_name: "Ada", assigned_to: AGENT });
    expect(await x.rows(AGENT2, "leads")).toEqual([]);
    // Only the roles in "by" (and managers) share rows.
    expect((await x.act(AGENT, "grant_leads_access", { id: lead.id, email: AGENT2, days: 3 })).error.code).toBe("not_allowed");
    // Only with people who can open the app.
    expect((await x.act(ADMIN, "grant_leads_access", { id: lead.id, email: "stranger@example.com", days: 3 })).error.code).toBe("invalid_input");
    expect((await x.act(ADMIN, "grant_leads_access", { id: lead.id, email: AGENT2, days: 31 })).error.code).toBe("invalid_input");

    const g = await x.act(ADMIN, "grant_leads_access", { id: lead.id, email: AGENT2, level: "read", days: 3, reason: "Cover this week" });
    expect(g.body.result).toMatchObject({ granted: { id: lead.id, email: AGENT2, level: "read" } });
    expect((await x.rows(AGENT2, "leads")).map((r) => r.display_name)).toEqual(["Ada"]);
    // Read access doesn't let them run actions on it.
    expect((await x.act(AGENT2, "add_lead_note", { lead_id: lead.id, text: "x" })).error.code).toBe("not_allowed");
    await x.act(ADMIN, "grant_leads_access", { id: lead.id, email: AGENT2, level: "write", days: 3 });
    expect((await x.act(AGENT2, "add_lead_note", { lead_id: lead.id, text: "covering" })).status).toBe(200);
    const listed = await x.post(ADMIN, "grants/leads", { id: lead.id });
    expect((await listed.json<{ grants: unknown[] }>()).grants).toEqual([expect.objectContaining({ email: AGENT2, level: "write", granted_by: ADMIN })]);

    // An expired grant shows nothing.
    const a = await x.store();
    await env.APPDATA_0!.prepare("UPDATE _grants SET expires_at = ? WHERE site_key = ?").bind(Date.now() - 1, a.key).run();
    expect(await x.rows(AGENT2, "leads")).toEqual([]);
    await env.APPDATA_0!.prepare("UPDATE _grants SET expires_at = ? WHERE site_key = ?").bind(Date.now() + 86_400_000, a.key).run();
    expect(await x.rows(AGENT2, "leads")).toHaveLength(1);

    const r = await x.act(ADMIN, "revoke_leads_access", { id: lead.id, email: AGENT2 });
    expect(r.body.result).toMatchObject({ revoked: true });
    expect(await x.rows(AGENT2, "leads")).toEqual([]);
    const ops = (await x.audit("action:grant_leads_access")).map((row) => row.outcome);
    expect(ops).toEqual(["not_allowed", "ok", "ok"]);
  });

  it("an agent who may share sees who their own rows are shared with, not other agents' rows", async () => {
    const x = await app({ ...RULES, grants: { leads: { by: ["agent"], level: ["read"], max_days: 30 } } });
    const mine = await x.insert({ display_name: "Mine", assigned_to: AGENT });
    const theirs = await x.insert({ display_name: "Theirs", assigned_to: AGENT2 });
    expect((await x.act(AGENT2, "grant_leads_access", { id: theirs.id, email: AGENT, days: 3 })).status).toBe(200);
    // AGENT can now read the row through the grant, but it isn't theirs to share or to list.
    expect((await x.post(AGENT, "grants/leads", { id: theirs.id })).status).toBe(404);
    expect((await x.act(AGENT, "grant_leads_access", { id: theirs.id, email: AGENT2, days: 3 })).error.code).toBe("not_found");
    const own = await x.post(AGENT, "grants/leads", { id: mine.id });
    expect(own.status).toBe(200);
    expect((await own.json<{ grants: unknown[] }>()).grants).toEqual([]);
  });
});

describe("Actions: publishing", () => {
  it("shows added and changed actions in the app's activity, and upgrades an older audit table", async () => {
    const ns = uniq();
    const files = (rules: unknown) => ({ "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(rules) });
    const first = await publishZip(OWNER, ns, "crm", files({ default_role: "agent", tables: TABLES }), { allowed_emails: AGENT });
    expect(first.status, await first.clone().text()).toBe(201);
    const { site } = await first.json<{ site: { id: string } }>();
    // An audit table made before actions had no vals or outcome.
    const a = await openDb(env, { id: site.id, owner_email: OWNER });
    await env.APPDATA_0!.batch([env.APPDATA_0!.prepare(`ALTER TABLE "a_${a.key}" DROP COLUMN vals`), env.APPDATA_0!.prepare(`ALTER TABLE "a_${a.key}" DROP COLUMN outcome`)]);

    const second = await publishZip(OWNER, ns, "crm", files({ default_role: "agent", tables: TABLES, actions: { add_lead_note: ACTIONS.add_lead_note } }), { allowed_emails: AGENT });
    expect(second.status, await second.clone().text()).toBe(200);
    const cols = await env.APPDATA_0!.prepare("SELECT name FROM pragma_table_info(?)").bind(`a_${a.key}`).all<{ name: string }>();
    expect(cols.results.map((c) => c.name)).toEqual(expect.arrayContaining(["vals", "outcome"]));
    const logged = await env.DB.prepare("SELECT * FROM audit WHERE site_id = ? AND action = 'replace' ORDER BY id DESC LIMIT 1").bind(site.id).first<{ detail: string }>();
    expect(JSON.parse(logged!.detail).actionsChanged).toEqual(["add_lead_note"]);
    const { describeActivity } = await import("../src/audit");
    expect(describeActivity(logged as never)).toMatch(/\. Actions added or changed: add_lead_note$/);
  });
});
