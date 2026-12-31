// Formelab's own login through WorkOS AuthKit (email codes, Google and other social sign-in).
//
// Flow: /login → /auth/login (sets a state cookie, redirects to WorkOS) → WorkOS → /auth/callback
// (exchanges the code server side, creates or updates the user, starts a session) → the page the
// person wanted. The web app and each app's host get their session from the apex through
// /auth/app. The admin panel (admin.DOMAIN) runs the same flow on its own host instead, so it
// has a separate, shorter sign-in that only admins can complete.
import type { Context } from "hono";
import { decodeJwt } from "jose";
import { audit } from "./audit";
import { getUser, identifyBrowser, isOwnerEmail, upsertUser } from "./auth";
import type { AppEnv, Env, User } from "./env";
import { err } from "./errors";
import { now } from "./env";
import { acceptedEmail, sendEmail } from "./email";
import { addToWaitlist } from "./waitlist";
import { notFoundPage, plainPage } from "./serve";
import { adminOrigin, aiOrigin, appsLabelOf, hostKind, siteOrigin } from "./hosts";
import { isAppMember } from "./members";
import { getSiteByHostLabel, type SiteRow } from "./sites";
import {
  cookieHeader,
  createSession,
  destroySession,
  endOtherPeople,
  HANDOFF_COOKIE,
  HANDOFF_TTL_S,
  mintAppCode,
  newHandoffNonce,
  readCookie,
  signedInAt,
  redeemAppCode,
  SESSION_COOKIE,
  ADMIN_SESSION_TTL_MS,
  APEX_SESSION_TTL_MS,
  APP_SESSION_TTL_MS,
  browserOf,
  cookieSessionId,
  endOtherSessions,
} from "./session";
import { base32, escapeHtml, normEmail, randomBytes } from "./util";

export const WORKOS_API = "https://api.workos.com";
const STATE_COOKIE = "__Host-fl_login";
const RESTARTED = "-r";
const AGAIN = "fl_again";

export const workosEnabled = (env: Env) => !!(env.WORKOS_CLIENT_ID && env.WORKOS_API_KEY);

/** A path on this host to return to after signing in; anything else falls back to `fallback`. */
export function safeReturn(raw: string | null | undefined, fallback = "/app"): string {
  const v = String(raw ?? "");
  // Browsers drop tabs and newlines from URLs and read "\\" as "/", so "/\t/evil.test" or
  // "/\\evil.test" would leave the site; refuse those characters, then check how a URL parser
  // resolves what's left.
  if (!v.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(v)) return fallback;
  try {
    const u = new URL(v, "https://return.invalid");
    // "/.//evil.test" resolves here to the path "//evil.test", which a browser reads as another site.
    return u.origin === "https://return.invalid" && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The app a sign-in is for: one whose return address hands the session on to an app's host
 * (/auth/app?return=https://<label>.APP_DOMAIN/...), as signing in from an app does, or connects an
 * AI tool to it (/app-authorize/<label>). Else null.
 */
export async function appOfReturn(env: Env, returnTo: string): Promise<SiteRow | null> {
  const u = new URL(returnTo, "https://return.invalid");
  // Connecting an AI tool to an app (step 5's consent page, /app-authorize/<label>) signs in to that app too.
  const consent = /^\/app-authorize\/([a-z0-9-]{1,63})$/.exec(u.pathname);
  if (consent) return getSiteByHostLabel(env, consent[1]!);
  if (u.pathname !== "/auth/app") return null;
  try {
    const label = appsLabelOf(new URL(u.searchParams.get("return") ?? "").hostname, env);
    return label ? await getSiteByHostLabel(env, label) : null;
  } catch {
    return null;
  }
}

/** An app's name as its sign-in page shows it: owner-chosen text, so kept short. */
export const appSignInName = (site: SiteRow) => {
  const name = site.title || site.mount_path || site.namespace;
  return name.length > 60 ? `${name.slice(0, 59).trimEnd()}…` : name;
};

/** Remembers, for the "No access" page, which email an app just turned away (so a reload still says it). */
export const NO_ACCESS_COOKIE = "__Host-fl_noaccess";

export const onAdminHost = (c: Context<AppEnv>) => hostKind(new URL(c.req.url).hostname, c.env) === "admin";
export const homePath = (c: Context<AppEnv>) => (onAdminHost(c) ? "/" : "/app");

const PROVIDERS: Record<string, string> = { google: "GoogleOAuth", email: "authkit" };

/** GET /auth/login?provider=google|email&return=/path */
export function loginStart(c: Context<AppEnv>): Response {
  const env = c.env;
  if (!workosEnabled(env)) return c.redirect(homePath(c), 302);
  // "-r" marks a sign-in restarted by loginCallback, so it restarts at most once.
  // The method rides in the state too ("-google"), so a restart after the state cookie was lost
  // (another tab's sign-in replaced it) goes back to the same one, not to WorkOS's own sign-in page.
  const provider = PROVIDERS[c.req.query("provider") ?? ""] ? c.req.query("provider")! : null;
  const state = base32(randomBytes(20)) + (provider ? `-${provider}` : "") + (c.req.query("again") ? RESTARTED : "");
  const returnTo = safeReturn(c.req.query("return"), homePath(c));
  const url = new URL(`${WORKOS_API}/user_management/authorize`);
  url.searchParams.set("client_id", env.WORKOS_CLIENT_ID!);
  url.searchParams.set("redirect_uri", new URL("/auth/callback", c.req.url).toString());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("provider", PROVIDERS[c.req.query("provider") ?? ""] ?? "authkit");
  url.searchParams.set("state", state);
  const headers = new Headers({ location: url.toString(), "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(STATE_COOKIE, `${state}.${encodeURIComponent(returnTo)}`, 600));
  return new Response(null, { status: 302, headers });
}

interface WorkosUser {
  id: string;
  email: string;
  email_verified?: boolean;
  first_name?: string | null;
  last_name?: string | null;
}

/** GET /auth/callback?code=...&state=... */
export async function loginCallback(c: Context<AppEnv>): Promise<Response> {
  const env = c.env;
  if (!workosEnabled(env)) return c.redirect(homePath(c), 302);
  const saved = readCookie(c.req.raw, STATE_COOKIE) ?? "";
  const dot = saved.indexOf(".");
  const state = dot > 0 ? saved.slice(0, dot) : "";
  const code = c.req.query("code");
  const sent = c.req.query("state") ?? "";
  if (!state || state !== sent || !code) {
    // A sign-in Formelab didn't start: WorkOS's own pages (Forgot password, an emailed link, its
    // sign-in page opened directly) come back without our state, and the state cookie lasts 10
    // minutes. Such a code is never redeemed (it could be someone else's sign-in); a fresh one is
    // started instead, which WorkOS answers straight away since the person is signed in there.
    // The same when another sign-in started in this browser replaced the state: never carry on as
    // whoever that made, since this one may be someone else (the account just picked comes back).
    // Only once, so a browser that drops cookies gets the message below rather than a loop.
    if (code && !sent.endsWith(RESTARTED)) {
      const ret = state && !sent ? safeReturn(decodeURIComponent(saved.slice(dot + 1)), homePath(c)) : homePath(c);
      const provider = Object.keys(PROVIDERS).find((p) => sent.includes(`-${p}`));
      // A sign-in Formelab started whose method it can't tell: Formelab's own sign-in page, never WorkOS's.
      const to = sent && !provider ? `/login?return=${encodeURIComponent(ret)}` : `/auth/login?again=1${provider ? `&provider=${provider}` : ""}&return=${encodeURIComponent(ret)}`;
      const headers = new Headers({ location: to, "cache-control": "no-store" });
      headers.append("set-cookie", cookieHeader(STATE_COOKIE, "", 0));
      return new Response(null, { status: 302, headers });
    }
    // Nothing to redeem (no code) and someone is signed in, by another tab meanwhile: go straight on.
    const found = await identifyBrowser(c.req.raw, env);
    if (found && !found.user.appOnly) return c.redirect(state ? safeReturn(decodeURIComponent(saved.slice(dot + 1)), homePath(c)) : homePath(c), 302);
    return plainPage(400, "Sign-in expired", "This sign-in link was already used or took too long.", `<p><a href="/login">Log in again</a></p>`);
  }
  const returnTo = safeReturn(decodeURIComponent(saved.slice(dot + 1)), homePath(c));

  const res = await fetch(`${WORKOS_API}/user_management/authenticate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.WORKOS_CLIENT_ID,
      client_secret: env.WORKOS_API_KEY,
      grant_type: "authorization_code",
      code,
    }),
  });
  if (!res.ok) {
    console.error("workos authenticate failed", res.status);
    return plainPage(502, "Couldn't sign you in", "The sign-in service didn't accept this attempt. Go back to Formelab and try again.");
  }
  const signedIn = await res.json<WorkosAuthentication>();
  const forApp = onAdminHost(c) ? null : await appOfReturn(env, returnTo);
  const done = await completeSignIn(c, signedIn, (headers) => {
    headers.set("location", returnTo);
    return new Response(null, { status: 302, headers });
  }, forApp, returnTo);
  done.headers.append("set-cookie", cookieHeader(STATE_COOKIE, "", 0));
  return done;
}

/** A successful answer from WorkOS's /user_management/authenticate. */
export interface WorkosAuthentication {
  user: WorkosUser;
  access_token?: string;
  /** How the person signed in: "Password", "MagicAuth", "GoogleOAuth", … */
  authentication_method?: string;
}

/** The sign-in method this browser used last, for the login page's "Last used" label. */
export const LAST_USED_COOKIE = "__Host-fl_last";
export type LastUsed = "email" | "google";
const lastUsedOf = (method: string | undefined): LastUsed | null =>
  method === "GoogleOAuth" ? "google" : method === "Password" || method === "MagicAuth" ? "email" : null;

/** Remembers that this person has a password, so the login page asks for it. */
export const markHasPassword = (env: Env, email: string) =>
  env.DB.prepare("UPDATE users SET has_password = 1 WHERE email = ?").bind(normEmail(email)).run();

/**
 * Turns a WorkOS sign-in into a Formelab one: checks the email, creates or updates the account
 * (new people land on the waitlist), and starts a session. `respond` builds the response from the
 * headers (cache-control and the session cookie) once everything checks out. `forApp` is the app
 * the person is signing in to, if any (appOfReturn): someone new who is one of its members gets
 * an app user account instead, kept off the waitlist (spec step 4).
 */
export async function completeSignIn(
  c: Context<AppEnv>,
  { user: wu, access_token, authentication_method }: WorkosAuthentication,
  respond: (headers: Headers) => Response,
  forApp: SiteRow | null = null,
  /** Where signing in was headed; an app's "No access" page offers to start it again with another email. */
  returnTo?: string,
): Promise<Response> {
  const env = c.env;
  if (!wu?.email || wu.email_verified === false) {
    return plainPage(403, "Email not verified", "Confirm your email address with the code we sent, then log in again.");
  }

  const email = normEmail(wu.email);
  const workosSid = sessionIdOf(access_token);
  const name = [wu.first_name, wu.last_name].filter(Boolean).join(" ") || null;
  const headers = new Headers({ "cache-control": "no-store" });
  const last = lastUsedOf(authentication_method);
  if (last) headers.append("set-cookie", cookieHeader(LAST_USED_COOKIE, last, 365 * 24 * 3600));
  const remember = () => (authentication_method === "Password" ? markHasPassword(env, email) : null);

  // The admin panel's own sign-in: admins only, nobody is added to the waitlist from here.
  if (onAdminHost(c)) {
    const row = await env.DB.prepare("SELECT is_admin FROM users WHERE email = ?").bind(email).first<{ is_admin: number }>();
    if (!isOwnerEmail(env, email) && row?.is_admin !== 1) {
      return plainPage(403, "Not an admin", `${email} can't manage Formelab. Use your lab at ${aiOrigin(env, c.req.url)} instead.`);
    }
    await upsertUser(env, email, name, { workosId: wu.id });
    await remember();
    headers.append("set-cookie", await startSession(c, email, { expiresAt: now() + ADMIN_SESSION_TTL_MS, workosSid }, headers));
    return respond(headers);
  }

  const approved = isOwnerEmail(env, email) || (await isApproved(env, email));
  let status: "active" | "waitlisted" | "app_user" = approved ? "active" : "waitlisted";
  if (!approved && forApp) {
    const existing = await getUser(env, email);
    if (!existing && !(await isAppMember(env, forApp, email))) return notAMember(env, forApp, email, wu.id, c.req.url, returnTo);
    // New, or only ever signed in to apps: stays an app user. Anyone else keeps their account as it is.
    if (!existing || existing.appOnly) status = "app_user";
  }
  const user = await upsertUser(env, email, name, { status, workosId: wu.id });
  await remember();
  // Someone who signs in to Formelab before being let in lands on the waitlist, so an admin can approve them.
  if (!user.active && !user.appOnly) await addToWaitlist(env, email, c.req.url, "login", (p) => c.executionCtx.waitUntil(p));

  headers.append("set-cookie", await startSession(c, email, { workosSid }, headers));
  return respond(headers);
}

/**
 * A new sign-in on this host, tied to this browser; adds the browser's own cookie to `headers`.
 * Someone else signing in ends the person before's sign-ins in this browser.
 */
async function startSession(c: Context<AppEnv>, email: string, opts: { expiresAt?: number; workosSid: string | null }, headers: Headers): Promise<string> {
  const host = new URL(c.req.url).hostname;
  const { browserId, cookie } = await browserOf(c.req.raw, c.env, host);
  headers.append("set-cookie", cookie);
  const { workosSids } = await endOtherPeople(c.env, browserId, host, email);
  await revokeWorkosSessions(c.env, workosSids);
  return createSession(c.env, email, host, { ...opts, browserId });
}

/**
 * Someone new signing in to an app that hasn't added them: no Formelab record is made, and the
 * WorkOS user the sign-in may just have created is deleted, best effort.
 */
async function notAMember(env: Env, site: SiteRow, email: string, workosId: string, requestUrl: string, returnTo?: string): Promise<Response> {
  if (workosId && env.WORKOS_API_KEY) {
    const res = await fetch(`${WORKOS_API}/user_management/users/${encodeURIComponent(workosId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${env.WORKOS_API_KEY}` },
    }).catch(() => null);
    if (!res?.ok) console.warn("workos user delete failed", res?.status ?? "network");
  }
  // Redirect to a page of its own, branded as the app, so a reload shows it again (post/redirect/get).
  // Back to where the sign-in was headed (an AI tool's connection request keeps its place), else the app.
  const back = returnTo ?? `/auth/app?return=${encodeURIComponent(`${siteOrigin(env, site.host_label, requestUrl)}/`)}`;
  const headers = new Headers({ location: `${aiOrigin(env, requestUrl)}/login/no-access?return=${encodeURIComponent(back)}`, "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(NO_ACCESS_COOKIE, encodeURIComponent(email), 10 * 60));
  return new Response(null, { status: 303, headers });
}

async function isApproved(env: Env, email: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT approved_at FROM waitlist WHERE email = ?").bind(email).first<{ approved_at: number | null }>();
  return !!row?.approved_at;
}

/** The WorkOS session id (`sid`) in an AuthKit access token, or null. */
function sessionIdOf(accessToken: string | undefined): string | null {
  if (!accessToken) return null;
  try {
    const sid = decodeJwt(accessToken).sid;
    return typeof sid === "string" && sid ? sid : null;
  } catch {
    return null;
  }
}

/**
 * POST /auth/logout: ends every Formelab sign-in made in this browser (every host and app, see
 * destroySession) and the WorkOS sessions behind them (so
 * the next "Log in" asks for a password or code again instead of signing straight back in), then
 * goes to the login page of the host the person logged out of.
 *
 * It never redirects: the logout form is posted from pages whose CSP says `form-action 'self'`,
 * which also covers redirects after the POST, so the browser would block one to another host
 * (formelab.ai, or WorkOS). dashboard.js posts it in the background and moves on itself.
 */
export async function logout(c: Context<AppEnv>): Promise<Response> {
  const origin = c.req.header("origin");
  // A form on a page with Referrer-Policy: no-referrer (the AI consent page) sends Origin: null;
  // the browser's own Sec-Fetch-Site still says it came from this site.
  const sameSite = c.req.header("sec-fetch-site") === "same-origin";
  if (origin && origin !== new URL(c.req.url).origin && !sameSite) return plainPage(403, "Not allowed", "Log out from Formelab itself.");
  const id = c.get("sessionId");
  if (id) await endSignIns(c.env, id);
  // "Use a different email" on an AI tool's consent page: back to signing in, then to the same request.
  const form = (c.req.header("content-type") ?? "").includes("form") ? await c.req.formData().catch(() => null) : null;
  const back = safeReturn(String(form?.get("return") ?? ""), "");
  const to = `${onAdminHost(c) ? adminOrigin(c.env, c.req.url) : aiOrigin(c.env, c.req.url)}/login${back ? `?return=${encodeURIComponent(back)}` : ""}`;
  // The web app and admin panel log out in the background and then go to `to` themselves, so
  // nobody sees a page in between; the page is for browsers without JavaScript.
  const page =
    c.req.header("x-formelab-request") === "1"
      ? new Response(JSON.stringify({ to }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })
      : movingOnPage("Logged out", "Logging you out…", to);
  page.headers.append("set-cookie", cookieHeader(SESSION_COOKIE, "", 0));
  return page;
}

/**
 * POST /_platform/sign-out on an app's own host: logs the person out of Formelab in this browser,
 * every app included (the same as Log out in Formelab; other devices stay signed in), for people who only use apps and have no Formelab page to do it
 * from. formelab.signOut() calls it, and the app's "Access denied" page posts it as a form.
 */
export async function appSignOut(c: Context<AppEnv>): Promise<Response> {
  const here = new URL(c.req.url).origin;
  if (c.req.header("origin") !== here) return plainPage(403, "Not allowed", "Log out from the app itself.");
  // Not identifyBrowser: a page left open past its session's end must still log the sign-in out.
  const id = await cookieSessionId(c.req.raw, c.env, new URL(c.req.url).hostname);
  if (id) await endSignIns(c.env, id);
  const res =
    c.req.header("x-formelab-request") === "1"
      ? new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })
      : new Response(null, { status: 303, headers: { location: "/", "cache-control": "no-store" } });
  res.headers.append("set-cookie", cookieHeader(SESSION_COOKIE, "", 0));
  return res;
}

/** Logs this browser out, at Formelab and at WorkOS. */
async function endSignIns(env: Env, sessionId: string): Promise<void> {
  const { workosSids } = await destroySession(env, sessionId);
  await revokeWorkosSessions(env, workosSids);
}

async function revokeWorkosSessions(env: Env, sessionIds: string[]): Promise<void> {
  if (workosEnabled(env)) await Promise.all(sessionIds.map((sid) => revokeWorkosSession(env, sid)));
}

/**
 * Ends a WorkOS session from the server, rather than by sending the browser through WorkOS's
 * logout page: that page only returns to addresses listed in WorkOS's settings and goes to its
 * default otherwise. Logging out of Formelab goes on regardless if WorkOS doesn't answer.
 */
async function revokeWorkosSession(env: Env, sessionId: string): Promise<void> {
  try {
    const res = await fetch(`${WORKOS_API}/user_management/sessions/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.WORKOS_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }),
    });
    if (!res.ok) console.error("workos revoke session failed", res.status);
  } catch {
    console.error("workos revoke session unreachable");
  }
}

/** A page that sends the browser on to `to` straight away, with a link in case it doesn't. */
export function movingOnPage(title: string, message: string, to: string): Response {
  const href = escapeHtml(to);
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${href}"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FAFAF8;color:#6E6D68;font:16px/1.5 system-ui,sans-serif}@media(prefers-color-scheme:dark){body{background:#111110;color:#A8A69F}}
.s{width:28px;height:28px;margin:0 auto 14px;border:3px solid #ECEAE4;border-top-color:#5B4CF5;border-radius:50%;animation:r .8s linear infinite}@keyframes r{to{transform:rotate(1turn)}}a{color:inherit}</style></head>
<body><div><div class="s" aria-hidden="true"></div><p><a href="${href}">${escapeHtml(message)}</a></p></div></body></html>`;
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * GET /auth/app?return=https://<host>/path (on DOMAIN, signed in): hands the sign-in to the web
 * app or a published app's host with a single-use code. The admin panel has its own sign-in.
 */
export async function appHandoff(c: Context<AppEnv>): Promise<Response> {
  const target = handoffTarget(c.env, c.req.url, c.req.query("return"));
  if (!target) return plainPage(400, "Bad request", "Formelab only signs you in to its own apps.");
  const here = new URL(c.req.url);
  const kind = hostKind(target.hostname, c.env);
  // App users get into apps only: the web app means signing in to Formelab itself (see signin.ts gate).
  if (kind === "app" && c.get("user").appOnly) {
    return new Response(null, { status: 302, headers: { location: `/login?return=${encodeURIComponent(here.pathname + here.search)}`, "cache-control": "no-store" } });
  }
  const sessionId = c.get("sessionId");
  // Signed in through Cloudflare Access instead: there is no session to hand over, and sending
  // the visitor back would only bring them here again. Access has to cover that host itself.
  if (!sessionId) {
    if (c.req.query("silent") === "1") return silentBack(target);
    return plainPage(403, "Sign-in required", `Log in to Formelab to open ${target.hostname}.`);
  }
  const code = await mintAppCode(c.env, sessionId, target.hostname, c.req.query("n"));
  const back = new URL("/_auth/callback", target.origin);
  back.searchParams.set("code", code);
  back.searchParams.set("return", target.pathname + target.search);
  return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store" } });
}

/** The web app or a published app's address that /auth/app may send the browser back to, or null. */
export function handoffTarget(env: Env, requestUrl: string, raw: string | undefined): URL | null {
  let target: URL;
  try {
    target = new URL(raw ?? "");
  } catch {
    return null;
  }
  const kind = hostKind(target.hostname, env);
  return target.protocol === new URL(requestUrl).protocol && (kind === "app" || kind === "apps") ? target : null;
}

/** A silent check (a guest on an app) found nobody to sign in: straight back, still a guest. */
export const silentBack = (target: URL) => new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });

/**
 * Sends the browser from this host (the web app or an app) to DOMAIN to pick up a sign-in, with a
 * fresh nonce in this host's HANDOFF_COOKIE that the code it brings back must carry (finding N5).
 * `silent` comes straight back when nobody is signed in to Formelab, instead of asking them to log in.
 */
export function handoffStart(c: Context<AppEnv>, returnUrl: string, silent = false): Response {
  const nonce = newHandoffNonce();
  const to = `${aiOrigin(c.env, c.req.url)}/auth/app?return=${encodeURIComponent(returnUrl)}&n=${nonce}${silent ? "&silent=1" : ""}`;
  const headers = new Headers({ location: to, "cache-control": "no-store" });
  headers.append("set-cookie", cookieHeader(HANDOFF_COOKIE, nonce, HANDOFF_TTL_S));
  return new Response(null, { status: 302, headers });
}

/** GET /_auth/callback?code=...&return=/path (the web app or an app's own host) */
export async function appCallback(c: Context<AppEnv>): Promise<Response> {
  const url = new URL(c.req.url);
  const kind = hostKind(url.hostname, c.env);
  if (kind !== "app" && kind !== "apps") return notFoundPage();
  const ttl = kind === "app" ? APEX_SESSION_TTL_MS : APP_SESSION_TTL_MS;
  // AGAIN marks a hand-off this callback restarted, so a browser that drops cookies stops instead of looping.
  const ret = new URL(safeReturn(c.req.query("return"), "/"), url.origin);
  const again = ret.searchParams.has(AGAIN);
  ret.searchParams.delete(AGAIN);
  // safeReturn already resolved it; checked again so removing AGAIN can never leave another site's address.
  const returnTo = safeReturn(ret.pathname + ret.search + ret.hash, "/");
  const result = await redeemAppCode(c.env, c.req.query("code") ?? "", url.hostname, readCookie(c.req.raw, HANDOFF_COOKIE), ttl);
  if (result.ok) {
    const headers = new Headers({ location: returnTo, "cache-control": "no-store" });
    headers.append("set-cookie", result.cookie);
    headers.append("set-cookie", cookieHeader(HANDOFF_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
  }
  // A sign-in started on DOMAIN (no nonce yet): start again from here, so the code is tied to this browser.
  if (result.reason === "unbound") return handoffStart(c, new URL(returnTo, url.origin).toString());
  if (result.reason === "other_browser") {
    // Never sign in with it. Usually another tab's sign-in replaced or used up this browser's nonce:
    // pick up this browser's own sign-in afresh, once. That can't be the link maker's (finding N5 holds).
    if (!again) {
      ret.searchParams.set(AGAIN, "1");
      return handoffStart(c, ret.toString());
    }
    return plainPage(400, "Open the app again", "This sign-in link was made for another browser, so it can't sign you in here.", `<p><a href="${escapeHtml(returnTo)}">Open the app again</a></p>`);
  }
  return plainPage(400, "Sign-in expired", "This link was already used or took too long. Open the app again.");
}

/** Admin: let someone in from the waitlist, or invite a new address. Emails them the first time. */
export async function approveWaitlist(
  env: Env,
  rawEmail: string,
  opts: { actor?: string; requestUrl?: string; waitUntil?: (p: Promise<unknown>) => void } = {},
): Promise<void> {
  const email = normEmail(rawEmail);
  const t = now();
  const before = await env.DB.prepare("SELECT approved_at FROM waitlist WHERE email = ?").bind(email).first<{ approved_at: number | null }>();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO waitlist (email, created_at, approved_at) VALUES (?1, ?2, ?2)
       ON CONFLICT(email) DO UPDATE SET approved_at = COALESCE(waitlist.approved_at, excluded.approved_at)`,
    ).bind(email, t),
    env.DB.prepare("UPDATE users SET status = 'active' WHERE email = ?").bind(email),
  ]);
  if (!before?.approved_at) {
    if (opts.actor) await audit(env, opts.actor, "waitlist_approve", email, { invited: !before });
    const send = sendEmail(env, acceptedEmail(aiOrigin(env, opts.requestUrl), email));
    if (opts.waitUntil) opts.waitUntil(send);
    else await send;
  }
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

/** Setting a password needs a sign-in this recent, so a stolen or forgotten session can't do it. */
export const PASSWORD_REAUTH_MS = 15 * 60_000;
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 256;

/** Whether the person behind this session signed in recently enough to set a password. */
export async function canSetPassword(env: Env, sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  const at = await signedInAt(env, sessionId);
  return at !== null && now() - at < PASSWORD_REAUTH_MS;
}

/**
 * Sets (or replaces) the signed-in person's password at WorkOS, so they can log in with their
 * email and password instead of a code. WorkOS applies its own password strength rules on top.
 */
export async function setPassword(env: Env, user: User, sessionId: string | undefined, password: unknown): Promise<void> {
  if (!workosEnabled(env)) {
    throw err(400, "passwords_off", "Passwords aren't available here.", "This Formelab signs people in through Cloudflare Access.");
  }
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw err(400, "weak_password", `Use at least ${MIN_PASSWORD_LENGTH} characters.`, "A short phrase of a few words is easy to remember and hard to guess.");
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw err(400, "weak_password", `Use at most ${MAX_PASSWORD_LENGTH} characters.`, "Pick a shorter password.");
  }
  if (!(await canSetPassword(env, sessionId))) {
    throw err(403, "reauth_required", "Log in again before setting a password.", "For your security, you need to have logged in within the last 15 minutes.");
  }
  const row = await env.DB.prepare("SELECT workos_id FROM users WHERE email = ?").bind(user.email).first<{ workos_id: string | null }>();
  if (!row?.workos_id) {
    throw err(403, "reauth_required", "Log in again before setting a password.", "Log out, then log in with your email.");
  }
  const res = await fetch(`${WORKOS_API}/user_management/users/${encodeURIComponent(row.workos_id)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${env.WORKOS_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    const body = await res.json<{ message?: unknown; errors?: { message?: unknown }[] }>().catch(() => null);
    const reason = [body?.errors?.[0]?.message, body?.message].find((m): m is string => typeof m === "string" && m.length > 0);
    console.error("workos set password failed", res.status);
    if (res.status === 400 || res.status === 422) {
      throw err(400, "weak_password", reason ?? "That password wasn't accepted.", "Try a longer password that isn't easy to guess.");
    }
    throw err(502, "upstream", "Couldn't save your password.", "Try again in a minute.");
  }
  await markHasPassword(env, user.email);
  // A new password should lock out anyone holding another of this person's sessions (audit A7).
  await endOtherSessions(env, user.email, sessionId);
  await audit(env, user.email, "password_set", user.email);
}
