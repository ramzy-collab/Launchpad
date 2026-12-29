// The activity log. Rows about an app carry its site_id and make up that app's activity log;
// everything else (accounts, admin, namespaces, connections) is Formelab-level and shows in the
// admin panel.
import type { Env } from "./env";
import { now } from "./env";

/** The activity rows written on every call apps make (not by people changing things), kept for a year. */
export const HIGH_VOLUME_ACTIONS = ["proxy", "gemini", "sheets", "notify", "app_kv_set", "app_kv_delete", "ai_read"] as const;
const HIGH_VOLUME_KEEP_MS = 365 * 86_400_000;

/** Records an action. `detail` must never contain secret values; `detail.siteId` ties it to an app. */
export async function audit(env: Env, actor: string, action: string, target: string | null, detail?: Record<string, unknown>) {
  const siteId = typeof detail?.siteId === "string" ? detail.siteId : null;
  await env.DB.prepare("INSERT INTO audit (at, actor, action, target, detail, site_id) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(now(), actor, action, target, detail ? JSON.stringify(detail) : null, siteId)
    .run();
  // Now and then, drop a batch of high-volume rows older than a year, so the table can't grow without
  // end from app calls (audit finding #8). Changes people make are kept.
  if ((HIGH_VOLUME_ACTIONS as readonly string[]).includes(action) && Math.random() < 0.01) await pruneAudit(env);
}

/** Deletes up to 1,000 high-volume activity rows older than HIGH_VOLUME_KEEP_MS. */
export async function pruneAudit(env: Env) {
  await env.DB.prepare(
    `DELETE FROM audit WHERE id IN (
       SELECT id FROM audit WHERE at < ? AND action IN (${HIGH_VOLUME_ACTIONS.map(() => "?").join(",")}) LIMIT 1000)`,
  )
    .bind(now() - HIGH_VOLUME_KEEP_MS, ...HIGH_VOLUME_ACTIONS)
    .run();
}

export interface AuditRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

/** On a short list, this many of the newest changes stay however busy the app is. */
const SHORT_LIST_CHANGES = 3;

/** One app's activity, newest first. */
export async function siteActivity(env: Env, siteId: string, limit = 200): Promise<AuditRow[]> {
  // Frequent rows (outside calls, page saves, AI reads) are fetched apart, so a busy app's saves
  // can't push publishes, sharing and other changes out of the list.
  const frequent = HIGH_VOLUME_ACTIONS.map(() => "?").join(", ");
  const sql = (not: boolean) => `SELECT id, at, actor, action, target, detail FROM audit WHERE site_id = ? AND action ${not ? "NOT IN" : "IN"} (${frequent}) ORDER BY id DESC LIMIT ?`;
  const [rest, busy] = await env.DB.batch<AuditRow>([
    env.DB.prepare(sql(true)).bind(siteId, ...HIGH_VOLUME_ACTIONS, limit),
    env.DB.prepare(sql(false)).bind(siteId, ...HIGH_VOLUME_ACTIONS, limit < 50 ? limit : Math.ceil(limit / 4)),
  ]);
  const newest = (rows: AuditRow[]) => rows.sort((x, y) => y.id - x.id);
  if (limit >= 50) return newest([...rest!.results, ...busy!.results]);
  // A short list (the Activity tab's last few) is the newest of everything, keeping the latest changes.
  const kept = rest!.results.slice(0, SHORT_LIST_CHANGES);
  const others = newest([...rest!.results.slice(SHORT_LIST_CHANGES), ...busy!.results]).slice(0, limit - kept.length);
  return newest([...kept, ...others]);
}

/** Formelab-level activity (anything not inside an app), newest first. Admins only. */
export async function platformActivity(env: Env, limit = 200): Promise<AuditRow[]> {
  const { results } = await env.DB.prepare("SELECT id, at, actor, action, target, detail FROM audit WHERE site_id IS NULL ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<AuditRow>();
  return results;
}

const FIELD_LABEL: Record<string, string> = {
  title: "title",
  hidden: "hidden from listings",
  spa: "SPA fallback",
  visibility: "who can open it",
  allowed_emails: "who it's shared with",
  editors: "editors",
  kv_writes: "who can change its data",
  sheets: "Google Sheets it can use",
  connectors: "connectors it uses",
  public_link: "public link",
  guest_responses: "whether people with the public link can send responses",
  guest_responses_per_day: "daily limit on responses from the public link",
  link_preview: "link previews",
  sharers: "editors who can share it",
};

/** How an outside call ended, for a sentence: "HTTP 404", "timed out" or "failed". */
const outcome = (status: unknown, timeout = "timed out") => (status === "timeout" ? timeout : status === "error" ? "failed" : `HTTP ${status}`);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String).join(", ") : "");
const plural = (n: unknown, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const size = (n: unknown) => {
  const b = Number(n) || 0;
  return b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
};

/** A plain-language sentence for an activity row, naming the action that caused it. */
export function describeActivity(row: AuditRow): string {
  let d: Record<string, unknown> = {};
  try {
    d = row.detail ? JSON.parse(row.detail) : {};
  } catch {
    /* old or malformed detail: describe from the action alone */
  }
  const t = row.target ?? "";
  switch (row.action) {
    case "publish":
    case "replace": {
      const what = row.action === "publish" ? "Published the app" : "Published a new version";
      const invites = d.confirmedPublic ? ", and accepted that people using it can invite anyone" : "";
      const actions = list(d.actionsChanged) ? `. Actions added or changed: ${list(d.actionsChanged)}` : "";
      const removed = list(d.removedData) ? `. Removed (kept 30 days): ${list(d.removedData)}` : "";
      const jc = d.jobsCancelled && typeof d.jobsCancelled === "object" ? Object.entries(d.jobsCancelled as Record<string, number>).map(([n, k]) => `${n} (${plural(k, "waiting run")} cancelled)`) : [];
      const jobs = jc.length ? `. Jobs removed: ${jc.join(", ")}` : "";
      return `${what} (${plural(d.files, "file")}, ${size(d.bytes)})${invites}${actions}${removed}${jobs}`;
    }
    case "update_site": {
      const parts: string[] = [];
      const explained = new Set<string>();
      if ("sharedWith" in d) {
        explained.add("allowed_emails");
        if (list(d.sharedWith)) parts.push(`shared it with ${list(d.sharedWith)}`);
        if (list(d.unsharedWith)) parts.push(`stopped sharing it with ${list(d.unsharedWith)}`);
      }
      if ("editorsAdded" in d) {
        explained.add("editors");
        if (list(d.editorsAdded)) parts.push(`made ${list(d.editorsAdded)} ${(d.editorsAdded as unknown[]).length === 1 ? "an editor" : "editors"}`);
        if (list(d.editorsRemoved)) parts.push(`removed ${list(d.editorsRemoved)} as ${(d.editorsRemoved as unknown[]).length === 1 ? "an editor" : "editors"}`);
      }
      if (d.visibility) {
        explained.add("visibility");
        parts.push(`set who can open it to ${d.visibility === "all" ? "all Formelab members" : "only people it's shared with"}`);
      }
      if (d.publicLink) {
        explained.add("public_link");
        parts.push(
          d.publicLink === "off"
            ? "turned off its public link"
            : d.publicLink === "new"
              ? "made a new public link (the old one stopped working)"
              : "turned on a public link (anyone with it can open the app)",
        );
      }
      if (typeof d.guestResponses === "boolean") {
        explained.add("guest_responses");
        parts.push(d.guestResponses ? "let people with the public link send responses" : "stopped people with the public link sending responses");
      }
      if (typeof d.guestResponsesPerDay === "number") {
        explained.add("guest_responses_per_day");
        parts.push(`let people with the public link send at most ${d.guestResponsesPerDay} responses a day`);
      }
      if (d.linkPreview) {
        explained.add("link_preview");
        parts.push(
          d.linkPreview === "full"
            ? "set link previews to show the app's name and picture"
            : d.linkPreview === "private"
              ? "set link previews to a private card"
              : "set link previews to follow who can open it",
        );
      }
      if (Array.isArray(d.sharers)) {
        explained.add("sharers");
        parts.push(d.sharers.length ? `let ${list(d.sharers)} share it too` : "let only the owner share it");
      }
      if ("connectorsAdded" in d) {
        explained.add("connectors");
        if (list(d.connectorsAdded)) parts.push(`let it use ${list(d.connectorsAdded)}`);
        if (list(d.connectorsRemoved)) parts.push(`stopped it using ${list(d.connectorsRemoved)}`);
      }
      if (d.dataWrites) {
        explained.add("kv_writes");
        parts.push(`let ${d.dataWrites === "everyone" ? "everyone who can open it" : "only the owner and editors"} change its data`);
      }
      if (typeof d.title === "string") {
        explained.add("title");
        parts.push(d.title ? `renamed it to "${d.title}"` : "removed its title");
      }
      const rest = (Array.isArray(d.fields) ? d.fields.map(String) : []).filter((f) => !explained.has(f)).map((f) => FIELD_LABEL[f] ?? f);
      if (rest.length) parts.push(`changed the ${rest.join(", ")}`);
      const s = parts.join("; ") || "Changed the app's settings";
      return s[0]!.toUpperCase() + s.slice(1);
    }
    case "role_invite": {
      const who = list(d.emails);
      return `Sent ${who || "someone"} a sign-up invite to become ${d.role === "admin" ? "an Admin" : "an Editor"}`;
    }
    case "member_set":
      return `Gave ${d.email ?? "someone"} the role ${d.role ?? "?"} in the app`;
    case "deletion_request":
      return `Told the owners of ${plural(d.apps, "app")} about a request to delete someone's data`;
    case "member_remove":
      return `Removed ${d.email ?? "someone"} from the app's members`;
    case "role_invite_joined":
      return `Joined Formelab and became ${d.role === "admin" ? "an Admin" : "an Editor"}`;
    case "transfer_owner":
      return `Made ${d.to} the owner${d.from ? ` (${d.from} stays on as an Admin)` : ""}`;
    case "copy_site":
      return `Made a copy of ${d.from ?? "an app"}`;
    case "kv_set":
      return `Changed "${d.key}" in the app's data, via ${d.client || "an AI tool"}`;
    case "kv_delete":
      return `Deleted "${d.key}" from the app's data, via ${d.client || "an AI tool"}`;
    case "app_kv_set":
      return `Changed "${d.key}" in the app's data, in the app`;
    case "app_kv_delete":
      return `Deleted "${d.key}" from the app's data, in the app`;
    case "ai_read":
      return `Read ${plural(d.rows, `${d.table} row`)}${d.email ? " including email details" : ""} with ${d.tool}, via ${d.client || "an AI tool"}`;
    case "file_upload":
      return `Added the file "${d.name ?? "a file"}" to ${d.table}.${d.column}${d.via === "ai" ? `, via ${d.client || "an AI tool"}` : ""}`;
    case "file_delete":
      return `Removed ${d.count === 1 || d.count === undefined ? "a file" : `${d.count} files`} from ${d.column ? `${d.table}.${d.column}` : `a deleted ${d.table} row`}${d.via === "ai" ? `, via ${d.client || "an AI tool"}` : ""}`;
    case "files_purged":
      return `Deleted ${plural(d.count, "removed file")} for good, after the 7 days they're kept`;
    case "file_ai_read":
      return `Let ${d.client || "an AI tool"} read the file "${d.name ?? "a file"}" in ${d.table}.${d.column}`;
    case "secret_set":
      return `Saved the secret ${d.name}`;
    case "secret_delete":
      return `Removed the secret ${d.name}`;
    case "proxy":
      return `Called ${d.host} with ${d.connector ? `the connector ${d.connector}` : `the secret ${d.secret}`} (${outcome(d.status)})`;
    case "notify": {
      const how = d.via === "api" ? " through the API" : d.via === "mcp" ? " through an AI tool" : "";
      const reach = d.sent ? `reached ${plural(d.sent, "device")}` : "reached no devices";
      const gone = d.removed ? `, removed ${plural(d.removed, "device")} that turned notifications off` : "";
      const failed = d.failed ? `, ${plural(d.failed, "device")} couldn't be reached` : "";
      return `Sent a notification to ${d.recipients === 1 ? "1 person" : `${d.recipients} people`}${how} (${reach}${gone}${failed})`;
    }
    case "gemini":
      return d.status === 200 ? `Asked Gemini${d.tokens ? ` (${d.tokens} tokens)` : ""}` : `Asked Gemini, which failed (${outcome(d.status, "no answer")})`;
    case "ai_build":
      return `Built it with ${d.builder ?? "AI"}${d.model ? ` (${d.model}` + (d.tokens ? `, ${d.tokens} tokens)` : ")") : ""}, using their own API key`;
    case "ai_edit":
      return `Changed it with ${d.builder ?? "AI"}${d.change ? `: "${d.change}"` : ""}`;
    case "feature_flag":
      return `Set ${d.feature ?? t} to ${d.state === "on" ? "on for everyone" : d.state === "admins" ? "admins only" : "off"}`;
    case "feature_flag_user_add":
      return `Turned ${d.feature ?? t} on for ${d.email}`;
    case "feature_flag_user_remove":
      return `Stopped turning ${d.feature ?? t} on for ${d.email} by name`;
    case "sheets": {
      const what = d.method === "GET" ? "Read from" : "Wrote to";
      return typeof d.status === "number" && d.status < 300 ? `${what} Google Sheets` : `${what} Google Sheets, which failed (${outcome(d.status, "no answer")})`;
    }
    case "connector_create":
      return `Made the connector ${d.connector}`;
    case "connector_update":
      return `Changed the connector ${d.connector}`;
    case "connector_key":
      return `Replaced the key for the connector ${d.connector}`;
    case "connector_delete":
      return `Deleted the connector ${d.connector}${d.apps ? ` (${plural(d.apps, "app")} stopped using it)` : ""}`;
    case "connector_move":
      return `Turned the saved key ${d.connector} into a connector${d.apps ? ` for ${plural(d.apps, "app")}` : ""}`;
    case "service_connect":
      return `Connected ${d.service ?? "a service"} for their apps`;
    case "service_limit":
      return `Set ${d.service ?? "a service"} to at most ${d.dailyLimit} calls a day across their apps`;
    case "service_disconnect":
      return `Disconnected ${d.service ?? "a service"}`;
    case "delete_site":
      return `Deleted the app ${t}`;
    case "namespace_create":
      return `Created the space ${t}`;
    case "namespace_editors":
      return `Set the editors of the space ${t} to ${list(d.editors) || "nobody"}`;
    case "namespace_delete":
      return `Deleted the space ${t} and ${plural(d.sites, "app")}`;
    case "user_delete":
      return `Deleted the account ${t}`;
    case "app_user_drop":
      return `Deleted an account that no app lists any more (${t})`;
    case "admin_grant":
      return `Made ${t} an admin`;
    case "admin_revoke":
      return `Removed admin access from ${t}`;
    case "waitlist_approve":
      return d.invited ? `Invited ${t}` : `Let ${t} in from the waitlist`;
    case "password_set":
      return "Set their password";
    case "oauth_connect":
      // With a siteId: connected to the app's own address for AI tools (spec step 5).
      return `Connected ${d.client ?? "an AI app"}${d.siteId ? " to this app" : ""}${d.access === "read" ? ", to look only" : ""}`;
    case "oauth_disconnect":
      return "Disconnected an AI app";
    case "automation_auto_paused":
      return `Paused the automation ${d.name ?? ""} after 10 failed runs in a row`;
    case "job_auto_paused":
      return `Paused the job ${d.name ?? ""} after 10 failed runs in a row`;
    case "gmail_grant": {
      const box = d.account ?? "a mailbox";
      if (!d.read && !d.send) return `Stopped this app using ${box}`;
      if (d.stoppedSending) return `Stopped this app sending from ${box} (it still handles new email)`;
      const what = [d.read || d.background ? "use" : "", d.send ? "send from" : ""].filter(Boolean).join(" and ");
      return `Let this app ${what || "use"} ${box}`;
    }
    case "gmail_ai":
      return d.on ? `Let AI tools see email details from ${d.account ?? "a mailbox"}` : `Stopped AI tools seeing email details from ${d.account ?? "a mailbox"}`;
    case "gmail_send":
      return `${d.status === "dry_run" ? "Drafted (live sending is off)" : d.status === "sent" ? "Sent" : `Tried to send (${d.status})`} an email from ${d.account ?? "their mailbox"} to ${plural(d.recipients, "recipient")}`;
    case "gmail_grant_removed":
      return `Stopped this app using ${d.account ?? "a mailbox"}${d.email && d.email !== d.account ? ` (the mailbox of ${d.email})` : ""}, because its person was removed from the app`;
    case "gmail_denied":
      if (d.operation === "send") return `Was refused sending an email from this app (${d.reason === "conversation" ? "a conversation they can't change" : d.reason === "role" ? "their role can't use a mailbox here" : "sending isn't allowed from their mailbox"})`;
      return `Was refused when giving this app ${d.account ?? "a mailbox"}`;
    case "gmail_import_start":
      return `Started importing past email from ${d.account ?? "a mailbox"}`;
    case "gmail_import_done":
      return `Imported past email from ${d.account ?? "a mailbox"}: ${d.added ?? 0} added, ${d.updated ?? 0} updated`;
    case "gmail_import_pause":
      return `Paused the import from ${d.account ?? "a mailbox"}`;
    case "gmail_import_resume":
      return `Resumed the import from ${d.account ?? "a mailbox"}`;
    case "gmail_import_cancel":
      return `Cancelled the import from ${d.account ?? "a mailbox"}: ${d.added ?? 0} added before it stopped`;
    case "gmail_import_undo":
      return `Undid the import from ${d.account ?? "a mailbox"}${d.kept ? `, keeping ${d.kept} changed since` : ""}`;
    case "job_pause":
      return `Paused the job ${d.name ?? ""}`;
    case "job_resume":
      return `Resumed the job ${d.name ?? ""}`;
    case "optout_add":
      return d.by === "formelab:reply" ? "Stopped emailing someone who replied asking to stop" : `Added an address to the opt-out list${d.reason ? ` (${d.reason})` : ""}`;
    case "optout_remove":
      return "Took an address off the opt-out list";
    case "automation_save_failed":
      return `The automation ${d.name ?? ""} couldn't save a record from an email (${d.error ?? "error"})`;
    default:
      return `${row.action}${t ? ` ${t}` : ""}`;
  }
}
