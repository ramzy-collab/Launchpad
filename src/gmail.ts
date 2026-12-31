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
import type { AppEnv, Env, User } from "./env";
import { now } from "./env";
import { err } from "./errors";
import { aiOrigin, appOrigin, siteOrigin } from "./hosts";
import { getUser } from "./auth";
import { appAccess } from "./members";
import { aiMailOffered, mailAiChoices, rememberMailSource, revokeMailAi, setMailAiChoice } from "./gmailai";
import { flagOnForOwner } from "./flags";
import { safeReturn } from "./login";
import { notFoundPage, plainPage } from "./serve";
import { decryptSecret, encryptSecret } from "./secrets";
import { cookieHeader, readCookie } from "./session";
import { assigneeField, automationsHash, type Automations } from "./automationspec";
import { getNamespace, getSiteByHostLabel, getSiteById, rulesOfSite, type SiteRow } from "./sites";
import { cancelImport, describeImport, IMPORT, importGoing, importHints, isoDay, listImports, setImportPaused, startCheck, startImport, undoImport } from "./gmailimport";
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
/** On an app's own host: only a redirect to its people's Gmail page on Formelab's origin (gmailPagePath). */
export const APP_PAGE = "/_platform/gmail";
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
/** Back to `path` with ?gmail=<outcome>, the sign-in cookie cleared. */
function backTo(path: string, outcome: string) {
  const u = new URL(path, "https://back.invalid");
  u.searchParams.set("gmail", outcome);
  const headers = new Headers({ location: u.pathname + u.search, "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(STATE_COOKIE, "", 0));
  return new Response(null, { status: 302, headers });
}
const back = (outcome: string) => backTo("/connected/gmail", outcome);

/** A sign-in's state: random, led by the app's host label when an app started it (the callback relay reads it). */
const STATE_RE = /^(?:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.)?[a-z2-7]{32}$/;
/** What an app's sign-in carries through Google: where to go back to, and the automations the person approved. */
interface Carry {
  ret?: string;
  approve?: string;
}

/** Sends the person to Google: read access for a new mailbox, or sending for one they have (`sendFor`). */
async function startSignIn(c: Context<AppEnv>, o: { sendFor: string | null; backPath: string; label?: string; carry?: Carry }): Promise<Response> {
  const env = c.env;
  const user = c.get("user");
  if (!gmailConfigured(env)) throw err(503, "not_configured", "Gmail isn't set up on this Formelab yet.", "The Formelab admin needs to add the Gmail OAuth client.");
  if (!gmailEligible(env, user.email)) return backTo(o.backPath, "not_allowed");
  let hint: string | null = null;
  if (o.sendFor) {
    hint = (await ownConnection(env, user, o.sendFor)).account_email;
  } else if ((await listMailboxes(env, user.email)).length >= MAILBOXES_PER_PERSON && !c.req.query("reconnect")) {
    return backTo(o.backPath, "too_many");
  }
  const random = base32(randomBytes(20));
  const state = o.label ? `${o.label}.${random}` : random;
  const verifier = base32(randomBytes(32));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const url = new URL(AUTH_URL);
  url.searchParams.set("client_id", env.GMAIL_CLIENT_ID!);
  url.searchParams.set("redirect_uri", redirectUri(env, c.req.url));
  url.searchParams.set("response_type", "code");
  // Incremental authorization: reading first; sending is added to the same grant only when asked.
  url.searchParams.set("scope", o.sendFor ? `${ID_SCOPES} ${SEND_SCOPE}` : `${ID_SCOPES} ${READ_SCOPE}`);
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent"); // always returns a refresh token
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (hint) url.searchParams.set("login_hint", hint);
  const domains = allowedDomains(env);
  if (domains.length === 1) url.searchParams.set("hd", domains[0]!);
  const carry = o.carry ? b64url(new TextEncoder().encode(JSON.stringify(o.carry))) : "";
  const headers = new Headers({ location: url.toString(), "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(STATE_COOKIE, [state, verifier, await sessionTag(c), o.sendFor ?? "", carry].join("~"), 600));
  return new Response(null, { status: 302, headers });
}

/** GET /connections/gmail/connect[?send=<connection id>]: the owner's own page. */
export const gmailConnect = (c: Context<AppEnv>) => startSignIn(c, { sendFor: c.req.query("send") ?? null, backPath: "/connected/gmail" });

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

function readCarry(raw: string | undefined): Carry {
  try {
    return raw ? (JSON.parse(new TextDecoder().decode(b64decode(raw.replace(/-/g, "+").replace(/_/g, "/")))) as Carry) : {};
  } catch {
    return {};
  }
}

/** Google sent the person back with a code: check who they are, then store the mailbox. */
async function finishSignIn(c: Context<AppEnv>): Promise<{ outcome: string; id?: string; carry: Carry }> {
  const env = c.env;
  const user = c.get("user");
  const [state, verifier, tag, sendFor, carryRaw] = (readCookie(c.req.raw, STATE_COOKIE) ?? "").split("~");
  const carry = readCarry(carryRaw);
  if (c.req.query("error")) return { outcome: "denied", carry };
  const code = c.req.query("code");
  if (!state || !verifier || state !== c.req.query("state") || tag !== (await sessionTag(c)) || !code || !gmailConfigured(env)) return { outcome: "expired", carry };
  if (!gmailEligible(env, user.email)) return { outcome: "not_allowed", carry };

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
    return { outcome: "failed", carry };
  }
  const t = await res.json<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string; id_token?: string }>();
  const claims = idClaims(env, t.id_token);
  const account = claims?.email ? normEmail(claims.email) : "";
  // Only verified accounts of an allowed Workspace domain (hd is set only for Workspace accounts).
  const domains = allowedDomains(env);
  if (!claims || !account || claims.email_verified !== true || !domains.includes(domainOf(account)) || !domains.includes((claims.hd ?? "").toLowerCase())) {
    await revoke(t.refresh_token ?? t.access_token);
    await audit(env, user.email, "gmail_refused", null, { reason: "account_not_allowed", domain: domainOf(account) || null });
    return { outcome: "not_allowed", carry };
  }
  const scopes = (t.scope ?? "").split(" ").filter(Boolean);
  if (!t.refresh_token || !scopes.includes(READ_SCOPE) || (sendFor && !scopes.includes(SEND_SCOPE))) {
    if (!sendFor) await revoke(t.refresh_token ?? t.access_token);
    return { outcome: "scope", carry };
  }

  const existing = await env.DB.prepare("SELECT * FROM connections WHERE owner_email = ? AND provider = 'gmail' AND account_email = ?").bind(user.email, account).first<ConnRow>();
  if (sendFor && existing?.id !== sendFor) {
    // Sending was allowed for another account than the mailbox it was asked for: keep nothing new.
    return { outcome: "wrong_account", carry };
  }
  if (!existing && (await listMailboxes(env, user.email)).length >= MAILBOXES_PER_PERSON) {
    await revoke(t.refresh_token);
    return { outcome: "too_many", carry };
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
    // The same person's same Google account again: its apps' threads from before the disconnect come back.
    await env.DB.batch([
      env.DB.prepare("UPDATE gmail_threads SET connection_id = ? WHERE connection_id = ?").bind(id, keptThreads(user.email, account)),
      env.DB.prepare("UPDATE gmail_rfc_ids SET connection_id = ? WHERE connection_id = ?").bind(id, keptThreads(user.email, account)),
    ]);
  }
  await audit(env, user.email, sendFor ? "gmail_send_allowed" : "service_connect", null, { service: "Gmail", account });
  return { outcome: sendFor ? "send_allowed" : existing ? "reconnected" : "connected", id, carry };
}

/** GET /connections/gmail/callback: the owner's own page. */
export const gmailCallback = async (c: Context<AppEnv>) => back((await finishSignIn(c)).outcome);

/**
 * Before sign-in on app.DOMAIN: Google returns every sign-in to the one registered address. One started
 * from an app's Gmail page (its state leads with the app's host label) goes on to that page's callback
 * on Formelab's own origin, untouched, where the cookie it set is checked. Never to the app's host: no
 * app code sees Google's code. Nothing is shown here, and no web app session is needed.
 */
export async function gmailRelay(c: Context<AppEnv>, next: () => Promise<void>) {
  if (!STATE_RE.exec(c.req.query("state") ?? "")?.[1]) return next();
  return c.redirect(`${aiOrigin(c.env, c.req.url)}/app-gmail/callback${new URL(c.req.url).search}`, 302);
}

/**
 * The threads apps handled in a mailbox are kept this long after a disconnect, under this key, so the same
 * person reconnecting the same Google account gets them back (formelab.gmail.send keeps a lead's thread,
 * replies in it start reply automations). Thread ids only, never content; nothing else uses them.
 */
export const KEPT_THREADS_MS = 90 * 86_400_000;
const keptThreads = (owner: string, account: string) => `gone:${owner}:${account}`;

/** Disconnect: revoke at Google, cancel what was waiting to go out, forget the mailbox (its apps' thread ids are kept, see KEPT_THREADS_MS). */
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
    revokeMailAi(env, c.owner_email, c.account_email),
    // An earlier disconnect's kept threads give way to this one's.
    env.DB.prepare("DELETE FROM gmail_threads WHERE connection_id = ?").bind(keptThreads(c.owner_email, c.account_email)),
    env.DB.prepare("UPDATE gmail_threads SET connection_id = ?, created_at = ? WHERE connection_id = ?").bind(keptThreads(c.owner_email, c.account_email), at, id),
    // Its emails' Message-IDs too (they keep linking replies to their conversations until they expire with the threads).
    env.DB.prepare("DELETE FROM gmail_rfc_ids WHERE connection_id = ?").bind(keptThreads(c.owner_email, c.account_email)),
    env.DB.prepare("UPDATE gmail_rfc_ids SET connection_id = ?, created_at = ? WHERE connection_id = ?").bind(keptThreads(c.owner_email, c.account_email), at, id),
    env.DB.prepare("DELETE FROM connection_grants WHERE connection_id = ?").bind(id),
    env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id),
  ]);
  await audit(env, user.email, "service_disconnect", null, { service: "Gmail", account: c.account_email });
  return { ok: true };
}

/** On account deletion: every mailbox revoked and forgotten. */
export async function disconnectAll(env: Env, email: string) {
  for (const c of await listMailboxes(env, email)) {
    await disconnectMailbox(env, { email, name: null, isAdmin: false, active: true }, c.id).catch(() => {});
    await env.DB.prepare("DELETE FROM gmail_rfc_ids WHERE connection_id = ?").bind(c.id).run(); // if the disconnect failed
  }
  // A deleted account keeps nothing for a reconnect that can't come.
  const prefix = keptThreads(email, "");
  await env.DB.batch([
    // What apps saved from their email stays, so it stays hidden from AI tools: no address is kept.
    env.DB.prepare("UPDATE app_mail_sources SET owner = 'deleted:' || lower(hex(randomblob(8))), account = '', ai_read = 0 WHERE owner = ?").bind(email),
    env.DB.prepare("DELETE FROM gmail_threads WHERE substr(connection_id, 1, ?) = ?").bind(prefix.length, prefix),
    env.DB.prepare("DELETE FROM gmail_rfc_ids WHERE substr(connection_id, 1, ?) = ?").bind(prefix.length, prefix),
  ]);
}

/** The app's automations from its formelab.json ({} when none). */
export async function siteAutomations(env: Env, site: SiteRow): Promise<Automations> {
  const rules = await rulesOfSite(env, site);
  return (rules && "records" in rules && rules.automations) || {};
}

const NO_USE = { ok: false, send: false } as const;

/**
 * Whether `email` may use their own mailbox in this app, and send from it: the app's owner always;
 * anyone else only while they can open the app and their role is in its formelab.json "mailboxes"
 * (editors count). Checked again at every grant, poll, run and send, so losing access stops it.
 */
export async function mailboxUse(env: Env, site: SiteRow, email: string): Promise<{ ok: boolean; send: boolean }> {
  if (site.owner_email === email) return { ok: true, send: true };
  const rules = await rulesOfSite(env, site);
  const m = rules && "records" in rules ? rules.mailboxes : undefined;
  if (!m) return NO_USE;
  const [ns, person] = await Promise.all([getNamespace(env, site.namespace), getUser(env, email)]);
  if (!ns || !person) return NO_USE;
  const a = await appAccess(env, site, ns, person);
  if (!a.allowed || !(a.manages || (a.role !== null && m.roles.includes(a.role)))) return NO_USE;
  return { ok: true, send: !!m.send };
}

/**
 * What the owner approves when giving an app a mailbox: its automations and, once it has them, its
 * actions that send email and the jobs that run those actions (scheduled jobs spec, section 5).
 * Apps with neither keep the automations-only digest, so existing approvals stay valid.
 */
/** The app's actions that send email, and the scheduled jobs that run them (they can send with nobody in the app). */
async function emailingOf(env: Env, site: SiteRow) {
  const rules = await rulesOfSite(env, site);
  const has = rules && "records" in rules ? rules : null;
  const sending = Object.fromEntries(Object.entries(has?.actions ?? {}).filter(([, a]) => a.do.some((e) => e.email)));
  const jobs = Object.fromEntries(Object.entries(has?.jobs ?? {}).filter(([, j]) => Object.hasOwn(sending, j.action)));
  return { automations: has?.automations ?? {}, sending, jobs };
}

export async function approvalHash(env: Env, site: SiteRow): Promise<string> {
  const { automations, sending, jobs } = await emailingOf(env, site);
  if (!Object.keys(sending).length) return automationsHash(automations);
  return automationsHash({ automations, sending, jobs } as unknown as Automations);
}

/** What an app may do with a mailbox. Only the mailbox's owner decides, for an app they own or may bring it to. */
export async function setGrant(env: Env, user: User, id: string, siteId: string, body: Record<string, unknown>) {
  const c = await ownConnection(env, user, id);
  const site = await getSiteById(env, siteId);
  // Taking the AI choice back always works for your own mailbox, whatever else changed since.
  if (body.ai === false && site && ["read", "send", "background", "approve"].every((k) => body[k] === undefined)) {
    await revokeMailAi(env, c.owner_email, c.account_email, siteId).run();
    await audit(env, user.email, "gmail_ai", `${site.namespace}/${site.mount_path}`, { siteId, account: c.account_email, on: false });
    return { ok: true, ai: false };
  }
  const use = site ? await mailboxUse(env, site, user.email) : NO_USE;
  if (!site || !use.ok) {
    if (site) await audit(env, user.email, "gmail_denied", `${site.namespace}/${site.mount_path}`, { siteId, account: c.account_email, operation: "grant" });
    throw err(404, "not_found", "That app isn't yours.", "Only an app's owner, or people its access rules let bring a mailbox, can give it one.");
  }
  const cur = await env.DB.prepare("SELECT can_read, can_send, background, approved_hash FROM connection_grants WHERE connection_id = ? AND site_id = ?")
    .bind(id, siteId)
    .first<{ can_read: number; can_send: number; background: number; approved_hash: string | null }>();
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
  if (g.send && !use.send) throw err(403, "not_allowed", "This app doesn't let its people send from their own mailbox.", 'Its owner can allow it with "send": true under "mailboxes" in formelab.json.');
  if (g.send && !canSend(c)) throw err(409, "send_not_allowed", "This mailbox hasn't allowed sending yet.", "Choose Allow sending for the mailbox first. Google asks you to confirm.");
  if ((g.send || g.background) && !g.read) throw err(400, "bad_request", "An app needs read access to send or run in the background.", "Turn on read access too.");
  // AI tools seeing this mailbox's email details: the mailbox's owner's own choice.
  if (body.ai !== undefined) {
    if (typeof body.ai !== "boolean") throw err(400, "bad_request", "ai must be true or false.", 'Send {"ai": true}.');
    if (body.ai && !(await aiMailOffered(env, site))) throw err(403, "not_allowed", "AI tools can't be given email details in this app.", "It needs a table column marked \"source\": \"gmail\", and the feature turned on.");
    if (body.ai && !g.read) throw err(400, "bad_request", "The app isn't using this mailbox.", "Let it use the mailbox first.");
  }
  const at = now();
  const wasPolled = await env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ? AND can_read = 1 AND background = 1").bind(id).first();
  if (!g.read && !g.send && !g.background) {
    await env.DB.prepare("DELETE FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(id, siteId).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO connection_grants (connection_id, site_id, can_read, can_send, background, approved_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?6, ?6)
       ON CONFLICT(connection_id, site_id) DO UPDATE SET can_read = ?3, can_send = ?4, background = ?5, approved_hash = ?7, updated_at = ?6`,
    )
      .bind(id, siteId, g.read, g.send, g.background, at, approvedHash)
      .run();
  }
  if (g.read) await rememberMailSource(env, siteId, c.owner_email, c.account_email);
  else await revokeMailAi(env, c.owner_email, c.account_email, siteId).run();
  if (typeof body.ai === "boolean") {
    await setMailAiChoice(env, siteId, c.owner_email, c.account_email, body.ai);
    await audit(env, user.email, "gmail_ai", `${site.namespace}/${site.mount_path}`, { siteId, account: c.account_email, on: body.ai });
    if (body.read === undefined && body.send === undefined && body.background === undefined && body.approve === undefined) return { ok: true, read: !!g.read, send: !!g.send, background: !!g.background, ai: body.ai };
  }
  // A mailbox nobody polled starts again from its current point: nothing from the gap is handled.
  if (!wasPolled && g.read && g.background) await env.DB.prepare("UPDATE connections SET history_id = NULL WHERE id = ?").bind(id).run();
  const stoppedSending = !!cur?.can_send && !g.send && !!g.read;
  await audit(env, user.email, "gmail_grant", `${site.namespace}/${site.mount_path}`, { siteId, account: c.account_email, ...g, ...(stoppedSending ? { stoppedSending } : {}), ...(site.owner_email === user.email ? {} : { member: true }) });
  return { ok: true, read: !!g.read, send: !!g.send, background: !!g.background };
}

/** People removed from an app: their mailboxes stop serving it, and what was waiting to go out from them is cancelled. */
export async function dropMemberMailboxes(env: Env, site: SiteRow, actor: string, emails: string[]) {
  for (const email of new Set(emails)) {
    if (email === site.owner_email) continue;
    const { results } = await env.DB.prepare("SELECT c.id, c.account_email FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE g.site_id = ? AND c.owner_email = ?")
      .bind(site.id, email)
      .all<{ id: string; account_email: string }>();
    for (const c of results) {
      const at = now();
      await env.DB.batch([
        env.DB.prepare("UPDATE outbox SET status = 'cancelled', error = 'Removed from the app', updated_at = ? WHERE site_id = ? AND connection_id = ? AND status IN ('pending', 'uncertain', 'needs_review')").bind(at, site.id, c.id),
        env.DB.prepare("UPDATE automation_runs SET status = 'skipped', error = 'Removed from the app', updated_at = ? WHERE site_id = ? AND connection_id = ? AND status IN ('pending', 'running', 'failed')").bind(at, site.id, c.id),
        env.DB.prepare("DELETE FROM connection_grants WHERE site_id = ? AND connection_id = ?").bind(site.id, c.id),
        revokeMailAi(env, email, c.account_email, site.id),
      ]);
      await audit(env, actor, "gmail_grant_removed", `${site.namespace}/${site.mount_path}`, { siteId: site.id, account: c.account_email, email });
    }
  }
}

// ---------------------------------------------------------------------------
// An app's people manage their own mailbox for that app (spec section 4.5), on Formelab's own
// origin (DOMAIN/app-gmail/<label>), where no app code runs: an app's scripts can't read these
// pages, press their buttons, frame them, or see Google's code. The app's /_platform/gmail only
// redirects here. App users (no Formelab account) are let in on these paths only (src/index.ts).
// ---------------------------------------------------------------------------

type Grant = { connection_id: string; can_read: number; can_send: number; background: number; approved_hash: string | null; created_at: number };

/** Everything the page and formelab.gmail.status() need, for the signed-in person only. */
async function appView(env: Env, site: SiteRow, user: User) {
  const use = await mailboxUse(env, site, user.email);
  const available = gmailConfigured(env) && gmailEligible(env, user.email) && use.ok;
  const automations = await siteAutomations(env, site);
  const hash = await approvalHash(env, site);
  const mailboxes = available ? await listMailboxes(env, user.email) : [];
  const { results: grants } = mailboxes.length
    ? await env.DB.prepare(`SELECT g.* FROM connection_grants g JOIN connections c ON c.id = g.connection_id WHERE g.site_id = ? AND c.owner_email = ?`).bind(site.id, user.email).all<Grant>()
    : { results: [] as Grant[] };
  const aiOffered = await aiMailOffered(env, site);
  const aiOn = await mailAiChoices(env, user.email);
  const liveSending = (await flagOnForOwner(env, "gmail_live_send", user.email)) && (await flagOnForOwner(env, "gmail_live_send", site.owner_email));
  const anyLive = liveSending && !!(await env.DB.prepare("SELECT 1 FROM automation_settings WHERE site_id = ? AND mode = 'live'").bind(site.id).first());
  const { sending, jobs } = await emailingOf(env, site);
  return { use, available, automations, hash, mailboxes, grants, aiOffered, aiOn, liveSending, anyLive, sendingActions: Object.keys(sending), jobs: Object.keys(jobs) };
}

/** Whether Gmail is on for this app (its owner's flag) and someone is signed in (a public link's guests have no mailbox here). */
const appGmailOn = async (c: Context<AppEnv>) => !c.get("guest") && !!c.get("user") && (await flagOnForOwner(c.env, "gmail", c.get("site").owner_email));
const appName = (site: SiteRow) => site.title || site.mount_path || site.namespace;
/** A path in the app to go back to (never the redirect itself). */
const returnOf = (raw: string | null | undefined) => {
  const r = safeReturn(raw, "/");
  return r.startsWith(APP_PAGE) ? "/" : r;
};
/** The page on Formelab's origin for the app with this host label. */
export const gmailPagePath = (label: string) => `/app-gmail/${label}`;
const pageWith = (label: string, ret: string, outcome?: string) => `${gmailPagePath(label)}?return=${encodeURIComponent(ret)}${outcome ? `&gmail=${outcome}` : ""}`;

/** The app named by the address (or by the sign-in's state, for the callback), set on the context, if Gmail is on for it. */
async function gmailApp(c: Context<AppEnv>, label: string): Promise<SiteRow | null> {
  const site = await getSiteByHostLabel(c.env, label);
  if (!site) return null;
  c.set("site", site);
  return (await appGmailOn(c)) ? site : null;
}

/** These pages may never be framed (an app can't overlay them to steer clicks). */
function guarded(res: Response): Response {
  res.headers.set("x-frame-options", "DENY");
  res.headers.set("content-security-policy", "frame-ancestors 'none'");
  // same-origin, not no-referrer: no-referrer makes the page's own forms send Origin: null.
  res.headers.set("referrer-policy", "same-origin");
  return res;
}

/** GET /_platform/gmail on an app's host: to Formelab's page for this app, coming back to `return`. */
export const appGmailRedirect = (c: Context<AppEnv>) => {
  const ret = returnOf(c.req.query("return"));
  // A public link's guest signs in to the app first (its own sign-in page), then comes back here.
  if (c.get("guest") || !c.get("user")) return c.redirect(`/_platform/sign-in?return=${encodeURIComponent(`${APP_PAGE}?return=${encodeURIComponent(ret)}`)}`, 302);
  return c.redirect(`${aiOrigin(c.env, c.req.url)}${pageWith(c.get("site").host_label, ret)}`, 302);
};

/** GET /_api/gmail (formelab.gmail.status()): the signed-in person's own mailbox for this app. Never anyone else's. */
export async function appGmailStatus(c: Context<AppEnv>): Promise<Response> {
  if (!(await appGmailOn(c))) return c.json({ status: "not_allowed", email: null, canSend: false, liveSending: false });
  const v = await appView(c.env, c.get("site"), c.get("user"));
  if (!v.available) return c.json({ status: "not_allowed", email: null, canSend: false, liveSending: false });
  const inApp = v.mailboxes.find((m) => v.grants.some((g) => g.connection_id === m.id));
  const m = inApp ?? v.mailboxes[0];
  const g = m && v.grants.find((x) => x.connection_id === m.id);
  const status = !m ? "not_connected" : m.status !== "active" ? "needs_reconnect" : !g ? "not_in_app" : g.approved_hash !== v.hash ? "needs_approval" : "active";
  return c.json({ status, email: m?.account_email ?? null, canSend: !!g?.can_send && canSend(m!), liveSending: v.liveSending });
}

const OUTCOMES: Record<string, string> = {
  connected: "Your Gmail is connected.",
  reconnected: "Your Gmail is reconnected.",
  send_allowed: "Sending is allowed.",
  using: "Done. The app now uses your mailbox.",
  sending: "Done. The app may now send from your mailbox.",
  not_sending: "The app no longer sends from your mailbox. Its replies are drafts again. It still handles new email.",
  removed: "The app no longer uses your mailbox.",
  ai_on: "Done. AI tools may see details from this mailbox.",
  ai_off: "Done. AI tools can't see email details in this app now.",
  disconnected: "Your Gmail is disconnected.",
  denied: "Nothing changed: Google sign-in was cancelled.",
  expired: "That sign-in expired. Try again.",
  failed: "Google didn't answer. Try again in a minute.",
  not_allowed: "That Google account can't be connected here. Use your work mailbox.",
  scope: "Google didn't give the access needed. Try again and leave every box ticked.",
  wrong_account: "That was a different Google account. Sign in with the mailbox you chose.",
  too_many: `You already have ${MAILBOXES_PER_PERSON} mailboxes connected. Disconnect one first.`,
  automations_changed: "The app's automations changed while this page was open. Check them again below.",
  not_possible: "That isn't possible right now. Reload the page and try again.",
  checking: "Checking. Nothing is saved. Reload this page in a minute or two to see the report.",
  importing: "Importing. It runs in the background: reload this page to see how far it got.",
  paused: "Paused.",
  resumed: "Resumed.",
  cancelled: "Cancelled. What was already saved stays.",
  undoing: "Undoing. Records it added are removed in the background.",
  import_bad: "Check the date and senders: the date must be within 90 days and before the app started using your mailbox, and senders or labels must be domains like zillow.com, email addresses, or labels like label:Lead.",
  import_running: "Your mailbox already has a check or import going. Wait for it to finish, or cancel it.",
  check_expired: "That check is more than a day old. Check again: your mailbox may have changed.",
  already_imported: "That check was already imported. Check again to import more.",
};

/** Error codes from an import that get their own message on the page (the rest read as not possible). */
const IMPORT_OUTCOME: Record<string, string> = { bad_request: "import_bad", import_running: "import_running", check_expired: "check_expired", already_imported: "already_imported", automations_changed: "automations_changed" };

/**
 * Import past emails (Gmail import spec), for this person's own mailboxes in this app: a check form
 * per mailbox the app uses, then each check or import with its buttons. Plain forms, no script.
 */
async function importSection(env: Env, site: SiteRow, user: User, v: Awaited<ReturnType<typeof appView>>, page: string, ret: string, confirm: string | undefined, focus: string | undefined): Promise<string> {
  const hints = importHints(v.automations);
  const usable = v.mailboxes.filter((m) => {
    const g = v.grants.find((x) => x.connection_id === m.id);
    return m.status === "active" && g && g.can_read && g.background && g.approved_hash === v.hash;
  });
  const imports = (await listImports(env, user)).imports.filter((x) => x.siteId === site.id);
  if (!hints.importable || (!usable.length && !imports.length)) return "";
  const name = escapeHtml(appName(site));
  const hidden = (fields: Record<string, string>) => Object.entries({ return: ret, ...fields }).map(([k, x]) => `<input type="hidden" name="${k}" value="${escapeHtml(x)}">`).join("");
  const button = (action: string, label: string, importId: string) => `<form method="post" action="${page}">${hidden({ action, import: importId })}<button>${escapeHtml(label)}</button></form>`;
  const DAY_MS = 86_400_000;
  const forms = usable.map((m, i) => {
    const g = v.grants.find((x) => x.connection_id === m.id)!;
    const since = Math.max(g.created_at, m.created_at);
    const earliest = Math.ceil((since - IMPORT.maxDays * DAY_MS) / DAY_MS) * DAY_MS;
    const box = escapeHtml(m.account_email);
    if (importGoing(imports, m.account_email)) return `<p>${box} has a check or import going. Wait for it to finish, or cancel it.</p>`;
    return `<form method="post" action="${page}">${hidden({ action: "import-check", id: m.id })}
<h3>From ${box}</h3>
<p>Email that reached ${box} before ${isoDay(since)}, when ${name} started using it.</p>
<p><label for="imp-after-${i}">Start from</label><br><input id="imp-after-${i}" name="after" type="date" required min="${isoDay(earliest)}" max="${isoDay(since)}" value="${isoDay(Math.max(earliest, since - 30 * DAY_MS))}"></p>
<p><label for="imp-senders-${i}">From these senders or labels</label><br><input id="imp-senders-${i}" name="senders" type="text" required autocomplete="off" aria-describedby="imp-hint-${i}" value="${escapeHtml(hints.senders.join(", "))}"><br><small id="imp-hint-${i}">Domains like zillow.com, email addresses, or Gmail labels like label:Lead (write a space in a label's name as -), separated by commas.</small></p>
<button>Check ${box} first</button></form>`;
  });
  const rows = imports.map((x) => {
    const d = describeImport(x);
    // After one of its buttons, the person lands back on this check or import.
    const out = [`<h3${focus === `imp-${x.id}` && confirm !== x.id ? ' tabindex="-1" autofocus' : ""}>${escapeHtml(d.name)}</h3>`, `<p>${escapeHtml(d.where)} <b>${escapeHtml(d.status)}</b></p>`];
    if (d.perAutomation.length) out.push(`<ul>${d.perAutomation.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>`);
    out.push(...d.notes.map((n) => `<p>${escapeHtml(n)}</p>`));
    if (d.samples.length) out.push(`<details><summary>Examples (only you see these, deleted in 7 days)</summary><ul>${d.samples.map((s) => `<li>${s.map(([k, val]) => `<b>${escapeHtml(k)}</b>: ${escapeHtml(val)}`).join(", ")}</li>`).join("")}</ul></details>`);
    if (x.canImport) out.push(`<p>Importing saves what the check found to ${name}. No emails, notifications or jobs go out, and you can undo it afterwards.</p>`, button("import-start", d.startLabel, x.id));
    if (d.canPause) out.push(button("import-pause", `Pause: ${d.name}`, x.id));
    if (d.canResume) out.push(button("import-resume", `Resume: ${d.name}`, x.id));
    if (d.canCancel) out.push(button("import-cancel", `Cancel: ${d.name}`, x.id));
    if (d.canUndo) {
      // Deleting records asks first, on this page (no script runs here to ask in a dialog).
      out.push(
        confirm === x.id
          ? `<p role="alert"><b>Undo the import into ${name}?</b> Records it added are deleted, unless someone changed them since. Opt-outs stay.</p>${button("import-undo", "Undo import", x.id)}<p><a autofocus href="${page}?${new URLSearchParams({ return: ret, focus: `imp-${x.id}` })}">Keep it</a></p>`
          : `<p><a href="${page}?${new URLSearchParams({ return: ret, confirm: x.id })}">Undo: ${escapeHtml(d.name)}</a></p>`,
      );
    }
    return out.join("");
  });
  return `<h2>Import past emails</h2>
<p>Run ${name}'s automations on email from before it used your mailbox, up to ${IMPORT.maxDays} days back. A check comes first: it saves nothing and shows what an import would do. An import only saves: no emails, notifications or jobs go out.</p>
${forms.join("")}${rows.length ? `<h2>Your checks and imports</h2>${rows.join("")}` : ""}`;
}

/** GET /app-gmail/:label: the person's own mailbox and this app. */
export async function appGmailPage(c: Context<AppEnv>): Promise<Response> {
  const site = await gmailApp(c, c.req.param("label") ?? "");
  if (!site) return guarded(notFoundPage());
  const user = c.get("user");
  const name = escapeHtml(appName(site));
  const ret = returnOf(c.req.query("return"));
  const page = gmailPagePath(site.host_label);
  const v = await appView(c.env, site, user);
  const backLink = `<p><a href="${escapeHtml(siteOrigin(c.env, site.host_label, c.req.url) + ret)}">Back to ${name}</a></p>`;
  if (!v.available) {
    return guarded(plainPage(403, "Gmail isn't available", `${appName(site)} doesn't let you connect your Gmail here. Ask the app's owner if you need it.`, backLink));
  }
  const notice = OUTCOMES[c.req.query("gmail") ?? ""];
  const form = (action: string, label: string, fields: Record<string, string> = {}) =>
    `<form method="post" action="${page}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="return" value="${escapeHtml(ret)}">${Object.entries(fields)
      .map(([k, x]) => `<input type="hidden" name="${k}" value="${escapeHtml(x)}">`)
      .join("")}<button>${escapeHtml(label)}</button></form>`;
  // A GET form, not a link around a button (one control, read once by screen readers).
  const connectLink = (label: string, q: Record<string, string> = {}) =>
    `<form method="get" action="${page}/connect">${Object.entries({ return: ret, approve: v.hash, ...q })
      .map(([k, x]) => `<input type="hidden" name="${k}" value="${escapeHtml(x)}">`)
      .join("")}<button>${escapeHtml(label)}</button></form>`;
  const what = Object.entries(v.automations).map(([n, a]) => {
    const steps = [a.save ? "saves a record" : "", a.reply ? (assigneeField(a.reply.from) ? "replies by email from the mailbox of the person the record is assigned to" : "replies by email") : "", a.notify ? "sends a notification" : ""].filter(Boolean).join(", ");
    return `<li><b>${escapeHtml(n)}</b>: on ${a.on === "gmail.reply" ? "replies" : a.on === "gmail.sent" ? "emails you send in its conversations" : a.match?.labels ? "email with certain Gmail labels, whenever you add them" : "new email"}${steps ? `, ${steps}` : ""}</li>`;
  });
  for (const n of v.sendingActions) what.push(`<li><b>${escapeHtml(n)}</b>: an action that sends email, run by anyone in the app</li>`);
  for (const n of v.jobs) what.push(`<li><b>${escapeHtml(n)}</b>: a scheduled job that runs an action that sends email, with nobody in the app</li>`);
  // Every way the app can send from a mailbox, shown before any button that lets it (Allow sending, or approving changes while sending is allowed).
  const ways = [
    Object.keys(v.automations).length
      ? Object.values(v.automations).some((a) => assigneeField(a.reply?.from))
        ? "its automations' replies, including replies to email that reached someone else's mailbox when the record is assigned to you"
        : "its automations' replies"
      : "",
    v.sendingActions.length ? `emails from its actions (${v.sendingActions.map(escapeHtml).join(", ")}), run by anyone in the app${v.jobs.length ? ` or on a schedule (${v.jobs.map(escapeHtml).join(", ")}), even while you aren't using it` : ""}` : "",
    "emails sent from the app while you use it",
  ].filter(Boolean);
  const sendingNote = (box: string, lead: string) => `<p>${lead} ${name} can send email from ${escapeHtml(box)}, to any address: ${ways.join("; ")}. You can stop it here at any time.</p>`;
  const parts: string[] = [];
  if (notice) parts.push(`<p role="status"><b>${escapeHtml(notice)}</b></p>`);
  if (what.length) parts.push(`<p>When you let ${name} use your mailbox, it handles new email like this:</p><ul>${what.join("")}</ul>`);
  if (!v.liveSending) parts.push(`<p>Nothing is sent for real yet: replies and emails sent from the app are drafts.</p>`);
  const confirm = c.req.query("confirm");
  const focus = c.req.query("focus");
  for (const m of v.mailboxes) {
    const g = v.grants.find((x) => x.connection_id === m.id);
    parts.push(`<p><b>${escapeHtml(m.account_email)}</b>: ${m.status !== "active" ? "needs reconnecting" : !g ? `not used by ${name}` : g.approved_hash !== v.hash ? "the automations changed" : g.can_send
              ? v.anyLive
                ? "used, may send"
                : v.liveSending
                  ? "used, may send (emails sent from the app go out; automation replies are drafts for now)"
                  : "used, may send (nothing is sent for real yet)"
              : "used"}</p>`);
    // Each button names the mailbox it acts on, for screen readers and people with several mailboxes.
    const box = m.account_email;
    if (m.status !== "active") parts.push(connectLink(`Reconnect ${box}`, { reconnect: "1" }));
    else if (!g) parts.push(form("use", `Let ${appName(site)} use ${box}`, { id: m.id, approve: v.hash }));
    else if (g.approved_hash !== v.hash) {
      if (g.can_send && v.use.send) parts.push(sendingNote(box, "Sending is allowed, so once you approve,"));
      parts.push(form("use", `Approve the changes for ${box}`, { id: m.id, approve: v.hash }));
    } else if (v.use.send && !g.can_send) {
      parts.push(sendingNote(box, "If you allow sending,"));
      parts.push(canSend(m) ? form("send", `Allow sending from ${box}`, { id: m.id }) : connectLink(`Allow sending from ${box}`, { send: m.id }));
    }
    if (g && v.aiOffered) {
      const on = v.aiOn.has(`${site.id} ${box}`);
      // autofocus brings the person back to this button after they answer (the page has no script).
      const back = focus === `ai-${m.id}` ? " autofocus" : "";
      const ask = `AI tools connected to ${name} can read names, addresses, phone numbers and messages saved from ${escapeHtml(box)}, and send them to the AI company you use. It applies once every mailbox this app uses allows it.`;
      if (on) {
        parts.push(`<p>AI tools connected to ${name} may see names, addresses, phone numbers and messages from ${escapeHtml(box)}, once every mailbox this app uses allows it.</p>${form("ai_off", `Stop AI tools seeing email from ${box}`, { id: m.id }).replace("<button>", `<button${back}>`)}`);
      } else if (confirm === `ai-${m.id}`) {
        // Asked on this page first, starting on Cancel, so Enter alone doesn't allow it.
        parts.push(`<p role="alert"><b>Let AI tools see email from ${escapeHtml(box)} in ${name}?</b> ${ask}</p>
<form method="get" action="${page}"><input type="hidden" name="return" value="${escapeHtml(ret)}"><input type="hidden" name="focus" value="ai-${escapeHtml(m.id)}"><button autofocus>Cancel</button></form>${form("ai_on", "Allow", { id: m.id })}`);
      } else {
        parts.push(`<p>AI tools connected to ${name} can't see details from your email. If you allow it, they can read names, addresses, phone numbers and messages saved from ${escapeHtml(box)}, and send them to the AI company you use.</p>
<form method="get" action="${page}"><input type="hidden" name="return" value="${escapeHtml(ret)}"><input type="hidden" name="confirm" value="ai-${escapeHtml(m.id)}"><button${back}>${escapeHtml(`Let AI tools see email from ${box}`)}</button></form>`);
      }
    }
    if (g?.can_send) parts.push(form("nosend", `Stop sending from ${box}`, { id: m.id }));
    if (g) parts.push(form("remove", `Stop using ${box} in ${appName(site)}`, { id: m.id }));
    // Said before the button: this page has no confirmation step (KEPT_THREADS_MS).
    parts.push(`<p>If you disconnect ${escapeHtml(box)}, Formelab keeps the IDs of the conversations apps handled in it, and the email addresses of the people in them, for 90 days, so replies still join the right conversation and they carry on if you connect it again. It never keeps what the emails say. After 90 days it deletes them.</p>`, form("disconnect", `Disconnect ${box}`, { id: m.id }));
  }
  const imports = await importSection(c.env, site, user, v, page, ret, c.req.query("confirm"), focus);
  if (imports) parts.push(imports);
  if (!v.mailboxes.length) parts.push(connectLink("Connect Gmail"));
  else if (v.mailboxes.length < MAILBOXES_PER_PERSON) parts.push(`<p><a href="${page}/connect?${new URLSearchParams({ return: ret, approve: v.hash })}">Connect another Gmail account</a></p>`);
  parts.push(backLink);
  return guarded(plainPage(200, `Gmail for ${appName(site)}`, v.mailboxes.length ? "Your mailbox, for this app only." : `Connect your Gmail so ${appName(site)} can handle your leads.`, parts.join("")));
}

/** POST /app-gmail/:label: the page's buttons. Only from the page itself (Formelab's origin, never an app's). */
export async function appGmailAction(c: Context<AppEnv>): Promise<Response> {
  // Browsers send Origin: null under some referrer policies; Sec-Fetch-Site still says same-origin.
  const fromPage = c.req.header("origin") === new URL(c.req.url).origin || c.req.header("sec-fetch-site") === "same-origin";
  if (!fromPage) return guarded(plainPage(403, "Not allowed", "That request didn't come from Formelab's Gmail page."));
  const site = await gmailApp(c, c.req.param("label") ?? "");
  if (!site) return guarded(notFoundPage());
  const label = site.host_label;
  const user = c.get("user");
  const f = await c.req.parseBody();
  const field = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : "");
  const ret = returnOf(field("return"));
  const id = field("id");
  try {
    switch (field("action")) {
      case "use":
        await setGrant(c.env, user, id, site.id, { read: true, background: true, approve: field("approve") });
        return c.redirect(pageWith(label, ret, "using"), 303);
      case "ai_on":
      case "ai_off":
        await setGrant(c.env, user, id, site.id, { ai: field("action") === "ai_on" });
        return c.redirect(`${pageWith(label, ret, field("action"))}&focus=${encodeURIComponent(`ai-${id}`)}`, 303);
      case "send":
        await setGrant(c.env, user, id, site.id, { send: true });
        return c.redirect(pageWith(label, ret, "sending"), 303);
      case "nosend":
        await setGrant(c.env, user, id, site.id, { send: false });
        return c.redirect(pageWith(label, ret, "not_sending"), 303);
      case "remove":
        await setGrant(c.env, user, id, site.id, { read: false, send: false, background: false });
        return c.redirect(pageWith(label, ret, "removed"), 303);
      case "disconnect":
        await disconnectMailbox(c.env, user, id);
        return c.redirect(pageWith(label, ret, "disconnected"), 303);
      case "import-check":
        const check = await startCheck(c.env, user, id, site.id, { after: field("after"), senders: field("senders").split(/[\s,]+/).filter(Boolean) });
        return c.redirect(`${pageWith(label, ret, "checking")}&focus=imp-${encodeURIComponent(check.id)}`, 303);
    }
    // The rest act on one of this person's checks or imports, and only one for this app.
    const importId = field("import");
    const mine = (await listImports(c.env, user)).imports.some((x) => x.id === importId && x.siteId === site.id);
    if (mine) {
      switch (field("action")) {
        case "import-start":
          await startImport(c.env, user, importId);
          return c.redirect(`${pageWith(label, ret, "importing")}&focus=imp-${encodeURIComponent(importId)}`, 303);
        case "import-pause":
        case "import-resume":
          await setImportPaused(c.env, user, importId, { paused: field("action") === "import-pause" });
          return c.redirect(`${pageWith(label, ret, field("action") === "import-pause" ? "paused" : "resumed")}&focus=imp-${encodeURIComponent(importId)}`, 303);
        case "import-cancel":
          await cancelImport(c.env, user, importId);
          return c.redirect(`${pageWith(label, ret, "cancelled")}&focus=imp-${encodeURIComponent(importId)}`, 303);
        case "import-undo":
          await undoImport(c.env, user, importId);
          return c.redirect(`${pageWith(label, ret, "undoing")}&focus=imp-${encodeURIComponent(importId)}`, 303);
      }
    }
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String((e as { code: unknown }).code) : "";
    return c.redirect(pageWith(label, ret, IMPORT_OUTCOME[code] ?? "not_possible"), 303);
  }
  return c.redirect(pageWith(label, ret, "not_possible"), 303);
}

/** GET /app-gmail/:label/connect: to Google. The relay on app.DOMAIN brings the person back to /app-gmail/callback. */
export async function appGmailConnect(c: Context<AppEnv>): Promise<Response> {
  const site = await gmailApp(c, c.req.param("label") ?? "");
  if (!site) return guarded(notFoundPage());
  const ret = returnOf(c.req.query("return"));
  if (!(await mailboxUse(c.env, site, c.get("user").email)).ok) return c.redirect(pageWith(site.host_label, ret), 302);
  return startSignIn(c, { sendFor: c.req.query("send") ?? null, backPath: pageWith(site.host_label, ret), label: site.host_label, carry: { ret, approve: c.req.query("approve") ?? "" } });
}

/** GET /app-gmail/callback: finishes the sign-in, then lets the app use the mailbox with the automations the person was shown. */
export async function appGmailCallback(c: Context<AppEnv>): Promise<Response> {
  // The app is the one named in the state this browser's own cookie holds (finishSignIn checks they match).
  const label = STATE_RE.exec(c.req.query("state") ?? "")?.[1] ?? "";
  const site = await gmailApp(c, label);
  if (!site) return guarded(notFoundPage());
  const r = await finishSignIn(c);
  const ret = returnOf(r.carry.ret);
  let outcome = r.outcome;
  if (r.id && (outcome === "connected" || outcome === "reconnected" || outcome === "send_allowed")) {
    try {
      // A reconnect keeps the app's existing grant as it was: changed automations are approved only
      // with the page's own Approve button, after it shows what they (and sending) allow.
      const had = await c.env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(r.id, site.id).first();
      if (outcome === "send_allowed") await setGrant(c.env, c.get("user"), r.id, site.id, { send: true });
      else if (!had) await setGrant(c.env, c.get("user"), r.id, site.id, { read: true, background: true, ...(r.carry.approve ? { approve: r.carry.approve } : {}) });
    } catch (e) {
      outcome = e instanceof Error && "code" in e && (e as { code: unknown }).code === "automations_changed" ? "automations_changed" : outcome;
    }
  }
  return backTo(pageWith(label, ret), outcome);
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
  /** Names of the mailbox's own labels by id, read once per tick when an automation needs them. */
  labels?: Map<string, string>;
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
  /** In LABELS: the ids of the mailbox's own labels it came with or just got. */
  labelIds?: string[];
}

/** The mailbox's current history point (where a new or recovered cursor starts). */
export const currentHistoryId = async (s: Session) => (await api<{ historyId: string }>(s, "/profile")).historyId;

/** Which mail a poll reads: what arrived, what the mailbox sent, or what has just got one of its own labels. */
export type Box = "INBOX" | "SENT" | "LABELS";
const ownLabels = (ids: string[] | undefined) => (ids ?? []).filter((x) => x.startsWith("Label_"));

/** The labels the mailbox's owner made (id to name, nested ones like "Rentals/12 Elm St"); Gmail's own are left out. */
export async function labelNames(s: Session): Promise<Map<string, string>> {
  s.labels ??= new Map(((await api<{ labels?: { id: string; name: string }[] }>(s, "/labels")).labels ?? []).filter((l) => ownLabels([l.id]).length).map((l) => [l.id, l.name]));
  return s.labels;
}

/** Fills in the names of an email's labels, in alphabetical order. */
export async function withLabels(s: Session, m: Mail): Promise<Mail> {
  const names = ownLabels(m.labelIds).length ? await labelNames(s) : new Map<string, string>();
  return { ...m, labels: m.labelIds.flatMap((id) => names.get(id) ?? []).sort() };
}

/**
 * Messages of one box added (or, in LABELS, labelled) since `start`, oldest first, and the cursor to store next. Pages are capped:
 * a long gap is finished on the next ticks. A cursor Google no longer has throws GmailError 404.
 */
export async function messagesSince(s: Session, start: string, box: Box = "INBOX"): Promise<{ added: NewMessage[]; cursor: string }> {
  const added: NewMessage[] = [];
  let pageToken: string | undefined;
  let cursor = start;
  for (let page = 0; page < HISTORY_PAGES; page++) {
    const q = new URLSearchParams({ startHistoryId: start, historyTypes: "messageAdded", maxResults: "100" });
    if (box === "LABELS") q.append("historyTypes", "labelAdded");
    else q.set("labelId", box);
    if (pageToken) q.set("pageToken", pageToken);
    const r = await api<{ history?: { id: string; messagesAdded?: { message: NewMessage }[]; labelsAdded?: { message: NewMessage; labelIds?: string[] }[] }[]; nextPageToken?: string; historyId: string }>(s, `/history?${q}`);
    for (const h of r.history ?? []) {
      if (box === "LABELS") {
        for (const m of [...(h.messagesAdded ?? []).map((x) => x.message), ...(h.labelsAdded ?? []).map((x) => ({ ...x.message, labelIds: x.labelIds }))]) {
          const labelIds = ownLabels(m.labelIds);
          if (labelIds.length) added.push({ id: m.id, threadId: m.threadId, labelIds });
        }
      } else for (const m of h.messagesAdded ?? []) if (m.message.labelIds?.includes(box) ?? true) added.push({ id: m.message.id, threadId: m.message.threadId });
      cursor = h.id;
    }
    pageToken = r.nextPageToken;
    if (!pageToken) return { added, cursor: r.historyId };
  }
  return { added, cursor };
}

/** Bounded recovery after a lost cursor: a box's messages since `sinceMs` (at most 100, or 100 per label), and a fresh cursor. */
export async function recover(s: Session, sinceMs: number, box: Box = "INBOX", labelIds: string[] = []): Promise<{ added: NewMessage[]; cursor: string }> {
  const cursor = await currentHistoryId(s);
  if (box === "LABELS") {
    const added: NewMessage[] = [];
    // shortcut: 25 labels, and only mail that arrived since then; an older email labelled during the gap needs its label put on again.
    for (const id of labelIds.slice(0, 25)) {
      const r = await api<{ messages?: NewMessage[] }>(s, `/messages?${new URLSearchParams({ q: `after:${Math.floor(sinceMs / 1000)}`, labelIds: id, maxResults: String(RECOVERY_MAX) })}`);
      added.push(...(r.messages ?? []).map((m) => ({ id: m.id, threadId: m.threadId, labelIds: [id] })));
    }
    return { added, cursor };
  }
  const q = new URLSearchParams({ q: `in:${box.toLowerCase()} after:${Math.floor(sinceMs / 1000)}`, maxResults: String(RECOVERY_MAX) });
  const r = await api<{ messages?: NewMessage[] }>(s, `/messages?${q}`);
  return { added: (r.messages ?? []).reverse(), cursor };
}

export interface Mail {
  id: string;
  threadId: string;
  internalDate: number;
  labelIds: string[];
  /** The names of the mailbox's own labels, filled in by withLabels() when an automation needs them. */
  labels: string[];
  from: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  /** The Reply-To address, or the From address without one. */
  replyToEmail: string;
  /** Only what the Reply-To header itself says: "" without one. */
  replyToAddress: string;
  replyToName: string;
  to: string;
  subject: string;
  date: string;
  messageId: string;
  inReplyTo: string;
  references: string;
  cc: string;
  /** Google checked the sender: DMARC passed, or SPF or DKIM passed for the From address's domain. */
  senderVerified: boolean;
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
 * dates, and senders as domains, addresses or label:<name> (anything else is refused). Sent, Spam and Trash are
 * left out (decision 3); the rest of the mailbox is searched, archived mail included.
 */
export function importQuery(afterMs: number, beforeMs: number, senders: string[]): string {
  const ok = /^(?:[a-z0-9._%+-]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
  // A label as Gmail's search box writes it: spaces as "-", like label:rentals/12-elm-st.
  const label = /^label:[\p{L}\p{N}][\p{L}\p{N}&#'._/-]*$/u;
  const list = senders.map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.some((x) => !ok.test(x) && !label.test(x))) throw new Error("senders must be domains like zillow.com, email addresses or labels like label:lead");
  const from = list.filter((x) => ok.test(x));
  const what = [...(from.length ? [`from:(${from.join(" OR ")})`] : []), ...list.filter((x) => !ok.test(x))];
  return `after:${Math.floor(afterMs / 1000)} before:${Math.floor(beforeMs / 1000)} ${what.length > 1 ? `{${what.join(" ")}}` : what[0]} -in:sent -in:spam -in:trash`;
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

/** The Message-ID Gmail gave an email it sent (it replaces ours), or null. */
export async function sentMessageId(s: Session, id: string): Promise<string | null> {
  const m = await api<{ payload?: Part }>(s, `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID`);
  return header(m.payload, "message-id").trim() || null;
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
/**
 * The address of a raw (not yet decoded) header: the last <...> outside quoted text and comments, which a
 * display name can fill with anything. `single` is false when the header holds more than one address, or its
 * quotes, comments or angle brackets don't balance.
 */
export function parseAddress(v: string): { name: string; email: string; single: boolean } {
  // One pass, so quotes inside comments and parentheses inside quotes stay literal; quoted and comment text is blanked.
  let bare = "", quote = false, depth = 0, ok = true;
  for (let k = 0; k < v.length; k++) {
    const c = v[k]!;
    if ((quote || depth) && c === "\\") { bare += "  "; k++; continue; }
    if (quote) { bare += " "; if (c === '"') quote = false; continue; }
    if (c === '"' && !depth) { quote = true; bare += " "; continue; }
    if (c === "(") { depth++; bare += " "; continue; }
    if (depth) { bare += " "; if (c === ")") depth--; continue; }
    if (c === ")") ok = false;
    bare += c;
  }
  if (quote || depth) ok = false;
  const i = bare.lastIndexOf("<"), j = i < 0 ? -1 : bare.indexOf(">", i);
  const email = normEmail(j > i ? bare.slice(i + 1, j) : (/[^\s,;<>"]+@[^\s,;<>"]+/.exec(bare)?.[0] ?? ""));
  const name = decodeHeader(i >= 0 ? v.slice(0, i) : "").trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1").trim();
  const brackets = (bare.match(/</g) ?? []).length + (bare.match(/>/g) ?? []).length;
  const single = ok && (bare.match(/@/g) ?? []).length <= 1 && (brackets === 0 || (brackets === 2 && j > i && !bare.slice(j + 1).trim()));
  return { name, email: isEmail(email) ? email : "", single };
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

/**
 * Whether Google's own check of the sender passed for the From address: the topmost Authentication-Results
 * (the one Google added on receipt, from mx.google.com) shows dmarc=pass, or dkim=pass or spf=pass for the
 * From domain or a parent of it. Anything else, including no such header, is unverified.
 */
export function senderVerified(p: Part | undefined, fromEmail: string): boolean {
  const top = p?.headers?.find((x) => x.name.toLowerCase() === "authentication-results")?.value ?? "";
  // One result per ";" part, read only at its start: quoted text and comments, which the sender's own values can fill, are dropped first.
  const parts = top.replace(/"(?:\\.|[^"\\])*"/g, "").replace(/\([^()]*\)/g, "").split(";").map((x) => x.trim());
  if (parts.shift()?.toLowerCase() !== "mx.google.com") return false;
  const domain = fromEmail.split("@")[1]?.toLowerCase() ?? "";
  if (!domain) return false;
  const of = (method: string) => parts.filter((x) => new RegExp(`^${method}=`, "i").test(x));
  const passed = (x: string) => /^[a-z]+=pass(?:\s|$)/i.test(x);
  const prop = (x: string, name: string) => new RegExp(`(?:^|\\s)${name}=(?:[^\\s@]*@)?([^\\s]+)`, "i").exec(x)?.[1]?.toLowerCase();
  const aligned = (d: string | undefined) => !!d && (domain === d || domain.endsWith(`.${d}`));
  const dmarc = of("dmarc");
  if (dmarc.length) return dmarc.some((x) => passed(x) && prop(x, "header\\.from") === domain);
  return of("dkim").some((x) => passed(x) && aligned(prop(x, "header\\.(?:i|d)"))) || of("spf").some((x) => passed(x) && aligned(prop(x, "smtp\\.mailfrom")));
}

export function parseMessage(m: { id: string; threadId: string; internalDate?: string; labelIds?: string[]; snippet?: string; payload?: Part }): Mail {
  const p = m.payload;
  const h = (n: string) => decodeHeader(header(p, n));
  // Addresses from the raw headers: only display names are decoded, so an encoded name can't hold an address.
  const from = parseAddress(header(p, "from"));
  const replyTo = parseAddress(header(p, "reply-to"));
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
    labels: [],
    from: h("from"),
    fromEmail: from.email,
    fromName: from.name,
    replyTo: h("reply-to"),
    replyToEmail: replyTo.email || from.email,
    replyToAddress: replyTo.email,
    replyToName: replyTo.name,
    to: h("to"),
    subject: h("subject"),
    date: h("date"),
    messageId: header(p, "message-id").trim(),
    inReplyTo: header(p, "in-reply-to").trim(),
    references: header(p, "references").trim(),
    cc: h("cc"),
    senderVerified: from.single && senderVerified(p, from.email),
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
/**
 * A bare address of the characters real mailboxes use: no comments, quotes, groups, routes, address
 * lists, encoded words (=?...?=) or % routing, so the address opt-outs and caps check is the mailbox that receives the email.
 */
export const isPlainAddress = (a: string) => a.length <= 254 && /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(a);

export function buildRaw(o: { from: string; to: string | string[]; cc?: string[]; bcc?: string[]; subject: string; body: string; inReplyTo?: string | null; references?: string | null; sendId: string }): string {
  const to = typeof o.to === "string" ? [o.to] : o.to;
  // Every address is checked whole, so none can carry a line break into the headers.
  if (!to.length || ![...to, ...(o.cc ?? []), ...(o.bcc ?? []), o.from].every(isPlainAddress)) throw err(400, "bad_address", "The email address isn't valid.", "Check the reply's to.");
  const id = (v: string | null | undefined) => (v ? v.replace(/[\r\n]+/g, " ").trim() : "");
  const lines = [`From: ${o.from}`, `To: ${to.join(", ")}`];
  if (o.cc?.length) lines.push(`Cc: ${o.cc.join(", ")}`);
  // Gmail sends to Bcc and removes the header from what recipients get.
  if (o.bcc?.length) lines.push(`Bcc: ${o.bcc.join(", ")}`);
  lines.push(`Subject: ${headerValue(o.subject)}`);
  if (id(o.inReplyTo)) lines.push(`In-Reply-To: ${id(o.inReplyTo)}`, `References: ${`${id(o.references)} ${id(o.inReplyTo)}`.trim()}`);
  lines.push(`X-Formelab-Send-Id: ${o.sendId}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "");
  const body = b64encode(new TextEncoder().encode(o.body)).replace(/.{76}/g, "$&\r\n");
  return b64url(new TextEncoder().encode(lines.join("\r\n") + "\r\n" + body));
}
