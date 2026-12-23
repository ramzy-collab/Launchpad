import { appDataHousekeeping, shards } from "./appdata/store";
import { runJobs } from "./appdata/jobs";
import { filesHousekeeping } from "./appdata/files";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { ctxOf, managementApi } from "./api";
import { identifyBearer, identifyBrowser } from "./auth";
import { adminPage, testPlanPage } from "./dashboard/admin";
import { ANSWERS_PATH, answersRoute, showAnswersLink } from "./answers";
import { connectPage } from "./dashboard/connect";
import { SERVICES_SPRITE } from "./dashboard/services";
import { appIcon } from "./icons";
import { sheetsCallback, sheetsConnect } from "./sheets";
import { connectedPage, connectorPage, gmailPage } from "./dashboard/connected";
import { appGmailAction, appGmailCallback, appGmailConnect, appGmailPage, appGmailRedirect, appGmailStatus, gmailCallback, gmailConnect, gmailRelay } from "./gmail";
import { runScheduled } from "./automations";
import { enabledFlags, withFlags } from "./flags";
import { accountPage, appActivityPage, appResponsesCsv, appSettingsPage, dashboardPage, installPage, keysPage, newAppPage, spacesPage } from "./dashboard/page";
import { homePage } from "./dashboard/home";
import { codeGet, forgotGet, forgotPost, noAccessGet, resetGet, resetPost, signInCode, signInGet, signInPost } from "./signin";
import type { AppEnv, Env } from "./env";
import { forbidden, jsonError, onError, unauthorized } from "./errors";
import { ASSET_VERSION, CONSENT_JS, DASHBOARD_JS, FORMELAB_CSS, GUIDE_MD, HOME_CSS, INSTALL_JS, PUSH_SW_JS, VIZ_JS, SDK_JS, SDK_NOTIFICATIONS_JS, SIGNIN_JS, SITE_JS, THEME_JS } from "./generated/assets";
import { AUTHORIZE_PATH, authorizeGet, authorizePost, oauthProvider } from "./oauth";
import { appFile, runtimeApi } from "./runtime";
import { appAccess } from "./members";
import { oidcDiscovery, oidcJwks } from "./supabaseid";
import { privacyPage } from "./privacy";
import { appAuthorizeGet, appAuthorizePost, appMcpRules, appOAuth, consentUrl, isAppOAuthPath } from "./appmcp";
import { appCallback, appHandoff, appSignOut, handoffStart, handoffTarget, loginCallback, loginStart, logout, safeReturn, silentBack, workosEnabled } from "./login";
import { legacyAppRedirect, noAccessPage, notFoundPage, plainPage, serveAppFile } from "./serve";
import { cookieHeader, hasSignIn, readCookie } from "./session";
import { adminOrigin, aiOrigin, appOrigin, appsLabelOf, hostKind, legacyNamespaceOf } from "./hosts";
import { getNamespace, getSiteByHostLabel, isPublicLinkToken, PUBLIC_LINK_PATH, type SiteRow } from "./sites";
import { joinWaitlist } from "./waitlist";
import { GUEST, isPageView, recordAppVisit } from "./usage";
import { appManifest, appPwaIcon, pwaRoutes } from "./pwa";
import { appPreviewPage, appShareImage, formelabPreviewPage, formelabShareImage, formelabShareTags, isPreviewBot } from "./share";

const text = (body: string, type: string, cache = "no-cache") =>
  new Response(body, {
    headers: { "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff" },
  });

/**
 * The push notifications worker. /_platform/sw.js is the whole worker formelab.notifications
 * registers for apps without their own (scope "/", which Service-Worker-Allowed permits from
 * /_platform/); /_platform/push-sw.js is the part apps with their own worker importScripts.
 */
const pushWorker = (whole: boolean) =>
  new Response(whole ? `${PUSH_SW_JS}\nself.addEventListener("install", function () { self.skipWaiting(); });\nself.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });\n` : PUSH_SW_JS, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      ...(whole ? { "service-worker-allowed": "/" } : {}),
    },
  });

/** The build guide, without the sections on features this person doesn't have yet. */
const guide = async (c: Context<AppEnv>) => text(withFlags(GUIDE_MD, await enabledFlags(c.env, c.get("user") ?? null)), "text/markdown; charset=utf-8");
const unauthorizedPage = () => plainPage(401, "Sign-in required", "Log in to Formelab, then reload this page.");
const healthz = () => text("ok", "text/plain; charset=utf-8", "no-store");

/**
 * Pages link assets with ?v=<hash of this build's assets>. A request for another build's version
 * (during a deploy, a new page can reach an old copy of the Worker) is answered but not cached, so
 * the browser doesn't keep a stale stylesheet under the new address.
 */
const asset = (body: string, type: string) => (c: Context<AppEnv>) =>
  text(body, type, c.req.query("v") === ASSET_VERSION ? "public, max-age=300" : "no-store");
const assetRoutes: [string, (c: Context<AppEnv>) => Response][] = [
  ["/_assets/formelab.css", asset(FORMELAB_CSS, "text/css; charset=utf-8")],
  ["/_assets/home.css", asset(HOME_CSS, "text/css; charset=utf-8")],
  ["/_assets/theme.js", asset(THEME_JS, "text/javascript; charset=utf-8")],
  ["/_assets/site.js", asset(SITE_JS, "text/javascript; charset=utf-8")],
  ["/_assets/signin.js", asset(SIGNIN_JS, "text/javascript; charset=utf-8")],
  ["/_assets/dashboard.js", asset(DASHBOARD_JS, "text/javascript; charset=utf-8")],
  ["/_assets/viz.js", asset(VIZ_JS, "text/javascript; charset=utf-8")],
  ["/_assets/consent.js", asset(CONSENT_JS, "text/javascript; charset=utf-8")],
  ["/_assets/install.js", asset(INSTALL_JS, "text/javascript; charset=utf-8")],
  ["/_assets/services.svg", asset(SERVICES_SPRITE, "image/svg+xml")],
];

/** Formelab's own sign-in pages, on DOMAIN (the web app's sign-in) and admin.DOMAIN (the admin panel's). */
function signInRoutes(app: Hono<AppEnv>) {
  // Formelab's own sign-in page (see signin.ts); Google and stray WorkOS sign-ins use /auth/*.
  app.get("/login", signInGet);
  app.post("/login", signInPost);
  app.post("/login/code", signInCode);
  app.get("/login/code", codeGet);
  app.get("/login/no-access", noAccessGet);
  app.get("/login/forgot", forgotGet);
  app.post("/login/forgot", forgotPost);
  app.get("/reset-password", resetGet);
  app.post("/reset-password", resetPost);
  app.get("/auth/login", loginStart);
  app.get("/auth/callback", loginCallback);
}

// ---------------------------------------------------------------------------
// Apex: DOMAIN
// ---------------------------------------------------------------------------

const apex = new Hono<AppEnv>();
apex.onError(onError);

apex.get("/healthz", healthz);

// Bearer-token paths (Access bypasses these; the Worker authenticates them itself).
apex.use("/_api/deploy/*", async (c, next) => {
  const user = await identifyBearer(c.req.raw, c.env);
  if (!user) return jsonError(unauthorized());
  c.set("user", user);
  await next();
});
apex.route("/_api/deploy", managementApi("deploy"));

// /mcp, /oauth/* and /.well-known/oauth-* are answered by the OAuth provider before this app
// (see the default export); it validates OAuth access tokens and fl_ deploy tokens for /mcp.

// Public pages: the home page with the waitlist, the login screen, the sign-in flow, and the
// files they load. Someone already signed in goes straight to their dashboard.
apex.get("/", async (c) => {
  const who = hasSignIn(c.req.raw) ? await identifyBrowser(c.req.raw, c.env) : null;
  if (who && !who.user.appOnly) return c.redirect(`${appOrigin(c.env, c.req.url)}/`, 302);
  return homePage(formelabShareTags(c.env, c.req.url, "Formelab: SaaS is dead"));
});
signInRoutes(apex);
apex.post("/_api/waitlist", async (c) => {
  await joinWaitlist(c.req.raw, c.env, (p) => c.executionCtx.waitUntil(p));
  return c.json({ ok: true });
});
for (const [path, handler] of assetRoutes) apex.get(path, handler);
apex.get("/_assets/share.png", formelabShareImage);
apex.get("/privacy", () => privacyPage());
// Each connector's OIDC issuer for Supabase (spec step 6b, src/supabaseid.ts): public, since Supabase reads them.
apex.get("/oidc/c/:id/.well-known/openid-configuration", oidcDiscovery);
apex.get("/oidc/c/:id/jwks.json", oidcJwks);

// Old dashboard and admin addresses on DOMAIN move to their own hosts.
const moved = (origin: typeof appOrigin, prefix: string) => (c: Context<AppEnv>) => {
  const url = new URL(c.req.url);
  return c.redirect(`${origin(c.env, c.req.url)}${url.pathname.slice(prefix.length) || "/"}${url.search}`, 301);
};
apex.get("/app", moved(appOrigin, "/app"));
apex.get("/app/*", moved(appOrigin, "/app"));
apex.get("/admin", moved(adminOrigin, "/admin"));
apex.get("/admin/*", moved(adminOrigin, "/admin"));

// Everything else on DOMAIN requires a sign-in: a Formelab session, or a Cloudflare Access
// identity. Pages send visitors without one to the login screen, then back.
apex.use("*", async (c, next) => {
  const found = await identifyBrowser(c.req.raw, c.env);
  // App users (spec step 4) are signed in only to hand their sign-in on to apps, to connect an AI
  // tool to one (step 5's consent page), and to log out.
  // Also, for an app's people, their own Gmail for that app (gmail.ts).
  const who = found && (!found.user.appOnly || c.req.path === "/auth/app" || c.req.path === "/auth/logout" || c.req.path.startsWith("/app-authorize/") || c.req.path.startsWith("/app-gmail/")) ? found : null;
  if (!who) {
    if (c.req.path.startsWith("/_api/")) return jsonError(unauthorized());
    // A guest's app checking whether they're signed in: nobody is, so back to the app as a guest.
    const quietly = c.req.path === "/auth/app" && c.req.query("silent") === "1" ? handoffTarget(c.env, c.req.url, c.req.query("return")) : null;
    if (quietly) return silentBack(quietly);
    const url = new URL(c.req.url);
    const toLogin = c.req.method === "GET" && (workosEnabled(c.env) || c.req.path === "/auth/app");
    return toLogin ? c.redirect(`/login?return=${encodeURIComponent(url.pathname + url.search)}`, 302) : unauthorizedPage();
  }
  c.set("user", who.user);
  c.set("sessionId", who.sessionId);
  await next();
});

apex.post("/auth/logout", logout);
apex.get("/auth/app", appHandoff);
// "Connect Claude to Acme CRM?" for an app's own address for AI tools (src/appmcp.ts): here, where no app code runs.
apex.get("/app-authorize/:label", appAuthorizeGet);
apex.post("/app-authorize/:label", appAuthorizePost);
// An app's people manage their own Gmail for it here too, out of the app's code's reach (gmail.ts).
apex.get("/app-gmail/callback", appGmailCallback);
apex.get("/app-gmail/:label", appGmailPage);
apex.post("/app-gmail/:label", appGmailAction);
apex.get("/app-gmail/:label/connect", appGmailConnect);

// OAuth consent for MCP clients such as Claude chat.
apex.get(AUTHORIZE_PATH, authorizeGet);
apex.post(AUTHORIZE_PATH, authorizePost);

apex.get("/_platform/guide.md", guide);
// The address refusals give people to paste into their AI tool (/guide#access-rules).
apex.get("/guide", guide);
apex.notFound(notFoundPage);

// ---------------------------------------------------------------------------
// Signed-in hosts: the web app (app.DOMAIN) and the admin panel (admin.DOMAIN)
// ---------------------------------------------------------------------------

/** The web app: pages without a sign-in go to DOMAIN, which signs the visitor in and hands the session back. */
const requireSignIn: MiddlewareHandler<AppEnv> = async (c, next) => {
  const found = await identifyBrowser(c.req.raw, c.env);
  // App users never see the web app (spec step 4): to them it's signed out, so /auth/app asks them to log in to Formelab.
  const who = found?.user.appOnly ? null : found;
  if (!who) {
    if (c.req.path.startsWith("/_api/")) return jsonError(unauthorized());
    // Link previews (iMessage, Slack, ...) get Formelab's card instead of the sign-in redirect.
    if ((c.req.method === "GET" || c.req.method === "HEAD") && isPreviewBot(c.req.raw)) return formelabPreviewPage(c);
    if (c.req.method !== "GET") return unauthorizedPage();
    return handoffStart(c, c.req.url);
  }
  c.set("user", who.user);
  c.set("sessionId", who.sessionId);
  await next();
};

/** The admin panel signs people in itself (see login.ts), separately from the web app. */
const requireAdminSignIn: MiddlewareHandler<AppEnv> = async (c, next) => {
  const who = await identifyBrowser(c.req.raw, c.env);
  if (!who) {
    if (c.req.path.startsWith("/_api/")) return jsonError(unauthorized());
    if (c.req.method !== "GET" || !workosEnabled(c.env)) return unauthorizedPage();
    const url = new URL(c.req.url);
    return c.redirect(`/login?return=${encodeURIComponent(url.pathname + url.search)}`, 302);
  }
  c.set("user", who.user);
  c.set("sessionId", who.sessionId);
  await next();
};

/** The management API is cookie-authenticated here, so block cross-site writes. */
const sameOriginWrites: MiddlewareHandler<AppEnv> = async (c, next) => {
  const origin = c.req.header("origin");
  if (origin && origin !== new URL(c.req.url).origin) return jsonError(forbidden("Cross-origin requests are not allowed."));
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-formelab-request") !== "1") {
    return jsonError(forbidden("Missing x-formelab-request header."));
  }
  await next();
};

/** The web app and admin panel share these; `requireSignIn` decides how each signs people in. */
function signedInHost(requireSignIn: MiddlewareHandler<AppEnv>, routes: (app: Hono<AppEnv>) => void) {
  const app = new Hono<AppEnv>();
  app.onError(onError);
  app.get("/healthz", healthz);
  for (const [path, handler] of assetRoutes) app.get(path, handler);
  routes(app);
  app.use("*", requireSignIn);
  app.use("*", async (c, next) => {
    c.set("features", await enabledFlags(c.env, c.get("user")));
    await next();
  });
  app.post("/auth/logout", logout);
  app.use("/_api/admin/*", sameOriginWrites);
  app.route("/_api/admin", managementApi("admin"));
  app.get("/_platform/guide.md", guide);
  return app;
}

// The web app: My apps, New app, Spaces, Connect your AI, Connected apps, Access keys.
// Its manifest, icons and service worker (pwa.ts) are public, since browsers fetch them without cookies.
const webApp = signedInHost(requireSignIn, (app) => {
  app.get("/_auth/callback", appCallback);
  // Google's return from a sign-in an app started goes on to that app before any sign-in here (gmail.ts).
  app.use("/connections/gmail/callback", gmailRelay);
  for (const [path, handler] of pwaRoutes) app.get(path, handler);
  app.get("/_assets/share.png", formelabShareImage);
});
webApp.get("/", dashboardPage);
// Shared with me is part of My apps now: old links (emails, bookmarks, home screen shortcuts) open it filtered.
webApp.get("/shared", (c) => c.redirect("/?owner=others", 301));
webApp.get("/new", newAppPage);
webApp.get("/spaces", spacesPage);
webApp.get("/connect", connectPage);
webApp.get("/connected", connectedPage);
// Gmail connections and automations (behind the gmail flag, on staging and production; GMAIL_ALLOWED_DOMAINS only).
const gmailFlag = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (!c.get("features").has("gmail")) return notFoundPage();
  await next();
};
webApp.use("/connections/gmail/*", gmailFlag);
webApp.use("/connected/gmail", gmailFlag);
webApp.get("/connections/gmail/connect", gmailConnect);
webApp.get("/connections/gmail/callback", gmailCallback);
webApp.get("/connected/gmail", gmailPage);
webApp.get("/connected/:name", connectorPage);
// Google Sheets sign-in (connected apps; behind the connected_apps flag).
webApp.use("/services/*", async (c, next) => {
  if (!c.get("features").has("connected_apps")) return notFoundPage();
  await next();
});
webApp.get("/services/google-sheets/connect", sheetsConnect);
webApp.get("/services/google-sheets/callback", sheetsCallback);
webApp.get("/keys", keysPage);
webApp.get("/account", accountPage);
webApp.get("/install", installPage);
webApp.get("/apps/:id", (c) => appSettingsPage(c, c.req.param("id")));
webApp.get("/apps/:id/icon", (c) => appIcon(ctxOf(c), c.req.param("id")));
webApp.get("/apps/:id/activity", (c) => appActivityPage(c, c.req.param("id")));
webApp.get("/apps/:id/responses.csv", (c) => appResponsesCsv(c, c.req.param("id")));
webApp.notFound(notFoundPage);

// The admin panel (admins only; adminPage answers 404 to everyone else).
const adminApp = signedInHost(requireAdminSignIn, signInRoutes);
adminApp.get("/", (c) => adminPage(c, "overview"));
adminApp.get("/metrics", (c) => adminPage(c, "metrics"));
adminApp.get("/users", (c) => adminPage(c, "users"));
adminApp.get("/waitlist", (c) => adminPage(c, "waitlist"));
adminApp.get("/activity", (c) => adminPage(c, "activity"));
adminApp.get("/features", (c) => adminPage(c, "features"));
adminApp.get("/changelog", (c) => adminPage(c, "changelog"));
adminApp.get("/vendors", (c) => adminPage(c, "vendors"));
adminApp.get("/test-plans", (c) => adminPage(c, "testplans"));
adminApp.get("/test-plans/:slug", (c) => testPlanPage(c, c.req.param("slug")));
adminApp.notFound(notFoundPage);

// ---------------------------------------------------------------------------
// App hosts: <host_label>.APP_DOMAIN, one published app each
// ---------------------------------------------------------------------------

/** The app each app-host request is for, found by appsHost before siteApp runs. */
const siteOf = new WeakMap<Request, SiteRow>();

const siteApp = new Hono<AppEnv>();
siteApp.onError(onError);
siteApp.use("*", async (c, next) => {
  c.set("site", siteOf.get(c.req.raw)!);
  await next();
});

siteApp.get("/healthz", healthz);

// Each app host gets its own session from the apex (see login.ts).
siteApp.get("/_auth/callback", appCallback);
// App icons for installing an app: signed addresses from its manifest, so no sign-in (see pwa.ts).
siteApp.get("/_platform/app-icon/:id/:version/:kind/:sig", appPwaIcon);
// The app's link preview image, public so iMessage, Slack and others can show it (see share.ts).
siteApp.get("/_platform/share.png", appShareImage);
// Push notifications' service worker (see push.ts and push-sw.js). Public: browsers fetch workers and
// their imports on their own, and the scripts hold nothing about the app or the person.
siteApp.get("/_platform/sw.js", () => pushWorker(true));
siteApp.get("/_platform/push-sw.js", () => pushWorker(false));

// "Anyone with the link" (see sites.ts publicLinkUrl): the link drops a cookie holding its secret on
// this host and opens the app. Visitors it lets in are guests: they can look, not change anything.
// Making a new link or turning it off changes the secret, which locks those cookies out again.
const PUBLIC_LINK_COOKIE = "__Host-fl_link";
const PUBLIC_LINK_TTL_S = 30 * 24 * 3600;
// shortcut: a guest who signs in to Formelab within this long of their last check stays a guest until it passes.
const GUEST_CHECK_COOKIE = "__Host-fl_guest_check";
const GUEST_CHECK_TTL_S = 60;
const isPageNavigation = (req: Request) =>
  req.method === "GET" && req.headers.get("sec-fetch-mode") === "navigate" && req.headers.get("sec-fetch-dest") === "document" && !isPreviewBot(req);
const hasPublicLink = (site: SiteRow, req: Request) => {
  const held = readCookie(req, PUBLIC_LINK_COOKIE);
  return !!site.public_link && !!held && held === site.public_link;
};

siteApp.get(`${PUBLIC_LINK_PATH}:token`, (c) => {
  const site = c.get("site");
  const token = c.req.param("token");
  if (!isPublicLinkToken(token) || token !== site.public_link) {
    return plainPage(404, "Link not working", "This link to the app was turned off or replaced. Ask whoever sent it for a new one.");
  }
  // Link previews (iMessage, Slack, ...) of a public link get the app's card, like its plain address.
  if (isPreviewBot(c.req.raw)) return appPreviewPage(c);
  const headers = new Headers({ location: "/", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  headers.append("set-cookie", cookieHeader(PUBLIC_LINK_COOKIE, token, PUBLIC_LINK_TTL_S));
  return new Response(null, { status: 302, headers });
});

// Logging out of Formelab from an app (formelab.signOut(), or the Access denied page's button).
siteApp.post("/_platform/sign-out", appSignOut);

// Guests who want to be themselves in the app (formelab.signIn()): sign in on the apex, then back.
siteApp.get("/_platform/sign-in", (c) => {
  const back = new URL(safeReturn(c.req.query("return"), "/"), c.req.url);
  return handoffStart(c, back.toString());
});

// Everything else: a signed-in person who may open this app, or a guest with its public link.
siteApp.use("*", async (c, next) => {
  const site = c.get("site");
  const who = await identifyBrowser(c.req.raw, c.env);
  const nsRow = who ? await getNamespace(c.env, site.namespace) : null;
  const access = who && nsRow ? await appAccess(c.env, site, nsRow, who.user) : null;
  const allowed = !!access?.allowed;
  if (!allowed && hasPublicLink(site, c.req.raw)) {
    // A guest who may be signed in to Formelab by now: check once, quietly, on opening a page, and
    // come back as themselves if they may open the app. GUEST_CHECK_COOKIE stops it repeating.
    if (!who && workosEnabled(c.env) && isPageNavigation(c.req.raw) && !c.req.path.startsWith("/_") && !readCookie(c.req.raw, GUEST_CHECK_COOKIE)) {
      const res = handoffStart(c, c.req.url, true);
      res.headers.append("set-cookie", cookieHeader(GUEST_CHECK_COOKIE, "1", GUEST_CHECK_TTL_S));
      return res;
    }
    c.set("guest", true);
    c.set("manages", false);
    c.set("role", null);
    // Guests are anonymous: their page views count toward the app's views, not its visitors.
    if (isPageView(c.req.raw)) c.executionCtx.waitUntil(recordAppVisit(c.env, site.id, GUEST, false).catch(() => {}));
    return next();
  }
  if (!who) {
    if (c.req.path.startsWith("/_api/")) return jsonError(unauthorized());
    // Link previews (iMessage, Slack, ...) get the app's title and image instead of the sign-in redirect.
    if ((c.req.method === "GET" || c.req.method === "HEAD") && !c.req.path.startsWith("/_") && isPreviewBot(c.req.raw)) return appPreviewPage(c);
    if (c.req.method === "GET" && workosEnabled(c.env)) return handoffStart(c, c.req.url);
    return unauthorizedPage();
  }
  if (!allowed) {
    return c.req.path.startsWith("/_api/") ? jsonError(forbidden("You don't have access to this app.")) : noAccessPage(site, who.user);
  }
  const manages = access!.manages;
  c.set("user", who.user);
  c.set("sessionId", who.sessionId);
  c.set("manages", manages);
  c.set("role", access!.role);
  // Someone opening one of the app's pages counts toward its visitors (admin panel → Metrics).
  if (isPageView(c.req.raw)) c.executionCtx.waitUntil(recordAppVisit(c.env, site.id, who.user.email, manages).catch(() => {}));
  await next();
});

siteApp.get("/_platform/sdk.js", () => text(SDK_JS, "text/javascript; charset=utf-8", "public, max-age=300"));
siteApp.get("/_platform/notifications.js", () => text(SDK_NOTIFICATIONS_JS, "text/javascript; charset=utf-8", "public, max-age=300"));
siteApp.get("/_platform/guide.md", guide);
siteApp.get("/_platform/manifest.webmanifest", appManifest);
// Each person's own Gmail for this app: the page is on Formelab's origin, out of the app's reach (gmail.ts).
siteApp.get("/_platform/gmail", appGmailRedirect);
siteApp.get("/_api/gmail", appGmailStatus);
siteApp.all("/_platform/*", notFoundPage);
// App Files: a row's file, opened with the person's own sign-in and read access (src/appdata/files.ts).
// Only file ids match, so an app's own files under /_files/ keep working.
siteApp.get("/_files/:id{fl_[a-z2-7]+}", appFile);
siteApp.route("/_api", runtimeApi());
siteApp.all("/_api", () => jsonError(forbidden("Not an API endpoint.")));
// Apps that collect answers get a page listing them, for their owner and editors (answers.ts).
siteApp.get(ANSWERS_PATH, (c, next) => answersRoute(c, next));
siteApp.get(`${ANSWERS_PATH}.csv`, (c, next) => answersRoute(c, next, true));
siteApp.all("*", (c) =>
  serveAppFile(c.req.raw, c.env, c.get("site"), {
    answersLink: c.get("manages") ? (html) => showAnswersLink(c.env, c.get("site"), html) : undefined,
  }),
);

/** <label>.APP_DOMAIN: the app with that host label, or else an old namespace address to redirect. */
async function appsHost(req: Request, env: Env, ctx: ExecutionContext, label: string): Promise<Response> {
  if (new URL(req.url).pathname === "/healthz") return healthz();
  const site = await getSiteByHostLabel(env, label);
  // The app's address for AI tools (spec step 5): OAuth metadata, tokens and /mcp itself.
  if (site && isAppOAuthPath(new URL(req.url).pathname)) {
    if (!(await appMcpRules(env, site))) return plainPage(404, "Not found", "This app has no address for AI tools.");
    // The provider writes its helpers onto env (env.OAUTH_PROVIDER), which every request in this
    // isolate shares: give it its own child so Formelab's /authorize never picks up an app's.
    return appOAuth(new URL(req.url).origin, consentUrl(env, req.url, site.host_label)).fetch(req, Object.create(env) as Env, ctx);
  }
  if (site) {
    siteOf.set(req, site);
    return siteApp.fetch(req, env, ctx);
  }
  if (await getNamespace(env, label)) return legacyAppRedirect(req, env, label);
  return plainPage(404, "Not found", "There is no app at this address.");
}

// ---------------------------------------------------------------------------
// Host dispatch
// ---------------------------------------------------------------------------

export default {
  /**
   * Cron, every minute on staging and production (wrangler.toml [triggers]): Gmail automations, scheduled
   * jobs and file housekeeping. Each part does nothing until it is set up and its feature is on.
   */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduled(env));
    // Scheduled jobs (docs/specs/2026-12-06-scheduled-jobs.md): due runs of every app with tables.
    if (shards(env).length) ctx.waitUntil(runJobs(env, (p) => ctx.waitUntil(p)).catch((e) => console.error("jobs failed", e instanceof Error ? e.message : "")));
    // App Files (src/appdata/files.ts): retention, purging, and every 5 minutes the sweep for rows a cascade removed.
    if (env.FILES && shards(env).length) {
      ctx.waitUntil(filesHousekeeping(env, Date.now() % 300_000 < 60_000).catch((e) => console.error("files housekeeping failed", e instanceof Error ? e.message : "")));
    }
    // Hourly: App Data's kept columns and tables, audit retention and row counts (src/appdata/store.ts).
    if (Date.now() % 3_600_000 < 60_000 && shards(env).length) {
      ctx.waitUntil(appDataHousekeeping(env).catch((e) => console.error("app data housekeeping failed", e instanceof Error ? e.message : "")));
    }
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    switch (hostKind(url.hostname, env)) {
      case "ai":
        return oauthProvider(aiOrigin(env, req.url), apex as never).fetch(req, env, ctx);
      case "app":
        return webApp.fetch(req, env, ctx);
      case "admin":
        return adminApp.fetch(req, env, ctx);
      case "apps":
        return appsHost(req, env, ctx, appsLabelOf(url.hostname, env)!);
      case "apps-root":
        // The web app used to live at APP_DOMAIN; it's at app.DOMAIN now.
        return Response.redirect(`${appOrigin(env, req.url)}${url.pathname}${url.search}`, 301);
      case "legacy-ns": {
        // Apps used to live at <ns>.DOMAIN/<mount>/; each has its own host now.
        const ns = legacyNamespaceOf(url.hostname, env)!;
        return (await getNamespace(env, ns)) ? legacyAppRedirect(req, env, ns) : plainPage(404, "Not found", "Unknown host.");
      }
      default:
        return plainPage(404, "Not found", "Unknown host.");
    }
  },
} satisfies ExportedHandler<Env>;
