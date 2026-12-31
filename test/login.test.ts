import { safeReturn } from "../src/login";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { appAt, call, onOutbound, OWNER, PAGE, publishHtml, uniq  } from "./helpers";

// The Worker with Formelab's own login (WorkOS) turned on. WorkOS itself is mocked via onOutbound.
const WENV = { ...(env as unknown as Env), WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test" } as Env;

async function w(url: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(url.startsWith("http") ? url : `https://example.com${url}`, { redirect: "manual", ...init });
  const res = await worker.fetch(req, WENV, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** "name=value" for the named cookie in a response's Set-Cookie headers. */
function cookieFrom(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    const pair = c.split(";")[0]!;
    if (pair.startsWith(name + "=") && pair.length > name.length + 1) return pair;
  }
  return null;
}

let authenticated: unknown[] = [];
let revoked: { auth: string | null; body: unknown }[] = [];
let passwordsSet: { url: string; auth: string | null; body: unknown }[] = [];
let workosDeleted: string[] = [];
/** An AuthKit-style access token; only its `sid` claim is read, so it needn't be signed. */
const accessToken = (sid: string) =>
  ["{\"alg\":\"none\"}", JSON.stringify({ sid, sub: "u" })].map((p) => btoa(p).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")).join(".") + ".x";
function mockWorkos(email: string, verified = true, passwordStatus = 200) {
  onOutbound(async (req) => {
    if (req.url === "https://api.workos.com/user_management/authenticate") {
      authenticated.push(await req.json());
      return Response.json({
        user: { id: "user_" + email, email, email_verified: verified, first_name: "Test", last_name: null },
        access_token: accessToken("session_" + email),
      });
    }
    if (req.method === "PUT" && req.url.startsWith("https://api.workos.com/user_management/users/")) {
      passwordsSet.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.json() });
      return passwordStatus === 200
        ? Response.json({ id: "u" })
        : Response.json({ code: "password_strength_error", message: "Password does not meet strength requirements." }, { status: passwordStatus });
    }
    if (req.method === "DELETE" && req.url.startsWith("https://api.workos.com/user_management/users/")) {
      workosDeleted.push(decodeURIComponent(req.url.split("/").pop()!));
      return new Response(null, { status: 202 });
    }
    if (req.url === "https://api.workos.com/user_management/sessions/revoke") {
      revoked.push({ auth: req.headers.get("authorization"), body: await req.json() });
      return new Response(null, { status: 204 });
    }
    return new Response("unexpected", { status: 599 });
  });
}

/** Where a page that moves on by itself (logout) sends the browser. */
function refreshTarget(html: string): string {
  const m = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html);
  return m ? m[1]!.replace(/&amp;/g, "&") : "";
}

/** Goes through /auth/login → (WorkOS) → /auth/callback and returns the session cookie. */
async function signIn(email: string, returnTo = "/app", origin = "https://example.com"): Promise<{ cookie: string; location: string }> {
  const back = await signInRaw(email, returnTo, origin);
  expect(back.status).toBe(302);
  return { cookie: cookieFrom(back, "__Host-fl_session")!, location: back.headers.get("location")! };
}

/** The WorkOS round trip on `origin`, returning the callback's response. */
async function signInRaw(email: string, returnTo: string, origin: string, held = ""): Promise<Response> {
  mockWorkos(email);
  const start = await w(`${origin}/auth/login?provider=google&return=${encodeURIComponent(returnTo)}`);
  const authorize = new URL(start.headers.get("location")!);
  expect(authorize.searchParams.get("redirect_uri")).toBe(`${origin}/auth/callback`);
  const state = authorize.searchParams.get("state")!;
  return w(`${origin}/auth/callback?code=code123&state=${state}`, { headers: { cookie: [cookieFrom(start, "__Host-fl_login")!, held].filter(Boolean).join("; ") } });
}

/** Trades a DOMAIN session for one on another Formelab host, the way a browser does on its first visit. */
async function hostCookie(cookie: string, origin: string): Promise<string> {
  // A browser starts on the host, which sets the hand-off nonce cookie and sends it to DOMAIN...
  const start = await w(`${origin}/`);
  expect(start.status).toBe(302);
  const nonce = cookieFrom(start, "__Host-fl_handoff")!;
  expect(nonce).toBeTruthy();
  // ...which (signed in) sends back a code bound to that nonce, which the host redeems.
  const handoff = await w(start.headers.get("location")!, { headers: { cookie } });
  expect(handoff.status).toBe(302);
  const cb = await w(handoff.headers.get("location")!, { headers: { cookie: nonce } });
  return cookieFrom(cb, "__Host-fl_session")!;
}

const APP = "https://app.example.com";
const ADMIN = "https://admin.example.com";
/** A page of the web app on APP_DOMAIN, signed in as the holder of a DOMAIN session. */
const onApp = async (path: string, cookie: string) => w(APP + path, { headers: { cookie: await hostCookie(cookie, APP) } });

afterEach(() => {
  onOutbound(undefined);
  authenticated = [];
  passwordsSet = [];
  revoked = [];
  workosDeleted = [];
});

describe("login page and WorkOS redirect", () => {
  it("is a Formelab page asking for an email first, with Google below, keeping where to return", async () => {
    const res = await w("/login?return=%2Fapp%2Fshared");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/auth/login?provider=google&amp;return=%2Fapp%2Fshared"');
    expect(html).toContain('<form method="post" action="/login"');
    expect(html).toContain('name="return" value="/app/shared"');
    expect(html).toContain("Continue with email");
    // No Log in / Join the waitlist buttons in the top bar during sign-in.
    expect(html).not.toContain('class="nav-r"');
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("Last used");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self' https://app.example.com https://*.example.app;".slice(0, -1));
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).toContain('/_assets/signin.js?v=');
    expect((await (await w("/login?return=https%3A%2F%2Fevil.test%2F")).text())).toContain('name="return" value="/app"');
  });

  it("without WorkOS keys, keeps the Cloudflare Access button", async () => {
    const html = await (await call("/login")).text();
    expect(html).toContain('href="/app"');
    expect(html).not.toContain("/auth/login");
  });

  it("redirects to WorkOS with a state cookie, and picks the provider", async () => {
    const res = await w("/auth/login?provider=google");
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(url.searchParams.get("client_id")).toBe("client_test");
    expect(url.searchParams.get("provider")).toBe("GoogleOAuth");
    expect(url.searchParams.get("redirect_uri")).toBe("https://example.com/auth/callback");
    const cookie = res.headers.getSetCookie().join("\n");
    expect(cookie).toContain("__Host-fl_login=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(new URL((await w("/auth/login?provider=email")).headers.get("location")!).searchParams.get("provider")).toBe("authkit");
  });

  it("never returns to another site, even through dot segments", () => {
    for (const p of ["/.//evil.test", "/..//evil.test", "/%2e//evil.test", "//evil.test", "/\\evil.test"]) expect(safeReturn(p)).toBe("/app");
    expect(safeReturn("/app/shared?a=1#b")).toBe("/app/shared?a=1#b");
  });

  it("never uses a code whose state doesn't match the cookie: it restarts once, then stops", async () => {
    mockWorkos("x@example.com");
    const start = await w("/auth/login");
    const res = await w("/auth/callback?code=c&state=wrong", { headers: { cookie: cookieFrom(start, "__Host-fl_login")! } });
    expect(res.headers.get("location")).toBe("/login?return=%2Fapp");
    expect(authenticated).toHaveLength(0);
    // A restarted one that still doesn't match: a message with a way back, still without using the code.
    const again = await w("/auth/callback?code=c&state=wrong-r", { headers: { cookie: cookieFrom(start, "__Host-fl_login")! } });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('<a href="/login">Log in again</a>');
    expect(authenticated).toHaveLength(0);
    // Nothing to redeem while signed in (another tab finished): straight on.
    const session = cookieFrom(await signInRaw("x@example.com", "/app", "https://example.com"), "__Host-fl_session")!;
    const on = await w("/auth/callback?state=wrong-r", { headers: { cookie: `${cookieFrom(start, "__Host-fl_login")!}; ${session}` } });
    expect(on.status).toBe(302);
    expect(authenticated).toHaveLength(1);
  });

  it("a Google sign-in that returns after another person signed in from another tab signs in the account picked, not the other one (FX-11)", async () => {
    const picked = `picked-${uniq()}@example.com`, other = `other-${uniq()}@example.com`;
    // Tab B has signed in as other; tab A's Google sign-in comes back with a state another sign-in replaced.
    const bCookie = (await signIn(other)).cookie;
    authenticated = [];
    const tabA = await w("/auth/login?provider=google");
    const stateA = new URL(tabA.headers.get("location")!).searchParams.get("state")!;
    const replaced = await w("/auth/login?provider=google");
    mockWorkos(picked);
    const back = await w(`/auth/callback?code=fromgoogle&state=${stateA}`, { headers: { cookie: `${cookieFrom(replaced, "__Host-fl_login")}; ${bCookie}` } });
    // Not straight on as other: the same Google sign-in again, which returns the account picked.
    expect(back.headers.get("location")).toBe("/auth/login?again=1&provider=google&return=%2Fapp");
    expect(authenticated).toHaveLength(0);
    const restart = await w(back.headers.get("location")!, { headers: { cookie: bCookie } });
    const state = new URL(restart.headers.get("location")!).searchParams.get("state")!;
    const done = await w(`/auth/callback?code=again&state=${state}`, { headers: { cookie: `${cookieFrom(restart, "__Host-fl_login")}; ${bCookie}` } });
    expect(cookieFrom(done, "__Host-fl_session")).toBeTruthy();
    const sessions = (email: string) => env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE email = ?").bind(email).first("n");
    expect(await sessions(picked)).toBeGreaterThan(0);
    expect(await sessions(other)).toBe(0);
  });

  it("restarts a sign-in begun on WorkOS's own pages (no state) instead of failing, without using its code", async () => {
    mockWorkos("x@example.com");
    const res = await w("/auth/callback?code=fromworkos");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/login?again=1&return=%2Fapp");
    expect(authenticated).toHaveLength(0);

    // The restarted sign-in completes normally...
    const start = await w(res.headers.get("location")!);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    expect(state.endsWith("-r")).toBe(true);
    const done = await w(`/auth/callback?code=c&state=${state}`, { headers: { cookie: cookieFrom(start, "__Host-fl_login")! } });
    expect(cookieFrom(done, "__Host-fl_session")).not.toBeNull();
    // ...and only restarts once: without the cookie (a browser dropping it) it stops with a message.
    expect((await w(`/auth/callback?code=c&state=${state}`)).status).toBe(400);
  });

  it("a Google sign-in whose state another tab's sign-in replaced goes back to Google, not WorkOS's own page", async () => {
    mockWorkos("x@example.com");
    const first = await w("/auth/login?provider=google");
    const state = new URL(first.headers.get("location")!).searchParams.get("state")!;
    expect(state).toContain("-google");
    // Another tab signs in meanwhile, which leaves this browser without the first tab's state cookie.
    const res = await w(`/auth/callback?code=c&state=${state}`);
    expect(res.headers.get("location")).toBe("/auth/login?again=1&provider=google&return=%2Fapp");
    expect(authenticated).toHaveLength(0);
    expect(new URL((await w(res.headers.get("location")!)).headers.get("location")!).searchParams.get("provider")).toBe("GoogleOAuth");
    // A sign-in Formelab started whose method it can't tell (from before this change) goes to Formelab's own sign-in page.
    expect((await w("/auth/callback?code=c&state=ABCDEF")).headers.get("location")).toBe("/login?return=%2Fapp");
  });

  it("keeps where to return when the state cookie is there but WorkOS sent no state", async () => {
    const start = await w("/auth/login?return=%2Fapp%2Fshared");
    const res = await w("/auth/callback?code=c", { headers: { cookie: cookieFrom(start, "__Host-fl_login")! } });
    expect(res.headers.get("location")).toBe("/auth/login?again=1&return=%2Fapp%2Fshared");
  });

  it("only returns to paths on Formelab itself", async () => {
    expect((await signIn(`r-${uniq()}@example.com`, "https://evil.test/")).location).toBe("/app");
    expect((await signIn(`r-${uniq()}@example.com`, "//evil.test/")).location).toBe("/app");
    expect((await signIn(`r-${uniq()}@example.com`, "/app/shared")).location).toBe("/app/shared");
  });

  it("refuses unverified emails", async () => {
    mockWorkos("unverified@example.com", false);
    const start = await w("/auth/login");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const res = await w(`/auth/callback?code=c&state=${state}`, { headers: { cookie: cookieFrom(start, "__Host-fl_login")! } });
    expect(res.status).toBe(403);
    expect(cookieFrom(res, "__Host-fl_session")).toBeNull();
  });

  it("sends people without a session to the login screen, then back", async () => {
    const res = await w(`${APP}/shared`);
    expect(res.status).toBe(302);
    const handoff = res.headers.get("location")!;
    expect(handoff).toBe(`https://example.com/auth/app?return=${encodeURIComponent(`${APP}/shared`)}&n=${cookieFrom(res, "__Host-fl_handoff")!.split("=")[1]}`);
    const login = await w(handoff);
    expect(login.headers.get("location")).toBe(`/login?return=${encodeURIComponent(new URL(handoff).pathname + new URL(handoff).search)}`);
  });

  it("switches a guest with a public link to their own account once they're signed in to Formelab", async () => {
    const friend = `friend-${uniq()}@example.com`;
    const ns = uniq();
    const pub = await publishHtml(OWNER, ns, "app", PAGE("guest check"), { allowed_emails: friend });
    const { site } = await pub.json<{ site: { id: string } }>();
    const { publicUrl } = await (await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { public_link: true } })).json<{ publicUrl: string }>();
    const origin = await appAt(ns, "app");
    const link = cookieFrom(await w(publicUrl), "__Host-fl_link")!;
    const nav = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const me = async (cookie: string) => (await w(`${origin}/_api/me`, { headers: { cookie, "x-formelab-mount": "/", "x-formelab-request": "1" } })).json<{ email: string } | null>();

    // Signed out of Formelab: one quiet trip to formelab.ai and straight back, still a guest.
    const check = await w(`${origin}/`, { headers: { ...nav, cookie: link } });
    const to = new URL(check.headers.get("location")!);
    expect(to.pathname).toBe("/auth/app");
    expect(to.searchParams.get("silent")).toBe("1");
    const back = await w(to.toString());
    expect(back.headers.get("location")).toBe(`${origin}/`);
    const checked = cookieFrom(check, "__Host-fl_guest_check")!;
    expect((await w(`${origin}/`, { headers: { ...nav, cookie: `${link}; ${checked}` } })).status).toBe(200); // no loop
    expect(await me(link)).toBeNull();
    // Only the app's own address comes back: anywhere else is refused, never followed.
    const evil = new URL(to);
    evil.searchParams.set("return", "https://evil.test/");
    expect((await w(evil.toString())).status).toBe(302);
    expect((await w(evil.toString())).headers.get("location")).toMatch(/^\/login/);

    // Signed in as someone on the share list: back as themselves, without visiting /_platform/sign-in.
    const { cookie: apex } = await signIn(friend);
    const again = await w(`${origin}/`, { headers: { ...nav, cookie: link } });
    const handoff = await w(again.headers.get("location")!, { headers: { cookie: apex } });
    const cb = await w(handoff.headers.get("location")!, { headers: { cookie: cookieFrom(again, "__Host-fl_handoff")! } });
    const session = cookieFrom(cb, "__Host-fl_session")!;
    expect(await me(`${link}; ${session}`)).toMatchObject({ email: friend });

    // Signed in as someone the app isn't shared with: still a guest, with no error.
    const { cookie: other } = await signIn(`other-${uniq()}@example.com`);
    const third = await w(`${origin}/`, { headers: { ...nav, cookie: link } });
    const h2 = await w(third.headers.get("location")!, { headers: { cookie: other } });
    const cb2 = await w(h2.headers.get("location")!, { headers: { cookie: cookieFrom(third, "__Host-fl_handoff")! } });
    const s2 = cookieFrom(cb2, "__Host-fl_session")!;
    const page = await w(`${origin}/`, { headers: { cookie: `${link}; ${s2}` } });
    expect(page.status).toBe(200);
    expect(await me(`${link}; ${s2}`)).toBeNull();
  });

  it("moves the old dashboard and admin addresses to their own hosts", async () => {
    for (const [from, to] of [
      ["/app", `${APP}/`],
      ["/app/shared?x=1", `${APP}/shared?x=1`],
      ["/app/connect", `${APP}/connect`],
      ["/admin", `${ADMIN}/`],
      ["/admin/waitlist", `${ADMIN}/waitlist`],
    ]) {
      const res = await w(from!);
      expect(res.status, from).toBe(301);
      expect(res.headers.get("location"), from).toBe(to);
    }
  });
});

describe("accounts and the waitlist", () => {
  it("new people land on the waitlist: they can sign in but not create", async () => {
    const email = `new-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const html = await (await onApp("/", cookie)).text();
    expect(html).toContain("You're on the waitlist");
    // Their menu only has My apps (what's shared with them) and Connect your AI.
    expect(html).not.toContain('href="/new"');
    expect(html).not.toContain('href="/spaces"');
    expect(html).toContain('<a href="/" aria-current="page">My apps</a>');
    expect(html).not.toContain("<legend>Owner</legend>");
    expect(html).toContain('href="/connect"');
    expect((await onApp("/new", cookie)).status).toBe(200);
    expect(await (await onApp("/new", cookie)).text()).not.toContain('data-action="upload"');
    const create = await w(`${APP}/_api/admin/namespaces`, {
      method: "POST",
      headers: { cookie: await hostCookie(cookie, APP), "content-type": "application/json", "x-formelab-request": "1" },
      body: JSON.stringify({ label: uniq() }),
    });
    expect(create.status).toBe(403);
    expect((await create.json<{ error: { code: string } }>()).error.code).toBe("waitlisted");
    const row = await env.DB.prepare("SELECT email FROM waitlist WHERE email = ?").bind(email).first();
    expect(row).toBeTruthy();
  });

  it("an admin can let them in; the next request is active", async () => {
    const email = `wait-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const approve = await call("/_api/admin/waitlist/approve", { as: OWNER, method: "POST", json: { email } });
    expect(approve.status).toBe(200);
    const html = await (await onApp("/", cookie)).text();
    expect(html).toContain('href="/new"');
  });

  it("invited people are active from their first sign-in, and only admins can invite", async () => {
    const email = `inv-${uniq()}@example.com`;
    expect((await call("/_api/admin/waitlist/approve", { as: "someone@example.com", method: "POST", json: { email } })).status).toBe(403);
    expect((await call("/_api/admin/waitlist/approve", { as: OWNER, method: "POST", json: { email } })).status).toBe(200);
    const { cookie } = await signIn(email);
    expect(await (await onApp("/", cookie)).text()).not.toContain("You're on the waitlist");
  });

  it("the owner is active on first sign-in", async () => {
    const { cookie } = await signIn(OWNER);
    expect(await (await onApp("/", cookie)).text()).toContain(`<a class="link" href="${ADMIN}/" target="_blank" rel="noopener">Admin panel ↗</a>`);
  });
});

describe("the admin panel's own sign-in", () => {
  const sessionLength = async (host: string) => {
    const row = await env.DB.prepare("SELECT expires_at - created_at AS len FROM sessions WHERE host = ? ORDER BY created_at DESC LIMIT 1").bind(host).first<{ len: number }>();
    return row!.len;
  };

  it("is separate from the web app's: a lab sign-in doesn't open the admin panel", async () => {
    const { cookie } = await signIn(OWNER);
    // The lab's session isn't valid on the admin host, and can't be handed over to it.
    const first = await w(`${ADMIN}/users`, { headers: { cookie } });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/login?return=%2Fusers");
    expect((await w(`/auth/app?return=${encodeURIComponent(ADMIN + "/")}`, { headers: { cookie } })).status).toBe(400);
    expect((await w(`${ADMIN}/_auth/callback?code=abcdefghijklmnopqrstuvwxyz`)).status).toBe(302);
    // The admin login screen has no waitlist and no way into the lab.
    const login = await (await w(`${ADMIN}/login?return=%2Fusers`)).text();
    expect(login).toContain("Formelab admin");
    expect(login).toContain('href="/auth/login?provider=google&amp;return=%2Fusers"');
    expect(login).not.toContain("waitlist");
  });

  it("signs admins in on the admin host for 8 hours, apart from their lab", async () => {
    const admin = await signIn(OWNER, "/users", ADMIN);
    expect(admin.location).toBe("/users");
    expect(await sessionLength("admin.example.com")).toBeLessThanOrEqual(8 * 3600_000);
    const page = await w(`${ADMIN}/users`, { headers: { cookie: admin.cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain("My lab");
    expect(html).not.toContain("example.app");
    // The admin session doesn't sign anyone in to the lab, and logging out of one leaves the other.
    expect((await w(`${APP}/`, { headers: { cookie: admin.cookie } })).status).toBe(302);
    const lab = await signIn(OWNER);
    const out = await w(`${ADMIN}/auth/logout`, { method: "POST", headers: { cookie: admin.cookie, origin: ADMIN } });
    // Straight back to the admin login page, never through WorkOS (whose logout page would only
    // return to addresses listed in its settings, and otherwise to formelab.ai, i.e. the lab).
    expect(refreshTarget(await out.text())).toBe(`${ADMIN}/login`);
    expect(revoked).toEqual([{ auth: "Bearer sk_test", body: { session_id: `session_${OWNER}` } }]);
    expect((await w(`${ADMIN}/`, { headers: { cookie: admin.cookie } })).status).toBe(302);
    expect((await onApp("/", lab.cookie)).status).toBe(200);
  });

  it("turns away people who aren't admins, without adding them anywhere", async () => {
    const email = `notadmin-${uniq()}@example.com`;
    const res = await signInRaw(email, "/", ADMIN);
    expect(res.status).toBe(403);
    expect(cookieFrom(res, "__Host-fl_session")).toBeNull();
    expect(await env.DB.prepare("SELECT email FROM users WHERE email = ?").bind(email).first()).toBeNull();
    expect(await env.DB.prepare("SELECT email FROM waitlist WHERE email = ?").bind(email).first()).toBeNull();
  });
});

describe("accounts and the waitlist, continued", () => {

  it("logging out ends the session", async () => {
    const { cookie } = await signIn(`out-${uniq()}@example.com`);
    const res = await w("/auth/logout", { method: "POST", headers: { cookie, origin: "https://example.com" } });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().join("\n")).toContain("Max-Age=0");
    expect((await w("/auth/app?return=" + encodeURIComponent(APP + "/"), { headers: { cookie } })).status).toBe(302);
    expect((await w("/auth/app?return=" + encodeURIComponent(APP + "/"), { headers: { cookie } })).headers.get("location")).toMatch(/^\/login/);

    // "Use a different email" on an AI tool's consent page: log out, then sign in again for the same request.
    const { cookie: again } = await signIn(`out3-${uniq()}@example.com`);
    const back = "/app-authorize/crm-abc?client_id=x&state=s1";
    const sw = await w("/auth/logout", { method: "POST", headers: { cookie: again, origin: "https://example.com", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ return: back }).toString() });
    expect(refreshTarget(await sw.text())).toBe(`https://example.com/login?return=${encodeURIComponent(back)}`);
    // The consent page has Referrer-Policy: no-referrer, so its form arrives with Origin: null;
    // Sec-Fetch-Site says it's from this site. Without that, a null origin is still refused.
    const { cookie: fourth } = await signIn(`out5-${uniq()}@example.com`);
    const form = { "content-type": "application/x-www-form-urlencoded", origin: "null" };
    const body = new URLSearchParams({ return: back }).toString();
    expect((await w("/auth/logout", { method: "POST", headers: { cookie: fourth, ...form }, body })).status).toBe(403);
    const fromConsent = await w("/auth/logout", { method: "POST", headers: { cookie: fourth, ...form, "sec-fetch-site": "same-origin" }, body });
    expect(refreshTarget(await fromConsent.text())).toBe(`https://example.com/login?return=${encodeURIComponent(back)}`);
    // Only Formelab's own paths.
    const { cookie: third } = await signIn(`out4-${uniq()}@example.com`);
    const evil = await w("/auth/logout", { method: "POST", headers: { cookie: third, origin: "https://example.com", "content-type": "application/x-www-form-urlencoded" }, body: "return=%2F%2Fevil.test%2F" });
    expect(refreshTarget(await evil.text())).toBe("https://example.com/login");
  });

  it("logging out on the web app ends the sign-in everywhere, WorkOS included", async () => {
    const email = `out2-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const appCookie = await hostCookie(cookie, APP);
    expect((await w(`${APP}/`, { headers: { cookie: appCookie } })).status).toBe(200);
    const res = await w(`${APP}/auth/logout`, { method: "POST", headers: { cookie: appCookie, origin: APP } });
    // Not a redirect: the web app's CSP (form-action 'self') would block one to another host.
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(refreshTarget(await res.text())).toBe("https://example.com/login");
    expect(revoked).toEqual([{ auth: "Bearer sk_test", body: { session_id: `session_${email}` } }]);
    expect((await w(`${APP}/`, { headers: { cookie: appCookie } })).status).toBe(302);
    expect((await w("/auth/app?return=" + encodeURIComponent(APP + "/"), { headers: { cookie } })).headers.get("location")).toMatch(/^\/login/);
  });

  it("the web app logs out in the background, then goes where the answer says", async () => {
    const email = `bg-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const res = await w(`${APP}/auth/logout`, { method: "POST", headers: { cookie: await hostCookie(cookie, APP), origin: APP, "x-formelab-request": "1" } });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.getSetCookie().join("\n")).toContain("Max-Age=0");
    const { to } = (await res.json()) as { to: string };
    expect(to).toBe("https://example.com/login");
    expect(revoked).toHaveLength(1);
  });

  it("logging out still works when WorkOS doesn't answer", async () => {
    const { cookie } = await signIn(`down-${uniq()}@example.com`);
    onOutbound(async () => new Response("down", { status: 503 }));
    const res = await w("/auth/logout", { method: "POST", headers: { cookie, origin: "https://example.com", "x-formelab-request": "1" } });
    expect(((await res.json()) as { to: string }).to).toBe("https://example.com/login");
    expect(res.headers.getSetCookie().join("\n")).toContain("Max-Age=0");
  });

  it("logging out a session from before WorkOS sessions were recorded still works", async () => {
    const { cookie } = await signIn(`old-${uniq()}@example.com`);
    await env.DB.prepare("UPDATE sessions SET workos_sid = NULL").run();
    const res = await w("/auth/logout", { method: "POST", headers: { cookie, origin: "https://example.com" } });
    expect(refreshTarget(await res.text())).toBe("https://example.com/login");
    expect(revoked).toHaveLength(0);
  });

  it("refuses a logout posted from another site", async () => {
    const { cookie } = await signIn(`csrf-${uniq()}@example.com`);
    const res = await w(`${APP}/auth/logout`, { method: "POST", headers: { cookie: await hostCookie(cookie, APP), origin: "https://evil.test" } });
    expect(res.status).toBe(403);
  });

  it("a session cookie only works on the host it was made for", async () => {
    const { cookie } = await signIn(`host-${uniq()}@example.com`);
    const ns = uniq();
    await publishHtml(OWNER, ns, "h", PAGE("h"));
    const res = await w(`${await appAt(ns, "h")}/`, { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("https://example.com/auth/app?return=");
  });
});

describe("my apps", () => {
  it("lists apps shared with you next to your own, each marked as yours or someone else's", async () => {
    const ns = uniq();
    const friend = `friend-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "private", PAGE("p"), { title: "Private app" });
    await publishHtml(OWNER, ns, "shared", PAGE("s"), { title: "Shared app", allowed_emails: friend });

    const { cookie } = await signIn(friend);
    const theirs = await (await onApp("/", cookie)).text();
    expect(theirs).toContain("Shared app");
    expect(theirs).not.toContain("Private app");
    expect(theirs).toContain('data-owner="shared"');
    expect(theirs).toContain(`From ${OWNER}`);
    expect(theirs).toContain("Viewer");

    const stranger = await signIn(`stranger-${uniq()}@example.com`);
    expect(await (await onApp("/", stranger.cookie)).text()).not.toContain("Shared app");

    // The owner sees both as their own, in Made by you.
    const mine = await (await call("/app", { as: OWNER })).text();
    expect(mine).toContain("Made by you");
    expect(mine).toMatch(/data-owner="mine" data-name="private app"/);
    expect(mine).toMatch(/data-owner="mine" data-name="shared app"/);
  });

  it("sends the old Shared with me address to My apps, filtered to other people's apps", async () => {
    const { cookie } = await signIn(`old-link-${uniq()}@example.com`);
    const res = await onApp("/shared", cookie);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/?owner=others");
  });
});

describe("app hosts get their own session", () => {
  it("hands the session over with a single-use code", async () => {
    const ns = uniq();
    const friend = `ns-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "app", PAGE("hello friend"), { allowed_emails: friend });
    await publishHtml(OWNER, ns, "other", PAGE("other app"), { allowed_emails: friend });
    const app = await appAt(ns, "app");
    const { cookie } = await signIn(friend);

    // 1. The app host sends the visitor to the apex, with a nonce in a cookie on the app's host.
    const first = await w(`${app}/page?x=1`);
    const handoffUrl = first.headers.get("location")!;
    const nonce = cookieFrom(first, "__Host-fl_handoff")!;
    expect(handoffUrl).toBe(`https://example.com/auth/app?return=${encodeURIComponent(`${app}/page?x=1`)}&n=${nonce.split("=")[1]}`);
    expect(first.headers.getSetCookie().find((c) => c.startsWith("__Host-fl_handoff="))).toContain("HttpOnly");

    // 2. The apex, signed in, sends back a code.
    const handoff = await w(handoffUrl, { headers: { cookie } });
    const back = new URL(handoff.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(`${app}/_auth/callback`);
    expect(back.searchParams.get("return")).toBe("/page?x=1");

    // 3. The app host trades the code for its own cookie, in the browser holding the nonce.
    const cb = await w(back.toString(), { headers: { cookie: nonce } });
    expect(cb.headers.get("location")).toBe("/page?x=1");
    const appCookie = cookieFrom(cb, "__Host-fl_session")!;
    expect(appCookie).toBeTruthy();
    expect(appCookie).not.toBe(cookie);
    const page = await w(`${app}/`, { headers: { cookie: appCookie } });
    expect(await page.text()).toContain("hello friend");

    // The code works once, and only on its own host; the cookie doesn't open another app in the space.
    expect((await w(back.toString(), { headers: { cookie: nonce } })).status).toBe(400);
    const other = await appAt(ns, "other");
    expect((await w(`${other}/_auth/callback?code=${back.searchParams.get("code")}`)).status).toBe(400);
    expect((await w(`${other}/`, { headers: { cookie: appCookie } })).status).toBe(302);

    // The app-host cookie isn't a dashboard login, and logging out ends both.
    expect((await w(`${APP}/`, { headers: { cookie: appCookie } })).status).toBe(302);
    await w("/auth/logout", { method: "POST", headers: { cookie } });
    expect((await w(`${app}/`, { headers: { cookie: appCookie } })).status).toBe(302);
  });

  it("a sign-in link made for another browser can't sign this one in (login CSRF)", async () => {
    const ns = uniq();
    const attacker = `atk-${uniq()}@example.com`;
    const victim = `vic-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "app", PAGE("hi"), { allowed_emails: `${attacker}, ${victim}` });
    const app = await appAt(ns, "app");
    const { cookie: attackerCookie } = await signIn(attacker);

    // Someone mints a code in their own browser and sends the callback link to someone else.
    const first = await w(`${app}/`);
    const handoff = await w(first.headers.get("location")!, { headers: { cookie: attackerCookie } });
    const link = handoff.headers.get("location")!;
    // The other browser has no nonce cookie (or its own): no sign-in with the link, and the code is spent.
    // It starts its own hand-off instead, which only ever picks up its own sign-in (here, none: log in).
    const theirs = await w(`${app}/`); // the victim's browser started a sign-in of its own at some point
    for (const cookie of [undefined, cookieFrom(theirs, "__Host-fl_handoff")!]) {
      const minted = (await w((await w(`${app}/`)).headers.get("location")!, { headers: { cookie: attackerCookie } })).headers.get("location")!;
      const res = await w(minted, { headers: cookie ? { cookie } : {} });
      expect(cookieFrom(res, "__Host-fl_session")).toBeNull();
      expect(res.headers.get("location")).toContain("https://example.com/auth/app?return=");
      const own = await w(res.headers.get("location")!);
      expect(own.headers.get("location")).toContain("/login");
    }
    await w(link); // spent by any visit, even one that can't sign in
    expect(await (await w(link, { headers: { cookie: cookieFrom(first, "__Host-fl_handoff")! } })).text()).toContain("already used");

    // A code minted without a nonce (a sign-in started on DOMAIN) never signs anyone in at the callback:
    // the host starts the hand-off again with a nonce of its own.
    const direct = await w(`/auth/app?return=${encodeURIComponent(`${app}/x`)}`, { headers: { cookie: attackerCookie } });
    const restart = await w(direct.headers.get("location")!);
    expect(restart.status).toBe(302);
    expect(cookieFrom(restart, "__Host-fl_session")).toBeNull();
    expect(cookieFrom(restart, "__Host-fl_handoff")).toBeTruthy();
    expect(restart.headers.get("location")).toMatch(new RegExp(`^https://example\\.com/auth/app\\?return=${encodeURIComponent(`${app}/x`).replace(/\./g, "\\.")}&n=`));
    void victim;
  });

  it("people who weren't shared the app still can't open it", async () => {
    const ns = uniq();
    await publishHtml(OWNER, ns, "", PAGE("secret stuff"));
    const { cookie } = await signIn(`nope-${uniq()}@example.com`);
    const app = await appAt(ns, "");
    const page = await w(`${app}/`, { headers: { cookie: await hostCookie(cookie, app) } });
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain("secret stuff");
  });

  it("waitlisted people can't open apps open to all members, only ones shared with them", async () => {
    const ns = uniq();
    const email = `wl-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "open", PAGE("members only"), { visibility: "all" });
    await publishHtml(OWNER, ns, "mine", PAGE("shared by name"), { allowed_emails: email });
    const { cookie } = await signIn(email); // lands on the waitlist
    const hosts = { open: await appAt(ns, "open"), mine: await appAt(ns, "mine") };
    const cookies = { open: await hostCookie(cookie, hosts.open), mine: await hostCookie(cookie, hosts.mine) };
    const get = (app: "open" | "mine", path: string, headers: Record<string, string> = {}) =>
      w(`${hosts[app]}${path}`, { headers: { cookie: cookies[app], ...headers } });

    const open = await get("open", "/");
    expect(open.status).toBe(403);
    const text = await open.text();
    expect(text).toContain("still on the waitlist");
    expect(text).not.toContain("members only");
    // Nor its data, through the app API.
    expect((await get("open", "/_api/kv", { "x-formelab-mount": "/" })).status).toBe(403);
    // An app shared with them by name still works.
    expect(await (await get("mine", "/")).text()).toContain("shared by name");
    expect((await get("mine", "/_api/kv", { "x-formelab-mount": "/" })).status).toBe(200);
    // Listing the namespace doesn't show the members-only app either.
    const listed = await w(`${APP}/_api/admin/sites?namespace=${ns}`, { headers: { cookie: await hostCookie(cookie, APP) } });
    expect((await listed.json<{ mountPath: string }[]>()).map((s) => s.mountPath)).toEqual(["mine"]);

    // Once they're let in, the members-only app opens.
    expect((await call("/_api/admin/waitlist/approve", { as: OWNER, method: "POST", json: { email } })).status).toBe(200);
    expect(await (await get("open", "/")).text()).toContain("members only");
  });

  it("a new sign-in in this browser ends the one it had, so one Log out in an app ends it everywhere", async () => {
    const ns = uniq();
    const a = `a-${uniq()}@example.com`, b = `b-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "app", PAGE("shared app"), { allowed_emails: `${a}, ${b}` });
    const app = await appAt(ns, "app");
    const { cookie: aCookie } = await signIn(a);
    const aApp = await hostCookie(aCookie, app);
    expect((await w(`${app}/`, { headers: { cookie: aApp } })).status).toBe(200);

    // Someone else signs in to Formelab in the same browser (it still sends a's cookie).
    mockWorkos(b);
    const start = await w("/auth/login?provider=google");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const done = await w(`/auth/callback?code=c&state=${state}`, { headers: { cookie: `${cookieFrom(start, "__Host-fl_login")}; ${aCookie}` } });
    const bCookie = cookieFrom(done, "__Host-fl_session")!;
    expect(revoked.map((r) => (r.body as { session_id: string }).session_id)).toEqual([`session_${a}`]);
    // a's sign-in is over, the app's included: the app no longer opens as a.
    const sessions = (email: string) => env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE email = ?").bind(email).first("n");
    expect(await sessions(a)).toBe(0);
    expect((await w(`${app}/`, { headers: { cookie: aApp } })).status).toBe(302);

    // b's app sign-in, then one Log out in the app: nobody is signed in any more.
    const bApp = await hostCookie(bCookie, app);
    const out = await w(`${app}/_platform/sign-out`, { method: "POST", headers: { origin: app, "x-formelab-request": "1", cookie: bApp } });
    expect(out.status).toBe(200);
    expect(await sessions(b)).toBe(0);
    expect((await w(`${app}/`, { headers: { cookie: bApp } })).status).toBe(302);
  });

  it("an app sign-in whose hand-off another tab replaced or finished starts again in this browser instead of stopping (FX-11)", async () => {
    const ns = uniq();
    const friend = `ns-${uniq()}@example.com`;
    await publishHtml(OWNER, ns, "app", PAGE("hello friend"), { allowed_emails: friend });
    const app = await appAt(ns, "app");
    const { cookie } = await signIn(friend);
    // Tab A starts a hand-off; tab B starts another and finishes it, which clears the nonce cookie.
    const tabA = await w(`${app}/page`);
    await hostCookie(cookie, app);
    const codeA = (await w(tabA.headers.get("location")!, { headers: { cookie } })).headers.get("location")!;
    const back = await w(codeA);
    // Never signed in with tab A's code, but not a dead end: a fresh hand-off from this browser.
    expect(cookieFrom(back, "__Host-fl_session")).toBeNull();
    expect(back.headers.get("location")).toContain("/auth/app?return=");
    const fresh = cookieFrom(back, "__Host-fl_handoff")!;
    const code = (await w(back.headers.get("location")!, { headers: { cookie } })).headers.get("location")!;
    const cb = await w(code, { headers: { cookie: fresh } });
    expect(cb.headers.get("location")).toBe("/page");
    expect((await w(`${app}/`, { headers: { cookie: cookieFrom(cb, "__Host-fl_session")! } })).status).toBe(200);
    // A replaced nonce restarts the same way.
    const tabC = await w(`${app}/page`);
    const nonceD = cookieFrom(await w(`${app}/other`), "__Host-fl_handoff")!;
    const codeC = (await w(tabC.headers.get("location")!, { headers: { cookie } })).headers.get("location")!;
    expect((await w(codeC, { headers: { cookie: nonceD } })).headers.get("location")).toContain("/auth/app?return=");
    // A return address that only becomes another host once resolved stays on the app.
    const tabE = await w(`${app}/page`);
    const codeE = new URL((await w(tabE.headers.get("location")!, { headers: { cookie } })).headers.get("location")!);
    codeE.searchParams.set("return", "/%2e//evil.example/x");
    const sneaky = await w(codeE.toString(), { headers: { cookie: cookieFrom(tabE, "__Host-fl_handoff")! } });
    expect(cookieFrom(sneaky, "__Host-fl_session")).toBeTruthy();
    expect(sneaky.headers.get("location")).not.toMatch(/^\/\//);
    // Only once: a browser that keeps losing the cookie gets a message with a way back, not a loop.
    const again = await w(back.headers.get("location")!, { headers: { cookie } });
    const page = await w(again.headers.get("location")!);
    expect(page.status).toBe(400);
    expect(await page.text()).toContain('<a href="/page">Open the app again</a>');
  });

  it("only hands sessions to Formelab's own hosts", async () => {
    const { cookie } = await signIn(`evil-${uniq()}@example.com`);
    for (const target of ["https://evil.test/", "https://example.com/app", "http://x-a2b3.example.app/", "https://x.example.com/", "https://admin.example.com/", "not a url"]) {
      expect((await w(`/auth/app?return=${encodeURIComponent(target)}`, { headers: { cookie } })).status, target).toBe(400);
    }
  });
});

describe("passwords", () => {
  const put = (cookie: string, password: unknown) =>
    w(`${APP}/_api/admin/account/password`, {
      method: "PUT",
      headers: { cookie, origin: APP, "x-formelab-request": "1", "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });

  it("right after signing in, someone can set a password at WorkOS", async () => {
    const email = `pw-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const appCookie = await hostCookie(cookie, APP);
    const page = await (await w(`${APP}/account`, { headers: { cookie: appCookie } })).text();
    expect(page).toContain('data-action="password-set"');
    expect(page).toContain('autocomplete="new-password"');

    const res = await put(appCookie, "correct horse battery");
    expect(res.status).toBe(200);
    expect(passwordsSet).toEqual([
      { url: `https://api.workos.com/user_management/users/${encodeURIComponent("user_" + email)}`, auth: "Bearer sk_test", body: { password: "correct horse battery" } },
    ]);
    const logged = await env.DB.prepare("SELECT action FROM audit WHERE actor = ? AND action = 'password_set'").bind(email).first();
    expect(logged).not.toBeNull();
  });

  it("the account menu links to it", async () => {
    const { cookie } = await signIn(`pwm-${uniq()}@example.com`);
    expect(await (await onApp("/", cookie)).text()).toContain('href="/account"');
  });

  it("asks for a fresh sign-in when the last one is old", async () => {
    const email = `pwold-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const appCookie = await hostCookie(cookie, APP);
    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ? WHERE email = ?").bind(60 * 60_000, email).run();

    const page = await (await w(`${APP}/account`, { headers: { cookie: appCookie } })).text();
    expect(page).not.toContain('data-action="password-set"');
    const relogin = /href="([^"]+)">Log in again/.exec(page)![1]!.replace(/&amp;/g, "&");
    const url = new URL(relogin);
    expect(url.origin + url.pathname).toBe("https://example.com/login");
    expect(url.searchParams.get("return")).toBe(`/auth/app?return=${encodeURIComponent(`${APP}/account`)}`);

    const res = await put(appCookie, "correct horse battery");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("reauth_required");
    expect(passwordsSet).toHaveLength(0);
  });

  it("turns down short passwords before asking WorkOS, and passes on WorkOS's reason", async () => {
    const email = `pwweak-${uniq()}@example.com`;
    const { cookie } = await signIn(email);
    const appCookie = await hostCookie(cookie, APP);
    expect((await put(appCookie, "short")).status).toBe(400);
    expect((await put(appCookie, 12345678901)).status).toBe(400);
    expect(passwordsSet).toHaveLength(0);

    mockWorkos(email, true, 422);
    const res = await put(appCookie, "aaaaaaaaaaaa");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Password does not meet strength requirements.");
  });

  it("needs the web app's own request header, like the rest of its API", async () => {
    const { cookie } = await signIn(`pwcsrf-${uniq()}@example.com`);
    const res = await w(`${APP}/_api/admin/account/password`, {
      method: "PUT",
      headers: { cookie: await hostCookie(cookie, APP), "content-type": "application/json" },
      body: JSON.stringify({ password: "correct horse battery" }),
    });
    expect(res.status).toBe(403);
    expect(passwordsSet).toHaveLength(0);
  });
});

describe("Formelab's own sign-in page", () => {
  let calls: { url: string; body: Record<string, unknown> }[] = [];
  /** WorkOS's API: `answer` decides each call's response; unknown calls fail loudly. */
  function mockApi(answer: (path: string, body: Record<string, unknown>) => Response | undefined) {
    calls = [];
    onOutbound(async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({ url: req.url, body });
      return answer(new URL(req.url).pathname, body) ?? new Response("unexpected", { status: 599 });
    });
  }
  const signedIn = (email: string, method = "MagicAuth") =>
    Response.json({
      user: { id: "user_" + email, email, email_verified: true, first_name: "Pat", last_name: null },
      access_token: accessToken("session_" + email),
      authentication_method: method,
    });

  const post = (path: string, fields: Record<string, string>, opts: { origin?: string; cookie?: string; host?: string; ip?: string } = {}) => {
    const host = opts.host ?? "https://example.com";
    const headers: Record<string, string> = { origin: opts.origin ?? host, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": opts.ip ?? "203.0.113.9", "user-agent": "test-browser" };
    if (opts.cookie) headers.cookie = opts.cookie;
    return w(host + path, { method: "POST", headers, body: new URLSearchParams(fields).toString() });
  };

  it("asks people with a password for it, and logs them in", async () => {
    const email = `pass-${uniq()}@example.com`;
    await env.DB.prepare("INSERT INTO users (email, created_at, has_password) VALUES (?, 0, 1)").bind(email).run();
    mockApi((path, body) => (path === "/user_management/authenticate" && body.password === "right password!" ? signedIn(email, "Password") : undefined));
    const step = await post("/login", { email: email.toUpperCase(), action: "email", return: "/app/shared" });
    const stepHtml = await step.text();
    expect(stepHtml).toContain("Enter your password");
    expect(stepHtml).toContain('autocomplete="current-password"');
    expect(stepHtml).toContain(`value="${email}"`);
    expect(calls).toHaveLength(0);
    // The same page as for an email with no account, so it doesn't tell anyone who has a password.
    const unknown = `nobody-${uniq()}@example.com`;
    const unknownHtml = await (await post("/login", { email: unknown, action: "email", return: "/app/shared" })).text();
    expect(unknownHtml.replaceAll(unknown, "EMAIL")).toBe(stepHtml.replaceAll(email, "EMAIL"));

    const res = await post("/login", { email, password: "right password!", action: "password", return: "/app/shared" });
    // Straight on, no page in between: the login page's CSP lets the form lead to the web app.
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/app/shared");
    const cookie = cookieFrom(res, "__Host-fl_session")!;
    expect(cookie).not.toBeNull();
    expect(calls[0]!.body).toMatchObject({ grant_type: "password", email, client_id: "client_test", client_secret: "sk_test", ip_address: "203.0.113.9", user_agent: "test-browser" });
    // A real session, recording the WorkOS session for logout.
    const row = await env.DB.prepare("SELECT workos_sid FROM sessions WHERE email = ?").bind(email).first<{ workos_sid: string }>();
    expect(row!.workos_sid).toBe(`session_${email}`);
    // The next visit labels email as the way they logged in last time.
    const last = cookieFrom(res, "__Host-fl_last")!;
    expect(last).toBe("__Host-fl_last=email");
    expect(await (await w("/login", { headers: { cookie: last } })).text()).toContain("Last used");
  });

  it("asks everyone for a password first and only emails a code when asked", async () => {
    const email = `new-${uniq()}@example.com`;
    mockApi((path) => (path === "/user_management/magic_auth" ? Response.json({ id: "ma_1" }) : undefined));
    const step = await post("/login", { email, action: "email" });
    const stepHtml = await step.text();
    expect(stepHtml).toContain("Enter your password");
    expect(stepHtml).toContain("haven&#39;t set a password".replace("&#39;", "'"));
    expect(calls).toHaveLength(0);

    const res = await post("/login", { email, action: "code" });
    const html = await res.text();
    expect(html).toContain("If there's an account for <b>" + email + "</b>, we've sent a code.");
    expect(calls[0]!.url).toBe("https://api.workos.com/user_management/magic_auth");
    expect(html).toContain('value="use-password"');
    expect(await (await post("/login", { email, action: "use-password" })).text()).toContain("Enter your password");
  });

  it("remembers that someone has a password once they log in with one", async () => {
    const email = `remember-${uniq()}@example.com`;
    mockApi(() => signedIn(email, "Password"));
    await post("/login", { email, password: "a password here", action: "password" });
    const row = await env.DB.prepare("SELECT has_password FROM users WHERE email = ?").bind(email).first<{ has_password: number }>();
    expect(row!.has_password).toBe(1);
  });

  it("says so when the password is wrong, keeping the email", async () => {
    mockApi(() => Response.json({ error: "invalid_grant", error_description: "Invalid credentials." }, { status: 400 }));
    const res = await post("/login", { email: "who@example.com", password: "nope", action: "password" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("That password isn&#39;t right");
    expect(html).toContain('value="who@example.com"');
    expect(cookieFrom(res, "__Host-fl_session")).toBeNull();
  });

  it("emails a code and logs in with it; new people land on the waitlist", async () => {
    const email = `code-${uniq()}@example.com`;
    mockApi((path, body) => {
      if (path === "/user_management/magic_auth") return Response.json({ id: "ma_1", email: body.email });
      if (path === "/user_management/authenticate" && body.code === "123456") return signedIn(email);
      if (path === "/user_management/authenticate") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return undefined;
    });
    const sent = await post("/login", { email, action: "code", return: "/app" });
    expect(sent.status).toBe(200);
    expect(await sent.text()).toContain("If there's an account for <b>" + email + "</b>, we've sent a code.");
    expect(calls[0]).toMatchObject({ url: "https://api.workos.com/user_management/magic_auth", body: { email } });
    const pending = cookieFrom(sent, "__Host-fl_signin")!;

    const wrong = await post("/login/code", { code: "000000", return: "/app" }, { cookie: pending });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("That code is invalid or expired.");

    const ok = await post("/login/code", { code: "123 456", return: "/app" }, { cookie: pending });
    expect(ok.status).toBe(303);
    expect(cookieFrom(ok, "__Host-fl_session")).not.toBeNull();
    expect(calls.at(-1)!.body).toMatchObject({ grant_type: "urn:workos:oauth:grant-type:magic-auth:code", email, code: "123456" });
    expect(await env.DB.prepare("SELECT email FROM waitlist WHERE email = ?").bind(email).first()).not.toBeNull();
  });

  it("asks for the emailed code when WorkOS wants the address confirmed first", async () => {
    const email = `verify-${uniq()}@example.com`;
    mockApi((path, body) => {
      if (body.grant_type === "password") return Response.json({ code: "email_verification_required", message: "Verify", pending_authentication_token: "pat_123" }, { status: 403 });
      if (body.grant_type === "urn:workos:oauth:grant-type:email-verification:code" && body.pending_authentication_token === "pat_123") return signedIn(email);
      return undefined;
    });
    const step = await post("/login", { email, password: "a password here", action: "password" });
    expect(await step.text()).toContain("To confirm it");
    const done = await post("/login/code", { code: "654321" }, { cookie: cookieFrom(step, "__Host-fl_signin")! });
    expect(cookieFrom(done, "__Host-fl_session")).not.toBeNull();
  });

  it("sends steps it doesn't handle (like two-factor) to WorkOS's own page", async () => {
    mockApi(() => Response.json({ code: "mfa_challenge", message: "MFA" }, { status: 403 }));
    const res = await post("/login", { email: "mfa@example.com", password: "a password here", action: "password" });
    expect(await res.text()).toContain('href="/auth/login">Continue on the secure sign-in page');
  });

  describe("answers the same for emails with and without an account", () => {
    // WorkOS answers in two shapes: { code, message } and OAuth-style { error, error_description }.
    const refuse = (status: number, body: Record<string, unknown>) => () => Response.json(body, { status, headers: { "x-request-id": "req_1" } });
    const SIGN_UP_OFF = refuse(400, { error: "sign_up_not_allowed", error_description: "Sign up is not allowed for this email." });
    /** The page and status for `email`, with the address itself taken out so pages can be compared. */
    const seen = async (res: Response, email: string) => ({ status: res.status, html: (await res.text()).replaceAll(email, "EMAIL"), cookie: !!cookieFrom(res, "__Host-fl_signin") });
    // Each request from its own address, so the sign-in rate limit (20 a minute per IP) doesn't trip.
    let ip = 0;
    const postFrom = (path: string, fields: Record<string, string>, opts: { cookie?: string } = {}) => post(path, fields, { ...opts, ip: `198.51.100.${++ip % 250}` });
    const known = `known-${uniq()}@example.com`;
    const unknown = `unknown-${uniq()}@example.com`;

    it("sending a code: every refusal looks like a code was sent, and the code never reaches the browser", async () => {
      mockApi(() => Response.json({ id: "ma_1", user_id: "user_1", email: known, code: "918273" }, { status: 201 }));
      const res = await postFrom("/login", { email: known, action: "code" });
      const sent = await seen(res, known);
      expect(sent.status).toBe(200);
      expect(sent.cookie).toBe(true);
      expect(sent.html).toContain("If there's an account for <b>EMAIL</b>, we've sent a code.");
      expect(sent.html).not.toContain("918273");
      expect(res.headers.getSetCookie().join(";")).not.toContain("918273");
      for (const answer of [
        SIGN_UP_OFF,
        refuse(400, { code: "sign_up_not_allowed", message: "Sign up is not allowed." }),
        refuse(400, { code: "email_domain_not_deliverable", message: "The email domain is not deliverable." }),
        refuse(400, { code: "invitation_invalid", message: "Invitation is invalid." }),
        refuse(400, { code: "authentication_method_not_allowed", message: "Magic auth is disabled." }),
        refuse(403, { code: "policy_denied", message: "Denied by Radar." }),
        refuse(422, { code: "invalid_request_parameters", message: "Validation failed", errors: [{ code: "email", message: "Email is invalid." }] }),
        refuse(404, { code: "entity_not_found", message: "User not found." }),
      ]) {
        mockApi(answer);
        expect(await seen(await postFrom("/login", { email: unknown, action: "code" }), unknown)).toEqual(sent);
      }
    });

    it("sending a code: too many tries gets one fixed message, whoever it's for", async () => {
      for (const answer of [refuse(429, { code: "rate_limit_exceeded", message: "Rate limit exceeded. Retry in 60 seconds." }), refuse(429, { error: "too_many_requests", error_description: "Slow down." })]) {
        mockApi(answer);
        const a = await seen(await postFrom("/login", { email: known, action: "code" }), known);
        const b = await seen(await postFrom("/login", { email: unknown, action: "code" }), unknown);
        expect(a).toEqual(b);
        expect(a.status).toBe(429);
        expect(a.html).toContain("Too many attempts. Try again in a minute.");
        expect(a.html).not.toMatch(/Rate limit|Slow down/);
      }
    });

    it("logging in with a code: one fixed message for every wrong or refused code", async () => {
      const codeStep = async (email: string, answer: () => Response) => {
        mockApi((path) => (path === "/user_management/magic_auth" ? Response.json({ id: "ma_1" }, { status: 201 }) : answer()));
        const pending = cookieFrom(await postFrom("/login", { email, action: "code" }), "__Host-fl_signin")!;
        return seen(await postFrom("/login/code", { code: "000000" }, { cookie: pending }), email);
      };
      const wrong = await codeStep(known, refuse(400, { code: "invalid_one_time_code", message: "Invalid one-time code." }));
      expect(wrong.status).toBe(400);
      expect(wrong.html).toContain("That code is invalid or expired.");
      for (const answer of [
        refuse(400, { code: "one_time_code_expired", message: "Expired." }),
        refuse(400, { code: "one_time_code_previously_used", message: "Used." }),
        refuse(400, { code: "one_time_code_too_many_attempts", message: "Too many attempts on this code." }),
        refuse(400, { error: "invalid_grant", error_description: "The code is invalid." }),
        SIGN_UP_OFF,
        refuse(404, { code: "entity_not_found", message: "User not found." }),
        refuse(403, { code: "policy_denied", message: "Denied." }),
      ]) {
        expect(await codeStep(unknown, answer)).toEqual(wrong);
      }
      const limited = await codeStep(known, refuse(429, { error: "too_many_requests", error_description: "Slow down." }));
      expect(limited.status).toBe(429);
      expect(limited.html).toContain("Too many attempts. Try again in a minute.");
    });

    it("logging in with a password: one fixed message for a wrong password and an unknown email", async () => {
      const attempt = async (email: string, answer: () => Response) => {
        mockApi(answer);
        return seen(await postFrom("/login", { email, password: "wrong-pass-123", action: "password" }), email);
      };
      const wrong = await attempt(known, refuse(400, { code: "invalid_credentials", message: "Invalid credentials." }));
      expect(wrong.status).toBe(400);
      expect(wrong.html).toContain("That password isn&#39;t right");
      for (const answer of [
        refuse(404, { code: "entity_not_found", message: "User not found." }),
        refuse(400, { error: "invalid_grant", error_description: "Invalid credentials." }),
        SIGN_UP_OFF,
        refuse(403, { code: "email_password_auth_disabled", message: "Password sign-in is off." }),
        refuse(403, { code: "policy_denied", message: "Denied." }),
        refuse(403, { code: "action_denied", message: "Denied by an action." }),
      ]) {
        expect(await attempt(unknown, answer)).toEqual(wrong);
      }
      const limited = await attempt(known, refuse(429, { code: "rate_limit_exceeded", message: "Rate limit exceeded." }));
      expect(limited.status).toBe(429);
      expect(limited.html).toContain("Too many attempts. Try again in a minute.");
    });

    it("logging in with a password: WorkOS's other steps still lead to its page, in either error shape", async () => {
      for (const code of ["mfa_enrollment", "mfa_challenge", "mfa_verification", "sso_required", "organization_selection_required", "radar_email_challenge", "radar_sms_challenge", "radar_challenge", "radar_sign_up_challenge", "radar_sms_sign_in_challenge"]) {
        for (const body of [{ code, message: "x" }, { error: code, error_description: "x" }]) {
          mockApi(refuse(403, body));
          const res = await postFrom("/login", { email: known, password: "a password here", action: "password" });
          expect(await res.text(), code).toContain('href="/auth/login">Continue on the secure sign-in page');
        }
      }
    });

    it("forgot password: the same page whatever WorkOS answers below 500", async () => {
      mockApi(() => Response.json({ id: "pr_1" }, { status: 201 }));
      const sent = await seen(await postFrom("/login/forgot", { email: known }), known);
      expect(sent.status).toBe(200);
      for (const answer of [refuse(404, { code: "entity_not_found", message: "User not found." }), SIGN_UP_OFF, refuse(429, { code: "rate_limit_exceeded", message: "Slow down." })]) {
        mockApi(answer);
        expect(await seen(await postFrom("/login/forgot", { email: unknown }), unknown)).toEqual(sent);
      }
    });
  });

  it("refuses forms posted from another site, and expired code steps", async () => {
    mockApi(() => undefined);
    expect((await post("/login", { email: "x@example.com", password: "p" }, { origin: "https://evil.test" })).status).toBe(403);
    expect(calls).toHaveLength(0);
    const res = await post("/login/code", { code: "123456" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("That took too long");
  });

  it("forgot password asks WorkOS to email a link, with the same answer either way", async () => {
    mockApi((path) => (path === "/user_management/password_reset" ? Response.json({ id: "pr_1" }) : undefined));
    expect(await (await w("/login/forgot")).text()).toContain('action="/login/forgot"');
    const res = await post("/login/forgot", { email: "forgot@example.com" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("If there's a Formelab account for <b>forgot@example.com</b>");
    expect(calls).toEqual([{ url: "https://api.workos.com/user_management/password_reset", body: { email: "forgot@example.com" } }]);
  });

  it("the reset link lets someone choose a new password", async () => {
    mockApi((path, body) =>
      path === "/user_management/password_reset/confirm" && body.token === "tok_1" ? Response.json({ user: { email: "reset@example.com" } }) : undefined,
    );
    const page = await (await w("/reset-password?token=tok_1")).text();
    expect(page).toContain('name="token" value="tok_1"');
    expect((await post("/reset-password", { token: "tok_1", password: "long enough pw", confirm: "different pw!!" })).status).toBe(400);
    expect(calls).toHaveLength(0);
    const res = await post("/reset-password", { token: "tok_1", password: "long enough pw", confirm: "long enough pw" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Password saved");
    expect(html).toContain("Enter your password");
    expect(html).toContain('value="reset@example.com"');
    expect(calls[0]!.body).toEqual({ token: "tok_1", new_password: "long enough pw" });
  });

  it("on the admin host, only admins get in", async () => {
    const email = `nonadmin-${uniq()}@example.com`;
    mockApi(() => signedIn(email));
    const res = await post("/login", { email, password: "a password here", action: "password", return: "/" }, { host: ADMIN });
    expect(res.status).toBe(403);
    expect(cookieFrom(res, "__Host-fl_session")).toBeNull();
    mockApi(() => signedIn(OWNER));
    const ok = await post("/login", { email: OWNER, password: "a password here", action: "password", return: "/users" }, { host: ADMIN });
    expect(ok.headers.get("location")).toBe("/users");
    expect(cookieFrom(ok, "__Host-fl_session")).not.toBeNull();
  });
});

describe("signing in to an app (spec step 4)", () => {
  /** An app shared with `friend`, with its title, and the login address its sign-in uses. */
  async function sharedApp(friend: string, title = "Acme CRM") {
    const ns = uniq();
    await publishHtml(OWNER, ns, "crm", PAGE("crm page"), { allowed_emails: friend });
    await env.DB.prepare("UPDATE sites SET title = ? WHERE namespace = ?").bind(title, ns).run();
    const app = await appAt(ns, "crm");
    return { app, returnTo: `/auth/app?return=${encodeURIComponent(`${app}/`)}` };
  }
  const statusOf = async (email: string) => (await env.DB.prepare("SELECT status FROM users WHERE email = ?").bind(email).first<{ status: string }>())?.status ?? null;
  const onWaitlist = async (email: string) => !!(await env.DB.prepare("SELECT 1 FROM waitlist WHERE email = ?").bind(email).first());

  it("shows the app's name and address instead of Formelab's", async () => {
    const { app, returnTo } = await sharedApp(`x-${uniq()}@example.com`);
    const html = await (await w(`/login?return=${encodeURIComponent(returnTo)}`)).text();
    expect(html).toContain("<title>Sign in to Acme CRM</title>");
    expect(html).toContain("<h1>Sign in to Acme CRM</h1>");
    expect(html).toContain(`<b>${new URL(app).host}</b>`);
    expect(html).toContain('<a class="tlink" href="https://example.com/">Powered by Formelab</a>');
    expect(html).not.toContain("Join the waitlist");
    expect(html).not.toContain("Welcome back to your Formelab workspace");
    // The name is the owner's own text: escaped, and kept short.
    const long = await sharedApp(`y-${uniq()}@example.com`, `<b>${"PayPal ".repeat(20)}</b>`);
    const page = await (await w(`/login?return=${encodeURIComponent(long.returnTo)}`)).text();
    expect(page).not.toContain("<b>PayPal");
    expect(page).toContain(`<h1>Sign in to &lt;b&gt;${"PayPal ".repeat(7)}PayPal…</h1>`); // cut to 60 characters, with an ellipsis
    // Connecting an AI tool to the app (step 5's consent page on Formelab) signs in to the app too.
    const label = new URL(app).hostname.split(".")[0];
    expect(await (await w(`/login?return=${encodeURIComponent(`/app-authorize/${label}?client_id=x`)}`)).text()).toContain("<h1>Sign in to Acme CRM</h1>");
    // Anywhere else, the usual page.
    expect(await (await w("/login?return=%2Fapp")).text()).toContain("Join the waitlist");
  });

  it("gives people the app is shared with an app-only account, kept off the waitlist", async () => {
    const friend = `friend-${uniq()}@example.com`;
    const { app, returnTo } = await sharedApp(friend);
    const { cookie, location } = await signIn(friend, returnTo);
    expect(location).toBe(returnTo);
    expect(await statusOf(friend)).toBe("app_user");
    expect(await onWaitlist(friend)).toBe(false);
    // They open the app...
    expect(await (await w(`${app}/`, { headers: { cookie: await hostCookie(cookie, app) } })).text()).toContain("crm page");
    // ...but Formelab itself treats them as signed out: the home page, no web app, the login form.
    const home = await w("/", { headers: { cookie } });
    expect(home.status).toBe(200);
    const toApp = await w(`/auth/app?return=${encodeURIComponent(APP + "/")}`, { headers: { cookie } });
    expect(toApp.headers.get("location")).toMatch(/^\/login\?return=/);
    const login = await w(toApp.headers.get("location")!, { headers: { cookie } });
    expect(login.status).toBe(200);
    expect(await login.text()).toContain("Join the waitlist");
    expect((await w(`/connect`, { headers: { cookie } })).status).toBe(302);

    // Signing in to an app again keeps them an app user; signing in to Formelab makes them a normal waitlisted account.
    await signIn(friend, returnTo);
    expect(await statusOf(friend)).toBe("app_user");
    await signIn(friend, "/app");
    expect(await statusOf(friend)).toBe("waitlisted");
    expect(await onWaitlist(friend)).toBe(true);
  });

  it("lets people log out of Formelab from an app, and from its Access denied page", async () => {
    const friend = `out-${uniq()}@example.com`;
    const { app, returnTo } = await sharedApp(friend);
    const { cookie } = await signIn(friend, returnTo);
    const appCookie = await hostCookie(cookie, app);
    // Another site can't log them out.
    expect((await w(`${app}/_platform/sign-out`, { method: "POST", headers: { cookie: appCookie, origin: "https://evil.test" } })).status).toBe(403);
    expect((await w(`${app}/`, { headers: { cookie: appCookie } })).status).toBe(200);
    // formelab.signOut(): the whole sign-in ends, on the app and on Formelab.
    const out = await w(`${app}/_platform/sign-out`, { method: "POST", headers: { cookie: appCookie, origin: app, "x-formelab-request": "1" } });
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie().some((c) => c.startsWith("__Host-fl_session=;"))).toBe(true);
    expect((await w(`${app}/`, { headers: { cookie: appCookie } })).status).toBe(302);
    expect((await w(`/auth/app?return=${encodeURIComponent(`${app}/`)}`, { headers: { cookie } })).headers.get("location")).toMatch(/^\/login\?/);

    // Someone signed in who may not open an app gets a way out on its Access denied page.
    const other = `other-${uniq()}@example.com`;
    const { cookie: theirs } = await signIn(other, "/app");
    const denied = await w(`${app}/`, { headers: { cookie: await hostCookie(theirs, app) } });
    expect(denied.status).toBe(403);
    const html = await denied.text();
    expect(html).toContain(`You're signed in as <b>${other}</b>.`);
    expect(html).toContain('<form method="post" action="/_platform/sign-out">');
  });

  it("keeps no record of someone the app hasn't added", async () => {
    const stranger = `stranger-${uniq()}@example.com`;
    const { returnTo } = await sharedApp(`someone-${uniq()}@example.com`);
    const res = await signInRaw(stranger, returnTo, "https://example.com");
    // Off to a page of its own, branded as the app, that reads the same on reload.
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie") ?? "").not.toContain("__Host-fl_session=");
    const page = await w(res.headers.get("location")!, { headers: { cookie: cookieFrom(res, "__Host-fl_noaccess")! } });
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain(`<b>${stranger}</b> hasn't been added to Acme CRM.`);
    expect(html).toContain("<h1>No access</h1>");
    expect(html).toContain(`href="/login?return=${encodeURIComponent(returnTo)}">Use a different email</a>`);
    expect(html).not.toContain("Join the waitlist");
    // Without the cookie (it expired) it still makes sense; /login/code on its own starts again.
    expect(await (await w(res.headers.get("location")!)).text()).toContain("That email hasn't been added to Acme CRM.");
    // Use a different email (a new sign-in) forgets it, for whoever uses this browser next.
    const again = await w(`/login?return=${encodeURIComponent(returnTo)}`, { headers: { cookie: cookieFrom(res, "__Host-fl_noaccess")! } });
    expect(again.headers.getSetCookie().some((c) => c.startsWith("__Host-fl_noaccess=;") && /Max-Age=0/i.test(c))).toBe(true);
    expect((await w(`/login/code?return=${encodeURIComponent(returnTo)}`)).headers.get("location")).toBe(`/login?return=${encodeURIComponent(returnTo)}`);
    // Turned away while connecting an AI tool to the app: "Use a different email" goes back to that request.
    const label = new URL((await sharedApp(`s2-${uniq()}@example.com`)).app).hostname.split(".")[0];
    const authorize = `/app-authorize/${label}?client_id=x&state=s1`;
    const ai = await signInRaw(`stranger2-${uniq()}@example.com`, authorize, "https://example.com");
    expect(new URL(ai.headers.get("location")!).searchParams.get("return")).toBe(authorize);
    expect(await statusOf(stranger)).toBe(null);
    expect(await onWaitlist(stranger)).toBe(false);
    expect(workosDeleted).toContain(`user_${stranger}`);
  });

  it("leaves Formelab accounts as they are", async () => {
    const waiting = `waiting-${uniq()}@example.com`;
    await signIn(waiting, "/app");
    const { returnTo } = await sharedApp(waiting);
    await signIn(waiting, returnTo);
    expect(await statusOf(waiting)).toBe("waitlisted");
    // A waitlisted account that isn't a member still signs in; the app itself turns them away.
    const other = await sharedApp(`z-${uniq()}@example.com`);
    expect((await signInRaw(waiting, other.returnTo, "https://example.com")).status).toBe(302);
  });
});

describe("logging out ends every sign-in in this browser", () => {
  /** One browser's cookies on DOMAIN: signing in replaces the session cookie and keeps the browser's. */
  function browser() {
    const jar = { session: "", id: "" };
    const cookie = () => [jar.session, jar.id].filter(Boolean).join("; ");
    return {
      cookie,
      async signIn(email: string) {
        const res = await signInRaw(email, "/app", "https://example.com", cookie());
        expect(res.status).toBe(302);
        jar.session = cookieFrom(res, "__Host-fl_session")!;
        jar.id = cookieFrom(res, "__Host-fl_browser")!;
      },
    };
  }
  /** Two apps, each shared with everyone in `people`. */
  async function twoApps(...people: string[]): Promise<[string, string]> {
    const apps: string[] = [];
    for (let i = 0; i < 2; i++) {
      const ns = `lo-${uniq()}`;
      expect((await publishHtml(OWNER, ns, "crm", PAGE("crm page"), { allowed_emails: people.join(",") })).status).toBe(201);
      apps.push(await appAt(ns, "crm"));
    }
    return apps as [string, string];
  }
  // People with Formelab accounts, so they aren't held on the waitlist.
  async function people() {
    const pair = [`one-${uniq()}@example.com`, `two-${uniq()}@example.com`] as const;
    for (const email of pair) await env.DB.prepare("INSERT INTO users (email, created_at, status) VALUES (?, 0, 'active')").bind(email).run();
    return pair;
  }
  /** Who the app says is signed in, or null once it no longer knows them. */
  async function who(app: string, cookie: string): Promise<string | null> {
    const res = await w(`${app}/_api/me`, { headers: { cookie, "x-formelab-mount": "/" } });
    if (res.status === 401) return null;
    expect(res.status).toBe(200);
    return (await res.json<{ email: string }>()).email;
  }
  const signOut = (app: string, cookie: string) => w(`${app}/_platform/sign-out`, { method: "POST", headers: { cookie, origin: app, "x-formelab-request": "1" } });
  /** Where DOMAIN sends this browser when an app asks it to sign them in. */
  const handoff = async (app: string, cookie: string) => (await w(`/auth/app?return=${encodeURIComponent(`${app}/`)}`, { headers: { cookie } })).headers.get("location")!;
  const revokedSids = () => revoked.map((r) => (r.body as { session_id: string }).session_id).sort();

  it("a normal logout ends the app and Formelab in this browser, not on the person's other devices", async () => {
    const [me] = await people();
    const [app] = await twoApps(me);
    const here = browser();
    const there = browser();
    await here.signIn(me);
    await there.signIn(me);
    const hereApp = await hostCookie(here.cookie(), app);
    const thereApp = await hostCookie(there.cookie(), app);

    expect((await signOut(app, hereApp)).status).toBe(200);
    expect(await who(app, hereApp)).toBeNull();
    expect(await handoff(app, here.cookie())).toMatch(/^\/login\?/);
    expect(await who(app, thereApp)).toBe(me);
    expect(await handoff(app, there.cookie())).toContain(`${app}/_auth/callback`);
  });

  it("someone else signing in ends the person before's apps, and one log out then signs out", async () => {
    const [first, second] = await people();
    const [app, other] = await twoApps(first, second);
    const b = browser();
    await b.signIn(first);
    const appCookie = await hostCookie(b.cookie(), app);
    const otherCookie = await hostCookie(b.cookie(), other);
    const firstSignIn = b.cookie();

    await b.signIn(second);
    expect(await who(app, appCookie)).toBeNull();
    expect(await who(other, otherCookie)).toBeNull();
    expect(await handoff(app, firstSignIn)).toMatch(/^\/login\?/);
    expect(revokedSids()).toEqual([`session_${first}`]);
    // Reloading the app picks up the new person.
    const reopened = await hostCookie(b.cookie(), app);
    expect(await who(app, reopened)).toBe(second);

    expect((await signOut(app, reopened)).status).toBe(200);
    expect(await handoff(app, b.cookie())).toMatch(/^\/login\?/);
  });

  it("the same person signing in again keeps their apps open", async () => {
    const [me] = await people();
    const [app] = await twoApps(me);
    const b = browser();
    await b.signIn(me);
    const appCookie = await hostCookie(b.cookie(), app);
    await b.signIn(me);
    expect(await who(app, appCookie)).toBe(me);
    expect(revoked).toEqual([]);
  });

  it("someone signing in on another browser ends nothing here", async () => {
    const [first, second] = await people();
    const [app] = await twoApps(first, second);
    const here = browser();
    await here.signIn(first);
    const appCookie = await hostCookie(here.cookie(), app);
    await browser().signIn(second);
    await browser().signIn(first);
    expect(await who(app, appCookie)).toBe(first);
  });

  it("logging out of one app ends the other open apps in this browser", async () => {
    const [me] = await people();
    const [app, other] = await twoApps(me);
    const b = browser();
    await b.signIn(me);
    const appCookie = await hostCookie(b.cookie(), app);
    const otherCookie = await hostCookie(b.cookie(), other);
    expect((await signOut(app, appCookie)).status).toBe(200);
    expect(await who(other, otherCookie)).toBeNull();
  });

  it("logging out of Formelab itself ends the open apps", async () => {
    const [me] = await people();
    const [app] = await twoApps(me);
    const b = browser();
    await b.signIn(me);
    const appCookie = await hostCookie(b.cookie(), app);
    expect((await w("/auth/logout", { method: "POST", headers: { cookie: b.cookie(), origin: "https://example.com" } })).status).toBe(200);
    expect(await who(app, appCookie)).toBeNull();
  });

  it("logs out from an app left open after its own session ended", async () => {
    const [me] = await people();
    const [app] = await twoApps(me);
    const b = browser();
    await b.signIn(me);
    const appCookie = await hostCookie(b.cookie(), app);
    await env.DB.prepare("UPDATE sessions SET expires_at = 1 WHERE email = ? AND parent_id IS NOT NULL").bind(me).run();
    expect(await who(app, appCookie)).toBeNull();
    expect((await signOut(app, appCookie)).status).toBe(200);
    expect(await handoff(app, b.cookie())).toMatch(/^\/login\?/);
  });

  it("also ends a sign-in made before browsers had an id, once another is made there", async () => {
    const [first, second] = await people();
    const [app] = await twoApps(first, second);
    const b = browser();
    await b.signIn(first);
    const appCookie = await hostCookie(b.cookie(), app);
    await env.DB.prepare("UPDATE sessions SET browser_id = NULL WHERE email = ?").bind(first).run();
    await b.signIn(second);
    expect(await who(app, appCookie)).toBeNull();
  });
});
