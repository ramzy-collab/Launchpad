// Push notifications (src/push.ts, formelab.notifications).
import { env } from "cloudflare:workers";
import { importJWK, jwtVerify } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { deviceLabel, DEVICES_PER_PERSON, isPushEndpoint, rulesLetNotify } from "../src/push";
import { describeActivity } from "../src/audit";
import type { Rules } from "../src/rules";
import { accounts, appAt, call, onOutbound, OWNER, PAGE, publishHtml, uniq } from "./helpers";

const E = env as unknown as Env;
afterEach(() => onOutbound(undefined));

const setFlag = (state: string) => call("/_api/admin/features/notifications", { as: OWNER, method: "PUT", json: { state } });
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

/** A browser's side of a push subscription: its key pair and auth secret, like PushManager makes. */
async function browserSubscription(endpoint = `https://fcm.googleapis.com/fcm/send/${uniq("dev")}`) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { endpoint, pair, pub, auth, json: { endpoint, expirationTime: null, keys: { p256dh: b64url(pub), auth: b64url(auth) } } };
}

async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) (out.set(p, i), (i += p.length));
  return out;
};
const text = (s: string) => new TextEncoder().encode(s);

/** Decrypts an aes128gcm Web Push body (RFC 8291) the way the browser does. */
async function decrypt(sub: Awaited<ReturnType<typeof browserSubscription>>, body: Uint8Array): Promise<unknown> {
  const salt = body.slice(0, 16);
  const idlen = body[20]!;
  const serverPub = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const serverKey = await crypto.subtle.importKey("raw", serverPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, sub.pair.privateKey, 256));
  const prkKey = await hmac(sub.auth, ecdh);
  const ikm = (await hmac(prkKey, cat(text("WebPush: info\0"), sub.pub, serverPub, new Uint8Array([1])))).slice(0, 32);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(text("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(text("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  const end = padded.lastIndexOf(2);
  return JSON.parse(new TextDecoder().decode(padded.slice(0, end)));
}

type Sent = { url: string; headers: Headers; body: Uint8Array };
/** Answers pushes with `statuses` in turn (then 201) and records them. */
function pushService(...statuses: number[]) {
  const sent: Sent[] = [];
  onOutbound(async (req) => {
    sent.push({ url: req.url, headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
    return new Response(null, { status: statuses.shift() ?? 201 });
  });
  return sent;
}

async function newApp(extra: Record<string, string> = {}) {
  const ns = uniq();
  const res = await publishHtml(OWNER, ns, "crm", PAGE("crm"), extra);
  const { site } = await res.json<{ site: { id: string } }>();
  const origin = await appAt(ns, "crm");
  const api = (path: string, init: Parameters<typeof call>[1] = {}) => call(`${origin}/_api/${path}`, { mount: "/", ...init });
  const subscribe = async (as: string, sub?: Awaited<ReturnType<typeof browserSubscription>>, ua = IPHONE) => {
    const s = sub ?? (await browserSubscription());
    const res = await api("notifications/subscriptions", { as, method: "POST", json: s.json, headers: { "user-agent": ua } });
    return { s, res };
  };
  return { ns, site, origin, api, subscribe };
}

const errorCode = async (res: Response) => (await res.json<{ error: { code: string } }>()).error.code;

describe("push notifications", () => {
  beforeAll(async () => {
    expect((await setFlag("on")).status).toBe(200);
  });

  it("are unavailable while the feature is off", async () => {
    const { api } = await newApp();
    expect((await setFlag("off")).status).toBe(200);
    try {
      expect(await (await api("notifications", { as: OWNER })).json()).toEqual({ available: false, publicKey: null });
      const sent = await api("notifications/send", { as: OWNER, method: "POST", json: { title: "Hi" } });
      expect(sent.status).toBe(403);
      expect(await errorCode(sent)).toBe("not_available");
    } finally {
      await setFlag("on");
    }
  });

  it("give browsers one public key, the same for every app", async () => {
    const a = await newApp();
    const b = await newApp();
    const one = await (await a.api("notifications", { as: OWNER })).json<{ available: boolean; publicKey: string }>();
    const two = await (await b.api("notifications", { as: OWNER })).json<{ publicKey: string }>();
    expect(one.available).toBe(true);
    expect(one.publicKey).toBe(two.publicKey);
    const raw = fromB64url(one.publicKey);
    expect(raw.length).toBe(65);
    expect(raw[0]).toBe(4);
    // The private half is stored encrypted, never as the key itself.
    const row = await E.DB.prepare("SELECT ciphertext FROM platform_keys WHERE name = 'vapid'").first<{ ciphertext: string }>();
    expect(row?.ciphertext).toBeTruthy();
  });

  it("serve the service worker publicly, allowed to control the whole app", async () => {
    const { origin } = await newApp();
    const whole = await call(`${origin}/_platform/sw.js`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toContain("javascript");
    expect(whole.headers.get("service-worker-allowed")).toBe("/");
    const body = await whole.text();
    expect(body).toContain('addEventListener("push"');
    expect(body).toContain('addEventListener("notificationclick"');
    expect(body).toContain("skipWaiting");
    // No fetch handler: the app's pages load exactly as before.
    expect(body).not.toContain('addEventListener("fetch"');

    const part = await call(`${origin}/_platform/push-sw.js`);
    expect(part.status).toBe(200);
    expect(part.headers.get("service-worker-allowed")).toBeNull();
    expect(await part.text()).not.toContain("skipWaiting");
  });

  it("accept only subscriptions from real push services", async () => {
    const { api, subscribe } = await newApp();
    for (const endpoint of ["https://evil.example/push", "http://fcm.googleapis.com/fcm/send/x", "https://fcm.googleapis.com:8443/x", "https://push.apple.com.evil.example/x", "not a url"]) {
      const s = await browserSubscription(endpoint);
      const res = await api("notifications/subscriptions", { as: OWNER, method: "POST", json: s.json });
      expect(res.status, endpoint).toBe(400);
      expect(await errorCode(res)).toBe("bad_subscription");
    }
    const s = await browserSubscription();
    const badKeys = await api("notifications/subscriptions", { as: OWNER, method: "POST", json: { ...s.json, keys: { p256dh: "abc", auth: "def" } } });
    expect(badKeys.status).toBe(400);

    const { res } = await subscribe(OWNER);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: expect.stringMatching(/^pd_/), device: "iPhone · Home Screen app" });
  });

  it("deliver encrypted, signed notifications that open the right page", async () => {
    const friend = `friend-${uniq()}@example.com`;
    const { api, subscribe, origin, site } = await newApp({ allowed_emails: friend });
    const { s } = await subscribe(friend);
    const sent = pushService();

    const res = await api("notifications/send", { as: OWNER, method: "POST", json: { to: friend, title: "New Lead", body: "You received a new inquiry.", url: "/leads/123", topic: "leads" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ people: 1, sent: 1, failed: 0, removed: 0 });
    expect(sent).toHaveLength(1);
    const push = sent[0]!;
    expect(push.url).toBe(s.endpoint);
    expect(push.headers.get("content-encoding")).toBe("aes128gcm");
    expect(push.headers.get("urgency")).toBe("high");
    expect(Number(push.headers.get("ttl"))).toBe(86400);

    // VAPID: signed by the key browsers were given, for this push service.
    const { publicKey } = await (await api("notifications", { as: OWNER })).json<{ publicKey: string }>();
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(push.headers.get("authorization") ?? "");
    expect(m?.[2]).toBe(publicKey);
    const raw = fromB64url(publicKey);
    const key = await importJWK({ kty: "EC", crv: "P-256", x: b64url(raw.slice(1, 33)), y: b64url(raw.slice(33)) }, "ES256");
    const { payload } = await jwtVerify(m![1]!, key);
    expect(payload.aud).toBe("https://fcm.googleapis.com");
    expect(payload.sub).toMatch(/^https:\/\//);

    // Only the browser can read it, and it names the app's own page.
    expect(await decrypt(s, push.body)).toMatchObject({ title: "New Lead", body: "You received a new inquiry.", url: `${origin}/leads/123`, topic: "leads" });

    const activity = await E.DB.prepare("SELECT * FROM audit WHERE site_id = ? AND action = 'notify'").bind(site.id).first<Parameters<typeof describeActivity>[0]>();
    expect(describeActivity(activity!)).toBe("Sent a notification to 1 person (reached 1 device)");
  });

  it("reach every device a person has, and refuse links to other sites", async () => {
    const friend = `multi-${uniq()}@example.com`;
    const { api, subscribe } = await newApp({ allowed_emails: friend });
    await subscribe(friend, undefined, IPHONE);
    await subscribe(friend, undefined, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");
    const devices = await (await api("notifications/devices", { as: friend })).json<{ device: string }[]>();
    expect(devices.map((d) => d.device).sort()).toEqual(["Mac · Safari", "iPhone · Home Screen app"]);

    const sent = pushService();
    expect(await (await api("notifications/send", { as: OWNER, method: "POST", json: { to: [friend], title: "Hi" } })).json()).toMatchObject({ people: 1, sent: 2 });
    expect(sent).toHaveLength(2);

    for (const url of ["https://evil.example/x", "//evil.example/x"]) {
      const res = await api("notifications/send", { as: OWNER, method: "POST", json: { to: friend, title: "Hi", url } });
      expect(res.status, url).toBe(400);
    }
    expect((await api("notifications/send", { as: OWNER, method: "POST", json: { to: friend } })).status).toBe(400);
    expect((await api("notifications/send", { as: OWNER, method: "POST", json: { to: friend, title: "x".repeat(121) } })).status).toBe(400);
    expect((await api("notifications/send", { as: OWNER, method: "POST", json: { to: "not-an-email", title: "Hi" } })).status).toBe(400);
  });

  it("let people notify only themselves, unless they manage the app or the rules allow it", async () => {
    const friend = `self-${uniq()}@example.com`;
    const other = `other-${uniq()}@example.com`;
    const { api, subscribe } = await newApp({ allowed_emails: `${friend}, ${other}` });
    await subscribe(friend);
    await subscribe(other);
    const sent = pushService();

    const refused = await api("notifications/send", { as: friend, method: "POST", json: { to: other, title: "Spam" } });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe("not_allowed");
    expect(sent).toHaveLength(0);

    // No `to`: the sender themselves.
    expect(await (await api("notifications/send", { as: friend, method: "POST", json: { title: "Test" } })).json()).toMatchObject({ sent: 1 });
    expect(sent).toHaveLength(1);

    const rules: Rules = { default_role: "rep", records: { "leads/": { prefix: "leads/", read: { rep: "all" }, write: { rep: "all" } } } };
    expect(rulesLetNotify(rules, "rep")).toBe(false);
    expect(rulesLetNotify({ ...rules, sources: { connectors: { notifications: { rep: "all" } } } }, "rep")).toBe(true);
    expect(rulesLetNotify({ ...rules, sources: { connectors: { notifications: { rep: "none" } } } }, "rep")).toBe(false);
    expect(rulesLetNotify({ everyone: "all" }, "rep")).toBe(false);
  });

  it("only reach people who can open the app", async () => {
    const stranger = `stranger-${uniq()}@example.com`;
    await accounts(stranger);
    const { api } = await newApp();
    // A stranger who subscribed somewhere else is still a stranger here.
    const other = await newApp({ allowed_emails: stranger });
    await other.subscribe(stranger);
    const sent = pushService();
    expect(await (await api("notifications/send", { as: OWNER, method: "POST", json: { to: stranger, title: "Hi" } })).json()).toEqual({ people: 0, sent: 0, failed: 0, removed: 0 });
    expect(sent).toHaveLength(0);

    // Someone removed from the app stops getting its notifications.
    const friend = `removed-${uniq()}@example.com`;
    const app = await newApp({ allowed_emails: friend });
    await app.subscribe(friend);
    await call(`/_api/admin/sites/${app.site.id}`, { as: OWNER, method: "PATCH", json: { allowed_emails: [] } });
    expect(await (await app.api("notifications/send", { as: OWNER, method: "POST", json: { to: friend, title: "Hi" } })).json()).toMatchObject({ sent: 0 });
    expect(sent).toHaveLength(0);
  });

  it("remove devices that are gone, retry once on a busy service, and drop devices that keep failing", async () => {
    const { api, subscribe } = await newApp();
    const { s } = await subscribe(OWNER);
    const send = () => api("notifications/send", { as: OWNER, method: "POST", json: { title: "Hi" } }).then((r) => r.json());

    let sent = pushService(503);
    expect(await send()).toMatchObject({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(2);

    sent = pushService(500, 500);
    expect(await send()).toMatchObject({ sent: 0, failed: 1 });
    expect((await E.DB.prepare("SELECT failures FROM push_subscriptions WHERE endpoint = ?").bind(s.endpoint).first<{ failures: number }>())?.failures).toBe(1);

    sent = pushService(400);
    expect(await send()).toMatchObject({ failed: 1 });
    expect(sent).toHaveLength(1); // not retried

    sent = pushService(410);
    expect(await send()).toMatchObject({ sent: 0, removed: 1 });
    expect(await E.DB.prepare("SELECT 1 FROM push_subscriptions WHERE endpoint = ?").bind(s.endpoint).first()).toBeNull();
    expect(await send()).toMatchObject({ sent: 0, removed: 0 });
  });

  it("unsubscribe a device, and let people remove only their own", async () => {
    const friend = `unsub-${uniq()}@example.com`;
    const { api, subscribe } = await newApp({ allowed_emails: friend });
    const { s } = await subscribe(OWNER);
    const { res } = await subscribe(friend);
    const friendDevice = (await res.json<{ id: string }>()).id;

    expect((await api(`notifications/devices/${friendDevice}`, { as: OWNER, method: "DELETE" })).status).toBe(404);
    expect(await (await api("notifications/unsubscribe", { as: friend, method: "POST", json: { endpoint: s.endpoint } })).json()).toEqual({ removed: 0 });
    expect(await (await api("notifications/unsubscribe", { as: OWNER, method: "POST", json: { endpoint: s.endpoint } })).json()).toEqual({ removed: 1 });
    expect(await (await api("notifications/devices", { as: OWNER })).json()).toEqual([]);
    expect((await api(`notifications/devices/${friendDevice}`, { as: friend, method: "DELETE" })).status).toBe(200);
    expect(await (await api("notifications/devices", { as: friend })).json()).toEqual([]);
  });

  it("follow each person's preferences", async () => {
    const friend = `prefs-${uniq()}@example.com`;
    const { api, subscribe } = await newApp({ allowed_emails: friend });
    await subscribe(friend);
    const sent = pushService();
    const send = (topic?: string) => api("notifications/send", { as: OWNER, method: "POST", json: { to: friend, title: "Hi", topic } }).then((r) => r.json());

    expect(await (await api("notifications/preferences", { as: friend })).json()).toEqual({ muted: false, topicsOff: [] });
    await api("notifications/preferences", { as: friend, method: "PUT", json: { topicsOff: ["marketing"] } });
    expect(await send("marketing")).toMatchObject({ sent: 0 });
    expect(await send("leads")).toMatchObject({ sent: 1 });
    await api("notifications/preferences", { as: friend, method: "PUT", json: { muted: true } });
    expect(await (await api("notifications/preferences", { as: friend })).json()).toEqual({ muted: true, topicsOff: ["marketing"] });
    expect(await send("leads")).toMatchObject({ sent: 0 });
    expect(sent).toHaveLength(1);
    expect((await api("notifications/preferences", { as: friend, method: "PUT", json: { muted: "yes" } })).status).toBe(400);
  });

  it("keep each person to their newest devices, and one app can't take another's", async () => {
    const { api, subscribe } = await newApp();
    for (let i = 0; i < DEVICES_PER_PERSON + 2; i++) expect((await subscribe(OWNER)).res.status).toBe(201);
    expect((await (await api("notifications/devices", { as: OWNER })).json<unknown[]>()).length).toBe(DEVICES_PER_PERSON);

    // Subscribing again from the same browser keeps one row.
    const again = await browserSubscription();
    await subscribe(OWNER, again);
    await subscribe(OWNER, again);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?").bind(again.endpoint).first<{ n: number }>())?.n).toBe(1);

    const other = await newApp();
    const taken = await other.subscribe(OWNER, again);
    expect(taken.res.status).toBe(409);
  });

  it("are for signed-in people, not guests from the public link", async () => {
    const { api, site } = await newApp();
    const { publicUrl } = await (await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { public_link: true } })).json<{ publicUrl: string }>();
    const cookie = (await call(publicUrl)).headers.get("set-cookie")!.split(";")[0]!;
    const s = await browserSubscription();
    const res = await api("notifications/subscriptions", { method: "POST", json: s.json, headers: { cookie } });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("sign_in_required");
    expect((await api("notifications/send", { method: "POST", json: { title: "x" }, headers: { cookie } })).status).toBe(401);
  });

  it("can be sent from a server through the management API, by the app's owner and editors only", async () => {
    const friend = `api-${uniq()}@example.com`;
    const { site, subscribe } = await newApp({ allowed_emails: friend, editors: "ed-push@example.com" });
    await subscribe(friend);
    const sent = pushService();
    const send = (as: string) => call(`/_api/admin/sites/${site.id}/notifications`, { as, method: "POST", json: { to: friend, title: "New Lead", url: "/leads/9" } });
    expect(await (await send(OWNER)).json()).toMatchObject({ people: 1, sent: 1 });
    expect(await (await send("ed-push@example.com")).json()).toMatchObject({ sent: 1 });
    expect([403, 404]).toContain((await send(friend)).status);
    expect(sent).toHaveLength(2);
    const activity = await E.DB.prepare("SELECT * FROM audit WHERE site_id = ? AND action = 'notify' ORDER BY id DESC").bind(site.id).first<Parameters<typeof describeActivity>[0]>();
    expect(describeActivity(activity!)).toContain("through the API");
  });

  it("are deleted with the app", async () => {
    const { site, subscribe } = await newApp();
    await subscribe(OWNER);
    expect((await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "DELETE" })).status).toBe(200);
    expect(await E.DB.prepare("SELECT 1 FROM push_subscriptions WHERE site_id = ?").bind(site.id).first()).toBeNull();
  });
});

describe("push helpers", () => {
  it("recognise push services", () => {
    expect(isPushEndpoint("https://web.push.apple.com/QGx")).toBe(true);
    expect(isPushEndpoint("https://api.push.apple.com/x")).toBe(true);
    expect(isPushEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(isPushEndpoint("https://.push.apple.com/x")).toBe(false);
    expect(isPushEndpoint("https://push.apple.com/x")).toBe(false);
    expect(isPushEndpoint("https://user:pw@fcm.googleapis.com/x")).toBe(false);
  });

  it("name devices plainly", () => {
    expect(deviceLabel(IPHONE)).toBe("iPhone · Home Screen app");
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36")).toBe("Android · Chrome");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Windows · Edge");
    expect(deviceLabel(null)).toBe("Device");
  });
});

describe("the SDK", () => {
  it("loads notifications' code only when an app first uses it", async () => {
    const { origin } = await newApp();
    const sdk = await (await call(`${origin}/_platform/sdk.js`, { as: OWNER })).text();
    expect(sdk).toContain('"/_platform/notifications.js"');
    expect(sdk).not.toContain("pushManager");
    const lazy = await call(`${origin}/_platform/notifications.js`, { as: OWNER });
    expect(lazy.status).toBe(200);
    expect(lazy.headers.get("content-type")).toContain("javascript");
    const body = await lazy.text();
    expect(body).toContain("window.__formelabNotifications");
    expect(body).toContain('"/_platform/sw.js"');
  });
});
