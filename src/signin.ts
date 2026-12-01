// Formelab's own sign-in page (formelab.ai/login, and admin.DOMAIN/login for the admin panel).
//
// People sign in on Formelab itself rather than on WorkOS's hosted page. Formelab collects the
// email, password or emailed code and checks it with WorkOS's API from the server; WorkOS still
// owns the accounts, sends the codes and reset emails, and enforces its password rules.
// Google goes through /auth/login (WorkOS hands straight over to Google).
//
// Every form posts back to Formelab. A successful sign-in redirects straight on; form-action covers
// redirects after a POST too, so these pages' CSP also allows Formelab's other hosts, where the
// way back to the web app or an app leads (see signinCsp).
import type { Context } from "hono";
import type { AppEnv, Env } from "./env";
import {
  appOfReturn,
  appSignInName,
  completeSignIn,
  homePath,
  LAST_USED_COOKIE,
  NO_ACCESS_COOKIE,
  markHasPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  onAdminHost,
  safeReturn,
  WORKOS_API,
  workosEnabled,
  type LastUsed,
  type WorkosAuthentication,
} from "./login";
import { homeHead, loginPage, topNav } from "./dashboard/home";
import { htmlResponse, PAGE_CSP } from "./dashboard/layout";
import { aiOrigin, appOrigin, siteOrigin } from "./hosts";
import type { SiteRow } from "./sites";
import { identifyBrowser } from "./auth";
import { formelabShareTags } from "./share";
import { cookieHeader, endOtherSessions, hasSignIn, readCookie } from "./session";
import { escapeHtml as e, isEmail, normEmail } from "./util";

/** A sign-in waiting for an emailed code: "m" (code to log in) or "v" (confirm the email address). */
const PENDING_COOKIE = "__Host-fl_signin";
const PENDING_TTL_S = 15 * 60;

const GOOGLE_G = `<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>`;

// ---------------------------------------------------------------------------
// WorkOS
// ---------------------------------------------------------------------------

type WorkosResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; message: string; requestId: string; data: Record<string, unknown> };
type WorkosFailure = Extract<WorkosResult<unknown>, { ok: false }>;

async function workos<T>(env: Env, path: string, body: Record<string, unknown>): Promise<WorkosResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${WORKOS_API}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.WORKOS_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    console.error("workos unreachable", path);
    return { ok: false, status: 503, code: "", message: "", requestId: "", data: {} };
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return { ok: true, data: data as T };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const code = str(data.code) || str(data.error);
  const firstError = Array.isArray(data.errors) ? str((data.errors[0] as { message?: unknown } | undefined)?.message) : "";
  const message = firstError || str(data.message) || str(data.error_description);
  if (res.status >= 500) console.error("workos", path, res.status);
  return { ok: false, status: res.status, code, message, requestId: res.headers.get("x-request-id") ?? "", data };
}

/** POST /user_management/authenticate with this app's credentials and the visitor's IP and browser. */
const authenticate = (c: Context<AppEnv>, grant: Record<string, unknown>) =>
  workos<WorkosAuthentication>(c.env, "/user_management/authenticate", {
    client_id: c.env.WORKOS_CLIENT_ID,
    client_secret: c.env.WORKOS_API_KEY,
    ...visitor(c),
    ...grant,
  });

const visitor = (c: Context<AppEnv>) => ({
  ip_address: c.req.header("cf-connecting-ip") ?? undefined,
  user_agent: c.req.header("user-agent")?.slice(0, 500) ?? undefined,
});

/** Steps WorkOS can ask for that this page doesn't handle; WorkOS's own page does. */
const OTHER_STEPS = new Set([
  "mfa_enrollment",
  "mfa_challenge",
  "mfa_verification",
  "sso_required",
  "organization_selection_required",
  "radar_email_challenge",
  "radar_sms_challenge",
  // The names WorkOS's API reference uses for Radar's steps.
  "radar_challenge",
  "radar_sign_up_challenge",
  "radar_sms_sign_in_challenge",
]);

const TOO_MANY = "Too many attempts. Try again in a minute.";
const NOT_ANSWERING = "The sign-in service isn't answering. Try again in a minute.";

type AuthFlow = "send_code" | "code" | "password";

/**
 * What a visitor may be told when WorkOS turns a sign-in down. WorkOS's own text is never shown:
 * some of it only happens for emails without an account (sign_up_not_allowed), so it would tell
 * anyone which emails have one. The real answer goes to the server log instead.
 */
type AuthMessage = { kind: "message"; status: number; message: string };
export type LoginProblem =
  /** The email needs confirming first; the token goes with the emailed code (email_verification_required). */
  | { kind: "verify"; token: string }
  /** A step only WorkOS's own sign-in page handles (two-factor, SSO, Radar). */
  | { kind: "other_step" }
  | AuthMessage;
/** Sending a code: "sent" means answer as if it was, so every email gets the same page. */
export type SendCodeProblem = { kind: "sent" } | AuthMessage;

export function toPublicAuthError(res: WorkosFailure, flow: "send_code"): SendCodeProblem;
export function toPublicAuthError(res: WorkosFailure, flow: "code" | "password"): LoginProblem;
export function toPublicAuthError(res: WorkosFailure, flow: AuthFlow): SendCodeProblem | LoginProblem {
  if (res.status > 0 && res.status < 500) console.warn("workos refused", flow, res.status, res.code || "-", res.requestId || "-");
  if (res.status >= 500 || res.status === 0) {
    return { kind: "message", status: 502, message: flow === "send_code" ? "Couldn't send a code. Try again in a minute." : NOT_ANSWERING };
  }
  if (res.status === 429) return { kind: "message", status: 429, message: TOO_MANY };
  if (flow === "send_code") return { kind: "sent" };
  if (res.code === "email_verification_required" && typeof res.data.pending_authentication_token === "string") {
    return { kind: "verify", token: res.data.pending_authentication_token };
  }
  if (OTHER_STEPS.has(res.code)) return { kind: "other_step" };
  return flow === "code"
    ? { kind: "message", status: 400, message: "That code is invalid or expired." }
    : { kind: "message", status: 400, message: "That password isn't right. Try again, or choose Email me a code." };
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

interface View {
  admin: boolean;
  /** Where signing in leads when no other page asked for it (see homePath). */
  home: string;
  returnTo: string;
  /** The sign-in method this browser used last, labelled "Last used". */
  last?: LastUsed | null;
  csp: string;
  email?: string;
  error?: string;
  info?: string;
  /** HTML (already escaped) shown under the error, e.g. a link to another way in. */
  extra?: string;
  /** Link preview tags (see share.ts). */
  share?: string;
  /** Signing in to this app (appOfReturn): the page is branded as the app, spec step 4. */
  app?: { site: SiteRow; name: string; host: string; formelab: string } | null;
}

function view(c: Context<AppEnv>, returnTo: string, site: SiteRow | null): View {
  const last = readCookie(c.req.raw, LAST_USED_COOKIE);
  const admin = onAdminHost(c);
  const app = site ? { site, name: appSignInName(site), host: new URL(siteOrigin(c.env, site.host_label, c.req.url)).host, formelab: `${aiOrigin(c.env, c.req.url)}/` } : null;
  const share = admin || app ? "" : formelabShareTags(c.env, c.req.url, "Log in to Formelab");
  return { admin, home: homePath(c), returnTo, last: last === "email" || last === "google" ? last : null, csp: signinCsp(c), share, app };
}

/**
 * The page CSP, with form-action widened to Formelab's own hosts: after signing in, the redirect
 * goes on to the web app (app.DOMAIN) or an app (<host_label>.APP_DOMAIN) through /app or /auth/app.
 */
function signinCsp(c: Context<AppEnv>): string {
  const app = appOrigin(c.env, c.req.url);
  const wild = siteOrigin(c.env, "*", c.req.url);
  return PAGE_CSP.replace("form-action 'self'", `form-action 'self' ${app} ${wild}`);
}

function frame(v: View, title: string, intro: string, body: string, status = 200): Response {
  const alert = v.error
    ? `<p class="alert err" role="alert">${e(v.error)}${v.extra ? " " + v.extra : ""}</p>`
    : v.info
      ? `<p class="alert ok" role="status">${e(v.info)}</p>`
      : "";
  return htmlResponse(
    `<!doctype html>
<html lang="en">
<head>
${homeHead(v.admin ? "Formelab admin" : v.app ? `Sign in to ${v.app.name}` : "Log in to Formelab", ["signin.js"])}${v.share ? "\n" + v.share : ""}
</head>
<body>
${v.app ? "" : topNav(v.admin, false)}

<main>
  <div class="container center">
    <div class="card">
      <h1>${e(title)}</h1>
      <p>${intro}</p>
      ${alert}
      ${body}
      ${v.app ? `<p class="hint center-text"><a class="tlink" href="${e(v.app.formelab)}">Powered by Formelab</a> · <a class="tlink" href="${e(v.app.formelab)}privacy">Privacy</a></p>` : ""}
    </div>
  </div>
</main>
</body>
</html>`,
    v.csp,
    status,
  );
}

const returnField = (v: View) => `<input type="hidden" name="return" value="${e(v.returnTo)}">`;
/** "return=<page>" when signing in should lead somewhere other than home, else "". */
const returnQuery = (v: View) => (v.returnTo === v.home ? "" : `return=${encodeURIComponent(v.returnTo)}`);
const withReturn = (path: string, v: View) => (returnQuery(v) ? `${path}?${returnQuery(v)}` : path);

const lastUsed = (v: View, method: LastUsed) => (v.last === method ? `<span class="last-used">Last used</span>` : "");

/** Step one: an email address (then a password or a code), or Google. */
function signInForm(v: View, status = 200): Response {
  const google = `/auth/login?provider=google${returnQuery(v) ? `&${returnQuery(v)}` : ""}`;
  const body = `<form method="post" action="/login" class="signin">
        ${returnField(v)}
        <label class="field">Email
          <input type="email" name="email" autocomplete="username" placeholder="Your email address" required autofocus value="${e(v.email ?? "")}">
        </label>
        <div class="badged">
          <button class="btn w100" name="action" value="email">Continue with email</button>
          ${lastUsed(v, "email")}
        </div>
      </form>
      <div class="or">or</div>
      <div class="badged">
        <a class="ghost provider" href="${e(google)}">${GOOGLE_G}Continue with Google</a>
        ${lastUsed(v, "google")}
      </div>
      ${
        v.admin
          ? `<p class="hint center-text">For Formelab admins only. This sign-in is separate from your lab and lasts 8 hours.</p>`
          : v.app
            ? ""
            : `<div class="foot-row center-row"><span>Don't have an account?</span><a class="tlink" href="/#signup">Join the waitlist</a></div>`
      }`;
  if (v.app) return frame(v, `Sign in to ${v.app.name}`, `Use your email to open the app at <b>${e(v.app.host)}</b>.`, body, status);
  return frame(v, v.admin ? "Formelab admin" : "Log in", v.admin ? "Log in to manage Formelab." : "Welcome back to your Formelab workspace.", body, status);
}

/** Step two: the password, with an emailed code as the other way in. */
function passwordForm(v: View, email: string, hint = false, status = 200): Response {
  const body = `<form method="post" action="/login" class="signin">
        ${returnField(v)}
        <input type="email" name="email" autocomplete="username" value="${e(email)}" hidden readonly>
        <label class="field"><span class="field-row"><span>Password</span><a class="tlink" href="${e(withReturn("/login/forgot", v))}">Forgot password?</a></span>
          <input type="password" name="password" autocomplete="current-password" required autofocus>
        </label>
        <button class="btn w100" name="action" value="password">Log in</button>
        <button class="ghost" name="action" value="code" formnovalidate>Email me a code instead</button>
      </form>
      ${!hint ? "" : `<p class="hint center-text">New here, or haven't set a password? Choose <b>Email me a code</b>. You can set a password afterwards under Password in your account menu.</p>`}`;
  return frame(v, "Enter your password", `${changeEmail(v, email)}`, body, status);
}

/** "<email> · Change", under a step's title. */
const changeEmail = (v: View, email: string) => `<b>${e(email)}</b> · <a class="tlink" href="${e(withReturn("/login", v))}">Change</a>`;

/** Enter the code WorkOS emailed: to log in, or to confirm the email address. */
function codeForm(v: View, email: string, verifying: boolean, status = 200): Response {
  const body = `<form method="post" action="/login/code" class="signin">
        ${returnField(v)}
        <label class="field">Code
          <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,8}" maxlength="8" required autofocus>
        </label>
        <button class="btn w100">${verifying ? "Confirm and log in" : "Log in"}</button>
      </form>
      <form method="post" action="/login" class="signin">
        ${returnField(v)}
        <input type="hidden" name="email" value="${e(email)}">
        <button class="ghost" name="action" value="code">Send a new code</button>
        ${verifying ? "" : `<button class="link-button" name="action" value="use-password">Use a password instead</button>`}
      </form>
      <div class="foot-row"><span>Wrong address?</span><a class="tlink" href="${e(withReturn("/login", v))}">Change it</a></div>`;
  const intro = verifying
    ? `To confirm it's your email address, enter the code we sent to <b>${e(email)}</b>.`
    : `If there's an account for <b>${e(email)}</b>, we've sent a code. It works once and expires in 10 minutes.`;
  return frame(v, "Check your email", intro, body, status);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/** A sign-in page that only makes sense with WorkOS; without it, the Cloudflare Access login. */
async function gate(c: Context<AppEnv>): Promise<{ v: View } | Response> {
  const returnTo = safeReturn(c.req.method === "GET" ? c.req.query("return") : String((await form(c)).get("return") ?? ""), homePath(c));
  if (!workosEnabled(c.env)) return loginPage({ admin: onAdminHost(c), share: onAdminHost(c) ? "" : formelabShareTags(c.env, c.req.url, "Log in to Formelab") });
  const site = onAdminHost(c) ? null : await appOfReturn(c.env, returnTo);
  if (c.req.method === "GET" && hasSignIn(c.req.raw)) {
    const who = await identifyBrowser(c.req.raw, c.env);
    // An app user is signed in for apps only: logging in to Formelab itself shows the form.
    if (who && (!who.user.appOnly || site)) return c.redirect(returnTo, 302);
  }
  if (c.req.method === "POST") {
    const origin = c.req.header("origin");
    if (origin !== new URL(c.req.url).origin) return htmlResponse("Log in from Formelab itself.", undefined, 403);
    if (c.env.LOGIN_LIMITER && !(await c.env.LOGIN_LIMITER.limit({ key: c.req.header("cf-connecting-ip") ?? "unknown" })).success) {
      return signInForm({ ...view(c, returnTo, site), error: TOO_MANY }, 429);
    }
  }
  return { v: view(c, returnTo, site) };
}

const forms = new WeakMap<Request, Promise<FormData>>();

/** The posted form, read once per request: gate() and the handler both need it. */
function form(c: Context<AppEnv>): Promise<FormData> {
  let f = forms.get(c.req.raw);
  if (!f) {
    f = c.req.raw.clone().formData().catch(() => new FormData());
    forms.set(c.req.raw, f);
  }
  return f;
}

/** Sends the browser on to `to` once signed in. */
const moveOn = (to: string) => (headers: Headers) => {
  headers.set("location", to);
  headers.append("set-cookie", cookieHeader(PENDING_COOKIE, "", 0));
  return new Response(null, { status: 303, headers });
};

/** GET /login */
/**
 * GET /login/no-access?return=/auth/app?return=<app>: the app turned this email away. Branded as
 * the app, with a way to try another email; it reads the same on reload.
 */
export async function noAccessGet(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const { v } = g;
  if (!v.app) return new Response(null, { status: 302, headers: { location: "/login", "cache-control": "no-store" } });
  let email = "";
  try {
    email = normEmail(decodeURIComponent(readCookie(c.req.raw, NO_ACCESS_COOKIE) ?? ""));
  } catch {}
  const who = isEmail(email) ? `<b>${e(email)}</b>` : "That email";
  const body = `<a class="btn w100" href="${e(withReturn("/login", v))}">Use a different email</a>`;
  return frame(v, "No access", `${who} hasn't been added to ${e(v.app.name)}. Ask whoever sent you the link to add you, then open it again.`, body, 403);
}

/** GET /login/code: there's nothing to show without the form that leads here; start again. */
export function codeGet(c: Context<AppEnv>): Response {
  const back = safeReturn(c.req.query("return"), "");
  return new Response(null, { status: 302, headers: { location: back ? `/login?return=${encodeURIComponent(back)}` : "/login", "cache-control": "no-store" } });
}

export async function signInGet(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const res = signInForm(g.v);
  // A new sign-in forgets the email an app last turned away, so the next person here doesn't see it.
  if (readCookie(c.req.raw, NO_ACCESS_COOKIE)) res.headers.append("set-cookie", cookieHeader(NO_ACCESS_COOKIE, "", 0));
  return res;
}

/** POST /login: email and password, or "Email me a code". */
export async function signInPost(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const f = await form(c);
  const email = normEmail(String(f.get("email") ?? ""));
  const v = { ...g.v, email };
  if (!isEmail(email)) return signInForm({ ...v, error: "Enter your email address." }, 400);

  const action = String(f.get("action") ?? "email");
  // Step one leads to the password; a code is only sent when someone asks for one, so nobody gets
  // emails they didn't want. Everyone sees the pointer to the code, whether or not the email has
  // an account or a password, so this page doesn't tell anyone which emails do.
  if (action === "email" || action === "use-password") return passwordForm(v, email, true);

  if (action === "code") {
    // Only whether it worked is used: the answer carries the code itself, and never reaches the browser.
    const sent = await workos(c.env, "/user_management/magic_auth", { email, ...visitor(c) });
    const problem = sent.ok ? null : toPublicAuthError(sent, "send_code");
    if (problem?.kind === "message") return signInForm({ ...v, error: problem.message }, problem.status);
    const page = codeForm(v, email, false);
    page.headers.append("set-cookie", pendingCookie({ kind: "m", email }));
    return page;
  }

  const password = String(f.get("password") ?? "");
  if (!password) return passwordForm({ ...v, error: "Enter your password, or choose Email me a code." }, email, false, 400);
  const res = await authenticate(c, { grant_type: "password", email, password });
  if (res.ok) return completeSignIn(c, res.data, moveOn(v.returnTo), v.app?.site ?? null, v.returnTo);
  return authProblem(c, v, email, toPublicAuthError(res, "password"));
}

/** POST /login/code: the code from the email, to log in or to confirm the address. */
export async function signInCode(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const v = g.v;
  const pending = readPending(c.req.raw);
  if (!pending) return signInForm({ ...v, error: "That took too long. Enter your email to start again." }, 400);
  const code = String((await form(c)).get("code") ?? "").replace(/\s+/g, "");
  const verifying = pending.kind === "v";
  if (!/^\d{6,8}$/.test(code)) return codeForm({ ...v, error: "Enter the code from the email." }, pending.email, verifying, 400);
  const res = verifying
    ? await authenticate(c, { grant_type: "urn:workos:oauth:grant-type:email-verification:code", pending_authentication_token: pending.token, code })
    : await authenticate(c, { grant_type: "urn:workos:oauth:grant-type:magic-auth:code", email: pending.email, code });
  if (res.ok) return completeSignIn(c, res.data, moveOn(v.returnTo), v.app?.site ?? null, v.returnTo);
  const problem = toPublicAuthError(res, "code");
  if (problem.kind !== "message") return authProblem(c, { ...v, email: pending.email }, pending.email, problem);
  return codeForm({ ...v, error: problem.message }, pending.email, verifying, problem.status);
}

/** WorkOS turned the sign-in down, or wants another step first (see toPublicAuthError). */
function authProblem(c: Context<AppEnv>, v: View, email: string, p: LoginProblem): Response {
  if (p.kind === "verify") {
    const page = codeForm(v, email, true);
    page.headers.append("set-cookie", pendingCookie({ kind: "v", email, token: p.token }));
    return page;
  }
  if (p.kind === "other_step") {
    const link = `<a class="tlink" href="${e(withReturn("/auth/login", v))}">Continue on the secure sign-in page</a>`;
    return signInForm({ ...v, error: "Your account needs another sign-in step.", extra: link }, 400);
  }
  return passwordForm({ ...v, error: p.message }, email, false, p.status);
}

/** GET /login/forgot */
export async function forgotGet(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  return g instanceof Response ? g : forgotForm(g.v);
}

function forgotForm(v: View, status = 200): Response {
  const body = `<form method="post" action="/login/forgot" class="signin">
        ${returnField(v)}
        <label class="field">Email
          <input type="email" name="email" autocomplete="username" required autofocus value="${e(v.email ?? "")}">
        </label>
        <button class="btn w100">Email me a reset link</button>
      </form>
      <div class="foot-row"><span>Remembered it?</span><a class="tlink" href="${e(withReturn("/login", v))}">Back to log in</a></div>`;
  return frame(v, "Reset your password", "We'll email you a link to choose a new password. You can also log in with an emailed code.", body, status);
}

/** POST /login/forgot: always the same answer, so it doesn't reveal who has an account. */
export async function forgotPost(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const email = normEmail(String((await form(c)).get("email") ?? ""));
  const v = { ...g.v, email };
  if (!isEmail(email)) return forgotForm({ ...v, error: "Enter your email address." }, 400);
  const res = await workos(c.env, "/user_management/password_reset", { email });
  if (!res.ok && res.status >= 500) return forgotForm({ ...v, error: "Couldn't send the email. Try again in a minute." }, 502);
  return frame(v, "Check your email", `If there's a Formelab account for <b>${e(email)}</b>, we've sent it a link to choose a new password.`, `<a class="btn w100" href="${e(withReturn("/login", v))}">Back to log in</a>`);
}

/** GET /reset-password?token=…: where the reset email's link leads (WorkOS's Password reset URL). */
export async function resetGet(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  return g instanceof Response ? g : resetForm(g.v, c.req.query("token") ?? "");
}

function resetForm(v: View, token: string, status = 200): Response {
  if (!token) return frame({ ...v, error: "This reset link is missing its code. Ask for a new one." }, "Reset your password", "", `<a class="btn w100" href="/login/forgot">Get a new link</a>`, 400);
  const body = `<form method="post" action="/reset-password" class="signin">
        <input type="hidden" name="token" value="${e(token)}">
        <label class="field">New password
          <input type="password" name="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required autofocus>
        </label>
        <label class="field">Confirm new password
          <input type="password" name="confirm" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required>
        </label>
        <button class="btn w100">Save password</button>
      </form>`;
  return frame(v, "Choose a new password", `Use at least ${MIN_PASSWORD_LENGTH} characters that are hard to guess: a few unrelated words works well.`, body, status);
}

/** POST /reset-password */
export async function resetPost(c: Context<AppEnv>): Promise<Response> {
  const g = await gate(c);
  if (g instanceof Response) return g;
  const f = await form(c);
  const token = String(f.get("token") ?? "");
  const password = String(f.get("password") ?? "");
  const v = g.v;
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return resetForm({ ...v, error: `Use ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.` }, token, 400);
  }
  if (password !== String(f.get("confirm") ?? "")) return resetForm({ ...v, error: "The two passwords don't match." }, token, 400);
  const res = await workos<{ user?: { email?: string } }>(c.env, "/user_management/password_reset/confirm", { token, new_password: password });
  if (!res.ok) {
    if (res.status >= 500) return resetForm({ ...v, error: "Couldn't save your password. Try again in a minute." }, token, 502);
    const expired = /token|expired|invalid/i.test(`${res.code} ${res.message}`) && !/password/i.test(res.code);
    if (expired) return frame({ ...v, error: "This reset link has expired or was already used." }, "Reset your password", "", `<a class="btn w100" href="/login/forgot">Get a new link</a>`, 400);
    return resetForm({ ...v, error: res.message || "That password wasn't accepted. Try a longer one that's hard to guess." }, token, 400);
  }
  const email = normEmail(res.data.user?.email ?? "");
  if (!isEmail(email)) return signInForm({ ...v, info: "Password saved. Log in with it now." });
  await markHasPassword(c.env, email);
  // Whoever reset it may not be the person signed in elsewhere: end every session (audit A7).
  await endOtherSessions(c.env, email);
  return passwordForm({ ...v, info: "Password saved. Log in with it now." }, email);
}

// ---------------------------------------------------------------------------
// The pending-code cookie
// ---------------------------------------------------------------------------

type Pending = { kind: "m"; email: string } | { kind: "v"; email: string; token: string };

function pendingCookie(p: Pending): string {
  const value = [p.kind, p.email, p.kind === "v" ? p.token : ""].map(encodeURIComponent).join("|");
  return cookieHeader(PENDING_COOKIE, value, PENDING_TTL_S);
}

function readPending(req: Request): Pending | null {
  const raw = readCookie(req, PENDING_COOKIE);
  if (!raw) return null;
  const [kind, email, token] = raw.split("|").map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return "";
    }
  });
  if (!email || !isEmail(email)) return null;
  if (kind === "m") return { kind, email };
  if (kind === "v" && token) return { kind, email, token };
  return null;
}
