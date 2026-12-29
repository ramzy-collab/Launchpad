// AI tools and email details (docs/specs/2026-12-29-ai-email-access.md). Table columns that came
// from email ("source": "gmail") stay away from AI tools unless every mailbox that has fed the app
// allows it. Each mailbox's owner chooses for their own mailbox, and can take it back.
import type { Table } from "./appdata/schema";
import { now, type Env } from "./env";
import { flagOnForOwner } from "./flags";
import { rulesOfSite, type SiteRow } from "./sites";

/** Whether the choice means anything for this app: the flag is on and a table holds email details. */
export async function aiMailOffered(env: Env, site: SiteRow): Promise<boolean> {
  if (!(await flagOnForOwner(env, "gmail_ai_read", site.owner_email))) return false;
  const rules = await rulesOfSite(env, site).catch(() => null);
  if (!rules || "everyone" in rules || !rules.tables) return false;
  return Object.values(rules.tables as Record<string, Table>).some((t) => Object.values(t.columns).some((c) => c.source === "gmail"));
}

/** A mailbox the app may read is one of its sources from then on. New ones start with AI tools off. */
export async function rememberMailSource(env: Env, siteId: string, owner: string, account: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO app_mail_sources (site_id, owner, account, ai_read, updated_at) VALUES (?, ?, ?, 0, ?)").bind(siteId, owner, account, now()).run();
}

export async function setMailAiChoice(env: Env, siteId: string, owner: string, account: string, on: boolean) {
  await env.DB.prepare("UPDATE app_mail_sources SET ai_read = ?, updated_at = ? WHERE site_id = ? AND owner = ? AND account = ?")
    .bind(on ? 1 : 0, now(), siteId, owner, account)
    .run();
}

/** A mailbox that stops serving apps takes its yes back (in one app, or in all of them). */
export function revokeMailAi(env: Env, owner: string, account: string, siteId: string | null = null) {
  return env.DB.prepare("UPDATE app_mail_sources SET ai_read = 0, updated_at = ?1 WHERE owner = ?2 AND account = ?3 AND (?4 IS NULL OR site_id = ?4)").bind(now(), owner, account, siteId);
}

/** The accounts of this person's mailboxes that let AI tools see this app's email details. */
export async function mailAiChoices(env: Env, owner: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT site_id, account FROM app_mail_sources WHERE owner = ? AND ai_read = 1").bind(owner).all<{ site_id: string; account: string }>();
  return new Set(results.map((r) => `${r.site_id} ${r.account}`));
}

/** Checked on every request from an AI tool: the flag, and that no source mailbox says no. */
export async function aiMaySeeMail(env: Env, site: SiteRow): Promise<boolean> {
  if (!(await flagOnForOwner(env, "gmail_ai_read", site.owner_email))) return false;
  const r = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(ai_read = 0) AS no FROM app_mail_sources WHERE site_id = ?").bind(site.id).first<{ n: number; no: number | null }>();
  return !!r && r.n > 0 && !r.no;
}
