// Email from actions and the opt-out list (docs/specs/2026-12-06-scheduled-jobs.md, sections 5
// and 7). An action never sends: its email effect adds a row to the Gmail outbox
// (src/automations.ts), which sends only when the owner turned the action live, the live-send switch
// is on, the mailbox's owner allowed sending and approved the app's sending rules, and the address
// hasn't opted out. Nothing here returns an address or email text to the caller.
import { audit } from "../audit";
import type { Env, User } from "../env";
import { now } from "../env";
import { err } from "../errors";
import { flagOnForOwner } from "../flags";
import { approvalHash, canSend, mailboxUse, type ConnRow } from "../gmail";
import { sendEmail } from "../email";
import { appOrigin } from "../hosts";
import { bumpCounter } from "../secrets";
import { getSiteById } from "../sites";
import { escapeHtml, isEmail, normEmail, randomId } from "../util";
import { resolve, type Ctx, type Run } from "./actions";
import type { EmailEffect } from "./schedule";
import { auditName, q } from "./store";

const DAY = 86_400_000;
const asText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

// ---------------------------------------------------------------------------
// Opt-outs
// ---------------------------------------------------------------------------

export async function optedOut(env: Env, siteId: string, email: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM optouts WHERE site_id = ? AND email = ?").bind(siteId, normEmail(email)).first());
}

/** Adds an address (idempotent) and drops emails to it still waiting to go out. */
export async function addOptOut(env: Env, siteId: string, email: string, reason: string, by: string): Promise<boolean> {
  const e = normEmail(email);
  if (!isEmail(e)) return false;
  const res = await env.DB.prepare("INSERT OR IGNORE INTO optouts (site_id, email, reason, by, at) VALUES (?, ?, ?, ?, ?)").bind(siteId, e, reason.slice(0, 200), by, now()).run();
  await env.DB.prepare("UPDATE outbox SET status = 'cancelled', error = 'Opted out', updated_at = ? WHERE site_id = ? AND to_email = ? AND status = 'pending'").bind(now(), siteId, e).run();
  const added = (res.meta.changes ?? 0) > 0;
  if (added) {
    const site = await getSiteById(env, siteId);
    if (site) await audit(env, by.startsWith("formelab:") ? "formelab" : by, "optout_add", `${site.namespace}/${site.mount_path}`, { siteId, by, reason: reason.slice(0, 200) });
  }
  return added;
}

async function ownApp(env: Env, user: User, siteId: string) {
  const site = await getSiteById(env, siteId);
  if (!site || site.owner_email !== user.email) throw err(404, "not_found", "That app isn't yours.", "Only an app's owner can change who it emails.");
  return site;
}

export async function listOptOuts(env: Env, user: User, siteId: string) {
  await ownApp(env, user, siteId);
  const { results } = await env.DB.prepare("SELECT email, reason, by, at FROM optouts WHERE site_id = ? ORDER BY at DESC LIMIT 500").bind(siteId).all();
  return { optouts: results };
}

/** The owner takes an address off the list (an automatic opt-out that misread a reply, say). */
export async function removeOptOut(env: Env, user: User, siteId: string, email: string) {
  const site = await ownApp(env, user, siteId);
  const res = await env.DB.prepare("DELETE FROM optouts WHERE site_id = ? AND email = ?").bind(siteId, normEmail(email)).run();
  if (!res.meta.changes) throw err(404, "not_found", "That address isn't on the app's opt-out list.", "Reload the page.");
  await audit(env, user.email, "optout_remove", `${site.namespace}/${site.mount_path}`, { siteId });
  return { ok: true };
}

/** Phrases in a reply that mean "stop emailing me" (decision 6). Checked on replies to the app's own threads. */
const OPT_OUT_RE =
  /\b(unsubscribe|opt[- ]?out|stop (e-?mailing|emailing|contacting|messaging|sending)|remove me|take me off|no longer interested|don'?t (e-?mail|contact|message) me|do not (e-?mail|contact|message) me)\b/i;

/** "Stop" as a whole line, as an email footer asks for ('Reply "stop"'). "Stop by on Friday" isn't one. */
const STOP_LINE_RE = /^["'“‘]?(please,?\s+)?stop(,?\s+(please|thanks|thank you))?["'”’]?[.!]*$/i;

/**
 * Whether a reply asks to stop. `text` is its subject, then its body from the next line. Only its
 * first lines: quoted history below them doesn't count. A lone "stop" counts in the body's first
 * three lines (after a greeting, before a signature), never as the subject.
 */
export function asksToStop(text: string): boolean {
  const own = text
    .split(/\r?\n/)
    .filter((l) => !l.startsWith(">"))
    .join("\n")
    .split(/\n\s*On .{5,200} wrote:\s*\n|\n-{2,}\s*Original Message/i)[0]!
    .slice(0, 2000);
  if (OPT_OUT_RE.test(own)) return true;
  const lines = own.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
  return lines.slice(0, 3).some((l) => STOP_LINE_RE.test(l));
}

// ---------------------------------------------------------------------------
// The email effect
// ---------------------------------------------------------------------------

interface Granted extends ConnRow {
  can_send: number;
  approved_hash: string | null;
}

/** Notes an email that wasn't queued in the app's audit (never the address or the text). */
async function skipped(r: Run, action: string, tbl: string, rowId: string | null, reason: string) {
  await r.a.db
    .prepare(`INSERT INTO ${q(auditName(r.a.key))} (at, actor, via, client, op, tbl, row_id, columns, vals, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'email_skipped')`)
    .bind(now(), r.caller.actor, r.caller.via, r.caller.client ?? null, `action:${action}`, tbl, rowId, JSON.stringify({ reason }))
    .run()
    .catch(() => {});
}

/** Once a month per app and mailbox: the owner hears that emails from it can't go out. */
async function tellOwner(r: Run, from: string, why: string) {
  if ((await bumpCounter(r.env, `email-from:${r.site.id}:${from}`, now() + 30 * DAY)) > 1) return;
  const app = r.site.title || r.site.mount_path || r.site.namespace;
  const url = `${appOrigin(r.env)}/connected/gmail`;
  const text = `${app} tried to email from ${from}, but ${why}. Those emails aren't sent or kept until this is fixed.`;
  await sendEmail(r.env, { to: r.site.owner_email, subject: `${app} couldn't email from ${from}`, text: `${text}\n\n${url}`, html: `<p>${escapeHtml(text)}</p><p><a href="${url}">Open the Gmail page</a></p>` }).catch(() => {});
}

/**
 * After an action's batch commits: one outbox row per email effect, keyed so the same run never
 * queues twice. A mailbox that isn't connected, allowed to send for this app, or approved means the
 * email is skipped and the action still succeeds (decision 2).
 */
export async function queueEmails(r: Run, action: string, list: { e: EmailEffect; i: number }[], ctx: Ctx, tbl: string, rowId: string | null) {
  const runId = randomId("ar_");
  const hash = await approvalHash(r.env, r.site);
  const setting = await r.env.DB.prepare("SELECT mode FROM automation_settings WHERE site_id = ? AND name = ?").bind(r.site.id, `action:${action}`).first<{ mode: string }>();
  for (const { e, i } of list) {
    const from = normEmail(asText(resolve(e.from, ctx)));
    const to = normEmail(asText(resolve(e.to, ctx)));
    if (!isEmail(to)) {
      await skipped(r, action, tbl, rowId, "No address to email");
      continue;
    }
    const conn = isEmail(from)
      ? await r.env.DB.prepare(
          `SELECT c.*, g.can_send, g.approved_hash FROM connections c JOIN connection_grants g ON g.connection_id = c.id
            WHERE g.site_id = ? AND c.provider = 'gmail' AND c.account_email = ? AND c.status = 'active'`,
        )
          .bind(r.site.id, from)
          .first<Granted>()
      : null;
    const use = conn ? await mailboxUse(r.env, r.site, conn.owner_email) : null;
    const why = !conn ? "that mailbox isn't connected to this app" : !use!.ok ? "that mailbox's person can no longer use it in this app" : !conn.can_send || !use!.send ? "the app isn't allowed to send from it" : conn.approved_hash !== hash ? "the app's sending rules changed and need approving again" : null;
    if (why) {
      await skipped(r, action, tbl, rowId, `Not sent: ${why}`);
      if (isEmail(from)) await tellOwner(r, from, why);
      continue;
    }
    const thread = e.thread ? asText(resolve(e.thread, ctx)).slice(0, 64) || null : null;
    // Only a thread the app already has in this mailbox (one its automations handled or its email
    // started): any other id could send into, and then read replies from, a private conversation.
    if (thread && !(await r.env.DB.prepare("SELECT 1 FROM gmail_threads WHERE site_id = ? AND connection_id = ? AND thread_id = ?").bind(r.site.id, conn!.id, thread).first())) {
      await skipped(r, action, tbl, rowId, "Not sent: that thread isn't one this app handled in that mailbox");
      continue;
    }
    const out = await optedOut(r.env, r.site.id, to);
    const live = setting?.mode === "live" && canSend(conn!) && (await flagOnForOwner(r.env, "gmail_live_send", conn!.owner_email)) && (await flagOnForOwner(r.env, "gmail_live_send", r.site.owner_email));
    const blocked = out ? "Opted out" : setting?.mode === "live" && !live ? "Not sent: sending real emails is turned off" : null;
    const at = now();
    await r.env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, site_id, connection_id, automation, run_id, once_key, to_email, subject, body, thread_id, in_reply_to, refs, send_id, status, created_at, updated_at, error, from_mailbox)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11, ?12, ?13, ?13, ?14, ?15)`,
    )
      .bind(
        randomId("ob_"),
        r.site.id,
        conn!.id,
        `action:${action}`,
        runId,
        `action:${action}:${runId}:${i}`,
        to,
        asText(resolve(e.subject, ctx)).replace(/[\r\n]+/g, " ").slice(0, 500),
        asText(resolve(e.body, ctx)).slice(0, 20_000),
        thread,
        randomId("fs_", 24),
        out ? "cancelled" : live ? "pending" : "dry_run",
        at,
        blocked,
        conn!.account_email,
      )
      .run();
  }
}
