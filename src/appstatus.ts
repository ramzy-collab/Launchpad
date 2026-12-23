// get_app_status on each app's address for AI tools (backlog E-7): for the app's owner and editors,
// whether the app's background work is healthy, without the Formelab connector. Counts, codes and
// times only: never email content, tokens, row values or another person's mailbox address.
import { automationHealth, gmailStatus } from "./automations";
import { filesAvailable, filesSummary } from "./appdata/files";
import { listJobs } from "./appdata/jobs";
import type { Env, User } from "./env";
import { flagOnForOwner } from "./flags";
import type { SiteRow } from "./sites";

export async function appStatus(env: Env, site: SiteRow, user: User, waitUntil: (p: Promise<unknown>) => void) {
  const owner = site.owner_email;
  const [tables, gmail, files] = await Promise.all([flagOnForOwner(env, "app_tables", owner), flagOnForOwner(env, "gmail", owner), filesAvailable(env, owner)]);
  const out: Record<string, unknown> = {
    app: `${site.namespace}/${site.mount_path}`,
    features: { tables, files, gmail },
  };

  if (gmail) {
    const health = await automationHealth(env, site);
    if (health.automations.length) {
      // The owner's own mailboxes that the app uses. The address is shown only to the owner.
      const mine = user.email === owner;
      const mailboxes = (await gmailStatus(env, owner, site.id)).flatMap((m) =>
        m.apps.map((a) => ({
          mailbox: mine ? m.account : "the owner's mailbox",
          status: m.status,
          lastCheckedAt: m.lastPollAt,
          working: a.working,
          problem: a.problem,
          read: a.read,
          send: a.send,
          background: a.background,
          automationsApproved: a.automationsApproved,
          import: a.import,
        })),
      );
      // App members' own mailboxes (the mailboxes setting): how many, and how many need attention.
      const members = await env.DB.prepare(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN c.status <> 'active' THEN 1 ELSE 0 END) AS reconnect
           FROM connection_grants g JOIN connections c ON c.id = g.connection_id
          WHERE g.site_id = ?1 AND c.owner_email <> ?2`,
      )
        .bind(site.id, owner)
        .first<{ n: number; reconnect: number | null }>();
      out.gmail = {
        ...health,
        mailboxes,
        memberMailboxes: { connected: members?.n ?? 0, needReconnect: members?.reconnect ?? 0 },
      };
    }
  }

  if (tables) {
    const { jobs } = await listJobs({ env, user, waitUntil }, site.id);
    if (jobs.length) out.jobs = jobs.map((j) => ({ name: j.name, schedule: j.schedule, paused: j.paused, failuresInARow: j.failures, waiting: j.waiting, nextAt: j.next }));
  }
  if (files) {
    const f = await filesSummary(env, site.id);
    if (f) out.files = { files: f.files, bytes: f.bytes, maxFiles: f.maxFiles, maxBytes: f.maxBytes };
  }
  return out;
}
