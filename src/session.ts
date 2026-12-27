// Browser sessions for Formelab's own login (WorkOS AuthKit).
//
// The cookie is `__Host-` prefixed: host-only, Secure, Path=/. Apps on their own hosts run their
// owners' JavaScript, and the prefix stops them from setting or overwriting the web app's cookie
// from a sibling subdomain. The web app and each app's host therefore get their own session, handed
// over from the apex session through a single-use code (mintAppCode / redeemAppCode).
import type { Env, User } from "./env";
import { now } from "./env";
import { userOf } from "./auth";
import { base32, randomBytes, sha256Hex } from "./util";

export const SESSION_COOKIE = "__Host-fl_session";
export const APEX_SESSION_TTL_MS = 30 * 24 * 3600_000;
export const APP_SESSION_TTL_MS = 12 * 3600_000;
/** The admin panel's session is shorter than the dashboard's. */
export const ADMIN_SESSION_TTL_MS = 8 * 3600_000;
const CODE_TTL_MS = 60_000;
/**
 * Names this browser on DOMAIN (and, separately, on the admin host) across sign-ins, so logging out
 * can end them all. It grants nothing: a sign-in needs SESSION_COOKIE.
 */
export const BROWSER_COOKIE = "__Host-fl_browser";
const BROWSER_TTL_S = 400 * 24 * 3600;
/** Session tokens, hand-off codes, nonces and browser ids: base32 of 32 random bytes. */
const TOKEN_RE = /^[a-z2-7]{20,100}$/;

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Whether the request carries any sign-in at all (a session cookie or an Access JWT), before checking it. */
export const hasSignIn = (req: Request) => !!(readCookie(req, SESSION_COOKIE) || req.headers.get("cf-access-jwt-assertion"));

export function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

const newToken = () => base32(randomBytes(32));

/** Creates a session for `host` and returns the Set-Cookie header value. */
export async function createSession(
  env: Env,
  email: string,
  host: string,
  opts: { parentId?: string; expiresAt?: number; cookieUntil?: number; workosSid?: string | null; browserId?: string } = {},
): Promise<string> {
  const token = newToken();
  const t = now();
  const expiresAt = opts.expiresAt ?? t + APEX_SESSION_TTL_MS;
  await env.DB.prepare("INSERT INTO sessions (id, email, host, parent_id, expires_at, created_at, workos_sid, browser_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), email, host.toLowerCase(), opts.parentId ?? null, expiresAt, t, opts.workosSid ?? null, opts.browserId ?? null)
    .run();
  if (Math.random() < 0.02) {
    await env.DB.batch([
      // An expired handed-over session stays while its sign-in lasts: its cookie can still log that out.
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?1 AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM sessions WHERE expires_at >= ?1))").bind(t),
      env.DB.prepare("DELETE FROM auth_codes WHERE expires_at < ?").bind(t),
    ]);
  }
  return cookieHeader(SESSION_COOKIE, token, Math.max(0, Math.floor(((opts.cookieUntil ?? expiresAt) - t) / 1000)));
}

/**
 * This browser's id for a new sign-in on `host`, and the cookie that keeps it. The sign-in the browser
 * still holds is moved to this id (it may have none, or the browser cookie may be gone), so this
 * sign-in and the next log out can end it.
 */
export async function browserOf(req: Request, env: Env, host: string): Promise<{ browserId: string; cookie: string }> {
  const held = readCookie(req, BROWSER_COOKIE);
  const value = held && TOKEN_RE.test(held) ? held : newToken();
  const browserId = await sha256Hex(value);
  const session = await cookieSessionId(req, env, host);
  if (session) await env.DB.prepare("UPDATE sessions SET browser_id = ? WHERE id = ? AND parent_id IS NULL").bind(browserId, session).run();
  return { browserId, cookie: cookieHeader(BROWSER_COOKIE, value, BROWSER_TTL_S) };
}

/**
 * Ends the sign-ins this browser still holds for anyone but `email`, and the sessions handed over
 * from them, so no app keeps running as the person before. Returns their WorkOS sessions.
 */
export async function endOtherPeople(env: Env, browserId: string, host: string, email: string): Promise<{ workosSids: string[] }> {
  const signIns = "SELECT id FROM sessions WHERE parent_id IS NULL AND browser_id = ?1 AND host = ?2 AND email != ?3";
  const bound = (sql: string) => env.DB.prepare(sql).bind(browserId, host.toLowerCase(), email);
  const [found] = await env.DB.batch<{ workos_sid: string }>([
    bound(`SELECT DISTINCT workos_sid FROM sessions WHERE workos_sid IS NOT NULL AND id IN (${signIns})`),
    bound(`DELETE FROM sessions WHERE parent_id IN (${signIns})`),
    bound(`DELETE FROM sessions WHERE id IN (${signIns})`),
  ]);
  return { workosSids: found!.results.map((r) => r.workos_sid) };
}

/** The session this request's cookie names on `host`, expired or not: enough to end it, never to use it. */
export async function cookieSessionId(req: Request, env: Env, host: string): Promise<string | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || !TOKEN_RE.test(token)) return null;
  const row = await env.DB.prepare("SELECT id FROM sessions WHERE id = ? AND host = ?").bind(await sha256Hex(token), host.toLowerCase()).first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * The user behind a session cookie on this request's host, or null. A session handed over to another
 * host is only valid while the apex session that created it is, so logging out ends both.
 */
export async function sessionFromRequest(req: Request, env: Env): Promise<{ user: User; sessionId: string } | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || !TOKEN_RE.test(token)) return null;
  const id = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.id, s.expires_at, s.host, s.parent_id, u.email, u.name, u.is_admin, u.status,
            p.expires_at AS parent_expires
       FROM sessions s JOIN users u ON u.email = s.email
       LEFT JOIN sessions p ON p.id = s.parent_id
      WHERE s.id = ?`,
  )
    .bind(id)
    .first<{
      id: string; expires_at: number; host: string; parent_id: string | null;
      email: string; name: string | null; is_admin: number; status: string; parent_expires: number | null;
    }>();
  if (!row) return null;
  const t = now();
  if (row.host !== new URL(req.url).hostname.toLowerCase() || row.expires_at <= t) return null;
  if (row.parent_id && (row.parent_expires === null || row.parent_expires <= t)) return null;
  return { user: userOf(row), sessionId: row.id };
}

/**
 * Logs a browser out: the sign-in behind this session and every other one made in the same browser
 * (another person's included), with all the sessions handed over from them. Sign-ins in other
 * browsers stay. Returns the WorkOS sessions behind them, so the caller can end those too.
 */
export async function destroySession(env: Env, sessionId: string): Promise<{ workosSids: string[] }> {
  const row = await env.DB.prepare("SELECT parent_id FROM sessions WHERE id = ?").bind(sessionId).first<{ parent_id: string | null }>();
  if (row?.parent_id) sessionId = row.parent_id;
  // With no browser_id the row comparison is null, leaving only the session itself.
  const signIns = `SELECT id FROM sessions WHERE id = ?1
    OR (parent_id IS NULL AND (browser_id, host) = (SELECT browser_id, host FROM sessions WHERE id = ?1))`;
  const [found] = await env.DB.batch<{ workos_sid: string }>([
    env.DB.prepare(`SELECT DISTINCT workos_sid FROM sessions WHERE workos_sid IS NOT NULL AND id IN (${signIns})`).bind(sessionId),
    env.DB.prepare(`DELETE FROM sessions WHERE parent_id IN (${signIns})`).bind(sessionId),
    env.DB.prepare(`DELETE FROM sessions WHERE id IN (${signIns})`).bind(sessionId),
  ]);
  return { workosSids: found!.results.map((r) => r.workos_sid) };
}

/**
 * Ends every session of `email` except the sign-in `keepSessionId` belongs to (and the sessions
 * handed over from it), e.g. after a password change, so a stolen session stops working.
 */
export async function endOtherSessions(env: Env, email: string, keepSessionId?: string): Promise<void> {
  let keep = "-"; // no session id looks like this, so with nothing to keep every session goes
  if (keepSessionId) {
    const row = await env.DB.prepare("SELECT parent_id FROM sessions WHERE id = ?").bind(keepSessionId).first<{ parent_id: string | null }>();
    keep = row?.parent_id ?? keepSessionId;
  }
  const others = "SELECT id FROM sessions WHERE email = ?1 AND id != ?2 AND COALESCE(parent_id, '') != ?2";
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM auth_codes WHERE session_id IN (${others})`).bind(email, keep),
    env.DB.prepare(`DELETE FROM sessions WHERE id IN (${others})`).bind(email, keep),
  ]);
}

/** When the person behind a session last signed in (the apex sign-in it was handed over from). */
export async function signedInAt(env: Env, sessionId: string): Promise<number | null> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(p.created_at, s.created_at) AS at FROM sessions s LEFT JOIN sessions p ON p.id = s.parent_id WHERE s.id = ?",
  )
    .bind(sessionId)
    .first<{ at: number | null }>();
  return row?.at ?? null;
}

/** The cookie, on the host being signed in to, holding the nonce its hand-off code must carry. */
export const HANDOFF_COOKIE = "__Host-fl_handoff";
export const HANDOFF_TTL_S = 600;
export const newHandoffNonce = () => newToken();

/**
 * A single-use code that lets `host` open its own session for the signed-in apex session. `nonce`
 * is the one the host put in the browser's HANDOFF_COOKIE; without it, the callback won't redeem
 * the code (it restarts the hand-off with one).
 */
export async function mintAppCode(env: Env, sessionId: string, host: string, nonce?: string | null): Promise<string> {
  const code = newToken();
  const nonceHash = nonce && TOKEN_RE.test(nonce) ? await sha256Hex(nonce) : null;
  await env.DB.prepare("INSERT INTO auth_codes (id, session_id, host, expires_at, nonce_hash) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(code), sessionId, host.toLowerCase(), now() + CODE_TTL_MS, nonceHash)
    .run();
  return code;
}

export type RedeemResult =
  | { ok: true; cookie: string }
  /** No usable code (unknown, used, expired, another host, signed out). */
  | { ok: false; reason: "invalid" }
  /** A good code minted without a nonce: restart the hand-off with one. */
  | { ok: false; reason: "unbound" }
  /** A good code bound to another browser's nonce (or this browser lost its cookie). */
  | { ok: false; reason: "other_browser" };

/**
 * Spends a code minted for this host. It only signs the browser in when the code's nonce matches
 * `nonce`, the one in this browser's HANDOFF_COOKIE; the code is spent either way.
 */
export async function redeemAppCode(env: Env, code: string, host: string, nonce: string | null, maxTtlMs = APP_SESSION_TTL_MS): Promise<RedeemResult> {
  if (!TOKEN_RE.test(code)) return { ok: false, reason: "invalid" };
  const row = await env.DB.prepare("DELETE FROM auth_codes WHERE id = ? RETURNING session_id, host, expires_at, nonce_hash")
    .bind(await sha256Hex(code))
    .first<{ session_id: string; host: string; expires_at: number; nonce_hash: string | null }>();
  if (!row || row.host !== host.toLowerCase() || row.expires_at <= now()) return { ok: false, reason: "invalid" };
  if (row.nonce_hash === null) return { ok: false, reason: "unbound" };
  if (!nonce || !TOKEN_RE.test(nonce) || (await sha256Hex(nonce)) !== row.nonce_hash) return { ok: false, reason: "other_browser" };
  const parent = await env.DB.prepare("SELECT email, expires_at FROM sessions WHERE id = ? AND parent_id IS NULL")
    .bind(row.session_id)
    .first<{ email: string; expires_at: number }>();
  if (!parent || parent.expires_at <= now()) return { ok: false, reason: "invalid" };
  const cookie = await createSession(env, parent.email, host, {
    parentId: row.session_id,
    expiresAt: Math.min(parent.expires_at, now() + maxTtlMs),
    // The cookie outlasts the session, so Log out in a page left open overnight still ends the sign-in.
    cookieUntil: parent.expires_at,
  });
  return { ok: true, cookie };
}
