// Scheduled jobs (docs/specs/2026-12-06-scheduled-jobs.md): declaring them, scheduling, moving and
// cancelling them from actions, the cron runner, repeating jobs and daylight saving, publishing,
// and the owners' pause and resume. Email and opt-outs are in gmail.test.ts.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parseLogic } from "../src/appdata/actions";
import { runJobs } from "../src/appdata/jobs";
import { parseTables } from "../src/appdata/schema";
import { duration, instantOf, nextOccurrence } from "../src/appdata/schedule";
import { appAt, call, OWNER, PAGE, publishZip, uniq } from "./helpers";
import { parseRules } from "../src/rules";
import FIXTURE from "../docs/test-plans/fixtures/scheduled-jobs/formelab.json";

const ADMIN = "boss@example.com";
const AGENT = "agent@example.com";
const AGENT2 = "agent2@example.com";
const DAY = 86_400_000;

type Err = { error: { code: string; message: string } };
type Row = Record<string, unknown> & { id: string };

const TABLES = {
  leads: {
    owner_column: "assigned_to",
    columns: {
      assigned_to: { type: "email" },
      name: { type: "text", max: 120 },
      code: { type: "text", max: 20, unique: true },
      stage: { type: "text", enum: ["new", "contacted", "won"], default: "new" },
      stale: { type: "boolean", default: false },
      showing_at: { type: "timestamp" },
    },
    indexes: [["stage"]],
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all" }, update: { admin: "all" } },
  },
};
const LEAD = { lead_id: { type: "ref", table: "leads", required: true } };

const ACTIONS = {
  add_lead: {
    description: "Add a lead and follow up in a day.",
    input: { name: { type: "text", required: true, max: 120 }, code: { type: "text", max: 20 } },
    roles: { admin: "all", agent: "all" },
    do: [
      { insert: "leads", values: { name: "{{input.name}}", code: "{{input.code}}" }, as: "lead" },
      { schedule: "follow_up", subject: "{{inserted.lead.id}}", in: "P1D", input: { note: "Added {{input.name}}" } },
    ],
    returns: { lead: "inserted.lead" },
  },
  touch: {
    description: "Follow up a lead that is still new.",
    input: { ...LEAD, note: { type: "text", max: 200, required: true } },
    roles: { system: "all" },
    subject: "lead_id",
    require: [{ where: { stage: "new" }, message: "The lead moved on." }],
    do: [{ update: "subject", set: { stage: "contacted" } }],
    audit: ["stage"],
  },
  win: {
    description: "Mark a lead won.",
    input: LEAD,
    roles: { admin: "all", agent: "own" },
    subject: "lead_id",
    do: [{ update: "subject", set: { stage: "won" } }, { cancel: "*", subject: "{{subject.id}}" }],
  },
  book_showing: {
    description: "Book a showing and remind an hour before.",
    input: { ...LEAD, at: { type: "timestamp", required: true } },
    roles: { admin: "all", agent: "own" },
    subject: "lead_id",
    do: [{ update: "subject", set: { showing_at: "{{input.at}}" } }, { schedule: "follow_up", subject: "{{subject.id}}", at: "{{input.at}}", before: "PT1H", input: { note: "Showing" } }],
  },
  nudge_any: {
    description: "Schedule a follow-up for a lead named by id.",
    input: { other: { type: "ref", table: "leads", required: true } },
    roles: { admin: "all", agent: "own" },
    do: [{ schedule: "follow_up", subject: "{{input.other}}", in: "PT5M", input: { note: "Nudge" } }],
  },
  remove_lead: {
    description: "Delete a lead.",
    input: LEAD,
    roles: { admin: "all" },
    subject: "lead_id",
    destructive: true,
    do: [{ delete: "subject" }],
  },
  flag_stale: {
    description: "Flag a lead still new.",
    input: LEAD,
    roles: { system: "all" },
    subject: "lead_id",
    do: [{ update: "subject", set: { stale: true } }],
  },
};
const QUERIES = { new_leads: { description: "New leads.", table: "leads", where: { stage: "new", stale: false } } };
const JOBS = {
  follow_up: { description: "Follow up a day after a lead arrives.", action: "touch", subject: "leads", late: "PT6H" },
  sweep: { description: "Flag new leads each morning.", action: "flag_stale", every: "day", at: "08:00", for_each: { query: "new_leads", max: 2 } },
};
const RULES = { default_role: "agent", manage_roles: ["admin"], timezone: "America/New_York", tables: TABLES, actions: ACTIONS, queries: QUERIES, jobs: JOBS };

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
});

async function app(rules: unknown = RULES) {
  const ns = uniq();
  const files = (r: unknown) => ({ "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(r) });
  const res = await publishZip(OWNER, ns, "crm", files(rules), { confirm_public: "true", allowed_emails: `${ADMIN}, ${AGENT}, ${AGENT2}` });
  expect(res.status, await res.clone().text()).toBe(201);
  const { site } = await res.json<{ site: { id: string } }>();
  const origin = await appAt(ns, "crm");
  const post = (as: string, path: string, body: unknown) => call(`${origin}/_api/${path}`, { as, mount: "/", method: "POST", json: body });
  const act = async (as: string, name: string, input: unknown, extra: Record<string, unknown> = {}) => {
    const r = await post(as, `actions/${name}`, { input, ...extra });
    const body = await r.json<Record<string, unknown> & Err>();
    return { status: r.status, body, error: body.error };
  };
  const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(site.id).first<{ site_key: string }>())!.site_key;
  const jobs = async () =>
    (await env.APPDATA_0!.prepare("SELECT id, job, row_id, due_at, input, status, reason, attempts FROM _jobs WHERE site_key = ? ORDER BY created_at, id").bind(key).all<Record<string, string | number | null> & { id: string; status: string }>()).results;
  /** Waiting runs of one job (the repeating sweep always has one waiting). */
  const pending = async (job = "follow_up") => (await jobs()).filter((j) => (j.status === "pending" || j.status === "paused") && j.job === job);
  const due = (where = "1") => env.APPDATA_0!.prepare(`UPDATE _jobs SET due_at = ? WHERE site_key = ? AND status IN ('pending', 'paused') AND ${where}`).bind(Date.now() - 1000, key).run();
  const lead = async (as: string, name: string, code?: string) => {
    const r = await act(as, "add_lead", { name, ...(code ? { code } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.result as { lead: Row }).lead;
  };
  const row = async (id: string) => (await env.APPDATA_0!.prepare(`SELECT * FROM "t_${key}_leads" WHERE id = ?`).bind(id).first<Row>())!;
  const audit = async (op: string) => (await env.APPDATA_0!.prepare(`SELECT actor, via, op, tbl, row_id, vals, outcome FROM "a_${key}" WHERE op = ? ORDER BY id`).bind(op).all<Record<string, string | null>>()).results;
  const republish = (r: unknown) => publishZip(OWNER, ns, "crm", files(r));
  await call(`${origin}/_api/roles/${encodeURIComponent(ADMIN)}`, { as: OWNER, mount: "/", method: "PUT", json: { role: "admin" } });
  return { id: site.id, ns, key, act, jobs, pending, due, lead, row, audit, republish };
}

describe("Jobs: declaring them", () => {
  const tables = parseTables(TABLES).tables;
  const check = (logic: Record<string, unknown>) => {
    try {
      parseLogic({ actions: ACTIONS, queries: QUERIES, ...logic }, tables, []);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };
  const job = (over: Record<string, unknown>, name = "follow_up") => ({ jobs: { ...JOBS, [name]: { ...(JOBS as Record<string, object>)[name], ...over } } });

  it("accepts the example", () => {
    expect(check({ jobs: JOBS })).toBeNull();
  });

  it("accepts the browser test plan's fixture", () => {
    expect(() => parseRules(new TextEncoder().encode(JSON.stringify(FIXTURE)))).not.toThrow();
  });

  it("refuses each problem, saying exactly what's wrong", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [job({ action: "nope" }), /jobs\.follow_up\.action must name one of the app's actions/],
      [job({ action: "win" }), /win must give "system": "all" in its roles to be run by a job/],
      [job({ subject: "notes" }), /jobs\.follow_up\.subject must be "leads"/],
      [job({ description: "" }), /description must say what the job does/],
      [job({ late: "P8D" }), /late must be a duration from 1 minute to 7 days/],
      [job({ late: "6 hours" }), /late must be a duration/],
      [job({ every: "fortnight" }, "sweep"), /every must be one of/],
      [job({ at: "8am" }, "sweep"), /at must be a time of day in the app's time zone, like "08:00"/],
      [job({ every: "hour", at: "08:00" }, "sweep"), /at must be the minute past each hour, like ":15"/],
      [job({ for_each: { query: "nope" } }, "sweep"), /for_each\.query must name one of the app's queries/],
      [job({ for_each: { query: "new_leads", max: 5000 } }, "sweep"), /for_each\.max must be a whole number from 1 to 1000/],
      [job({ for_each: undefined }, "sweep"), /flag_stale is about one leads row\. Add "for_each"/],
      [job({ input: { note: "{{input.x}}" } }), /a job's own inputs are fixed values/],
      [job({ input: { lead_id: "r_1" } }), /input\.lead_id isn't one of touch's inputs/],
      [{ jobs: { sweep: JOBS.sweep } }, /the app has no job called "follow_up"/],
      [{ jobs: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`j${i}`, JOBS.follow_up])) }, /the most is 20/],
      [
        { actions: { ...ACTIONS, add_lead: { ...ACTIONS.add_lead, do: [ACTIONS.add_lead.do[0], { schedule: "sweep", subject: "{{inserted.lead.id}}", in: "P1D" }] } }, jobs: JOBS },
        /sweep repeats on its own \(it has "every"\), so actions don't schedule it/,
      ],
      [{ actions: { ...ACTIONS, add_lead: { ...ACTIONS.add_lead, do: [ACTIONS.add_lead.do[0], { schedule: "follow_up", subject: "{{inserted.lead.id}}", in: "P2Y" }] } }, jobs: JOBS }, /in must be a delay from 1 minute to 365 days/],
      [{ actions: { ...ACTIONS, add_lead: { ...ACTIONS.add_lead, do: [ACTIONS.add_lead.do[0], { schedule: "follow_up", subject: "{{inserted.lead.id}}", in: "P1D" }] } }, jobs: JOBS }, /input must give note, which touch requires/],
      [{ actions: { ...ACTIONS, add_lead: { ...ACTIONS.add_lead, do: [ACTIONS.add_lead.do[0], { schedule: "follow_up", subject: "{{input.name}}", in: "P1D" }] } }, jobs: JOBS }, /\{\{input\.name\}\} is text, not a row's id/],
      [
        { actions: { ...ACTIONS, win: { ...ACTIONS.win, do: [ACTIONS.win.do[0], { email: { from: "{{user.email}}", to: "x@example.com", subject: "Hi {{subject.name}}", body: "x" } }] } }, jobs: JOBS },
        null as unknown as RegExp,
      ],
    ];
    for (const [logic, want] of cases) {
      if (want === null) expect(check(logic)).toBeNull();
      else expect(check(logic)).toMatch(want);
    }
  });
});

describe("Jobs: time", () => {
  const NY = "America/New_York";
  const at = (iso: string) => Date.parse(iso);

  it("reads durations", () => {
    expect(duration("P1D")).toBe(DAY);
    expect(duration("PT2H")).toBe(2 * 3_600_000);
    expect(duration("P1DT30M")).toBe(DAY + 30 * 60_000);
    for (const bad of ["P", "PT", "1D", "P1W", "PT0M", "P1DT"]) expect(duration(bad)).toBeNull();
  });

  it("runs at the local time on each matching day", () => {
    // Friday Dec 4, 2026, 09:00 in New York (14:00 UTC): weekdays at 08:00 is Monday.
    expect(nextOccurrence({ every: "weekday", at: "08:00" }, NY, at("2026-12-04T14:00:00Z"))).toEqual({ at: at("2026-12-07T13:00:00Z"), label: "2026-12-07T08:00" });
    expect(nextOccurrence({ every: "day", at: "08:00" }, NY, at("2026-12-04T12:00:00Z"))).toEqual({ at: at("2026-12-04T13:00:00Z"), label: "2026-12-04T08:00" });
    expect(nextOccurrence({ every: "sunday", at: "18:30" }, NY, at("2026-12-04T12:00:00Z")).label).toBe("2026-12-06T18:30");
    expect(nextOccurrence({ every: "hour", at: ":15" }, "Asia/Kolkata", at("2026-12-04T12:00:00Z"))).toEqual({ at: at("2026-12-04T12:15:00Z") - 30 * 60_000 + 60 * 60_000, label: "2026-12-04T18:15" });
  });

  it("handles daylight saving: a missing time runs after the gap, a repeated one runs once", () => {
    // March 14, 2027: 02:30 doesn't exist in New York; it runs at 03:00 EDT (07:00 UTC).
    expect(instantOf(NY, { y: 2027, mo: 3, d: 14, h: 2, mi: 30 })).toBe(at("2027-03-14T07:00:00Z"));
    // Nov 7, 2027: 01:30 happens twice; the first (EDT, 05:30 UTC).
    expect(instantOf(NY, { y: 2027, mo: 11, d: 7, h: 1, mi: 30 })).toBe(at("2027-11-07T05:30:00Z"));
    // A daily 08:00 job keeps local time across the change.
    expect(nextOccurrence({ every: "day", at: "08:00" }, NY, at("2027-03-13T14:00:00Z")).at).toBe(at("2027-03-14T12:00:00Z"));
    expect(nextOccurrence({ every: "day", at: "08:00" }, NY, at("2027-11-06T13:00:00Z")).at).toBe(at("2027-11-07T13:00:00Z"));
  });
});

describe("Jobs: scheduling from actions", () => {
  it("schedules with the action, moves on a second schedule, and cancels with the row's other changes", async () => {
    const x = await app();
    const lead = await x.lead(ADMIN, "Ada");
    const [j] = await x.pending();
    expect(j).toMatchObject({ job: "follow_up", row_id: lead.id, status: "pending" });
    expect(JSON.parse(j!.input as string)).toEqual({ note: "Added Ada" });
    expect(Number(j!.due_at) - Date.now()).toBeGreaterThan(DAY - 60_000);

    // Booking a showing moves it to an hour before the showing.
    const showing = Date.now() + 3 * DAY;
    expect((await x.act(ADMIN, "book_showing", { lead_id: lead.id, at: showing })).status).toBe(200);
    const after = await x.pending();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: j!.id, due_at: showing - 3_600_000 });

    // Winning cancels every job of the row in the same step.
    expect((await x.act(ADMIN, "win", { lead_id: lead.id })).status).toBe(200);
    expect(await x.pending()).toEqual([]);
    expect((await x.jobs()).find((y) => y.id === j!.id)).toMatchObject({ status: "cancelled", reason: "Cancelled by win" });
  });

  it("a failed action schedules nothing", async () => {
    const x = await app();
    await x.lead(ADMIN, "Ada", "A1");
    const dup = await x.act(ADMIN, "add_lead", { name: "Bob", code: "A1" });
    expect(dup.status).toBe(409);
    expect(await x.pending()).toHaveLength(1);
  });

  it("an agent can't schedule a job for someone else's row", async () => {
    const x = await app();
    const theirs = await x.lead(AGENT2, "Theirs");
    const mine = await x.lead(AGENT, "Mine");
    expect((await x.act(AGENT, "nudge_any", { other: theirs.id })).error.code).toBe("not_found");
    expect((await x.act(AGENT, "nudge_any", { other: mine.id })).status).toBe(200);
  });

  it("an agent can't hand a job someone else's row through its input (it runs as system)", async () => {
    const rules = {
      ...RULES,
      actions: {
        ...ACTIONS,
        merge: { description: "Mark one lead won in place of another.", input: { ...LEAD, into: { type: "ref", table: "leads", required: true } }, roles: { system: "all" }, subject: "lead_id", do: [{ update: "subject", set: { stage: "won" } }] },
        link: {
          description: "Later, mark another lead won.",
          input: { ...LEAD, other: { type: "ref", table: "leads", required: true } },
          roles: { admin: "all", agent: "own" },
          subject: "lead_id",
          do: [{ schedule: "merge_later", subject: "{{subject.id}}", in: "PT5M", input: { into: "{{input.other}}" } }],
        },
      },
      jobs: { ...JOBS, merge_later: { description: "Merge later.", action: "merge", subject: "leads" } },
    };
    const x = await app(rules);
    const theirs = await x.lead(AGENT2, "Theirs");
    const mine = await x.lead(AGENT, "Mine");
    const other = await x.lead(AGENT, "Other");
    const r = await x.act(AGENT, "link", { lead_id: mine.id, other: theirs.id });
    expect(r.error.code, JSON.stringify(r.body)).toBe("not_found");
    expect(await x.pending("merge_later")).toEqual([]);
    expect((await x.act(AGENT, "link", { lead_id: mine.id, other: other.id })).status).toBe(200);
    expect(await x.pending("merge_later")).toHaveLength(1);
  });

  it("deleting a row cancels its jobs", async () => {
    const x = await app();
    const lead = await x.lead(ADMIN, "Ada");
    expect((await x.act(ADMIN, "remove_lead", { lead_id: lead.id }, { confirm: true })).status).toBe(200);
    expect(await x.pending()).toEqual([]);
    expect((await x.jobs()).find((j) => j.job === "follow_up")).toMatchObject({ status: "cancelled", reason: "The row was deleted" });
  });
});

describe("Jobs: running", () => {
  it("runs the action as the system when due, once, and audits it", async () => {
    const x = await app();
    const lead = await x.lead(AGENT, "Ada");
    await runJobs(env);
    expect((await x.row(lead.id)).stage).toBe("new"); // not due yet
    await x.due("job = 'follow_up'");
    await runJobs(env);
    expect((await x.row(lead.id)).stage).toBe("contacted");
    expect((await x.jobs()).find((j) => j.job === "follow_up")).toMatchObject({ status: "done" });
    const runs = await x.audit("action:touch");
    expect(runs).toEqual([expect.objectContaining({ actor: "formelab:job:follow_up", via: "job", outcome: "ok", row_id: lead.id })]);
    expect(await x.audit("job:follow_up")).toEqual([expect.objectContaining({ outcome: "done", tbl: "leads", row_id: lead.id })]);
  });

  it("skips with the reason when the action's conditions no longer hold", async () => {
    const x = await app();
    const lead = await x.lead(ADMIN, "Ada");
    await env.APPDATA_0!.prepare(`UPDATE "t_${x.key}_leads" SET stage = 'won' WHERE id = ?`).bind(lead.id).run();
    await x.due("job = 'follow_up'");
    await runJobs(env);
    expect((await x.jobs()).find((j) => j.job === "follow_up")).toMatchObject({ status: "skipped", reason: "The lead moved on." });
  });

  it("skips a run that is too late", async () => {
    const x = await app();
    await x.lead(ADMIN, "Ada");
    await env.APPDATA_0!.prepare("UPDATE _jobs SET due_at = ? WHERE site_key = ? AND job = 'follow_up'").bind(Date.now() - 7 * 3_600_000, x.key).run();
    await runJobs(env);
    expect((await x.jobs()).find((j) => j.job === "follow_up")).toMatchObject({ status: "skipped", reason: "Too late: it was due more than 6 hours ago" });
  });

  it("a run whose worker died is picked up again and doesn't act twice", async () => {
    const x = await app();
    const lead = await x.lead(ADMIN, "Ada");
    await x.due("job = 'follow_up'");
    await runJobs(env);
    // As if the worker died after the action committed but before the job was marked done.
    await env.APPDATA_0!.prepare("UPDATE _jobs SET status = 'running', lease_until = ? WHERE site_key = ? AND job = 'follow_up'").bind(Date.now() - 1, x.key).run();
    await runJobs(env);
    expect((await x.jobs()).find((j) => j.job === "follow_up")).toMatchObject({ status: "done" });
    expect(await x.audit("action:touch")).toHaveLength(1);
    expect((await x.row(lead.id)).stage).toBe("contacted");
  });

  it("a repeating job waits from publish, runs per row up to max, and queues its next time", async () => {
    const x = await app();
    const sweep = await x.pending("sweep");
    expect(sweep).toHaveLength(1);
    expect(sweep[0]!.row_id).toMatch(/^\d{4}-\d\d-\d\dT08:00$/);
    for (const n of ["A", "B", "C"]) await x.lead(ADMIN, n);
    await x.due("job = 'sweep'");
    await runJobs(env);
    const done = (await x.jobs()).find((j) => j.id === sweep[0]!.id)!;
    expect(done).toMatchObject({ status: "done" });
    expect(done.reason).toBe("Ran for 2 rows, 0 skipped, 0 refused; more rows were left for next time (the most is 2)");
    const next = await x.pending("sweep");
    expect(next).toHaveLength(1);
    expect(next[0]!.row_id! > sweep[0]!.row_id!).toBe(true);
    expect(await x.audit("action:flag_stale")).toHaveLength(2);
  });
});

describe("Jobs: publishing and pausing", () => {
  it("removing a job cancels its waiting runs and says how many in Activity", async () => {
    const x = await app();
    await x.lead(ADMIN, "A");
    await x.lead(ADMIN, "B");
    const { follow_up: _, ...rest } = JOBS;
    const actions = Object.fromEntries(Object.entries(ACTIONS).filter(([n]) => !["add_lead", "book_showing", "nudge_any"].includes(n)));
    const res = await x.republish({ ...RULES, actions, jobs: rest });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await x.jobs()).filter((j) => j.job === "follow_up").map((j) => j.status)).toEqual(["cancelled", "cancelled"]);
    const page = await (await call(`/app/apps/${x.id}`, { as: OWNER })).text();
    expect(page).toContain("Jobs removed: follow_up (2 waiting runs cancelled)");
  });

  it("a changed schedule replaces the waiting occurrence", async () => {
    const x = await app();
    const [before] = await x.pending("sweep");
    expect((await x.republish({ ...RULES, jobs: { ...JOBS, sweep: { ...JOBS.sweep, at: "09:30" } } })).status).toBe(200);
    const after = await x.pending("sweep");
    expect(after).toHaveLength(1);
    expect(after[0]!.row_id).toMatch(/T09:30$/);
    expect((await x.jobs()).find((j) => j.id === before!.id)).toMatchObject({ status: "cancelled", reason: "The schedule changed" });
  });

  it("a repeating job comes back for the same slot after being removed, or its time changed and changed back", async () => {
    const x = await app();
    const [before] = await x.pending("sweep");
    const { sweep: _, ...rest } = JOBS;
    for (const without of [{ ...RULES, jobs: rest }, { ...RULES, jobs: { ...JOBS, sweep: { ...JOBS.sweep, at: "09:30" } } }]) {
      expect((await x.republish(without)).status).toBe(200);
      expect((await x.republish(RULES)).status).toBe(200);
      const after = await x.pending("sweep");
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ row_id: before!.row_id, due_at: before!.due_at });
      // The cancellation stays on record.
      expect((await x.jobs()).some((j) => j.job === "sweep" && j.status === "cancelled")).toBe(true);
    }
  });

  it("managers pause and resume a job; paused runs wait, other people can't", async () => {
    const x = await app();
    await x.lead(ADMIN, "A");
    const path = `/_api/admin/sites/${x.id}/jobs/follow_up`;
    expect((await call(path, { as: AGENT, method: "PATCH", json: { paused: true } })).status).toBe(403);
    expect((await call(path, { as: OWNER, method: "PATCH", json: { paused: true } })).status).toBe(200);
    expect((await x.jobs()).find((j) => j.job === "follow_up")!.status).toBe("paused");
    await x.due("job = 'follow_up'");
    await runJobs(env);
    expect((await x.jobs()).find((j) => j.job === "follow_up")!.status).toBe("paused");
    const list = await (await call(`/_api/admin/sites/${x.id}/jobs`, { as: OWNER })).json<{ jobs: { name: string; paused: boolean; waiting: number; schedule: string }[] }>();
    expect(list.jobs.find((j) => j.name === "follow_up")).toMatchObject({ paused: true, waiting: 1, schedule: "When an action schedules it" });
    expect(list.jobs.find((j) => j.name === "sweep")).toMatchObject({ schedule: "Every day at 08:00" });
    expect((await call(path, { as: OWNER, method: "PATCH", json: { paused: false } })).status).toBe(200);
    await runJobs(env);
    expect((await x.jobs()).find((j) => j.job === "follow_up")!.status).toBe("done");
    const page = await (await call(`/app/apps/${x.id}`, { as: OWNER })).text();
    expect(page).toContain('id="tab-jobs"');
    expect(page).toContain("Follow up a day after a lead arrives.");
    expect(page).toContain("You resumed the job follow_up");
  });
});
