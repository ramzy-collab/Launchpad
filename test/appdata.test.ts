// App Data tables (docs/specs/2026-12-06-app-data-tables.md): declaring, publishing and changing
// tables, and reading and writing them as each kind of person, through the app's runtime API.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { count, get, openDb, select, write, type Caller } from "../src/appdata/db";
import { parseTables } from "../src/appdata/schema";
import { appDataHousekeeping, KEEP_MS } from "../src/appdata/store";
import { appAt, call, OWNER, PAGE, publishZip, uniq } from "./helpers";

const ADMIN = "boss@example.com";
const AGENT = "agent@example.com";
const AGENT2 = "agent2@example.com";
const EDITOR = "ed@example.com";

type Err = { error: { code: string; message: string; details?: Record<string, unknown> } };
type Row = Record<string, unknown> & { id: string; _version: number };

const TABLES = {
  properties: {
    columns: { name: { type: "text", required: true, max: 200 }, address: { type: "text", max: 300 } },
    access: { read: { admin: "all", agent: "all", guest: "all" }, create: { admin: "all" }, update: { admin: "all" }, delete: { admin: "all" } },
  },
  leads: {
    owner_column: "assigned_to",
    columns: {
      assigned_to: { type: "email" },
      property_id: { type: "ref", table: "properties", on_delete: "set_null" },
      stage: { type: "text", enum: ["new", "contacted", "showing", "won", "lost"], default: "new" },
      display_name: { type: "text", max: 120 },
      inquiry_thread: { type: "text", max: 64, unique: true },
      prospect_email: { type: "email", source: "gmail" },
      score: { type: "integer", min: 0, max: 100 },
      opted_out: { type: "boolean", default: false },
      last_contact: { type: "timestamp" },
      extra: { type: "json" },
      private_note: { type: "text" },
    },
    indexes: [["stage"], ["assigned_to", "stage"]],
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all", agent: "own" }, update: { admin: "all", agent: "own" }, delete: { admin: "all" } },
    readonly: { agent: ["inquiry_thread"] },
    hidden: { agent: ["private_note"] },
  },
  notes: {
    owner_via: "lead_id",
    columns: { lead_id: { type: "ref", table: "leads", on_delete: "cascade", required: true }, text: { type: "text", required: true, max: 4000 } },
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all", agent: "own" }, update: { admin: "all" }, delete: { admin: "all" } },
  },
};
const RULES = { default_role: "agent", manage_roles: ["admin"], tables: TABLES };

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
});

async function publish(ns: string, rules: unknown, extra: Record<string, string> = {}, as = OWNER) {
  return publishZip(as, ns, "crm", { "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(rules) }, { confirm_public: "true", ...extra });
}

async function app(rules: unknown = RULES) {
  const ns = uniq();
  const res = await publish(ns, rules, { allowed_emails: `${ADMIN}, ${AGENT}, ${AGENT2}`, editors: EDITOR });
  expect(res.status, await res.clone().text()).toBe(201);
  const { site } = await res.json<{ site: { id: string } }>();
  const origin = await appAt(ns, "crm");
  const db = (as: string | null, op: string, body: unknown, headers: Record<string, string> = {}) =>
    call(`${origin}/_api/db/${op}`, { ...(as ? { as } : {}), mount: "/", method: "POST", json: body, headers });
  const ok = async <T = Record<string, unknown>>(as: string, op: string, body: unknown): Promise<T> => {
    const res = await db(as, op, body);
    const text = await res.text();
    if (res.status !== 200) throw new Error(`${op} as ${as}: ${res.status} ${text}`);
    return JSON.parse(text) as T;
  };
  const fail = async (as: string | null, op: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await db(as, op, body, headers);
    return { status: res.status, ...(await res.json<Err>()).error };
  };
  const insert = async (as: string, table: string, values: unknown) => (await ok<{ results: { row: Row }[] }>(as, "write", { writes: [{ insert: table, values }], single: true })).results[0]!.row;
  const rows = async (as: string, table: string, query: unknown = {}) => (await ok<{ rows: Row[]; next: string | null }>(as, "select", { table, query })).rows;
  await call(`${origin}/_api/roles/${encodeURIComponent(ADMIN)}`, { as: OWNER, mount: "/", method: "PUT", json: { role: "admin" } });
  return { ns, id: site.id, origin, db, ok, fail, insert, rows };
}

describe("App Data: declaring tables", () => {
  const parse = (t: unknown) => {
    try {
      parseTables(t);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const one = (table: unknown) => parse({ t: table });
  const access = { read: { admin: "all" } };

  it("accepts the full example", () => {
    expect(parse(TABLES)).toBeNull();
    expect(parseTables(TABLES).roles.sort()).toEqual(["admin", "agent"]);
  });

  it("refuses bad names, types, options and references, saying what's wrong", () => {
    const cases: [unknown, RegExp][] = [
      [{ columns: { Name: { type: "text" } }, access }, /column name "Name"/],
      [{ columns: { id: { type: "text" } }, access }, /not be id/],
      [{ columns: { a: { type: "varchar" } }, access }, /type is "varchar"/],
      [{ columns: { a: { type: "integer", enum: ["x"] } }, access }, /enum is for text/],
      [{ columns: { a: { type: "text", pattern: "(a+)+" } }, access }, /repeats a group/],
      [{ columns: { a: { type: "ref", table: "nope" } }, access }, /must name one of this app's tables/],
      [{ columns: { a: { type: "ref", table: "t", on_delete: "set_null", required: true } }, access }, /can't be set to empty/],
      [{ columns: { a: { type: "text", default: 5 } }, access }, /default doesn't fit/],
      [{ columns: { a: { type: "text" } } }, /access is missing/],
      [{ columns: { a: { type: "text" } }, access: { read: { agent: "own" } } }, /no owner_column or owner_via/],
      [{ columns: { a: { type: "text" } }, owner_column: "a", access }, /must name one of its email columns/],
      [{ columns: { a: { type: "text" } }, access: { create: { guest: "all" } } }, /can only read/],
      [{ columns: { a: { type: "json" } }, indexes: [["a"]], access }, /json columns can't be indexed/],
      [{ columns: { a: { type: "text" } }, indexes: [["b"]], access }, /each index is a list/],
      [{ columns: { a: { type: "text" } }, access, hidden: { agent: ["zz"] } }, /must list this table's columns/],
      [{ columns: { a: { type: "text" } }, access, wat: 1 }, /wat isn't a known setting/],
    ];
    for (const [table, re] of cases) expect(one(table), JSON.stringify(table)).toMatch(re);
    expect(parse({ BadTable: { columns: { a: { type: "text" } }, access } })).toMatch(/table name/);
    expect(parse(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`t${i}`, { columns: { a: { type: "text" } }, access }])))).toMatch(/the most is 30/);
    expect(parse({ a: { columns: { x: { type: "text" } }, access }, b: { columns: { r: { type: "ref", table: "a" } }, owner_via: "r", access } })).toMatch(/has no owner_column/);
  });

  it("refuses publishing tables while the feature is off for the owner", async () => {
    await env.DB.prepare("UPDATE feature_flags SET state = 'off' WHERE name = 'app_tables'").run();
    try {
      const res = await publish(uniq(), RULES);
      expect(res.status).toBe(400);
      expect((await res.json<Err>()).error.code).toBe("not_available");
    } finally {
      await env.DB.prepare("UPDATE feature_flags SET state = 'on' WHERE name = 'app_tables'").run();
    }
  });

  it("refuses broken tables at publish with rules_invalid", async () => {
    const res = await publish(uniq(), { tables: { leads: { columns: { a: { type: "nope" } }, access } } });
    expect(res.status).toBe(400);
    expect((await res.json<Err>()).error).toMatchObject({ code: "rules_invalid" });
  });
});

describe("App Data: reading and writing by role", () => {
  it("lets each role read and change only what the rules allow", async () => {
    const a = await app();
    const prop = await a.insert(ADMIN, "properties", { name: "12 Elm St" });
    expect(prop).toMatchObject({ name: "12 Elm St", address: null, created_by: ADMIN, _version: 1 });
    expect(prop.id).toMatch(/^r_[a-z2-7]{20}$/);

    // Agents can't add properties, but see them.
    expect(await a.fail(AGENT, "write", { writes: [{ insert: "properties", values: { name: "x" } }] })).toMatchObject({ status: 403, code: "not_allowed" });
    expect((await a.rows(AGENT, "properties")).map((r) => r.name)).toEqual(["12 Elm St"]);

    const mine = await a.insert(AGENT, "leads", { display_name: "Ada", property_id: prop.id });
    expect(mine).toMatchObject({ assigned_to: AGENT, stage: "new", opted_out: false });
    expect(mine).not.toHaveProperty("private_note");
    await a.insert(ADMIN, "leads", { display_name: "Bo", assigned_to: AGENT2, private_note: "vip" });

    // Own rows only, for reads, counts, gets, updates.
    expect((await a.rows(AGENT, "leads")).map((r) => r.display_name)).toEqual(["Ada"]);
    expect((await a.rows(AGENT2, "leads")).map((r) => r.display_name)).toEqual(["Bo"]);
    expect((await a.rows(ADMIN, "leads")).map((r) => r.display_name).sort()).toEqual(["Ada", "Bo"]);
    expect((await a.rows(EDITOR, "leads")).length).toBe(2);
    expect((await a.ok<{ count: number }>(AGENT, "count", { table: "leads" })).count).toBe(1);
    const bo = (await a.rows(ADMIN, "leads", { where: { display_name: "Bo" } }))[0]!;
    expect(bo.private_note).toBe("vip");
    expect((await a.ok<{ row: Row | null }>(AGENT, "get", { table: "leads", id: bo.id })).row).toBeNull();
    expect(await a.fail(AGENT, "write", { writes: [{ update: "leads", id: bo.id, values: { stage: "won" } }], single: true })).toMatchObject({ status: 404, code: "not_found" });

    // Can't give a row away, write readonly, hidden, gmail or system columns, or delete.
    const w = (values: unknown) => a.fail(AGENT, "write", { writes: [{ update: "leads", id: mine.id, values }], single: true });
    expect(await w({ assigned_to: AGENT2 })).toMatchObject({ status: 403, code: "not_allowed" });
    expect(await w({ inquiry_thread: "t1" })).toMatchObject({ status: 403, message: "Your role can't change leads.inquiry_thread." });
    expect(await w({ private_note: "x" })).toMatchObject({ status: 403 });
    expect(await w({ prospect_email: "p@example.com" })).toMatchObject({ status: 403, message: expect.stringContaining("data from Gmail") });
    expect(await w({ _version: 9 })).toMatchObject({ status: 403, message: "_version is set by Formelab and can't be written." });
    expect(await a.fail(AGENT, "write", { writes: [{ delete: "leads", id: mine.id }] })).toMatchObject({ status: 403 });
    // Owners and editors can't write gmail columns from the app either.
    expect(await a.fail(OWNER, "write", { writes: [{ update: "leads", id: mine.id, values: { prospect_email: "p@example.com" } }] })).toMatchObject({ status: 403 });

    const changed = (await a.ok<{ results: { row: Row }[] }>(AGENT, "write", { writes: [{ update: "leads", id: mine.id, values: { stage: "contacted" } }], single: true })).results[0]!.row;
    expect(changed).toMatchObject({ stage: "contacted", _version: 2, updated_by: AGENT });

    // Notes are the agent's through the lead they link to.
    await a.insert(AGENT, "notes", { lead_id: mine.id, text: "Called" });
    expect(await a.fail(AGENT, "write", { writes: [{ insert: "notes", values: { lead_id: bo.id, text: "Sneaky" } }], single: true })).toMatchObject({ status: 403, code: "not_allowed" });
    await a.insert(ADMIN, "notes", { lead_id: bo.id, text: "Admin note" });
    expect((await a.rows(AGENT, "notes")).map((r) => r.text)).toEqual(["Called"]);
    expect((await a.rows(ADMIN, "notes")).length).toBe(2);
  });

  it("tells each person whether they may manage people, so formelab.roles.list() asks only when it would work", async () => {
    const a = await app();
    const me = async (as: string) => (await (await call(`${a.origin}/_api/me`, { as, mount: "/" })).json<{ manages_people: boolean }>()).manages_people;
    expect(await me(OWNER)).toBe(true);
    expect(await me(EDITOR)).toBe(true);
    expect(await me(ADMIN)).toBe(true); // a role in manage_roles
    expect(await me(AGENT)).toBe(false);
    expect((await call(`${a.origin}/_api/roles`, { as: AGENT, mount: "/" })).status).toBe(403);
    const sdk = await (await call(`${a.origin}/_platform/sdk.js`, { as: AGENT, mount: "/" })).text();
    expect(sdk).toContain("if (me && !me.manages_people)");
  });

  it("gives roles only their own entries in the rules, never inherited names like constructor", async () => {
    // "constructor" is a real role here (it can read notes), but leads say nothing about it.
    const rules = structuredClone(RULES) as { tables: Record<string, { access: Record<string, Record<string, string>> }> };
    Object.assign(rules.tables.notes!.access.read!, { constructor: "all" });
    const a = await app(rules);
    const tricky = "tricky@example.com";
    await call(`${a.origin}/_api/roles/${encodeURIComponent(tricky)}`, { as: OWNER, mount: "/", method: "PUT", json: { role: "constructor" } });
    await a.insert(ADMIN, "leads", { display_name: "Secret" });
    expect(await a.fail(tricky, "select", { table: "leads" })).toMatchObject({ status: 403, code: "not_allowed" });
    expect(await a.fail(tricky, "write", { writes: [{ insert: "leads", values: { display_name: "x" } }] })).toMatchObject({ status: 403 });
    expect((await a.rows(tricky, "notes"))).toEqual([]);
  });

  it("lets hidden name who made or changed rows", async () => {
    const rules = structuredClone(RULES) as { tables: Record<string, { hidden?: Record<string, string[]> }> };
    rules.tables.properties!.hidden = { agent: ["created_by", "updated_by"] };
    const a = await app(rules);
    await a.insert(ADMIN, "properties", { name: "Elm" });
    const [row] = await a.rows(AGENT, "properties");
    expect(row).not.toHaveProperty("created_by");
    expect((await a.rows(ADMIN, "properties"))[0]!.created_by).toBe(ADMIN);
  });

  it("validates values against the columns, naming the column and the rule", async () => {
    const a = await app();
    const bad = (values: unknown) => a.fail(ADMIN, "write", { writes: [{ insert: "leads", values }], single: true });
    expect(await bad({ stage: "maybe" })).toMatchObject({ status: 400, message: "leads.stage: it must be one of new, contacted, showing, won, lost." });
    expect(await bad({ score: 101 })).toMatchObject({ message: "leads.score: it must be at most 100." });
    expect(await bad({ score: 1.5 })).toMatchObject({ message: "leads.score: it must be a whole number." });
    expect(await bad({ assigned_to: "nope" })).toMatchObject({ message: "leads.assigned_to: it must be an email address." });
    expect(await bad({ opted_out: "yes" })).toMatchObject({ message: "leads.opted_out: it must be true or false." });
    expect(await bad({ property_id: "r_aaaaaaaaaaaaaaaaaaaa" })).toMatchObject({ status: 400, message: "A link (ref) column names a row that doesn't exist." });
    expect(await bad({ nope: 1 })).toMatchObject({ message: 'leads has no column called "nope".' });
    expect(await a.fail(ADMIN, "write", { writes: [{ insert: "notes", values: { text: "x" } }] })).toMatchObject({ message: "notes.lead_id is required." });
    const row = await a.insert(ADMIN, "leads", { assigned_to: " Ada@Example.COM ", last_contact: "2026-12-06T09:30:00Z", extra: { a: [1, 2] }, opted_out: true });
    expect(row).toMatchObject({ assigned_to: "ada@example.com", last_contact: Date.parse("2026-12-06T09:30:00Z"), extra: { a: [1, 2] }, opted_out: true });
  });

  it("stores injection attempts as plain values and never runs them", async () => {
    const a = await app();
    const evil = `'); DROP TABLE x; --" OR 1=1`;
    const row = await a.insert(ADMIN, "leads", { display_name: evil });
    expect((await a.rows(ADMIN, "leads", { where: { display_name: evil } })).map((r) => r.id)).toEqual([row.id]);
    expect((await a.rows(ADMIN, "leads", { where: { display_name: { prefix: "'); DROP" } } })).length).toBe(1);
    expect((await a.rows(ADMIN, "leads", { where: { display_name: { in: [evil, "x"] } } })).length).toBe(1);
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { where: { 'stage" OR 1=1 --': "x" } } })).toMatchObject({ status: 400 });
    expect(await a.fail(ADMIN, "select", { table: 'leads" --', query: {} })).toMatchObject({ status: 400 });
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { order: ["stage; DROP"] } })).toMatchObject({ status: 400 });
  });

  it("filters with every operator, sorts on indexes only, and pages with a signed cursor", async () => {
    const a = await app();
    const stages = ["new", "contacted", "showing", "won", "lost", "new", "new"];
    for (const [i, stage] of stages.entries()) await a.insert(ADMIN, "leads", { display_name: `L${i}`, stage, score: i * 10, ...(i % 2 ? { last_contact: 1000 * i } : {}) });
    // Rows made in the same millisecond have ids in random order: compare names sorted.
    const names = async (where: unknown) => (await a.rows(ADMIN, "leads", { where })).map((r) => r.display_name as string).sort();
    expect(await names({ stage: "new" })).toEqual(["L0", "L5", "L6"]);
    expect(await names({ stage: { ne: "new" } })).toEqual(["L1", "L2", "L3", "L4"]);
    expect(await names({ stage: { in: ["won", "lost"] } })).toEqual(["L3", "L4"]);
    expect(await names({ score: { gte: 20, lt: 40 } })).toEqual(["L2", "L3"]);
    expect(await names({ last_contact: { null: true } })).toEqual(["L0", "L2", "L4", "L6"]);
    expect(await names({ last_contact: null })).toEqual(["L0", "L2", "L4", "L6"]);
    expect(await names({ display_name: { prefix: "L1" } })).toEqual(["L1"]);
    expect(await names({ or: [{ stage: "won" }, { score: { lte: 0 } }] })).toEqual(["L0", "L3"]);
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { where: { extra: 1 } } })).toMatchObject({ message: expect.stringContaining("json columns") });
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { order: ["score"] } })).toMatchObject({ status: 400, message: expect.stringContaining("isn't the first column of an index") });
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { where: { stage: { in: Array(51).fill("new") } } } })).toMatchObject({ status: 400 });
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { where: { score: { gt: 0, lt: 9, gte: 0, lte: 9, ne: 5, eq: 1 }, stage: { in: ["new"], ne: "x", eq: "new", prefix: "n", null: false } } } })).toMatchObject({ status: 400 });

    // Paging: by stage descending, 3 at a time, through all 7 rows with no repeats.
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page: { rows: Row[]; next: string | null } = await a.ok(ADMIN, "select", { table: "leads", query: { order: ["-stage"], limit: 3, ...(after ? { after } : {}) } });
      seen.push(...page.rows.map((r) => r.display_name as string));
      after = page.next;
    } while (after);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const first = await a.ok<{ next: string }>(ADMIN, "select", { table: "leads", query: { order: ["-stage"], limit: 3 } });
    const tampered = first.next.replace(/^./, (ch) => (ch === "e" ? "f" : "e"));
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { order: ["-stage"], after: tampered } })).toMatchObject({ status: 400 });
    expect(await a.fail(ADMIN, "select", { table: "leads", query: { order: ["stage"], after: first.next } })).toMatchObject({ status: 400 });
  });

  it("includes linked rows, each checked against the reader's access", async () => {
    const a = await app();
    const prop = await a.insert(ADMIN, "properties", { name: "Elm" });
    const mine = await a.insert(AGENT, "leads", { display_name: "Ada", property_id: prop.id });
    const theirs = await a.insert(ADMIN, "leads", { display_name: "Bo", assigned_to: AGENT2, property_id: prop.id });
    for (const t of ["one", "two", "three"]) await a.insert(AGENT, "notes", { lead_id: mine.id, text: t });
    await a.insert(ADMIN, "notes", { lead_id: theirs.id, text: "hidden from agent" });

    const leads = await a.rows(AGENT, "leads", { include: { property: "property_id", notes: { from: "notes", by: "lead_id", limit: 2, order: ["-created_at"] } } });
    expect(leads).toHaveLength(1);
    expect((leads[0]!.property as Row).name).toBe("Elm");
    expect((leads[0]!.notes as Row[]).map((n) => n.text)).toEqual(["three", "two"]);
    // From the notes side, a lead the agent can't see doesn't come along.
    const adminNotes = await a.rows(ADMIN, "notes", { include: { lead: "lead_id" } });
    expect(adminNotes.every((n) => n.lead !== null)).toBe(true);
    const got = (await a.ok<{ row: Row }>(AGENT, "get", { table: "leads", id: mine.id, query: { include: { property: "property_id" } } })).row;
    expect((got.property as Row).id).toBe(prop.id);
    expect(await a.fail(AGENT, "select", { table: "leads", query: { include: { x: "display_name" } } })).toMatchObject({ status: 400 });
  });

  it("counts, grouped by a column", async () => {
    const a = await app();
    for (const stage of ["new", "new", "won"]) await a.insert(ADMIN, "leads", { stage, assigned_to: AGENT });
    await a.insert(ADMIN, "leads", { stage: "new", assigned_to: AGENT2 });
    expect((await a.ok(ADMIN, "count", { table: "leads", query: { group: "stage" } })).count).toEqual([
      { stage: "new", count: 3 },
      { stage: "won", count: 1 },
    ]);
    expect((await a.ok(AGENT, "count", { table: "leads", query: { group: "stage", where: { stage: "new" } } })).count).toEqual([{ stage: "new", count: 2 }]);
  });

  it("refuses stale writes with ifVersion, and runs a batch all or nothing", async () => {
    const a = await app();
    const lead = await a.insert(ADMIN, "leads", { display_name: "Ada" });
    const v1 = { writes: [{ update: "leads", id: lead.id, values: { stage: "contacted" }, ifVersion: 1 }], single: true };
    expect((await a.db(ADMIN, "write", v1)).status).toBe(200);
    expect(await a.fail(ADMIN, "write", v1)).toMatchObject({ status: 409, code: "conflict" });

    const before = (await a.rows(ADMIN, "notes")).length;
    const res = await a.fail(ADMIN, "write", {
      writes: [
        { insert: "notes", values: { lead_id: lead.id, text: "saved?" } },
        { update: "leads", id: lead.id, values: { stage: "won" }, ifVersion: 1 },
      ],
    });
    expect(res).toMatchObject({ status: 409, code: "conflict", message: expect.stringMatching(/^Write 2 \(nothing was saved\)/) });
    expect((await a.rows(ADMIN, "notes")).length).toBe(before);
    expect((await a.rows(ADMIN, "leads"))[0]!.stage).toBe("contacted");

    const ok = await a.ok<{ results: unknown[] }>(ADMIN, "write", {
      writes: [
        { insert: "notes", values: { lead_id: lead.id, text: "a" } },
        { update: "leads", id: lead.id, values: { stage: "won" }, ifVersion: 2 },
      ],
    });
    expect(ok.results).toHaveLength(2);
    expect(await a.fail(ADMIN, "write", { writes: Array(51).fill({ insert: "notes", values: {} }) })).toMatchObject({ status: 400 });
  });

  it("enforces unique columns, links on delete, and the row limit", async () => {
    const a = await app();
    await a.insert(ADMIN, "leads", { inquiry_thread: "t1" });
    expect(await a.fail(ADMIN, "write", { writes: [{ insert: "leads", values: { inquiry_thread: "t1" } }] })).toMatchObject({ status: 409, code: "duplicate" });

    // set_null and cascade.
    const prop = await a.insert(ADMIN, "properties", { name: "Elm" });
    const lead = await a.insert(ADMIN, "leads", { property_id: prop.id });
    await a.insert(ADMIN, "notes", { lead_id: lead.id, text: "x" });
    await a.ok(ADMIN, "write", { writes: [{ delete: "properties", id: prop.id }] });
    expect((await a.ok<{ row: Row }>(ADMIN, "get", { table: "leads", id: lead.id })).row.property_id).toBeNull();
    await a.ok(ADMIN, "write", { writes: [{ delete: "leads", id: lead.id }] });
    expect(await a.rows(ADMIN, "notes")).toEqual([]);

    await env.DB.prepare("UPDATE app_data SET row_limit = 3 WHERE site_id = ?").bind(a.id).run();
    // 2 rows exist (the first lead and... the counter counts inserts minus deletes): fill to the limit.
    const results = [];
    for (let i = 0; i < 3; i++) results.push((await a.db(ADMIN, "write", { writes: [{ insert: "properties", values: { name: `p${i}` } }] })).status);
    expect(results).toContain(409);
    expect(await a.fail(ADMIN, "write", { writes: [{ insert: "properties", values: { name: "over" } }] })).toMatchObject({ status: 409, code: "too_many_rows" });
  });

  it("writes an audit row per change, without values, shown to managers as history", async () => {
    const a = await app();
    const lead = await a.insert(AGENT, "leads", { display_name: "Ada" });
    await a.ok(AGENT, "write", { writes: [{ update: "leads", id: lead.id, values: { stage: "contacted" } }] });
    const { changes } = await a.ok<{ changes: { actor: string; op: string; columns: string[]; via: string }[] }>(OWNER, "history", { table: "leads", id: lead.id });
    expect(changes.map((c) => [c.op, c.actor, c.via, c.columns])).toEqual([
      ["update", AGENT, "app", ["stage"]],
      ["insert", AGENT, "app", expect.arrayContaining(["display_name", "assigned_to"])],
    ]);
    expect(JSON.stringify(changes)).not.toContain("Ada");
    expect(await a.fail(AGENT, "history", { table: "leads", id: lead.id })).toMatchObject({ status: 403 });
  });

  it("lets guests with the public link read what the guest role may, and nothing else", async () => {
    const a = await app();
    await a.insert(ADMIN, "properties", { name: "Elm" });
    await a.insert(ADMIN, "leads", { display_name: "Ada" });
    const site = await call(`/_api/admin/sites/${a.id}`, { as: OWNER, method: "PATCH", json: { public_link: true } });
    const { publicUrl } = await site.json<{ publicUrl: string }>();
    const cookie = (await call(publicUrl)).headers.get("set-cookie")!.split(";")[0]!;
    const guest = (op: string, body: unknown) => a.fail(null, op, body, { cookie });
    const res = await a.db(null, "select", { table: "properties" }, { cookie });
    expect(res.status).toBe(200);
    const seen = (await res.json<{ rows: Row[] }>()).rows;
    expect(seen.map((r) => r.name)).toEqual(["Elm"]);
    // Guests never get the emails of who made or changed a row, or filter on them.
    expect(seen[0]).not.toHaveProperty("created_by");
    expect(seen[0]).not.toHaveProperty("updated_by");
    expect(await guest("select", { table: "properties", query: { where: { created_by: ADMIN } } })).toMatchObject({ status: 400 });
    expect(await guest("select", { table: "leads" })).toMatchObject({ status: 403, code: "not_allowed" });
    expect(await guest("write", { writes: [{ insert: "properties", values: { name: "x" } }] })).toMatchObject({ status: 401, code: "sign_in_required" });
    expect(await guest("history", { table: "properties", id: "x" })).toMatchObject({ status: 401 });
  });

  it("keeps apps apart: one app's page can't reach another's tables", async () => {
    const a = await app();
    const b = await app();
    await a.insert(ADMIN, "leads", { display_name: "From A" });
    expect(await b.rows(OWNER, "leads")).toEqual([]);
    const aKey = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(a.id).first<{ site_key: string }>())!.site_key;
    expect(await b.fail(OWNER, "select", { table: `t_${aKey}_leads` })).toMatchObject({ status: 400 });
    // An app without tables answers no_tables.
    const ns = uniq();
    await publishZip(OWNER, ns, "plain", { "index.html": PAGE("x") });
    const origin = await appAt(ns, "plain");
    const res = await call(`${origin}/_api/db/select`, { as: OWNER, mount: "/", method: "POST", json: { table: "leads" } });
    expect((await res.json<Err>()).error.code).toBe("no_tables");
  });
});

describe("App Data: query plans", () => {
  it("sorts every sortable column and finds own rows through an index, not a full scan", async () => {
    const a = await app();
    const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(a.id).first<{ site_key: string }>())!.site_key;
    const plan = async (sql: string, ...binds: unknown[]) =>
      (await env.APPDATA_0!.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail).join(" | ");
    const T = `"t_${key}_leads"`;
    for (const col of ["stage", "assigned_to", "property_id", "created_at", "updated_at"]) {
      const p = await plan(`SELECT * FROM ${T} WHERE 1 AND 1 ORDER BY "${col}" DESC, "id" DESC LIMIT ?`, 51);
      expect(p, col).toMatch(/USING (COVERING )?INDEX/);
      expect(p, col).not.toMatch(/^SCAN [^ ]+$/);
    }
    expect(await plan(`SELECT * FROM ${T} WHERE "assigned_to" = ? ORDER BY "created_at" DESC LIMIT 51`, AGENT)).toMatch(/USING (COVERING )?INDEX/);
    expect(await plan(`SELECT * FROM "t_${key}_notes" WHERE "lead_id" IN (SELECT "id" FROM ${T} WHERE "assigned_to" = ?)`, AGENT)).toMatch(/USING (COVERING )?INDEX/);
  });
});

describe("App Data: AI tools and Gmail columns", () => {
  it("never shows gmail columns to AI tools, or lets them filter on them", async () => {
    const a = await app();
    const site = { id: a.id, owner_email: OWNER };
    const store = await openDb(env, site);
    const automation: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: "automation", actor: "formelab:automation:zillow" };
    const { row } = (await write(store, automation, [{ insert: "leads", values: { display_name: "Ada", prospect_email: "ada@example.net", assigned_to: AGENT } }]))[0] as { row: Row };
    expect(row!.created_by).toBe("formelab:automation:zillow");
    const ai: Caller = { who: { manages: false, guest: false, email: AGENT, role: "agent" }, via: "ai", client: "Claude", actor: AGENT };
    const rows = (await select(store, ai, "leads")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("prospect_email");
    expect(await get(store, ai, "leads", row!.id)).not.toHaveProperty("prospect_email");
    await expect(select(store, ai, "leads", { where: { prospect_email: "ada@example.net" } })).rejects.toThrow(/isn't a column you can use/);
    await expect(count(store, ai, "leads", { group: "prospect_email" })).rejects.toThrow(/isn't a column you can use/);
    // The app's page shows it, per the access rules.
    expect((await a.rows(AGENT, "leads"))[0]!.prospect_email).toBe("ada@example.net");
  });
});

describe("App Data: changing tables on publish", () => {
  const withTables = (tables: Record<string, unknown>) => ({ ...RULES, tables });

  it("adds tables, columns and indexes on republish, and keeps rows", async () => {
    const a = await app();
    await a.insert(ADMIN, "leads", { display_name: "Ada" });
    const next = structuredClone(TABLES) as Record<string, { columns: Record<string, unknown>; indexes?: string[][] }>;
    next.leads!.columns.budget = { type: "integer", default: 0 };
    next.leads!.indexes!.push(["budget"]);
    next.showings = { columns: { lead_id: { type: "ref", table: "leads", on_delete: "cascade" }, at: { type: "timestamp" } }, access: { read: { admin: "all" } } } as never;
    expect((await publish(a.ns, withTables(next))).status).toBe(200);
    const rows = await a.rows(ADMIN, "leads", { order: ["budget"] });
    expect(rows[0]).toMatchObject({ display_name: "Ada", budget: 0 });
    expect(await a.rows(ADMIN, "showings")).toEqual([]);
    // Publishing the same thing again changes nothing.
    expect((await publish(a.ns, withTables(next))).status).toBe(200);
  });

  it("refuses narrowing that existing rows don't fit, and changes it can't make yet", async () => {
    const a = await app();
    await a.insert(ADMIN, "leads", { display_name: "A rather long name" });
    const next = structuredClone(TABLES) as Record<string, { columns: Record<string, Record<string, unknown>> }>;
    next.leads!.columns.display_name!.max = 5;
    let res = await publish(a.ns, withTables(next));
    expect(res.status).toBe(400);
    expect((await res.json<Err>()).error).toMatchObject({ code: "schema_change_refused", message: expect.stringContaining("1 row of leads is longer than 5 characters") });
    const typed = structuredClone(TABLES) as Record<string, { columns: Record<string, Record<string, unknown>> }>;
    typed.leads!.columns.display_name = { type: "integer" };
    res = await publish(a.ns, withTables(typed));
    expect((await res.json<Err>()).error.code).toBe("schema_change_refused");
    const required = structuredClone(TABLES) as Record<string, { columns: Record<string, Record<string, unknown>> }>;
    required.leads!.columns.must = { type: "text", required: true };
    res = await publish(a.ns, withTables(required));
    expect((await res.json<Err>()).error.message).toContain("required but has no default");
    // The live version is unchanged.
    expect((await a.rows(ADMIN, "leads"))[0]!.display_name).toBe("A rather long name");
  });

  it("asks the owner to confirm removing data, keeps it 30 days, and brings it back on republish", async () => {
    const a = await app();
    const lead = await a.insert(ADMIN, "leads", { display_name: "Ada", score: 7 });
    await a.insert(ADMIN, "notes", { lead_id: lead.id, text: "keep me" });
    const next = structuredClone(TABLES) as Record<string, { columns: Record<string, unknown> }>;
    delete next.leads!.columns.score;
    delete next.notes;

    // An editor can't remove data.
    let res = await publish(a.ns, withTables(next), {}, EDITOR);
    expect(res.status).toBe(403);
    expect((await res.json<Err>()).error.code).toBe("owner_must_confirm");
    res = await publish(a.ns, withTables(next));
    expect(res.status).toBe(409);
    const { error } = await res.json<Err>();
    // Not even with the right code.
    expect((await publish(a.ns, withTables(next), { confirm_schema: error.details!.confirm_schema as string }, EDITOR)).status).toBe(403);
    expect(error.code).toBe("confirm_schema");
    expect(error.details!.lost).toEqual(["the column leads.score and its values", "the table notes and its 1 row"]);
    expect((await publish(a.ns, withTables(next), { confirm_schema: "wrong" })).status).toBe(409);
    expect((await publish(a.ns, withTables(next), { confirm_schema: error.details!.confirm_schema as string })).status).toBe(200);
    expect((await a.rows(ADMIN, "leads"))[0]).not.toHaveProperty("score");
    expect(await a.fail(ADMIN, "select", { table: "notes" })).toMatchObject({ status: 400 });

    // Publishing the old formelab.json brings both back with their data.
    expect((await publish(a.ns, RULES)).status).toBe(200);
    expect((await a.rows(ADMIN, "leads"))[0]).toMatchObject({ score: 7 });
    expect((await a.rows(ADMIN, "notes")).map((n) => n.text)).toEqual(["keep me"]);
  });

  it("drops kept data after 30 days, and a deleted app's tables at once from reach", async () => {
    const a = await app();
    await a.insert(ADMIN, "leads", { display_name: "Ada" });
    const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(a.id).first<{ site_key: string }>())!.site_key;
    expect((await call(`/_api/admin/sites/${a.id}`, { as: OWNER, method: "DELETE" })).status).toBe(200);
    const shard = env.APPDATA_0!;
    const names = async () => (await shard.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?").bind(`%${key}%`).all<{ name: string }>()).results.map((r) => r.name);
    expect((await names()).every((n) => n.startsWith("_dropped_"))).toBe(true);
    expect((await names()).length).toBeGreaterThan(0);
    // Pretend 30 days passed: rename with an old stamp, then run housekeeping.
    const old = (Date.now() - KEEP_MS - 1000).toString(36);
    for (const n of await names()) await shard.exec(`ALTER TABLE "${n}" RENAME TO "${n.replace(/_[a-z0-9]+$/, `_${old}`)}"`);
    await appDataHousekeeping(env);
    expect(await names()).toEqual([]);
  });
});
