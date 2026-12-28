// Scheduled jobs (docs/specs/2026-12-06-scheduled-jobs.md): the cron runner, the publish step that
// keeps repeating jobs and removed jobs in order, and the owners' Jobs list. A job is one of the
// app's actions run later as "system"; its conditions are the action's own, checked when it runs.
import { audit } from "../audit";
import type { Env } from "../env";
import { now } from "../env";
import { ApiError, err } from "../errors";
import { sendEmail } from "../email";
import { appOrigin } from "../hosts";
import type { Rules } from "../rules";
import { bumpToday } from "../secrets";
import { getManageableSite, getSiteById, rulesOfSite, type Ctx as ReqCtx, type SiteRow } from "../sites";
import { escapeHtml, sortableId } from "../util";
import { runAction, runQuery, type Logic, type Run } from "./actions";
import { openDb, type AppDb, type Caller } from "./db";
import { describeSchedule, DEFAULT_FOR_EACH, lateMs, nextOccurrence, type JobDef } from "./schedule";
import { appDataOf, auditName, ensureShard, q, shardDb, shards, type AppDataRow } from "./store";

const MIN = 60_000;
const LEASE_MS = 50_000;
const PER_SHARD_TICK = 100;
const PER_APP_TICK = 20;
const APPS_AT_ONCE = 5;
const ATTEMPTS = 3;
const PAUSE_AFTER_FAILURES = 10;
export const RUNS_PER_APP_DAY = 20_000;
/** Rows a for_each job handles in one tick; the rest wait for the next tick. */
const FOR_EACH_PER_TICK = 50;

interface JobRow {
  id: string;
  site_key: string;
  job: string;
  row_id: string;
  due_at: number;
  input: string | null;
  status: string;
  attempts: number;
  progress: string | null;
}

type Rulesed = Rules & Logic;
const logicOf = (rules: Rules | null): (Logic & { default_role?: string }) | null => (rules && "records" in rules ? (rules as Rulesed) : null);
const jobCaller = (name: string): Caller => ({ who: { manages: false, guest: false, email: null, role: null }, via: "job", actor: `formelab:job:${name}` });

// ---------------------------------------------------------------------------
// The runner (section 6), every cron tick
// ---------------------------------------------------------------------------

export async function runJobs(env: Env, waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
  for (const s of shards(env)) {
    const db = shardDb(env, s);
    await ensureShard(db, s);
    const t = now();
    // A run whose worker died goes back to waiting; its idempotency key stops it acting twice.
    await db.prepare("UPDATE _jobs SET status = 'pending', lease_until = NULL, updated_at = ?1 WHERE status = 'running' AND lease_until < ?1").bind(t).run();
    const { results: picked } = await db
      .prepare(
        `SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY site_key ORDER BY due_at) AS n FROM _jobs WHERE status = 'pending' AND due_at <= ?)
          WHERE n <= ? LIMIT ?`,
      )
      .bind(t, PER_APP_TICK, PER_SHARD_TICK)
      .all<{ id: string }>();
    if (!picked.length) continue;
    const { results: claimed } = await db
      .prepare(`UPDATE _jobs SET status = 'running', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE status = 'pending' AND id IN (${picked.map(() => "?").join(", ")}) RETURNING *`)
      .bind(t + LEASE_MS, t, ...picked.map((p) => p.id))
      .all<JobRow>();
    const byApp = new Map<string, JobRow[]>();
    for (const j of claimed) byApp.set(j.site_key, [...(byApp.get(j.site_key) ?? []), j]);
    const apps = [...byApp];
    for (let i = 0; i < apps.length; i += APPS_AT_ONCE) {
      await Promise.all(apps.slice(i, i + APPS_AT_ONCE).map(([key, jobs]) => runApp(env, db, key, jobs, waitUntil).catch((e) => console.error("jobs: app failed", e instanceof Error ? e.message : ""))));
    }
  }
}

async function runApp(env: Env, db: D1Database, key: string, jobs: JobRow[], waitUntil?: (p: Promise<unknown>) => void) {
  const data = await env.DB.prepare("SELECT * FROM app_data WHERE site_key = ?").bind(key).first<AppDataRow>();
  const site = data && data.state !== "dropping" ? await getSiteById(env, data.site_id) : null;
  const finish = (j: JobRow, status: string, reason: string | null) =>
    db.prepare("UPDATE _jobs SET status = ?, reason = ?, lease_until = NULL, updated_at = ? WHERE id = ?").bind(status, reason?.slice(0, 300) ?? null, now(), j.id).run();
  /**
   * Back to waiting (or paused) without counting the attempt. An action may have scheduled the
   * same job for the row meanwhile: then that newer one stands and this one is dropped.
   */
  const requeue = async (j: JobRow, status: "pending" | "paused", due: number, reason: string | null, keepAttempt = false) => {
    const res = await db
      .prepare(
        `UPDATE _jobs SET status = ?1, due_at = ?2, reason = ?3, attempts = attempts - ?4, lease_until = NULL, updated_at = ?5
          WHERE id = ?6 AND NOT EXISTS (SELECT 1 FROM _jobs WHERE site_key = ?7 AND job = ?8 AND row_id = ?9 AND status IN ('pending', 'paused'))`,
      )
      .bind(status, due, reason, keepAttempt ? 0 : 1, now(), j.id, j.site_key, j.job, j.row_id)
      .run();
    if (!res.meta.changes) await finish(j, "cancelled", "Replaced by a newer schedule");
  };
  if (!site) {
    for (const j of jobs) await finish(j, "cancelled", "The app was deleted");
    return;
  }
  const logic = logicOf(await rulesOfSite(env, site));
  let a: AppDb;
  try {
    a = await openDb(env, site, logic as Rules);
  } catch (e) {
    // Tables turned off for the owner, say: try again later, as if nothing ran.
    for (const j of jobs) await requeue(j, "pending", now() + 15 * MIN, null);
    console.warn("jobs: app not open", e instanceof ApiError ? e.code : "");
    return;
  }
  const { results: settings } = await env.DB.prepare("SELECT name, paused FROM automation_settings WHERE site_id = ? AND name LIKE 'job:%'").bind(site.id).all<{ name: string; paused: number }>();
  const paused = (n: string) => settings.some((x) => x.paused && (x.name === `job:${n}` || x.name === "job:*"));
  for (const j of jobs) {
    const def = logic?.jobs && Object.hasOwn(logic.jobs, j.job) ? logic.jobs[j.job]! : null;
    if (!def) {
      await finish(j, "cancelled", "The job was removed from the app");
      await auditJob(a, j, "cancelled", "The job was removed from the app", def);
      continue;
    }
    // A repeating job's next occurrence exists before this one runs, so a crash can't end the chain.
    if (def.every) await seedNext(a, j.job, def, logic!.timezone, Math.max(j.due_at, now() - lateMs(def)), paused(j.job), j.row_id);
    if (paused(j.job)) {
      await requeue(j, "paused", j.due_at, null);
      continue;
    }
    if (now() - j.due_at > lateMs(def)) {
      const reason = "Too late: it was due more than " + describeLate(lateMs(def)) + " ago";
      await finish(j, "skipped", reason);
      await auditJob(a, j, "skipped", reason, def);
      continue;
    }
    if ((await bumpToday(env, `job-runs:${site.id}`)) > RUNS_PER_APP_DAY) {
      await finish(j, "skipped", `The app ran ${RUNS_PER_APP_DAY.toLocaleString("en-US")} jobs today, the most a day`);
      await tellOwner(env, site, "limit", j.job);
      continue;
    }
    const r: Run = { env, site, logic: logic!, a, caller: jobCaller(j.job), waitUntil };
    try {
      const outcome = def.for_each ? await forEach(r, j, def) : await runOne(r, j, def);
      if (outcome === "more") continue;
      await finish(j, outcome.status, outcome.reason);
      await auditJob(a, j, outcome.status, outcome.reason, def);
      await env.DB.prepare("UPDATE automation_settings SET failures = 0 WHERE site_id = ? AND name = ? AND failures > 0").bind(site.id, `job:${j.job}`).run();
    } catch (e) {
      const message = e instanceof ApiError ? e.message : "Formelab couldn't run it";
      if (e instanceof ApiError && e.code === "conflict") {
        await requeue(j, "pending", now(), null);
      } else if (j.attempts < ATTEMPTS && !(e instanceof ApiError && e.status < 500 && e.code !== "limit")) {
        await requeue(j, "pending", now() + 2 ** j.attempts * MIN, message, true);
      } else {
        await finish(j, "failed", message);
        await auditJob(a, j, "failed", message, def);
        await countFailure(env, site, j.job);
      }
    }
  }
}

const describeLate = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000} hour${ms === 3_600_000 ? "" : "s"}` : `${Math.round(ms / MIN)} minutes`);

type Outcome = { status: "done" | "skipped"; reason: string | null } | "more";

/** A one-off job: the action for its row. Its conditions not holding (or the row gone) is a skip. */
async function runOne(r: Run, j: JobRow, def: JobDef): Promise<Outcome> {
  const action = r.logic.actions?.[def.action];
  if (!action?.subject) return { status: "skipped", reason: `${def.action} no longer takes a row` };
  const input = { ...(def.input ?? {}), ...(j.input ? JSON.parse(j.input) : {}), [action.subject]: j.row_id };
  try {
    await runAction(r, def.action, input, { idempotency_key: j.id, job: true });
    return { status: "done", reason: null };
  } catch (e) {
    if (e instanceof ApiError && (e.code === "precondition_failed" || e.code === "not_found")) return { status: "skipped", reason: e.message };
    throw e;
  }
}

/** A repeating job: the action once (or once per row of its query, a page per tick). */
async function forEach(r: Run, j: JobRow, def: JobDef): Promise<Outcome> {
  const action = r.logic.actions?.[def.action];
  if (!def.for_each) {
    try {
      await runAction(r, def.action, { ...(def.input ?? {}) }, { idempotency_key: j.id, job: true });
      return { status: "done", reason: null };
    } catch (e) {
      if (e instanceof ApiError && e.code === "precondition_failed") return { status: "skipped", reason: e.message };
      throw e;
    }
  }
  if (!action?.subject) return { status: "skipped", reason: `${def.action} no longer takes a row` };
  const max = def.for_each.max ?? DEFAULT_FOR_EACH;
  const p = (j.progress ? JSON.parse(j.progress) : { after: null, done: 0, skipped: 0, failed: 0 }) as { after: string | null; done: number; skipped: number; failed: number };
  const seen = p.done + p.skipped + p.failed;
  const page = (await runQuery(r, def.for_each.query, {}, { limit: Math.min(FOR_EACH_PER_TICK, max - seen), ...(p.after ? { after: p.after } : {}) })) as { rows: { id: string }[]; next: string | null };
  for (const row of page.rows) {
    try {
      await runAction(r, def.action, { ...(def.input ?? {}), [action.subject]: row.id }, { idempotency_key: `${j.id}:${row.id}`, job: true });
      p.done++;
    } catch (e) {
      if (e instanceof ApiError && (e.code === "precondition_failed" || e.code === "not_found" || e.code === "conflict")) p.skipped++;
      else if (e instanceof ApiError && e.status < 500) p.failed++;
      else throw e;
    }
  }
  p.after = page.next;
  const total = p.done + p.skipped + p.failed;
  if (page.next && total < max) {
    // More rows: wait for the next tick, where it's claimed again.
    await r.a.db.prepare("UPDATE _jobs SET status = 'pending', progress = ?, attempts = 0, lease_until = NULL, updated_at = ? WHERE id = ?").bind(JSON.stringify(p), now(), j.id).run();
    return "more";
  }
  const left = page.next ? `; more rows were left for next time (the most is ${max})` : "";
  if (page.next) await tellOwner(r.env, r.site, "for_each", j.job);
  return { status: p.failed && !p.done ? "skipped" : "done", reason: `Ran for ${p.done} rows, ${p.skipped} skipped, ${p.failed} refused${left}` };
}

/** The job's outcome in the app's audit (Activity): never its inputs. */
async function auditJob(a: AppDb, j: JobRow, outcome: string, reason: string | null, def: JobDef | null) {
  const oneOff = !def?.every;
  await a.db
    .prepare(`INSERT INTO ${q(auditName(a.key))} (at, actor, via, client, op, tbl, row_id, columns, vals, outcome) VALUES (?, ?, 'job', NULL, ?, ?, ?, NULL, ?, ?)`)
    .bind(now(), `formelab:job:${j.job}`, `job:${j.job}`, oneOff ? (def?.subject ?? "") : "", oneOff ? j.row_id : null, reason ? JSON.stringify({ reason }) : null, outcome)
    .run()
    .catch(() => {});
}

/** The next occurrence of a repeating job, unless it already exists (in any state). */
async function seedNext(a: AppDb, name: string, def: JobDef, tz: string | undefined, after: number, paused: boolean, current?: string) {
  let next = nextOccurrence(def, tz ?? "UTC", after);
  if (next.label === current) next = nextOccurrence(def, tz ?? "UTC", next.at);
  const t = now();
  await a.db
    .prepare(
      `INSERT INTO _jobs (id, site_key, job, row_id, due_at, input, status, attempts, scheduled_by, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, NULL, ?6, 0, 'repeat', ?7, ?7 WHERE NOT EXISTS (SELECT 1 FROM _jobs WHERE site_key = ?2 AND job = ?3 AND row_id = ?4)
       ON CONFLICT DO NOTHING`,
    )
    .bind(`j_${sortableId()}`, a.key, name, next.label, next.at, paused ? "paused" : "pending", t)
    .run();
}

/** After 10 failed runs in a row a job pauses itself, so a broken one can't spin. */
async function countFailure(env: Env, site: SiteRow, name: string) {
  const row = await env.DB.prepare(
    `INSERT INTO automation_settings (site_id, name, failures, updated_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(site_id, name) DO UPDATE SET failures = failures + 1 RETURNING failures`,
  )
    .bind(site.id, `job:${name}`, now())
    .first<{ failures: number }>();
  if ((row?.failures ?? 0) >= PAUSE_AFTER_FAILURES) {
    const changed = await env.DB.prepare("UPDATE automation_settings SET paused = 1, updated_by = 'formelab' WHERE site_id = ? AND name = ? AND paused = 0").bind(site.id, `job:${name}`).run();
    if (changed.meta.changes) {
      const data = await appDataOf(env, site.id);
      if (data) await shardDb(env, data.shard).prepare("UPDATE _jobs SET status = 'paused', updated_at = ? WHERE site_key = ? AND job = ? AND status = 'pending'").bind(now(), data.site_key, name).run();
      await audit(env, "formelab", "job_auto_paused", `${site.namespace}/${site.mount_path}`, { siteId: site.id, name });
      await tellOwner(env, site, "paused", name);
    }
  }
}

/** Emails the app's owner about a job that needs them, at most once a day per app and reason. */
async function tellOwner(env: Env, site: SiteRow, reason: "paused" | "limit" | "for_each", job: string) {
  if ((await bumpToday(env, `job-tell:${site.id}:${reason}`)) > 1) return;
  const app = site.title || site.mount_path || site.namespace;
  const url = `${appOrigin(env)}/apps/${encodeURIComponent(site.id)}#jobs`;
  const what =
    reason === "paused"
      ? `The job ${job} in ${app} failed 10 times in a row, so Formelab paused it. It doesn't run until you resume it.`
      : reason === "limit"
        ? `${app} ran ${RUNS_PER_APP_DAY.toLocaleString("en-US")} jobs today, the most in a day. Others due today were skipped.`
        : `The job ${job} in ${app} had more rows than its "max", so some were left for its next run.`;
  await sendEmail(env, {
    to: site.owner_email,
    subject: reason === "paused" ? `A job in ${app} was paused` : `Jobs in ${app} need a look`,
    text: `${what}\n\nSee its jobs here: ${url}`,
    html: `<p>${escapeHtml(what)}</p><p><a href="${url}">See the app's jobs</a></p>`,
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Publishing (decision 7)
// ---------------------------------------------------------------------------

/**
 * After a publish: pending runs of jobs the app no longer has are cancelled (counted for Activity),
 * and each repeating job has exactly its next occurrence waiting, at its current schedule.
 */
export async function syncJobs(env: Env, site: SiteRow, rules: Rules | null): Promise<Record<string, number>> {
  const data = await appDataOf(env, site.id);
  if (!data || data.state === "dropping") return {};
  const db = shardDb(env, data.shard);
  await ensureShard(db, data.shard);
  const logic = logicOf(rules);
  const jobs = logic?.jobs ?? {};
  const t = now();
  const { results } = await db.prepare("SELECT job, COUNT(*) AS n FROM _jobs WHERE site_key = ? AND status IN ('pending', 'paused') GROUP BY job").bind(data.site_key).all<{ job: string; n: number }>();
  const cancelled: Record<string, number> = {};
  for (const { job, n } of results) {
    if (Object.hasOwn(jobs, job)) continue;
    await db.prepare("UPDATE _jobs SET status = 'cancelled', reason = 'The job was removed from the app', updated_at = ? WHERE site_key = ? AND job = ? AND status IN ('pending', 'paused')").bind(t, data.site_key, job).run();
    cancelled[job] = n;
  }
  const { results: settings } = await env.DB.prepare("SELECT name, paused FROM automation_settings WHERE site_id = ? AND name LIKE 'job:%'").bind(site.id).all<{ name: string; paused: number }>();
  const a = { db, key: data.site_key } as AppDb;
  for (const [name, def] of Object.entries(jobs)) {
    if (def.every) {
      const next = nextOccurrence(def, logic?.timezone ?? "UTC", t);
      // A changed schedule (or one-off rows of a job that now repeats) is replaced by the new next occurrence.
      await db
        .prepare("UPDATE _jobs SET status = 'cancelled', reason = 'The schedule changed', updated_at = ? WHERE site_key = ? AND job = ? AND status IN ('pending', 'paused') AND row_id <> ?")
        .bind(t, data.site_key, name, next.label)
        .run();
      // This slot's run may have been cancelled unrun (the job was removed, or its schedule changed and
      // changed back). Move that row off the slot, or it blocks it and the chain never starts again.
      // The row stays, so Recent runs still shows the cancellation.
      await db
        .prepare("UPDATE _jobs SET row_id = row_id || ' ' || id WHERE site_key = ? AND job = ? AND row_id = ? AND status = 'cancelled' AND progress IS NULL")
        .bind(data.site_key, name, next.label)
        .run();
      await seedNext(a, name, def, logic?.timezone, t, settings.some((x) => x.paused && (x.name === `job:${name}` || x.name === "job:*")));
    } else {
      // A job that stopped repeating: its waiting occurrence goes.
      await db.prepare("UPDATE _jobs SET status = 'cancelled', reason = 'The schedule changed', updated_at = ? WHERE site_key = ? AND job = ? AND scheduled_by = 'repeat' AND status IN ('pending', 'paused')").bind(t, data.site_key, name).run();
    }
  }
  return cancelled;
}

// ---------------------------------------------------------------------------
// Owners and editors: the Jobs list, pause and resume (section 10)
// ---------------------------------------------------------------------------

export async function listJobs(ctx: ReqCtx, siteId: string) {
  const { site } = await getManageableSite(ctx, siteId);
  const logic = logicOf(await rulesOfSite(ctx.env, site));
  const jobs = logic?.jobs ?? {};
  const data = await appDataOf(ctx.env, site.id);
  const { results: settings } = await ctx.env.DB.prepare("SELECT name, paused, failures FROM automation_settings WHERE site_id = ? AND name LIKE 'job:%'").bind(site.id).all<{ name: string; paused: number; failures: number }>();
  let counts: { job: string; status: string; n: number; next: number | null }[] = [];
  let recent: Record<string, unknown>[] = [];
  if (data && data.state !== "dropping") {
    const db = shardDb(ctx.env, data.shard);
    await ensureShard(db, data.shard);
    counts = (await db.prepare("SELECT job, status, COUNT(*) AS n, MIN(due_at) AS next FROM _jobs WHERE site_key = ? AND status IN ('pending', 'paused', 'running') GROUP BY job, status").bind(data.site_key).all<(typeof counts)[number]>()).results;
    recent = (
      await db
        .prepare("SELECT job, row_id, status, reason, due_at, updated_at FROM _jobs WHERE site_key = ? AND status IN ('done', 'skipped', 'failed', 'cancelled') ORDER BY updated_at DESC LIMIT 50")
        .bind(data.site_key)
        .all()
    ).results;
  }
  return {
    jobs: Object.entries(jobs).map(([name, def]) => {
      const mine = counts.filter((c) => c.job === name);
      const st = settings.find((s) => s.name === `job:${name}`);
      const waiting = mine.filter((c) => c.status !== "running");
      return {
        name,
        description: def.description,
        action: def.action,
        schedule: describeSchedule(def),
        paused: !!st?.paused,
        failures: st?.failures ?? 0,
        waiting: waiting.reduce((n, c) => n + c.n, 0),
        next: waiting.reduce<number | null>((m, c) => (c.next !== null && (m === null || c.next < m) ? c.next : m), null),
      };
    }),
    recent,
  };
}

/** Pause or resume one job: paused runs wait, and on resume those later than "late" are skipped. */
export async function setJobPaused(ctx: ReqCtx, siteId: string, name: string, body: Record<string, unknown>) {
  const { site } = await getManageableSite(ctx, siteId);
  const logic = logicOf(await rulesOfSite(ctx.env, site));
  if (!logic?.jobs || !Object.hasOwn(logic.jobs, name)) throw err(404, "not_found", "That app has no job by that name.", "Publish the app with it in formelab.json first.");
  if (typeof body.paused !== "boolean") throw err(400, "bad_request", "paused must be true or false.", 'Send {"paused": true}.');
  await ctx.env.DB.prepare(
    `INSERT INTO automation_settings (site_id, name, paused, failures, updated_at, updated_by) VALUES (?1, ?2, ?3, 0, ?4, ?5)
     ON CONFLICT(site_id, name) DO UPDATE SET paused = ?3, failures = CASE WHEN ?3 = 0 THEN 0 ELSE failures END, updated_at = ?4, updated_by = ?5`,
  )
    .bind(site.id, `job:${name}`, body.paused ? 1 : 0, now(), ctx.user.email)
    .run();
  const data = await appDataOf(ctx.env, site.id);
  if (data) {
    const db = shardDb(ctx.env, data.shard);
    await ensureShard(db, data.shard);
    await db
      .prepare(`UPDATE _jobs SET status = ?, updated_at = ? WHERE site_key = ? AND job = ? AND status = ?`)
      .bind(body.paused ? "paused" : "pending", now(), data.site_key, name, body.paused ? "pending" : "paused")
      .run();
  }
  await audit(ctx.env, ctx.user.email, body.paused ? "job_pause" : "job_resume", `${site.namespace}/${site.mount_path}`, { siteId: site.id, name });
  return { ok: true, paused: body.paused };
}
