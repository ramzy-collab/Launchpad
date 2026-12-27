import { audit } from "./audit";
import { Hono, type Context } from "hono";
import type { AppEnv } from "./env";
import { badRequest, err, forbidden, jsonError, notFound, onError } from "./errors";
import { isGmailKey, kvDelete, kvDeleteCounted, kvGet, kvList, kvListKept, kvSet, type KvScope } from "./kv";
import { listRoles, removeRole, setRole, type RolesCaller } from "./members";
import { PROXY_VIEWER_PER_MINUTE, proxy, rateLimit, secretDelete, secretList, secretSet } from "./secrets";
import { connectorFetch } from "./connectors";
import { geminiAvailable, geminiGenerate } from "./gemini";
import { flagOnForOwner } from "./flags";
import { sheetsAvailable, sheetsCall } from "./sheets";
import { deleteResponse, listResponses, submitResponse } from "./responses";
import { parseJsonArray } from "./util";
import { checkSource, checkWrite, mayRead, rulesMissing, type Rules, type Who } from "./rules";
import { rulesOfSite } from "./sites";
import { manualSend } from "./automations";
import { listGrants, runAction, runQuery, type Run } from "./appdata/actions";
import { fileInfo, filesAvailable, filesOff, fileNotFound, serveFile, uploadFile } from "./appdata/files";
import { count as dbCount, DB_PER_MINUTE, get as dbGet, history as dbHistory, openDb, select as dbSelect, write as dbWrite, type AppDb, type Caller } from "./appdata/db";

/** Table reads, which people who opened the app through its public link may make (as role "guest"). */
const DB_READS = ["/_api/db/select", "/_api/db/get", "/_api/db/count"];
/** Named queries (formelab.queries.run) are reads too; actions always need a sign-in. */
const QUERY_PATH = "/_api/queries/";
import { getPreferences, listDevices, pushPublicKey, removeDevice, sendNotification, setPreferences, subscribeDevice, unsubscribeDevice } from "./push";

/**
 * The per-app runtime API on an app's own host, <host_label>.APP_DOMAIN/_api/*. The parent sets
 * c.var.user and c.var.site from the host (after checking the user may open the app), so a page
 * can only ever reach its own app's data: each app is its own origin. This router enforces the
 * CSRF/origin rules.
 */
export function runtimeApi() {
  const api = new Hono<AppEnv>();
  api.onError(onError);

  api.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") {
      // Never answer preflights permissively: no Access-Control-Allow-* headers.
      return jsonError(forbidden("Cross-origin requests are not allowed."));
    }
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) {
      return jsonError(forbidden("Cross-origin requests are not allowed."));
    }
    // The SDK sends this header on every call. It no longer picks the app (the host does), but a
    // custom header still forces a CORS preflight on cross-site requests, which we refuse above.
    if (!c.req.header("x-formelab-mount")) {
      return jsonError(badRequest("Missing x-formelab-mount header.", "Call the API through the SDK: <script src=\"/_platform/sdk.js\"></script>."));
    }
    await next();
    c.header("cache-control", "no-store");
  });

  // Guests (people who came in through the app's public link) can see the app and read its shared
  // data, and send it responses if the owner allows that. Everything else that writes, or spends
  // the owner's keys and accounts, needs a sign-in.
  api.use("*", async (c, next) => {
    if (!c.get("guest")) return next();
    const path = new URL(c.req.url).pathname;
    const reads =
      (c.req.method === "GET" && (path === "/_api/me" || path === "/_api/kv" || path.startsWith("/_api/kv/"))) ||
      (c.req.method === "POST" && (DB_READS.includes(path) || path.startsWith(QUERY_PATH)));
    if (c.req.method === "POST" && path === "/_api/responses") {
      if (c.get("site").guest_responses) return next();
      throw err(
        401,
        "sign_in_required",
        "Sign in to send this: the app's owner hasn't let people who open it through its public link send responses.",
        "Ask the app's owner to turn on \"Let people with the link send responses\" (its Public link settings, or update_site's guest_responses).",
      );
    }
    if (!reads) {
      throw err(
        401,
        "sign_in_required",
        "Sign in to do that: people who open this app through its public link can only look.",
        "Call formelab.signIn() to send them to sign in, or check formelab.me(), which is null for them.",
      );
    }
    await next();
  });

  // Backstop (spec step 3): an app made after access rules shipped that has none can't use saved
  // data or the owner's services, whoever asks, even if the publish scan missed its calls. Attached
  // to the routes themselves, so it matches exactly what the router serves.
  const backstop = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    const site = c.get("site");
    if (site.rules_required && !(await rulesOfSite(c.env, site))) throw rulesMissing();
    await next();
  };
  for (const path of ["/kv", "/kv/*"]) api.use(path, backstop);
  for (const path of ["/sheets", "/connectors/:name/fetch", "/secrets/:name/proxy", "/ai/gemini"]) api.on("POST", path, backstop);

  api.get("/me", async (c) => {
    if (c.get("guest")) return c.json(null);
    const u = c.get("user");
    const role = c.get("role") ?? null;
    const manages = !!c.get("manages");
    // Who may list and change people (formelab.roles), so the SDK never asks for what it would be refused.
    const rules = manages || !role ? null : await rulesOf(c);
    const people = manages || !!(role && rules && "manage_roles" in rules && rules.manage_roles?.includes(role));
    return c.json({ email: u.email, name: u.name, role, manages, manages_people: people });
  });

  // Keys may contain "/" (sent percent-encoded); take the raw remainder of the path.
  const keyFrom = (path: string, base: string) => {
    const raw = path.slice(path.indexOf(base) + base.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      throw badRequest("The key is not correctly URL-encoded.", "Use the SDK, which encodes keys for you.");
    }
  };
  type Ctx = Context<AppEnv>;
  const sharedKey = (c: Ctx) => keyFrom(new URL(c.req.url).pathname, "/_api/kv/");
  const myKey = (c: Ctx) => keyFrom(new URL(c.req.url).pathname, "/_api/me/kv/");
  const readValue = async (c: Ctx) => {
    const body = await c.req.text();
    if (body.length > 64 * 1024 * 4) throw err(413, "value_too_large", "Values can be at most 64 KB of JSON.", "Split the data across several keys.");
    return body;
  };
  const shared = (c: Ctx) => ({ siteId: c.get("site").id });
  const mine = (c: Ctx) => ({ siteId: c.get("site").id, email: c.get("user").email });

  /** Shared data: everyone who can open the app reads it; who may change it is the app's kv_writes setting. */
  const requireDataWrite = (c: Ctx) => {
    if (c.get("site").kv_writes !== "editors") return;
    if (!c.get("manages")) {
      throw err(
        403,
        "read_only_data",
        "Only this app's owner and editors can change its shared data.",
        "Keep each person's own data in formelab.kv.mine, or ask the owner to let everyone change the app's data (its settings, or update_site's data_writes).",
      );
    }
  };

  // A list too large for one response comes in pages: x-formelab-next names the key to continue after.
  const listKv = async (c: Ctx, scope: KvScope) => {
    const { rows, next } = await kvList(c.env, scope, c.req.query("prefix") ?? "", c.req.query("after") ?? "");
    if (next !== null) c.header("x-formelab-next", encodeURIComponent(next));
    return c.json(rows);
  };
  /**
   * The same, keeping only rows `keep` allows. Reads on past what's left out, so a page ends on a
   * row the person may see and the cursor never names a key they can't.
   */
  const listKept = async (c: Ctx, scope: KvScope, keep: (row: { key: string; value: unknown }) => boolean) => {
    const { rows, next } = await kvListKept(c.env, scope, c.req.query("prefix") ?? "", c.req.query("after") ?? "", keep);
    if (next !== null) c.header("x-formelab-next", encodeURIComponent(next));
    return c.json(rows);
  };

  // Apps with access rules (formelab.json): each person reads and changes only what the rules allow.
  // Records they may not see look like missing keys, so the app's code just gets null.
  const who = (c: Ctx): Who => ({ manages: !!c.get("manages"), guest: !!c.get("guest"), email: c.get("guest") ? null : c.get("user").email, role: c.get("role") ?? null });
  const rulesOf = (c: Ctx): Promise<Rules | null> => rulesOfSite(c.env, c.get("site"));
  /** The value being written, for the rules to read; invalid JSON is left for kvSet to refuse. */
  const parsed = (raw: string) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  };

  /** Changes the app's page makes to its shared data show in its activity, by key, never the value (backlog E-10). */
  const pageWrite = (c: Ctx, action: "app_kv_set" | "app_kv_delete", key: string) => {
    const site = c.get("site");
    c.executionCtx.waitUntil(
      audit(c.env, c.get("guest") ? "guest" : c.get("user").email, action, `${site.namespace}/${site.mount_path}`, { siteId: site.id, key: key.slice(0, 100) }).catch(() => {}),
    );
  };

  api.get("/kv", async (c) => {
    const rules = await rulesOf(c);
    return rules ? listKept(c, shared(c), (r) => mayRead(rules, who(c), r.key, r.value)) : listKv(c, shared(c));
  });
  api.get("/kv/*", async (c) => {
    const key = sharedKey(c);
    const found = await kvGet(c.env, shared(c), key);
    const rules = await rulesOf(c);
    if (rules && !mayRead(rules, who(c), key, found.value)) throw notFound(`Key "${key.slice(0, 80)}"`);
    return c.json(found);
  });
  api.put("/kv/*", async (c) => {
    const key = sharedKey(c);
    const raw = await readValue(c);
    const rules = await rulesOf(c);
    if (!rules) requireDataWrite(c);
    // Records under "gmail:" are made only by automations (src/automations.ts): the app may update them, not create them.
    const res = await kvSet(c.env, shared(c), key, raw, rules ? checkWrite(rules, who(c), key, parsed(raw)) : undefined, isGmailKey(key));
    pageWrite(c, "app_kv_set", key);
    return c.json(res);
  });
  api.delete("/kv/*", async (c) => {
    const key = sharedKey(c);
    const rules = await rulesOf(c);
    if (!rules) requireDataWrite(c);
    if (await kvDeleteCounted(c.env, shared(c), key, rules ? checkWrite(rules, who(c), key, undefined) : undefined)) pageWrite(c, "app_kv_delete", key);
    return c.json({ ok: true });
  });

  // Tables (App Data, src/appdata): what each person may read and change is decided here, from the
  // app's formelab.json, never by the page. POST for reads too, so queries stay out of URLs and logs.
  const dbOpen = async (c: Ctx): Promise<[AppDb, Caller]> => {
    const site = c.get("site");
    const guest = !!c.get("guest");
    const person = guest ? `guest:${c.req.header("cf-connecting-ip") ?? "unknown"}` : c.get("user").email;
    await rateLimit(c.env, `db:${site.id}:${person}`, DB_PER_MINUTE, `This app asked for its tables more than ${DB_PER_MINUTE} times in a minute for you.`, null, "Wait a minute, and keep results you already have instead of asking again.");
    return [await openDb(c.env, site, await rulesOf(c)), { who: who(c), via: "app", actor: guest ? "guest" : c.get("user").email }];
  };
  const dbBody = (c: Ctx) =>
    objectBody(c, '{ "table": "leads" }', "Call it through the SDK: formelab.db.select(\"leads\", {...}).", [
      "The request is too large.",
      "Send fewer writes at once.",
    ]);
  api.post("/db/select", async (c) => {
    const b = await dbBody(c);
    const [a, who] = await dbOpen(c);
    return c.json(await dbSelect(a, who, b.table, b.query ?? {}));
  });
  api.post("/db/get", async (c) => {
    const b = await dbBody(c);
    const [a, who] = await dbOpen(c);
    return c.json({ row: await dbGet(a, who, b.table, b.id, b.query ?? {}) });
  });
  api.post("/db/count", async (c) => {
    const b = await dbBody(c);
    const [a, who] = await dbOpen(c);
    return c.json({ count: await dbCount(a, who, b.table, b.query ?? {}) });
  });
  api.post("/db/history", async (c) => {
    const b = await dbBody(c);
    const [a, who] = await dbOpen(c);
    return c.json({ changes: await dbHistory(a, who, b.table, b.id) });
  });
  api.post("/db/write", async (c) => {
    const b = await dbBody(c);
    const [a, who] = await dbOpen(c);
    if (!Array.isArray(b.writes)) throw badRequest('The body must be { "writes": [...] }.', "Call it through the SDK: formelab.db.insert, update, delete or batch.");
    const results = await dbWrite(a, who, b.writes, b.writes.length === 1 && b.single === true);
    return c.json({ results });
  });

  // App Files (docs/specs/2026-12-19-app-files.md): the body is the file's bytes; the answer is a
  // pending file only its uploader can put on a row, with formelab.db or an action.
  api.post("/files", async (c) => {
    const site = c.get("site");
    if (!(await filesAvailable(c.env, site.owner_email))) throw filesOff();
    const [a, caller] = await dbOpen(c);
    const file = await uploadFile(c.env, a, caller, site.id, {
      body: c.req.raw.body,
      type: c.req.header("content-type") ?? null,
      name: c.req.header("x-file-name") ?? null,
      length: c.req.header("content-length") ?? null,
    });
    return c.json({ file: { ...file, url: `/_files/${file.id}` } });
  });
  api.get("/files/:id", async (c) => {
    if (!(await filesAvailable(c.env, c.get("site").owner_email))) throw filesOff();
    const [a, caller] = await dbOpen(c);
    return c.json({ file: await fileInfo(a, caller, c.req.param("id")) });
  });

  // Actions and named queries (docs/specs/2026-12-06-app-actions.md): the app's own screens run the
  // same server-side operations its AI tools do.
  const runOf = async (c: Ctx): Promise<Run> => {
    const [a, caller] = await dbOpen(c);
    const rules = await rulesOf(c);
    if (!rules || "everyone" in rules) throw err(404, "not_found", "This app has no actions or queries.", "Declare them in formelab.json and publish the app again.");
    return { env: c.env, site: c.get("site"), logic: rules, a, caller, waitUntil: (p) => c.executionCtx.waitUntil(p.catch(() => {})) };
  };
  api.post("/actions/:name", async (c) => {
    const b = await dbBody(c);
    return c.json(await runAction(await runOf(c), c.req.param("name"), b.input ?? {}, { idempotency_key: b.idempotency_key, confirm: b.confirm === true }));
  });
  api.post("/queries/:name", async (c) => {
    const b = await dbBody(c);
    return c.json(await runQuery(await runOf(c), c.req.param("name"), b.params ?? {}, { after: b.after, limit: b.limit }));
  });
  api.post("/grants/:table", async (c) => {
    const b = await dbBody(c);
    return c.json({ grants: await listGrants(await runOf(c), c.req.param("table"), b.id) });
  });

  // Members and roles (spec step 4): the owner, editors and manage_roles change who has which role.
  // Guests never get here (sign_in_required above). Changes by people below editor are limited per person, like proxy calls.
  const rolesRate = async (c: Ctx) =>
    c.get("manages") ||
    rateLimit(c.env, `roles:${c.get("site").id}:${c.get("user").email}`, PROXY_VIEWER_PER_MINUTE, `You changed people in this app more than ${PROXY_VIEWER_PER_MINUTE} times in a minute.`, c.env.VIEWER_LIMITER, "Wait a minute and try again.");
  const caller = (c: Ctx): RolesCaller => ({ env: c.env, site: c.get("site"), user: c.get("user"), manages: !!c.get("manages"), role: c.get("role") ?? null });
  const emailParam = (c: Ctx) => keyFrom(new URL(c.req.url).pathname, "/_api/roles/");
  api.get("/roles", async (c) => c.json(await listRoles(caller(c))));
  api.put("/roles/*", async (c) => {
    await rolesRate(c);
    const body = await objectBody(c, '{ "role": "salesperson" }', 'Use formelab.roles.set("ada@example.com", "salesperson").');
    return c.json(await setRole(caller(c), emailParam(c), body.role));
  });
  api.delete("/roles/*", async (c) => {
    await rolesRate(c);
    return c.json(await removeRole(caller(c), emailParam(c)));
  });

  // Each person's private data in this app: only they can read or change it.
  api.get("/me/kv", (c) => listKv(c, mine(c)));
  api.get("/me/kv/*", async (c) => c.json(await kvGet(c.env, mine(c), myKey(c))));
  api.put("/me/kv/*", async (c) => c.json(await kvSet(c.env, mine(c), myKey(c), await readValue(c))));
  api.delete("/me/kv/*", async (c) => c.json(await kvDelete(c.env, mine(c), myKey(c))));

  /** Connectors, saved keys and Gemini spend the owner's keys: only for roles the rules give them (spec step 6). */
  const requireSource = async (c: Ctx, name: string) => checkSource(await rulesOf(c), who(c), !!c.get("site").rules_required, name);

  const requireManage = (c: Ctx, what = "manage its secrets") => {
    if (!c.get("manages")) throw forbidden(`Only the app's owner or editors can ${what}.`);
  };

  /**
   * A JSON object body. Requests above `maxBytes` (counting the JSON's overhead, so twice the
   * service's own 1 MB limit) are turned away before reading; `example` and `how` go in the errors.
   */
  const objectBody = async (c: Ctx, example: string, how: string, tooLarge?: [message: string, hint: string]): Promise<Record<string, unknown>> => {
    if (tooLarge && Number(c.req.header("content-length") ?? 0) > 2 * 1024 * 1024) throw err(413, "body_too_large", ...tooLarge);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw badRequest(`The body must be JSON like ${example}.`, how);
    }
    if (!body || typeof body !== "object") throw badRequest("The body must be a JSON object.", how);
    return body as Record<string, unknown>;
  };

  // Responses (see responses.ts): anyone who can open the app sends them; only managers read them.
  // Behind the responses flag, which follows the app's owner.
  const responsesGate = async (c: Ctx, next: () => Promise<void>) => {
    if (!(await flagOnForOwner(c.env, "responses", c.get("site").owner_email))) {
      throw err(403, "not_available", "Responses aren't available on Formelab yet.", "Check back soon; the app can't collect responses until then.");
    }
    await next();
  };
  // Email from the signed-in person's own mailbox (formelab.gmail.send). Not on any AI tool's server.
  api.post("/gmail/send", async (c) => {
    const site = c.get("site");
    if (!(await flagOnForOwner(c.env, "gmail", site.owner_email))) throw notFound("Gmail");
    const body = await c.req.json().catch(() => null);
    return c.json(await manualSend(c.env, site, c.get("user"), who(c), await rulesOf(c), body));
  });
  api.use("/responses", responsesGate);
  api.use("/responses/*", responsesGate);
  api.post("/responses", async (c) => {
    const guest = !!c.get("guest");
    const body = await c.req.text();
    const ip = c.req.header("cf-connecting-ip") ?? null;
    return c.json(await submitResponse(c.env, c.get("site"), guest ? null : c.get("user").email, body, ip), 201);
  });
  api.get("/responses", async (c) => {
    requireManage(c, "read its responses");
    const limit = c.req.query("limit");
    return c.json(await listResponses(c.env, c.get("site").id, { before: c.req.query("before"), limit: limit ? Number(limit) : undefined }));
  });
  api.delete("/responses/:id", async (c) => {
    requireManage(c, "delete its responses");
    return c.json(await deleteResponse(c.env, c.get("site").id, c.req.param("id")));
  });

  // Push notifications (see push.ts). Behind the notifications flag, which follows the app's owner.
  // Guests never get here except GET /notifications (sign_in_required above), so each call is a signed-in person's.
  const notificationsGate = async (c: Ctx, next: () => Promise<void>) => {
    if (!(await flagOnForOwner(c.env, "notifications", c.get("site").owner_email))) {
      if (c.req.method === "GET" && new URL(c.req.url).pathname === "/_api/notifications") return c.json({ available: false, publicKey: null });
      throw err(403, "not_available", "Push notifications aren't available on Formelab yet.", "Check back soon; the app can't send notifications until then.");
    }
    await next();
  };
  api.use("/notifications", notificationsGate);
  api.use("/notifications/*", notificationsGate);
  api.get("/notifications", async (c) => c.json({ available: true, publicKey: await pushPublicKey(c.env) }));
  api.post("/notifications/subscriptions", async (c) => {
    const body = await objectBody(c, '{ "endpoint": "https://...", "keys": { ... } }', "Call formelab.notifications.subscribe().");
    return c.json(await subscribeDevice(c.env, c.get("site"), c.get("user").email, body, c.req.header("user-agent") ?? null), 201);
  });
  api.post("/notifications/unsubscribe", async (c) => {
    const body = await objectBody(c, '{ "endpoint": "https://..." }', "Call formelab.notifications.unsubscribe().");
    return c.json(await unsubscribeDevice(c.env, c.get("site"), c.get("user").email, body));
  });
  api.get("/notifications/devices", async (c) => c.json(await listDevices(c.env, c.get("site"), c.get("user").email)));
  api.delete("/notifications/devices/:id", async (c) => c.json(await removeDevice(c.env, c.get("site"), c.get("user").email, c.req.param("id"))));
  api.get("/notifications/preferences", async (c) => c.json(await getPreferences(c.env, c.get("site"), c.get("user").email)));
  api.put("/notifications/preferences", async (c) => {
    const body = await objectBody(c, '{ "muted": false }', "Use formelab.notifications.preferences.set({ muted: false }).");
    return c.json(await setPreferences(c.env, c.get("site"), c.get("user").email, body));
  });
  api.post("/notifications/send", async (c) => {
    const body = await objectBody(c, '{ "to": "ada@example.com", "title": "..." }', 'Use formelab.notifications.send({ to, title, body, url }).');
    const sender = { email: c.get("user").email, manages: !!c.get("manages"), role: c.get("role") ?? null, via: "app" as const };
    return c.json(await sendNotification(c.env, c.get("site"), sender, body, new URL(c.req.url).origin));
  });

  api.get("/secrets", async (c) => c.json(await secretList(c.env, c.get("site"))));
  api.put("/secrets/:name", async (c) => {
    requireManage(c);
    const body = await objectBody(c, '{ "value": "..." }', "Use formelab.secrets.set(name, value).");
    return c.json(await secretSet(c.env, c.get("site"), c.get("user"), c.req.param("name"), body));
  });
  api.delete("/secrets/:name", async (c) => {
    requireManage(c);
    return c.json(await secretDelete(c.env, c.get("site"), c.get("user"), c.req.param("name")));
  });
  api.post("/secrets/:name/proxy", async (c) => {
    await requireSource(c, c.req.param("name"));
    const body = await objectBody(c, '{ "url": "https://..." }', "Use formelab.secrets.proxy(name, { url }).", ["The proxy request body is larger than 1 MB.", "Send less data."]);
    return c.json(await proxy(c.env, c.get("site"), c.get("user"), c.req.param("name"), body, { role: c.get("role") ?? null, manages: !!c.get("manages") }));
  });

  // Gemini through the app owner's connected key (see gemini.ts). Anyone who can open the app can use it.
  // Behind the connected_apps flag, which follows the app's owner (it's their key).
  const connectedAppsGate = async (c: Ctx, next: () => Promise<void>) => {
    if (!(await flagOnForOwner(c.env, "connected_apps", c.get("site").owner_email))) {
      if (c.req.method === "GET") return c.json({ connected: false, available: false });
      throw err(403, "not_available", "Connected apps like Google Gemini and Google Sheets aren't available on Formelab yet.", "Check back soon; the app can't use AI until then.");
    }
    await next();
  };
  api.use("/ai/*", connectedAppsGate);
  api.use("/sheets", connectedAppsGate);
  api.get("/ai/gemini", async (c) => c.json({ ...(await geminiAvailable(c.env, c.get("site"))), available: true }));
  api.post("/ai/gemini", async (c) => {
    await requireSource(c, "gemini");
    const body = await objectBody(c, '{ "prompt": "..." }', 'Use formelab.gemini.generate("your prompt").', ["The request to Gemini is larger than 1 MB.", "Send a shorter prompt or smaller images."]);
    return c.json(await geminiGenerate(c.env, c.get("site"), c.get("user"), body));
  });

  // Custom connectors the app was built to use, with the owner's keys (see connectors.ts).
  api.use("/connectors", connectedAppsGate);
  api.use("/connectors/*", connectedAppsGate);
  api.get("/connectors", (c) => c.json(parseJsonArray(c.get("site").connectors ?? "[]").filter((n) => n !== "gemini")));
  api.post("/connectors/:name/fetch", async (c) => {
    await requireSource(c, c.req.param("name"));
    const body = await objectBody(c, '{ "url": "/v1/..." }', 'Use formelab.connectors.fetch("name", "/path").', ["The request body is larger than 1 MB.", "Send less data."]);
    return c.json(await connectorFetch(c.env, c.get("site"), c.get("user"), c.req.param("name"), body, { role: c.get("role") ?? null, manages: !!c.get("manages") }));
  });

  // Google Sheets through the app owner's connected Google account (see sheets.ts).
  api.get("/sheets", async (c) => c.json(await sheetsAvailable(c.env, c.get("site"))));
  api.post("/sheets", async (c) => {
    const body = await objectBody(c, '{ "method": "GET", "path": "spreadsheets/..." }', "Use formelab.sheets.read/append/update/create.", ["The request to Google Sheets is larger than 1 MB.", "Send fewer rows at a time."]);
    return c.json(await sheetsCall(c.env, c.get("site"), c.get("user"), body, who(c), await rulesOf(c)));
  });

  api.notFound(() => jsonError(err(404, "not_found", "No such API endpoint.", "Check the SDK reference in /_platform/guide.md.")));
  return api;
}

/** Downloads per person per app per minute: generous, so a page of photos loads at once. */
export const FILE_GETS_PER_MINUTE = 600;

/**
 * GET /_files/:id on the app's host: a plain URL for <img src> and links, with the person's sign-in.
 * The read check runs on every request; anything not allowed answers the same 404 as a missing file.
 */
export async function appFile(c: Context<AppEnv>): Promise<Response> {
  const site = c.get("site");
  const guest = !!c.get("guest");
  try {
    if (!(await filesAvailable(c.env, site.owner_email))) return fileNotFound();
    const person = guest ? `guest:${c.req.header("cf-connecting-ip") ?? "unknown"}` : c.get("user").email;
    await rateLimit(c.env, `filesget:${site.id}:${person}`, FILE_GETS_PER_MINUTE, `This app opened more than ${FILE_GETS_PER_MINUTE} files in a minute for you.`);
    const rules = await rulesOfSite(c.env, site);
    const who: Who = { manages: !!c.get("manages"), guest, email: guest ? null : c.get("user").email, role: c.get("role") ?? null };
    const a = await openDb(c.env, site, rules);
    return await serveFile(c.env, a, { who, via: "app", actor: guest ? "guest" : c.get("user").email }, c.req.param("id") ?? "", c.req.raw);
  } catch (e) {
    if (e instanceof Error && "status" in e && (e as { status: number }).status === 429) {
      return new Response("Too many files opened in a minute. Wait a minute and try again.", { status: 429, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    if (e instanceof Error && "status" in e) return fileNotFound();
    throw e;
  }
}
