// Gmail, the first provider of Connections: a person at an allowed Workspace domain connects one or
// more mailboxes (Google sign-in with its own Internal OAuth client), grants each to their apps
// (read, send, run in the background), and those apps' automations run on new mail without anyone
// in the app (src/automations.ts). Read access is asked first; sending only when the person allows it.
//
// Tokens are encrypted at rest (AAD "connection:<id>:tokens"), used only by the background worker,
// and never sent to a browser, an app or an MCP client. Email content is never logged.
// Setup: GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET, GMAIL_ALLOWED_DOMAINS, redirect
// https://app.DOMAIN/connections/gmail/callback (docs/specs/2026-12-03-google-infrastructure-audit.md).
import type { Context } from "hono";
import { audit } from "./audit";
import { isListed } from "./auth";
import { sendEmail } from "./email";
import type { AppEnv, Env, User } from "./env";
import { now } from "./env";
import { err } from "./errors";
import { appOrigin } from "./hosts";
import { decryptSecret, encryptSecret } from "./secrets";
import { cookieHeader, readCookie } from "./session";
import { automationsHash, type Automations } from "./automationspec";
import { getSiteById, rulesOfSite, type SiteRow } from "./sites";
import { b64decode, b64encode, b64url, base32, escapeHtml, isEmail, normEmail, randomBytes, randomId, sha256Hex } from "./util";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
export const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const ID_SCOPES = "openid https://www.googleapis.com/auth/userinfo.email";
const STATE_COOKIE = "__Host-fl_gmail";
export const CALLBACK_PATH = "/connections/gmail/callback";
export const MAILBOXES_PER_PERSON = 3;
const TIMEOUT_MS = 15_000;
const BODY_MAX = 20_000;
const HISTORY_PAGES = 5;
const RECOVERY_MAX = 100;

export const gmailConfigured = (env: Env) => !!(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET);
const allowedDomains = (env: Env) =>
  (env.GMAIL_ALLOWED_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
const domainOf = (email: string) => normEmail(email).split("@")[1] ?? "";
/** Whether a person's Formelab account is at a domain allowed to connect Gmail (checked on the server, always). */
export const gmailEligible = (env: Env, email: string) => allowedDomains(env).includes(domainOf(email));
const redirectUri = (env: Env, requestUrl: string) => `${appOrigin(env, requestUrl)}${CALLBACK_PATH}`;

export interface ConnRow {
  id: string;
  owner_email: string;
  provider: string;
  account_email: string;
  scopes: string;
  iv: string;
  ciphertext: string;
  status: "active" | "needs_reconnect";
  history_id: string | null;
  lease_until: number | null;
  backoff_until: number | null;
  failures: number;
  last_error: string | null;
  last_poll_at: number | null;
  created_at: number;
  updated_at: number;
}

interface Tokens {
  refresh_token: string;
  access_token?: string;
  /** ms */
  expires_at?: number;
}

export const canSend = (c: Pick<ConnRow, "scopes">) => c.scopes.split(" ").includes(SEND_SCOPE);
const encryptTokens = (env: Env, id: string, t: Tokens) => encryptSecret(env, `connection:${id}`, "tokens", JSON.stringify(t));
const decryptTokens = async (env: Env, c: Pick<ConnRow, "id" | "iv" | "ciphertext">) => JSON.parse(await decryptSecret(env, `connection:${c.id}`, "tokens", c.iv, c.ciphertext)) as Tokens;

export const getConnection = (env: Env, id: string) => env.DB.prepare("SELECT * FROM connections WHERE id = ? AND provider = 'gmail'").bind(id).first<ConnRow>();
export async function ownConnection(env: Env, user: User, id: string): Promise<ConnRow> {
  const c = await getConnection(env, id);
  if (!c || c.owner_email !== user.email) throw err(404, "not_found", "That mailbox isn't connected to your account.", "Open Connected apps → Gmail to see your mailboxes.");
  return c;
}
export async function listMailboxes(env: Env, email: string): Promise<ConnRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM connections WHERE owner_email = ? AND provider = 'gmail' ORDER BY created_at").bind(email).all<ConnRow>();
  return results;
}

// ---------------------------------------------------------------------------
// Connecting: GET /connections/gmail/connect[?send=<connection id>] → Google → /connections/gmail/callback
// ---------------------------------------------------------------------------

/** Ties the sign-in to the browser session that started it, so a code can't be finished in another. */
const sessionTag = async (c: Context<AppEnv>) => (await sha256Hex(`gmail:${c.get("sessionId") ?? ""}:${c.get("user").email}`)).slice(0, 24);
const back = (outcome: string) => {
  const headers = new Headers({ location: `/connected/gmail?gmail=${outcome}`, "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(STATE_COOKIE, "", 0));
  return new Response(null, { status: 302, headers });
};

/** Sends the person to Google: read access for a new mailbox, or sending for one they have (?send=<id>). */
export async function gmailConnect(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  const user = c.get("user");
  if (!gmailConfigured(env)) throw err(503, "not_configured", "Gmail isn't set up on this Formelab yet.", "The Formelab admin needs to add the Gmail OAuth client.");
  if (!gmailEligible(env, user.email)) return back("not_allowed");
  const sendFor = c.req.query("send");
  let hint: string | null = null;
  if (sendFor) {
    hint = (await ownConnection(env, user, sendFor)).account_email;
  } else if ((await listMailboxes(env, user.email)).length >= MAILBOXES_PER_PERSON && !c.req.query("reconnect")) {
    return back("too_many");
  }
  const state = base32(randomBytes(20));
  const verifier = base32(randomBytes(32));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", env.GMAIL_CLIENT_ID!);
  url.searchParams.set("redirect_uri", redirectUri(env, c.req.url));
  url.searchParams.set("response_type", "code");
  // Incremental authorization: reading first; sending is added to the same grant only when asked.
  url.searchParams.set("scope", sendFor ? `${ID_SCOPES} ${SEND_SCOPE}` : `${ID_SCOPES} ${READ_SCOPE}`);
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent"); // always returns a refresh token
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (hint) url.searchParams.set("login_hint", hint);
  const domains = allowedDomains(env);
  if (domains.length === 1) url.searchParams.set("hd", domains[0]!);
  const headers = new Headers({ location: url.toString(), "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(STATE_COOKIE, [state, verifier, await sessionTag(c), sendFor ?? ""].join("."), 600));
  return new Response(null, { status: 302, headers });
}

interface IdClaims {
  iss?: string;
  aud?: string;
  email?: string;
  email_verified?: boolean;
  hd?: string;
}

/** The id_token's claims. It comes straight from Google's token endpoint over TLS (OIDC 3.1.3.7), so its signature needn't be checked, but its issuer and audience are. */
function idClaims(env: Env, idToken: string | undefined): IdClaims | null {
  try {
    const c = JSON.parse(new TextDecoder().decode(b64decode(idToken!.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")))) as IdClaims;
    if ((c.iss !== "https://accounts.google.com" && c.iss !== "accounts.google.com") || c.aud !== env.GMAIL_CLIENT_ID) return null;
    return c;
  } catch {
    return null;
  }
}

const revoke = (token: string) =>
  fetch(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);

/** Google sends the person back with a code: check who they are, then store the mailbox. */
export async function gmailCallback(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  const user = c.get("user");
  const [state, verifier, tag, sendFor] = (readCookie(c.req.raw, STATE_COOKIE) ?? "").split(".");
  if (c.req.query("error")) return back("denied");
  const code = c.req.query("code");
  if (!state || !verifier || state !== c.req.query("state") || tag !== (await sessionTag(c)) || !code || !gmailConfigured(env)) return back("expired");
  if (!gmailEligible(env, user.email)) return back("not_allowed");

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID!,
      client_secret: env.GMAIL_CLIENT_SECRET!,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri(env, c.req.url),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) {
    console.warn("gmail token exchange failed", res?.status ?? "network");
    return back("failed");
  }
  const t = await res.json<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string; id_token?: string }>();
  const claims = idClaims(env, t.id_token);
  const account = claims?.email ? normEmail(claims.email) : "";
  // Only verified accounts of an allowed Workspace domain (hd is set only for Workspace accounts).
  const domains = allowedDomains(env);
  if (!claims || !account || claims.email_verified !== true || !domains.includes(domainOf(account)) || !domains.includes((claims.hd ?? "").toLowerCase())) {
    await revoke(t.refresh_token ?? t.access_token);
    await audit(env, user.email, "gmail_refused", null, { reason: "account_not_allowed", domain: domainOf(account) || null });
    return back("not_allowed");
  }
  const scopes = (t.scope ?? "").split(" ").filter(Boolean);
  if (!t.refresh_token || !scopes.includes(READ_SCOPE) || (sendFor && !scopes.includes(SEND_SCOPE))) {
    if (!sendFor) await revoke(t.refresh_token ?? t.access_token);
    return back("scope");
  }

  const existing = await env.DB.prepare("SELECT * FROM connections WHERE owner_email = ? AND provider = 'gmail' AND account_email = ?").bind(user.email, account).first<ConnRow>();
  if (sendFor && existing?.id !== sendFor) {
    // Sending was allowed for another account than the mailbox it was asked for: keep nothing new.
    return back("wrong_account");
  }
  if (!existing && (await listMailboxes(env, user.email)).length >= MAILBOXES_PER_PERSON) {
    await revoke(t.refresh_token);
    return back("too_many");
  }
  const id = existing?.id ?? randomId("cn_");
  const enc = await encryptTokens(env, id, { refresh_token: t.refresh_token, access_token: t.access_token, expires_at: now() + t.expires_in * 1000 });
  const at = now();
  if (existing) {
    await env.DB.prepare(
      "UPDATE connections SET scopes = ?, iv = ?, ciphertext = ?, status = 'active', failures = 0, last_error = NULL, backoff_until = NULL, updated_at = ? WHERE id = ?",
    )
      .bind(scopes.join(" "), enc.iv, enc.ciphertext, at, id)
      .run();
  } else {
    // No cursor yet: the first poll takes the mailbox's current point, so nothing already there is handled.
    await env.DB.prepare(
      `INSERT INTO connections (id, owner_email, provider, account_email, scopes, iv, ciphertext, status, created_at, updated_at)
       VALUES (?, ?, 'gmail', ?, ?, ?, ?, 'active', ?, ?)`,
    )
      .bind(id, user.email, account, scopes.join(" "), enc.iv, enc.ciphertext, at, at)
      .run();
  }
  await audit(env, user.email, sendFor ? "gmail_send_allowed" : "service_connect", null, { service: "Gmail", account });
  return back(sendFor ? "send_allowed" : existing ? "reconnected" : "connected");
}

/** Disconnect: revoke at Google, cancel what was waiting to go out, forget the mailbox. */
export async function disconnectMailbox(env: Env, user: User, id: string): Promise<{ ok: true }> {
  const c = await ownConnection(env, user, id);
  try {
    await revoke((await decryptTokens(env, c)).refresh_token);
  } catch {
    /* revoking at Google is best effort; the tokens are deleted either way */
  }
  const at = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE outbox SET status = 'cancelled', error = 'Mailbox disconnected', updated_at = ? WHERE connection_id = ? AND status IN ('pending', 'uncertain', 'needs_review')").bind(at, id),
    env.DB.prepare("UPDATE automation_runs SET status = 'skipped', error = 'Mailbox disconnected', updated_at = ? WHERE connection_id = ? AND status IN ('pending', 'running', 'failed')").bind(at, id),
    env.DB.prepare("DELETE FROM gmail_messages WHERE connection_id = ?").bind(id),
    env.DB.prepare("DELETE FROM gmail_threads WHERE connection_id = ?").bind(id),
    env.DB.prepare("DELETE FROM connection_grants WHERE connection_id = ?").bind(id),
    env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id),
  ]);
  await audit(env, user.email, "service_disconnect", null, { service: "Gmail", account: c.account_email });
  return { ok: true };
}

/** On account deletion: every mailbox revoked and forgotten. */
export async function disconnectAll(env: Env, email: string) {
  for (const c of await listMailboxes(env, email)) await disconnectMailbox(env, { email, name: null, isAdmin: false, active: true }, c.id).catch(() => {});
}

/** The app's automations from its formelab.json ({} when none). */
export async function siteAutomations(env: Env, site: SiteRow): Promise<Automations> {
  const rules = await rulesOfSite(env, site);
  return (rules && "records" in rules && rules.automations) || {};
}

/**
 * What the owner approves when giving an app a mailbox: its automations and, once it has them, its
 * actions that send email and the jobs that run those actions (scheduled jobs spec, section 5).
 * Apps with neither keep the automations-only digest, so existing approvals stay valid.
 */
export async function approvalHash(env: Env, site: SiteRow): Promise<string> {
  const rules = await rulesOfSite(env, site);
  const has = rules && "records" in rules ? rules : null;
  const automations = has?.automations ?? {};
  const sending = Object.fromEntries(Object.entries(has?.actions ?? {}).filter(([, a]) => a.do.some((e) => e.email)));
  const jobs = Object.fromEntries(Object.entries(has?.jobs ?? {}).filter(([, j]) => Object.hasOwn(sending, j.action)));
  if (!Object.keys(sending).length) return automationsHash(automations);
  return automationsHash({ automations, sending, jobs } as unknown as Automations);
}

/**
 * Members' mailboxes (Gmail import spec, section 8): besides the app's owner, someone named on the
 * app (its allowed emails or editors) may offer their own mailbox to it. Only by name: an app open
 * to every Formelab member doesn't make everyone a member.
 */
export const mayOffer = (site: Pick<SiteRow, "owner_email" | "allowed_emails" | "editors">, email: string) =>
  site.owner_email === email || isListed(site.allowed_emails, email) || isListed(site.editors, email);

/** A grant is in use once the app's owner accepted it, and while its mailbox's owner may still offer it. */
export const grantUsable = (site: Pick<SiteRow, "owner_email" | "allowed_emails" | "editors">, mailboxOwner: string, g: { accepted_at?: number | null }) =>
  g.accepted_at !== null && g.accepted_at !== undefined && mayOffer(site, mailboxOwner);

/**
 * What an app may do with a mailbox, decided by the mailbox's owner: the app's owner for their own
 * apps, or a member offering theirs, which then waits for the app's owner to accept it.
 */
export async function setGrant(env: Env, user: User, id: string, siteId: string, body: Record<string, unknown>) {
  const c = await ownConnection(env, user, id);
  const site = await getSiteById(env, siteId);
  if (!site || !mayOffer(site, user.email)) throw err(404, "not_found", "That app isn't one you use.", "You can give a mailbox to your own apps, and offer it to apps you're named on.");
  const member = site.owner_email !== user.email;
  const cur = await env.DB.prepare("SELECT can_read, can_send, background, approved_hash, accepted_at FROM connection_grants WHERE connection_id = ? AND site_id = ?")
    .bind(id, siteId)
    .first<{ can_read: number; can_send: number; background: number; approved_hash: string | null; accepted_at: number | null }>();
  // Approving binds to the automations the owner was shown (their hash), never to whatever is live now.
  let approvedHash = cur?.approved_hash ?? null;
  if (body.approve !== undefined) {
    if (body.approve !== (await approvalHash(env, site))) {
      throw err(409, "automations_changed", "The app's automations changed since this page loaded.", "Reload the page, check them, and approve again.");
    }
    approvedHash = body.approve as string;
  }
  const flag = (k: string, was: number | undefined) => (body[k] === undefined ? (was ?? 0) : body[k] === true ? 1 : body[k] === false ? 0 : NaN);
  const g = { read: flag("read", cur?.can_read), send: flag("send", cur?.can_send), background: flag("background", cur?.background) };
  if (Object.values(g).some(Number.isNaN)) throw err(400, "bad_request", "read, send and background must be true or false.", "Send JSON like {\"read\": true}.");
  if (g.send && !canSend(c)) throw err(409, "send_not_allowed", "This mailbox hasn't allowed sending yet.", "Choose Allow sending for the mailbox first. Google asks you to confirm.");
  if ((g.send || g.background) && !g.read) throw err(400, "bad_request", "An app needs read access to send or run in the background.", "Turn on read access too.");
  const at = now();
  const widened = member && !!cur && ((g.read && !cur.can_read) || (g.send && !cur.can_send) || (g.background && !cur.background));
  const wasPolled = await env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ? AND can_read = 1 AND background = 1").bind(id).first();
  if (!g.read && !g.send && !g.background) {
    await env.DB.prepare("DELETE FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(id, siteId).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO connection_grants (connection_id, site_id, can_read, can_send, background, approved_hash, created_at, updated_at, accepted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?6, ?6, ?8)
       ON CONFLICT(connection_id, site_id) DO UPDATE SET can_read = ?3, can_send = ?4, background = ?5, approved_hash = ?7, updated_at = ?6,
         accepted_at = CASE WHEN ?9 THEN NULL ELSE accepted_at END`,
    )
      // The owner's own mailbox is in use at once; a member's waits for the owner to accept it, and
      // again whenever the member widens what it allows (sending, the background): the owner accepted less.
      .bind(id, siteId, g.read, g.send, g.background, at, approvedHash, member ? null : at, widened ? 1 : 0)
      .run();
    if (member && (!cur || (widened && cur.accepted_at !== null))) await tellOfferedTo(env, site, user.email, c.account_email);
  }
  // A mailbox nobody polled starts again from its current point: nothing from the gap is handled.
  if (!wasPolled && g.read && g.background) await env.DB.prepare("UPDATE connections SET history_id = NULL WHERE id = ?").bind(id).run();
  await audit(env, user.email, "gmail_grant", `${site.namespace}/${site.mount_path}`, { siteId, account: c.account_email, ...g, ...(member ? { member: true } : {}) });
  return { ok: true, read: !!g.read, send: !!g.send, background: !!g.background, accepted: member ? (cur?.accepted_at ?? null) !== null : true };
}

/** The app's owner hears that a member offered a mailbox (once per offer). */
async function tellOfferedTo(env: Env, site: SiteRow, member: string, account: string) {
  const app = site.title || site.mount_path || site.namespace;
  const url = `${appOrigin(env)}/apps/${encodeURIComponent(site.id)}`;
  const text = `${member} offered their mailbox ${account} to ${app}. Until you accept it, nothing from it reaches the app.`;
  await sendEmail(env, { to: site.owner_email, subject: `${member} offered a mailbox to ${app}`, text: `${text}\n\n${url}`, html: `<p>${escapeHtml(text)}</p><p><a href="${url}">Review it</a></p>` }).catch(() => {});
}

/** Members' mailboxes offered to an app, for its owner (address and state only, never mail). */
export async function offeredMailboxes(env: Env, site: SiteRow) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.account_email, c.owner_email, c.status, c.scopes, g.can_read, g.can_send, g.background, g.accepted_at
       FROM connection_grants g JOIN connections c ON c.id = g.connection_id
      WHERE g.site_id = ? AND c.owner_email <> ? ORDER BY g.created_at`,
  )
    .bind(site.id, site.owner_email)
    
    .all<{ id: string; account_email: string; owner_email: string; status: string; scopes: string; can_read: number; can_send: number; background: number; accepted_at: number | null }>();
  return results.map((r) => ({
    id: r.id,
    account: r.account_email,
    member: r.owner_email,
    accepted: r.accepted_at !== null,
    onApp: mayOffer(site, r.owner_email),
    background: !!(r.can_read && r.background),
    send: !!r.can_send && canSend(r),
    reconnect: r.status !== "active",
  }));
}

/** The app's owner accepts a member's mailbox, or removes it (accepted or not). */
export async function decideMailbox(env: Env, user: User, siteId: string, connectionId: string, accept: boolean) {
  const site = await getSiteById(env, siteId);
  if (!site || site.owner_email !== user.email) throw err(404, "not_found", "That app isn't yours.", "Only an app's owner can accept or remove a mailbox.");
  const row = await env.DB.prepare(
    "SELECT c.account_email, c.owner_email, g.accepted_at FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE g.site_id = ? AND g.connection_id = ?",
  )
    .bind(siteId, connectionId)
    .first<{ account_email: string; owner_email: string; accepted_at: number | null }>();
  if (!row || row.owner_email === user.email) throw err(404, "not_found", "No one offered that mailbox to this app.", "Reload the page.");
  const where = `${site.namespace}/${site.mount_path}`;
  if (accept) {
    if (!mayOffer(site, row.owner_email)) throw err(409, "not_on_app", `${row.owner_email} isn't on this app any more.`, "Add them to the app first, or remove the mailbox.");
    await env.DB.prepare("UPDATE connection_grants SET accepted_at = COALESCE(accepted_at, ?), updated_at = ? WHERE site_id = ? AND connection_id = ?").bind(now(), now(), siteId, connectionId).run();
    await audit(env, user.email, "gmail_member_accept", where, { siteId, account: row.account_email, member: row.owner_email });
  } else {
    await env.DB.batch([
      env.DB.prepare("UPDATE outbox SET status = 'cancelled', error = 'Mailbox removed from the app', updated_at = ? WHERE connection_id = ? AND site_id = ? AND status IN ('pending', 'uncertain', 'needs_review')").bind(now(), connectionId, siteId),
      env.DB.prepare("UPDATE automation_runs SET status = 'skipped', error = 'Mailbox removed from the app', updated_at = ? WHERE connection_id = ? AND site_id = ? AND status IN ('pending', 'running', 'failed')").bind(now(), connectionId, siteId),
      env.DB.prepare("DELETE FROM connection_grants WHERE site_id = ? AND connection_id = ?").bind(siteId, connectionId),
    ]);
    await audit(env, user.email, "gmail_member_remove", where, { siteId, account: row.account_email, member: row.owner_email });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The Gmail API, for the background worker
// ---------------------------------------------------------------------------

/** A Gmail error with its HTTP status (0: no answer) and Google's reason; never any content. */
export class GmailError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(`gmail ${status} ${reason}`);
  }
  get rateLimited() {
    return this.status === 429 || (this.status === 403 && /rateLimit|quota/i.test(this.reason));
  }
}

/** One mailbox's working session in a tick: its token and how many Gmail calls it made. */
export interface Session {
  env: Env;
  conn: ConnRow;
  token: string | null;
  calls: number;
}

async function markReconnect(env: Env, conn: ConnRow) {
  await env.DB.prepare("UPDATE connections SET status = 'needs_reconnect', last_error = 'Google no longer accepts the saved sign-in', updated_at = ? WHERE id = ?").bind(now(), conn.id).run();
  conn.status = "needs_reconnect";
}

/** A valid access token, refreshed (and saved) when about to expire. Revoked sign-ins mark the mailbox needs_reconnect. */
async function token(s: Session, force = false): Promise<string> {
  const { env, conn } = s;
  const t = await decryptTokens(env, conn);
  if (!force && t.access_token && (t.expires_at ?? 0) > now() + 60_000) return (s.token = t.access_token);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GMAIL_CLIENT_ID ?? "", client_secret: env.GMAIL_CLIENT_SECRET ?? "", refresh_token: t.refresh_token, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => null);
  if (!res) throw new GmailError(0, "token_unreachable");
  if (!res.ok) {
    const reason = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "";
    if (res.status === 400 || res.status === 401) {
      await markReconnect(env, conn);
      throw new GmailError(401, reason || "invalid_grant");
    }
    throw new GmailError(res.status, "token_refresh_failed");
  }
  const n = await res.json<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string }>();
  const enc = await encryptTokens(env, conn.id, { refresh_token: n.refresh_token ?? t.refresh_token, access_token: n.access_token, expires_at: now() + n.expires_in * 1000 });
  await env.DB.prepare("UPDATE connections SET iv = ?, ciphertext = ?, updated_at = ? WHERE id = ?").bind(enc.iv, enc.ciphertext, now(), conn.id).run();
  conn.iv = enc.iv;
  conn.ciphertext = enc.ciphertext;
  return (s.token = n.access_token);
}

async function api<T>(s: Session, path: string, init: RequestInit = {}, retried = false): Promise<T> {
  const bearer = s.token ?? (await token(s));
  let res: Response;
  try {
    res = await fetch(API + path, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    s.calls++;
    throw new GmailError(0, "network");
  }
  s.calls++;
  if (res.status === 401 && !retried) {
    await token(s, true);
    return api(s, path, init, true);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { errors?: { reason?: string }[]; status?: string } };
    if (res.status === 401) await markReconnect(s.env, s.conn);
    throw new GmailError(res.status, body.error?.errors?.[0]?.reason ?? body.error?.status ?? "error");
  }
  return res.json<T>();
}

export interface NewMessage {
  id: string;
  threadId: string;
}

/** The mailbox's current history point (where a new or recovered cursor starts). */
export const currentHistoryId = async (s: Session) => (await api<{ historyId: string }>(s, "/profile")).historyId;

/**
 * INBOX messages added since `start`, oldest first, and the cursor to store next. Pages are capped:
 * a long gap is finished on the next ticks. A cursor Google no longer has throws GmailError 404.
 */
export async function messagesSince(s: Session, start: string): Promise<{ added: NewMessage[]; cursor: string }> {
  const added: NewMessage[] = [];
  let pageToken: string | undefined;
  let cursor = start;
  for (let page = 0; page < HISTORY_PAGES; page++) {
    const q = new URLSearchParams({ startHistoryId: start, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100" });
    if (pageToken) q.set("pageToken", pageToken);
    const r = await api<{ history?: { id: string; messagesAdded?: { message: NewMessage & { labelIds?: string[] } }[] }[]; nextPageToken?: string; historyId: string }>(s, `/history?${q}`);
    for (const h of r.history ?? []) {
      for (const m of h.messagesAdded ?? []) if (m.message.labelIds?.includes("INBOX") ?? true) added.push({ id: m.message.id, threadId: m.message.threadId });
      cursor = h.id;
    }
    pageToken = r.nextPageToken;
    if (!pageToken) return { added, cursor: r.historyId };
  }
  return { added, cursor };
}

/** Bounded recovery after a lost cursor: INBOX messages since `sinceMs` (at most 100), and a fresh cursor. */
export async function recover(s: Session, sinceMs: number): Promise<{ added: NewMessage[]; cursor: string }> {
  const cursor = await currentHistoryId(s);
  const q = new URLSearchParams({ q: `in:inbox after:${Math.floor(sinceMs / 1000)}`, maxResults: String(RECOVERY_MAX) });
  const r = await api<{ messages?: NewMessage[] }>(s, `/messages?${q}`);
  return { added: (r.messages ?? []).reverse(), cursor };
}

export interface Mail {
  id: string;
  threadId: string;
  internalDate: number;
  labelIds: string[];
  from: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  replyToEmail: string;
  to: string;
  subject: string;
  date: string;
  messageId: string;
  references: string;
  snippet: string;
  body: string;
}

type Part = { mimeType?: string; headers?: { name: string; value: string }[]; body?: { data?: string }; parts?: Part[] };

export async function getMessage(s: Session, id: string): Promise<Mail> {
  const m = await api<{ id: string; threadId: string; internalDate?: string; labelIds?: string[]; snippet?: string; payload?: Part }>(s, `/messages/${encodeURIComponent(id)}?format=full`);
  return parseMessage(m);
}

/**
 * The search for a Gmail import (Gmail import spec, section 4), built only from the owner's choices:
 * dates, and senders as domains or addresses (anything else is refused). Sent, Spam and Trash are
 * left out (decision 3); the rest of the mailbox is searched, archived mail included.
 */
export function importQuery(afterMs: number, beforeMs: number, senders: string[]): string {
  const ok = /^(?:[a-z0-9._%+-]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
  const list = senders.map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.some((x) => !ok.test(x))) throw new Error("senders must be domains like zillow.com or email addresses");
  return `after:${Math.floor(afterMs / 1000)} before:${Math.floor(beforeMs / 1000)} from:(${list.join(" OR ")}) -in:sent -in:spam -in:trash`;
}

/** One page of thread ids matching `q` (up to 100), and the next page's token. */
export async function threadsList(s: Session, q: string, pageToken?: string | null): Promise<{ ids: string[]; next: string | null }> {
  const p = new URLSearchParams({ q, maxResults: "100" });
  if (pageToken) p.set("pageToken", pageToken);
  const r = await api<{ threads?: { id: string }[]; nextPageToken?: string }>(s, `/threads?${p}`);
  return { ids: (r.threads ?? []).map((t) => t.id), next: r.nextPageToken ?? null };
}

/** A thread's messages, oldest first. */
export async function getThread(s: Session, id: string): Promise<Mail[]> {
  const t = await api<{ messages?: { id: string; threadId: string; internalDate?: string; labelIds?: string[]; snippet?: string; payload?: Part }[] }>(s, `/threads/${encodeURIComponent(id)}?format=full`);
  return (t.messages ?? []).map(parseMessage).sort((x, y) => x.internalDate - y.internalDate);
}

/** The latest message of a thread, to reply to it: its Message-ID and References (built for the reply). */
export async function threadHeaders(s: Session, threadId: string): Promise<{ messageId: string | null; references: string | null }> {
  const t = await api<{ messages?: { payload?: Part }[] }>(s, `/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`);
  const last = t.messages?.[t.messages.length - 1];
  const header = (n: string) => last?.payload?.headers?.find((h) => h.name.toLowerCase() === n)?.value ?? null;
  const id = header("message-id");
  if (!id) return { messageId: null, references: null };
  const refs = header("references");
  return { messageId: id, references: refs ? `${refs} ${id}` : id };
}

/** Sends a raw RFC 822 message (base64url), in `threadId` when given. Returns Gmail's message id. */
export async function sendRaw(s: Session, raw: string, threadId: string | null): Promise<{ id: string; threadId: string }> {
  return api(s, "/messages/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(threadId ? { raw, threadId } : { raw }) });
}

/**
 * Looks in Sent for the email carrying X-Formelab-Send-Id `sendId` (Gmail replaces our Message-ID,
 * so our own header is the reliable mark). Searches by recipient and time, then checks the header.
 */
export async function findSent(s: Session, to: string, sinceMs: number, sendId: string): Promise<string | null> {
  const q = new URLSearchParams({ q: `in:sent to:${to} after:${Math.floor(sinceMs / 1000) - 60}`, maxResults: "20" });
  const list = await api<{ messages?: { id: string }[] }>(s, `/messages?${q}`);
  for (const m of list.messages ?? []) {
    const meta = await api<{ payload?: Part }>(s, `/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=X-Formelab-Send-Id`);
    if (header(meta.payload, "x-formelab-send-id") === sendId) return m.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// MIME
// ---------------------------------------------------------------------------

const header = (p: Part | undefined, name: string) => p?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";

function bytesOf(data: string): Uint8Array {
  const b = data.replace(/-/g, "+").replace(/_/g, "/");
  return b64decode(b + "=".repeat((4 - (b.length % 4)) % 4));
}

function decodeText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset="?([^";\s]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Decodes RFC 2047 encoded words (=?UTF-8?B?...?=) in a header. */
export function decodeHeader(v: string): string {
  return v.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=(\s+(?==\?))?/gi, (_, cs: string, enc: string, text: string) => {
    try {
      const bytes = enc.toLowerCase() === "b" ? b64decode(text) : new Uint8Array([...text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))].map((ch) => ch.charCodeAt(0)));
      return decodeText(bytes, `charset=${cs}`);
    } catch {
      return text;
    }
  });
}

/** "Ada Lovelace <ada@example.com>" → name and lowercase email (the first address). */
export function parseAddress(v: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(v);
  const email = normEmail(m ? m[2]! : (/[^\s,;<>"]+@[^\s,;<>"]+/.exec(v)?.[0] ?? ""));
  return { name: (m?.[1] ?? "").trim(), email: isEmail(email) ? email : "" };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (all, ent: string) => {
      if (ent[0] === "#") {
        const n = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
      }
      return ENTITIES[ent.toLowerCase()] ?? all;
    });
}

/** Lead emails pad text with invisible characters that break matching; drop them and tidy spaces. */
export function normalizeText(t: string): string {
  return t
    .replace(/[​-‍⁠﻿­͏]/g, "")
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, BODY_MAX);
}

function findPart(p: Part | undefined, type: string): Part | undefined {
  if (!p) return undefined;
  if ((p.mimeType ?? "").toLowerCase() === type && p.body?.data) return p;
  for (const c of p.parts ?? []) {
    const f = findPart(c, type);
    if (f) return f;
  }
  return undefined;
}

export function parseMessage(m: { id: string; threadId: string; internalDate?: string; labelIds?: string[]; snippet?: string; payload?: Part }): Mail {
  const p = m.payload;
  const h = (n: string) => decodeHeader(header(p, n));
  const from = parseAddress(h("from"));
  const replyTo = parseAddress(h("reply-to"));
  const plain = findPart(p, "text/plain");
  const html = plain ? undefined : findPart(p, "text/html");
  const part = plain ?? html;
  let body = "";
  if (part?.body?.data) {
    const text = decodeText(bytesOf(part.body.data), header(part, "content-type"));
    body = html ? htmlToText(text) : text;
  }
  return {
    id: m.id,
    threadId: m.threadId,
    internalDate: Number(m.internalDate ?? 0),
    labelIds: m.labelIds ?? [],
    from: h("from"),
    fromEmail: from.email,
    fromName: from.name,
    replyTo: h("reply-to"),
    replyToEmail: replyTo.email || from.email,
    to: h("to"),
    subject: h("subject"),
    date: h("date"),
    messageId: header(p, "message-id").trim(),
    references: header(p, "references").trim(),
    snippet: normalizeText(m.snippet ?? ""),
    body: normalizeText(body),
  };
}

/** One header line's value: no line breaks (header injection), encoded when not plain ASCII. */
function headerValue(v: string): string {
  const flat = v.replace(/[\r\n]+/g, " ").trim();
  return /[^\x20-\x7e]/.test(flat) ? `=?UTF-8?B?${b64encode(new TextEncoder().encode(flat))}?=` : flat;
}

/** A plain-text email as Gmail's raw (base64url RFC 822), threaded by In-Reply-To and References. */
export function buildRaw(o: { from: string; to: string; subject: string; body: string; inReplyTo?: string | null; references?: string | null; sendId: string }): string {
  if (!isEmail(o.to) || !isEmail(o.from)) throw err(400, "bad_address", "The email address isn't valid.", "Check the reply's to.");
  const id = (v: string | null | undefined) => (v ? v.replace(/[\r\n]+/g, " ").trim() : "");
  const lines = [`From: ${o.from}`, `To: ${o.to}`, `Subject: ${headerValue(o.subject)}`];
  if (id(o.inReplyTo)) lines.push(`In-Reply-To: ${id(o.inReplyTo)}`, `References: ${`${id(o.references)} ${id(o.inReplyTo)}`.trim()}`);
  lines.push(`X-Formelab-Send-Id: ${o.sendId}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "");
  const body = b64encode(new TextEncoder().encode(o.body)).replace(/.{76}/g, "$&\r\n");
  return b64url(new TextEncoder().encode(lines.join("\r\n") + "\r\n" + body));
}
