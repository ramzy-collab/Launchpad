// Background automations (docs/specs/2026-12-03-background-automation.md): a cron tick every minute
// polls each eligible Gmail mailbox (history cursor), records one run per new message and app, runs
// the app's first matching automation (extract, save, reply, notify), and drives the outbox state
// machine. All state is in D1: runs retry with backoff and end "dead" after 3 attempts (the dead
// letters), so no queue is needed at this scale. Email content is never logged or stored by the
// platform, except a reply's own body in the outbox (purged 30 days after it settles).
import { aiMailOffered, mailAiChoices } from "./gmailai";
import { type ActionStep, assigneeField, GMAIL_KEY_PREFIX, INTO_CONVERSATION, type Automation, type Automations, automationsHash, isTableSave, render, renderValue, type TableSave, usesLabels } from "./automationspec";
import { audit } from "./audit";
import type { Env, User } from "./env";
import { now } from "./env";
import { ApiError, err } from "./errors";
import { flagOnForOwner } from "./flags";
import { sendEmail } from "./email";
import {
  buildRaw,
  isPlainAddress,
  canSend,
  type ConnRow,
  currentHistoryId,
  findSent,
  getMessage,
  labelNames,
  gmailPagePath,
  GmailError,
  gmailConfigured,
  listMailboxes,
  type Mail,
  mailboxUse,
  messagesSince,
  type Box,
  recover,
  sendRaw,
  sentMessageId,
  type Session,
  KEPT_THREADS_MS,
  threadHeaders,
  approvalHash,
  siteAutomations,
  withLabels,
} from "./gmail";
import { aiOrigin, appOrigin, siteOrigin } from "./hosts";
import { kvGet, kvSet, kvUpdate } from "./kv";
import { insert as dbInsert, openDb, select as dbSelect, update as dbUpdate, type AppDb, type Caller } from "./appdata/db";
import { fromText } from "./appdata/schema";
import { runAction, type Dropped } from "./appdata/actions";
import { addOptOut, asksToStop, optedOut } from "./appdata/sending";
import { importHints, importProgress, runImports } from "./gmailimport";
import { sendNotification } from "./push";
import { bumpCounter, bumpToday } from "./secrets";
import { checkWrite, type Rules, type Who } from "./rules";
import { getSiteById, rulesOfSite, type SiteRow } from "./sites";
import { escapeHtml, isEmail, normEmail, randomId } from "./util";

const MIN = 60_000;
const DAY = 86_400_000;
const LEASE_MS = 50_000;
const CONNECTIONS_PER_TICK = 25;
const CONCURRENCY = 5;
const RUNS_PER_TICK = 20;
const SENDS_PER_TICK = 10;
const ATTEMPTS = 3;
const PAUSE_AFTER_FAILURES = 10;
const APPEND_MAX = 100;
const RECOVERY_WINDOW = 3 * DAY;
/** How long finished runs are kept, and with them the memory of which emails were handled. */
const RUNS_KEPT = 30 * DAY;
const UNCERTAIN_CHECK_AFTER = 5 * MIN;
const UNCERTAIN_REVIEW_AFTER = 30 * MIN;
export const CAPS = {
  runsPerMonth: 10_000,
  inboundPerMonth: 30_000,
  sendsPerMailboxDay: 100,
  sendsPerRecipientDay: 3,
  /** Emails a person sends by hand (formelab.gmail.send) to one address a day (decision M4). */
  manualPerRecipientDay: 20,
  platformRunsPerDay: 20_000,
  platformSendsPerHour: 200,
};

const month = () => new Date(now()).toISOString().slice(0, 7);
const monthEnd = () => {
  const d = new Date(now());
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 1);
};

async function usage(env: Env, owner: string, siteId: string, u: { runs?: number; failed?: number; emails?: number; calls?: number }) {
  await env.DB.prepare(
    `INSERT INTO usage_daily (day, owner_email, site_id, runs, failed, emails, gmail_calls) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(day, owner_email, site_id) DO UPDATE SET runs = runs + ?4, failed = failed + ?5, emails = emails + ?6, gmail_calls = gmail_calls + ?7`,
  )
    .bind(new Date(now()).toISOString().slice(0, 10), owner, siteId, u.runs ?? 0, u.failed ?? 0, u.emails ?? 0, u.calls ?? 0)
    .run();
}

const errorText = (e: unknown) =>
  e instanceof GmailError ? `Gmail answered ${e.status || "nothing"} (${e.reason})` : e instanceof ApiError ? e.message.slice(0, 200) : "Something went wrong";

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

/** The cron handler (staging: every minute). Each mailbox is leased, so overlapping ticks never share one. */
export async function runScheduled(env: Env): Promise<void> {
  if (!gmailConfigured(env)) return;
  const at = now();
  const { results } = await env.DB.prepare(
    `SELECT c.* FROM connections c
      WHERE c.provider = 'gmail' AND c.status = 'active'
        AND (c.lease_until IS NULL OR c.lease_until < ?1) AND (c.backoff_until IS NULL OR c.backoff_until < ?1)
        AND (EXISTS (SELECT 1 FROM connection_grants g WHERE g.connection_id = c.id AND g.can_read = 1 AND g.background = 1)
             OR EXISTS (SELECT 1 FROM outbox o WHERE o.connection_id = c.id AND o.status IN ('pending', 'sending', 'uncertain')))
      ORDER BY c.last_poll_at IS NOT NULL, c.last_poll_at LIMIT ?2`,
  )
    .bind(at, CONNECTIONS_PER_TICK)
    .all<ConnRow>();
  for (let i = 0; i < results.length; i += CONCURRENCY) await Promise.all(results.slice(i, i + CONCURRENCY).map((c) => tickConnection(env, c)));
  if (at % (60 * MIN) < MIN) await housekeeping(env);
}

async function tickConnection(env: Env, conn: ConnRow) {
  const claimed = await env.DB.prepare("UPDATE connections SET lease_until = ?1 WHERE id = ?2 AND (lease_until IS NULL OR lease_until < ?3)")
    .bind(now() + LEASE_MS, conn.id, now())
    .run();
  if (!claimed.meta.changes) return;
  const s: Session = { env, conn, token: null, calls: 0 };
  try {
    if (!(await gmailOnFor(env, conn))) return;
    await poll(s);
    await processRuns(s);
    await processOutbox(s);
    // Past mail last, so live mail always goes first (Gmail import spec, section 7).
    await runImports(s);
    await env.DB.prepare("UPDATE connections SET failures = 0, backoff_until = NULL, last_error = NULL, last_poll_at = ? WHERE id = ?").bind(now(), conn.id).run();
  } catch (e) {
    console.warn("gmail tick failed", e instanceof GmailError ? e.status : "error");
    const failures = conn.failures + 1;
    const wait = e instanceof GmailError && e.rateLimited ? 15 * MIN : Math.min(2 ** failures, 60) * MIN;
    await env.DB.prepare("UPDATE connections SET failures = ?, backoff_until = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .bind(failures, now() + wait, errorText(e), now(), conn.id)
      .run();
    if (conn.status === "needs_reconnect") await tellReconnect(env, conn);
  } finally {
    await env.DB.prepare("UPDATE connections SET lease_until = NULL WHERE id = ?").bind(conn.id).run();
    if (s.calls) await usage(env, conn.owner_email, "", { calls: s.calls });
  }
}

/** The apps this mailbox is granted to, owned by someone else (the person brought it to them as a member). */
const memberApps = async (env: Env, conn: ConnRow) =>
  (
    await env.DB.prepare("SELECT s.* FROM connection_grants g JOIN sites s ON s.id = g.site_id WHERE g.connection_id = ? AND s.owner_email != ?")
      .bind(conn.id, conn.owner_email)
      .all<SiteRow>()
  ).results;

/** Gmail is on for a mailbox when it's on for its owner, or for the owner of an app they brought it to. */
async function gmailOnFor(env: Env, conn: ConnRow) {
  if (await flagOnForOwner(env, "gmail", conn.owner_email)) return true;
  for (const site of await memberApps(env, conn)) if (await flagOnForOwner(env, "gmail", site.owner_email)) return true;
  return false;
}

/** Once, when Google stops accepting the saved sign-in: the person hears by email, pointed to where they reconnect. */
async function tellReconnect(env: Env, conn: ConnRow) {
  await audit(env, conn.owner_email, "gmail_needs_reconnect", null, { account: conn.account_email });
  // Someone who uses Formelab only through apps reconnects in the app; everyone else on their Gmail page.
  const person = await env.DB.prepare("SELECT status FROM users WHERE email = ?").bind(conn.owner_email).first<{ status: string }>();
  const app = person?.status === "app_user" ? (await memberApps(env, conn))[0] : undefined;
  const url = app ? `${aiOrigin(env)}${gmailPagePath(app.host_label)}` : `${appOrigin(env)}/connected/gmail`;
  const where = app ? escapeHtml(app.title || app.mount_path) : "Formelab";
  await sendEmail(env, {
    to: conn.owner_email,
    subject: `Reconnect your Gmail in ${app ? app.title || app.mount_path : "Formelab"}`,
    text: `Google no longer accepts ${app ? app.title || app.mount_path : "Formelab"}'s access to ${conn.account_email}, so its automations are paused. Reconnect it here: ${url}`,
    html: `<p>Google no longer accepts ${where}'s access to <b>${escapeHtml(conn.account_email)}</b>, so its automations are paused.</p><p><a href="${url}">Reconnect it</a></p>`,
  });
}

// ---------------------------------------------------------------------------
// Polling: new messages → runs
// ---------------------------------------------------------------------------

interface Grant {
  site_id: string;
  can_read: number;
  can_send: number;
  background: number;
  approved_hash: string | null;
  created_at: number;
}

const automationsOf = siteAutomations;

/** The RFC Message-IDs in a header (Message-ID, In-Reply-To, References), as <id> tokens. */
const rfcIds = (v: string | null | undefined): string[] => (v ?? "").match(/<[^<>\s]{1,250}>/g) ?? [];

/** Links an email the app handled or sent to its conversation, so replies to it reach any of the app's mailboxes (spec 4.3). */
/** The email addresses in header text (From, To, Cc, Reply-To), lowercase. */
const addressesIn = (...v: (string | null | undefined)[]): string[] => [...new Set(v.join(" ").toLowerCase().match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? [])];

/** `participants`: the addresses the email was from or to. Only they can reply into its conversation from another thread. */
async function linkRfc(env: Env, siteId: string, messageId: string | null | undefined, connectionId: string, threadId: string | null, conversation: string | null, participants: string[]) {
  const id = rfcIds(messageId)[0];
  if (id)
    await env.DB.prepare("INSERT OR IGNORE INTO gmail_rfc_ids (site_id, rfc_id, connection_id, thread_id, conversation, participants, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(siteId, id, connectionId, threadId, conversation, JSON.stringify(participants.slice(0, 20)), now())
      .run();
}

/**
 * The newest conversation an email answers, found by exact Message-ID (In-Reply-To, then References), or null.
 * `inThread` (a reply in a thread this mailbox handled) also finds one through that thread, for replies without headers.
 */
type Link = { conversation: string | null; participants: string[]; rejected?: true };
/**
 * The conversation an email answers. `rejected`: it answers one the app knows, but isn't from that conversation's
 * people, or Google couldn't verify its sender. Headers can be copied by anyone who saw a Message-ID.
 */
async function linkedConversation(env: Env, siteId: string, mail: Pick<Mail, "inReplyTo" | "references" | "threadId" | "fromEmail" | "senderVerified">, inThread: string | null): Promise<Link | null> {
  const ids = [...new Set([...rfcIds(mail.inReplyTo), ...rfcIds(mail.references).slice(-20)])];
  const rows = (r: { results: { conversation: string | null; participants: string }[] }) => r.results.map((x) => ({ conversation: x.conversation, participants: JSON.parse(x.participants) as string[] }));
  const byId = ids.length
    ? rows(await env.DB.prepare(`SELECT conversation, participants FROM gmail_rfc_ids WHERE site_id = ? AND rfc_id IN (${ids.map(() => "?").join(", ")}) ORDER BY created_at DESC`).bind(siteId, ...ids).all())
    : [];
  // Gmail already put it in a thread this mailbox handled: that thread's conversation, for its people too.
  const inT = inThread
    ? rows(await env.DB.prepare("SELECT conversation, participants FROM gmail_rfc_ids WHERE site_id = ? AND connection_id = ? AND thread_id = ? AND conversation IS NOT NULL ORDER BY created_at DESC LIMIT 20").bind(siteId, inThread, mail.threadId).all())
    : [];
  const known = [...byId, ...inT].some((r) => r.conversation);
  const from = normEmail(mail.fromEmail);
  const mine = (l: typeof byId) => (mail.senderVerified ? l.find((r) => r.participants.includes(from)) : undefined);
  const hit = mine(byId.filter((r) => r.conversation)) ?? mine(inT) ?? mine(byId);
  // A row of the email itself without a conversation doesn't let anyone past one the app knows.
  if (hit && (hit.conversation || !known)) return hit;
  return known ? { conversation: null, participants: [], rejected: true } : null;
}

/**
 * The conversation of a thread the app handled, for an email the mailbox sent in it; null if the app hasn't the thread.
 * Writing to someone new doesn't make them one of its people: reply-all can carry an address a stranger added.
 */
async function sentConversation(env: Env, siteId: string, connectionId: string, mail: Pick<Mail, "threadId">): Promise<Link | null> {
  if (!(await env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(siteId, connectionId, mail.threadId).first())) return null;
  const row = await env.DB.prepare("SELECT conversation, participants FROM gmail_rfc_ids WHERE site_id = ? AND connection_id = ? AND thread_id = ? AND conversation IS NOT NULL ORDER BY created_at DESC LIMIT 1")
    .bind(siteId, connectionId, mail.threadId)
    .first<{ conversation: string; participants: string }>();
  const people = row ? (JSON.parse(row.participants) as string[]) : [];
  return { conversation: row?.conversation ?? null, participants: people };
}

/** The person's mailbox this app may send from in the background (granted, approved, usable), for assignee replies (spec 4.4). */
async function assigneeMailbox(env: Env, site: SiteRow, email: string): Promise<{ conn: ConnRow; grant: Grant } | null> {
  const { results } = await env.DB.prepare(
    `SELECT c.*, g.site_id, g.can_read, g.can_send, g.background, g.approved_hash, g.created_at AS grant_created_at FROM connections c
       JOIN connection_grants g ON g.connection_id = c.id
     WHERE c.owner_email = ? AND g.site_id = ? AND g.can_send = 1 AND g.background = 1 AND c.status = 'active' ORDER BY g.created_at`,
  )
    .bind(email, site.id)
    .all<ConnRow & Omit<Grant, "created_at"> & { grant_created_at: number }>();
  if (!results.length || !(await mailboxUse(env, site, email)).ok) return null;
  for (const r of results) {
    const grant: Grant = { site_id: r.site_id, can_read: r.can_read, can_send: r.can_send, background: r.background, approved_hash: r.approved_hash, created_at: r.grant_created_at };
    if (canSend(r) && (await approved(env, site, grant))) return { conn: r, grant };
  }
  return null;
}
/** Whether the app's automations (and sending actions) are still the ones the owner approved for this mailbox. */
const approved = async (env: Env, site: SiteRow, g: Pick<Grant, "approved_hash">) => g.approved_hash === (await approvalHash(env, site));

const sends = (a: Automations) => Object.values(a).some((x) => x.on === "gmail.sent");

/** Whether the app has this thread, or is about to: its first email may still be waiting to run. */
async function handles(env: Env, siteId: string, connectionId: string, threadId: string) {
  return !!(await env.DB.prepare(
    `SELECT 1 FROM gmail_threads WHERE site_id = ?1 AND connection_id = ?2 AND thread_id = ?3
     UNION ALL SELECT 1 FROM automation_runs WHERE site_id = ?1 AND connection_id = ?2 AND thread_id = ?3 AND status IN ('pending', 'running', 'failed') LIMIT 1`,
  )
    .bind(siteId, connectionId, threadId)
    .first());
}

const newer = (a: string, b: string | null) => b === null || BigInt(a) > BigInt(b);

async function poll(s: Session) {
  const { env, conn } = s;
  if (!conn.history_id) {
    // A new mailbox (or newly polled): start at its current point. Nothing already there is handled.
    const start = await currentHistoryId(s);
    await env.DB.prepare("UPDATE connections SET history_id = ? WHERE id = ? AND history_id IS NULL").bind(start, conn.id).run();
    conn.history_id = start;
    return;
  }
  const { results: grants } = await env.DB.prepare("SELECT * FROM connection_grants WHERE connection_id = ? AND can_read = 1 AND background = 1").bind(conn.id).all<Grant>();
  const sites: { site: SiteRow; automations: Automations }[] = [];
  for (const g of grants) {
    const site = await getSiteById(env, g.site_id);
    // The person must still be allowed to use their mailbox in the app, and Gmail on for its owner.
    if (!site || !(await mailboxUse(env, site, conn.owner_email)).ok || !(await flagOnForOwner(env, "gmail", site.owner_email))) continue;
    const automations = await automationsOf(env, site);
    // Changed since the owner approved them (an editor published): nothing runs until approved again.
    if (await approved(env, site, g)) sites.push({ site, automations });
  }

  // Sent mail is read only when an approved app records it ("gmail.sent").
  const recordsSent = sites.some((x) => sends(x.automations));
  // Mail given a label is read only for the approved apps whose automations match that label.
  const byLabel = sites.filter((x) => labelPatterns(x.automations).length);
  const wantsLabel = async (ids: string[], a: Automations) => {
    const names = await labelNames(s);
    return ids.filter((id) => labelPatterns(a).some((p) => firstMatch(p, names.get(id) ?? [])));
  };
  const since = async (box: Box) => {
    try {
      return await messagesSince(s, conn.history_id!, box);
    } catch (e) {
      if (!(e instanceof GmailError && e.status === 404)) throw e;
      // Google no longer has the cursor (about a week old): a bounded look back, deduplicated below.
      const ids = box === "LABELS" ? [...new Set((await Promise.all(byLabel.map(async (x) => wantsLabel([...(await labelNames(s)).keys()], x.automations)))).flat())] : [];
      const back = await recover(s, Math.max(conn.last_poll_at ?? conn.created_at, now() - RECOVERY_WINDOW), box, ids);
      await audit(env, conn.owner_email, "gmail_recovered", null, { account: conn.account_email, messages: back.added.length });
      return back;
    }
  };
  const inbox = await since("INBOX");
  const outgoing = recordsSent ? await since("SENT") : null;
  const labelled = byLabel.length ? await since("LABELS") : null;
  // Inbox first: an email that starts a conversation is seen before what was sent in answer to it.
  const found = {
    added: [...inbox.added.map((m) => ({ ...m, sent: false })), ...(outgoing?.added ?? []).map((m) => ({ ...m, sent: true }))],
    // The furthest point every box has been read to.
    cursor: [outgoing, labelled].reduce((c, x) => (x && newer(c, x.cursor) ? x.cursor : c), inbox.cursor),
  };

  for (const m of found.added) {
    const seen = await env.DB.prepare("INSERT OR IGNORE INTO gmail_messages (connection_id, message_id, thread_id, internal_date, created_at) VALUES (?, ?, ?, 0, ?)")
      .bind(conn.id, m.id, m.threadId, now())
      .run();
    if (!seen.meta.changes) continue; // already handled in an earlier, overlapping poll
    // Sent mail counts only for apps that record it, in conversations they already have: nothing else is read.
    const wanted = [];
    for (const x of sites) {
      if (!m.sent || (sends(x.automations) && (await handles(env, x.site.id, conn.id, m.threadId)))) wanted.push(x);
    }
    if (!wanted.length) continue;
    if ((await bumpCounter(env, `gmail-in:${conn.owner_email}:${month()}`, monthEnd())) > CAPS.inboundPerMonth) continue;
    for (const { site, automations } of wanted) {
      const reply = await env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(site.id, conn.id, m.threadId).first();
      const trigger = m.sent ? "gmail.sent" : reply ? "gmail.reply" : "gmail.message";
      // Replies in the app's own threads always get a run: they may ask to stop (opt-out, below). So does a new
      // thread once the app has conversations: the run reads its headers and may find it answers one (spec 4.3).
      if (trigger === "gmail.message" && !Object.values(automations).some((a) => a.on === trigger) && !(await env.DB.prepare("SELECT 1 FROM gmail_rfc_ids WHERE site_id = ? LIMIT 1").bind(site.id).first())) continue;
      if ((await bumpCounter(env, `gmail-runs:${conn.owner_email}:${month()}`, monthEnd())) > CAPS.runsPerMonth) continue;
      if ((await bumpToday(env, "gmail-runs:platform")) > CAPS.platformRunsPerDay) continue;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO automation_runs (id, site_id, connection_id, message_id, thread_id, trigger, status, next_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7, ?7)`,
      )
        .bind(randomId("run_"), site.id, conn.id, m.id, m.threadId, trigger, now())
        .run();
    }
  }
  // A label can come long after the email. The email is looked at (again) only if no automation has handled it, so
  // changing labels never saves one twice. Gmail's ids rise with time: a labelled thread runs oldest email first.
  const late = (labelled?.added ?? []).sort((a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  for (const [i, m] of late.entries()) {
    for (const { site, automations } of byLabel) {
      if (!(await wantsLabel(m.labelIds ?? [], automations)).length) continue;
      const run = await env.DB.prepare("SELECT status FROM automation_runs WHERE connection_id = ? AND message_id = ? AND site_id = ?").bind(conn.id, m.id, site.id).first<{ status: string }>();
      if (run && run.status !== "skipped") continue;
      if ((await bumpCounter(env, `gmail-runs:${conn.owner_email}:${month()}`, monthEnd())) > CAPS.runsPerMonth) continue;
      if ((await bumpToday(env, "gmail-runs:platform")) > CAPS.platformRunsPerDay) continue;
      await env.DB.prepare(
        `INSERT INTO automation_runs (id, site_id, connection_id, message_id, thread_id, trigger, status, progress, next_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'gmail.message', 'pending', '{"labelled":true}', ?6, ?7, ?7)
         ON CONFLICT(connection_id, message_id, site_id) DO UPDATE SET status = 'pending', progress = excluded.progress, attempts = 0, error = NULL, next_at = excluded.next_at, created_at = excluded.created_at, updated_at = excluded.updated_at
           WHERE automation_runs.status = 'skipped'`,
      )
        .bind(randomId("run_"), site.id, conn.id, m.id, m.threadId, now() - late.length + i, now())
        .run();
    }
  }
  // The cursor only moves forward, and only from the value this tick read (compare and set).
  if (newer(found.cursor, conn.history_id)) {
    await env.DB.prepare("UPDATE connections SET history_id = ? WHERE id = ? AND history_id = ?").bind(found.cursor, conn.id, conn.history_id).run();
    conn.history_id = found.cursor;
  }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

interface RunRow {
  id: string;
  site_id: string;
  connection_id: string;
  message_id: string;
  thread_id: string;
  trigger: string;
  status: string;
  progress: string;
  attempts: number;
}

const fieldsOf = (m: Mail, mailbox: string) => ({ from: m.from, reply_to: m.replyTo, reply_to_email: m.replyToAddress, reply_to_name: m.replyToName, to: m.to, subject: m.subject, body: m.body, labels: m.labels, mailbox });

/** A pattern's match in a field, or in the first label it matches. */
const firstMatch = (p: string, v: string | string[]) => [v].flat().map((x) => new RegExp(p, "i").exec(x)).find((r) => r) ?? null;

const labelPatterns = (a: Automations) => Object.values(a).flatMap((x) => x.match?.labels ?? []);

export function matches(a: Automation, m: Mail, mailbox: string): boolean {
  const fields = fieldsOf(m, mailbox);
  const hit = ([f, p]: [string, string]) => !!firstMatch(p, fields[f as keyof typeof fields]);
  return Object.entries(a.match ?? {}).every(hit) && !Object.entries(a.unless ?? {}).some(hit);
}

export function varsOf(a: Automation, m: Mail, mailbox: string, mailboxUser: string): Record<string, unknown> {
  const fields = fieldsOf(m, mailbox);
  const vars: Record<string, unknown> = {
    mailbox,
    mailbox_user: mailboxUser,
    message: {
      id: m.id,
      thread_id: m.threadId,
      message_id: m.messageId,
      in_reply_to: m.inReplyTo,
      references: m.references,
      from: m.from,
      from_email: m.fromEmail,
      from_name: m.fromName,
      reply_to: m.replyToEmail,
      reply_to_email: m.replyToAddress,
      reply_to_name: m.replyToName,
      labels: m.labels.join(", "),
      to: m.to,
      cc: m.cc,
      subject: m.subject,
      date: m.date,
      internal_date: m.internalDate,
      snippet: m.snippet,
      body: m.body,
    },
  };
  for (const [k, x] of Object.entries(a.extract ?? {})) {
    const r = firstMatch(x.pattern, fields[x.in]);
    vars[k] = r ? (r.slice(1).find((g) => g !== undefined) ?? "").trim() : "";
  }
  return vars;
}

async function processRuns(s: Session) {
  const { env, conn } = s;
  const at = now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM automation_runs WHERE connection_id = ?1
       AND ((status IN ('pending', 'failed') AND next_at <= ?2) OR (status = 'running' AND lease_until < ?2))
     ORDER BY next_at, rowid LIMIT ?3`,
  )
    .bind(conn.id, at, RUNS_PER_TICK)
    .all<RunRow>();
  for (const run of results) {
    const claimed = await env.DB.prepare("UPDATE automation_runs SET status = 'running', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = ?")
      .bind(now() + LEASE_MS, now(), run.id, run.status)
      .run();
    if (!claimed.meta.changes) continue;
    run.attempts++;
    if (run.attempts > ATTEMPTS) {
      // Earlier attempts never finished (the tick was stopped, for example by a slow pattern): give up.
      await env.DB.prepare("UPDATE automation_runs SET status = 'dead', error = 'Stopped before finishing, 3 times', lease_until = NULL, updated_at = ? WHERE id = ?").bind(now(), run.id).run();
      await usage(env, conn.owner_email, run.site_id, { failed: 1 });
      continue;
    }
    try {
      const outcome = await execute(s, run);
      await env.DB.prepare("UPDATE automation_runs SET status = ?, automation = ?, error = ?, lease_until = NULL, updated_at = ? WHERE id = ?")
        .bind(outcome.status, outcome.automation ?? null, outcome.note ?? null, now(), run.id)
        .run();
      if (outcome.status === "done") {
        await env.DB.prepare("UPDATE automation_settings SET failures = 0 WHERE site_id = ? AND name = ?").bind(run.site_id, outcome.automation).run();
        await usage(env, conn.owner_email, run.site_id, { runs: 1 });
      }
    } catch (e) {
      if (e instanceof GmailError && (e.status === 401 || e.rateLimited || e.status === 0)) {
        // Not the run's fault: put it back untouched and stop this mailbox's tick.
        await env.DB.prepare("UPDATE automation_runs SET status = 'pending', attempts = attempts - 1, lease_until = NULL WHERE id = ?").bind(run.id).run();
        throw e;
      }
      // The app's data can't take the record (full, or the value too large): retrying can't help.
      const permanent = e instanceof ApiError && PERMANENT_SAVE_ERRORS.includes(e.code);
      const dead = permanent || run.attempts >= ATTEMPTS;
      await env.DB.prepare("UPDATE automation_runs SET status = ?, error = ?, next_at = ?, lease_until = NULL, updated_at = ? WHERE id = ?")
        .bind(dead ? "dead" : "failed", errorText(e), now() + 2 ** run.attempts * MIN, now(), run.id)
        .run();
      await usage(env, conn.owner_email, run.site_id, { failed: 1 });
      // The automation is recorded in progress as the run starts; `run` holds the row as it was before.
      const fresh = await env.DB.prepare("SELECT progress FROM automation_runs WHERE id = ?").bind(run.id).first<{ progress: string }>();
      const name = JSON.parse(fresh?.progress ?? run.progress).automation as string | undefined;
      if (permanent) await tellOwner(env, run.site_id, "save_failed", name ?? null, errorText(e));
      if (dead && name) await countFailure(env, run.site_id, name);
    }
  }
}

/** Errors from saving a record that mean the app's data can't take it (src/kv.ts), so a retry would fail the same way. */
const PERMANENT_SAVE_ERRORS = ["too_many_keys", "value_too_large", "table_save_refused", "action_refused"];

/**
 * An automation's action step: the action runs as the "system" role, inputs filled from the email
 * (as text, then turned into each input's type). An action whose precondition isn't met (the lead
 * already exists, say) is a normal outcome, not a failure. Anything else it refuses fails the run.
 */
/** Who an automation step writes as: the automation (live mail), or an import (Gmail import spec, section 4). */
export interface StepMode {
  via?: "automation" | "import";
  actor?: string;
  /** Check only (an import's dry run): nothing is written. */
  dry?: boolean;
  /** For mail the mailbox sent: the action's email, notify and schedule steps are left out. */
  recordOnly?: boolean;
}

export type ActionStepOutcome = { ran: boolean; message?: string; dropped?: Dropped };

export async function runActionStep(env: Env, site: SiteRow, automation: string, step: ActionStep, vars: Record<string, unknown>, mode: StepMode = {}): Promise<ActionStepOutcome> {
  const refused = (message: string) => err(400, "action_refused", message, "Fix the automation or the action in formelab.json.");
  const rules = await rulesOfSite(env, site);
  if (!rules || "everyone" in rules) throw refused("The app's access rules have no actions.");
  const def = rules.actions?.[step.name];
  if (!def || !Object.hasOwn(rules.actions!, step.name)) throw refused(`The app has no action called ${step.name}.`);
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step.input ?? {})) {
    const f = def.input?.[k];
    if (!f) throw refused(`${step.name} has no input called ${k}.`);
    try {
      input[k] = fromText(f, typeof v === "string" ? render(v, vars) : v);
    } catch (e) {
      throw refused(`${step.name}, input ${k}: ${e instanceof Error ? e.message : "not a valid value"}.`);
    }
  }
  try {
    const a = await openDb(env, site, rules);
    const caller: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: mode.via ?? "automation", actor: mode.actor ?? `formelab:automation:${automation}` };
    const out = await runAction({ env, site, logic: rules, a, caller }, step.name, input, { dryRun: mode.dry, recordOnly: mode.recordOnly });
    return { ran: true, dropped: out.dropped };
  } catch (e) {
    if (e instanceof ApiError && e.code === "precondition_failed") return { ran: false, message: e.message };
    if (e instanceof ApiError && e.status < 500) throw refused(e.message);
    throw e;
  }
}

/**
 * An automation's save into an App Data table, as the platform: it may fill columns marked
 * "source": "gmail", and created_by names the automation. With upsert_on, the row holding the same
 * value is updated (only the columns given), else a row is added. A save the table refuses (a value
 * that doesn't fit, a full app, no tables) fails the run at once and tells the owner.
 */
export async function saveToTable(env: Env, site: SiteRow, automation: string, save: TableSave, vars: Record<string, unknown>, mode: StepMode = {}): Promise<"added" | "updated"> {
  const refused = (message: string) => err(400, "table_save_refused", message, "Fix the automation or the table in formelab.json.");
  let db: AppDb;
  try {
    db = await openDb(env, site);
  } catch (e) {
    throw e instanceof ApiError ? refused(e.message) : e;
  }
  const t = db.tables[save.table];
  if (!t) throw refused(`The app has no table called ${save.table}.`);
  const values: Record<string, unknown> = {};
  for (const [col, v] of Object.entries(save.values)) {
    const c = t.columns[col];
    if (!c) throw refused(`${save.table} has no column called ${col}.`);
    try {
      values[col] = fromText(c, typeof v === "string" ? render(v, vars) : v);
    } catch (e) {
      throw refused(`${save.table}.${col}: ${e instanceof Error ? e.message : "not a valid value"}.`);
    }
  }
  const caller: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: mode.via ?? "automation", actor: mode.actor ?? `formelab:automation:${automation}` };
  const attempt = async (): Promise<"added" | "updated"> => {
    if (save.upsert_on && values[save.upsert_on] !== null && values[save.upsert_on] !== undefined) {
      const found = await dbSelect(db, caller, save.table, { where: { [save.upsert_on]: values[save.upsert_on] }, limit: 1, select: [] });
      const row = found.rows[0];
      if (row) {
        const rest = Object.fromEntries(Object.entries(values).filter(([k]) => k !== save.upsert_on));
        if (Object.keys(rest).length && !mode.dry) await dbUpdate(db, caller, save.table, row.id, rest);
        return "updated";
      }
    }
    if (!mode.dry) await dbInsert(db, caller, save.table, values);
    return "added";
  };
  try {
    return await attempt();
  } catch (e) {
    // Two emails in the same thread at once: the other made the row first, so update it.
    if (e instanceof ApiError && e.code === "duplicate" && save.upsert_on) return attempt().catch((e2) => Promise.reject(e2 instanceof ApiError && e2.status < 500 ? refused(e2.message) : e2));
    if (e instanceof ApiError && e.status < 500) throw refused(e.message);
    throw e;
  }
}

/**
 * Emails the app's owner that an automation stopped working: a record couldn't be saved, or it paused
 * itself. At most once a day per app and reason, so a busy mailbox can't flood them. Never email content.
 */
async function tellOwner(env: Env, siteId: string, reason: "save_failed" | "auto_paused", automation: string | null, error: string) {
  const site = await getSiteById(env, siteId);
  if (!site) return;
  await audit(env, "formelab", reason === "auto_paused" ? "automation_auto_paused" : "automation_save_failed", `${site.namespace}/${site.mount_path}`, { siteId, name: automation, error });
  if ((await bumpToday(env, `gmail-tell:${siteId}:${reason}`)) > 1) return;
  const app = site.title || site.mount_path || site.namespace;
  const url = `${appOrigin(env)}/connected/gmail`;
  const what =
    reason === "auto_paused"
      ? `The automation ${automation ?? ""} in ${app} failed 10 times in a row, so Formelab paused it. New email isn't handled until you resume it.`
      : `The automation ${automation ?? ""} in ${app} couldn't save a record from a new email: ${error.replace(/\.+$/, "")}. Emails like it aren't saved until this is fixed.`;
  await sendEmail(env, {
    to: site.owner_email,
    subject: reason === "auto_paused" ? `An automation in ${app} was paused` : `An automation in ${app} couldn't save an email`,
    text: `${what}\n\nSee its runs and resume it here: ${url}`,
    html: `<p>${escapeHtml(what)}</p><p><a href="${url}">See its runs on the Gmail page</a></p>`,
  });
}

/** After 10 dead runs in a row an automation pauses itself, so a broken one can't spin. */
async function countFailure(env: Env, siteId: string, name: string) {
  const row = await env.DB.prepare(
    `INSERT INTO automation_settings (site_id, name, failures, updated_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(site_id, name) DO UPDATE SET failures = failures + 1 RETURNING failures`,
  )
    .bind(siteId, name, now())
    .first<{ failures: number }>();
  if ((row?.failures ?? 0) >= PAUSE_AFTER_FAILURES) {
    const paused = await env.DB.prepare("UPDATE automation_settings SET paused = 1, updated_by = 'formelab' WHERE site_id = ? AND name = ? AND paused = 0").bind(siteId, name).run();
    if (paused.meta.changes) await tellOwner(env, siteId, "auto_paused", name, "");
  }
}

interface Outcome {
  status: "done" | "skipped";
  automation?: string;
  note?: string;
}

async function execute(s: Session, run: RunRow): Promise<Outcome> {
  const { env, conn } = s;
  const site = await getSiteById(env, run.site_id);
  const grant = await env.DB.prepare("SELECT * FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(conn.id, run.site_id).first<Grant>();
  if (!site || !grant?.can_read || !grant.background) return { status: "skipped", note: "The app no longer has this mailbox" };
  if (!(await mailboxUse(env, site, conn.owner_email)).ok) return { status: "skipped", note: "The mailbox's owner can no longer use it in this app" };
  let mail = await getMessage(s, run.message_id);
  // Never act on mail from before the app was given the mailbox, or on the mailbox's own messages.
  if (mail.internalDate < Math.max(grant.created_at, conn.created_at)) return { status: "skipped", note: "Arrived before the app had this mailbox" };
  const progress = JSON.parse(run.progress) as { automation?: string; done?: string[]; labelled?: boolean };
  const automations = await automationsOf(env, site);
  if (progress.labelled) {
    if (mail.labelIds.some((l) => ["SPAM", "TRASH", "DRAFT"].includes(l))) return { status: "skipped", note: "Labelled, but in Spam, Trash or Drafts" };
    const known = !!(await env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(site.id, conn.id, run.thread_id).first());
    // Its own run may have been cleared since, so an old email in a conversation the app has counts as handled.
    if (known && mail.internalDate < now() - RUNS_KEPT) return { status: "skipped", note: "Labelled, but already in a conversation this app has" };
    // What it is now, not when it was labelled: an earlier email of its thread may have started a conversation.
    run.trigger = mail.labelIds.includes("SENT") && sends(automations) ? "gmail.sent" : known ? "gmail.reply" : "gmail.message";
    await env.DB.prepare("UPDATE automation_runs SET trigger = ? WHERE id = ?").bind(run.trigger, run.id).run();
  }
  const sent = run.trigger === "gmail.sent";
  if (!sent && (mail.fromEmail === conn.account_email || mail.labelIds.includes("SENT"))) return { status: "skipped", note: "Sent from this mailbox" };
  if (sent && !mail.labelIds.includes("SENT")) return { status: "skipped", note: "Not sent from this mailbox" };

  // An email in a thread new to this mailbox that answers one the app handled or sent, whatever mailbox that was,
  // is a reply in that conversation (exact Message-ID only, spec 4.3).
  // What the mailbox sent belongs to its thread's conversation, with everyone it went to.
  const found = sent ? await sentConversation(env, site.id, conn.id, mail) : await linkedConversation(env, site.id, mail, run.trigger === "gmail.reply" ? conn.id : null);
  if (sent && !found) return { status: "skipped", note: "Not in a conversation this app has" };
  // From anyone else, it gets no conversation (no {{conversation}}, no record, no assignee): a new email, or in a
  // handled thread a plain reply as before phase 3, and its Reply-To isn't followed.
  const linked = found?.rejected ? null : found;
  if (run.trigger === "gmail.message" && linked) {
    run.trigger = "gmail.reply";
    await env.DB.prepare("UPDATE automation_runs SET trigger = 'gmail.reply' WHERE id = ?").bind(run.id).run();
  }

  // A reply asking to stop puts the sender on the app's opt-out list (scheduled jobs spec, decision 6).
  if (run.trigger === "gmail.reply" && isEmail(mail.fromEmail) && asksToStop(`${mail.subject}\n${mail.body}`)) {
    await addOptOut(env, site.id, mail.fromEmail, "Replied asking to stop", "formelab:reply");
  }
  if (!(await approved(env, site, grant))) return { status: "skipped", note: "The app's automations changed. Approve them again on the Gmail page" };
  if (usesLabels(automations)) mail = await withLabels(s, mail);
  const { results: settings } = await env.DB.prepare("SELECT name, mode, paused FROM automation_settings WHERE site_id = ?").bind(site.id).all<{ name: string; mode: string; paused: number }>();
  const setting = (n: string) => settings.find((x) => x.name === n);
  const name =
    progress.automation && automations[progress.automation]
      ? progress.automation
      : Object.keys(automations).find((n) => automations[n]!.on === run.trigger && !setting(n)?.paused && matches(automations[n]!, mail, conn.account_email));
  if (!name) {
    const paused = Object.keys(automations).find((n) => automations[n]!.on === run.trigger && setting(n)?.paused && matches(automations[n]!, mail, conn.account_email));
    // Any email that arrives counts (Google's own security alerts included), so say which mailbox it was.
    const what = sent ? "an email you sent (gmail.sent)" : run.trigger === "gmail.reply" ? "a reply in a thread the app already handled (gmail.reply)" : "a new email (gmail.message)";
    return { status: "skipped", note: paused ? `${paused} is paused` : `No automation matched: it was ${what} in ${conn.account_email}` };
  }
  const a = automations[name]!;
  const done = new Set(progress.done ?? []);
  const step = async (key: string, fn: () => Promise<void>) => {
    if (done.has(key)) return;
    await fn();
    done.add(key);
    await env.DB.prepare("UPDATE automation_runs SET progress = ? WHERE id = ?").bind(JSON.stringify({ automation: name, done: [...done] }), run.id).run();
  };
  await env.DB.prepare("UPDATE automation_runs SET progress = ? WHERE id = ?").bind(JSON.stringify({ automation: name, done: [...done] }), run.id).run();
  const vars = varsOf(a, mail, conn.account_email, conn.owner_email);
  // {{conversation}}: the record a reply answers, else the record this automation saves (its rendered key).
  // A save into {{conversation}} uses only a real link, never anything rendered from the email.
  let conversation = linked?.conversation ?? (!sent && a.save && !isTableSave(a.save) && !INTO_CONVERSATION.test(a.save.key) ? render(a.save.key, vars).slice(0, 256) : null);
  // An unverified sender names no one into a conversation (the app's own sends record whom they went to).
  // A key the app renders (by sender, by thread) can name a conversation the app knows: it's that conversation only
  // for one of its people Google verified. Anyone else gets no conversation, record or assignee, adds no one to it and
  // has no Reply-To followed; the save itself still goes where the key says, as before phase 3.
  let guest = !!found?.rejected;
  let people = linked?.participants;
  if (!linked?.conversation && conversation) {
    const { results } = await env.DB.prepare("SELECT participants FROM gmail_rfc_ids WHERE site_id = ? AND conversation = ? ORDER BY created_at DESC LIMIT 20").bind(site.id, conversation).all<{ participants: string }>();
    if (results.length) {
      const known = [...new Set(results.flatMap((r) => JSON.parse(r.participants) as string[]))];
      if (mail.senderVerified && known.includes(normEmail(mail.fromEmail))) people = known;
      else (conversation = null), (guest = true);
    } else if (!mail.senderVerified) {
      (conversation = null), (guest = true); // fails closed: it may name a record from before phase 3
    } else if ((await env.DB.prepare("SELECT 1 FROM kv WHERE site_id = ? AND key = ?").bind(site.id, conversation).first()) && !conversation.toLowerCase().split(/[:/|,;\s]/).includes(normEmail(mail.fromEmail))) {
      // A record nobody's recorded for: only a key with the sender's own verified address as a whole part (one keyed by sender) is theirs.
      (conversation = null), (guest = true);
    }
  }
  vars.conversation = conversation ?? "";
  vars.record = {};

  if (a.action) {
    const act = a.action;
    await step("action", async () => void (await runActionStep(env, site, name, act, vars, { recordOnly: sent })));
  }
  if (a.save && isTableSave(a.save)) {
    const save = a.save;
    await step("save", async () => void (await saveToTable(env, site, name, save, vars)));
  } else if (a.save) {
    const save = a.save;
    await step("save", async () => {
      const key = INTO_CONVERSATION.test(save.key) ? (conversation ?? "") : render(save.key, vars).slice(0, 256);
      // {{conversation}} with none known (a reply in a thread from before phase 3): nothing to save into.
      if (!key.startsWith(GMAIL_KEY_PREFIX)) return;
      const fresh = save.value ? (renderValue(save.value, vars) as Record<string, unknown>) : undefined;
      const items = Object.entries(save.append ?? {}).map(([f, item]) => [f, renderValue(item, vars)] as const);
      const build = (old: unknown) => {
        let value: Record<string, unknown> = save.merge || save.append ? (old && typeof old === "object" && !Array.isArray(old) ? { ...(old as Record<string, unknown>) } : {}) : {};
        if (fresh) value = save.merge ? { ...value, ...fresh } : { ...fresh };
        for (const [f, item] of items) {
          const list = Array.isArray(value[f]) ? (value[f] as unknown[]) : [];
          value[f] = [...list, item].slice(-APPEND_MAX);
        }
        return value;
      };
      // merge and append read the stored record, so they write only if nobody changed it meanwhile (B-5).
      if (save.merge || save.append) await kvUpdate(env, site.id, key, build);
      else await kvSet(env, { siteId: site.id }, key, JSON.stringify(build(undefined)));
    });
  }
  // Later messages in this thread are replies to this app, and so is any email answering this one (spec 4.3).
  await step("thread", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO gmail_threads (site_id, connection_id, thread_id, created_at) VALUES (?, ?, ?, ?)").bind(site.id, conn.id, run.thread_id, now()).run();
    // A reply in a conversation keeps its people as they were; a first email brings its own (never its Reply-To,
    // which isn't checked: a reply goes there only when the app sends one, which records it then).
    await linkRfc(env, site.id, mail.messageId, conn.id, run.thread_id, conversation, guest || (!sent && !mail.senderVerified) ? [] : (people ?? addressesIn(mail.fromEmail, mail.to, mail.cc)));
  });
  if (a.reply) {
    const r = a.reply;
    const field = assigneeField(r.from);
    // The conversation's record as it is now (after this run's save), for {{record.<field>}}.
    if (conversation) vars.record = ((await kvGet(env, { siteId: site.id }, conversation).catch(() => null))?.value as Record<string, unknown> | undefined) ?? {};
    await step("reply", async () => {
      // In a linked conversation, a Reply-To naming someone who wasn't part of it isn't followed: the sender gets the reply.
      const replyTo = guest || (people && !people.includes(normEmail(mail.replyToEmail))) ? mail.fromEmail : mail.replyToEmail;
      const to = normEmail(r.to ? render(r.to, vars) : replyTo);
      if (!isEmail(to) || to === conn.account_email) return;
      const subject = r.subject ? render(r.subject, vars) : /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`;
      // "assignee:{{record.<field>}}": only that person's own mailbox for this app, never another one (spec 4.4).
      const sendAs = field ? normEmail(String((vars.record as Record<string, unknown> | undefined)?.[field] ?? "")) : null;
      // Asked for an assignee: their mailbox or none. The receiving mailbox only when it is theirs, never as a fallback.
      const from = !field ? { conn, grant } : sendAs === conn.owner_email ? { conn, grant } : isEmail(sendAs ?? "") ? await assigneeMailbox(env, site, sendAs!) : null;
      let status: string;
      let error: string | null = null;
      if (!from) {
        status = "needs_review";
        error = `Not sent: ${sendAs || "nobody"} has no mailbox this app may send from. It is never sent from another mailbox.`;
      } else {
        // A live automation that can't send right now still drafts the reply, and says why it wasn't sent.
        const blocked = setting(name)?.mode === "live" ? await whyNotLive(env, from.conn, from.grant, site, (await mailboxUse(env, site, from.conn.owner_email)).send) : "dry_run";
        status = blocked === null ? "pending" : "dry_run";
        error = blocked === null || blocked === "dry_run" ? null : blocked;
      }
      if (from && to === from.conn.account_email) return;
      const at = now();
      // once_per makes the reply idempotent: a retry or a second message in the thread adds nothing. Gmail thread
      // ids belong to one mailbox: from another mailbox the reply threads by its headers alone.
      const same = !from || from.conn.id === conn.id;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO outbox (id, site_id, connection_id, automation, run_id, once_key, to_email, subject, body, thread_id, in_reply_to, refs, send_id, status, created_at, updated_at, error, conversation, send_as, send_as_field, from_mailbox)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15, ?16, ?17, ?18, ?19, ?20)`,
      )
        .bind(randomId("ob_"), site.id, from?.conn.id ?? conn.id, name, run.id, `${name}:${render(r.once_per, conversation ? vars : { ...vars, conversation: `none:${mail.id}` })}`.slice(0, 300), to, subject.slice(0, 500), render(r.body, vars), same ? mail.threadId : null, mail.messageId || null, mail.references || null, randomId("fs_", 24), status, at, error, conversation, field ? sendAs : null, field, from?.conn.account_email ?? "")
        .run();
    });
  }
  if (a.notify) {
    const n = a.notify;
    await step("notify", async () => {
      await sendNotification(
        env,
        site,
        { email: conn.owner_email, manages: true, role: null, via: "api" },
        { title: render(n.title, vars).slice(0, 100), body: n.body ? render(n.body, vars).slice(0, 500) : undefined, url: n.url ? render(n.url, vars) : undefined },
        siteOrigin(env, site.host_label),
      );
    });
  }
  return { status: "done", automation: name };
}

/** Live sending is on for both the mailbox's owner and the app's owner (decision M8). */
const liveOn = async (env: Env, conn: ConnRow, site: SiteRow) =>
  (await flagOnForOwner(env, "gmail_live_send", conn.owner_email)) && (await flagOnForOwner(env, "gmail_live_send", site.owner_email));

/** Real email goes out only with live sending on, the app's send grant, the app letting this person send, and Google's send scope. */
const liveAllowed = async (env: Env, conn: ConnRow, grant: Pick<Grant, "can_send"> | null, site: SiteRow, mayUseToSend: boolean) =>
  !!grant?.can_send && mayUseToSend && canSend(conn) && (await liveOn(env, conn, site));

/** Why a live automation's reply can't go out now (shown on the email), or null when it can. */
async function whyNotLive(env: Env, conn: ConnRow, grant: Pick<Grant, "can_send"> | null, site: SiteRow, mayUseToSend: boolean): Promise<string | null> {
  if (!canSend(conn)) return "Not sent: Google hasn't allowed sending from this mailbox. Choose Allow sending.";
  if (!grant?.can_send || !mayUseToSend) return `Not sent: ${site.title || site.mount_path} isn't allowed to send from this mailbox. Choose Allow replies.`;
  if (!(await liveOn(env, conn, site))) return "Not sent: sending real emails is turned off.";
  return null;
}

// ---------------------------------------------------------------------------
// Outbox: pending → sending → sent | failed | uncertain → sent | needs_review
// ---------------------------------------------------------------------------

interface OutRow {
  id: string;
  site_id: string;
  automation: string;
  to_email: string;
  subject: string;
  body: string;
  thread_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  send_id: string;
  status: string;
  checks: number;
  /** Manual sends only: JSON {to, cc, bcc}. */
  recipients: string | null;
  /** The conversation's record key, when known. */
  conversation: string | null;
  /** Assignee replies: the person it goes out as, and the record field checked again before sending. */
  send_as: string | null;
  send_as_field: string | null;
  created_at: number;
  updated_at: number;
}

async function processOutbox(s: Session) {
  const { env, conn } = s;
  const at = now();
  // A send that never reported back may have gone out: never retried, only checked.
  await env.DB.prepare("UPDATE outbox SET status = 'uncertain', lease_until = NULL, updated_at = ?1 WHERE connection_id = ?2 AND status = 'sending' AND lease_until < ?1").bind(at, conn.id).run();
  if (!(await flagOnForOwner(env, "gmail_live_send", conn.owner_email))) {
    await env.DB.prepare("UPDATE outbox SET status = 'cancelled', error = 'Live sending is off', updated_at = ? WHERE connection_id = ? AND status = 'pending'").bind(at, conn.id).run();
  }

  const { results: pending } = await env.DB.prepare("SELECT * FROM outbox WHERE connection_id = ? AND status = 'pending' ORDER BY created_at LIMIT ?").bind(conn.id, SENDS_PER_TICK).all<OutRow>();
  for (const o of pending) await sendOne(s, o);

  const { results: unsure } = await env.DB.prepare("SELECT * FROM outbox WHERE connection_id = ? AND status = 'uncertain' AND updated_at <= ? ORDER BY updated_at LIMIT ?")
    .bind(conn.id, at - UNCERTAIN_CHECK_AFTER, SENDS_PER_TICK)
    .all<OutRow>();
  for (const o of unsure) {
    const id = await findSent(s, o.to_email, o.created_at, o.send_id);
    if (id) {
      await env.DB.prepare("UPDATE outbox SET status = 'sent', gmail_message_id = ?, checks = checks + 1, error = NULL, updated_at = ? WHERE id = ? AND status = 'uncertain'").bind(id, now(), o.id).run();
      await linkRfc(env, o.site_id, await sentMessageId(s, id).catch(() => null), conn.id, o.thread_id, o.conversation, (({ to, cc, bcc }) => [...to, ...cc, ...bcc])(recipientsOf(o)));
    } else if (now() - o.updated_at >= UNCERTAIN_REVIEW_AFTER) {
      await env.DB.prepare("UPDATE outbox SET status = 'needs_review', checks = checks + 1, error = 'Not found in Sent. Choose whether to send it.', updated_at = ? WHERE id = ? AND status = 'uncertain'")
        .bind(now(), o.id)
        .run();
    } else {
      await env.DB.prepare("UPDATE outbox SET checks = checks + 1 WHERE id = ?").bind(o.id).run();
    }
  }
}

/** The automation name of emails people send by hand (formelab.gmail.send): "@" keeps it apart from any automation's name (NAME_RE). */
export const MANUAL = "@manual";

const recipientsOf = (o: Pick<OutRow, "recipients" | "to_email">): { to: string[]; cc: string[]; bcc: string[] } => {
  const r = o.recipients ? (JSON.parse(o.recipients) as { to?: string[]; cc?: string[]; bcc?: string[] }) : {};
  return { to: r.to?.length ? r.to : [o.to_email], cc: r.cc ?? [], bcc: r.bcc ?? [] };
};

async function sendOne(s: Session, o: OutRow) {
  const { env, conn } = s;
  const grant = await env.DB.prepare("SELECT can_send FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(conn.id, o.site_id).first<Grant>();
  const setting = await env.DB.prepare("SELECT mode FROM automation_settings WHERE site_id = ? AND name = ?").bind(o.site_id, o.automation).first<{ mode: string }>();
  const fail = (status: string, error: string) =>
    env.DB.prepare("UPDATE outbox SET status = ?, error = ?, lease_until = NULL, updated_at = ? WHERE id = ?").bind(status, error, now(), o.id).run();
  const site = await getSiteById(env, o.site_id);
  const use = site ? await mailboxUse(env, site, conn.owner_email) : { ok: false, send: false };
  // A person's own email has no Send for real switch: live sending (both switches) decides alone.
  const manual = o.automation === MANUAL;
  if (!site || (!manual && setting?.mode !== "live") || !use.ok || !(await liveAllowed(env, conn, grant, site, use.send))) return fail("cancelled", "Sending isn't allowed for this app now");
  if (o.send_as_field) {
    // Assignee replies (spec 4.4): only from that person's mailbox, still granted in the background with today's
    // automations approved, and only while the conversation is still assigned to them.
    if (o.send_as !== conn.owner_email) return fail("cancelled", "Not the assigned person's mailbox");
    const full = await env.DB.prepare("SELECT * FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(conn.id, o.site_id).first<Grant>();
    if (!full?.background || !(await approved(env, site, full))) return fail("cancelled", "The assigned person's mailbox can't send for this app now");
    const rec = o.conversation ? await kvGet(env, { siteId: o.site_id }, o.conversation).catch(() => null) : null;
    const now_ = rec?.value && typeof rec.value === "object" ? normEmail(String((rec.value as Record<string, unknown>)[o.send_as_field] ?? "")) : "";
    if (now_ !== o.send_as) return fail("cancelled", "Reassigned before sending");
  }
  const r = manual ? recipientsOf(o) : { to: [o.to_email], cc: [], bcc: [] };
  const everyone = [...r.to, ...r.cc, ...r.bcc];
  // What opt-outs and caps check must be exactly the mailbox Gmail delivers to.
  if (!everyone.every(isPlainAddress)) return fail("failed", "Not a plain email address");
  for (const a of everyone) if (await optedOut(env, o.site_id, a)) return fail("cancelled", "Opted out");
  if ((await bumpToday(env, `gmail-send:${conn.id}`)) > CAPS.sendsPerMailboxDay) return fail("failed", `This mailbox sent ${CAPS.sendsPerMailboxDay} emails today`);
  const perRecipient = manual ? CAPS.manualPerRecipientDay : CAPS.sendsPerRecipientDay;
  for (const a of everyone) {
    if ((await bumpToday(env, `gmail-rcpt:${conn.id}:${manual ? "m:" : ""}${a}`)) > perRecipient) return fail("failed", `${perRecipient} emails to ${manual ? a : "this person"} today already`);
  }
  const hour = Math.floor(now() / (60 * MIN));
  if ((await bumpCounter(env, `gmail-send-hour:${hour}`, (hour + 2) * 60 * MIN)) > CAPS.platformSendsPerHour) return; // stays pending for the next hour

  const claimed = await env.DB.prepare("UPDATE outbox SET status = 'sending', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'")
    .bind(now() + LEASE_MS, now(), o.id)
    .run();
  if (!claimed.meta.changes) return;
  try {
    // An action's email into an existing thread: reply to its latest message, so it threads for the recipient too.
    if (o.thread_id && !o.in_reply_to) {
      const h = await threadHeaders(s, o.thread_id);
      o.in_reply_to = h.messageId;
      o.refs = h.references;
    }
    const raw = buildRaw({ from: conn.account_email, ...r, subject: o.subject, body: o.body, inReplyTo: o.in_reply_to, references: o.refs, sendId: o.send_id });
    const sent = await sendRaw(s, raw, o.thread_id);
    await env.DB.prepare("UPDATE outbox SET status = 'sent', gmail_message_id = ?, gmail_thread_id = ?, lease_until = NULL, error = NULL, updated_at = ? WHERE id = ?").bind(sent.id, sent.threadId ?? null, now(), o.id).run();
    // An email that started a new thread (an action's, with no thread given): replies in it are the
    // app's too, so they reach its gmail.reply automations and opt-out detection.
    if (!o.thread_id && sent.threadId) await env.DB.prepare("INSERT OR IGNORE INTO gmail_threads (site_id, connection_id, thread_id, created_at) VALUES (?, ?, ?, ?)").bind(o.site_id, conn.id, sent.threadId, now()).run();
    // Gmail replaced our Message-ID: read the real one, so a reply to it reaches any of the app's mailboxes (spec 4.3).
    await linkRfc(env, o.site_id, await sentMessageId(s, sent.id).catch(() => null), conn.id, sent.threadId ?? o.thread_id, o.conversation, everyone);
    await usage(env, conn.owner_email, o.site_id, { emails: 1 });
  } catch (e) {
    if (!(e instanceof GmailError) || e.status === 0 || e.status >= 500) {
      // No clear answer: it may have been sent. Checked against Sent later, never sent again on its own.
      await fail("uncertain", errorText(e));
    } else if (e.rateLimited || e.status === 401) {
      await fail("pending", errorText(e));
      throw e;
    } else {
      await fail("failed", errorText(e));
    }
  }
}

// ---------------------------------------------------------------------------
// Manual sends (formelab.gmail.send, spec section 4.6): always from the signed-in person's own
// mailbox for this app. There is no "from": nobody can send as anyone else, the app's owner included.
// ---------------------------------------------------------------------------

/** At most this many addresses over to, cc and bcc. */
export const MANUAL_RECIPIENTS_MAX = 10;

const addresses = (v: unknown, field: string): string[] => {
  if (v === undefined || v === null) return [];
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || !list.every((a) => typeof a === "string")) throw err(400, "bad_address", `${field} must be a list of email addresses.`, `Like ${field}: ["lead@example.com"].`);
  const out = [...new Set(list.map((a) => normEmail(a)))];
  const bad = out.find((a) => !isPlainAddress(a));
  if (bad !== undefined) throw err(400, "bad_address", `${JSON.stringify(bad.slice(0, 100))} isn't an email address.`, "Check the address and try again.");
  return out;
};

const text = (v: unknown, field: string, max: number, required = true): string => {
  if (v === undefined && !required) return "";
  if (typeof v !== "string" || (required && !v.trim())) throw err(400, "bad_request", `${field} is required.`, `Give ${field} as text.`);
  if (v.length > max) throw err(400, "bad_request", `${field} is longer than ${max} characters.`, "Make it shorter.");
  return v;
};

export interface ManualSendResult {
  id: string;
  status: string;
  mailbox: string;
  gmailMessageId: string | null;
  gmailThreadId: string | null;
  sentAt: number | null;
  error: string | null;
}

/** Sends (or, with live sending off, drafts) one email from `user`'s own mailbox granted to this app. Idempotent on `key`. */
export async function manualSend(env: Env, site: SiteRow, user: User, who: Who, rules: Rules | null, body: unknown): Promise<ManualSendResult> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const key = text(b.key, "key", 100);
  const conversation = text(b.conversation, "conversation", 256);
  if (!conversation.startsWith("gmail:")) throw err(400, "bad_request", "conversation must be a gmail: record of this app.", "Pass the key of the record an automation saved for this conversation.");
  const to = addresses(b.to, "to");
  const cc = addresses(b.cc, "cc");
  const bcc = addresses(b.bcc, "bcc");
  const count = to.length + cc.length + bcc.length;
  if (!to.length || count > MANUAL_RECIPIENTS_MAX) throw err(400, "bad_address", `Send to 1 to ${MANUAL_RECIPIENTS_MAX} addresses in all (to, cc and bcc).`, "Give at least one address in to.");
  const subject = text(b.subject, "subject", 500);
  const message = text(b.text, "text", 50_000);
  const threadIn = b.threadId === undefined ? "" : text(b.threadId, "threadId", 64);
  const where = `${site.namespace}/${site.mount_path}`;
  const deny = async (reason: string, e: ApiError) => {
    await audit(env, user.email, "gmail_denied", where, { siteId: site.id, operation: "send", reason });
    return e;
  };

  // 1. This person, in this app, with their own mailbox allowed to send.
  const use = await mailboxUse(env, site, user.email);
  if (!use.ok) throw await deny("role", err(403, "not_allowed", "You can't send email from this app.", "The app's access rules (\"mailboxes\" in formelab.json) don't list your role."));
  if (!use.send) throw await deny("no_grant", err(403, "send_not_allowed", "This app doesn't let its people send from their own mailbox.", 'Its owner can allow it with "send": true under "mailboxes" in formelab.json.'));
  const conn = await env.DB.prepare(
    `SELECT c.*, g.can_send AS granted FROM connections c JOIN connection_grants g ON g.connection_id = c.id
      WHERE c.owner_email = ? AND c.provider = 'gmail' AND g.site_id = ? AND g.can_read = 1 ORDER BY c.status = 'active' DESC, c.created_at LIMIT 1`,
  )
    .bind(user.email, site.id)
    .first<ConnRow & { granted: number }>();
  if (!conn) throw err(409, "not_connected", "Your Gmail isn't connected to this app.", "Call formelab.gmail.open() so the person can connect it.");
  if (conn.status !== "active") throw err(409, "needs_reconnect", "Your Gmail needs reconnecting.", "Call formelab.gmail.open() so the person can reconnect it.");
  if (!conn.granted || !canSend(conn)) throw await deny("no_grant", err(403, "send_not_allowed", "Sending isn't allowed from your mailbox for this app yet.", "Call formelab.gmail.open() so the person can choose Allow sending."));

  // 2. A conversation the person may change under the app's rules (so agents only reach their own leads).
  const record = await kvGet(env, { siteId: site.id }, conversation).catch(() => null);
  if (!record) throw await deny("conversation", err(404, "not_found", "That conversation isn't in this app.", "Pass the key of a gmail: record you can see."));
  if (rules) {
    try {
      checkWrite(rules, who, conversation, record.value);
    } catch (e) {
      throw await deny("conversation", e as ApiError);
    }
  } else if (!who.manages) throw await deny("conversation", err(403, "not_allowed", "You can't send from this app.", "Only its owner can, until it has access rules."));

  // 3. Only a thread Formelab saw in this mailbox for this app; otherwise a new thread.
  const thread = threadIn && (await env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(site.id, conn.id, threadIn).first()) ? threadIn : null;

  // Dry runs never reach sendOne's caps, so calls are counted too: twice the mailbox's daily sends.
  if ((await bumpToday(env, `gmail-manual:${conn.id}`)) > 2 * CAPS.sendsPerMailboxDay) throw err(429, "daily_limit", "Too many emails from this mailbox today.", "Try again tomorrow.");
  const live = await liveOn(env, conn, site);
  const id = randomId("ob_");
  const at = now();
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO outbox (id, site_id, connection_id, automation, run_id, once_key, to_email, recipients, subject, body, thread_id, send_id, status, created_at, updated_at, conversation, from_mailbox)
     VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14, ?15)`,
  )
    .bind(id, site.id, conn.id, MANUAL, `${MANUAL}:${key}`, to[0], JSON.stringify({ to, cc, bcc }), subject, message, thread, randomId("fs_", 24), live ? "pending" : "dry_run", at, conversation, conn.account_email)
    .run();
  const first = !!inserted.meta.changes;
  if (first && live) {
    const o = await env.DB.prepare("SELECT * FROM outbox WHERE id = ?").bind(id).first<OutRow>();
    await sendOne({ env, conn, token: null, calls: 0 }, o!).catch(() => {}); // a rate limit leaves it pending for the next tick
  }
  const row = (await env.DB.prepare("SELECT * FROM outbox WHERE site_id = ? AND connection_id = ? AND once_key = ?").bind(site.id, conn.id, `${MANUAL}:${key}`).first<OutRow & { gmail_message_id: string | null; gmail_thread_id: string | null; error: string | null }>())!;
  const result: ManualSendResult = {
    id: row.id,
    status: row.status,
    mailbox: conn.account_email,
    gmailMessageId: row.gmail_message_id,
    gmailThreadId: row.gmail_thread_id ?? row.thread_id,
    sentAt: row.status === "sent" ? row.updated_at : null,
    error: row.error,
  };
  if (first) {
    await audit(env, user.email, "gmail_send", where, { siteId: site.id, account: conn.account_email, kind: "manual", outbox: row.id, recipients: count, status: row.status });
    // The conversation keeps what was sent from it, for the app to show (the last 100).
    const entry = { id: row.id, at, from: conn.account_email, by: user.email, to, cc, subject, text: message.slice(0, 2000), status: row.status, gmailThreadId: result.gmailThreadId };
    await kvUpdate(env, site.id, conversation, (old) => {
      const v = old && typeof old === "object" && !Array.isArray(old) ? { ...(old as Record<string, unknown>) } : {};
      v.outbound = [...(Array.isArray(v.outbound) ? v.outbound : []), entry].slice(-APPEND_MAX);
      return v;
    }).catch(() => {}); // a full record keeps the email; the outbox has it
  }
  return result;
}

async function housekeeping(env: Env) {
  const old = now() - RUNS_KEPT;
  await env.DB.batch([
    env.DB.prepare("UPDATE outbox SET body = NULL, recipients = NULL WHERE body IS NOT NULL AND updated_at < ? AND status IN ('dry_run', 'sent', 'failed', 'cancelled')").bind(old),
    env.DB.prepare("DELETE FROM automation_runs WHERE updated_at < ? AND status IN ('done', 'skipped', 'dead')").bind(old),
    env.DB.prepare("DELETE FROM gmail_messages WHERE created_at < ?").bind(old),
    env.DB.prepare("DELETE FROM gmail_threads WHERE connection_id LIKE 'gone:%' AND created_at < ?").bind(now() - KEPT_THREADS_MS),
    env.DB.prepare("DELETE FROM gmail_rfc_ids WHERE connection_id LIKE 'gone:%' AND created_at < ?").bind(now() - KEPT_THREADS_MS),
    env.DB.prepare("DELETE FROM usage_daily WHERE day < ?").bind(new Date(now() - 400 * DAY).toISOString().slice(0, 10)),
  ]);
}

// ---------------------------------------------------------------------------
// The owner's view and controls (management API, /connected/gmail)
// ---------------------------------------------------------------------------

async function ownSite(env: Env, user: User, siteId: string) {
  const site = await getSiteById(env, siteId);
  if (!site || site.owner_email !== user.email) throw err(404, "not_found", "That app isn't yours.", "Only an app's owner can change its automations.");
  return site;
}

/** The app's actions with an email step. */
async function sendingActions(env: Env, site: SiteRow): Promise<string[]> {
  const rules = await rulesOfSite(env, site);
  const actions = rules && "records" in rules ? (rules.actions ?? {}) : {};
  return Object.keys(actions).filter((n) => actions[n]!.do.some((e) => e.email));
}

/**
 * One app's automations and how they are doing, for get_app_status on its AI address (backlog E-7):
 * mode, paused, dead runs in a row, the last run, and the last day's runs by status. No email content.
 */
export async function automationHealth(env: Env, site: SiteRow) {
  const automations = await automationsOf(env, site);
  const sending = await sendingActions(env, site);
  const { results: settings } = await env.DB.prepare("SELECT name, mode, paused, failures FROM automation_settings WHERE site_id = ?").bind(site.id).all<{ name: string; mode: string; paused: number; failures: number }>();
  const st = (n: string) => settings.find((x) => x.name === n);
  const since = now() - 24 * 3_600_000;
  const { results: runs } = await env.DB.prepare("SELECT automation, status, COUNT(*) AS n, MAX(updated_at) AS last FROM automation_runs WHERE site_id = ? AND updated_at >= ? GROUP BY automation, status")
    .bind(site.id, since)
    .all<{ automation: string | null; status: string; n: number; last: number }>();
  const last = await env.DB.prepare("SELECT MAX(updated_at) AS at FROM automation_runs WHERE site_id = ?").bind(site.id).first<{ at: number | null }>();
  const tally = (list: typeof runs) => list.reduce<Record<string, number>>((o, r) => ({ ...o, [r.status]: (o[r.status] ?? 0) + r.n }), {});
  const day = (name: string) => tally(runs.filter((r) => r.automation === name));
  return {
    liveSending: await flagOnForOwner(env, "gmail_live_send", site.owner_email),
    lastRunAt: last?.at ?? null,
    /** Every run in the last 24 hours by status, including emails no automation matched (skipped). */
    lastDay: tally(runs),
    automations: [
      ...Object.entries(automations).map(([name, a]) => ({
        name,
        on: a.on as string,
        mode: st(name)?.mode ?? "dry_run",
        paused: !!st(name)?.paused,
        deadRunsInARow: st(name)?.failures ?? 0,
        lastDay: day(name),
      })),
      ...sending.map((name) => ({ name: `action:${name}`, on: "action", mode: st(`action:${name}`)?.mode ?? "dry_run", paused: false, deadRunsInARow: 0, lastDay: {} })),
    ],
  };
}

/** The mailboxes other people gave this app, by person: whether each can send for real right now (both live switches, their grant and Google). */
async function memberSenders(env: Env, site: SiteRow, ownerEmail: string) {
  const { results } = await env.DB.prepare(
    `SELECT c.*, g.can_send AS granted FROM connection_grants g JOIN connections c ON c.id = g.connection_id
      WHERE g.site_id = ? AND c.owner_email != ? AND c.status = 'active' AND g.can_read = 1 ORDER BY c.owner_email`,
  )
    .bind(site.id, ownerEmail)
    .all<ConnRow & { granted: number }>();
  const ownerLive = await flagOnForOwner(env, "gmail_live_send", ownerEmail);
  const out: { person: string; send: boolean }[] = [];
  for (const c of results) {
    const send = !!c.granted && canSend(c) && ownerLive && (await flagOnForOwner(env, "gmail_live_send", c.owner_email)) && (await mailboxUse(env, site, c.owner_email)).send;
    out.push({ person: c.owner_email, send });
  }
  return out;
}

/** Everything /connected/gmail shows: mailboxes, the owner's apps with automations, grants and settings. */
export async function gmailOverview(env: Env, user: User) {
  const aiOn = await mailAiChoices(env, user.email);
  const mailboxes = await listMailboxes(env, user.email);
  const { results: grants } = await env.DB.prepare(
    "SELECT g.* FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE c.owner_email = ?",
  )
    .bind(user.email)
    .all<Grant & { connection_id: string }>();
  const { results: sites } = await env.DB.prepare("SELECT * FROM sites WHERE owner_email = ? AND (rules LIKE '%\"automations\"%' OR rules LIKE '%\"email\":{%') ORDER BY updated_at DESC LIMIT 100")
    .bind(user.email)
    .all<SiteRow>();
  const { results: settings } = await env.DB.prepare(
    "SELECT s.* FROM automation_settings s JOIN sites x ON x.id = s.site_id WHERE x.owner_email = ?",
  )
    .bind(user.email)
    .all<{ site_id: string; name: string; mode: string; paused: number; failures: number }>();
  const apps = [];
  for (const site of sites) {
    const automations = await automationsOf(env, site);
    const sending = await sendingActions(env, site);
    if (!Object.keys(automations).length && !sending.length) continue;
    const rules = await rulesOfSite(env, site);
    const members = !!(rules && "records" in rules && rules.mailboxes);
    apps.push({
      ai: await aiMailOffered(env, site),
      id: site.id,
      members,
      // People's own mailboxes in this app ("mailboxes"): by person, never the mailbox address, and whether each can send now.
      memberMailboxes: members ? await memberSenders(env, site, user.email) : [],
      ...importHints(automations),
      hash: await approvalHash(env, site),
      title: site.title || site.mount_path,
      path: `${site.namespace}/${site.mount_path}`,
      automations: [
        ...Object.entries(automations).map(([name, a]) => {
          const st = settings.find((x) => x.site_id === site.id && x.name === name);
          return { name, on: a.on as string, labels: !!a.match?.labels, replies: !!a.reply, assignee: a.reply ? assigneeField(a.reply.from) : null, mode: st?.mode ?? "dry_run", paused: !!st?.paused, failures: st?.failures ?? 0 };
        }),
        // Actions that email (scheduled jobs spec, section 5): dry run until the owner turns each live.
        ...sending.map((name) => {
          const st = settings.find((x) => x.site_id === site.id && x.name === `action:${name}`);
          return { name: `action:${name}`, on: "action", labels: false, replies: true, assignee: null, mode: st?.mode ?? "dry_run", paused: false, failures: 0 };
        }),
      ],
    });
  }
  return {
    liveSending: await flagOnForOwner(env, "gmail_live_send", user.email),
    mailboxes: mailboxes.map((c) => ({
      id: c.id,
      account: c.account_email,
      status: c.status,
      canSend: canSend(c),
      lastPollAt: c.last_poll_at,
      lastError: c.last_error,
      grants: grants.filter((g) => g.connection_id === c.id).map((g) => ({ siteId: g.site_id, read: !!g.can_read, send: !!g.can_send, background: !!g.background, ai: aiOn.has(`${g.site_id} ${c.account_email}`), hash: g.approved_hash, since: Math.max(g.created_at, c.created_at) })),
    })),
    apps,
  };
}

/** A mailbox polled within this long counts as checking for mail (the tick runs every minute). */
export const POLL_HEALTHY_MS = 3 * MIN;

/** Why a mailbox or an app's use of it isn't working, as a fixed code: never Google's own error text. */
export type GmailProblem = "needs_reconnect" | "backing_off" | "not_checked_yet" | "automations_changed" | "not_in_background" | "automation_paused";

export interface GmailAppStatus {
  siteId: string;
  /** namespace/mount_path */
  app: string;
  title: string;
  read: boolean;
  send: boolean;
  background: boolean;
  /** The app's current automations are the ones the owner approved for this mailbox. */
  automationsApproved: boolean;
  /** New email in this mailbox reaches the app's automations right now. */
  working: boolean;
  problem: GmailProblem | null;
  /** A check or import of past email going on now: counts only, never content. */
  import: { mode: "dry_run" | "import"; status: string; threads: number; done: number; added: number; updated: number } | null;
}

export interface GmailMailboxStatus {
  account: string;
  status: "active" | "needs_reconnect";
  canSend: boolean;
  lastPollAt: number | null;
  /** Formelab can reach the mailbox and, if an app uses it in the background, checked it lately. */
  healthy: boolean;
  problem: GmailProblem | null;
  apps: GmailAppStatus[];
}

/**
 * The person's Gmail connections and what each of their apps may do with them, for whoami and the
 * app page. Only their own mailboxes, and only health: no tokens, scopes, message ids or content.
 * With `siteId`, each mailbox lists only that app (mailboxes the app has no grant on are left out).
 */
export async function gmailStatus(env: Env, email: string, siteId?: string): Promise<GmailMailboxStatus[]> {
  const mailboxes = await listMailboxes(env, email);
  if (!mailboxes.length) return [];
  const { results: grants } = await env.DB.prepare(
    `SELECT g.*, s.namespace, s.mount_path, s.title FROM connection_grants g JOIN connections c ON c.id = g.connection_id JOIN sites s ON s.id = g.site_id
      WHERE c.owner_email = ?1 AND s.owner_email = ?1 ${siteId ? "AND g.site_id = ?2" : ""}`,
  )
    .bind(email, ...(siteId ? [siteId] : []))
    .all<Grant & { connection_id: string; namespace: string; mount_path: string; title: string | null }>();
  const hashes = new Map<string, string>();
  const hashOf = async (id: string) => {
    if (!hashes.has(id)) {
      const site = await getSiteById(env, id);
      hashes.set(id, site ? await approvalHash(env, site) : "");
    }
    return hashes.get(id)!;
  };
  const { results: held } = await env.DB.prepare(`SELECT DISTINCT site_id FROM automation_settings WHERE paused = 1 AND name NOT LIKE 'action:%'`).all<{ site_id: string }>();
  const paused = new Set(held.map((r) => r.site_id));
  const at = now();
  const out: GmailMailboxStatus[] = [];
  for (const c of mailboxes) {
    const mine = grants.filter((g) => g.connection_id === c.id);
    if (siteId && !mine.length) continue;
    const polled = mine.some((g) => g.can_read && g.background);
    const problem: GmailProblem | null =
      c.status !== "active" ? "needs_reconnect"
      : c.backoff_until && c.backoff_until > at ? "backing_off"
      : polled && (c.last_poll_at === null || at - c.last_poll_at > POLL_HEALTHY_MS) ? "not_checked_yet"
      : null;
    const apps: GmailAppStatus[] = [];
    for (const g of mine) {
      const automationsApproved = g.approved_hash !== null && g.approved_hash === (await hashOf(g.site_id));
      const appProblem: GmailProblem | null = problem ?? (!g.can_read || !g.background ? "not_in_background" : !automationsApproved ? "automations_changed" : paused.has(g.site_id) ? "automation_paused" : null);
      apps.push({
        siteId: g.site_id,
        app: `${g.namespace}/${g.mount_path}`,
        title: g.title || g.mount_path || g.namespace,
        read: !!g.can_read,
        send: !!g.can_send && canSend(c),
        background: !!g.background,
        automationsApproved,
        working: appProblem === null,
        problem: appProblem,
        import: await importProgress(env, c.id, g.site_id).then((r) => (r ? { mode: r.mode as "dry_run" | "import", status: r.status as string, threads: r.listed as number, done: r.done_threads as number, added: r.added as number, updated: r.updated as number } : null)),
      });
    }
    out.push({ account: c.account_email, status: c.status === "active" ? "active" : "needs_reconnect", canSend: canSend(c), lastPollAt: c.last_poll_at, healthy: problem === null, problem, apps });
  }
  return out;
}

/** Dry run or live, paused or not. Live needs the gmail_live_send flag (off on staging until a controlled test). */
export async function setAutomation(env: Env, user: User, siteId: string, name: string, body: Record<string, unknown>) {
  const site = await ownSite(env, user, siteId);
  if (name.startsWith("action:")) {
    if (!(await sendingActions(env, site)).includes(name.slice(7))) throw err(404, "not_found", "That app has no action by that name that sends email.", "Publish the app with it in formelab.json first.");
    if (body.paused !== undefined) throw err(400, "bad_request", "An action can't be paused, only set to dry run.", "Send {\"mode\": \"dry_run\"}.");
  } else if (!Object.hasOwn(await automationsOf(env, site), name)) throw err(404, "not_found", "That app has no automation by that name.", "Publish the app with it in formelab.json first.");
  if (body.mode !== undefined && body.mode !== "dry_run" && body.mode !== "live") throw err(400, "bad_request", 'mode must be "dry_run" or "live".', "Send {\"mode\": \"dry_run\"}.");
  if (body.paused !== undefined && typeof body.paused !== "boolean") throw err(400, "bad_request", "paused must be true or false.", "Send {\"paused\": true}.");
  if (body.mode === "live" && !(await flagOnForOwner(env, "gmail_live_send", user.email))) {
    throw err(409, "live_send_off", "Sending real emails isn't turned on for your account.", "Automations stay in dry run: their emails are shown, not sent.");
  }
  await env.DB.prepare(
    `INSERT INTO automation_settings (site_id, name, mode, paused, failures, updated_at, updated_by) VALUES (?1, ?2, COALESCE(?3, 'dry_run'), COALESCE(?4, 0), 0, ?5, ?6)
     ON CONFLICT(site_id, name) DO UPDATE SET mode = COALESCE(?3, mode), paused = COALESCE(?4, paused), failures = CASE WHEN ?4 = 0 THEN 0 ELSE failures END, updated_at = ?5, updated_by = ?6`,
  )
    .bind(siteId, name, (body.mode as string | undefined) ?? null, body.paused === undefined ? null : body.paused ? 1 : 0, now(), user.email)
    .run();
  await audit(env, user.email, "automation_update", `${site.namespace}/${site.mount_path}`, { name, mode: body.mode, paused: body.paused });
  return { ok: true };
}

/** The owner's latest runs (no email content: ids, status, the automation, the error). */
export async function listRuns(env: Env, user: User) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.site_id, s.title, s.mount_path, r.trigger, r.status, r.automation, r.attempts, r.error, r.created_at, r.updated_at
       FROM automation_runs r JOIN sites s ON s.id = r.site_id WHERE s.owner_email = ? ORDER BY r.created_at DESC LIMIT 50`,
  )
    .bind(user.email)
    .all();
  return { runs: results };
}

/** Emails automations sent or would send (dry run shows the full text so the owner can check it). */
export async function listOutbox(env: Env, user: User) {
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.site_id, s.title, s.mount_path, o.automation, o.to_email, o.subject, o.body, o.status, o.error, o.created_at, o.updated_at,
            c.account_email AS mailbox, c.owner_email AS sender, o.send_as, o.checks, o.from_mailbox
       FROM outbox o JOIN sites s ON s.id = o.site_id LEFT JOIN connections c ON c.id = o.connection_id WHERE s.owner_email = ? ORDER BY o.created_at DESC LIMIT 50`,
  )
    .bind(user.email)
    .all<{ mailbox: string | null; sender: string | null; send_as: string | null; checks: number; error: string | null; from_mailbox: string | null }>();
  const live = await flagOnForOwner(env, "gmail_live_send", user.email);
  return {
    emails: results.map(({ sender, send_as, checks, from_mailbox, ...r }) => {
      // from_mailbox is recorded when the email is made ('' for none, such as an assignee reply with no mailbox).
      // Older emails without it: the connection's mailbox while it lasts, and unknown once it's gone.
      const noMailbox = from_mailbox !== null ? from_mailbox === "" : !!sender && !!send_as && send_as !== sender;
      const mailbox = noMailbox ? null : (from_mailbox ?? r.mailbox);
      return {
        ...r,
        mailbox,
        disconnected: !noMailbox && !!mailbox && sender === null,
        unknown: !noMailbox && !mailbox,
        meant_from: noMailbox ? send_as : null,
        // The same checks resolveEmail makes, so the page offers Send anyway only where it would work.
        why_not_send: noMailbox ? "no_mailbox" : sender === null ? "disconnected" : sender !== user.email ? "someone_else" : !live ? "live_off" : null,
        may_have_gone: checks > 0,
      };
    }),
  };
}

/** An email that may or may not have gone out (needs_review): the owner sends it anyway or drops it. */
export async function resolveEmail(env: Env, user: User, id: string, action: unknown) {
  const o = await env.DB.prepare(
    "SELECT o.status, o.site_id, o.send_as, c.owner_email AS sender FROM outbox o JOIN sites s ON s.id = o.site_id LEFT JOIN connections c ON c.id = o.connection_id WHERE o.id = ? AND s.owner_email = ?",
  )
    .bind(id, user.email)
    .first<{ status: string; send_as: string | null; sender: string | null }>();
  if (!o) throw err(404, "not_found", "That email isn't in your apps' outbox.", "Open Connected apps → Gmail to see your emails.");
  if (action !== "send" && action !== "cancel") throw err(400, "bad_request", 'action must be "send" or "cancel".', "Send {\"action\": \"cancel\"}.");
  if (o.status !== "needs_review" && !(action === "cancel" && o.status === "pending")) throw err(409, "not_waiting", "That email isn't waiting for you.", "Only emails marked Check needed can be sent or dropped.");
  // From someone else's mailbox (an app member's), the app's owner may only drop it, never send it.
  if (action === "send" && o.sender !== user.email) throw err(403, "not_allowed", "That email would go out from someone else's mailbox.", "Choose Don't send. Only the mailbox's owner can send it.");
  // An assignee reply never goes out from another mailbox than the assigned person's (spec 4.4).
  if (action === "send" && o.send_as && o.send_as !== o.sender) throw err(403, "not_allowed", `That email was meant to go out from ${o.send_as}'s mailbox, which can't send for this app.`, "Choose Don't send.");
  if (action === "send" && !(await flagOnForOwner(env, "gmail_live_send", user.email))) throw err(409, "live_send_off", "Sending real emails isn't turned on for your account.", "Choose Don't send instead.");
  // Dropping keeps the reason it was held, so the list still says why.
  await env.DB.prepare(`UPDATE outbox SET status = ?, ${action === "send" ? "error = NULL, " : ""}updated_at = ? WHERE id = ? AND status = ?`)
    .bind(action === "send" ? "pending" : "cancelled", now(), id, o.status)
    .run();
  await audit(env, user.email, action === "send" ? "email_send_anyway" : "email_cancel", null, { id });
  return { ok: true };
}
