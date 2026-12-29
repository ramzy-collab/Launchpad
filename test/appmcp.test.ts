import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import STATUS_FIXTURE from "../docs/test-plans/fixtures/app-status/formelab.json";
import { parseRules } from "../src/rules";
import { appAt, awayFromMinuteEdge, call, OWNER, PAGE, publishZip, TIMED, uniq } from "./helpers";

// Each app's own address for AI tools, <app-host>/mcp (spec step 5).
const REP = "rep@example.com";
const REP2 = "rep2@example.com";
const NEW = "new@example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CRM = {
  default_role: "rep",
  manage_roles: ["manager"],
  records: {
    lead: { prefix: "lead:", fields: ["name", "assignedTo"], owner_field: "assignedTo", read: { manager: "all", rep: "own" }, write: { manager: "all", rep: "own" } },
  },
};
const CODE = PAGE(`<script>formelab.kv.set("lead:" + id, v)</script>`);
type Err = { error: { code: string } };

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_mcp', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
});

async function app(rules: unknown = CRM, title = "Acme CRM") {
  const ns = uniq();
  const res = await publishZip(OWNER, ns, "crm", { "index.html": CODE, "formelab.json": JSON.stringify(rules) }, { allowed_emails: `${REP}, ${REP2}`, confirm_public: "true" });
  expect(res.status, await res.clone().text()).toBe(201);
  const { site } = await res.json<{ site: { id: string } }>();
  await env.DB.prepare("UPDATE sites SET title = ? WHERE id = ?").bind(title, site.id).run();
  const origin = await appAt(ns, "crm");
  const kv = (as: string, key: string, value: unknown) => call(`${origin}/_api/kv/${encodeURIComponent(key)}`, { as, mount: "/", method: "PUT", body: JSON.stringify(value) });
  const setRole = (as: string, email: string, role: string) => call(`${origin}/_api/roles/${encodeURIComponent(email)}`, { as, mount: "/", method: "PUT", json: { role } });
  return { id: site.id, origin, kv, setRole };
}

/** What a browser sends for a real page load (Fetch Metadata). */
const NAVIGATE = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" };

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cookiesFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** The whole OAuth dance against `origin` (an app host or Formelab): register, consent as `as`, exchange. */
async function connect(origin: string, as: string, opts: { access?: "read" | "write"; authorize?: string } = {}) {
  const reg = await call(`${origin}${origin.includes(".example.app") ? "/_platform/oauth/register" : "/oauth/register"}`, {
    method: "POST",
    json: { client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(reg.status, await reg.clone().text()).toBe(201);
  const clientId = (await reg.json<{ client_id: string }>()).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  // An app's consent page is on Formelab's own origin, away from the app's code.
  const authorize = opts.authorize ?? `https://example.com/app-authorize/${new URL(origin).hostname.split(".")[0]}`;
  const u = new URL(authorize);
  u.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", scope: "mcp", state: "s1", resource: `${origin}/mcp` }).toString();
  const countFor = () =>
    env.DB.prepare("SELECT COUNT(*) AS n FROM audit a JOIN sites s ON s.id = a.site_id WHERE a.action = 'oauth_connect' AND a.actor = ? AND s.host_label = ?")
      .bind(as, new URL(origin).hostname.split(".")[0])
      .first<number>("n");
  const preAllow = origin.includes(".example.app") ? await countFor() : 0;
  const page = await call(u.toString(), { as, headers: NAVIGATE });
  expect(page.status, `${page.headers.get("location")} ${await page.clone().text()}`).toBe(200);
  const html = await page.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const res = await call(u.origin + u.pathname, {
    as,
    method: "POST",
    headers: { ...NAVIGATE, "sec-fetch-site": "same-origin", cookie: cookiesFrom(page), "content-type": "application/x-www-form-urlencoded", origin: u.origin },
    body: new URLSearchParams({ handle, decision: "approve", ...(opts.access ? { access: opts.access } : {}) }).toString(),
  });
  expect(res.status, await res.clone().text()).toBe(302);
  // RFC 9207: the iss the consent page sends back is exactly the issuer the address's metadata names
  // (Claude refuses the connection otherwise), though the page itself is on Formelab's own host.
  const meta = await (await call(`${origin}/.well-known/oauth-authorization-server`)).json<{ issuer: string }>();
  expect(meta.issuer).toBe(origin);
  expect(new URL(res.headers.get("location")!).searchParams.get("iss")).toBe(meta.issuer);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  // The app's activity says it's connected only once the tool has its token: Allow alone logs nothing.
  if (origin.includes(".example.app")) expect(await countFor()).toBe(preAllow);
  const tok = await call(`${origin}${origin.includes(".example.app") ? "/_platform/oauth/token" : "/oauth/token"}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${origin}/mcp` }).toString(),
  });
  expect(tok.status, await tok.clone().text()).toBe(200);
  if (origin.includes(".example.app")) expect(await countFor()).toBe(Number(preAllow) + 1);
  return { token: (await tok.json<{ access_token: string }>()).access_token, html };
}

async function rpc(origin: string, token: string, method: string, params: Record<string, unknown> = {}) {
  return call(`${origin}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    json: { jsonrpc: "2.0", id: 1, method, params },
  });
}
const tools = async (origin: string, token: string) =>
  (await (await rpc(origin, token, "tools/list")).json<{ result: { tools: { name: string; title?: string }[] } }>()).result.tools;
const tool = async (origin: string, token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await rpc(origin, token, "tools/call", { name, arguments: args });
  const body = await res.json<{ result: { content: { text: string }[]; isError?: boolean } }>();
  return { error: !!body.result.isError, data: JSON.parse(body.result.content[0]!.text) as Record<string, unknown> };
};

describe("an app's own address for AI tools", () => {
  it("publishes OAuth metadata for the app itself, only when it has rules and the feature is on", async () => {
    const { origin } = await app();
    const meta = await call(`${origin}/.well-known/oauth-protected-resource/mcp`);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    const as = await (await call(`${origin}/.well-known/oauth-authorization-server`)).json<{ authorization_endpoint: string; token_endpoint: string }>();
    // Consent happens on Formelab's own origin, where the app's code (and any service worker it registers) never runs.
    expect(as.authorization_endpoint).toBe(`https://example.com/app-authorize/${new URL(origin).hostname.split(".")[0]}`);
    expect(as.token_endpoint).toBe(`${origin}/_platform/oauth/token`);
    // No token: a challenge pointing at the app's metadata.
    const bare = await call(`${origin}/mcp`, { method: "POST", json: {} });
    expect(bare.status).toBe(401);

    // An app without rules has no address.
    const ns = uniq();
    await publishZip(OWNER, ns, "plain", { "index.html": PAGE("hi") });
    const plain = await appAt(ns, "plain");
    expect((await call(`${plain}/mcp`, { method: "POST", json: {} })).status).toBe(404);
    expect((await call(`${plain}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
  });

  it("asks under the app's name, then gives each person tools for what their role allows", async () => {
    const { origin, kv } = await app();
    await kv(OWNER, "lead:1", { name: "Ada", assignedTo: REP });
    await kv(OWNER, "lead:2", { name: "Bo", assignedTo: REP2 });
    const { token, html } = await connect(origin, REP);
    expect(html).toContain("<h1>Connect Claude to Acme CRM?</h1>");
    expect(html).toContain(`uses Acme CRM as <b>${REP}</b>`);
    expect(html).toContain("Powered by <a");
    // Someone else's sign-in in this browser: a way to switch, keeping the request.
    expect(html).toContain('<form method="post" action="/auth/logout"><input type="hidden" name="return" value="/app-authorize/');
    expect(html).toContain(`Not ${REP}? <button class="link">Use a different email</button>`);

    const list = await tools(origin, token);
    expect(list.map((t) => t.name).sort()).toEqual(["delete_lead", "get_lead", "list_lead", "save_lead"]);
    expect(list.find((t) => t.name === "list_lead")!.title).toBe("List lead records");
    // AI tools keep this list after a role change, so it says what the role allowed and that it follows the role.
    const desc = (list.find((t) => t.name === "list_lead") as { description?: string }).description!;
    expect(desc).toMatch(/^List the lead records .* Every call follows your role in the app at that moment\. When you connected, your role \(rep\) let you see lead records whose "assignedTo" is your email/);
    expect(desc).not.toContain("only lead records");
    const save = (list.find((t) => t.name === "save_lead") as { description?: string }).description!;
    expect(save).toContain("Every call follows your role in the app at that moment. When you connected, your role (rep) let you save lead records");
    const leads = await tool(origin, token, "list_lead");
    expect((leads.data.records as { id: string }[]).map((r) => r.id)).toEqual(["1"]);
    expect((await tool(origin, token, "get_lead", { id: "2" })).data).toMatchObject({ error: { code: "not_found" } });
    expect((await tool(origin, token, "save_lead", { id: "2", value: { name: "Taken", assignedTo: REP } })).data).toMatchObject({ error: { code: "not_allowed" } });
    expect((await tool(origin, token, "save_lead", { id: "9", value: { name: "Mine", assignedTo: REP } })).error).toBe(false);
    expect((await tool(origin, token, "save_lead", { id: "9", value: { name: "Gone", assignedTo: REP2 } })).data).toMatchObject({ error: { code: "not_allowed" } });
  });

  it("follows role changes and removals on the very next call", async () => {
    const { origin, kv, setRole } = await app();
    await kv(OWNER, "lead:1", { name: "Ada", assignedTo: REP });
    await setRole(OWNER, NEW, "rep");
    const { token } = await connect(origin, NEW);
    expect(((await tool(origin, token, "list_lead")).data.records as unknown[]).length).toBe(0);
    await setRole(OWNER, NEW, "manager");
    expect(((await tool(origin, token, "list_lead")).data.records as unknown[]).length).toBe(1);
    await call(`${origin}/_api/roles/${encodeURIComponent(NEW)}`, { as: OWNER, mount: "/", method: "DELETE" });
    const after = await rpc(origin, token, "tools/list");
    expect(after.status).toBe(401); // the grant was revoked with the membership

    // Someone on the share list who loses an in-app role keeps their connection, back on default_role.
    await setRole(OWNER, REP, "manager");
    const rep = await connect(origin, REP);
    expect(((await tool(origin, rep.token, "list_lead")).data.records as unknown[]).length).toBe(1);
    await call(`${origin}/_api/roles/${encodeURIComponent(REP)}`, { as: OWNER, mount: "/", method: "DELETE" });
    expect(((await tools(origin, rep.token)).find((t) => t.name === "list_lead") as { description?: string }).description).toContain("let you see lead records whose");
  });

  it("keeps tokens to their own address", async () => {
    const a = await app();
    const b = await app();
    const { token } = await connect(a.origin, REP);
    // Another app refuses it.
    expect((await rpc(b.origin, token, "tools/list")).status).toBe(401);
    // Formelab's own connector refuses it.
    expect((await rpc("https://example.com", token, "tools/list")).status).toBe(401);
    // A Formelab connection doesn't work at the app.
    const formelab = await connect("https://example.com", REP, { authorize: "https://example.com/authorize" });
    expect((await rpc(a.origin, formelab.token, "tools/list")).status).toBe(401);
    // Connect your AI lists only the Formelab connection.
    const conns = await call("/_api/admin/connections", { as: REP });
    expect((await conns.json<unknown[]>()).length).toBe(1);
  });

  it("offers only reading on a read-only connection", async () => {
    const { origin } = await app();
    const { token } = await connect(origin, REP, { access: "read" });
    expect((await tools(origin, token)).map((t) => t.name).sort()).toEqual(["get_lead", "list_lead"]);
  });

  it("holds each person to exactly 60 calls a minute, even when they all arrive at once", TIMED, async () => {
    const { origin } = await app();
    const { token } = await connect(origin, REP, { access: "read" });
    await awayFromMinuteEdge();
    const answers = await Promise.all(Array.from({ length: 70 }, () => rpc(origin, token, "tools/call", { name: "list_lead", arguments: {} })));
    const codes = await Promise.all(answers.map(async (r) => (r.status === 429 ? 429 : (await r.json<{ error?: unknown }>()).error ? "error" : 200)));
    expect(codes.filter((c) => c === 200)).toHaveLength(60);
    expect(codes.filter((c) => c === 429)).toHaveLength(10);
  });

  it("gives apps open to everyone general data tools", async () => {
    const { origin, kv } = await app({ everyone: "all" }, "Menu");
    await kv(OWNER, "dish:1", { name: "Pie" });
    const { token } = await connect(origin, REP);
    expect((await tools(origin, token)).map((t) => t.name).sort()).toEqual(["delete_data", "get_data", "list_data", "save_data"]);
    expect(((await tool(origin, token, "list_data")).data.rows as { key: string }[]).map((r) => r.key)).toEqual(["dish:1"]);
    expect((await tool(origin, token, "save_data", { key: "dish:2", value: { name: "Soup" } })).error).toBe(false);
    const log = await (await call(`/app/apps/${(await env.DB.prepare("SELECT id FROM sites WHERE title = 'Menu' ORDER BY created_at DESC").first<{ id: string }>())!.id}/activity`, { as: OWNER })).text();
    expect(log).toContain(REP);
  });

  it("turns away people the app doesn't list, and has no consent page on the app's own host", async () => {
    const { origin } = await app();
    const label = new URL(origin).hostname.split(".")[0];
    const page = await call(`https://example.com/app-authorize/${label}?client_id=x`, { as: NEW, headers: NAVIGATE });
    expect(page.status).toBe(403);
    expect(await page.text()).toContain(`${NEW} can&#39;t open Acme CRM.`);
    // The app's own scripts can't reach a consent page on the app's origin: there is none.
    expect((await call(`${origin}/_platform/authorize?client_id=x`, { as: REP, headers: NAVIGATE })).status).toBe(404);
  });

  it("keeps app files off the reserved paths", async () => {
    const res = await publishZip(OWNER, uniq(), "x", { "index.html": PAGE("hi"), mcp: "nope" });
    expect(res.status).toBe(400);
    expect((await res.json<Err>()).error.code).toBe("reserved_path");
  });
});

describe("tables on an app's address for AI tools (App Data)", () => {
  const TABLES = {
    default_role: "rep",
    manage_roles: ["manager"],
    tables: {
      leads: {
        owner_column: "assigned_to",
        columns: {
          assigned_to: { type: "email" },
          stage: { type: "text", enum: ["new", "won"], default: "new" },
          name: { type: "text", max: 80 },
          prospect_email: { type: "email", source: "gmail" },
        },
        access: { read: { manager: "all", rep: "own" }, create: { manager: "all", rep: "own" }, update: { manager: "all", rep: "own" }, delete: { manager: "all" } },
      },
    },
  };

  it("gives each role tools per table, never showing Gmail columns, and checks every call", async () => {
    await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
    const { id, origin } = await app(TABLES as never);
    const { token } = await connect(origin, REP);
    const names = (await tools(origin, token)).map((t) => t.name).sort();
    expect(names).toEqual(["count_leads", "create_leads", "get_leads", "search_leads", "update_leads"]);
    const listed = await (await rpc(origin, token, "tools/list")).json<{ result: { tools: { name: string; inputSchema: unknown }[] } }>();
    expect(JSON.stringify(listed.result.tools)).not.toContain("prospect_email");

    const made = await tool(origin, token, "create_leads", { values: { name: "Ada" } });
    expect(made.error).toBe(false);
    const row = made.data.row as Record<string, unknown>;
    expect(row).toMatchObject({ name: "Ada", assigned_to: REP, stage: "new", created_by: REP });
    // A Gmail value written by an automation (making it version 2) stays out of the AI's reach.
    const { openDb, write } = await import("../src/appdata/db");
    const store = await openDb(env, { id, owner_email: OWNER });
    await write(store, { who: { manages: false, guest: false, email: null, role: null }, via: "automation", actor: "formelab:automation:t" }, [{ update: "leads", id: row.id as string, values: { prospect_email: "p@example.net" } }]);
    const found = await tool(origin, token, "search_leads", { where: { stage: "new" } });
    expect((found.data.rows as Record<string, unknown>[]).map((r) => r.name)).toEqual(["Ada"]);
    expect(JSON.stringify(found.data)).not.toContain("p@example.net");
    expect((await tool(origin, token, "search_leads", { where: { prospect_email: "p@example.net" } })).error).toBe(true);
    expect((await tool(origin, token, "count_leads", { group: "stage" })).data.count).toEqual([{ stage: "new", count: 1 }]);
    expect((await tool(origin, token, "update_leads", { id: row.id, values: { stage: "won" }, if_version: 2 })).data.row).toMatchObject({ stage: "won", _version: 3 });
    expect((await tool(origin, token, "update_leads", { id: row.id, values: { stage: "new" }, if_version: 2 })).data).toMatchObject({ error: { code: "conflict" } });
    // The change is in the app's audit as made through an AI tool.
    const audit = await env.APPDATA_0!.prepare(`SELECT via, client, actor FROM "a_${store.key}" WHERE op = 'update' ORDER BY id DESC LIMIT 1`).first();
    expect(audit).toMatchObject({ via: "ai", client: "Claude", actor: REP });
    // leads holds a column made from email, so each AI read shows in the app's activity: tool, count, ids, never values (E-10).
    const reads = await env.DB.prepare("SELECT actor, detail FROM audit WHERE site_id = ? AND action = 'ai_read' ORDER BY id").bind(id).all<{ actor: string; detail: string }>();
    expect(reads.results.map((r) => ({ actor: r.actor, ...JSON.parse(r.detail) }))).toEqual([
      { actor: REP, siteId: id, table: "leads", tool: "search_leads", rows: 1, ids: [row.id], client: "Claude" },
    ]);
    expect(reads.results[0]!.detail).not.toContain("Ada");
  });

  it("records AI reads of tables marked audit_reads, and not of others", async () => {
    await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
    const rules = {
      default_role: "rep",
      tables: {
        notes: { columns: { body: { type: "text" } }, access: { read: { rep: "all" }, create: { rep: "all" } }, audit_reads: true },
        tags: { columns: { label: { type: "text" } }, access: { read: { rep: "all" }, create: { rep: "all" } } },
      },
      mcp: { generic: true },
    };
    const { id, origin } = await app(rules as never);
    const { token } = await connect(origin, REP);
    const note = (await tool(origin, token, "create_notes", { values: { body: "secret plan" } })).data.row as { id: string };
    await tool(origin, token, "create_tags", { values: { label: "x" } });
    await tool(origin, token, "get_notes", { id: note.id });
    await tool(origin, token, "search_tags", {});
    const reads = await env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = 'ai_read'").bind(id).all<{ detail: string }>();
    expect(reads.results.map((r) => JSON.parse(r.detail).tool)).toEqual(["get_notes"]);
    expect(reads.results[0]!.detail).not.toContain("secret plan");
    // audit_reads must be true or false.
    const ns = uniq();
    const bad = await publishZip(OWNER, ns, "x", { "index.html": CODE, "formelab.json": JSON.stringify({ ...rules, tables: { notes: { ...rules.tables.notes, audit_reads: "yes" } } }) });
    expect(await bad.text()).toContain("audit_reads must be true or false");
  });
});

describe("activity for changes an app's page makes to its saved data (E-10)", () => {
  it("records each change and delete by key, never the value, under the person", async () => {
    const { id, kv } = await app();
    expect((await kv(REP, "lead:9", { name: "Cy", assignedTo: REP })).status).toBe(200);
    const origin = (await env.DB.prepare("SELECT host_label FROM sites WHERE id = ?").bind(id).first<{ host_label: string }>())!.host_label;
    expect((await call(`https://${origin}.example.app/_api/kv/${encodeURIComponent("lead:9")}`, { as: REP, mount: "/", method: "DELETE" })).status).toBe(200);
    // Refused writes add nothing.
    expect((await kv(REP, "lead:10", { name: "Di", assignedTo: REP2 })).status).toBe(403);
    const rows = await env.DB.prepare("SELECT actor, action, detail FROM audit WHERE site_id = ? AND action LIKE 'app_kv_%' ORDER BY id").bind(id).all<{ actor: string; action: string; detail: string }>();
    expect(rows.results.map((r) => [r.actor, r.action, JSON.parse(r.detail).key])).toEqual([
      [REP, "app_kv_set", "lead:9"],
      [REP, "app_kv_delete", "lead:9"],
    ]);
    expect(JSON.stringify(rows.results)).not.toContain("Cy");
    // Deleting a key that isn't there logs nothing.
    expect((await call(`https://${origin}.example.app/_api/kv/${encodeURIComponent("lead:404")}`, { as: REP, mount: "/", method: "DELETE" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE site_id = ? AND action = 'app_kv_delete'").bind(id).first<{ n: number }>())!.n).toBe(1);
  });

  it("the Activity tab's short list shows every recent save and read, and keeps the latest changes", async () => {
    const { siteActivity, audit } = await import("../src/audit");
    const siteId = `short-${Date.now()}`;
    await audit(env, OWNER, "publish", "a/b", { siteId });
    for (const action of ["app_kv_set", "app_kv_delete", "app_kv_set", "ai_read"]) await audit(env, OWNER, action, "a/b", { siteId });
    expect((await siteActivity(env, siteId, 8)).map((r) => r.action)).toEqual(["ai_read", "app_kv_set", "app_kv_delete", "app_kv_set", "publish"]);
    for (let i = 0; i < 10; i++) await audit(env, OWNER, "app_kv_set", "a/b", { siteId });
    const busy = await siteActivity(env, siteId, 8);
    expect(busy).toHaveLength(8);
    expect(busy.at(-1)!.action).toBe("publish");
  });

  it("keeps a busy app's saves from pushing other changes out of Activity", async () => {
    const { id } = await app();
    await env.DB.prepare("INSERT INTO audit (at, actor, action, target, detail, site_id) VALUES (1, ?, 'share', 'x', NULL, ?)").bind(OWNER, id).run();
    const saves = Array.from({ length: 300 }, (_, i) => env.DB.prepare("INSERT INTO audit (at, actor, action, target, detail, site_id) VALUES (?, ?, 'app_kv_set', 'x', '{}', ?)").bind(2 + i, REP, id));
    for (let i = 0; i < saves.length; i += 100) await env.DB.batch(saves.slice(i, i + 100));
    const { siteActivity } = await import("../src/audit");
    const rows = await siteActivity(env, id);
    expect(rows.some((r) => r.action === "share")).toBe(true);
    expect(rows.filter((r) => r.action === "app_kv_set").length).toBe(50);
    expect(rows[0]!.action).toBe("app_kv_set");
  });

  it("records rows a named query includes from a sensitive table", async () => {
    await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
    const rules = {
      default_role: "rep",
      tables: {
        clients: { columns: { name: { type: "text" } }, access: { read: { rep: "all" }, create: { rep: "all" } }, audit_reads: true },
        visits: { columns: { client: { type: "ref", table: "clients" }, note: { type: "text" } }, access: { read: { rep: "all" }, create: { rep: "all" } } },
      },
      queries: { list_visits: { description: "Visits with their client.", table: "visits", include: { client_row: "client" } } },
      mcp: { generic: true },
    };
    const { id, origin } = await app(rules as never);
    const { token } = await connect(origin, REP);
    const c = (await tool(origin, token, "create_clients", { values: { name: "Private Client" } })).data.row as { id: string };
    await tool(origin, token, "create_visits", { values: { client: c.id, note: "x" } });
    const res = await tool(origin, token, "list_visits");
    expect(JSON.stringify(res.data)).toContain("Private Client");
    const reads = await env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = 'ai_read'").bind(id).all<{ detail: string }>();
    expect(reads.results.map((r) => JSON.parse(r.detail))).toEqual([expect.objectContaining({ table: "clients", tool: "list_visits", rows: 1, ids: [c.id] })]);
  });
});

describe("actions and named queries on an app's address for AI tools", () => {
  const RULES = {
    default_role: "rep",
    manage_roles: ["manager"],
    tables: {
      leads: {
        owner_column: "assigned_to",
        columns: {
          assigned_to: { type: "email" },
          stage: { type: "text", enum: ["new", "contacted", "won"], default: "new" },
          name: { type: "text", max: 80 },
          prospect_email: { type: "email", source: "gmail" },
        },
        access: { read: { manager: "all", rep: "own" }, create: { manager: "all", rep: "own" }, update: { manager: "all", rep: "own" }, delete: { manager: "all" } },
      },
    },
    actions: {
      update_lead_stage: {
        description: "Move a lead to another stage.",
        input: { lead_id: { type: "ref", table: "leads", required: true }, stage: { type: "text", enum: ["contacted", "won"], required: true, description: "The new stage" } },
        roles: { manager: "all", rep: "own" },
        subject: "lead_id",
        require: [{ transition: { column: "stage", to: "{{input.stage}}", allowed: { new: ["contacted"], contacted: ["won"] } }, message: "Can't move from {{subject.stage}} to {{input.stage}}." }],
        do: [{ update: "subject", set: { stage: "{{input.stage}}" } }],
        returns: "subject",
        idempotent: true,
      },
      archive_everything: { description: "Managers only.", roles: { manager: "all" }, do: [{ notify: { to: "a@example.com", title: "x" } }] },
      from_email: { description: "Automations only.", input: { e: { type: "email", source: "gmail" } }, roles: { system: "all" }, do: [{ insert: "leads", values: { prospect_email: "{{input.e}}" } }] },
    },
    queries: {
      search_leads: { description: "Find leads by stage.", table: "leads", params: { stage: { type: "text", enum: ["new", "contacted", "won"] } }, where: { stage: "{{params.stage}}" } },
    },
  };

  it("lists actions a role may run and named queries, not generic writes, and runs them as the person", async () => {
    await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES ('app_tables', 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").run();
    const { id, origin } = await app(RULES as never);
    const { token } = await connect(origin, REP);
    const listed = (await (await rpc(origin, token, "tools/list")).json<{ result: { tools: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] }; annotations?: Record<string, boolean> }[] } }>()).result.tools;
    // Generic create/update/delete are off once an app has actions (decision 2); search_leads is the app's own query.
    expect(listed.map((t) => t.name).sort()).toEqual(["count_leads", "get_leads", "search_leads", "update_lead_stage"]);
    const stage = listed.find((t) => t.name === "update_lead_stage")!;
    expect(stage.inputSchema.required?.sort()).toEqual(["lead_id", "stage"]);
    expect(stage.inputSchema.properties).toHaveProperty("idempotency_key");
    expect(stage.annotations).toMatchObject({ idempotentHint: true, destructiveHint: false });
    expect(JSON.stringify(listed)).not.toContain("prospect_email");

    const { openDb, write } = await import("../src/appdata/db");
    const store = await openDb(env, { id, owner_email: OWNER });
    const sys = { who: { manages: false, guest: false, email: null, role: null }, via: "automation" as const, actor: "formelab:automation:t" };
    const [made] = await write(store, sys, [{ insert: "leads", values: { name: "Ada", assigned_to: REP, prospect_email: "p@example.net" } }]);
    const leadId = (made!.row as { id: string }).id;
    const moved = await tool(origin, token, "update_lead_stage", { lead_id: leadId, stage: "contacted", idempotency_key: "once" });
    expect(moved.error).toBe(false);
    expect(moved.data.result).toMatchObject({ stage: "contacted", updated_by: REP });
    expect(JSON.stringify(moved.data)).not.toContain("p@example.net");
    const refused = await tool(origin, token, "update_lead_stage", { lead_id: leadId, stage: "contacted" });
    expect(refused.data).toMatchObject({ error: { code: "precondition_failed", message: "Can't move from contacted to contacted." } });
    const found = await tool(origin, token, "search_leads", { stage: "contacted" });
    expect((found.data.rows as { name: string }[]).map((r) => r.name)).toEqual(["Ada"]);
    expect(JSON.stringify(found.data)).not.toContain("p@example.net");
    const audit = await env.APPDATA_0!.prepare(`SELECT via, client, actor, outcome FROM "a_${store.key}" WHERE op = 'action:update_lead_stage' ORDER BY id`).all();
    expect(audit.results).toEqual([
      { via: "ai", client: "Claude", actor: REP, outcome: "ok" },
      { via: "ai", client: "Claude", actor: REP, outcome: "precondition_failed" },
    ]);
  });

  it("gives read-only connections the queries only, and managers the generic tools back with mcp.generic", async () => {
    const { origin } = await app(RULES as never);
    const { token } = await connect(origin, REP, { access: "read" });
    expect((await tools(origin, token)).map((t) => t.name).sort()).toEqual(["count_leads", "get_leads", "search_leads"]);
    const generic = await app({ ...RULES, mcp: { generic: true } } as never);
    const { token: t2 } = await connect(generic.origin, OWNER);
    expect((await tools(generic.origin, t2)).map((t) => t.name).sort()).toEqual(["archive_everything", "count_leads", "create_leads", "delete_leads", "get_app_status", "get_leads", "search_leads", "update_lead_stage", "update_leads"]);
  });
});

describe("Use with your AI (part B)", () => {
  it("shows the app's address on its settings page, only when it has one", async () => {
    const { id, origin } = await app();
    const page = await (await call(`/app/apps/${id}`, { as: OWNER })).text();
    expect(page).toContain("<h2>Use with your AI</h2>");
    expect(page).toContain(`<code>${origin}/mcp</code>`);
    expect(page).toContain(`data-copy-text="${origin}/mcp"`);
    // No rules, no address, no box.
    const res = await publishZip(OWNER, uniq(), "plain", { "index.html": PAGE("hi") });
    const plain = (await res.json<{ site: { id: string } }>()).site.id;
    expect(await (await call(`/app/apps/${plain}`, { as: OWNER })).text()).not.toContain("Use with your AI");
  });

  it("tells AI tools building apps about the address while the feature is on", async () => {
    const guide = await (await call("/_platform/guide.md", { as: OWNER })).text();
    expect(guide).toContain("**Use with your AI.**");
    expect(guide).toContain('location.origin + "/mcp"');
  });
});

describe("files on an app's address for AI tools (App Files)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const RULES = {
    default_role: "rep",
    manage_roles: ["manager"],
    tables: {
      showings: {
        owner_column: "agent",
        columns: {
          agent: { type: "email" },
          address: { type: "text", max: 200 },
          photo: { type: "file", accept: ["image/*"] },
          notes_file: { type: "file", accept: ["text/csv", "text/plain"] },
          lease: { type: "file", accept: ["application/pdf"], ai: false },
        },
        access: { read: { manager: "all", rep: "own" }, create: { manager: "all", rep: "own" }, update: { manager: "all", rep: "own" }, delete: { manager: "all" } },
      },
      snapshots: {
        columns: { photo: { type: "file", accept: ["image/*"], required: true }, caption: { type: "text", max: 200 } },
        access: { read: { manager: "all", rep: "all" }, create: { manager: "all", rep: "all" } },
      },
    },
  };

  it("shows files as name, type and size, reads one at a time under the row rules, and logs each read", async () => {
    for (const f of ["app_tables", "app_files"]) {
      await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES (?, 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").bind(f).run();
    }
    const { id, origin } = await app(RULES as never);
    const up = async (as: string, bytes: Uint8Array, type: string, name: string) => {
      const res = await call(`${origin}/_api/files`, { as, mount: "/", method: "POST", body: bytes, headers: { "content-type": type, "x-file-name": name } });
      expect(res.status, await res.clone().text()).toBe(200);
      return (await res.json<{ file: { id: string } }>()).file.id;
    };
    const photo = await up(REP, PNG, "image/png", "door.png");
    const csv = await up(REP, new TextEncoder().encode("a,b\n1,2\n"), "text/csv", "notes.csv");
    const pdf = await up(REP, new TextEncoder().encode("%PDF-1.4\n%%EOF"), "application/pdf", "lease.pdf");
    const made = await call(`${origin}/_api/db/write`, { as: REP, mount: "/", method: "POST", json: { writes: [{ insert: "showings", values: { address: "1 Elm", photo, notes_file: csv, lease: pdf } }], single: true } });
    expect(made.status, await made.clone().text()).toBe(200);
    const other = await up(REP2, PNG, "image/png", "theirs.png");
    await call(`${origin}/_api/db/write`, { as: REP2, mount: "/", method: "POST", json: { writes: [{ insert: "showings", values: { address: "2 Oak", photo: other } }], single: true } });

    const { token } = await connect(origin, REP);
    const listed = await (await rpc(origin, token, "tools/list")).json<{ result: { tools: { name: string; inputSchema: { properties?: Record<string, { properties?: Record<string, unknown> }> } }[] } }>();
    expect(listed.result.tools.map((t) => t.name)).toContain("read_file");
    // AI tools can't put files on rows: the file columns aren't in create_showings' values.
    const create = listed.result.tools.find((t) => t.name === "create_showings")!;
    expect(Object.keys(create.inputSchema.properties!.values!.properties!)).toEqual(["agent", "address"]);
    // A row that needs a file can't be added by an AI tool, so there's no tool that would always fail.
    expect(listed.result.tools.map((t) => t.name)).toContain("search_snapshots");
    expect(listed.result.tools.map((t) => t.name)).not.toContain("create_snapshots");

    const found = await tool(origin, token, "search_showings");
    const rows = found.data.rows as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.photo).toEqual({ id: photo, name: "door.png", type: "image/png", bytes: PNG.length });

    const read = async (fileId: string) => {
      const res = await rpc(origin, token, "tools/call", { name: "read_file", arguments: { id: fileId } });
      return (await res.json<{ result: { content: Record<string, unknown>[]; isError?: boolean } }>()).result;
    };
    const img = await read(photo);
    expect(img.isError).toBeFalsy();
    expect(img.content[1]).toEqual({ type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...PNG)) });
    const text = await read(csv);
    expect(text.content[1]).toEqual({ type: "text", text: "a,b\n1,2\n" });
    // "ai": false keeps the contents away from AI tools; another rep's file is not found.
    const refused = await read(pdf);
    expect(refused.isError).toBe(true);
    expect(JSON.parse((refused.content[0] as { text: string }).text)).toMatchObject({ error: { code: "not_allowed" } });
    const notMine = await read(other);
    expect(JSON.parse((notMine.content[0] as { text: string }).text)).toMatchObject({ error: { code: "not_found" } });

    const reads = await env.DB.prepare("SELECT actor, detail FROM audit WHERE site_id = ? AND action = 'file_ai_read' ORDER BY id").bind(id).all<{ actor: string; detail: string }>();
    expect(reads.results.map((r) => [r.actor, JSON.parse(r.detail).name, JSON.parse(r.detail).client])).toEqual([
      [REP, "door.png", "Claude"],
      [REP, "notes.csv", "Claude"],
    ]);
  });
});

describe("get_app_status on an app's address for AI tools (backlog E-7)", () => {
  const EDITOR = "status-editor@example.com";
  it("tells the owner and editors how the app's Gmail automations are doing, and nobody else", async () => {
    await call("/_api/admin/whoami", { as: REP });
    expect((await call("/_api/admin/features/gmail/users", { as: OWNER, method: "POST", json: { email: OWNER } })).status).toBe(200);
    const ns = uniq();
    const rules = {
      ...CRM,
      automations: { new_lead: { on: "gmail.message", match: { from: "zillow\\.com" }, save: { key: "gmail:lead:{{message.thread_id}}", value: { s: "{{message.subject}}" }, merge: true } } },
    };
    const res = await publishZip(OWNER, ns, "crm", { "index.html": CODE, "formelab.json": JSON.stringify(rules) }, { allowed_emails: REP, editors: EDITOR, confirm_public: "true" });
    expect(res.status, await res.clone().text()).toBe(201);
    const { site } = await res.json<{ site: { id: string } }>();
    const origin = await appAt(ns, "crm");
    const t = Date.now();
    const box = `owner-box-${uniq()}@joinax.com`;
    const conn = (id: string, owner: string, account: string, status: string) =>
      env.DB.prepare("INSERT INTO connections (id, owner_email, provider, account_email, scopes, iv, ciphertext, status, last_poll_at, created_at, updated_at) VALUES (?, ?, 'gmail', ?, 'x', 'x', 'x', ?, ?, ?, ?)")
        .bind(id, owner, account, status, t, t, t)
        .run();
    const cid = `c_${uniq()}`, rid = `c_${uniq()}`;
    await conn(cid, OWNER, box, "active");
    await conn(rid, REP, `rep-box-${uniq()}@joinax.com`, "needs_reconnect");
    for (const c of [cid, rid]) await env.DB.prepare("INSERT INTO connection_grants (connection_id, site_id, can_read, can_send, background, created_at, updated_at) VALUES (?, ?, 1, 0, 1, ?, ?)").bind(c, site.id, t, t).run();
    await env.DB.prepare("INSERT INTO automation_settings (site_id, name, mode, paused, failures, updated_at) VALUES (?, 'new_lead', 'dry_run', 0, 3, ?)").bind(site.id, t).run();
    for (const [i, status] of ["done", "done", "dead"].entries()) {
      await env.DB.prepare("INSERT INTO automation_runs (id, site_id, connection_id, message_id, thread_id, trigger, status, automation, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'th', 'gmail.message', ?, 'new_lead', 0, ?, ?)")
        .bind(`r_${uniq()}`, site.id, cid, `m${i}`, status, t, t)
        .run();
    }

    const owner = await connect(origin, OWNER);
    expect((await tools(origin, owner.token)).map((x) => x.name)).toContain("get_app_status");
    const s = await tool(origin, owner.token, "get_app_status");
    expect(s.error).toBe(false);
    expect(s.data).toMatchObject({
      app: `${ns}/crm`,
      features: { gmail: true },
      gmail: {
        liveSending: false,
        lastDay: { done: 2, dead: 1 },
        automations: [{ name: "new_lead", on: "gmail.message", mode: "dry_run", paused: false, deadRunsInARow: 3, lastDay: { done: 2, dead: 1 } }],
        // Never approved, so new email doesn't reach the automations: the code says why.
        mailboxes: [{ mailbox: box, status: "active", working: false, problem: "automations_changed", read: true, background: true }],
        memberMailboxes: { connected: 1, needReconnect: 1 },
      },
    });
    // Nothing that looks like content or a secret.
    expect(JSON.stringify(s.data)).not.toMatch(/ciphertext|token|subject|zillow/i);

    // An editor sees the same health, but not the owner's mailbox address.
    const editor = await connect(origin, EDITOR);
    const e = await tool(origin, editor.token, "get_app_status");
    expect(e.error).toBe(false);
    expect((e.data.gmail as { mailboxes: { mailbox: string }[] }).mailboxes[0]!.mailbox).toBe("the owner's mailbox");
    expect(JSON.stringify(e.data)).not.toContain(box);

    // A rep gets no such tool, and calling it anyway fails.
    const rep = await connect(origin, REP);
    expect((await tools(origin, rep.token)).map((x) => x.name)).not.toContain("get_app_status");
    const r = await rpc(origin, rep.token, "tools/call", { name: "get_app_status", arguments: {} });
    expect(JSON.stringify(await r.json())).toMatch(/not found|isError/i);
  });
});

describe("the Status test fixture (docs/test-plans/2026-12-23-status-and-activity.md)", () => {
  it("is valid formelab.json, with a table marked audit_reads", () => {
    const rules = parseRules(new TextEncoder().encode(JSON.stringify(STATUS_FIXTURE))) as { tables: Record<string, { audit_reads?: boolean }> };
    expect(rules.tables.notes!.audit_reads).toBe(true);
    expect(rules.tables.tags!.audit_reads).toBeUndefined();
  });
});

describe("AI tools and email details (docs/specs/2026-12-29-ai-email-access.md)", () => {
  const RULES = { default_role: "rep", tables: { leads: { columns: { stage: { type: "text", max: 20 }, phone: { type: "text", max: 40, source: "gmail" } }, access: { read: { rep: "all" }, create: { rep: "all" }, update: { rep: "all" } } } } };

  it("gives a connected AI tool gmail columns only while the mailbox allows it, and never lets it write them", async () => {
    for (const f of ["app_tables", "gmail_ai_read"]) {
      await env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES (?, 'on', 0) ON CONFLICT(name) DO UPDATE SET state = 'on'").bind(f).run();
    }
    const { openDb, insert } = await import("../src/appdata/db");
    const { getSiteById, rulesOfSite } = await import("../src/sites");
    const { id, origin } = await app(RULES, "Mail CRM");
    const site = (await getSiteById(env, id))!;
    // As an automation would save it.
    const db = await openDb(env, site, await rulesOfSite(env, site));
    await insert(db, { who: { manages: false, guest: false, email: OWNER, role: null }, via: "automation", actor: "formelab:automation:new_lead" }, "leads", { stage: "new", phone: "+1 555 0100" });
    await env.DB.prepare("INSERT INTO app_mail_sources (site_id, owner, account, ai_read, updated_at) VALUES (?, ?, ?, 0, 0)").bind(id, OWNER, OWNER).run();

    const { token } = await connect(origin, REP);
    const read = async () => JSON.stringify((await tool(origin, token, "search_leads")).data);
    expect(await read()).not.toContain("555 0100");

    await env.DB.prepare("UPDATE app_mail_sources SET ai_read = 1 WHERE site_id = ?").bind(id).run();
    expect(await read()).toContain("555 0100");
    const names = (await tools(origin, token)).map((t) => t.name);
    expect(names).toContain("create_leads");
    const wrote = await rpc(origin, token, "tools/call", { name: "create_leads", arguments: { stage: "new", phone: "+1 555 0199" } });
    expect(await wrote.text()).not.toContain('"phone"');
    expect(await read()).not.toContain("555 0199");
    // A change answers with the row, without the email columns.
    const row = (await tool(origin, token, "search_leads")).data as { rows: { id: string }[] };
    const changed = await rpc(origin, token, "tools/call", { name: "update_leads", arguments: { id: row.rows[0]!.id, values: { stage: "new" } } });
    expect(await changed.text()).not.toContain("555 0100");
    // An agent finds what's new since it last looked.
    const since = async (at: string) => ((await tool(origin, token, "search_leads", { where: { created_at: { gt: at } } })).data as { rows: unknown[] }).rows.length;
    expect(await since("2020-01-01T00:00:00Z")).toBe(1);
    expect(await since(new Date(Date.now() + 60_000).toISOString())).toBe(0);
    // Counting by an email column is a logged read.
    const logged = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE site_id = ? AND action = 'ai_read' AND detail LIKE '%count_leads%'").bind(id).first<{ n: number }>())!.n;
    await tool(origin, token, "count_leads", {});
    expect(await logged()).toBe(0);
    await tool(origin, token, "count_leads", { where: { phone: "+1 555 0100" } });
    expect(await logged()).toBe(1);
    await tool(origin, token, "count_leads", { where: { or: [{ stage: "old" }, { phone: { prefix: "+1 555" } }] } });
    expect(await logged()).toBe(2);

    await env.DB.prepare("UPDATE app_mail_sources SET ai_read = 0 WHERE site_id = ?").bind(id).run();
    expect(await read()).not.toContain("555 0100");
  });
});
