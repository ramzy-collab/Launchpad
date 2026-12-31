// Gmail import: past emails into an app (docs/specs/2026-12-06-gmail-import.md).
//
// The mailbox's owner chooses dates and senders; Formelab lists the matching threads and runs the
// app's own gmail.message and gmail.reply automations on them, oldest message first, one thread at a
// time, in the mailbox's background tick after live mail. Only `save` (to a table) and `action` steps
// run; an action run by an import never emails, notifies or schedules (decision 4). An import starts
// only from a check-first dry run of the last 24 hours (decision 6). Thread ids and counts are kept;
// email text never is, except up to 10 example values for the mailbox owner (decision 7).
import { audit } from "./audit";
import { flagOnForOwner } from "./flags";
import { type Automation, type Automations, isTableSave, usesLabels } from "./automationspec";
import { matches, runActionStep, saveToTable, varsOf, type StepMode } from "./automations";
import { openDb, remove as dbRemove, type Caller } from "./appdata/db";
import { addOptOut, asksToStop } from "./appdata/sending";
import { tableName, q } from "./appdata/store";
import type { Env, User } from "./env";
import { now } from "./env";
import { ApiError, err } from "./errors";
import { approvalHash, getThread, GmailError, importQuery, mailboxUse, ownConnection, siteAutomations, threadsList, withLabels, type Mail, type Session } from "./gmail";
import { bumpCounter } from "./secrets";
import { getSiteById, rulesOfSite, type SiteRow } from "./sites";
import { randomId } from "./util";

const DAY = 86_400_000;
export const IMPORT = {
  maxDays: 90,
  maxThreads: 5_000,
  perPersonMonth: 20_000,
  threadsPerTick: 20,
  samples: 10,
  checkValidMs: DAY,
  samplesKeptMs: 7 * DAY,
  leaseMs: 50_000,
  attempts: 3,
  undoPerTick: 200,
};

interface ImportRow {
  id: string;
  connection_id: string;
  site_id: string;
  created_by: string;
  after_ms: number;
  before_ms: number;
  senders: string;
  automations: string;
  hash: string;
  mode: "dry_run" | "import";
  checked_by: string | null;
  status: string;
  page_token: string | null;
  listed: number;
  done_threads: number;
  added: number;
  updated: number;
  skipped: number;
  failed: number;
  report: string;
  samples: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface Report {
  automations: Record<string, { matched: number; added: number; updated: number; ran: number; refused: number; reasons: Record<string, number> }>;
  dropped: { email: number; notify: number; schedule: number };
  optouts: number;
  alreadyHandled: number;
  noMatch: number;
  capped?: boolean;
  kept?: number;
}
const emptyReport = (): Report => ({ automations: {}, dropped: { email: 0, notify: 0, schedule: 0 }, optouts: 0, alreadyHandled: 0, noMatch: 0 });

/** Threads an import would do something with: some automation matches, and the app doesn't have them yet. */
const usableThreads = (listed: number, r: Report) => listed - r.noMatch - r.alreadyHandled;

const bad = (message: string, hint = "Change your choices and check again.") => err(400, "bad_request", message, hint);
const month = () => new Date(now()).toISOString().slice(0, 7);
const monthEnd = () => {
  const d = new Date(now());
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 1);
};

/** The app's automations an import can run: on new mail or replies, saving to a table or running an action. */
function importable(automations: Automations): string[] {
  return Object.entries(automations)
    .filter(([, a]) => (a.on === "gmail.message" || a.on === "gmail.reply" || a.on === "gmail.sent") && ((a.save && isTableSave(a.save)) || a.action))
    .map(([n]) => n);
}

/** The grant and site an import needs, checked again on every tick. */
async function access(env: Env, connectionId: string, siteId: string) {
  const site = await getSiteById(env, siteId);
  const row = await env.DB.prepare(
    "SELECT g.can_read, g.approved_hash, g.created_at AS granted_at, c.owner_email, c.account_email, c.created_at AS connected_at, c.status FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE g.connection_id = ? AND g.site_id = ?",
  )
    .bind(connectionId, siteId)
    .first<{ can_read: number; approved_hash: string | null; granted_at: number; owner_email: string; account_email: string; connected_at: number; status: string }>();
  // The mailbox's owner must still be allowed to use it in this app (multi-user Gmail spec, 4.2).
  if (!site || !row || !row.can_read || !(await mailboxUse(env, site, row.owner_email)).ok || !(await flagOnForOwner(env, "gmail", site.owner_email))) return null;
  const hash = await approvalHash(env, site);
  return { site, grant: row, hash, approved: row.approved_hash === hash, liveFrom: Math.max(row.granted_at, row.connected_at) };
}

// ---------------------------------------------------------------------------
// The mailbox owner's controls
// ---------------------------------------------------------------------------

/** Starts a check-first dry run (decision 6): nothing is written. */
export async function startCheck(env: Env, user: User, connectionId: string, siteId: string, body: Record<string, unknown>) {
  const c = await ownConnection(env, user, connectionId);
  const acc = await access(env, c.id, siteId);
  if (!acc) throw err(404, "not_found", "That app doesn't use this mailbox.", "Let the app use the mailbox first (and, for someone else's app, wait for them to accept it).");
  if (!acc.approved) throw err(409, "automations_changed", "The app's automations changed since you approved them.", "Approve them on the Gmail page first.");
  if (await env.DB.prepare(`SELECT 1 FROM gmail_imports WHERE connection_id = ? AND status IN ('listing', 'running', 'paused', 'undoing')`).bind(c.id).first()) {
    throw err(409, "import_running", "This mailbox already has an import or check going.", "Wait for it to finish, or cancel it.");
  }
  const before = acc.liveFrom;
  const after = typeof body.after === "number" ? body.after : typeof body.after === "string" ? Date.parse(body.after) : NaN;
  if (!Number.isFinite(after)) throw bad("after must be a date, like 2026-10-01.");
  if (after >= before) throw bad("after must be before the app started getting new mail from this mailbox: from then on, new mail is already handled.");
  if (after < before - IMPORT.maxDays * DAY) throw bad(`An import reaches back at most ${IMPORT.maxDays} days.`);
  const senders = Array.isArray(body.senders) ? body.senders.filter((x): x is string => typeof x === "string") : [];
  if (senders.length > 20) throw bad("Choose at most 20 senders.");
  try {
    importQuery(after, before, senders);
  } catch {
    throw bad("Senders or labels must be 1 to 20 domains like zillow.com, email addresses, or labels like label:lead (with - for spaces).");
  }
  const automations = await siteAutomations(env, acc.site);
  const can = importable(automations);
  if (!can.length) throw bad("This app's automations don't save to a table or run an action, so there's nothing an import can do.", "Imports fill App Data tables, not records.");
  const chosen = Array.isArray(body.automations) && body.automations.length ? body.automations.filter((x): x is string => typeof x === "string") : can;
  const wrong = chosen.find((n) => !can.includes(n));
  if (wrong) throw bad(`${wrong} isn't one of this app's automations an import can run: ${can.join(", ")}.`);
  const id = randomId("gi_");
  const at = now();
  await env.DB.prepare(
    `INSERT INTO gmail_imports (id, connection_id, site_id, created_by, after_ms, before_ms, senders, automations, hash, mode, status, report, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dry_run', 'listing', ?, ?, ?)`,
  )
    .bind(id, c.id, siteId, user.email, Math.floor(after), before, JSON.stringify(senders.map((x) => x.trim().toLowerCase())), JSON.stringify(chosen), acc.hash, JSON.stringify(emptyReport()), at, at)
    .run();
  return { id, status: "listing", mode: "dry_run" };
}

async function ownImport(env: Env, user: User, id: string): Promise<ImportRow> {
  const row = await env.DB.prepare("SELECT i.* FROM gmail_imports i JOIN connections c ON c.id = i.connection_id WHERE i.id = ? AND c.owner_email = ?").bind(id, user.email).first<ImportRow>();
  if (!row) throw err(404, "not_found", "There's no import like that on your mailboxes.", "Reload the page.");
  return row;
}

/** Imports from a finished check of the last 24 hours, with the same choices (decision 6). */
export async function startImport(env: Env, user: User, checkId: string) {
  const check = await ownImport(env, user, checkId);
  if (check.mode !== "dry_run" || check.status !== "done") throw err(409, "not_checked", "Start from a finished check.", "Check first, then import.");
  if (now() - (check.finished_at ?? 0) > IMPORT.checkValidMs) throw err(409, "check_expired", "That check is more than a day old.", "Check again: the mailbox may have changed.");
  const acc = await access(env, check.connection_id, check.site_id);
  if (!acc) throw err(404, "not_found", "That app doesn't use this mailbox any more.", "Let it use the mailbox again first.");
  if (!acc.approved || acc.hash !== check.hash) throw err(409, "automations_changed", "The app's automations changed since the check.", "Approve them, then check again.");
  if (await env.DB.prepare(`SELECT 1 FROM gmail_imports WHERE connection_id = ? AND status IN ('listing', 'running', 'paused', 'undoing')`).bind(check.connection_id).first()) {
    throw err(409, "import_running", "This mailbox already has an import or check going.", "Wait for it to finish, or cancel it.");
  }
  if (await env.DB.prepare("SELECT 1 FROM gmail_imports WHERE checked_by = ?").bind(check.id).first()) throw err(409, "already_imported", "That check was already imported.", "Check again to import more.");
  const id = randomId("gi_");
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO gmail_imports (id, connection_id, site_id, created_by, after_ms, before_ms, senders, automations, hash, mode, checked_by, status, report, created_at, updated_at)
       SELECT ?, connection_id, site_id, ?, after_ms, before_ms, senders, automations, hash, 'import', id, 'listing', ?, ?, ? FROM gmail_imports WHERE id = ?`,
    ).bind(id, user.email, JSON.stringify(emptyReport()), at, at, check.id),
    // The examples go when the import starts (decision 7).
    env.DB.prepare("UPDATE gmail_imports SET samples = NULL WHERE id = ?").bind(check.id),
  ]);
  await auditImport(env, { id, site_id: check.site_id, connection_id: check.connection_id, created_by: user.email }, "gmail_import_start", { check: check.id, threads: check.listed });
  return { id, status: "listing", mode: "import" };
}

export async function setImportPaused(env: Env, user: User, id: string, body: Record<string, unknown>) {
  const row = await ownImport(env, user, id);
  if (typeof body.paused !== "boolean") throw bad('paused must be true or false.', 'Send {"paused": true}.');
  if (body.paused && !["listing", "running"].includes(row.status)) throw err(409, "not_running", "That import isn't running.", "Reload the page.");
  if (!body.paused && row.status !== "paused") throw err(409, "not_paused", "That import isn't paused.", "Reload the page.");
  // A paused import remembers whether it was still listing (its page token is kept either way).
  const next = body.paused ? "paused" : row.page_token !== null || row.listed === 0 ? "listing" : "running";
  await env.DB.prepare("UPDATE gmail_imports SET status = ?, updated_at = ? WHERE id = ?").bind(next, now(), id).run();
  await auditImport(env, row, body.paused ? "gmail_import_pause" : "gmail_import_resume", {});
  return { ok: true, status: next };
}

export async function cancelImport(env: Env, user: User, id: string) {
  const row = await ownImport(env, user, id);
  if (!["listing", "running", "paused"].includes(row.status)) throw err(409, "not_running", "That import has already finished.", "Reload the page.");
  await env.DB.prepare("UPDATE gmail_imports SET status = 'cancelled', samples = NULL, finished_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), id).run();
  if (row.mode === "import") await auditImport(env, row, "gmail_import_cancel", counts(row));
  return { ok: true };
}

/** Undo (decision 8): deletes, a few hundred a tick, the rows this import added that nobody else changed since. */
export async function undoImport(env: Env, user: User, id: string) {
  const row = await ownImport(env, user, id);
  if (row.mode !== "import" || !["done", "cancelled", "failed"].includes(row.status)) throw err(409, "not_undoable", "Only a finished import can be undone.", "Pause or cancel it first.");
  // Deleting from an app's tables needs a place on that app: someone taken off it can't reach in.
  const site = await getSiteById(env, row.site_id);
  if (!site || !(await mailboxUse(env, site, user.email)).ok) throw err(403, "not_allowed", "You can't use your mailbox in that app any more.", "Ask its owner to remove the records, or to let you back in first.");
  await env.DB.prepare("UPDATE gmail_imports SET status = 'undoing', updated_at = ? WHERE id = ?").bind(now(), id).run();
  return { ok: true, status: "undoing" };
}

/** The person's imports and checks (for the Gmail page). Examples only for the person who ran the check. */
export async function listImports(env: Env, user: User) {
  const { results } = await env.DB.prepare(
    `SELECT i.*, c.account_email, s.title, s.mount_path FROM gmail_imports i JOIN connections c ON c.id = i.connection_id JOIN sites s ON s.id = i.site_id
      WHERE c.owner_email = ? ORDER BY i.created_at DESC LIMIT 20`,
  )
    .bind(user.email)
    .all<ImportRow & { account_email: string; title: string | null; mount_path: string }>();
  return {
    imports: results.map((r) => ({
      id: r.id,
      mode: r.mode,
      status: r.status,
      siteId: r.site_id,
      app: r.title || r.mount_path,
      account: r.account_email,
      after: r.after_ms,
      before: r.before_ms,
      senders: JSON.parse(r.senders) as string[],
      automations: JSON.parse(r.automations) as string[],
      listed: r.listed,
      done: r.done_threads,
      added: r.added,
      updated: r.updated,
      skipped: r.skipped,
      failed: r.failed,
      report: JSON.parse(r.report) as Report,
      samples: r.created_by === user.email && r.samples ? (JSON.parse(r.samples) as unknown[]) : [],
      error: r.error,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
      canImport: r.mode === "dry_run" && r.status === "done" && usableThreads(r.listed, JSON.parse(r.report) as Report) > 0 && now() - (r.finished_at ?? 0) <= IMPORT.checkValidMs && !results.some((x) => x.checked_by === r.id),
    })),
  };
}

const counts = (r: Pick<ImportRow, "listed" | "added" | "updated" | "skipped" | "failed">) => ({ threads: r.listed, added: r.added, updated: r.updated, skipped: r.skipped, failed: r.failed });

async function auditImport(env: Env, row: Pick<ImportRow, "id" | "site_id" | "connection_id" | "created_by">, action: string, detail: Record<string, unknown>) {
  const site = await getSiteById(env, row.site_id);
  const conn = await env.DB.prepare("SELECT account_email FROM connections WHERE id = ?").bind(row.connection_id).first<{ account_email: string }>();
  await audit(env, row.created_by, action, site ? `${site.namespace}/${site.mount_path}` : null, { siteId: row.site_id, importId: row.id, account: conn?.account_email, ...detail });
}

// ---------------------------------------------------------------------------
// The runner: part of each mailbox's tick, after live mail and the outbox
// ---------------------------------------------------------------------------

export async function runImports(s: Session) {
  const { env, conn } = s;
  // Examples of old checks go after 7 days (decision 7).
  await env.DB.prepare("UPDATE gmail_imports SET samples = NULL WHERE connection_id = ? AND samples IS NOT NULL AND created_at < ?").bind(conn.id, now() - IMPORT.samplesKeptMs).run();
  // Gmail lists newest first; everything is listed before any thread runs, so they run oldest first.
  const imp = await env.DB.prepare("SELECT * FROM gmail_imports WHERE connection_id = ? AND status IN ('listing', 'running', 'undoing') ORDER BY created_at LIMIT 1").bind(conn.id).first<ImportRow>();
  if (!imp) return;
  if (imp.status === "undoing") return undoSome(env, imp);
  const acc = await access(env, conn.id, imp.site_id);
  const stop = (error: string) => env.DB.prepare("UPDATE gmail_imports SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?").bind(error, now(), now(), imp.id).run();
  if (!acc) return stop("The app no longer uses this mailbox.");
  if (!acc.approved || acc.hash !== imp.hash) return stop("The app's automations changed. Approve them and check again.");

  if (imp.status === "listing") {
    const page = await threadsList(s, importQuery(imp.after_ms, imp.before_ms, JSON.parse(imp.senders)), imp.page_token);
    const room = IMPORT.maxThreads - imp.listed;
    const ids = page.ids.slice(0, room);
    if (ids.length) {
      await env.DB.batch(ids.map((t, i) => env.DB.prepare("INSERT OR IGNORE INTO gmail_import_threads (import_id, thread_id, seq) VALUES (?, ?, ?)").bind(imp.id, t, imp.listed + i)));
    }
    const capped = page.ids.length > room || (page.next !== null && imp.listed + ids.length >= IMPORT.maxThreads);
    const done = !page.next || capped;
    const report = JSON.parse(imp.report) as Report;
    if (capped) report.capped = true;
    await env.DB.prepare("UPDATE gmail_imports SET listed = listed + ?, page_token = ?, status = ?, report = ?, updated_at = ? WHERE id = ? AND status = 'listing'")
      .bind(ids.length, done ? null : page.next, done ? "running" : "listing", JSON.stringify(report), now(), imp.id)
      .run();
    return;
  }

  const site = acc.site;
  const automations = await siteAutomations(env, site);
  const chosen = (JSON.parse(imp.automations) as string[]).filter((n) => Object.hasOwn(automations, n));
  const { results: threads } = await env.DB.prepare(
    `SELECT thread_id, progress, attempts, status FROM gmail_import_threads WHERE import_id = ?1
       AND (status = 'pending' OR (status = 'running' AND lease_until < ?2)) ORDER BY seq DESC LIMIT ?3`,
  )
    .bind(imp.id, now(), IMPORT.threadsPerTick)
    .all<{ thread_id: string; progress: string; attempts: number; status: string }>();
  if (!threads.length) return finish(env, imp);

  for (const t of threads) {
    const claimed = await env.DB.prepare("UPDATE gmail_import_threads SET status = 'running', lease_until = ?, attempts = attempts + 1 WHERE import_id = ? AND thread_id = ? AND status = ?")
      .bind(now() + IMPORT.leaseMs, imp.id, t.thread_id, t.status)
      .run();
    if (!claimed.meta.changes) continue;
    if (imp.mode === "import" && (await bumpCounter(env, `gmail-import:${conn.owner_email}:${month()}`, monthEnd())) > IMPORT.perPersonMonth) {
      await env.DB.prepare("UPDATE gmail_import_threads SET status = 'pending', attempts = attempts - 1, lease_until = NULL WHERE import_id = ? AND thread_id = ?").bind(imp.id, t.thread_id).run();
      await env.DB.prepare("UPDATE gmail_imports SET status = 'paused', error = ?, updated_at = ? WHERE id = ?").bind(`You imported ${IMPORT.perPersonMonth.toLocaleString("en-US")} threads this month, the most there is. Resume next month.`, now(), imp.id).run();
      return;
    }
    try {
      const out = await importThread(s, imp, site, automations, chosen, t.thread_id, JSON.parse(t.progress));
      await env.DB.prepare("UPDATE gmail_import_threads SET status = ?, lease_until = NULL, error = NULL WHERE import_id = ? AND thread_id = ?").bind(out.handled ? "done" : "skipped", imp.id, t.thread_id).run();
      await bump(env, imp.id, out);
    } catch (e) {
      if (e instanceof GmailError && (e.status === 401 || e.rateLimited || e.status === 0)) {
        // Not the thread's fault: put it back and stop this mailbox's tick (it backs off as for live mail).
        await env.DB.prepare("UPDATE gmail_import_threads SET status = 'pending', attempts = attempts - 1, lease_until = NULL WHERE import_id = ? AND thread_id = ?").bind(imp.id, t.thread_id).run();
        throw e;
      }
      const message = e instanceof ApiError ? e.message : e instanceof GmailError ? `Gmail answered ${e.status}` : "Formelab couldn't import this thread";
      const dead = t.attempts + 1 >= IMPORT.attempts || (e instanceof ApiError && e.status < 500);
      await env.DB.prepare("UPDATE gmail_import_threads SET status = ?, error = ?, lease_until = NULL WHERE import_id = ? AND thread_id = ?").bind(dead ? "failed" : "pending", message.slice(0, 300), imp.id, t.thread_id).run();
      if (dead) await env.DB.prepare("UPDATE gmail_imports SET failed = failed + 1, done_threads = done_threads + 1, updated_at = ? WHERE id = ?").bind(now(), imp.id).run();
    }
  }
}

interface ThreadOutcome {
  handled: boolean;
  added: number;
  updated: number;
  report: Report;
  samples: Record<string, unknown>[];
  /** A check only: tables this thread's actions would add to, so a later save there is an update. */
  would?: Set<string>;
}

/** Adds one thread's outcome to the import's counts and report. */
async function bump(env: Env, id: string, o: ThreadOutcome) {
  const cur = await env.DB.prepare("SELECT report, samples, mode FROM gmail_imports WHERE id = ?").bind(id).first<{ report: string; samples: string | null; mode: string }>();
  if (!cur) return;
  const r = JSON.parse(cur.report) as Report;
  for (const [n, a] of Object.entries(o.report.automations)) {
    const t = (r.automations[n] ??= { matched: 0, added: 0, updated: 0, ran: 0, refused: 0, reasons: {} });
    t.matched += a.matched;
    t.added += a.added;
    t.updated += a.updated;
    t.ran += a.ran;
    t.refused += a.refused;
    for (const [m, k] of Object.entries(a.reasons)) if (Object.keys(t.reasons).length < 10 || t.reasons[m]) t.reasons[m] = (t.reasons[m] ?? 0) + k;
  }
  for (const k of ["email", "notify", "schedule"] as const) r.dropped[k] += o.report.dropped[k];
  r.optouts += o.report.optouts;
  r.alreadyHandled += o.report.alreadyHandled;
  r.noMatch += o.report.noMatch;
  const samples = cur.mode === "dry_run" ? [...(cur.samples ? (JSON.parse(cur.samples) as unknown[]) : []), ...o.samples].slice(0, IMPORT.samples) : null;
  await env.DB.prepare(
    "UPDATE gmail_imports SET done_threads = done_threads + 1, added = added + ?, updated = updated + ?, skipped = skipped + ?, report = ?, samples = COALESCE(?, samples), updated_at = ? WHERE id = ?",
  )
    .bind(o.added, o.updated, o.handled ? 0 : 1, JSON.stringify(r), samples && samples.length ? JSON.stringify(samples) : null, now(), id)
    .run();
}

/**
 * One thread, oldest message first: the first message from someone else that one of the chosen
 * automations matches runs as gmail.message, later ones as gmail.reply (as the live poll would see
 * them). Messages outside the dates and the mailbox's own are left out.
 */
async function importThread(s: Session, imp: ImportRow, site: SiteRow, automations: Automations, chosen: string[], threadId: string, progress: { done?: string[]; handled?: boolean }): Promise<ThreadOutcome> {
  const { env, conn } = s;
  const report = emptyReport();
  const out: ThreadOutcome = { handled: !!progress.handled, added: 0, updated: 0, report, samples: [] };
  // Already the app's (live mail, or an earlier import): nothing to do, so a rerun adds nothing.
  if (!progress.done?.length && (await env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(site.id, conn.id, threadId).first())) {
    report.alreadyHandled++;
    return { ...out, handled: false };
  }
  const dry = imp.mode === "dry_run";
  const mode: StepMode = { via: "import", actor: `formelab:import:${imp.id}`, dry };
  const done = new Set(progress.done ?? []);
  const save = (handled: boolean) =>
    dry ? Promise.resolve() : env.DB.prepare("UPDATE gmail_import_threads SET progress = ? WHERE import_id = ? AND thread_id = ?").bind(JSON.stringify({ done: [...done], handled }), imp.id, threadId).run();
  let messages = await getThread(s, threadId);
  if (usesLabels(automations)) messages = await Promise.all(messages.map((m) => withLabels(s, m)));
  for (const m of messages) {
    if (done.has(m.id)) continue;
    if (m.internalDate < imp.after_ms || m.internalDate >= imp.before_ms) continue;
    if (m.fromEmail === conn.account_email || m.labelIds.includes("SENT")) {
      // What the mailbox sent, once the thread is the app's: recorded so the conversation has both sides.
      const sent = out.handled && m.labelIds.includes("SENT") && chosen.find((n) => automations[n]!.on === "gmail.sent" && matches(automations[n]!, m, conn.account_email));
      if (sent) {
        await runSteps(env, site, sent, automations[sent]!, m, conn.account_email, conn.owner_email, mode, out);
        done.add(m.id);
        await save(out.handled);
      }
      continue;
    }
    const trigger = out.handled ? "gmail.reply" : "gmail.message";
    // An old reply asking to stop still counts (decision 5).
    if (trigger === "gmail.reply" && asksToStop(`${m.subject}\n${m.body}`)) {
      report.optouts++;
      if (!dry) await addOptOut(env, site.id, m.fromEmail, "Replied asking to stop (imported)", "formelab:import");
    }
    const name = chosen.find((n) => automations[n]!.on === trigger && matches(automations[n]!, m, conn.account_email));
    if (name) {
      await runSteps(env, site, name, automations[name]!, m, conn.account_email, conn.owner_email, mode, out);
      if (trigger === "gmail.message") out.handled = true;
    }
    done.add(m.id);
    await save(out.handled);
  }
  if (!out.handled) report.noMatch++;
  // Later live replies in this thread are replies to the app.
  if (out.handled && !dry) await env.DB.prepare("INSERT OR IGNORE INTO gmail_threads (site_id, connection_id, thread_id, created_at) VALUES (?, ?, ?, ?)").bind(site.id, conn.id, threadId, now()).run();
  return out;
}

/** The email's fields an import's examples show when an automation uses them, and what they're called there. */
const SAMPLED = { reply_to_email: "Reply-To email", reply_to_name: "Reply-To name", labels: "Labels" };

async function runSteps(env: Env, site: SiteRow, name: string, a: Automation, m: Mail, mailbox: string, mailboxUser: string, mode: StepMode, out: ThreadOutcome) {
  const vars = varsOf(a, m, mailbox, mailboxUser);
  const r = (out.report.automations[name] ??= { matched: 0, added: 0, updated: 0, ran: 0, refused: 0, reasons: {} });
  r.matched++;
  const refuse = (message: string) => {
    r.refused++;
    r.reasons[message.slice(0, 160)] = (r.reasons[message.slice(0, 160)] ?? 0) + 1;
  };
  // Examples of what the automation pulls out (decision 7): the extracted values, and the Reply-To and labels it uses, cut short.
  const used = Object.entries(SAMPLED).filter(([k]) => new RegExp(`\\{\\{\\s*message\\.${k}\\s*\\}\\}|"${k}"`).test(JSON.stringify(a)));
  if (mode.dry && out.samples.length < IMPORT.samples && (a.extract || used.length)) {
    const message = vars.message as Record<string, unknown>;
    const values = [...Object.keys(a.extract ?? {}).map((k) => [k, vars[k]]), ...used.map(([k, label]) => [label, message[k]])];
    out.samples.push({ automation: name, ...Object.fromEntries(values.map(([k, v]) => [k, String(v ?? "").slice(0, 100)])) });
  }
  try {
    if (a.action) {
      const res = await runActionStep(env, site, name, a.action, vars, mode);
      if (res.ran) r.ran++;
      if (res.ran && mode.dry) {
        const rules = await rulesOfSite(env, site);
        const steps = rules && !("everyone" in rules) ? rules.actions?.[a.action.name]?.do : undefined;
        for (const e of steps ?? []) if (e.insert) (out.would ??= new Set()).add(e.insert);
      }
      if (!res.ran) refuse(res.message ?? "Its checks refused it");
      for (const k of ["email", "notify", "schedule"] as const) out.report.dropped[k] += res.dropped?.[k] ?? 0;
    }
    if (a.save && isTableSave(a.save)) {
      const how = await saveToTable(env, site, name, a.save, vars, mode);
      if (how === "added" && !out.would?.has(a.save.table)) {
        r.added++;
        out.added++;
      } else {
        r.updated++;
        out.updated++;
      }
    }
    // Replies and notifications from the automation itself never run for an import (section 5).
    if (a.reply) out.report.dropped.email++;
    if (a.notify) out.report.dropped.notify++;
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) return refuse(e.message);
    throw e;
  }
}

async function finish(env: Env, imp: ImportRow) {
  const r = await env.DB.prepare("UPDATE gmail_imports SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'").bind(now(), now(), imp.id).run();
  if (!r.meta.changes || imp.mode !== "import") return;
  // Rows its actions made count as added too, not only rows its automations saved.
  const site = await getSiteById(env, imp.site_id);
  if (site) {
    const a = await openDb(env, site);
    let made = 0;
    for (const tn of Object.keys(a.tables)) made += (await a.db.prepare(`SELECT COUNT(*) AS n FROM ${q(tableName(a.key, tn))} WHERE created_by = ?`).bind(`formelab:import:${imp.id}`).first<{ n: number }>())?.n ?? 0;
    await env.DB.prepare("UPDATE gmail_imports SET added = ? WHERE id = ?").bind(made, imp.id).run();
  }
  const fresh = (await env.DB.prepare("SELECT * FROM gmail_imports WHERE id = ?").bind(imp.id).first<ImportRow>())!;
  await auditImport(env, fresh, "gmail_import_done", counts(fresh));
}

/**
 * Undo: deletes, a few hundred a tick, the rows this import added that nobody changed since
 * (the import is still their last writer), as the import, so each delete is in the row's history. Rows changed since are
 * kept and counted once nothing else is left.
 */
async function undoSome(env: Env, imp: ImportRow) {
  const site = await getSiteById(env, imp.site_id);
  const finish = async (kept: number) => {
    const report = JSON.parse(imp.report) as Report;
    report.kept = kept;
    await env.DB.prepare("UPDATE gmail_imports SET status = 'undone', report = ?, updated_at = ? WHERE id = ? AND status = 'undoing'").bind(JSON.stringify(report), now(), imp.id).run();
    await auditImport(env, imp, "gmail_import_undo", { kept });
  };
  if (!site) return finish(0);
  // Checked again on every tick: taken off the app mid-undo stops it.
  const conn = await env.DB.prepare("SELECT owner_email FROM connections WHERE id = ?").bind(imp.connection_id).first<{ owner_email: string }>();
  if (!conn || !(await mailboxUse(env, site, conn.owner_email)).ok) {
    await env.DB.prepare("UPDATE gmail_imports SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'undoing'").bind("Undo stopped: the mailbox's owner isn't on the app any more.", now(), imp.id).run();
    return;
  }
  const a = await openDb(env, site);
  const actor = `formelab:import:${imp.id}`;
  const caller: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: "import", actor };
  let budget = IMPORT.undoPerTick;
  let deleted = 0;
  for (const tn of Object.keys(a.tables)) {
    // Nobody else changed it: the import is still its last writer (its own reply updates included).
    const { results } = await a.db.prepare(`SELECT id, _version FROM ${q(tableName(a.key, tn))} WHERE created_by = ?1 AND updated_by = ?1 LIMIT ?2`).bind(actor, budget).all<{ id: string; _version: number }>();
    for (const row of results) {
      budget--;
      try {
        await dbRemove(a, caller, tn, row.id, row._version);
        deleted++;
      } catch (e) {
        // Changed a moment ago, or another row still points at it: kept.
        if (!(e instanceof ApiError)) throw e;
      }
    }
    // More next tick, unless nothing more can go (rows others still point at are kept).
    if (budget <= 0 && deleted > 0) return;
  }
  let kept = 0;
  for (const tn of Object.keys(a.tables)) {
    kept += (await a.db.prepare(`SELECT COUNT(*) AS n FROM ${q(tableName(a.key, tn))} WHERE created_by = ?`).bind(actor).first<{ n: number }>())?.n ?? 0;
  }
  return finish(kept);
}

/** For whoami and the app page: a running import's progress, without content. */
export async function importProgress(env: Env, connectionId: string, siteId: string) {
  return env.DB.prepare(`SELECT id, mode, status, listed, done_threads, added, updated FROM gmail_imports WHERE connection_id = ? AND site_id = ? AND status IN ('listing', 'running', 'paused', 'undoing') LIMIT 1`)
    .bind(connectionId, siteId)
    .first();
}

/**
 * What the import form needs to know about an app: whether an import can do anything (an automation
 * on email that saves to a table or runs an action), and senders to suggest, taken from the
 * automations' plain-domain "from" patterns like zillow\\.com and whole-label patterns like ^Lead$.
 */
export function importHints(automations: Automations) {
  const senders = [
    ...new Set(
      Object.values(automations)
        .filter((x) => x.on === "gmail.message" && typeof x.match?.from === "string")
        .flatMap((x) => (x.match!.from as string).split("|"))
        .map((p) => p.replace(/\\\./g, ".").replace(/^[\^(]+|[$)]+$/g, "").toLowerCase())
        .filter((d) => /^(?:[a-z0-9._%+-]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(d)),
    ),
  ].slice(0, 20);
  for (const x of Object.values(automations)) {
    const l = x.on === "gmail.message" ? /^\^([\p{L}\p{N}][\p{L}\p{N} \/_-]*)\$$/u.exec(x.match?.labels ?? "")?.[1] : undefined;
    if (l && senders.length < 20) senders.push(`label:${l.replace(/ /g, "-")}`);
  }
  const importable = Object.values(automations).some((x) => (x.on === "gmail.message" || x.on === "gmail.reply") && ((x.save && isTableSave(x.save)) || x.action));
  return { senders, importable };
}

// ---------------------------------------------------------------------------
// Wording, shared by the Gmail page and the Gmail page an app's people use (plain text, unescaped)
// ---------------------------------------------------------------------------

type Listed = Awaited<ReturnType<typeof listImports>>["imports"][number];

export const IMPORT_STATUS: Record<string, string> = { listing: "Finding emails", running: "Working", paused: "Paused", done: "Done", cancelled: "Cancelled", failed: "Failed", undone: "Undone", undoing: "Undoing" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A check or import in words: its name, one line of where it's at, what each automation did, and notes. */
export function describeImport(x: Listed) {
  const dry = x.mode === "dry_run";
  const r = x.report;
  const perAutomation = Object.entries(r.automations).map(
    ([name, v]) =>
      `${name}: ${plural(v.matched, "email")} matched${v.ran && !v.added && !v.updated ? "" : `, ${v.added} ${dry ? "would be added" : "added"}, ${v.updated} ${dry ? "would be updated" : "updated"}`}${v.ran ? `, ${plural(v.ran, "action")} ${dry ? "would run" : "ran"}` : ""}${v.refused ? `, ${v.refused} refused` : ""}`,
  );
  const dropped = r.dropped.email + r.dropped.notify + r.dropped.schedule;
  const usable = usableThreads(x.listed, r);
  const notes = [
    dropped ? `${plural(dropped, "email, notification or job", "emails, notifications and jobs")} left out: an import only saves, nothing goes out.` : "",
    r.optouts ? `${plural(r.optouts, "person", "people")} who asked to stop ${dry ? "would get" : "got"} an opt-out.` : "",
    r.alreadyHandled ? `${plural(r.alreadyHandled, "thread")} the app already handled ${dry ? "would be" : "were"} skipped.` : "",
    r.noMatch ? `${plural(r.noMatch, "thread")} ${r.noMatch === 1 ? "matches" : "match"} no automation: nothing ${dry ? "would be" : "was"} saved from ${r.noMatch === 1 ? "it" : "them"}.` : "",
    r.capped ? `Stopped at ${IMPORT.maxThreads} threads. Start from a later date to get the rest.` : "",
    x.status === "undone" && r.kept ? `${plural(r.kept, "record")} kept: someone changed ${r.kept === 1 ? "it" : "them"} after the import.` : "",
    x.error ?? "",
  ].filter(Boolean);
  return {
    dry,
    name: `${dry ? "Check" : "Import"} for ${x.app} from ${x.account}`,
    status: IMPORT_STATUS[x.status] ?? x.status,
    where: `${isoDay(x.after)} to ${isoDay(x.before)}, from ${x.senders.join(", ")}.${x.listed ? ` ${x.done} of ${plural(x.listed, "thread")}.` : ""}`,
    startLabel: `Import ${plural(usable, "thread")}`,
    perAutomation,
    notes,
    samples: x.samples.map((s) => Object.entries(s as Record<string, unknown>).map(([k, v]) => [k, String(v) || "(empty)"] as [string, string])),
    canPause: ["listing", "running"].includes(x.status),
    canResume: x.status === "paused",
    canCancel: ["listing", "running", "paused"].includes(x.status),
    canUndo: !dry && ["done", "cancelled", "failed"].includes(x.status),
  };
}

/** Whether a mailbox has a check or import going (then no new one can start). */
export const importGoing = (imports: Listed[], connectionAccount: string) => imports.some((x) => x.account === connectionAccount && ["listing", "running", "paused", "undoing"].includes(x.status));
