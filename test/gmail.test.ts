// Gmail connections and background automations, against a stand-in for Google (no real mail).
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runScheduled } from "../src/automations";
import { buildRaw, normalizeText, parseMessage, senderVerified } from "../src/gmail";
import { appAt, call, ICON_PAGE, onOutbound, OWNER, publishZip, uniq } from "./helpers";
import { parseRules } from "../src/rules";
import LABELS_FIXTURE from "../docs/test-plans/fixtures/gmail-reply-to-labels/formelab.json";
import IMPORT_FIXTURE from "../docs/test-plans/fixtures/gmail-import/formelab.json";

const READ = "https://www.googleapis.com/auth/gmail.readonly";
const SEND = "https://www.googleapis.com/auth/gmail.send";
const b64u = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const idToken = (c: Record<string, unknown>) => `x.${b64u(JSON.stringify({ iss: "https://accounts.google.com", aud: "gmail-client.apps.googleusercontent.com", email_verified: true, ...c }))}.y`;

interface Msg {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  body: string;
  internalDate?: number;
  labelIds?: string[];
  /** Only this mailbox sees it (history, messages.get); every mailbox when left out. */
  mailbox?: string;
  inReplyTo?: string;
  references?: string;
  replyTo?: string;
  /** Google's Authentication-Results; a passing one when left out, none when "". */
  auth?: string;
}
/** The fake mailbox: what Google answers, and what Formelab asked. */
const g = {
  account: "",
  hd: "joinax.com" as string | undefined,
  scope: `openid ${READ}`,
  expiresIn: 3600,
  refreshOk: true,
  historyId: 100,
  history: [] as { id: string; message: Msg; labelled?: string[] }[],
  /** The mailbox's own labels: id to name. */
  labels: {} as Record<string, string>,
  historyGone: false,
  messages: new Map<string, Msg>(),
  sendStatus: 200,
  sent: [] as { raw: string; threadId?: string }[],
  sentSearch: [] as { id: string; sendId: string }[],
  calls: [] as string[],
  revoked: 0,
  /** Older mail, there before the app had the mailbox: only an import finds it (threads.list). */
  past: [] as Msg[],
  threadPageSize: 100,
};

/** A message as Gmail's API returns it (format=full). */
const msgJson = (m: Msg) => ({
  id: m.id,
  threadId: m.threadId,
  internalDate: String(m.internalDate ?? Date.now()),
  labelIds: m.labelIds ?? ["INBOX"],
  snippet: m.body.slice(0, 50),
  payload: {
    mimeType: "multipart/alternative",
    headers: [
      ...(m.auth === "" ? [] : [{ name: "Authentication-Results", value: m.auth ?? `mx.google.com; dkim=pass header.i=@${m.from.match(/@([^>\s]+)/)?.[1] ?? ""}` }]),
      { name: "From", value: m.from },
      { name: "To", value: g.account },
      { name: "Subject", value: m.subject },
      { name: "Message-ID", value: `<${m.id}@mail.example>` },
      ...(m.inReplyTo ? [{ name: "In-Reply-To", value: m.inReplyTo }] : []),
      ...(m.references ? [{ name: "References", value: m.references }] : []),
      ...(m.replyTo ? [{ name: "Reply-To", value: m.replyTo }] : []),
    ],
    parts: [{ mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=UTF-8" }], body: { data: b64u(m.body) } }],
  },
});

/** The fake search for threads.list: after/before (seconds) and from:(a OR b), Sent left out. */
function searchThreads(q: string): string[] {
  const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
  const before = Number(/before:(\d+)/.exec(q)?.[1] ?? 9e12) * 1000;
  const from = (/from:\(([^)]*)\)/.exec(q)?.[1] ?? "").split(" OR ").filter(Boolean);
  const labels = [...q.matchAll(/label:([^\s}]+)/g)].map((m) => m[1]!);
  const labelled = (m: Msg) => (m.labelIds ?? []).some((id) => labels.includes((g.labels[id] ?? "").toLowerCase().replace(/ /g, "-")));
  const all = [...g.past, ...g.messages.values()];
  const hit = all.filter((m) => (m.internalDate ?? 0) >= after && (m.internalDate ?? 0) < before && !(m.labelIds ?? []).includes("SENT") && (from.some((f) => m.from.toLowerCase().includes(f)) || labelled(m)));
  // Newest thread first, like Gmail.
  return [...new Set(hit.sort((x, y) => (y.internalDate ?? 0) - (x.internalDate ?? 0)).map((m) => m.threadId))];
}

function mockGoogle() {
  onOutbound(async (req) => {
    const url = new URL(req.url);
    const body = req.method === "GET" ? "" : await req.text();
    g.calls.push(`${req.method} ${url.pathname}${url.search}`);
    if (url.href === "https://oauth2.googleapis.com/token") {
      const p = new URLSearchParams(body);
      if (p.get("grant_type") === "authorization_code") {
        if (p.get("code") !== "good" || p.get("client_secret") !== "gmail-secret" || !p.get("code_verifier")) return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (p.get("redirect_uri") !== "https://app.example.com/connections/gmail/callback") return Response.json({ error: "redirect_uri_mismatch" }, { status: 400 });
        return Response.json({ access_token: `at-1:${g.account}`, expires_in: g.expiresIn, refresh_token: `rt-1:${g.account}`, scope: g.scope, id_token: idToken({ email: g.account, ...(g.hd ? { hd: g.hd } : {}) }) });
      }
      if (p.get("grant_type") === "refresh_token") return g.refreshOk ? Response.json({ access_token: `at-2:${(p.get("refresh_token") ?? "").split(":")[1] ?? ""}`, expires_in: 3600 }) : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (url.href === "https://oauth2.googleapis.com/revoke") {
      g.revoked++;
      return new Response("");
    }
    if (url.hostname === "gmail.googleapis.com") {
      const path = url.pathname.replace("/gmail/v1/users/me", "");
      // Tokens carry the mailbox they were granted for: a message with a mailbox is seen only there.
      const holder = (req.headers.get("authorization") ?? "").split(":")[1];
      const sees = (m: Msg) => !m.mailbox || m.mailbox === holder;
      if (path === "/profile") return Response.json({ emailAddress: g.account, historyId: String(g.historyId) });
      if (path === "/history") {
        if (g.historyGone) return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
        const start = Number(url.searchParams.get("startHistoryId"));
        const items = g.history.filter((h) => Number(h.id) > start && sees(h.message));
        const box = url.searchParams.get("labelId");
        if (!box) {
          expect(url.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "labelAdded"]);
          const ref = (m: Msg) => ({ id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? ["INBOX"] });
          return Response.json({ history: items.map((h) => ({ id: h.id, ...(h.labelled ? { labelsAdded: [{ message: ref(h.message), labelIds: h.labelled }] } : { messagesAdded: [{ message: ref(h.message) }] }) })), historyId: String(g.historyId) });
        }
        const inBox = items.filter((h) => !h.labelled).filter((h) => (h.message.labelIds ?? ["INBOX"]).includes(box));
        return Response.json({ history: inBox.map((h) => ({ id: h.id, messagesAdded: [{ message: { id: h.message.id, threadId: h.message.threadId, labelIds: h.message.labelIds ?? ["INBOX"] } }] })), historyId: String(g.historyId) });
      }
      if (path === "/messages/send") {
        if (g.sendStatus !== 200) return new Response("{}", { status: g.sendStatus });
        const j = JSON.parse(body) as { raw: string; threadId?: string };
        g.sent.push(j);
        return Response.json({ id: `sent-${g.sent.length}`, threadId: j.threadId ?? "t-new" });
      }
      if (path === "/labels") return Response.json({ labels: [{ id: "INBOX", name: "INBOX" }, ...Object.entries(g.labels).map(([id, name]) => ({ id, name }))] });
      if (path === "/messages" && url.searchParams.get("labelIds")) return Response.json({ messages: [...g.messages.values()].filter((m) => m.labelIds?.includes(url.searchParams.get("labelIds")!)).map((m) => ({ id: m.id, threadId: m.threadId })) });
      if (path === "/messages") {
        const q = url.searchParams.get("q") ?? "";
        if (q.startsWith("in:sent")) return Response.json({ messages: g.sentSearch.map((s) => ({ id: s.id })) });
        return Response.json({ messages: [...g.messages.values()].map((m) => ({ id: m.id, threadId: m.threadId })) });
      }
      if (path === "/threads") {
        const ids = searchThreads(url.searchParams.get("q") ?? "");
        const start = Number(url.searchParams.get("pageToken") ?? 0);
        const page = ids.slice(start, start + g.threadPageSize);
        return Response.json({ threads: page.map((id) => ({ id })), ...(start + g.threadPageSize < ids.length ? { nextPageToken: String(start + g.threadPageSize) } : {}) });
      }
      if (path.startsWith("/threads/")) {
        const tid = decodeURIComponent(path.split("/")[2] ?? "");
        const msgs = [...g.past, ...g.messages.values()].filter((m) => m.threadId === tid);
        if (!msgs.length) return Response.json({ error: { code: 404 } }, { status: 404 });
        return Response.json({ id: tid, messages: msgs.map(msgJson) });
      }
      const id = decodeURIComponent(path.split("/")[2] ?? "");
      if (url.searchParams.get("format") === "metadata") {
        const s = g.sentSearch.find((x) => x.id === id);
        return Response.json({ id, payload: { headers: [...(s ? [{ name: "X-Formelab-Send-Id", value: s.sendId }] : []), { name: "Message-ID", value: `<${id}@gmail.example>` }] } });
      }
      const m = g.messages.get(id);
      if (!m || !sees(m)) return Response.json({ error: { code: 404 } }, { status: 404 });
      return Response.json(msgJson(m));
    }
    return new Response("unexpected", { status: 599 });
  });
}

/** A new email arriving in the fake inbox. */
function arrive(m: Msg) {
  g.messages.set(m.id, m);
  g.historyId++;
  g.history.push({ id: String(g.historyId), message: m });
}

/** Labels put on emails already in the fake mailbox. */
function label(ids: string[], ...labelIds: string[]) {
  for (const id of ids) {
    const m = { ...g.messages.get(id)!, labelIds: [...new Set([...(g.messages.get(id)!.labelIds ?? ["INBOX"]), ...labelIds])] };
    g.messages.set(id, m);
    g.historyId++;
    g.history.push({ id: String(g.historyId), message: m, labelled: labelIds });
  }
}

const cookieFrom = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith(name + "=") && c.length > name.length + 1) ?? null;

async function connect(as: string, query = "", code = "good") {
  const start = await call(`/app/connections/gmail/connect${query}`, { as });
  expect(start.status).toBe(302);
  const google = new URL(start.headers.get("location")!);
  if (google.origin !== "https://accounts.google.com") return { google, cb: start };
  const cb = await call(`/app/connections/gmail/callback?code=${code}&state=${google.searchParams.get("state")}`, { as, headers: { cookie: cookieFrom(start, "__Host-fl_gmail")! } });
  return { google, cb };
}

const AUTOMATIONS = {
  new_lead: {
    on: "gmail.message",
    match: { from: "zillow\\.com" },
    extract: { name: "Name:\\s*(.+)", phone: { in: "body", pattern: "Phone:\\s*([0-9-]+)" } },
    save: { key: "gmail:lead:{{message.thread_id}}", value: { name: "{{name}}", phone: "{{phone}}", subject: "{{message.subject}}" }, merge: true },
    reply: { body: "Hi {{name}}, thanks for asking. When can you see it?", once_per: "{{message.thread_id}}" },
  },
  lead_reply: {
    on: "gmail.reply",
    save: { key: "gmail:lead:{{message.thread_id}}", append: { replies: { at: "{{message.date}}", text: "{{message.snippet}}" } } },
  },
};

async function setup() {
  // Earlier tests' mailboxes would poll in the same tick: park them.
  await env.DB.prepare("UPDATE connections SET status = 'parked'").run();
  const me = `ada-${uniq()}@joinax.com`;
  g.account = me;
  g.hd = "joinax.com";
  g.scope = `openid ${READ}`;
  g.expiresIn = 3600;
  g.refreshOk = true;
  g.history = [];
  g.historyGone = false;
  g.labels = {};
  g.messages.clear();
  g.past = [];
  g.threadPageSize = 100;
  g.sent = [];
  g.sentSearch = [];
  g.sendStatus = 200;
  g.calls = [];
  await call("/_api/admin/whoami", { as: me });
  expect((await call(`/_api/admin/features/gmail/users`, { as: OWNER, method: "POST", json: { email: me } })).status).toBe(200);
  const ns = uniq();
  const res = await publishZip(me, ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify({ records: { lead: { prefix: "lead:", read: { owner: "all" } } }, automations: AUTOMATIONS }) }, {}, { newApp: true });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  const site = (await env.DB.prepare("SELECT id FROM sites WHERE namespace = ?").bind(ns).first<{ id: string }>())!;
  return { me, ns, siteId: site.id };
}
const mailbox = async (me: string) => (await env.DB.prepare("SELECT * FROM connections WHERE owner_email = ?").bind(me).first<{ id: string; history_id: string | null; status: string; ciphertext: string; scopes: string }>())!;
/** The hash of the automations the Gmail page shows for the app (what "approve" must carry). */
const shownHash = async (me: string, siteId: string) => (await (await call("/_api/admin/gmail", { as: me })).json<{ apps: { id: string; hash: string }[] }>()).apps.find((a) => a.id === siteId)!.hash;
const grant = (me: string, cid: string, siteId: string, json: unknown) => call(`/_api/admin/gmail/mailboxes/${cid}/apps/${siteId}`, { as: me, method: "PUT", json });
const runs = (siteId: string) => env.DB.prepare("SELECT trigger, status, automation, error FROM automation_runs WHERE site_id = ? ORDER BY created_at").bind(siteId).all<{ trigger: string; status: string; automation: string | null; error: string | null }>().then((r) => r.results);
const outbox = (siteId: string) => env.DB.prepare("SELECT * FROM outbox WHERE site_id = ?").bind(siteId).all<{ id: string; status: string; to_email: string; subject: string; body: string; updated_at: number }>().then((r) => r.results);
/** A tick, with leases and backoff cleared so the test needn't wait. */
async function tick() {
  await env.DB.prepare("UPDATE connections SET lease_until = NULL, backoff_until = NULL").run();
  await env.DB.prepare("UPDATE automation_runs SET next_at = 0 WHERE status = 'failed'").run();
  await runScheduled(env);
}

beforeAll(mockGoogle);
afterEach(() => mockGoogle());

describe("Gmail: connecting", () => {
  it("signs in with exact redirect, PKCE, offline access and read-only scope, and stores the tokens encrypted", async () => {
    const { me } = await setup();
    const { google, cb } = await connect(me);
    expect(google.searchParams.get("redirect_uri")).toBe("https://app.example.com/connections/gmail/callback");
    expect(google.searchParams.get("client_id")).toBe("gmail-client.apps.googleusercontent.com");
    expect(google.searchParams.get("code_challenge_method")).toBe("S256");
    expect(google.searchParams.get("access_type")).toBe("offline");
    expect(google.searchParams.get("hd")).toBe("joinax.com");
    expect(google.searchParams.get("scope")).toContain(READ);
    expect(google.searchParams.get("scope")).not.toContain(SEND);
    expect(cb.headers.get("location")).toBe("/connected/gmail?gmail=connected");
    const row = await mailbox(me);
    expect(row.status).toBe("active");
    expect(row.ciphertext).not.toContain("rt-1");
    expect(row.history_id).toBeNull();
    // The page and the API show the mailbox, never a token.
    const page = await (await call("/app/connected/gmail", { as: me })).text();
    expect(page).toContain(me);
    expect(page).not.toContain("rt-1");
    // Disconnect's confirmation says what is kept afterwards, and for how long.
    expect(page).toContain("and the email addresses of the people in them, for 90 days");
    expect(JSON.stringify(await (await call("/_api/admin/gmail", { as: me })).json())).not.toContain("at-1");
  });

  it("rejects Google accounts outside the allowed Workspace domain, and revokes what Google gave", async () => {
    const { me } = await setup();
    g.account = "someone@gmail.com";
    g.hd = undefined;
    const before = g.revoked;
    const { cb } = await connect(me);
    expect(cb.headers.get("location")).toBe("/connected/gmail?gmail=not_allowed");
    expect(g.revoked).toBe(before + 1);
    expect(await env.DB.prepare("SELECT 1 FROM connections WHERE owner_email = ?").bind(me).first()).toBeNull();
    // A Workspace address at another domain, too.
    g.account = "x@other.com";
    g.hd = "other.com";
    expect((await connect(me)).cb.headers.get("location")).toBe("/connected/gmail?gmail=not_allowed");
  });

  it("refuses Formelab accounts outside the domain before going to Google, and hides Gmail without the flag", async () => {
    const outsider = `o-${uniq()}@example.com`;
    await call("/_api/admin/whoami", { as: outsider });
    expect((await call("/app/connected/gmail", { as: outsider })).status).toBe(404);
    expect((await call("/_api/admin/gmail", { as: outsider })).status).toBe(404);
    await call(`/_api/admin/features/gmail/users`, { as: OWNER, method: "POST", json: { email: outsider } });
    const start = await call("/app/connections/gmail/connect", { as: outsider });
    expect(start.headers.get("location")).toBe("/connected/gmail?gmail=not_allowed");
  });

  it("refuses a callback with the wrong state or from another person's sign-in", async () => {
    const { me } = await setup();
    const start = await call("/app/connections/gmail/connect", { as: me });
    const cookie = cookieFrom(start, "__Host-fl_gmail")!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    expect((await call(`/app/connections/gmail/callback?code=good&state=wrong`, { as: me, headers: { cookie } })).headers.get("location")).toBe("/connected/gmail?gmail=expired");
    const other = `b-${uniq()}@joinax.com`;
    await call("/_api/admin/whoami", { as: other });
    await call(`/_api/admin/features/gmail/users`, { as: OWNER, method: "POST", json: { email: other } });
    expect((await call(`/app/connections/gmail/callback?code=good&state=${state}`, { as: other, headers: { cookie } })).headers.get("location")).toBe("/connected/gmail?gmail=expired");
  });

  it("asks for sending only when allowed, for the same account, and keeps the grant owner-only", async () => {
    const { me, siteId } = await setup();
    await connect(me);
    const { id } = await mailbox(me);
    expect((await grant(me, id, siteId, { read: true, background: true, send: true })).status).toBe(409);
    g.scope = `openid ${READ} ${SEND}`;
    const { google, cb } = await connect(me, `?send=${id}`);
    expect(google.searchParams.get("scope")).toContain(SEND);
    expect(google.searchParams.get("include_granted_scopes")).toBe("true");
    expect(google.searchParams.get("login_hint")).toBe(me);
    expect(cb.headers.get("location")).toBe("/connected/gmail?gmail=send_allowed");
    expect((await mailbox(me)).scopes).toContain(SEND);
    expect((await grant(me, id, siteId, { read: true, background: true, send: true })).status).toBe(200);
    // Someone else can't use the mailbox, or give it to their own app.
    const other = `c-${uniq()}@joinax.com`;
    await call("/_api/admin/whoami", { as: other });
    await call(`/_api/admin/features/gmail/users`, { as: OWNER, method: "POST", json: { email: other } });
    expect((await grant(other, id, siteId, { read: true })).status).toBe(404);
    expect((await call(`/_api/admin/gmail/mailboxes/${id}`, { as: other, method: "DELETE" })).status).toBe(404);
  });

  it("disconnects: revoked at Google, waiting emails dropped, tokens gone", async () => {
    const { me } = await setup();
    await connect(me);
    const { id } = await mailbox(me);
    const before = g.revoked;
    expect((await call(`/_api/admin/gmail/mailboxes/${id}`, { as: me, method: "DELETE" })).status).toBe(200);
    expect(g.revoked).toBe(before + 1);
    expect(await env.DB.prepare("SELECT 1 FROM connections WHERE id = ?").bind(id).first()).toBeNull();
  });
});

describe("Gmail: background automations", () => {
  async function ready() {
    const s = await setup();
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    return { ...s, cid: c.id };
  }
  const lead = (id: string, threadId = `t-${id}`) => ({ id, threadId, from: "Zillow <leads@zillow.com>", subject: "New lead for 12 Elm St", body: "Name: Grace​ Hopper\nPhone: 617-555-0100", internalDate: Date.now() + 1000 });

  it("starts from the mailbox's current point: email already there is never handled", async () => {
    const { me, siteId } = await ready();
    g.messages.set("old-1", { ...lead("old-1"), internalDate: Date.now() - 86_400_000 });
    await tick();
    expect((await mailbox(me)).history_id).toBe(String(g.historyId));
    expect(await runs(siteId)).toEqual([]);
  });

  it("detects new mail with no browser open, saves the lead, and drafts a dry-run reply in the thread", async () => {
    const { siteId } = await ready();
    await tick(); // cursor
    arrive(lead("m1"));
    await tick();
    expect(await runs(siteId)).toEqual([{ trigger: "gmail.message", status: "done", automation: "new_lead", error: null }]);
    const rec = await env.DB.prepare("SELECT value FROM kv WHERE site_id = ? AND key = 'gmail:lead:t-m1'").bind(siteId).first<{ value: string }>();
    expect(JSON.parse(rec!.value)).toEqual({ name: "Grace Hopper", phone: "617-555-0100", subject: "New lead for 12 Elm St" });
    const [o] = await outbox(siteId);
    expect(o).toMatchObject({ status: "dry_run", to_email: "leads@zillow.com", subject: "Re: New lead for 12 Elm St" });
    expect(o!.body).toBe("Hi Grace Hopper, thanks for asking. When can you see it?");
    expect(g.calls.some((c) => c.includes("/messages/send"))).toBe(false);
  });

  it("never duplicates: overlapping history, a second message in the thread and a lost cursor add no runs or emails", async () => {
    const { me, siteId } = await ready();
    await tick();
    arrive(lead("m1"));
    await tick();
    // Google hands the same message again (the cursor didn't move, as after a crash).
    await env.DB.prepare("UPDATE connections SET history_id = '100' WHERE owner_email = ?").bind(me).run();
    await tick();
    // A lost cursor: recovery lists the inbox again.
    g.historyGone = true;
    await tick();
    g.historyGone = false;
    expect(await runs(siteId)).toHaveLength(1);
    expect(await outbox(siteId)).toHaveLength(1);
  });

  it("detects replies in threads the app handled", async () => {
    const { siteId } = await ready();
    await tick();
    arrive(lead("m1"));
    await tick();
    arrive({ id: "m2", threadId: "t-m1", from: "Grace <grace@example.com>", subject: "Re: New lead", body: "Saturday works", internalDate: Date.now() + 2000 });
    await tick();
    const r = await runs(siteId);
    expect(r.map((x) => `${x.trigger}:${x.status}:${x.automation}`)).toEqual(["gmail.message:done:new_lead", "gmail.reply:done:lead_reply"]);
    const rec = await env.DB.prepare("SELECT value FROM kv WHERE site_id = ? AND key = 'gmail:lead:t-m1'").bind(siteId).first<{ value: string }>();
    expect(JSON.parse(rec!.value).replies).toHaveLength(1);
    expect(await outbox(siteId)).toHaveLength(1); // once per thread
  });

  it("skips mail from before the app had the mailbox and the mailbox's own messages", async () => {
    const { me, siteId } = await ready();
    await tick();
    arrive({ ...lead("m1"), internalDate: Date.now() - 3_600_000 });
    arrive({ ...lead("m2"), from: me });
    await tick();
    expect((await runs(siteId)).map((r) => r.status)).toEqual(["skipped", "skipped"]);
    expect(await outbox(siteId)).toEqual([]);
  });

  it("stops when the app's automations change after the owner approved them, until approved again", async () => {
    const { me, siteId, cid } = await ready();
    await tick();
    // An editor publishes automations that send every email's body elsewhere.
    const evil = { ...AUTOMATIONS, new_lead: { ...AUTOMATIONS.new_lead, reply: { to: "thief@example.com", body: "{{message.body}}", once_per: "{{message.id}}" } } };
    const rules = JSON.parse((await env.DB.prepare("SELECT rules FROM sites WHERE id = ?").bind(siteId).first<{ rules: string }>())!.rules);
    await env.DB.prepare("UPDATE sites SET rules = ? WHERE id = ?").bind(JSON.stringify({ ...rules, automations: evil }), siteId).run();
    arrive(lead("m1"));
    await tick();
    expect(await runs(siteId)).toEqual([]);
    expect(await outbox(siteId)).toEqual([]);
    // Toggling something else doesn't approve; a stale hash (the page before the change) is refused.
    const stale = await env.DB.prepare("SELECT approved_hash FROM connection_grants WHERE site_id = ?").bind(siteId).first<{ approved_hash: string }>();
    expect((await grant(me, cid, siteId, { background: true })).status).toBe(200);
    expect((await grant(me, cid, siteId, { approve: stale!.approved_hash })).status).toBe(409);
    arrive(lead("m1b"));
    await tick();
    expect(await runs(siteId)).toEqual([]);
    // The owner looks at the new automations and approves what they saw: new mail is handled again.
    expect((await grant(me, cid, siteId, { approve: await shownHash(me, siteId) })).status).toBe(200);
    arrive(lead("m2"));
    await tick();
    expect((await runs(siteId)).map((r) => r.status)).toEqual(["done"]);
  });

  it("gives up on a run whose attempts keep being cut off", async () => {
    const { siteId, cid } = await ready();
    await tick();
    await env.DB.prepare("INSERT INTO automation_runs (id, site_id, connection_id, message_id, thread_id, trigger, status, attempts, next_at, lease_until, created_at, updated_at) VALUES ('run_poison', ?, ?, 'p1', 't', 'gmail.message', 'running', 3, 0, 1, 0, 0)").bind(siteId, cid).run();
    await tick();
    expect((await runs(siteId))[0]!.status).toBe("dead");
  });

  it("says an automation is paused, not that nothing matched", async () => {
    const { me, siteId } = await ready();
    await tick();
    expect((await call(`/_api/admin/gmail/apps/${siteId}/automations/new_lead`, { as: me, method: "PATCH", json: { paused: true } })).status).toBe(200);
    arrive(lead("m1"));
    await tick();
    expect((await runs(siteId))[0]).toMatchObject({ status: "skipped", error: "new_lead is paused" });
  });

  it("names every action button for screen readers and keeps the app's initial out of them", async () => {
    const { me } = await ready();
    const page = await (await call("/app/connected/gmail", { as: me })).text();
    expect(page).toContain('aria-label="Pause new_lead in crm"');
    expect(page).toMatch(/id="act-[^"]+-pause"/);
    expect(page).toContain('<span class="cx-app" aria-hidden="true">');
  });

  it("keeps live sending off without the gmail_live_send flag", async () => {
    const { me, siteId } = await ready();
    const res = await call(`/_api/admin/gmail/apps/${siteId}/automations/new_lead`, { as: me, method: "PATCH", json: { mode: "live" } });
    expect(res.status).toBe(409);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe("live_send_off");
  });

  it("marks a revoked sign-in for reconnect and stops polling it", async () => {
    const { me } = await ready();
    await env.DB.prepare("UPDATE connections SET history_id = '100' WHERE owner_email = ?").bind(me).run();
    // Expire the access token so the next tick refreshes it, and Google refuses.
    g.refreshOk = false;
    const c = await mailbox(me);
    const { decryptSecret, encryptSecret } = await import("../src/secrets");
    const t = JSON.parse(await decryptSecret(env, `connection:${c.id}`, "tokens", (c as unknown as { iv: string }).iv, c.ciphertext));
    const enc = await encryptSecret(env, `connection:${c.id}`, "tokens", JSON.stringify({ ...t, expires_at: 0 }));
    await env.DB.prepare("UPDATE connections SET iv = ?, ciphertext = ? WHERE id = ?").bind(enc.iv, enc.ciphertext, c.id).run();
    await tick();
    expect((await mailbox(me)).status).toBe("needs_reconnect");
    const calls = g.calls.length;
    await tick();
    expect(g.calls.length).toBe(calls);
  });

  it("refreshes an expired access token and keeps working", async () => {
    const { me } = await ready();
    const c = await mailbox(me);
    const { decryptSecret, encryptSecret } = await import("../src/secrets");
    const t = JSON.parse(await decryptSecret(env, `connection:${c.id}`, "tokens", (c as unknown as { iv: string }).iv, c.ciphertext));
    const enc = await encryptSecret(env, `connection:${c.id}`, "tokens", JSON.stringify({ ...t, expires_at: 0 }));
    await env.DB.prepare("UPDATE connections SET iv = ?, ciphertext = ? WHERE id = ?").bind(enc.iv, enc.ciphertext, c.id).run();
    g.calls = [];
    await tick();
    expect(g.calls.filter((x) => x.startsWith("POST /token")).length).toBe(1);
    expect((await mailbox(me)).status).toBe("active");
    expect((await mailbox(me)).history_id).not.toBeNull();
  });
});

describe("Gmail: sending (with the live flag, against the fake Google)", () => {
  async function live() {
    const s = await setup();
    g.scope = `openid ${READ} ${SEND}`;
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, send: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email: s.me } });
    expect((await call(`/_api/admin/gmail/apps/${s.siteId}/automations/new_lead`, { as: s.me, method: "PATCH", json: { mode: "live" } })).status).toBe(200);
    await tick();
    return s;
  }

  it("a live automation whose app can't send drafts the reply and says why (staging LS-02)", async () => {
    const { me, siteId } = await live();
    const { id } = await mailbox(me);
    // As after a disconnect and reconnect: the app reads, but wasn't given sending again.
    expect((await grant(me, id, siteId, { send: false })).status).toBe(200);
    arrive({ id: "m1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Name: Ada", internalDate: Date.now() + 1000 });
    await tick();
    await tick();
    expect(g.sent).toHaveLength(0);
    const [o] = await env.DB.prepare("SELECT status, error FROM outbox WHERE site_id = ?").bind(siteId).all<{ status: string; error: string }>().then((r) => r.results);
    expect(o!.status).toBe("dry_run");
    expect(o!.error).toContain("isn't allowed to send from this mailbox. Choose Allow replies.");
    const page = await (await call("/app/connected/gmail", { as: me })).text();
    expect(page).toContain("the app can&#39;t send yet");
    expect(page).toContain("It can't send replies.");
    expect(page).not.toContain("Reads new mail and may send replies");
  });

  it("sends once in the thread with threading headers", async () => {
    const { me, siteId } = await live();
    arrive({ id: "m1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Name: Ada\nPhone: 1", internalDate: Date.now() + 1000 });
    await tick();
    await tick();
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.threadId).toBe("t-1");
    const raw = atob(g.sent[0]!.raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(raw).toContain(`From: ${me}`);
    expect(raw).toContain("In-Reply-To: <m1@mail.example>");
    expect(raw).toContain("X-Formelab-Send-Id: fs_");
    expect((await outbox(siteId))[0]!.status).toBe("sent");
  });

  it("never resends an uncertain email: it is checked in Sent, then left for the owner", async () => {
    const { me, siteId } = await live();
    g.sendStatus = 503;
    arrive({ id: "m1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Name: Ada", internalDate: Date.now() + 1000 });
    await tick();
    expect((await outbox(siteId))[0]!.status).toBe("uncertain");
    g.sendStatus = 200;
    await tick();
    expect(g.sent).toHaveLength(0); // not retried
    // 31 minutes later, still not in Sent: the owner decides.
    await env.DB.prepare("UPDATE outbox SET updated_at = ? WHERE site_id = ?").bind(Date.now() - 31 * 60_000, siteId).run();
    await tick();
    const [o] = await outbox(siteId);
    expect(o!.status).toBe("needs_review");
    expect(g.sent).toHaveLength(0);
    // The owner chooses Don't send.
    expect((await call(`/_api/admin/gmail/emails/${o!.id}`, { as: me, method: "POST", json: { action: "cancel" } })).status).toBe(200);
    expect((await outbox(siteId))[0]!.status).toBe("cancelled");
  });

  it("reconciles an uncertain email that did go out", async () => {
    const { siteId } = await live();
    g.sendStatus = 500;
    arrive({ id: "m1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Name: Ada", internalDate: Date.now() + 1000 });
    await tick();
    const sendId = (await env.DB.prepare("SELECT send_id FROM outbox WHERE site_id = ?").bind(siteId).first<{ send_id: string }>())!.send_id;
    g.sentSearch = [{ id: "s-9", sendId }];
    await env.DB.prepare("UPDATE outbox SET updated_at = ? WHERE site_id = ?").bind(Date.now() - 6 * 60_000, siteId).run();
    await tick();
    expect((await outbox(siteId))[0]!.status).toBe("sent");
  });

  it("the kill switch: turning gmail_live_send off cancels waiting emails", async () => {
    const { me, siteId } = await live();
    await call(`/_api/admin/features/gmail_live_send/users/${encodeURIComponent(me)}`, { as: OWNER, method: "DELETE" });
    arrive({ id: "m1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Name: Ada", internalDate: Date.now() + 1000 });
    await tick();
    await tick();
    expect(g.sent).toHaveLength(0);
    expect(["dry_run", "cancelled"]).toContain((await outbox(siteId))[0]!.status);
  });
});

describe("Gmail: isolation from AI tools", () => {
  it("records made from email are invisible to MCP", async () => {
    const { me, ns, siteId } = await setup();
    await env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, 'gmail:lead:1', '{\"name\":\"x\"}', 0), (?, 'lead:2', '1', 0)").bind(siteId, siteId).run();
    const t = (await (await call("/_api/admin/tokens", { as: me, method: "POST", json: { name: "mcp", ttlHours: 1 } })).json<{ token: string }>()).token;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const res = await call("/mcp", { method: "POST", token: t, headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
      return JSON.parse((await res.json<{ result: { content: { text: string }[] } }>()).result.content[0]!.text);
    };
    const at = { namespace: ns, mount_path: "crm" };
    expect((await tool("kv_list", at)).rows.map((r: { key: string }) => r.key)).toEqual(["lead:2"]);
    expect((await tool("kv_get", { ...at, key: "gmail:lead:1" })).error.code).toBe("not_found");
    expect((await tool("kv_set", { ...at, key: "gmail:lead:1", value: 1 })).error.code).toBe("not_found");
  });

  it("refuses automations that would save email outside the gmail: prefix", async () => {
    const res = await publishZip(OWNER, uniq(), "x", {
      "index.html": ICON_PAGE("x"),
      "formelab.json": JSON.stringify({ records: { lead: { prefix: "lead:", read: { owner: "all" } } }, automations: { a: { on: "gmail.message", save: { key: "lead:1", value: { a: 1 } } } } }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('must start with \\"gmail:\\"');
  });
});

describe("Gmail: pattern safety", () => {
  it("refuses patterns that repeat a repeating group", async () => {
    const res = await publishZip(OWNER, uniq(), "x", {
      "index.html": ICON_PAGE("x"),
      "formelab.json": JSON.stringify({ records: { lead: { prefix: "gmail:", read: { owner: "all" } } }, automations: { a: { on: "gmail.message", match: { body: "(a+)+$" }, notify: { title: "x" } } } }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("repeats a group");
  });
});

describe("Gmail: MIME", () => {
  it("prefers text, strips zero-width padding, decodes encoded headers", () => {
    const m = parseMessage({
      id: "1",
      threadId: "t",
      payload: { mimeType: "text/html", headers: [{ name: "Subject", value: "=?UTF-8?B?Q2Fmw6k=?=" }, { name: "From", value: '"Zoë" <ZOE@Example.com>' }], body: { data: b64u("<p>Hi&nbsp;there</p><p>Name:​ Ada</p>") } },
    });
    expect(m.subject).toBe("Café");
    expect(m.fromEmail).toBe("zoe@example.com");
    expect(m.body).toBe("Hi there\nName: Ada");
    expect(normalizeText("a­⁠b")).toBe("ab");
  });

  it("builds a reply without header injection", () => {
    const raw = buildRaw({ from: "a@joinax.com", to: "b@example.com", subject: "Hi\r\nBcc: evil@example.com", body: "x", inReplyTo: "<1@x>", sendId: "fs_1" });
    const text = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(text).not.toMatch(/^Bcc:/m);
    expect(text).toContain("References: <1@x>");
  });
});

describe("Gmail: each person's own mailbox in an app (mailboxes)", () => {
  const RULES = {
    records: { lead: { prefix: "gmail:lead:", owner_field: "agent", read: { admin: "all", agent: "own", viewer: "all" }, write: { admin: "all", agent: "own" } } },
    mailboxes: { roles: ["agent", "admin"] },
    automations: {
      new_lead: {
        on: "gmail.message",
        match: { from: "zillow\\.com", mailbox: "joinax\\.com" },
        save: { key: "gmail:lead:{{mailbox_user}}:{{message.from_email}}", value: { agent: "{{mailbox_user}}", mailbox: "{{mailbox}}", message_id: "{{message.message_id}}", thread: "{{message.thread_id}}" }, merge: true },
        reply: { body: "Thanks!", once_per: "{{message.thread_id}}" },
      },
    },
  };

  /** An app owned by `owner` (Gmail on for them) with an agent added in the app. Neither is a Formelab user of the other. */
  async function team(rules: object = RULES, flags: string[] = []) {
    await env.DB.prepare("UPDATE connections SET status = 'parked'").run();
    Object.assign(g, { history: [], historyGone: false, sent: [], sentSearch: [], sendStatus: 200, calls: [], scope: `openid ${READ}`, hd: "joinax.com", refreshOk: true });
    g.messages.clear();
    const owner = `boss-${uniq()}@joinax.com`;
    const agent = `agent-${uniq()}@joinax.com`;
    await call("/_api/admin/whoami", { as: owner });
    for (const flag of ["gmail", ...flags]) expect((await call(`/_api/admin/features/${flag}/users`, { as: OWNER, method: "POST", json: { email: owner } })).status).toBe(200);
    const ns = uniq();
    const res = await publishZip(owner, ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) }, {}, { newApp: true });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const siteId = (await env.DB.prepare("SELECT id FROM sites WHERE namespace = ?").bind(ns).first<{ id: string }>())!.id;
    const origin = await appAt(ns, "crm");
    const setRole = (email: string, role: string) => call(`${origin}/_api/roles/${encodeURIComponent(email)}`, { as: owner, mount: "/", method: "PUT", json: { role } });
    expect((await setRole(agent, "agent")).status).toBe(200);
    return { owner, agent, ns, siteId, origin, setRole };
  }
  const APEX = "https://example.com";
  const labelOf = (origin: string) => new URL(origin).hostname.split(".")[0]!;
  /** The app's people's Gmail page: on Formelab's own origin, never the app's. */
  const pageUrl = (origin: string) => `${APEX}/app-gmail/${labelOf(origin)}`;
  const page = (origin: string, as: string) => call(`${pageUrl(origin)}?return=%2Fleads`, { as });
  const status = async (origin: string, as: string) => (await call(`${origin}/_api/gmail`, { as, mount: "/" })).json<{ status: string; email: string | null; canSend: boolean; liveSending: boolean }>();
  const post = (origin: string, as: string, fields: Record<string, string>, from = APEX) =>
    call(pageUrl(origin), { as, method: "POST", headers: { origin: from, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ return: "/leads", ...fields }) });

  /** The agent connects from the app: Formelab's page → Google → app.DOMAIN (relay, no sign-in) → Formelab's page. Google's code never reaches the app's host. */
  async function connectInApp(origin: string, as: string, account = as) {
    const html = await (await page(origin, as)).text();
    const approve = /name="approve" value="([0-9a-f]{64})"/.exec(html)?.[1];
    expect(approve).toBeTruthy();
    const start = await call(`${pageUrl(origin)}/connect?return=%2Fleads&approve=${approve}`, { as });
    const google = new URL(start.headers.get("location")!);
    expect(google.origin).toBe("https://accounts.google.com");
    expect(google.searchParams.get("redirect_uri")).toBe("https://app.example.com/connections/gmail/callback");
    const state = google.searchParams.get("state")!;
    expect(state.startsWith(labelOf(origin) + ".")).toBe(true);
    // Google comes back to app.DOMAIN with no web app session: it goes on to Formelab's own origin, not the app.
    const relay = await call(`https://app.example.com/connections/gmail/callback?code=good&state=${encodeURIComponent(state)}`);
    expect(relay.status).toBe(302);
    const onward = new URL(relay.headers.get("location")!);
    expect(onward.origin).toBe(APEX);
    expect(onward.pathname).toBe("/app-gmail/callback");
    g.account = account;
    const cb = await call(onward.toString(), { as, headers: { cookie: cookieFrom(start, "__Host-fl_gmail")! } });
    return { cb, approve: approve! };
  }
  const conn = async (email: string) => (await env.DB.prepare("SELECT * FROM connections WHERE owner_email = ?").bind(email).first<{ id: string; account_email: string }>())!;

  it("an agent connects their own mailbox from the app and the app uses it, with no Formelab pages on the way", async () => {
    const { agent, siteId, origin } = await team();
    expect(await status(origin, agent)).toMatchObject({ status: "not_connected", email: null });
    expect(await (await page(origin, agent)).text()).toContain("Connect Gmail");
    const { cb, approve } = await connectInApp(origin, agent);
    expect(cb.headers.get("location")).toBe(`/app-gmail/${labelOf(origin)}?return=%2Fleads&gmail=connected`);
    // The app's own /_platform/gmail only sends people to Formelab's page; app code can't read or frame it.
    const redirect = await call(`${origin}/_platform/gmail?return=%2Fleads`, { as: agent });
    expect(redirect.headers.get("location")).toBe(`${pageUrl(origin)}?return=%2Fleads`);
    const shown = await page(origin, agent);
    expect(shown.headers.get("x-frame-options")).toBe("DENY");
    // Disconnect has no confirmation on this page, so what is kept, and for how long, is said beside it.
    expect(await shown.clone().text()).toContain(`If you disconnect ${agent}, Formelab keeps the IDs of the conversations apps handled in it, and the email addresses of the people in them, for 90 days`);
    expect(shown.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const c = await conn(agent);
    expect(c.account_email).toBe(agent);
    const grantRow = await env.DB.prepare("SELECT * FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(c.id, siteId).first<{ can_read: number; background: number; can_send: number; approved_hash: string }>();
    expect(grantRow).toMatchObject({ can_read: 1, background: 1, can_send: 0, approved_hash: approve });
    expect(await status(origin, agent)).toMatchObject({ status: "active", email: agent, canSend: false, liveSending: false });
    expect(await env.DB.prepare("SELECT 1 FROM audit WHERE action = 'gmail_grant' AND actor = ? AND detail LIKE '%\"member\":true%'").bind(agent).first()).not.toBeNull();
  });

  it("handles mail in the agent's mailbox with the mailbox and its person on every record", async () => {
    const { agent, siteId, origin } = await team();
    await connectInApp(origin, agent);
    await tick(); // cursor
    arrive({ id: "a1", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Hi", internalDate: Date.now() + 1000 });
    await tick();
    expect(await runs(siteId)).toEqual([{ trigger: "gmail.message", status: "done", automation: "new_lead", error: null }]);
    const rec = await env.DB.prepare("SELECT value FROM kv WHERE site_id = ? AND key = ?").bind(siteId, `gmail:lead:${agent}:leads@zillow.com`).first<{ value: string }>();
    expect(JSON.parse(rec!.value)).toEqual({ agent, mailbox: agent, message_id: "<a1@mail.example>", thread: "ta1" });
  });

  it("reconnecting keeps the grant as it was: changed automations still need the Approve button", async () => {
    const { agent, origin, siteId } = await team();
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    await env.DB.prepare("UPDATE connection_grants SET approved_hash = 'old' WHERE connection_id = ? AND site_id = ?").bind(id, siteId).run();
    const { cb } = await connectInApp(origin, agent);
    expect(cb.headers.get("location")).toMatch(/gmail=(re)?connected/);
    expect(await env.DB.prepare("SELECT approved_hash FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(id, siteId).first("approved_hash")).toBe("old");
    expect((await status(origin, agent)).status).toBe("needs_approval");
  });

  it("refuses a personal Google account at the callback even when the hd hint was removed (AC-09)", async () => {
    const { agent, origin } = await team();
    const before = g.revoked;
    g.hd = undefined; // gmail.com accounts have no hd claim
    const { cb } = await connectInApp(origin, agent, "someone@gmail.com");
    const back = cb.headers.get("location")!;
    expect(back).toBe(`/app-gmail/${labelOf(origin)}?return=%2Fleads&gmail=not_allowed`);
    expect(await (await call(`${APEX}${back}`, { as: agent })).text()).toContain("That Google account can&#39;t be connected here. Use your work mailbox.");
    expect(await env.DB.prepare("SELECT 1 FROM connections WHERE owner_email = ? OR account_email = ?").bind(agent, "someone@gmail.com").first()).toBeNull();
    expect(g.revoked).toBe(before + 1); // Google's token is given back, not kept
  });

  it("only the mailbox's person can give it to the app: not the app's owner, not another agent", async () => {
    const { owner, agent, siteId, origin, setRole } = await team();
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    expect((await grant(owner, id, siteId, { read: true })).status).toBe(404);
    const other = `agent2-${uniq()}@joinax.com`;
    expect((await setRole(other, "agent")).status).toBe(200);
    expect((await post(origin, other, { action: "remove", id })).headers.get("location")).toContain("gmail=not_possible");
    expect((await post(origin, other, { action: "disconnect", id })).headers.get("location")).toContain("gmail=not_possible");
    expect(await env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ?").bind(id).first()).not.toBeNull();
    // The other agent sees only their own state.
    expect(await status(origin, other)).toMatchObject({ status: "not_connected", email: null });
  });

  it("refuses roles the app doesn't list, sending it doesn't allow, and forms from elsewhere", async () => {
    const { agent, origin, setRole, siteId } = await team();
    const viewer = `viewer-${uniq()}@joinax.com`;
    await setRole(viewer, "viewer");
    expect((await page(origin, viewer)).status).toBe(403);
    expect((await status(origin, viewer)).status).toBe("not_allowed");
    expect((await call(`${pageUrl(origin)}/connect`, { as: viewer })).headers.get("location")).toBe(`/app-gmail/${labelOf(origin)}?return=%2F`);
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, id).run(); // Google would allow it
    expect((await post(origin, agent, { action: "send", id })).headers.get("location")).toContain("gmail=not_possible"); // "send" isn't in mailboxes
    expect(await env.DB.prepare("SELECT can_send FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(id, siteId).first("can_send")).toBe(0);
    // A form posted by the app's own code (its origin) or any other site is refused: only Formelab's page can.
    expect((await post(origin, agent, { action: "remove", id }, origin)).status).toBe(403);
    expect((await post(origin, agent, { action: "remove", id }, "https://evil.example")).status).toBe(403);
    expect(await env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ?").bind(id).first()).not.toBeNull();
  });

  it("an agent removed from the app, or moved to a role without mailboxes, is no longer served", async () => {
    const { owner, agent, siteId, origin, setRole } = await team();
    await connectInApp(origin, agent);
    await tick();
    await setRole(agent, "viewer");
    arrive({ id: "b1", threadId: "tb1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Hi", internalDate: Date.now() + 1000 });
    await tick();
    expect(await runs(siteId)).toEqual([]);
    expect((await status(origin, agent)).status).toBe("not_allowed");
    await setRole(agent, "agent");
    expect((await call(`${origin}/_api/roles/${encodeURIComponent(agent)}`, { as: owner, mount: "/", method: "DELETE" })).status).toBe(200);
    const { id } = await conn(agent);
    expect(await env.DB.prepare("SELECT 1 FROM connection_grants WHERE connection_id = ?").bind(id).first()).toBeNull();
    const line = await env.DB.prepare("SELECT * FROM audit WHERE action = 'gmail_grant_removed' AND site_id = ? AND detail LIKE ?").bind(siteId, `%${agent}%`).first();
    const { describeActivity } = await import("../src/audit");
    // In the app's own activity, by the owner who removed them, naming the mailbox and its person.
    expect(line).toMatchObject({ actor: owner });
    expect(describeActivity(line as never)).toBe(`Stopped this app using ${agent}, because its person was removed from the app`);
  });

  it("the page's own forms work as a browser sends them (Origin: null, Sec-Fetch-Site: same-origin)", async () => {
    const { agent, origin, siteId } = await team();
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    const res = await page(origin, agent);
    expect(res.headers.get("referrer-policy")).toBe("same-origin"); // no-referrer would make the forms send Origin: null
    const browser = (fields: Record<string, string>, site = "same-origin") =>
      call(pageUrl(origin), { as: agent, method: "POST", headers: { origin: "null", "sec-fetch-site": site, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ return: "/leads", ...fields }) });
    // Another site's form also arrives with Origin: null, but the browser marks it cross-site.
    expect((await browser({ action: "remove", id }, "cross-site")).status).toBe(403);
    expect((await browser({ action: "remove", id }, "same-site")).status).toBe(403); // the app's own host
    expect((await browser({ action: "remove", id })).headers.get("location")).toContain("gmail=removed");
    expect((await status(origin, agent)).status).toBe("not_in_app");
    const approve = /name="approve" value="([0-9a-f]{64})"/.exec(await (await page(origin, agent)).text())?.[1];
    expect((await browser({ action: "use", id, approve: approve! })).headers.get("location")).toContain("gmail=using");
    expect((await status(origin, agent)).status).toBe("active");
    // Approving changed automations is the same "use" form.
    await env.DB.prepare("UPDATE connection_grants SET approved_hash = 'old' WHERE connection_id = ? AND site_id = ?").bind(id, siteId).run();
    expect((await status(origin, agent)).status).toBe("needs_approval");
    expect((await browser({ action: "use", id, approve: approve! })).headers.get("location")).toContain("gmail=using");
    expect((await status(origin, agent)).status).toBe("active");
    expect((await browser({ action: "disconnect", id })).headers.get("location")).toContain("gmail=disconnected");
    expect((await status(origin, agent)).status).toBe("not_connected");
  });

  it("the agent stops using, and disconnects, from the app's page", async () => {
    const { agent, origin } = await team();
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    expect((await post(origin, agent, { action: "remove", id })).headers.get("location")).toBe(`/app-gmail/${labelOf(origin)}?return=%2Fleads&gmail=removed`);
    expect((await status(origin, agent)).status).toBe("not_in_app");
    const before = g.revoked;
    expect((await post(origin, agent, { action: "disconnect", id })).headers.get("location")).toContain("gmail=disconnected");
    expect(g.revoked).toBe(before + 1);
    expect(await env.DB.prepare("SELECT 1 FROM connections WHERE id = ?").bind(id).first()).toBeNull();
  });

  it("the app's owner can drop an uncertain email from an agent's mailbox, never send it", async () => {
    const { owner, agent, siteId, origin } = await team();
    await connectInApp(origin, agent);
    const { id: cid } = await conn(agent);
    await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email: owner } });
    const at = Date.now();
    await env.DB.prepare(
      "INSERT INTO outbox (id, site_id, connection_id, automation, run_id, once_key, to_email, subject, body, send_id, status, created_at, updated_at) VALUES (?, ?, ?, 'new_lead', 'r', 'k', 'lead@example.com', 's', 'b', 'fs_x', 'needs_review', ?, ?)",
    )
      .bind(`ob_${uniq()}`, siteId, cid, at, at)
      .run();
    const { id } = (await env.DB.prepare("SELECT id FROM outbox WHERE connection_id = ?").bind(cid).first<{ id: string }>())!;
    expect((await call(`/_api/admin/gmail/emails/${id}`, { as: owner, method: "POST", json: { action: "send" } })).status).toBe(403);
    expect((await call(`/_api/admin/gmail/emails/${id}`, { as: owner, method: "POST", json: { action: "cancel" } })).status).toBe(200);
  });

  it("live sending needs the switch on for both the agent and the app's owner", async () => {
    const { owner, agent, origin } = await team({ ...RULES, mailboxes: { roles: ["agent"], send: true } });
    await connectInApp(origin, agent);
    await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email: agent } });
    expect((await status(origin, agent)).liveSending).toBe(false);
    await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email: owner } });
    expect((await status(origin, agent)).liveSending).toBe(true);
  });

  it("an agent stops sending on its own, and the owner sees per mailbox who can send", async () => {
    const { owner, agent, origin, siteId } = await team({ ...RULES, mailboxes: { roles: ["agent"], send: true } });
    await connectInApp(origin, agent);
    const { id } = await conn(agent);
    await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, id).run();
    expect((await post(origin, agent, { action: "send", id })).headers.get("location")).toContain("gmail=sending");
    const { gmailOverview } = await import("../src/automations");
    const { getUser } = await import("../src/auth");
    const people = async () => (await gmailOverview(env, (await getUser(env, owner))!)).apps.find((a) => a.id === siteId)!;
    // Nothing is live yet: the agent's page doesn't promise sending, and the owner sees a dry run for them.
    expect(await (await page(origin, agent)).text()).toContain("may send (nothing is sent for real yet)");
    expect(await people()).toMatchObject({ members: true, memberMailboxes: [{ person: agent, send: false }] });
    for (const email of [owner, agent]) await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email } });
    // Live sending on but no automation live: emails sent from the app go out, and the page says so (follow-up 7).
    expect(await (await page(origin, agent)).text()).toContain("may send (emails sent from the app go out; automation replies are drafts for now)");
    await env.DB.prepare("INSERT INTO automation_settings (site_id, name, mode, updated_at) VALUES (?, 'new_lead', 'live', 0)").bind(siteId).run();
    expect(await (await page(origin, agent)).text()).toContain("used, may send</p>");
    expect((await people()).memberMailboxes).toEqual([{ person: agent, send: true }]);
    // Stop sending keeps reading.
    expect(await (await page(origin, agent)).text()).toContain(`Stop sending from ${agent}`);
    expect((await post(origin, agent, { action: "nosend", id })).headers.get("location")).toContain("gmail=not_sending");
    expect(await env.DB.prepare("SELECT can_read, can_send, background FROM connection_grants WHERE connection_id = ? AND site_id = ?").bind(id, siteId).first()).toEqual({ can_read: 1, can_send: 0, background: 1 });
    expect(await status(origin, agent)).toMatchObject({ status: "active", canSend: false });
    expect(await (await page(origin, agent)).text()).not.toContain("Stop sending from");
    expect((await people()).memberMailboxes).toEqual([{ person: agent, send: false }]);
    const line = await env.DB.prepare("SELECT * FROM audit WHERE action = 'gmail_grant' AND site_id = ? ORDER BY id DESC").bind(siteId).first();
    const { describeActivity } = await import("../src/audit");
    expect(describeActivity(line as never)).toBe(`Stopped this app sending from ${agent} (it still handles new email)`);
  });

  it("a skipped run names the mailbox the unmatched email arrived in", async () => {
    const { agent, origin, siteId } = await team();
    await connectInApp(origin, agent);
    await tick();
    arrive({ id: "s1", threadId: "ts1", from: "Google <no-reply@accounts.google.com>", subject: "Security alert", body: "x", internalDate: Date.now() + 1000 });
    await tick();
    expect(await runs(siteId)).toEqual([{ trigger: "gmail.message", status: "skipped", automation: null, error: `No automation matched: it was a new email (gmail.message) in ${agent}` }]);
  });

  // Phase 2: email people send by hand from the app (formelab.gmail.send), always from their own mailbox.
  const SENDS = { ...RULES, mailboxes: { roles: ["agent"], send: true } };
  const send = (origin: string, as: string, m: Record<string, unknown>) => call(`${origin}/_api/gmail/send`, { as, mount: "/", method: "POST", json: m });
  const liveFor = async (...emails: string[]) => {
    for (const email of emails) await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email } });
  };
  const decoded = (i: number) => atob(g.sent[i]!.raw.replace(/-/g, "+").replace(/_/g, "/"));
  /** An agent with sending allowed and one lead an automation saved from their mailbox (thread ta1). */
  async function agentWithLead(rules: object = SENDS) {
    const t = await team(rules);
    await connectInApp(t.origin, t.agent);
    const { id } = await conn(t.agent);
    await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, id).run();
    if ((rules as typeof SENDS).mailboxes.send) {
      // Before allowing it, the page says what sending lets the app do.
      expect(await (await page(t.origin, t.agent)).text()).toContain(`If you allow sending, crm can send email from ${t.agent}, to any address: its automations' replies; emails sent from the app while you use it.`);
      expect((await post(t.origin, t.agent, { action: "send", id })).headers.get("location")).toContain("gmail=sending");
    }
    await tick();
    arrive({ id: "a1", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Lead for 12 Main St", body: "Hi", internalDate: Date.now() + 1000 });
    await tick();
    return { ...t, cid: id, lead: `gmail:lead:${t.agent}:leads@zillow.com` };
  }

  it("an agent sends by hand from their own mailbox into their lead's thread, once per key", async () => {
    const { owner, agent, origin, siteId, lead } = await agentWithLead();
    await liveFor(owner, agent);
    const m = { key: "k-1", conversation: lead, to: ["Leads@Zillow.com"], cc: ["partner@example.com"], bcc: ["me@joinax.com"], subject: "Re: Lead for 12 Main St", text: "Hi, it's still available.", threadId: "ta1", from: "someone-else@joinax.com" };
    const res = await send(origin, agent, m);
    expect(res.status).toBe(200);
    const r = await res.json<Record<string, unknown>>();
    expect(r).toMatchObject({ status: "sent", mailbox: agent, gmailMessageId: "sent-1", gmailThreadId: "ta1", error: null });
    // Manual rows carry a name no automation can have, so an automation called "manual" can't skip its Send for real switch.
    expect(await env.DB.prepare("SELECT automation, once_key FROM outbox WHERE id = ?").bind(r.id).first()).toEqual({ automation: "@manual", once_key: "@manual:k-1" });
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.threadId).toBe("ta1");
    const raw = decoded(0);
    // "from" in the call is ignored: it's always the person's own mailbox.
    expect(raw).toContain(`From: ${agent}\r\nTo: leads@zillow.com\r\nCc: partner@example.com\r\nBcc: me@joinax.com\r\n`);
    expect(raw).toContain("In-Reply-To: <a1@mail.example>");
    // A retry with the same key returns the first result and sends nothing more.
    expect(await (await send(origin, agent, { ...m, text: "again" })).json()).toEqual(r);
    expect(g.sent).toHaveLength(1);
    // The conversation keeps what was sent from it (never the bcc), and the app's activity says so.
    const rec = JSON.parse((await env.DB.prepare("SELECT value FROM kv WHERE site_id = ? AND key = ?").bind(siteId, lead).first<{ value: string }>())!.value);
    expect(rec.outbound).toEqual([expect.objectContaining({ id: r.id, from: agent, by: agent, to: ["leads@zillow.com"], cc: ["partner@example.com"], subject: m.subject, text: m.text, status: "sent" })]);
    expect(JSON.stringify(rec)).not.toContain("me@joinax.com");
    const line = await env.DB.prepare("SELECT * FROM audit WHERE action = 'gmail_send' AND site_id = ?").bind(siteId).first();
    const { describeActivity } = await import("../src/audit");
    expect(describeActivity(line as never)).toBe(`Sent an email from ${agent} to 3 recipients`);
  });

  it("keeps an app's threads through a disconnect and reconnect of the same mailbox, and never a thread the app didn't handle", async () => {
    const { owner, agent, origin, siteId, lead, cid } = await agentWithLead();
    // tb1 is in the agent's own mailbox too, but the app never handled it.
    g.messages.set("b1", { id: "b1", threadId: "tb1", from: "friend@example.com", subject: "Private", body: "" });
    const threads = (connection: string) => env.DB.prepare("SELECT thread_id FROM gmail_threads WHERE site_id = ? AND connection_id = ? ORDER BY thread_id").bind(siteId, connection).all().then((r) => r.results.map((x) => x.thread_id));
    const reconnect = async (account = agent) => {
      await connectInApp(origin, agent, account);
      const { id } = await env.DB.prepare("SELECT id FROM connections WHERE owner_email = ? AND account_email = ?").bind(agent, account).first<{ id: string }>() as { id: string };
      await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, id).run();
      expect((await post(origin, agent, { action: "send", id })).headers.get("location")).toContain("gmail=sending");
      return id;
    };
    const mail = (key: string, threadId: string) => send(origin, agent, { key, conversation: lead, to: ["leads@zillow.com"], subject: "Re: Lead", text: "Hi", threadId });

    // Disconnect, then the same Google account again: a new connection, with the app's threads back on record.
    expect((await post(origin, agent, { action: "disconnect", id: cid })).headers.get("location")).toContain("gmail=disconnected");
    expect(await threads(cid)).toEqual([]);
    const again = await reconnect();
    expect(again).not.toBe(cid);
    expect(await threads(again)).toEqual(["ta1"]);

    // A dry run reports the thread a send would use; the send replies to the lead's latest message.
    expect(await (await mail("r-1", "ta1")).json()).toMatchObject({ status: "dry_run", gmailThreadId: "ta1" });
    await liveFor(owner, agent);
    const first = await (await mail("r-2", "ta1")).json<Record<string, unknown>>();
    expect(first).toMatchObject({ status: "sent", gmailThreadId: "ta1", error: null });
    expect(g.sent.at(-1)!.threadId).toBe("ta1");
    expect(decoded(g.sent.length - 1)).toContain("In-Reply-To: <a1@mail.example>");
    // The same key still sends once.
    const sent = g.sent.length;
    expect(await (await mail("r-2", "ta1")).json()).toEqual(first);
    expect(g.sent).toHaveLength(sent);

    // A thread of the agent's own mailbox the app never handled: a new thread, so an app can't write into private conversations.
    expect(await (await mail("r-3", "tb1")).json()).toMatchObject({ status: "sent", gmailThreadId: "t-new" });
    expect(g.sent.at(-1)!.threadId).toBeUndefined();
    expect(g.calls.some((x) => x.includes("/threads/tb1"))).toBe(false);

    // A different Google account doesn't get the old mailbox's threads.
    expect((await post(origin, agent, { action: "disconnect", id: again })).headers.get("location")).toContain("gmail=disconnected");
    const other = agent.replace("@", "-b@");
    const b = await reconnect(other);
    expect(await threads(b)).toEqual([]);
    expect(await (await mail("r-4", "ta1")).json()).toMatchObject({ status: "sent", mailbox: other, gmailThreadId: "t-new" });
    expect(g.sent.at(-1)!.threadId).toBeUndefined();

    // Deleting the person's account forgets the kept threads too.
    const kept = `gone:${agent}:${agent}`;
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_threads WHERE connection_id = ?").bind(kept).first("n")).toBeGreaterThan(0);
    expect((await call(`/_api/admin/users/${encodeURIComponent(agent)}`, { as: OWNER, method: "DELETE" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_threads WHERE connection_id LIKE ?").bind(`gone:${agent}:%`).first("n")).toBe(0);
  });

  it("drafts instead of sending while live sending is off for either person, and drops a thread from another mailbox", async () => {
    const { owner, agent, origin, lead } = await agentWithLead();
    await liveFor(agent); // the app's owner is still off
    const r = await (await send(origin, agent, { key: "k-2", conversation: lead, to: ["leads@zillow.com"], subject: "Hi", text: "Hello", threadId: "someone-elses-thread" })).json<Record<string, unknown>>();
    expect(r).toMatchObject({ status: "dry_run", gmailMessageId: null, gmailThreadId: null, sentAt: null });
    expect(g.sent).toHaveLength(0);
    await liveFor(owner);
    expect(await (await send(origin, agent, { key: "k-3", conversation: lead, to: ["leads@zillow.com"], subject: "Hi", text: "Hello", threadId: "someone-elses-thread" })).json()).toMatchObject({ status: "sent", gmailThreadId: "t-new" });
    expect(g.sent[0]!.threadId).toBeUndefined(); // a new thread, not the one it named
  });

  it("refuses other people's conversations, roles without mailboxes, bad addresses, and after Stop sending", async () => {
    const { owner, agent, origin, siteId, lead, setRole } = await agentWithLead();
    await liveFor(owner, agent);
    const ok = { key: "k", conversation: lead, to: ["leads@zillow.com"], subject: "Hi", text: "Hello" };
    const code = async (as: string, m: Record<string, unknown>) => (await (await send(origin, as, m)).json<{ error: { code: string } }>()).error?.code;
    // Another agent, with their own mailbox allowed to send, still can't write Agent 1's lead.
    const other = `agent2-${uniq()}@joinax.com`;
    await setRole(other, "agent");
    await connectInApp(origin, other);
    const c2 = await conn(other);
    await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, c2.id).run();
    await post(origin, other, { action: "send", id: c2.id });
    expect(await code(other, ok)).toBe("not_allowed");
    // The app's owner has no mailbox here: they can't send as the agent either.
    expect(await code(owner, ok)).toBe("not_connected");
    const viewer = `viewer-${uniq()}@joinax.com`;
    await setRole(viewer, "viewer");
    expect(await code(viewer, ok)).toBe("not_allowed");
    expect(await code(agent, { ...ok, conversation: "gmail:lead:nobody" })).toBe("not_found");
    expect(await code(agent, { ...ok, conversation: "lead:1" })).toBe("bad_request");
    expect(await code(agent, { ...ok, to: ["a,b@zillow.com"] })).toBe("bad_address");
    // Only bare addresses: nothing Gmail could read as another mailbox than the one opt-outs and caps check.
    for (const a of ["a(b)@zillow.com", "a:b@zillow.com", "a\\b@zillow.com", "a@[127.0.0.1]", "a@zillow", "=?utf-8?q?a=40b.com?=@zillow.com", "a%b.com@zillow.com", "a..b@zillow.com", ".a@zillow.com"]) expect(await code(agent, { ...ok, to: [a] })).toBe("bad_address");
    expect(await code(agent, { ...ok, to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`) })).toBe("bad_address");
    expect(await code(agent, { ...ok, to: [] })).toBe("bad_address");
    expect(g.sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT count(*) n FROM audit WHERE action = 'gmail_denied' AND site_id = ? AND detail LIKE '%\"send\"%'").bind(siteId).first("n")).toBeGreaterThanOrEqual(2);
    // Changed automations while sending is allowed: what approving lets the app send is shown before the button.
    await env.DB.prepare("UPDATE connection_grants SET approved_hash = 'old' WHERE connection_id = ? AND site_id = ?").bind((await conn(agent)).id, siteId).run();
    const html = await (await page(origin, agent)).text();
    const note = html.indexOf(`Sending is allowed, so once you approve, crm can send email from ${agent}, to any address:`);
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(html.indexOf(`Approve the changes for ${agent}`));
    // Stopping sending on the Gmail page stops it here too.
    const { cid } = { cid: (await conn(agent)).id };
    await post(origin, agent, { action: "nosend", id: cid });
    expect(await code(agent, { ...ok, key: "k-x" })).toBe("send_not_allowed");
  });

  it("an app that doesn't let its people send refuses, and only the SDK on the app's own origin may call it", async () => {
    const { agent, origin, lead } = await agentWithLead(RULES);
    const res = await send(origin, agent, { key: "k", conversation: lead, to: ["leads@zillow.com"], subject: "Hi", text: "Hello" });
    expect(res.status).toBe(403);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe("send_not_allowed");
    // Without the SDK's header (another site's form or fetch) it's refused before anything else.
    expect((await call(`${origin}/_api/gmail/send`, { as: agent, method: "POST", json: {} })).status).toBe(400);
    expect((await call(`${origin}/_api/gmail/send`, { as: agent, mount: "/", method: "POST", headers: { origin: "https://evil.example" }, json: {} })).status).toBe(403);
  });

  // Phase 3: conversations that continue across mailboxes, and replies from the assigned person's mailbox.
  const TEAM_RULES = {
    records: { lead: { prefix: "gmail:lead:", owner_field: "assigned_to", read: { admin: "all", agent: "own" }, write: { admin: "all", agent: "own" } } },
    mailboxes: { roles: ["agent"], send: true },
    automations: {
      new_lead: {
        on: "gmail.message",
        match: { from: "zillow\\.com" },
        save: { key: "gmail:lead:{{mailbox_user}}:{{message.from_email}}", value: { assigned_to: "{{mailbox_user}}" }, merge: true },
        reply: { body: "Thanks!", once_per: "{{conversation}}", from: "assignee:{{record.assigned_to}}" },
      },
      on_reply: {
        on: "gmail.reply",
        save: { key: "{{conversation}}", append: { messages: { mailbox: "{{mailbox}}", gmail_id: "{{message.id}}" } } },
        reply: { body: "Got it.", once_per: "{{conversation}}:{{message.id}}", from: "assignee:{{record.assigned_to}}" },
      },
    },
  };
  /** An app with two agents, each with their own mailbox sending live, both automations live. */
  async function twoAgents() {
    const t = await team(TEAM_RULES);
    const a = t.agent;
    const b = `agent-b-${uniq()}@joinax.com`;
    await t.setRole(b, "agent");
    const ids: Record<string, string> = {};
    for (const who of [a, b]) {
      await connectInApp(t.origin, who);
      const { id } = await conn(who);
      await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(`openid ${READ} ${SEND}`, id).run();
      expect((await post(t.origin, who, { action: "send", id })).headers.get("location")).toContain("gmail=sending");
      ids[who] = id;
    }
    await liveFor(t.owner, a, b);
    for (const n of ["new_lead", "on_reply"]) expect((await call(`/_api/admin/gmail/apps/${t.siteId}/automations/${n}`, { as: t.owner, method: "PATCH", json: { mode: "live" } })).status).toBe(200);
    await tick();
    const lead = `gmail:lead:${a}:leads@zillow.com`;
    const record = async () => (await (await call(`${t.origin}/_api/kv/${encodeURIComponent(lead)}`, { as: t.owner, mount: "/" })).json<{ value: Record<string, unknown> }>()).value;
    const assign = async (to: string) => expect((await call(`${t.origin}/_api/kv/${encodeURIComponent(lead)}`, { as: t.owner, mount: "/", method: "PUT", body: JSON.stringify({ ...(await record()), assigned_to: to }) })).status).toBe(200);
    const from = (i: number) => /^From: (.*)$/m.exec(decoded(i))?.[1];
    return { ...t, a, b, ids, lead, record, assign, from };
  }

  it("a lead's reply to the newly assigned agent continues the same conversation, by Message-ID", { timeout: 30_000 }, async () => {
    const t = await twoAgents();
    // B's Gmail page says what the assignee replies let the app do, before B allowed sending.
    expect(await (await page(t.origin, t.b)).text()).toContain("replies by email from the mailbox of the person the record is assigned to");

    // The lead writes to A: A's record, and A's reply in A's thread.
    arrive({ id: "a1", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Hi", mailbox: t.a });
    await tick();
    await tick();
    expect(await t.record()).toMatchObject({ assigned_to: t.a });
    expect(g.sent).toHaveLength(1);
    expect(t.from(0)).toBe(t.a);
    expect(g.sent[0]!.threadId).toBe("ta1");

    // Reassigned to B, who writes from the app: a new thread in B's mailbox, linked to the same conversation.
    await t.assign(t.b);
    const r = await (await send(t.origin, t.b, { key: "b-1", conversation: t.lead, to: ["leads@zillow.com"], subject: "Re: Lead", text: "I'm taking over." })).json<Record<string, unknown>>();
    expect(r).toMatchObject({ status: "sent", mailbox: t.b });
    const bSent = `<${String(r.gmailMessageId)}@gmail.example>`;
    expect(await env.DB.prepare("SELECT conversation FROM gmail_rfc_ids WHERE site_id = ? AND rfc_id = ?").bind(t.siteId, bSent).first("conversation")).toBe(t.lead);

    // The lead answers B, in a thread B's mailbox never had: a reply in A's conversation, not a new lead for B.
    arrive({ id: "b2", threadId: "tb2", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Great", mailbox: t.b, inReplyTo: bSent, references: `<a1@mail.example> ${bSent}` });
    await tick();
    await tick();
    const run = await env.DB.prepare("SELECT trigger, automation, status FROM automation_runs WHERE site_id = ? AND message_id = 'b2'").bind(t.siteId).first();
    expect(run).toEqual({ trigger: "gmail.reply", automation: "on_reply", status: "done" });
    expect(await t.record()).toMatchObject({ assigned_to: t.b, messages: [{ mailbox: t.b, gmail_id: "b2" }] });
    expect((await call(`${t.origin}/_api/kv/${encodeURIComponent(`gmail:lead:${t.b}:leads@zillow.com`)}`, { as: t.owner, mount: "/" })).status).toBe(404);
    // A never saw B's email; B answered from B's mailbox, in B's thread.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE connection_id = ? AND message_id = 'b2'").bind(t.ids[t.a]).first("n")).toBe(0);
    expect(t.from(g.sent.length - 1)).toBe(t.b);
    expect(g.sent.at(-1)!.threadId).toBe("tb2");

    // Someone who copied the Message-ID but wasn't part of that email can't reply into the conversation.
    arrive({ id: "x1", threadId: "tx1", from: "Mallory <mallory@zillow.com>", subject: "Re: Lead", body: "Me too", mailbox: t.b, inReplyTo: bSent });
    await tick();
    expect(await env.DB.prepare("SELECT trigger FROM automation_runs WHERE site_id = ? AND message_id = 'x1'").bind(t.siteId).first("trigger")).toBe("gmail.message");
    expect(((await t.record()).messages as unknown[]).length).toBe(1);

    // A forged From (Google's check failed, or none): not linked, whatever its headers say.
    for (const [id, auth] of [["f1", "mx.google.com; spf=fail smtp.mailfrom=evil.example; dmarc=fail header.from=zillow.com"], ["f2", ""], ["f3", "evil.example; dmarc=pass"]] as const) {
      arrive({ id, threadId: `t${id}`, from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Forged", mailbox: t.b, inReplyTo: bSent, auth });
    }
    await tick();
    expect((await env.DB.prepare("SELECT trigger FROM automation_runs WHERE site_id = ? AND message_id IN ('f1', 'f2', 'f3')").bind(t.siteId).all()).results).toEqual([{ trigger: "gmail.message" }, { trigger: "gmail.message" }, { trigger: "gmail.message" }]);

    const before = g.sent.length;
    // A record from before phase 3 (nobody recorded for it): a forged From doesn't get it.
    await env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, ?, ?, ?)").bind(t.siteId, `gmail:lead:${t.a}:old@zillow.com`, JSON.stringify({ assigned_to: t.a }), Date.now()).run();
    arrive({ id: "f6", threadId: "tf6", from: "Old <old@zillow.com>", subject: "Lead", body: "Hi", mailbox: t.a, auth: "" });
    await tick();
    await tick();
    expect(await env.DB.prepare("SELECT status FROM outbox WHERE site_id = ? AND automation = 'new_lead' ORDER BY rowid DESC LIMIT 1").bind(t.siteId).first("status")).toBe("needs_review");
    expect(g.sent.length).toBe(before);

    // An unverified new email starting a conversation of its own names no one into it.
    arrive({ id: "f5", threadId: "tf5", from: "Other <other@zillow.com>", subject: "Lead", body: "Hi", mailbox: t.a, auth: "" });
    await tick();
    expect(await env.DB.prepare("SELECT participants FROM gmail_rfc_ids WHERE site_id = ? AND rfc_id = '<f5@mail.example>'").bind(t.siteId).first("participants")).toBe("[]");

    // A new email with a forged From whose key (by sender) names the lead's conversation: no record, no assignee.
    arrive({ id: "f4", threadId: "tf4", from: "Zillow <leads@zillow.com>", replyTo: "mallory@example.com", subject: "Lead", body: "Forged", mailbox: t.a, auth: "" });
    await tick();
    await tick();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE site_id = ? AND to_email = 'mallory@example.com'").bind(t.siteId).first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT status FROM outbox WHERE site_id = ? AND once_key = 'new_lead:none:f4'").bind(t.siteId).first("status")).toBe("needs_review");
    expect(await env.DB.prepare("SELECT participants FROM gmail_rfc_ids WHERE site_id = ? AND rfc_id = '<f4@mail.example>'").bind(t.siteId).first("participants")).toBe("[]");
    expect(g.sent.length).toBe(before);

    // A stranger Gmail filed into the thread B handled: a reply in the thread, but not in the conversation.
    arrive({ id: "x2", threadId: "tb2", from: "Mallory <mallory@zillow.com>", subject: "Re: Lead", body: "Hi", mailbox: t.b });
    await tick();
    await tick();
    expect(((await t.record()).messages as unknown[]).length).toBe(1);
    expect(await env.DB.prepare("SELECT status FROM outbox WHERE site_id = ? AND once_key LIKE '%:x2'").bind(t.siteId).first("status")).toBe("needs_review");

    // A display name holding the lead's address doesn't make the email theirs.
    arrive({ id: "x3", threadId: "tb2", from: '"<leads@zillow.com>" <mallory@zillow.com>', subject: "Re: Lead", body: "Hi", mailbox: t.b, inReplyTo: bSent, replyTo: "leads@zillow.com" });
    await tick();
    await tick();
    expect(((await t.record()).messages as unknown[]).length).toBe(1);
    expect(await env.DB.prepare("SELECT to_email, status FROM outbox WHERE site_id = ? AND once_key LIKE '%:x3'").bind(t.siteId).first()).toEqual({ to_email: "mallory@zillow.com", status: "needs_review" });

    // The lead's own reply naming a stranger in Reply-To, twice: the reply goes to the lead both times.
    arrive({ id: "b4", threadId: "tb4", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Write here", mailbox: t.b, inReplyTo: bSent, replyTo: "mallory@example.com" });
    await tick();
    await tick();
    expect(await env.DB.prepare("SELECT to_email FROM outbox WHERE site_id = ? AND once_key LIKE '%:b4'").bind(t.siteId).first("to_email")).toBe("leads@zillow.com");
    arrive({ id: "b5", threadId: "tb5", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Again", mailbox: t.b, inReplyTo: "<b4@mail.example>", replyTo: "mallory@example.com" });
    await tick();
    await tick();
    expect(await env.DB.prepare("SELECT to_email FROM outbox WHERE site_id = ? AND once_key LIKE '%:b5'").bind(t.siteId).first("to_email")).toBe("leads@zillow.com");
    expect(await env.DB.prepare("SELECT participants FROM gmail_rfc_ids WHERE site_id = ? AND rfc_id = '<b5@mail.example>'").bind(t.siteId).first("participants")).not.toContain("mallory");

    // Matching is exact: an email that only looks related is a new email.
    arrive({ id: "b3", threadId: "tb3", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Hi again", mailbox: t.b, inReplyTo: "<not-ours@mail.example>" });
    await tick();
    expect(await env.DB.prepare("SELECT trigger FROM automation_runs WHERE site_id = ? AND message_id = 'b3'").bind(t.siteId).first("trigger")).toBe("gmail.message");
  });

  it("an assignee reply goes from the assigned person's own mailbox only, and is dropped if reassigned before sending", { timeout: 30_000 }, async () => {
    const t = await twoAgents();
    arrive({ id: "a1", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Lead", body: "Hi", mailbox: t.a });
    await tick();
    await tick();
    await t.assign(t.b);
    const sent = g.sent.length;

    // The lead writes again in A's thread: the reply goes from B's mailbox, threaded by its headers (Gmail thread
    // ids belong to one mailbox), never from A's.
    arrive({ id: "a2", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Still there?", mailbox: t.a, inReplyTo: "<sent-1@gmail.example>" });
    await tick();
    await tick();
    const row = await env.DB.prepare("SELECT connection_id, send_as, send_as_field, conversation, thread_id, status FROM outbox WHERE site_id = ? AND automation = 'on_reply'").bind(t.siteId).first();
    expect(row).toEqual({ connection_id: t.ids[t.b], send_as: t.b, send_as_field: "assigned_to", conversation: t.lead, thread_id: null, status: "sent" });
    expect(g.sent).toHaveLength(sent + 1);
    expect(t.from(sent)).toBe(t.b);
    expect(g.sent[sent]!.threadId).toBeUndefined();
    expect(decoded(sent)).toContain("In-Reply-To: <a2@mail.example>");

    // Reassigned between scheduling and sending: cancelled, nothing sent.
    await env.DB.prepare(
      `INSERT INTO outbox (id, site_id, connection_id, automation, run_id, once_key, to_email, subject, body, send_id, status, created_at, updated_at, conversation, send_as, send_as_field)
       VALUES ('ob_moved', ?, ?, 'on_reply', '', 'on_reply:moved', 'leads@zillow.com', 'Re: Lead', 'Got it.', 'fs_moved', 'pending', ?, ?, ?, ?, 'assigned_to')`,
    )
      .bind(t.siteId, t.ids[t.b], Date.now(), Date.now(), t.lead, t.b)
      .run();
    await t.assign(t.a);
    await tick();
    expect(await env.DB.prepare("SELECT status, error FROM outbox WHERE id = 'ob_moved'").first()).toEqual({ status: "cancelled", error: "Reassigned before sending" });
    expect(g.sent).toHaveLength(sent + 1);

    // Assigned to someone with no mailbox here: kept for review, and the app's owner can't send it from another mailbox.
    const nobody = `nobody-${uniq()}@joinax.com`;
    await t.assign(nobody);
    arrive({ id: "a3", threadId: "ta1", from: "Zillow <leads@zillow.com>", subject: "Re: Lead", body: "Hello?", mailbox: t.a });
    await tick();
    const held = await env.DB.prepare("SELECT id, connection_id, status, error FROM outbox WHERE site_id = ? AND once_key LIKE '%:a3'").bind(t.siteId).first<{ id: string; connection_id: string; status: string; error: string }>();
    expect(held).toMatchObject({ connection_id: t.ids[t.a], status: "needs_review", error: `Not sent: ${nobody} has no mailbox this app may send from. It is never sent from another mailbox.` });
    expect((await call(`/_api/admin/gmail/emails/${held!.id}`, { as: t.owner, method: "POST", json: { action: "send" } })).status).toBe(403);
    // The Emails list says where each email goes out from, and offers Send anyway only where it would work.
    const mailPage = await (await call("/app/connected/gmail", { as: t.owner })).text();
    const mailRow = (id: string) => mailPage.split("<li>").find((x) => x.includes(`/gmail/emails/${id}`)) ?? "";
    expect(mailRow(held!.id)).toContain(`No sending mailbox: meant to go from ${nobody}, which can't send for this app`);
    expect(mailRow(held!.id)).toContain("Only Don&#39;t send is possible");
    expect(mailRow(held!.id)).not.toContain("Send anyway");
    expect(mailPage).toContain(`, from ${t.a} <span class="chip">`);
    // Dropping it keeps the reason it was held.
    expect((await call(`/_api/admin/gmail/emails/${held!.id}`, { as: t.owner, method: "POST", json: { action: "cancel" } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT status, error FROM outbox WHERE id = ?").bind(held!.id).first()).toEqual({ status: "cancelled", error: held!.error });
    await tick();
    expect(g.sent).toHaveLength(sent + 1);

    // Send for real on an assignee automation says where its replies really go out from.
    expect((await call(`/_api/admin/gmail/apps/${encodeURIComponent(t.siteId)}/automations/on_reply`, { as: t.owner, method: "PATCH", json: { mode: "dry_run" } })).status).toBe(200);
    const confirmPage = await (await call("/app/connected/gmail", { as: t.owner })).text();
    expect(confirmPage).toContain("go out from the mailbox of the person each record is assigned to (its assigned_to field)");
    expect(confirmPage).not.toContain("go out from the mailbox each email arrived in");

    // Disconnecting keeps the mailbox's Message-IDs only under its kept key (90 days); deleting the account erases them.
    expect((await post(t.origin, t.b, { action: "disconnect", id: t.ids[t.b]! })).headers.get("location")).toContain("gmail=disconnected");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_rfc_ids WHERE connection_id = ?").bind(t.ids[t.b]).first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_rfc_ids WHERE connection_id = ?").bind(`gone:${t.b}:${t.b}`).first("n")).toBeGreaterThan(0);
    // The Emails list still names the mailbox an email went from after it is disconnected (FX-02)...
    await env.DB.prepare("UPDATE outbox SET subject = 'Held for nobody' WHERE id = ?").bind(held!.id).run();
    const afterPage = await (await call("/app/connected/gmail", { as: t.owner })).text();
    expect(afterPage).toContain(`from ${t.b}, which has since been disconnected`);
    expect(afterPage.split("<li>").find((x) => x.includes("Held for nobody"))).toContain(`No sending mailbox: meant to go from ${nobody}`);
    // ...and an older email with no record of it (no reason kept, mailbox gone) never names the person it was meant for.
    await env.DB.prepare("UPDATE outbox SET from_mailbox = NULL, error = NULL, connection_id = 'cn_gone' WHERE id = ?").bind(held!.id).run();
    const oldRow = (await (await call("/app/connected/gmail", { as: t.owner })).text()).split("<li>").find((x) => x.includes("Held for nobody")) ?? "";
    expect(oldRow).toContain("sending mailbox not recorded");
    expect(oldRow).not.toContain(`from ${nobody}`);
    expect((await call(`/_api/admin/users/${encodeURIComponent(t.b)}`, { as: OWNER, method: "DELETE" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_rfc_ids WHERE connection_id LIKE ?").bind(`gone:${t.b}:%`).first("n")).toBe(0);
  });

  it("checks reply.from when the app is published", async () => {
    const bad = { ...TEAM_RULES, automations: { x: { ...TEAM_RULES.automations.new_lead, reply: { body: "Hi", once_per: "{{conversation}}", from: "someone@joinax.com" } } } };
    const t = await team(TEAM_RULES);
    const res = await publishZip(t.owner, t.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(bad) });
    expect(res.status).toBe(400);
    expect((await res.json<{ error: { message: string } }>()).error.message).toContain('reply.from must be "receiving"');
    // An email's extracted values can't stand in for {{conversation}} or {{record}}.
    for (const name of ["conversation", "record"]) {
      const sneaky = { ...TEAM_RULES, automations: { ...TEAM_RULES.automations, on_reply: { ...TEAM_RULES.automations.on_reply, extract: { [name]: { in: "body", pattern: "key: (\\S+)" } } } } };
      const r = await publishZip(t.owner, t.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(sneaky) });
      expect(r.status).toBe(400);
      expect((await r.json<{ error: { message: string } }>()).error.message).toContain(`not "message", "mailbox", "mailbox_user", "conversation", "record"`);
    }
  });

  it("hides the page when Gmail is off for the app's owner, and leaves the owner's own sign-in alone", async () => {
    const outsider = `nogmail-${uniq()}@joinax.com`;
    const ns = uniq();
    await publishZip(outsider, ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(RULES) }, {}, { newApp: true });
    expect((await page(await appAt(ns, "crm"), outsider)).status).toBe(404);
    // A state without an app's label isn't relayed: it needs the Formelab sign-in as before.
    expect((await call("https://app.example.com/connections/gmail/callback?code=good&state=" + "a".repeat(32))).headers.get("location")).not.toContain(".example.app");
  });

  it("an agent imports past email from their own mailbox on their Gmail page: check, import, undo, and only their own", async () => {
    const rules = {
      mailboxes: { roles: ["agent", "admin"] },
      tables: {
        leads: {
          owner_column: "agent",
          columns: { agent: { type: "email" }, thread: { type: "text", max: 64, unique: true, source: "gmail" }, name: { type: "text", max: 120, source: "gmail" } },
          access: { read: { admin: "all", agent: "own" } },
        },
      },
      automations: {
        new_lead: { on: "gmail.message", match: { from: "zillow\\.com" }, extract: { name: "Name:\\s*(.+)" }, save: { table: "leads", upsert_on: "thread", values: { thread: "{{message.thread_id}}", agent: "{{mailbox_user}}", name: "{{name}}" } } },
      },
    };
    const day = 86_400_000;
    // Mail that reached the agent's mailbox before they brought it to the app.
    g.past = [
      { id: "p1", threadId: "tp1", from: "Zillow <a@zillow.com>", subject: "Lead", body: "Name: Pat One", internalDate: Date.now() - 10 * day },
      { id: "p2", threadId: "tp2", from: "Zillow <b@zillow.com>", subject: "Lead", body: "Name: Sam Two", internalDate: Date.now() - 5 * day },
    ];
    const { owner, agent, siteId, origin } = await team(rules, ["app_tables"]);
    await connectInApp(origin, agent);
    const c = await conn(agent);
    const shown = await (await page(origin, agent)).text();
    expect(shown).toContain("Import past emails");
    expect(shown).toContain(`Check ${agent} first`);
    expect(shown).toContain('value="zillow.com"');
    expect(shown).not.toContain("\u2014");

    const go = async (fields: Record<string, string>, as = agent) => new URL((await post(origin, as, fields)).headers.get("location")!, APEX).searchParams.get("gmail");
    // A bad date reads as a message on the page, not an error page.
    expect(await go({ action: "import-check", id: c.id, after: "2000-01-01", senders: "zillow.com" })).toBe("import_bad");
    expect(await go({ action: "import-check", id: c.id, after: new Date(Date.now() - 30 * day).toISOString().slice(0, 10), senders: "zillow.com" })).toBe("checking");
    const latest = async () => (await env.DB.prepare("SELECT id, mode, status FROM gmail_imports WHERE site_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(siteId).first<{ id: string; mode: string; status: string }>())!;
    const settle = async () => {
      for (let n = 0; n < 20 && ["listing", "running", "undoing"].includes((await latest()).status); n++) await tick();
      return latest();
    };
    const check = await settle();
    expect(check).toMatchObject({ mode: "dry_run", status: "done" });
    const report = await (await page(origin, agent)).text();
    expect(report).toContain("Import 2 threads");
    expect(report).toContain("Pat One"); // the examples, for the mailbox's own person

    // Someone else can't act on the agent's check, even the app's owner.
    expect(await go({ action: "import-start", import: check.id }, owner)).not.toBe("importing");
    expect(await go({ action: "import-start", import: check.id })).toBe("importing");
    expect(await settle()).toMatchObject({ mode: "import", status: "done" });
    const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(siteId).first<{ site_key: string }>())!.site_key;
    const leads = async () => (await env.APPDATA_0!.prepare(`SELECT thread, agent, name FROM "t_${key}_leads" ORDER BY thread`).all()).results;
    expect(await leads()).toEqual([
      { thread: "tp1", agent, name: "Pat One" },
      { thread: "tp2", agent, name: "Sam Two" },
    ]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE site_id = ?").bind(siteId).first()).toEqual({ n: 0 });

    // Undo asks first, on the page itself.
    const imp = await latest();
    const asking = await (await call(`${pageUrl(origin)}?return=%2Fleads&confirm=${imp.id}`, { as: agent })).text();
    expect(asking).toContain("Undo the import into");
    expect(asking).toContain("Keep it");
    // Only from Formelab's own page, never from the app's origin.
    expect((await post(origin, agent, { action: "import-undo", import: imp.id }, origin)).status).toBe(403);
    expect(await go({ action: "import-undo", import: imp.id })).toBe("undoing");
    expect(await settle()).toMatchObject({ status: "undone" });
    expect(await leads()).toEqual([]);
  });

});

describe("Gmail: an app's guests and its owner's limits", () => {
  it("a public link's guest gets no Gmail page or status, and doesn't crash it", async () => {
    const owner = `pl-${uniq()}@joinax.com`;
    await call("/_api/admin/whoami", { as: owner });
    await call(`/_api/admin/features/gmail/users`, { as: OWNER, method: "POST", json: { email: owner } });
    const ns = uniq();
    const rules = { records: { lead: { prefix: "gmail:lead:", read: { agent: "all" } } }, mailboxes: { roles: ["agent"] } };
    const res = await publishZip(owner, ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) }, {}, { newApp: true });
    const { site } = await res.json<{ site: { id: string } }>();
    const patched = await call(`/_api/admin/sites/${site.id}`, { as: owner, method: "PATCH", json: { public_link: true } });
    const { publicUrl } = await patched.json<{ publicUrl: string }>();
    const origin = await appAt(ns, "crm");
    const cookie = cookieFrom(await call(publicUrl), "__Host-fl_link")!;
    expect(cookie).toBeTruthy();
    // The app's own sign-in first (not Formelab's generic one), then back to /_platform/gmail.
    expect((await call(`${origin}/_platform/gmail?return=%2Fleads`, { headers: { cookie } })).headers.get("location")).toBe(`/_platform/sign-in?return=${encodeURIComponent("/_platform/gmail?return=%2Fleads")}`);
    expect(await (await call(`${origin}/_api/gmail`, { headers: { cookie } })).json()).toMatchObject({ status: "not_allowed" });
  });
});

describe("Gmail: status for AI tools and the app page (FL-02)", () => {
  async function ready() {
    const s = await setup();
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    return { ...s, cid: c.id };
  }
  const whoami = async (as: string) => {
    const t = (await (await call("/_api/admin/tokens", { as, method: "POST", json: { name: "mcp", ttlHours: 1 } })).json<{ token: string }>()).token;
    const res = await call("/mcp", { method: "POST", token: t, headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } } });
    const text = (await res.json<{ result: { content: { text: string }[] } }>()).result.content[0]!.text;
    return { text, body: JSON.parse(text) };
  };

  it("whoami shows each mailbox and whether each app's automations get new email, with no secrets", async () => {
    const { me, ns, cid } = await ready();
    let { body, text } = await whoami(me);
    expect(body.gmail.mailboxes).toEqual([
      {
        account: me,
        status: "active",
        canSend: false,
        lastPollAt: null,
        healthy: false,
        problem: "not_checked_yet",
        apps: [{ app: `${ns}/crm`, title: "crm", read: true, send: false, background: true, automationsApproved: true, working: false, problem: "not_checked_yet", import: null }],
      },
    ]);
    for (const secret of ["ciphertext", "scopes", "history_id", "rt-1", "at-1", "siteId"]) expect(text).not.toContain(secret);
    await tick();
    ({ body } = await whoami(me));
    expect(body.gmail.mailboxes[0]).toMatchObject({ healthy: true, problem: null, apps: [{ working: true, problem: null }] });
    // An editor's new automations stop it until the owner approves them.
    const res = await publishZip(me, ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify({ records: { lead: { prefix: "lead:", read: { owner: "all" } } }, automations: { new_lead: AUTOMATIONS.new_lead } }) });
    expect(res.status).toBeLessThan(300);
    ({ body } = await whoami(me));
    expect(body.gmail.mailboxes[0].apps[0]).toMatchObject({ automationsApproved: false, working: false, problem: "automations_changed" });
    // A revoked sign-in shows as needs_reconnect, for the mailbox and the app.
    await env.DB.prepare("UPDATE connections SET status = 'needs_reconnect' WHERE id = ?").bind(cid).run();
    ({ body } = await whoami(me));
    expect(body.gmail.mailboxes[0]).toMatchObject({ status: "needs_reconnect", healthy: false, problem: "needs_reconnect", apps: [{ problem: "needs_reconnect" }] });
  });

  it("whoami leaves Gmail out without the gmail feature", async () => {
    const other = `bo-${uniq()}@example.com`;
    await call("/_api/admin/whoami", { as: other });
    const { body } = await whoami(other);
    expect(body.gmail).toBeUndefined();
    expect(body.connectedApps?.gmail).toBeUndefined();
  });

  it("the app's Connected apps tab shows the Gmail row: no mailbox, then working", async () => {
    const { me, siteId } = await setup();
    await env.DB.prepare("INSERT OR REPLACE INTO feature_flag_users (name, email, added_at) VALUES ('connected_apps', ?, 0)").bind(me).run();
    const page = async () => (await call(`/app/apps/${siteId}`, { as: me })).text();
    let html = await page();
    expect(html).toContain('data-conn="gmail"');
    expect(html).toContain('<span class="chip off">No mailbox</span>');
    expect(html).toContain("no mailbox is connected to it, so they don't run.");
    await connect(me);
    const c = await mailbox(me);
    expect((await grant(me, c.id, siteId, { read: true, background: true, approve: await shownHash(me, siteId) })).status).toBe(200);
    await tick();
    html = await page();
    expect(html).toContain('<span class="chip ok">Working</span>');
    expect(html).toContain(`<strong>${me}</strong>: New email reaches this app's automations.`);
    expect(html).not.toMatch(/—/);
    // A paused automation is not "Working".
    await env.DB.prepare("INSERT OR REPLACE INTO automation_settings (site_id, name, paused, updated_by, updated_at) VALUES (?, 'new_lead', 1, ?, 0)").bind(siteId, me).run();
    html = await page();
    expect(html).toContain('<span class="chip off">Needs attention</span>');
    expect(html).toContain("An automation is paused");
  });
});

describe("Gmail: records under gmail: are made only by automations (FL-03)", () => {
  it("the app can change or delete a gmail: record but not create one", async () => {
    const { me, ns, siteId } = await setup();
    const origin = await appAt(ns, "crm");
    const put = (key: string, value: unknown) => call(`${origin}/_api/kv/${encodeURIComponent(key)}`, { as: me, mount: "/", method: "PUT", body: JSON.stringify(value) });
    const created = await put("gmail:lead:forged", { name: "x" });
    expect(created.status).toBe(403);
    expect((await created.json<{ error: { code: string } }>()).error.code).toBe("gmail_key_reserved");
    expect(await env.DB.prepare("SELECT 1 FROM kv WHERE site_id = ? AND key = 'gmail:lead:forged'").bind(siteId).first()).toBeNull();
    await env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, 'gmail:lead:t1', '{\"name\":\"a\"}', 0)").bind(siteId).run();
    expect((await put("gmail:lead:t1", { name: "a", stage: "contacted" })).status).toBe(200);
    expect((await call(`${origin}/_api/kv/${encodeURIComponent("gmail:lead:t1")}`, { as: me, mount: "/", method: "DELETE" })).status).toBe(200);
    // Ordinary keys are unchanged.
    expect((await put("lead:t1", { gmailThread: "t1", stage: "new" })).status).toBe(200);
  });
});

describe("Gmail: the owner hears when an automation stops (B-4)", () => {
  async function ready() {
    const s = await setup();
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    await tick(); // cursor
    return s;
  }
  const lead = (id: string) => ({ id, threadId: `t-${id}`, from: "Zillow <leads@zillow.com>", subject: "New lead", body: "Name: Ada\nPhone: 617-555-0100", internalDate: Date.now() + 1000 });
  const activity = (siteId: string, action: string) => env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = ?").bind(siteId, action).all<{ detail: string }>().then((r) => r.results);

  it("a record the app has no room for fails the run at once, and is logged for the owner", async () => {
    const { siteId } = await ready();
    const fill = env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, ?, '1', 0)");
    const keys = Array.from({ length: 1000 }, (_, i) => fill.bind(siteId, `fill:${i}`));
    for (let i = 0; i < keys.length; i += 100) await env.DB.batch(keys.slice(i, i + 100));
    arrive(lead("full-1"));
    await tick();
    const [run] = await runs(siteId);
    expect(run).toMatchObject({ status: "dead" });
    expect(run!.error).toContain("1000 keys");
    const logged = await activity(siteId, "automation_save_failed");
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!.detail)).toMatchObject({ name: "new_lead" });
  });

  it("pausing itself after 10 dead runs is logged once", async () => {
    const { siteId } = await ready();
    await env.DB.prepare("INSERT INTO automation_settings (site_id, name, failures, updated_at) VALUES (?, 'new_lead', 9, 0)").bind(siteId).run();
    const fill = env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, ?, '1', 0)");
    const keys = Array.from({ length: 1000 }, (_, i) => fill.bind(siteId, `fill:${i}`));
    for (let i = 0; i < keys.length; i += 100) await env.DB.batch(keys.slice(i, i + 100));
    arrive(lead("p-1"));
    await tick();
    const st = await env.DB.prepare("SELECT paused, updated_by FROM automation_settings WHERE site_id = ? AND name = 'new_lead'").bind(siteId).first();
    expect(st).toEqual({ paused: 1, updated_by: "formelab" });
    expect(await activity(siteId, "automation_auto_paused")).toHaveLength(1);
  });
});

describe("Gmail: automations saving into tables (App Data)", () => {
  const TABLE_RULES = (save: Record<string, unknown> = {}) => ({
    tables: {
      leads: {
        owner_column: "assigned_to",
        columns: {
          assigned_to: { type: "email" },
          thread: { type: "text", max: 64, unique: true },
          name: { type: "text", max: 120 },
          score: { type: "integer" },
          phone: { type: "text", max: 40, source: "gmail" },
          last_email: { type: "text", max: 64000, source: "gmail" },
        },
        access: { read: { agent: "own" } },
      },
    },
    automations: {
      new_lead: {
        on: "gmail.message",
        match: { from: "zillow\\.com" },
        extract: { name: "Name:\\s*(.+)", phone: { in: "body", pattern: "Phone:\\s*([0-9-]+)" } },
        save: { table: "leads", upsert_on: "thread", values: { thread: "{{message.thread_id}}", name: "{{name}}", phone: "{{phone}}", last_email: "{{message.body}}", ...save } },
      },
      lead_reply: { on: "gmail.reply", save: { table: "leads", upsert_on: "thread", values: { thread: "{{message.thread_id}}", last_email: "{{message.snippet}}" } } },
    },
  });
  const lead = (id: string, threadId = `t-${id}`) => ({ id, threadId, from: "Zillow <leads@zillow.com>", subject: "New lead", body: "Name: Grace Hopper\nPhone: 617-555-0100", internalDate: Date.now() + 1000 });

  async function ready(rules: unknown) {
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const res = await publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
    expect(res.status, await res.clone().text()).toBe(200);
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    await tick(); // cursor
    const { openDb, select } = await import("../src/appdata/db");
    const rows = async () => (await select(await openDb(env, { id: s.siteId, owner_email: s.me }), { who: { manages: true, guest: false, email: s.me, role: null }, via: "app", actor: s.me }, "leads")).rows;
    return { ...s, rows };
  }

  it("adds a row per new lead, updates the same row on replies, and stamps the automation", async () => {
    const { siteId, rows } = await ready(TABLE_RULES());
    arrive(lead("m1"));
    await tick();
    expect(await runs(siteId)).toEqual([{ trigger: "gmail.message", status: "done", automation: "new_lead", error: null }]);
    let [row] = await rows();
    expect(row).toMatchObject({ thread: "t-m1", name: "Grace Hopper", phone: "617-555-0100", created_by: "formelab:automation:new_lead", _version: 1 });
    expect(row!.last_email).toContain("Phone: 617-555-0100");
    arrive({ ...lead("m2", "t-m1"), body: "Saturday works" });
    await tick();
    const all = await rows();
    expect(all).toHaveLength(1);
    [row] = all;
    expect(row).toMatchObject({ name: "Grace Hopper", updated_by: "formelab:automation:lead_reply", _version: 2 });
    expect(row!.last_email).toBe("Saturday works");
  });

  it("refuses at publish email text going into a column AI tools can see, and unknown tables or columns", async () => {
    const s = await setup();
    await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } });
    const publish = async (rules: unknown) => {
      const res = await publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
      return res.status === 400 ? (await res.json<{ error: { message: string } }>()).error.message : String(res.status);
    };
    expect(await publish(TABLE_RULES({ name: "{{message.body}}" }))).toMatch(/new_lead\.save\.values\.name holds the email's own text/);
    expect(await publish(TABLE_RULES({ nope: "x" }))).toMatch(/has no column called "nope"/);
    const wrongTable = TABLE_RULES() as { automations: { new_lead: { save: Record<string, unknown> } } };
    wrongTable.automations.new_lead.save.table = "people";
    expect(await publish(wrongTable)).toMatch(/table "people" isn't one of this app's tables/);
    const notUnique = TABLE_RULES() as { automations: { new_lead: { save: Record<string, unknown> } } };
    notUnique.automations.new_lead.save.upsert_on = "name";
    expect(await publish(notUnique)).toMatch(/upsert_on must name a unique column/);
    expect(await publish(TABLE_RULES({ score: "lots" }))).toMatch(/values\.score: it must be a number/);
    // The row to update is found by the thread id only: a value from the email could be forged.
    expect(await publish(TABLE_RULES({ thread: "{{name}}" }))).toMatch(/must be exactly "\{\{message\.thread_id\}\}"/);
  });

  it("runs an action as the system role, where a precondition not met is a normal outcome", async () => {
    const base = TABLE_RULES() as Record<string, unknown> & { automations: Record<string, Record<string, unknown>> };
    const rules = {
      ...base,
      actions: {
        create_lead: {
          description: "Make a lead from an email.",
          input: { thread: { type: "text", required: true, max: 64 }, name: { type: "text", max: 120 }, phone: { type: "text", max: 40, source: "gmail" } },
          roles: { system: "all" },
          // One lead per person: a second inquiry from the same name is left alone.
          require: [{ not_exists: { table: "leads", where: { name: "{{input.name}}" } } }],
          do: [{ insert: "leads", values: { thread: "{{input.thread}}", name: "{{input.name}}", phone: "{{input.phone}}" } }],
        },
      },
      automations: {
        new_lead: { ...base.automations.new_lead, save: undefined, action: { name: "create_lead", input: { thread: "{{message.thread_id}}", name: "{{name}}", phone: "{{phone}}" } } },
      },
    };
    const { siteId, rows } = await ready(JSON.parse(JSON.stringify(rules)));
    arrive(lead("a1"));
    await tick();
    arrive({ ...lead("a2"), internalDate: Date.now() + 2000 });
    await tick();
    expect((await runs(siteId)).map((r) => r.status)).toEqual(["done", "done"]);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ thread: "t-a1", name: "Grace Hopper", phone: "617-555-0100", created_by: "formelab:automation:new_lead" });
  });

  it("refuses at publish an action step that isn't the system's, or takes the email's text into a plain input", async () => {
    const s = await setup();
    await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } });
    const publish = async (rules: unknown) => {
      const res = await publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
      return res.status === 400 ? (await res.json<{ error: { message: string } }>()).error.message : String(res.status);
    };
    const base = TABLE_RULES() as { tables: unknown };
    const act = (roles: unknown, input: unknown) => ({
      tables: base.tables,
      actions: { make: { description: "x", input: { thread: { type: "text", required: true } }, roles, do: [{ insert: "leads", values: { thread: "{{input.thread}}" } }] } },
      automations: { a: { on: "gmail.message", action: { name: "make", input } } },
    });
    expect(await publish(act({ agent: "all" }, { thread: "{{message.thread_id}}" }))).toMatch(/must give "system": "all"/);
    expect(await publish(act({ system: "all" }, { thread: "{{message.body}}" }))).toMatch(/holds the email's own text/);
    expect(await publish(act({ system: "all" }, {}))).toMatch(/must give thread/);
  });

  it("a value the table refuses fails the run at once and tells the owner", async () => {
    const { siteId, rows } = await ready(TABLE_RULES({ score: "{{name}}" }));
    arrive(lead("bad-1"));
    await tick();
    const [run] = await runs(siteId);
    expect(run).toMatchObject({ status: "dead" });
    expect(run!.error).toContain("leads.score: it must be a number");
    expect(await rows()).toEqual([]);
    const logged = await env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = 'automation_save_failed'").bind(siteId).all();
    expect(logged.results).toHaveLength(1);
  });
});

describe("Gmail: actions and jobs that email (scheduled jobs spec, FL-05)", () => {
  const RULES = (body = "Hi {{subject.name}}, are you still looking?", inThread = true) => ({
    tables: {
      leads: {
        owner_column: "assigned_to",
        columns: {
          assigned_to: { type: "email" },
          thread: { type: "text", max: 64, unique: true, source: "gmail" },
          email: { type: "email", source: "gmail" },
          name: { type: "text", max: 120 },
          stage: { type: "text", enum: ["new", "replied"], default: "new" },
        },
        access: { read: { agent: "own" } },
      },
    },
    actions: {
      create_lead: {
        description: "Make a lead from an email and follow up in a day.",
        input: { thread: { type: "text", required: true, max: 64, source: "gmail" }, email: { type: "email", source: "gmail" }, name: { type: "text", max: 120 }, owner: { type: "email" } },
        roles: { system: "all" },
        require: [{ not_exists: { table: "leads", where: { thread: "{{input.thread}}" } } }],
        do: [
          { insert: "leads", values: { thread: "{{input.thread}}", email: "{{input.email}}", name: "{{input.name}}", assigned_to: "{{input.owner}}" }, as: "lead" },
          { schedule: "follow_up", subject: "{{inserted.lead.id}}", in: "P1D" },
        ],
      },
      record_reply: {
        description: "Note that the lead replied.",
        input: { thread: { type: "text", required: true, max: 64, source: "gmail" } },
        roles: { system: "all" },
        do: [{ upsert: "leads", on: "thread", values: { thread: "{{input.thread}}", stage: "replied" } }],
      },
      send_follow_up: {
        description: "Email the lead once if they haven't replied.",
        input: { lead_id: { type: "ref", table: "leads", required: true } },
        roles: { system: "all" },
        subject: "lead_id",
        require: [
          { where: { stage: "new" }, message: "The lead replied." },
          { not_optedout: "{{subject.email}}", message: "The lead opted out." },
        ],
        do: [{ email: { from: "{{subject.assigned_to}}", to: "{{subject.email}}", subject: "Following up", body, ...(inThread ? { thread: "{{subject.thread}}" } : {}) } }],
      },
    },
    jobs: { follow_up: { description: "Follow up a day after a lead arrives.", action: "send_follow_up", subject: "leads" } },
    automations: {
      new_lead: { on: "gmail.message", match: { from: "zillow\\.com" }, extract: { name: "Name:\\s*(.+)" }, action: { name: "create_lead", input: { thread: "{{message.thread_id}}", email: "{{message.from_email}}", name: "{{name}}", owner: "{{mailbox}}" } } },
      lead_reply: { on: "gmail.reply", action: { name: "record_reply", input: { thread: "{{message.thread_id}}" } } },
    },
  });
  const lead = (id: string, from = "Zillow <leads@zillow.com>") => ({ id, threadId: `t-${id}`, from, subject: "New lead", body: "Name: Grace Hopper", internalDate: Date.now() + 1000 });

  async function ready(opts: { send?: boolean; live?: boolean; newThread?: boolean } = {}) {
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const publish = (rules: unknown) => publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
    const res = await publish(RULES(undefined, !opts.newThread));
    expect(res.status, await res.clone().text()).toBe(200);
    g.scope = `openid ${READ} ${SEND}`;
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, send: opts.send ?? true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    if (opts.live) {
      await call(`/_api/admin/features/gmail_live_send/users`, { as: OWNER, method: "POST", json: { email: s.me } });
      expect((await call(`/_api/admin/gmail/apps/${s.siteId}/automations/action:send_follow_up`, { as: s.me, method: "PATCH", json: { mode: "live" } })).status).toBe(200);
    }
    await tick(); // cursor
    const { runJobs } = await import("../src/appdata/jobs");
    const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(s.siteId).first<{ site_key: string }>())!.site_key;
    const jobs = async () => (await env.APPDATA_0!.prepare("SELECT job, status, reason FROM _jobs WHERE site_key = ? AND job = 'follow_up' ORDER BY created_at").bind(key).all<{ status: string; reason: string | null }>()).results;
    const runDue = async () => {
      await env.APPDATA_0!.prepare("UPDATE _jobs SET due_at = ? WHERE site_key = ? AND status = 'pending'").bind(Date.now() - 1000, key).run();
      await runJobs(env);
    };
    const skips = async () => (await env.APPDATA_0!.prepare(`SELECT vals FROM "a_${key}" WHERE outcome = 'email_skipped'`).all<{ vals: string }>()).results.map((r) => JSON.parse(r.vals).reason as string);
    return { ...s, publish, jobs, runDue, skips, key };
  }

  it("a new lead's follow-up runs a day later as a dry run, threaded, and shows on the Gmail page", async () => {
    const x = await ready();
    arrive(lead("a1"));
    await tick();
    expect((await x.jobs()).map((j) => j.status)).toEqual(["pending"]);
    await x.runDue();
    expect((await x.jobs()).map((j) => j.status)).toEqual(["done"]);
    const [o] = await env.DB.prepare("SELECT * FROM outbox WHERE site_id = ?").bind(x.siteId).all<Record<string, string>>().then((r) => r.results);
    expect(o).toMatchObject({ status: "dry_run", to_email: "leads@zillow.com", subject: "Following up", body: "Hi Grace Hopper, are you still looking?", thread_id: "t-a1", automation: "action:send_follow_up" });
    await tick();
    expect(g.sent).toHaveLength(0);
    const page = await (await call("/app/connected/gmail", { as: x.me })).text();
    expect(page).toContain("send_follow_up");
    expect(page).toContain("emails as a dry run");
  });

  it("sends for real once turned live, in the lead's thread", async () => {
    const x = await ready({ live: true });
    arrive(lead("b1"));
    await tick();
    await x.runDue();
    await tick();
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.threadId).toBe("t-b1");
    const raw = atob(g.sent[0]!.raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(raw).toContain("To: leads@zillow.com");
    expect(raw).toContain("Subject: Following up");
    // A second run of the job's action (a retry) doesn't send again.
    await x.runDue();
    await tick();
    expect(g.sent).toHaveLength(1);
  });

  it("a reply stops the follow-up, and a reply asking to stop opts the sender out", async () => {
    const x = await ready({ live: true });
    arrive(lead("c1"));
    await tick();
    // The lead replies before the follow-up: it's skipped with the action's message.
    arrive({ id: "c1-r", threadId: "t-c1", from: "Zillow <leads@zillow.com>", subject: "Re: New lead", body: "Please unsubscribe me.", internalDate: Date.now() + 2000 });
    await tick();
    await x.runDue();
    expect(await x.jobs()).toEqual([expect.objectContaining({ status: "skipped", reason: "The lead replied." })]);
    expect(g.sent).toHaveLength(0);
    const out = await env.DB.prepare("SELECT email, by FROM optouts WHERE site_id = ?").bind(x.siteId).all().then((r) => r.results);
    expect(out).toEqual([{ email: "leads@zillow.com", by: "formelab:reply" }]);
    // Another lead from the same address: the opt-out stops it.
    arrive(lead("c2"));
    await tick();
    await x.runDue();
    expect((await x.jobs())[1]).toMatchObject({ status: "skipped", reason: "The lead opted out." });
    // The owner sees the list and can take the address off it; nobody else can.
    expect((await call(`/_api/admin/sites/${x.siteId}/optouts`, { as: OWNER })).status).toBe(404);
    const list = await (await call(`/_api/admin/sites/${x.siteId}/optouts`, { as: x.me })).json<{ optouts: { email: string }[] }>();
    expect(list.optouts.map((o) => o.email)).toEqual(["leads@zillow.com"]);
    expect((await call(`/_api/admin/sites/${x.siteId}/optouts/${encodeURIComponent("leads@zillow.com")}`, { as: x.me, method: "DELETE" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM optouts WHERE site_id = ?").bind(x.siteId).first<{ n: number }>())!.n).toBe(0);
  });

  it("an email that starts a new thread: a reply there asking to stop is noticed too", async () => {
    const x = await ready({ live: true, newThread: true });
    arrive(lead("n1"));
    await tick();
    await x.runDue();
    await tick();
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.threadId).toBeUndefined();
    arrive({ id: "n1-r", threadId: "t-new", from: "Zillow <leads@zillow.com>", subject: "Re: Following up", body: "Stop emailing me please.", internalDate: Date.now() + 3000 });
    await tick();
    expect(await env.DB.prepare("SELECT email, by FROM optouts WHERE site_id = ?").bind(x.siteId).all().then((r) => r.results)).toEqual([{ email: "leads@zillow.com", by: "formelab:reply" }]);
  });

  it("an email only goes into a thread the app already handled in that mailbox", async () => {
    const x = await ready({ live: true });
    arrive(lead("p1"));
    await tick();
    // Someone points the lead at another conversation in the owner's mailbox.
    const { key } = x;
    await env.APPDATA_0!.prepare(`UPDATE "t_${key}_leads" SET thread = 'private-thread'`).run();
    await x.runDue();
    await tick();
    expect(g.sent).toHaveLength(0);
    expect(await x.skips()).toEqual(["Not sent: that thread isn't one this app handled in that mailbox"]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_threads WHERE thread_id = 'private-thread'").first()).toEqual({ n: 0 });
  });

  it("the outbox never sends to an opted-out address, from an action or a Gmail reply step", async () => {
    const x = await ready({ live: true });
    arrive(lead("d1"));
    await tick();
    await x.runDue();
    expect((await env.DB.prepare("SELECT status FROM outbox WHERE site_id = ?").bind(x.siteId).first<{ status: string }>())!.status).toBe("pending");
    const { addOptOut } = await import("../src/appdata/sending");
    await addOptOut(env, x.siteId, "LEADS@zillow.com", "Asked by phone", x.me);
    await tick();
    expect(g.sent).toHaveLength(0);
    expect(await env.DB.prepare("SELECT status, error FROM outbox WHERE site_id = ?").bind(x.siteId).first()).toEqual({ status: "cancelled", error: "Opted out" });
  });

  it("an email whose mailbox can't send is skipped, the action still runs, and the owner is told", async () => {
    const x = await ready({ send: false });
    arrive(lead("e1"));
    await tick();
    await x.runDue();
    expect((await x.jobs())[0]).toMatchObject({ status: "done" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE site_id = ?").bind(x.siteId).first()).toEqual({ n: 0 });
    expect(await x.skips()).toEqual(["Not sent: the app isn't allowed to send from it"]);
  });

  it("changing an action that emails needs the mailbox owner's approval again", async () => {
    const x = await ready();
    expect((await x.publish(RULES("Hello {{subject.name}}, a new text"))).status).toBe(200);
    expect(await (await call("/app/connected/gmail", { as: x.me })).text()).toContain("Approve changes");
    arrive(lead("f1"));
    await tick();
    // Nothing runs until the owner approves: no lead, no follow-up.
    expect(await runs(x.siteId)).toEqual([]);
    expect(await x.jobs()).toEqual([]);
    const c = await mailbox(x.me);
    // Approval of a stale page is refused; the page's current hash is accepted.
    expect((await grant(x.me, c.id, x.siteId, { approve: "0".repeat(64) })).status).toBe(409);
    expect((await grant(x.me, c.id, x.siteId, { approve: await shownHash(x.me, x.siteId) })).status).toBe(200);
    arrive(lead("f2"));
    await tick();
    expect((await x.jobs()).map((j) => j.status)).toEqual(["pending"]);
  });
  it("an app without emailing actions keeps its earlier approval (no re-approval on deploy)", async () => {
    const { automationsHash } = await import("../src/automationspec");
    const { approvalHash, siteAutomations } = await import("../src/gmail");
    const s = await setup();
    const site = (await env.DB.prepare("SELECT * FROM sites WHERE id = ?").bind(s.siteId).first())!;
    expect(await approvalHash(env, site as never)).toBe(await automationsHash(await siteAutomations(env, site as never)));
  });
});

describe("Gmail import: past emails into an app (FL-04)", { timeout: 30_000 }, () => {
  const DAY = 86_400_000;
  const RULES = {
    tables: {
      leads: {
        owner_column: "assigned_to",
        columns: {
          assigned_to: { type: "email" },
          thread: { type: "text", max: 64, unique: true, source: "gmail" },
          email: { type: "email", source: "gmail" },
          name: { type: "text", max: 120, source: "gmail" },
          stage: { type: "text", enum: ["new", "replied"], default: "new" },
        },
        access: { read: { agent: "own" } },
      },
    },
    actions: {
      create_lead: {
        description: "Make a lead from an email, welcome them and follow up in a day.",
        input: { thread: { type: "text", required: true, max: 64, source: "gmail" }, email: { type: "email", source: "gmail" }, name: { type: "text", max: 120, source: "gmail" }, owner: { type: "email" } },
        roles: { system: "all" },
        require: [{ not_exists: { table: "leads", where: { thread: "{{input.thread}}" } } }],
        do: [
          { insert: "leads", values: { thread: "{{input.thread}}", email: "{{input.email}}", name: "{{input.name}}", assigned_to: "{{input.owner}}" }, as: "lead" },
          { email: { from: "{{input.owner}}", to: "{{input.email}}", subject: "Thanks", body: "Hi {{input.name}}", thread: "{{input.thread}}" } },
          { schedule: "follow_up", subject: "{{inserted.lead.id}}", in: "P1D" },
        ],
      },
      touch: { description: "Follow up.", input: { lead_id: { type: "ref", table: "leads", required: true } }, roles: { system: "all" }, subject: "lead_id", do: [{ update: "subject", set: { stage: "new" } }] },
    },
    jobs: { follow_up: { description: "Follow up a day later.", action: "touch", subject: "leads" } },
    automations: {
      new_lead: { on: "gmail.message", match: { from: "zillow\\.com" }, extract: { name: "Name:\\s*(.+)" }, action: { name: "create_lead", input: { thread: "{{message.thread_id}}", email: "{{message.from_email}}", name: "{{name}}", owner: "{{mailbox}}" } } },
      lead_reply: { on: "gmail.reply", save: { table: "leads", upsert_on: "thread", values: { thread: "{{message.thread_id}}", stage: "replied" } } },
    },
  };
  const ago = (days: number) => Date.now() - days * DAY;
  const old = (id: string, thread: string, days: number, from: string, body: string, labelIds?: string[]) => ({ id, threadId: thread, from, subject: "New lead", body, internalDate: ago(days), ...(labelIds ? { labelIds } : {}) });

  async function ready() {
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const publish = (rules: unknown) => publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
    expect((await publish(RULES)).status).toBe(200);
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    await tick(); // the live cursor
    const key = (await env.DB.prepare("SELECT site_key FROM app_data WHERE site_id = ?").bind(s.siteId).first<{ site_key: string }>())!.site_key;
    const leads = async () => (await env.APPDATA_0!.prepare(`SELECT thread, name, stage, created_by, _version FROM "t_${key}_leads" ORDER BY thread`).all<Record<string, string | number>>()).results;
    const imports = async () => (await (await call("/_api/admin/gmail/imports", { as: s.me })).json<{ imports: Record<string, unknown>[] }>()).imports;
    const check = (json: unknown, as = s.me) => call(`/_api/admin/gmail/mailboxes/${c.id}/apps/${s.siteId}/imports`, { as, method: "POST", json });
    /** Ticks until the import is no longer working (at most 30 ticks). */
    const settle = async (id: string) => {
      for (let i = 0; i < 30; i++) {
        const r = (await imports()).find((x) => x.id === id)!;
        if (!["listing", "running", "undoing"].includes(r.status as string)) return r;
        await tick();
      }
      throw new Error("import didn't finish");
    };
    const jobs = async () => (await env.APPDATA_0!.prepare("SELECT COUNT(*) AS n FROM _jobs WHERE site_key = ? AND job = 'follow_up'").bind(key).first<{ n: number }>())!.n;
    return { ...s, c, key, leads, imports, check, settle, jobs, publish };
  }

  it("imports what the mailbox sent in an imported conversation", async () => {
    const s = await ready();
    const mine = { on: "gmail.sent", save: { table: "leads", upsert_on: "thread", values: { thread: "{{message.thread_id}}", stage: "replied" } } };
    expect((await s.publish({ ...RULES, automations: { ...RULES.automations, mine } })).status).toBe(200);
    expect((await grant(s.me, s.c.id, s.siteId, { approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    pastMail();
    const res = await s.check({ after: ago(30), senders: ["zillow.com"] });
    expect(res.status, await res.clone().text()).toBe(200);
    const { id } = await res.json<{ id: string }>();
    const r = await s.settle(id);
    expect((r.report as { automations: Record<string, { matched: number }> }).automations.mine?.matched).toBe(1);
  });

  function pastMail() {
    g.past = [
      old("z1", "t-z1", 10, "Zillow <leads@zillow.com>", "Name: Ada Lovelace"),
      old("z1-me", "t-z1", 9.5, `Me <${g.account}>`, "Sure, Saturday?", ["SENT"]),
      old("z1-r", "t-z1", 9, "Zillow <leads@zillow.com>", "Saturday works"),
      old("z2", "t-z2", 5, "Zillow <ann@zillow.com>", "Name: Ann Example"),
      old("z2-r", "t-z2", 4, "Zillow <ann@zillow.com>", "Please unsubscribe me.\n\nOn Mon someone wrote:\n> Name: Ann"),
      old("o1", "t-o1", 3, "Friend <friend@example.com>", "Name: Not a lead"),
      old("z3", "t-z3", 40, "Zillow <late@zillow.com>", "Name: Too Old"),
    ];
  }

  it("checks first with no writes, then imports: one lead per thread, replies applied, an old opt-out kept, nothing sent or scheduled", async () => {
    const x = await ready();
    pastMail();
    const res = await x.check({ after: ago(30), senders: ["zillow.com"] });
    expect(res.status, await res.clone().text()).toBe(200);
    const { id } = await res.json<{ id: string }>();
    const dry = await x.settle(id);
    expect(dry).toMatchObject({ mode: "dry_run", status: "done", listed: 2, canImport: true });
    const report = dry.report as { automations: Record<string, { matched: number; ran: number }>; dropped: Record<string, number>; optouts: number };
    expect(report.automations.new_lead).toMatchObject({ matched: 2, ran: 2 });
    expect(report.dropped).toEqual({ email: 2, notify: 0, schedule: 2 });
    expect(report.optouts).toBe(1);
    expect(dry.samples).toEqual([
      { automation: "new_lead", name: "Ada Lovelace" },
      { automation: "new_lead", name: "Ann Example" },
    ]);
    // A check writes nothing at all.
    expect(await x.leads()).toEqual([]);
    expect(await x.jobs()).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM optouts WHERE site_id = ?").bind(x.siteId).first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM gmail_threads WHERE site_id = ?").bind(x.siteId).first()).toEqual({ n: 0 });

    const start = await call(`/_api/admin/gmail/imports/${id}/start`, { as: x.me, method: "POST" });
    expect(start.status, await start.clone().text()).toBe(200);
    const done = await x.settle((await start.json<{ id: string }>()).id);
    expect(done).toMatchObject({ mode: "import", status: "done", added: 2, failed: 0 });
    expect(await x.leads()).toEqual([
      expect.objectContaining({ thread: "t-z1", name: "Ada Lovelace", stage: "replied" }),
      expect.objectContaining({ thread: "t-z2", name: "Ann Example", stage: "replied" }),
    ]);
    expect((await x.leads())[0]!.created_by).toMatch(/^formelab:import:gi_/);
    // Imports never email, notify or schedule (decision 4).
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE site_id = ?").bind(x.siteId).first()).toEqual({ n: 0 });
    expect(await x.jobs()).toBe(0);
    expect(await env.DB.prepare("SELECT email, by FROM optouts WHERE site_id = ?").bind(x.siteId).all().then((r) => r.results)).toEqual([{ email: "ann@zillow.com", by: "formelab:import" }]);
    // The examples went when the import started; Activity has the summary.
    expect((await x.imports()).find((i) => i.id === id)!.samples).toEqual([]);
    expect(await env.DB.prepare("SELECT action FROM audit WHERE action = 'gmail_import_done' AND detail LIKE ?").bind(`%${x.siteId}%`).first()).toBeTruthy();

    // A live reply later in an imported thread is a reply to the app.
    arrive({ id: "z1-live", threadId: "t-z1", from: "Zillow <leads@zillow.com>", subject: "Re", body: "Still interested", internalDate: Date.now() + 1000 });
    await tick();
    expect((await runs(x.siteId)).at(-1)).toMatchObject({ trigger: "gmail.reply", status: "done", automation: "lead_reply" });

    // Running it all again adds nothing.
    const again = await (await x.check({ after: ago(30), senders: ["zillow.com"] })).json<{ id: string }>();
    const second = await x.settle(again.id);
    expect((second.report as { alreadyHandled: number }).alreadyHandled).toBe(2);
    const imp2 = await (await call(`/_api/admin/gmail/imports/${again.id}/start`, { as: x.me, method: "POST" })).json<{ id: string }>();
    await x.settle(imp2.id);
    expect(await x.leads()).toHaveLength(2);
  });

  it("refuses what it shouldn't do: too far back, live mail's dates, someone else's mailbox, bad senders, importing without a fresh check", async () => {
    const x = await ready();
    expect((await x.check({ after: ago(91), senders: ["zillow.com"] })).status).toBe(400);
    expect((await x.check({ after: Date.now() + DAY, senders: ["zillow.com"] })).status).toBe(400);
    expect((await x.check({ after: ago(30), senders: [] })).status).toBe(400);
    expect((await x.check({ after: ago(30), senders: ["zillow.com) OR (anything"] })).status).toBe(400);
    expect((await x.check({ after: ago(30), senders: ["zillow.com"], automations: ["nope"] })).status).toBe(400);
    const stranger = `eve-${uniq()}@joinax.com`;
    await call("/_api/admin/whoami", { as: stranger });
    expect((await x.check({ after: ago(30), senders: ["zillow.com"] }, stranger)).status).toBe(404);

    pastMail();
    const { id } = await (await x.check({ after: ago(30), senders: ["zillow.com"] })).json<{ id: string }>();
    // One at a time per mailbox, and a check still running can't be imported.
    expect((await x.check({ after: ago(30), senders: ["zillow.com"] })).status).toBe(409);
    expect((await call(`/_api/admin/gmail/imports/${id}/start`, { as: x.me, method: "POST" })).status).toBe(409);
    await x.settle(id);
    expect((await call(`/_api/admin/gmail/imports/${id}/start`, { as: stranger, method: "POST" })).status).toBe(404);
    // The app's rules changed since the check: check again.
    expect((await x.publish({ ...RULES, automations: { ...RULES.automations, lead_reply: { ...RULES.automations.lead_reply, match: { body: "." } } } })).status).toBe(200);
    expect((await call(`/_api/admin/gmail/imports/${id}/start`, { as: x.me, method: "POST" })).status).toBe(409);
    // A check older than a day can't be imported.
    await grant(x.me, x.c.id, x.siteId, { approve: await shownHash(x.me, x.siteId) });
    const fresh = await (await x.check({ after: ago(30), senders: ["zillow.com"] })).json<{ id: string }>();
    await x.settle(fresh.id);
    await env.DB.prepare("UPDATE gmail_imports SET finished_at = ? WHERE id = ?").bind(Date.now() - 2 * DAY, fresh.id).run();
    expect((await call(`/_api/admin/gmail/imports/${fresh.id}/start`, { as: x.me, method: "POST" })).status).toBe(409);
  });

  it("pages through many threads, pauses and resumes, and a thread whose worker stopped is done once", async () => {
    const x = await ready();
    g.threadPageSize = 2;
    g.past = Array.from({ length: 5 }, (_, i) => old(`p${i}`, `t-p${i}`, 20 - i, `Zillow <p${i}@zillow.com>`, `Name: Person ${i}`));
    const { id: checkId } = await (await x.check({ after: ago(30), senders: ["zillow.com"] })).json<{ id: string }>();
    expect(await x.settle(checkId)).toMatchObject({ listed: 5, status: "done" });
    const { id } = await (await call(`/_api/admin/gmail/imports/${checkId}/start`, { as: x.me, method: "POST" })).json<{ id: string }>();
    await tick(); // first page listed
    expect((await call(`/_api/admin/gmail/imports/${id}`, { as: x.me, method: "PATCH", json: { paused: true } })).status).toBe(200);
    await tick();
    await tick();
    expect((await x.imports()).find((i) => i.id === id)).toMatchObject({ status: "paused", listed: 2 });
    // AI tools see the progress (counts only) in the mailbox's status.
    const { gmailStatus } = await import("../src/automations");
    const st = await gmailStatus(env, x.me);
    expect(st[0]!.apps[0]!.import).toEqual({ mode: "import", status: "paused", threads: 2, done: 0, added: 0, updated: 0 });
    expect((await call(`/_api/admin/gmail/imports/${id}`, { as: x.me, method: "PATCH", json: { paused: false } })).status).toBe(200);
    await tick(); // second page
    // A worker that stopped mid-thread: its lease runs out and the thread is done again, once.
    await env.DB.prepare("UPDATE gmail_import_threads SET status = 'running', lease_until = ? WHERE import_id = ? AND seq = 0").bind(Date.now() - 1, id).run();
    const done = await x.settle(id);
    expect(done).toMatchObject({ status: "done", listed: 5, failed: 0 });
    expect(await x.leads()).toHaveLength(5);
  });

  it("the browser test plan's fixture checks as the plan says: two leads, a reply, an opt-out, a skipped email", async () => {
    expect(() => parseRules(new TextEncoder().encode(JSON.stringify(IMPORT_FIXTURE)))).not.toThrow();
    const x = await ready();
    // The plan answers "Publish anyway" to the invite question; the roles don't matter here.
    const { default_role: _d, manage_roles: _m, ...rules } = IMPORT_FIXTURE;
    expect((await x.publish(rules)).status).toBe(200);
    expect((await grant(x.me, x.c.id, x.siteId, { approve: await shownHash(x.me, x.siteId) })).status).toBe(200);
    g.past = [
      old("q1", "t-q1", 10, "Lead <lead@example.com>", "Name: Test Lead 1"),
      { ...old("q2", "t-q2", 8, "Lead <lead@example.com>", "Name: Test Lead 2"), subject: "QA lead" },
      { ...old("q2-r", "t-q2", 7, "Lead <lead@example.com>", "Saturday works"), subject: "Re: QA lead" },
      { ...old("q3", "t-q3", 6, "Lead <lead@example.com>", "Name: Test Lead 3"), subject: "QA lead" },
      { ...old("q3-r", "t-q3", 5, "Lead <lead@example.com>", "Please unsubscribe me."), subject: "Re: QA lead" },
      { ...old("h1", "t-h1", 4, "Lead <lead@example.com>", "Just saying hello"), subject: "Hello" },
    ].map((m) => (m.subject === "New lead" ? { ...m, subject: "QA lead" } : m));
    const page = await (await call("/app/connected/gmail", { as: x.me })).text();
    expect(page).toContain('value="zillow.com"');
    const res = await x.check({ after: ago(30), senders: ["example.com"] });
    expect(res.status, await res.clone().text()).toBe(200);
    const dry = await x.settle((await res.json<{ id: string }>()).id);
    expect(dry).toMatchObject({ status: "done", listed: 4 });
    const report = dry.report as { automations: Record<string, { matched: number; updated: number }>; optouts: number; noMatch: number };
    expect(report.automations.new_lead).toMatchObject({ matched: 3 });
    expect(report.automations.lead_reply).toMatchObject({ matched: 2 });
    expect(report.optouts).toBe(1);
    expect(report.noMatch).toBe(1);
  });

  it("undo removes the rows an import added that nobody changed, and keeps the rest", async () => {
    const x = await ready();
    pastMail();
    const { id: checkId } = await (await x.check({ after: ago(30), senders: ["zillow.com"] })).json<{ id: string }>();
    await x.settle(checkId);
    const { id } = await (await call(`/_api/admin/gmail/imports/${checkId}/start`, { as: x.me, method: "POST" })).json<{ id: string }>();
    await x.settle(id);
    // Someone works one lead: it's no longer the import's to take back.
    await env.APPDATA_0!.prepare(`UPDATE "t_${x.key}_leads" SET _version = _version + 1, updated_by = 'agent@example.com' WHERE thread = 't-z1'`).run();
    // The Gmail page shows the import with its Undo button, and the check form.
    const page = await (await call("/app/connected/gmail", { as: x.me })).text();
    expect(page).toContain("Import past emails");
    expect(page).toContain("Check first");
    expect(page).toContain("Undo import");
    expect(page).toContain('value="zillow.com"');
    expect(page).not.toContain("\u2014");
    // Someone no longer on the app can't reach into its tables, even to take back their own import.
    await env.DB.prepare("UPDATE sites SET owner_email = 'someone-else@example.com' WHERE id = ?").bind(x.siteId).run();
    expect((await call(`/_api/admin/gmail/imports/${id}/undo`, { as: x.me, method: "POST" })).status).toBe(403);
    await env.DB.prepare("UPDATE sites SET owner_email = ? WHERE id = ?").bind(x.me, x.siteId).run();
    // Only the mailbox's owner can undo, and only a finished import.
    expect((await call(`/_api/admin/gmail/imports/${id}/undo`, { as: OWNER, method: "POST" })).status).toBe(404);
    expect((await call(`/_api/admin/gmail/imports/${checkId}/undo`, { as: x.me, method: "POST" })).status).toBe(409);
    expect((await call(`/_api/admin/gmail/imports/${id}/undo`, { as: x.me, method: "POST" })).status).toBe(200);
    const undone = await x.settle(id);
    expect(undone).toMatchObject({ status: "undone" });
    expect((undone.report as { kept: number }).kept).toBe(1);
    expect((await x.leads()).map((l) => l.thread)).toEqual(["t-z1"]);
  });
});

describe("asksToStop", () => {
  it("counts a reply that asks to stop, in the person's own words only", async () => {
    const { asksToStop } = await import("../src/appdata/sending");
    const reply = (body: string, subject = "Re: Your question") => asksToStop(`${subject}\n${body}`);
    for (const yes of ["stop", "STOP", "Stop.", "stop!", '"stop"', "Please stop", "Stop, please", "stop thanks", "  stop  \r\n", "Hi,\n\nStop\n\nPat", "Stop\n\nSent from my iPhone", 'Stop\n\nOn Tue, Dec 30, 2026 at 5:00 PM Ramzy wrote:\n> Friday?', "unsubscribe", "please stop emailing me"]) expect(reply(yes), yes).toBe(true);
    for (const no of [
      "Can I stop by on Friday?",
      "Stop by any time",
      "Don't stop looking for me",
      "Is there a bus stop?\nThanks",
      "Yes please",
      'Yes!\n\nOn Tue, Dec 30, 2026 at 5:00 PM Ramzy wrote:\n> Reply "stop" and we won\'t email you again.\n> stop',
      // Outlook quotes without ">".
      'Friday works.\n\nFrom: Ramzy\nSubject: Your question\nReply "stop" and we won\'t email you again.',
      "One\nTwo\nThree\nstop",
    ]) expect(reply(no), no).toBe(false);
    expect(reply("See you Friday", "Stop")).toBe(false);
  });
});

describe("senderVerified", () => {
  const v = (auth: string, from = "leads@zillow.com") => senderVerified({ headers: [{ name: "Authentication-Results", value: auth }] } as never, from);
  it("trusts only Google's own passing check for the From domain", () => {
    expect(v("mx.google.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=zillow.com")).toBe(true);
    expect(v("mx.google.com; dkim=pass header.i=@zillow.com header.s=s1")).toBe(true);
    expect(v("mx.google.com; dkim=pass header.i=@mail.zillow.com", "a@mail.zillow.com")).toBe(true);
    expect(v("mx.google.com; spf=pass smtp.mailfrom=bounce@zillow.com")).toBe(true);
    expect(v("mx.google.com; dkim=pass header.i=@evil.example; spf=pass smtp.mailfrom=x@evilzillow.com; dmarc=fail")).toBe(false);
    expect(v("mx.google.com; dkim=fail header.i=@zillow.com")).toBe(false);
    expect(v("evil.example; dmarc=pass")).toBe(false);
    expect(v("mx.google.com; spf=softfail smtp.mailfrom=dmarc=pass@evil.example; dmarc=fail header.from=zillow.com")).toBe(false);
    expect(v("mx.google.com; spf=neutral (dmarc=pass) smtp.mailfrom=x@evil.example")).toBe(false);
    expect(v('mx.google.com; spf=neutral reason="dmarc=pass" smtp.mailfrom=x@evil.example')).toBe(false);
    expect(v("mx.google.com; dkim=pass header.i=@zillow.com; dmarc=fail header.from=zillow.com")).toBe(false);
    expect(v("mx.google.com; dmarc=pass header.from=evil.example")).toBe(false);
    expect(senderVerified(undefined, "leads@zillow.com")).toBe(false);
  });
  it("reads the From address outside quoted names, comments and encoded words", () => {
    const from = (value: string) => parseMessage({ id: "m", threadId: "t", payload: { headers: [{ name: "From", value }, { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=zillow.com" }] } } as never);
    expect(from('"<leads@zillow.com>" <mallory@zillow.com>')).toMatchObject({ fromEmail: "mallory@zillow.com", fromName: "<leads@zillow.com>" });
    expect(from("=?utf-8?q?=3Cleads@zillow.com=3E?= <mallory@evil.example>")).toMatchObject({ fromEmail: "mallory@evil.example", fromName: "<leads@zillow.com>", senderVerified: false });
    expect(from("leads@zillow.com (Leads <x@evil.example>)")).toMatchObject({ fromEmail: "leads@zillow.com", senderVerified: true });
    expect(from("Zillow <leads@zillow.com>, Mallory <mallory@zillow.com>").senderVerified).toBe(false);
    expect(from('(note <x@evil.example>) "a(b" <leads@zillow.com>')).toMatchObject({ fromEmail: "leads@zillow.com", senderVerified: true });
    expect(from('(note " ) <x@evil.example>) "a(b" <leads@zillow.com>').senderVerified).toBe(false); // the comment ends at its first ")"
    expect(from('"Leads\\" <x@evil.example>" <leads@zillow.com>')).toMatchObject({ fromEmail: "leads@zillow.com" });
    for (const v of ['"open <leads@zillow.com>', "(open <leads@zillow.com>", "Leads <leads@zillow.com> )", "<a@zillow.com> <leads@zillow.com>"]) expect(from(v).senderVerified).toBe(false);
    expect(from('"Zillow, Inc." <leads@zillow.com>')).toMatchObject({ fromEmail: "leads@zillow.com", fromName: "Zillow, Inc.", senderVerified: true });
  });
});

describe("Gmail: AI tools and email details (docs/specs/2026-12-29-ai-email-access.md)", { timeout: 30_000 }, () => {
  it("shows gmail columns to AI tools only while every source mailbox allows it", async () => {
    const { aiMaySeeMail, rememberMailSource } = await import("../src/gmailai");
    const { visibleColumns } = await import("../src/appdata/db");
    const { getSiteById } = await import("../src/sites");
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const rules = {
      tables: { leads: { columns: { stage: { type: "text", max: 20 }, email: { type: "email", source: "gmail" } }, access: {} } },
      automations: { new_lead: { on: "gmail.message", save: { table: "leads", values: { email: "{{message.from_email}}" } } } },
    };
    const res = await publishZip(s.me, s.ns, "mail", { "index.html": ICON_PAGE("mail"), "formelab.json": JSON.stringify(rules) });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await res.json<{ site: { id: string } }>()).site.id;
    await connect(s.me);
    const c = await mailbox(s.me);
    const put = async (body: unknown) => call(`/_api/admin/gmail/mailboxes/${c.id}/apps/${id}`, { as: s.me, method: "PUT", json: body });
    const hash = await shownHash(s.me, id);
    expect((await put({ read: true, background: true, approve: hash })).status).toBe(200);
    const site = (await getSiteById(env, id))!;

    // Flag off: the choice isn't offered.
    expect((await put({ ai: true })).status).toBe(403);
    expect((await call(`/_api/admin/features/gmail_ai_read/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(false);
    expect((await put({ ai: "yes" })).status).toBe(400);
    expect((await put({ ai: true })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(true);

    // Another mailbox that fed the app and hasn't said yes keeps AI tools out.
    await rememberMailSource(env, id, "agent@joinax.com", "agent@joinax.com");
    expect(await aiMaySeeMail(env, site)).toBe(false);
    await env.DB.prepare("DELETE FROM app_mail_sources WHERE site_id = ? AND owner = 'agent@joinax.com'").bind(id).run();

    // The page inside the app asks first: one button only shows the question, which starts on Cancel.
    const appPage = async (query = "") => (await call(`/app-gmail/${site.host_label}${query}`, { as: s.me })).text();
    expect((await put({ ai: false })).status).toBe(200);
    expect(await appPage()).toContain(`name="confirm" value="ai-${c.id}"`);
    expect(await appPage()).not.toContain('value="ai_on"');
    const asked = await appPage(`?confirm=ai-${c.id}`);
    expect(asked).toContain("<button autofocus>Cancel</button>");
    expect(asked).toContain('value="ai_on"');
    expect(await aiMaySeeMail(env, site)).toBe(false);
    expect((await put({ ai: true })).status).toBe(200);
    expect(await appPage(`?focus=ai-${c.id}`)).toContain("<button autofocus>Stop AI tools seeing email from");

    // The choice is the mailbox owner's to take back, and it stays in Activity.
    expect((await put({ ai: false })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(false);
    const page = await (await call(`/app/apps/${id}/activity`, { as: s.me })).text();
    expect(page).toContain("Let AI tools see email details from");
    expect(page).toContain("Stopped AI tools seeing email details from");

    // Stopping the app's use of the mailbox takes the yes back; taking it back works without a grant.
    expect((await put({ ai: true })).status).toBe(200);
    expect((await put({ read: false, send: false, background: false })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(false);
    expect((await put({ read: true, background: true, approve: hash })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(false);
    expect((await put({ read: false, send: false, background: false })).status).toBe(200);
    expect((await put({ ai: false })).status).toBe(200);

    // So does disconnecting it.
    expect((await put({ read: true, background: true, approve: hash })).status).toBe(200);
    expect((await put({ ai: true })).status).toBe(200);
    expect((await call(`/_api/admin/gmail/mailboxes/${c.id}`, { as: s.me, method: "DELETE" })).status).toBe(200);
    expect(await aiMaySeeMail(env, site)).toBe(false);

    const table = { columns: { email: { type: "email", source: "gmail" } } } as never;
    const who = { manages: true, guest: false, email: s.me, role: null };
    expect(visibleColumns(table, { who, via: "ai", actor: s.me })).not.toContain("email");
    expect(visibleColumns(table, { who, via: "ai", mail: true, actor: s.me })).toContain("email");
  });
});

describe("Gmail: replies sent straight from Gmail (gmail.sent)", { timeout: 30_000 }, () => {
  const RULES = {
    tables: {
      messages: {
        columns: { thread: { type: "text", max: 64, source: "gmail" }, direction: { type: "text", max: 10 }, body: { type: "text", max: 64000, source: "gmail" } },
        access: {},
      },
    },
    automations: {
      lead: { on: "gmail.message", match: { from: "zillow" }, save: { table: "messages", values: { thread: "{{message.thread_id}}", direction: "in", body: "{{message.body}}" } } },
      mine: { on: "gmail.sent", save: { table: "messages", values: { thread: "{{message.thread_id}}", direction: "out", body: "{{message.body}}" } } },
    },
  };

  it("saves what the mailbox sends in the app's conversations, and reads no other sent mail", async () => {
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const res = await publishZip(s.me, s.ns, "talk", { "index.html": ICON_PAGE("talk"), "formelab.json": JSON.stringify(RULES) });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await res.json<{ site: { id: string } }>()).site.id;
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, id, { read: true, background: true, approve: await shownHash(s.me, id) })).status).toBe(200);
    await tick(); // cursor

    const at = () => Date.now() + 1000;
    const sent = (mid: string, threadId: string, body: string) => ({ id: mid, threadId, from: `Me <${s.me}>`, subject: "Re: New lead", body, internalDate: at(), labelIds: ["SENT"] });
    // The lead and the answer to it arrive in the same check; an unrelated sent email too.
    arrive({ id: "in1", threadId: "t-1", from: "Zillow <leads@zillow.com>", subject: "New lead", body: "Is it still free?", internalDate: at() });
    arrive(sent("out1", "t-1", "Yes, come see it Friday."));
    arrive(sent("private", "t-other", "Nothing to do with the app."));
    await tick();

    expect((await runs(id)).map((r) => [r.trigger, r.status, r.automation])).toEqual([["gmail.message", "done", "lead"], ["gmail.sent", "done", "mine"]]);
    expect(g.calls.some((x) => x.includes("/messages/private"))).toBe(false);
    arrive(sent("out2", "t-1", "Following up."));
    await tick();
    expect((await runs(id)).map((r) => r.trigger)).toEqual(["gmail.message", "gmail.sent", "gmail.sent"]);
  });

  it("leaves out an action's email when it runs on sent mail", async () => {
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const rules = {
      tables: { messages: { columns: { thread: { type: "text", max: 64, source: "gmail" } }, access: {} } },
      actions: {
        note: {
          description: "Note an email and answer it.",
          input: { thread: { type: "text", required: true, max: 64, source: "gmail" } },
          roles: { system: "all" },
          do: [{ insert: "messages", values: { thread: "{{input.thread}}" } }, { email: { from: "owner@joinax.com", to: "a@example.com", subject: "Hi", body: "Hi" } }],
        },
      },
      automations: {
        lead: { on: "gmail.message", match: { from: "zillow" }, save: { table: "messages", values: { thread: "{{message.thread_id}}" } } },
        mine: { on: "gmail.sent", action: { name: "note", input: { thread: "{{message.thread_id}}" } } },
      },
    };
    const res = await publishZip(s.me, s.ns, "noted", { "index.html": ICON_PAGE("noted"), "formelab.json": JSON.stringify(rules) });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await res.json<{ site: { id: string } }>()).site.id;
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, id, { read: true, background: true, approve: await shownHash(s.me, id) })).status).toBe(200);
    await tick();
    arrive({ id: "in9", threadId: "t-9", from: "Zillow <leads@zillow.com>", subject: "New lead", body: "Hi", internalDate: Date.now() + 1000 });
    arrive({ id: "out9", threadId: "t-9", from: `Me <${s.me}>`, subject: "Re", body: "Yes", internalDate: Date.now() + 1000, labelIds: ["SENT"] });
    await tick();
    expect((await runs(id)).map((r) => [r.trigger, r.status])).toEqual([["gmail.message", "done"], ["gmail.sent", "done"]]);
    expect(await outbox(id)).toEqual([]);
  });

  it("can't reply or notify", async () => {
    const s = await setup();
    const bad = { records: { lead: { prefix: "gmail:lead:", read: { owner: "all" } } }, automations: { mine: { on: "gmail.sent", notify: { title: "x" } } } };
    const res = await publishZip(s.me, s.ns, "talk", { "index.html": ICON_PAGE("talk"), "formelab.json": JSON.stringify(bad) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("can only save or run an action");
  });
});

describe("Gmail: an agent writes to a lead through an action", { timeout: 30_000 }, () => {
  const RULES = {
    default_role: "agent",
    tables: { leads: { columns: { stage: { type: "text", max: 20 }, email: { type: "email", source: "gmail" }, thread: { type: "text", max: 64, source: "gmail" } }, access: { read: { agent: "all" } } } },
    actions: {
      reply_to_lead: {
        description: "Reply to a lead with your own words.",
        input: { lead_id: { type: "ref", table: "leads", required: true }, message: { type: "text", required: true, max: 2000 } },
        roles: { agent: "all" },
        subject: "lead_id",
        do: [{ email: { from: "{{subject.created_by}}", to: "{{subject.email}}", subject: "Your question", body: "{{input.message}}", thread: "{{subject.thread}}" } }],
      },
    },
  };

  it("drafts the agent's words to the lead's address, in their thread", async () => {
    const { openDb, insert } = await import("../src/appdata/db");
    const { runAction } = await import("../src/appdata/actions");
    const { getSiteById, rulesOfSite } = await import("../src/sites");
    const s = await setup();
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const rules = JSON.parse(JSON.stringify(RULES).replace("{{subject.created_by}}", s.me));
    const res = await publishZip(s.me, s.ns, "agent", { "index.html": ICON_PAGE("agent"), "formelab.json": JSON.stringify(rules) });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await res.json<{ site: { id: string } }>()).site.id;
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, id, { read: true, background: true, approve: await shownHash(s.me, id) })).status).toBe(200);
    await env.DB.prepare("INSERT INTO gmail_threads (site_id, connection_id, thread_id, created_at) VALUES (?, ?, 't-7', ?)").bind(id, c.id, Date.now()).run();
    await env.DB.prepare("UPDATE connection_grants SET can_send = 1 WHERE connection_id = ?").bind(c.id).run();

    const site = (await getSiteById(env, id))!;
    const logic = (await rulesOfSite(env, site)) as never;
    const a = await openDb(env, site, logic);
    const made = await insert(a, { who: { manages: false, guest: false, email: null, role: null }, via: "automation", actor: "formelab:automation:x" }, "leads", { stage: "new", email: "lead@example.com", thread: "t-7" });
    const rowId = (made as { row: { id: string } }).row.id;
    await runAction({ env, site, logic, a, caller: { who: { manages: false, guest: false, email: s.me, role: "agent" }, via: "ai", actor: s.me } }, "reply_to_lead", { lead_id: rowId, message: "Friday at 5 works." });

    expect(await outbox(id)).toMatchObject([{ to_email: "lead@example.com", body: "Friday at 5 works.", thread_id: "t-7", status: "dry_run" }]);
  });
});

// Real inquiry formats (headers and layout as they reach a mailbox through a Google Group), with made-up people.
describe("Gmail: Reply-To and labels", { timeout: 30_000 }, () => {
  const LEAD = "Label_7", RECRUIT = "Label_1", ELM = "Label_20";
  const GROUP = "info@joinax.com";
  const at = () => Date.now() + 1000;
  const zillow = (id: string, x: Partial<Msg> = {}): Msg => ({ id, threadId: `t-${id}`, from: `"'Grace Hopper' via Agency  X Info" <${GROUP}>`, replyTo: "Grace Hopper <made-up-relay-1@convo.zillow.com>", subject: "Grace is requesting information about 12 Elm St #5B, Quincy, MA, 02169", body: "New message\nGrace Hopper says:\nI would like to schedule a tour.\nZillow, Inc.", internalDate: at(), labelIds: ["INBOX", LEAD], ...x });
  const apartments = (id: string): Msg => ({ id, threadId: `t-${id}`, from: `lead via Agency  X Info <${GROUP}>`, replyTo: "made-up-relay-2@privaterelay.appleid.com", subject: "You've received a new lead!", body: "New Lead!\nYou’ve just received a new lead for the following property:\n\n12 Elm Street, Boston, MA 02135\n\nSign in", internalDate: at(), labelIds: ["INBOX", LEAD] });
  const rent = (id: string): Msg => ({ id, threadId: `t-${id}`, from: '"Rent." <mail@e.rent.com>', replyTo: "noreply@rent.com", subject: " Ada Lovelace  is interested in 12 Elm St.", body: "͏ ͏ ͏\r\nAbout this lead\r\nProperty:\r\n12 Elm St unit 5B\r\nQuincy, MA 02169\r\n\r\nAbout Ada\r\nName:\r\nAda Lovelace\r\n\r\nPhone:\r\n(617) 555-0100\r\n\r\nEmail:\r\nada.l@example.com\r\n-----\r\nMessage:\r\nHello!", internalDate: at() });
  const direct = (id: string, x: Partial<Msg> = {}): Msg => ({ id, threadId: `t-${id}`, from: "Alan Turing <alan@example.com>", subject: "Showing request: 12 Elm St", body: "I'd love to see it this week.\nAlan\n617-555-0101", internalDate: at(), ...x });

  async function ready(rules: { automations: Record<string, unknown> } & Record<string, unknown> = LABELS_FIXTURE) {
    const s = await setup();
    g.labels = { [LEAD]: "Lead", [RECRUIT]: "Recruitment", [ELM]: "Rentals/12 Elm St" };
    expect((await call(`/_api/admin/features/app_tables/users`, { as: OWNER, method: "POST", json: { email: s.me } })).status).toBe(200);
    const res = await publishZip(s.me, s.ns, "crm", { "index.html": ICON_PAGE("crm"), "formelab.json": JSON.stringify(rules) });
    expect(res.status, await res.clone().text()).toBe(200);
    await connect(s.me);
    const c = await mailbox(s.me);
    expect((await grant(s.me, c.id, s.siteId, { read: true, background: true, approve: await shownHash(s.me, s.siteId) })).status).toBe(200);
    await tick(); // cursor
    const { openDb, select } = await import("../src/appdata/db");
    const rows = async (t: string) => (await select(await openDb(env, { id: s.siteId, owner_email: s.me }), { who: { manages: true, guest: false, email: s.me, role: null }, via: "app", actor: s.me }, t)).rows;
    return { ...s, cid: c.id, leads: () => rows("leads"), messages: () => rows("messages") };
  }

  it("answers go to the prospect or their relay, in the same thread, never to the sender of the notification", async () => {
    const { leads, siteId } = await ready();
    arrive(zillow("a1"));
    arrive(apartments("a2"));
    arrive(rent("a3"));
    await tick();
    const by = Object.fromEntries((await leads()).map((l) => [l.source, l]));
    expect(by.Zillow).toMatchObject({ thread: "t-a1", name: "Grace Hopper", email: "made-up-relay-1@convo.zillow.com", property_text: "12 Elm St #5B, Quincy, MA, 02169" });
    expect(by["Apartments.com"]).toMatchObject({ thread: "t-a2", name: null, email: "made-up-relay-2@privaterelay.appleid.com", property_text: "12 Elm Street, Boston, MA 02135" });
    expect(by["Rent.com"]).toMatchObject({ thread: "t-a3", name: "Ada Lovelace", email: "ada.l@example.com", phone: "(617) 555-0100", property_text: "12 Elm St unit 5B" });
    // A later email in the thread is a reply in the same conversation.
    arrive(zillow("a4", { threadId: "t-a1", subject: "Re: Grace is requesting information about 12 Elm St #5B" }));
    await tick();
    expect(await leads()).toHaveLength(3);
    expect((await runs(siteId)).at(-1)).toMatchObject({ trigger: "gmail.reply", automation: "lead_reply", status: "done" });
    expect(g.sent).toHaveLength(0);
  });

  it("leaves the address empty when a portal's Reply-To is a no-reply address or missing", async () => {
    const { leads } = await ready();
    arrive(zillow("a1", { replyTo: "Zillow <no-reply@zillow.com>" }));
    arrive(zillow("a2", { replyTo: undefined }));
    await tick();
    expect((await leads()).map((l) => l.email)).toEqual([null, null]);
  });

  it("tells direct prospects from brokers by the Lead label, reads the property from a nested label, and leaves out Recruitment", async () => {
    const { leads, siteId } = await ready();
    arrive(direct("a1", { labelIds: ["INBOX", LEAD, ELM] }));
    arrive(direct("a2", { from: "Bo Agent <bo@realty.example>", body: "I have a client looking for a 3-bedroom.\nCell: (617) 555-0102", labelIds: ["INBOX", LEAD] }));
    // A strict sender's From is rewritten by the group; the Reply-To still names the person.
    arrive(direct("a3", { from: `"'Cy Young' via Agency  X Info" <${GROUP}>`, replyTo: "Cy Young <cy@example.org>", labelIds: ["INBOX", LEAD] }));
    arrive(direct("a4", { labelIds: ["INBOX", LEAD, RECRUIT] }));
    arrive(direct("a5")); // no label
    arrive(direct("a6", { from: "Indeed <no-reply@indeed.com>", labelIds: [RECRUIT] })); // archived
    await tick();
    expect((await leads()).map((l) => [l.thread, l.source, l.name, l.email, l.phone, l.property_text]).sort()).toEqual([
      ["t-a1", "Direct", "Alan Turing", "alan@example.com", "617-555-0101", "12 Elm St"],
      ["t-a2", "Broker", "Bo Agent", "bo@realty.example", "(617) 555-0102", null],
      ["t-a3", "Direct", "Cy Young", "cy@example.org", "617-555-0101", null],
    ]);
    expect((await runs(siteId)).filter((r) => r.status === "skipped")).toHaveLength(2);
  });

  it("takes in an email labelled later, archived or not, with its whole thread, and only once however labels change", async () => {
    const { leads, messages, siteId, me } = await ready();
    arrive(direct("a1"));
    arrive({ ...direct("a2", { threadId: "t-a1" }), from: `Me <${me}>`, body: "Saturday?", labelIds: ["SENT"] });
    arrive(direct("a3", { threadId: "t-a1", body: "Saturday works" }));
    arrive(direct("a4", { labelIds: [] }));
    await tick();
    expect(await leads()).toHaveLength(0);
    await env.DB.prepare("UPDATE automation_runs SET created_at = 1 WHERE site_id = ?").bind(siteId).run();
    // Labelling a conversation labels every email in it, in any order.
    label(["a3", "a2", "a1", "a4"], LEAD);
    await tick();
    expect((await leads()).map((l) => l.thread).sort()).toEqual(["t-a1", "t-a4"]);
    const saved = async () => (await messages()).map((m) => [m.message_id, m.direction]).sort();
    expect(await saved()).toEqual([["a1", "in"], ["a2", "out"], ["a3", "in"], ["a4", "in"]]);
    // The run list says when each ran, not when the email first came.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE site_id = ? AND created_at = 1").bind(siteId).first()).toEqual({ n: 0 });
    // More labels, the same one again, a lost cursor: nothing runs again.
    const before = [await leads(), await runs(siteId)];
    label(["a1", "a4"], ELM, LEAD);
    await tick();
    g.historyGone = true;
    await tick();
    g.historyGone = false;
    await tick();
    expect([await leads(), await runs(siteId)]).toEqual(before);
    // Even when the record of the run was cleared after 30 days.
    await env.DB.prepare("DELETE FROM automation_runs WHERE site_id = ?").bind(siteId).run();
    await env.DB.prepare("UPDATE connection_grants SET created_at = 0 WHERE site_id = ?").bind(siteId).run();
    await env.DB.prepare("UPDATE connections SET created_at = 0 WHERE owner_email = ?").bind(me).run();
    g.messages.set("a4", { ...g.messages.get("a4")!, internalDate: Date.now() - 31 * 86_400_000 });
    label(["a4"], LEAD);
    await tick();
    expect(await leads()).toEqual(before[0]);
    expect(await runs(siteId)).toMatchObject([{ status: "skipped", error: "Labelled, but already in a conversation this app has" }]);
  });

  it("finds labelled mail again after a lost cursor", async () => {
    const { leads } = await ready();
    arrive(direct("a1", { labelIds: [LEAD] }));
    g.historyGone = true;
    await tick();
    expect(await leads()).toHaveLength(1);
  });

  it("asks Gmail for labels only when an app's automations use them, and keeps message.reply_to as it was", async () => {
    const { siteId } = await ready({ ...LABELS_FIXTURE, automations: { old: { on: "gmail.message", match: { from: "example\\.com" }, reply: { to: "{{message.reply_to}}", body: "[{{message.reply_to_email}}]", once_per: "{{message.thread_id}}" } } } });
    arrive(direct("a1"));
    label(["a1"], LEAD);
    await tick();
    expect(g.calls.some((c) => c.includes("/labels") || c.includes("labelAdded"))).toBe(false);
    expect(await outbox(siteId)).toMatchObject([{ status: "dry_run", to_email: "alan@example.com", body: "[]" }]);
  });

  it("an import finds past mail by label and shows the Reply-To and labels in its examples, saving nothing", async () => {
    const { me, cid, siteId, leads } = await ready();
    const past = { internalDate: Date.now() - 5 * 86_400_000 };
    g.past = [zillow("p1", past), direct("p2", { ...past, body: "Is it available?", labelIds: [LEAD, ELM] }), direct("p3", { ...past, labelIds: [LEAD, RECRUIT] }), direct("p4", past)];
    expect(await (await call("/app/connected/gmail", { as: me })).text()).toContain("label:Lead");
    const check = (senders: string[]) => call(`/_api/admin/gmail/mailboxes/${cid}/apps/${siteId}/imports`, { as: me, method: "POST", json: { after: Date.now() - 20 * 86_400_000, senders } });
    expect((await check(["label:lead} in:sent"])).status).toBe(400);
    expect((await check(["info@joinax.com", "label:Lead"])).status).toBe(200);
    for (let i = 0; i < 4; i++) await tick();
    const [imp] = (await (await call("/_api/admin/gmail/imports", { as: me })).json<{ imports: { status: string; listed: number; report: { noMatch: number }; samples: Record<string, string>[] }[] }>()).imports;
    expect(imp).toMatchObject({ status: "done", listed: 3, report: { noMatch: 1 } });
    const page = await (await call("/app/connected/gmail", { as: me })).text();
    expect(page).toContain("1 thread matches no automation: nothing would be saved from it.");
    expect(page).toContain("<strong>phone</strong>: (empty)");
    expect(page).toContain("Import 2 threads"); // of the 3 found
    expect(imp!.samples.find((x) => x.automation === "zillow_rentals")).toMatchObject({ name: "Grace Hopper", email: "made-up-relay-1@convo.zillow.com", "Reply-To email": "made-up-relay-1@convo.zillow.com", "Reply-To name": "Grace Hopper" });
    expect(imp!.samples.find((x) => x.automation === "direct_lead")).toMatchObject({ property: "12 Elm St", Labels: "Lead, Rentals/12 Elm St" });
    expect(await leads()).toHaveLength(0);
  });

  it("checks unless and the new fields at publish", () => {
    const parse = (a: unknown) => () => parseRules(new TextEncoder().encode(JSON.stringify({ records: {}, automations: { a } })));
    expect(parse({ on: "gmail.message", match: { reply_to_name: "." }, unless: { labels: "^x$" }, extract: { p: { in: "labels", pattern: "^Rentals/(.+)$" } } })).not.toThrow();
    expect(parse({ on: "gmail.message", unless: { label: "x" } })).toThrow(/unless.label isn't a known setting/);
    expect(parse({ on: "gmail.message", extract: { p: { in: "cc", pattern: "(.+)" } } })).toThrow(/reply_to_email/);
  });
});
