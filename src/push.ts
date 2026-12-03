// Push notifications (formelab.notifications): apps send notifications to the phones and
// computers of the people who use them, even while the app is closed. Standard Web Push: no
// third-party service, no setup per app.
//
// - Keys: one VAPID key pair per environment (platform_keys), made on first use. Its private half
//   is encrypted with SECRETS_KEK and only ever read here; browsers get the public half.
// - Devices: each browser that subscribes in an app is a row in push_subscriptions, tied to the
//   app and the signed-in person. A person may have several devices in each app.
// - Sending: formelab.notifications.send() in an app, the management API or the MCP tool. The
//   app's owner and editors may notify anyone who can open the app; everyone else only
//   themselves, unless the app's access rules give their role "notifications". Every recipient
//   must be able to open the app when it's sent, so removing someone stops their notifications.
// - Delivery: encrypted (RFC 8291, aes128gcm) and signed (RFC 8292) by @block65/webcrypto-web-push,
//   sent straight to each browser's push service. Devices the service says are gone are removed.
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { audit } from "./audit";
import { getUser } from "./auth";
import type { Env } from "./env";
import { now } from "./env";
import { badRequest, err, notFound } from "./errors";
import { iconPathFor } from "./icons";
import { appAccess } from "./members";
import { extOf } from "./mime";
import { appTitle, iconUrl } from "./pwa";
import { type Rules } from "./rules";
import { decryptSecret, encryptSecret, rateLimit, dailyLimit } from "./secrets";
import { flagOnForOwner } from "./flags";
import { siteOrigin } from "./hosts";
import { getNamespace, requireManageableSite, rulesOfSite, type Ctx, type SiteRow } from "./sites";
import { b64url, isEmail, normEmail, randomId } from "./util";

/** Devices one person may have in one app; subscribing another drops their oldest. */
export const DEVICES_PER_PERSON = 10;
/** Devices an app may have in all. */
export const DEVICES_PER_APP = 20_000;
/** People one send may go to. */
export const SEND_MAX_RECIPIENTS = 50;
/** Sends one person may make in one app a minute. */
export const SENDS_PER_MINUTE = 30;
/** Sends an app may make a UTC day, from everyone together. */
export const SENDS_PER_DAY = 2_000;
/** Subscribes (and re-subscribes) one person may make in one app a minute. */
export const SUBSCRIBES_PER_MINUTE = 20;
/** A device that fails this many sends in a row, for reasons other than being gone, is dropped. */
const MAX_FAILURES = 5;
const TITLE_MAX = 120;
const BODY_MAX = 1000;
const TAG_MAX = 64;
const URL_MAX = 2000;
const TOPIC_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const DEFAULT_TTL = 24 * 3600;
const MAX_TTL = 7 * 24 * 3600;
const SEND_TIMEOUT_MS = 10_000;
const PUSH_KEY_SCOPE = "platform";
const PUSH_KEY_NAME = "vapid";

/**
 * Push services browsers use today. A subscription's endpoint is where Formelab sends its
 * notifications, and the browser supplies it, so only these hosts are accepted: otherwise anyone
 * could point Formelab's requests at a server of their choosing.
 */
const PUSH_HOSTS = ["fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "push.services.mozilla.com", "web.push.apple.com"];
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com", ".push.services.mozilla.com"];

export const isPushEndpoint = (raw: string): boolean => {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return PUSH_HOSTS.includes(h) || PUSH_HOST_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
};

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

interface Vapid {
  subject: string;
  publicKey: string;
  privateKey: string;
}

const keyCache = new WeakMap<D1Database, Promise<{ publicKey: string; privateKey: string }>>();

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

async function loadKeys(env: Env): Promise<{ publicKey: string; privateKey: string }> {
  const read = () =>
    env.DB.prepare("SELECT public_key, iv, ciphertext FROM platform_keys WHERE name = ?").bind(PUSH_KEY_NAME).first<{ public_key: string; iv: string; ciphertext: string }>();
  let row = await read();
  if (!row) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    const publicKey = b64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer));
    const { iv, ciphertext } = await encryptSecret(env, PUSH_KEY_SCOPE, PUSH_KEY_NAME, jwk.d!);
    // Two first uses at once: one insert wins and both read it back.
    await env.DB.prepare("INSERT INTO platform_keys (name, public_key, iv, ciphertext, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING")
      .bind(PUSH_KEY_NAME, publicKey, iv, ciphertext, now())
      .run();
    row = await read();
    if (!row) throw new Error("Could not save the push key pair.");
  }
  return { publicKey: row.public_key, privateKey: await decryptSecret(env, PUSH_KEY_SCOPE, PUSH_KEY_NAME, row.iv, row.ciphertext) };
}

function keys(env: Env) {
  let p = keyCache.get(env.DB);
  if (!p) {
    p = loadKeys(env);
    p.catch(() => keyCache.delete(env.DB));
    keyCache.set(env.DB, p);
  }
  return p;
}

/** The public key browsers subscribe with (applicationServerKey), base64url. */
export const pushPublicKey = async (env: Env) => (await keys(env)).publicKey;

async function vapid(env: Env): Promise<Vapid> {
  // RFC 8292 asks for a way to contact the sender; Apple requires an https: or mailto: subject.
  return { subject: `https://${env.DOMAIN}`, ...(await keys(env)) };
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export interface DeviceView {
  id: string;
  device: string;
  createdAt: number;
  lastSentAt: number | null;
}

interface SubRow {
  id: string;
  site_id: string;
  email: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  device: string | null;
  created_at: number;
  last_sent_at: number | null;
  failures: number;
}

/** "iPhone · Safari": enough to tell someone's devices apart, nothing more. */
export function deviceLabel(ua: string | null | undefined): string {
  const s = ua ?? "";
  const os = /iPhone/.test(s)
    ? "iPhone"
    : /iPad/.test(s)
      ? "iPad"
      : /Android/.test(s)
        ? "Android"
        : /Macintosh|Mac OS X/.test(s)
          ? "Mac"
          : /Windows/.test(s)
            ? "Windows"
            : /CrOS/.test(s)
              ? "Chromebook"
              : /Linux/.test(s)
                ? "Linux"
                : "Device";
  const browser = /Edg\//.test(s)
    ? "Edge"
    : /Firefox\//.test(s)
      ? "Firefox"
      : /(Chrome|CriOS)\//.test(s)
        ? "Chrome"
        : /Safari\//.test(s)
          ? os === "iPhone" || os === "iPad"
            ? "Home Screen app"
            : "Safari"
          : "";
  return browser ? `${os} · ${browser}` : os;
}

const deviceView = (r: SubRow): DeviceView => ({ id: r.id, device: r.device ?? "Device", createdAt: r.created_at, lastSentAt: r.last_sent_at });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SUBSCRIBE_HINT = "Call formelab.notifications.subscribe(), which sends the browser's subscription for you.";

/** Saves this browser's subscription for the person in this app (or refreshes it). */
export async function subscribeDevice(env: Env, site: SiteRow, email: string, body: unknown, userAgent: string | null) {
  if (!isObject(body)) throw badRequest("The body must be the browser's push subscription as JSON.", SUBSCRIBE_HINT);
  const endpoint = body.endpoint;
  const k = isObject(body.keys) ? body.keys : {};
  if (typeof endpoint !== "string" || endpoint.length > 1024 || !isPushEndpoint(endpoint)) {
    throw err(400, "bad_subscription", "That isn't a subscription from a browser's push service.", SUBSCRIBE_HINT);
  }
  let p256dh: Uint8Array, auth: Uint8Array;
  try {
    p256dh = b64urlDecode(String(k.p256dh ?? ""));
    auth = b64urlDecode(String(k.auth ?? ""));
  } catch {
    throw err(400, "bad_subscription", "The subscription's keys aren't valid.", SUBSCRIBE_HINT);
  }
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw err(400, "bad_subscription", "The subscription's keys aren't valid.", SUBSCRIBE_HINT);

  await rateLimit(env, `push-sub:${site.id}:${email}`, SUBSCRIBES_PER_MINUTE, "Too many subscribe calls in a minute.", null, "Subscribe once, after the person turns notifications on.");
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE site_id = ?").bind(site.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= DEVICES_PER_APP) {
    throw err(409, "too_many_devices", `This app already has ${DEVICES_PER_APP} devices signed up for notifications.`, "Ask the app's owner.");
  }

  // A browser that renewed its subscription names the one it replaces (the service worker does this).
  if (typeof body.replaces === "string" && body.replaces !== endpoint) {
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE site_id = ? AND email = ? AND endpoint = ?").bind(site.id, email, body.replaces).run();
  }

  const t = now();
  // The same browser subscribing again (or someone else signing in on it) takes the row over, but
  // only within this app: one app can't claim a device another app holds.
  const row = await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, site_id, email, endpoint, p256dh, auth, device, created_at, failures)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth,
       device = excluded.device, failures = 0, created_at = CASE WHEN push_subscriptions.email = excluded.email THEN push_subscriptions.created_at ELSE excluded.created_at END
     WHERE push_subscriptions.site_id = excluded.site_id
     RETURNING id, site_id, email, endpoint, p256dh, auth, device, created_at, last_sent_at, failures`,
  )
    .bind(randomId("pd_"), site.id, email, endpoint, b64url(p256dh), b64url(auth), deviceLabel(userAgent), t)
    .first<SubRow>();
  if (!row) throw err(409, "subscription_taken", "This subscription belongs to another app.", "Subscribe from the app's own address.");

  // Keep each person to DEVICES_PER_PERSON devices in the app: newest win.
  await env.DB.prepare(
    `DELETE FROM push_subscriptions WHERE id IN (
       SELECT id FROM push_subscriptions WHERE site_id = ? AND email = ? ORDER BY created_at DESC, id LIMIT -1 OFFSET ?)`,
  )
    .bind(site.id, email, DEVICES_PER_PERSON)
    .run();
  return deviceView(row);
}

/** Removes this browser's subscription (formelab.notifications.unsubscribe()). Only the person's own. */
export async function unsubscribeDevice(env: Env, site: SiteRow, email: string, body: unknown) {
  const endpoint = isObject(body) ? body.endpoint : undefined;
  if (typeof endpoint !== "string" || !endpoint) throw badRequest('The body must be like { "endpoint": "https://..." }.', "Call formelab.notifications.unsubscribe().");
  const res = await env.DB.prepare("DELETE FROM push_subscriptions WHERE site_id = ? AND email = ? AND endpoint = ?").bind(site.id, email, endpoint).run();
  return { removed: res.meta.changes ?? 0 };
}

export async function listDevices(env: Env, site: SiteRow, email: string): Promise<DeviceView[]> {
  const { results } = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE site_id = ? AND email = ? ORDER BY created_at DESC").bind(site.id, email).all<SubRow>();
  return results.map(deviceView);
}

export async function removeDevice(env: Env, site: SiteRow, email: string, id: string) {
  const res = await env.DB.prepare("DELETE FROM push_subscriptions WHERE site_id = ? AND email = ? AND id = ?").bind(site.id, email, id).run();
  if (!res.meta.changes) throw notFound("That device");
  return { removed: 1 };
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

export interface Preferences {
  /** No notifications from this app at all. */
  muted: boolean;
  /** Topics (send()'s topic) the person turned off. */
  topicsOff: string[];
}

export async function getPreferences(env: Env, site: SiteRow, email: string): Promise<Preferences> {
  const row = await env.DB.prepare("SELECT muted, topics_off FROM push_prefs WHERE site_id = ? AND email = ?").bind(site.id, email).first<{ muted: number; topics_off: string }>();
  return { muted: !!row?.muted, topicsOff: row ? parseTopics(row.topics_off) : [] };
}

const parseTopics = (raw: string) => {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
};

export async function setPreferences(env: Env, site: SiteRow, email: string, body: unknown): Promise<Preferences> {
  const how = 'Use formelab.notifications.preferences.set({ muted: false, topicsOff: ["marketing"] }).';
  if (!isObject(body)) throw badRequest("The body must be a JSON object.", how);
  const current = await getPreferences(env, site, email);
  let muted = current.muted;
  let topicsOff = current.topicsOff;
  if (body.muted !== undefined) {
    if (typeof body.muted !== "boolean") throw badRequest("muted must be true or false.", how);
    muted = body.muted;
  }
  if (body.topicsOff !== undefined) {
    if (!Array.isArray(body.topicsOff) || body.topicsOff.length > 50 || !body.topicsOff.every((t) => typeof t === "string" && TOPIC_RE.test(t))) {
      throw badRequest("topicsOff must be a list of at most 50 topic names (lowercase letters, digits, \"_\" or \"-\", starting with a letter).", how);
    }
    topicsOff = [...new Set(body.topicsOff as string[])];
  }
  await env.DB.prepare(
    `INSERT INTO push_prefs (site_id, email, muted, topics_off, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(site_id, email) DO UPDATE SET muted = excluded.muted, topics_off = excluded.topics_off, updated_at = excluded.updated_at`,
  )
    .bind(site.id, email, muted ? 1 : 0, JSON.stringify(topicsOff), now())
    .run();
  return { muted, topicsOff };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** Who is sending: someone in the app, or its owner or an editor through the API or an AI tool. */
export interface Sender {
  email: string;
  manages: boolean;
  role: string | null;
  /** "app" (formelab.notifications.send), "api" (management API) or "mcp" (send_notification). */
  via: "app" | "api" | "mcp";
}

export interface SendResult {
  /** People the notification went to (with at least one device). */
  people: number;
  /** Devices the push service accepted it for. */
  sent: number;
  /** Devices it couldn't reach this time. */
  failed: number;
  /** Devices that were gone (unsubscribed, or notifications turned off) and are now removed. */
  removed: number;
}

interface Message {
  to: string[];
  title: string;
  body: string;
  url: string;
  icon: string | null;
  tag: string | null;
  topic: string | null;
  ttl: number;
  urgency: "low" | "normal" | "high";
}

const SEND_HINT = 'Use formelab.notifications.send({ to: "ada@example.com", title: "New lead", body: "...", url: "/leads/123" }).';
const bad = (message: string) => badRequest(message, SEND_HINT);

/** A path in the app ("/leads/123"), or a full address on the app's own host. */
function appPath(raw: unknown, origin: string, what: string): string {
  if (typeof raw !== "string" || !raw || raw.length > URL_MAX) throw bad(`${what} must be a path in the app, like "/leads/123".`);
  let u: URL;
  try {
    u = new URL(raw, origin + "/");
  } catch {
    throw bad(`${what} must be a path in the app, like "/leads/123".`);
  }
  if (u.origin !== origin) throw bad(`${what} must be in this app (a path like "/leads/123"), not another site.`);
  return u.href;
}

function parseMessage(raw: unknown, origin: string, senderEmail: string): Message {
  if (!isObject(raw)) throw bad("The body must be a JSON object.");
  const known = ["to", "title", "body", "url", "icon", "tag", "topic", "ttl", "urgency"];
  for (const k of Object.keys(raw)) if (!known.includes(k)) throw bad(`${k} isn't a notification setting. Use ${known.join(", ")}.`);
  const toRaw = raw.to === undefined ? [senderEmail] : Array.isArray(raw.to) ? raw.to : [raw.to];
  if (!toRaw.length) throw bad("to must name at least one person by email.");
  if (toRaw.length > SEND_MAX_RECIPIENTS) throw bad(`A notification can go to at most ${SEND_MAX_RECIPIENTS} people at once.`);
  const to = [...new Set(toRaw.map((e) => (typeof e === "string" ? normEmail(e) : "")))];
  const wrong = to.find((e) => !isEmail(e));
  if (wrong !== undefined) throw bad(`to must hold email addresses; ${JSON.stringify(wrong).slice(0, 80)} isn't one.`);
  if (typeof raw.title !== "string" || !raw.title.trim()) throw bad("title is required.");
  if (raw.title.length > TITLE_MAX) throw bad(`title can be at most ${TITLE_MAX} characters.`);
  if (raw.body !== undefined && typeof raw.body !== "string") throw bad("body must be text.");
  const body = (raw.body as string | undefined) ?? "";
  if (body.length > BODY_MAX) throw bad(`body can be at most ${BODY_MAX} characters.`);
  const url = appPath(raw.url ?? "/", origin, "url");
  const icon = raw.icon === undefined || raw.icon === null ? null : appPath(raw.icon, origin, "icon");
  if (raw.tag !== undefined && raw.tag !== null && (typeof raw.tag !== "string" || !raw.tag || raw.tag.length > TAG_MAX)) throw bad(`tag must be text of at most ${TAG_MAX} characters.`);
  if (raw.topic !== undefined && raw.topic !== null && (typeof raw.topic !== "string" || !TOPIC_RE.test(raw.topic))) {
    throw bad('topic must be a short name like "leads": lowercase letters, digits, "_" or "-", starting with a letter.');
  }
  let ttl = DEFAULT_TTL;
  if (raw.ttl !== undefined) {
    if (typeof raw.ttl !== "number" || !Number.isInteger(raw.ttl) || raw.ttl < 0 || raw.ttl > MAX_TTL) throw bad(`ttl must be a whole number of seconds from 0 to ${MAX_TTL}.`);
    ttl = raw.ttl;
  }
  const urgencies = ["low", "normal", "high"] as const;
  if (raw.urgency !== undefined && !urgencies.includes(raw.urgency as Message["urgency"])) throw bad(`urgency must be one of ${urgencies.join(", ")}.`);
  return {
    to,
    title: raw.title.trim(),
    body,
    url,
    icon,
    tag: (raw.tag as string | null | undefined) ?? null,
    topic: (raw.topic as string | null | undefined) ?? null,
    ttl,
    urgency: (raw.urgency as Message["urgency"] | undefined) ?? "high",
  };
}

/** Whether the app's access rules let this role notify other people. */
export const rulesLetNotify = (rules: Rules | null, role: string | null) =>
  !!role && !!rules && "records" in rules && rules.sources?.connectors?.notifications?.[role] === "all";

/** The app's own icon, for the notification, when it's a PNG (what every platform can show). */
async function defaultIcon(env: Env, site: SiteRow, origin: string): Promise<string | null> {
  const icon = await iconPathFor(env, site);
  const png = icon.startsWith("data:image/png") || (!!icon && !icon.startsWith("data:") && extOf(icon) === "png");
  return png ? origin + (await iconUrl(env, site, "icon")) : null;
}

type Outcome = "sent" | "gone" | "failed";

async function deliver(v: Vapid, sub: SubRow, data: string, m: Message): Promise<Outcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response | null = null;
    try {
      const payload = await buildPushPayload(
        { data, options: { ttl: m.ttl, urgency: m.urgency } },
        { endpoint: sub.endpoint, expirationTime: null, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        v,
      );
      res = await fetch(sub.endpoint, { method: "POST", headers: payload.headers, body: payload.body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch {
      res = null;
    }
    if (res && res.ok) return "sent";
    if (res && (res.status === 404 || res.status === 410)) return "gone";
    const retryable = !res || res.status === 429 || res.status >= 500;
    if (!retryable || attempt === 1) return "failed";
    // One retry, after what the service asked for (at most 2 seconds; longer waits count as failed).
    const after = Number(res?.headers.get("retry-after") ?? "");
    await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 2000) : 500));
  }
  return "failed";
}

/**
 * Sends a notification from `sender` to the people in `raw.to` (the sender by default), on every
 * device each has in the app. `origin` is the app's own address, for links and the icon.
 */
export async function sendNotification(env: Env, site: SiteRow, sender: Sender, raw: unknown, origin: string): Promise<SendResult> {
  const m = parseMessage(raw, origin, sender.email);

  if (!sender.manages && m.to.some((e) => e !== sender.email) && !rulesLetNotify(await rulesOfSite(env, site), sender.role)) {
    throw err(
      403,
      "not_allowed",
      "You can only send notifications to yourself in this app.",
      'The app\'s owner and editors can notify anyone using it. To let a role do it too, give it "notifications" in formelab.json: "sources": { "connectors": { "notifications": { "<role>": "all" } } }.',
    );
  }
  await rateLimit(env, `push-send:${site.id}:${sender.email}`, SENDS_PER_MINUTE, `You sent more than ${SENDS_PER_MINUTE} notifications in this app in a minute.`, null, "Wait a minute, and send one notification to several people (to: [...]) instead of one each.");
  await dailyLimit(env, `push-day:${site.id}`, SENDS_PER_DAY, `This app sent more than ${SENDS_PER_DAY} notifications today.`, "Try again tomorrow (UTC), or send fewer.");

  // Only people who can open the app now get it: removing someone stops their notifications.
  const ns = await getNamespace(env, site.namespace);
  const allowed: string[] = [];
  for (const email of m.to) {
    // Someone in the app right now may notify themselves; everyone else is checked.
    if (email === sender.email && sender.via === "app") {
      allowed.push(email);
      continue;
    }
    const user = await getUser(env, email);
    if (user && ns && (await appAccess(env, site, ns, user)).allowed) allowed.push(email);
  }
  const result: SendResult = { people: 0, sent: 0, failed: 0, removed: 0 };
  if (allowed.length) {
    const marks = allowed.map(() => "?").join(",");
    const [{ results: prefs }, { results: subs }] = await Promise.all([
      env.DB.prepare(`SELECT email, muted, topics_off FROM push_prefs WHERE site_id = ? AND email IN (${marks})`).bind(site.id, ...allowed).all<{ email: string; muted: number; topics_off: string }>(),
      env.DB.prepare(`SELECT * FROM push_subscriptions WHERE site_id = ? AND email IN (${marks}) ORDER BY created_at DESC`).bind(site.id, ...allowed).all<SubRow>(),
    ]);
    const off = new Set(prefs.filter((p) => p.muted || (m.topic && parseTopics(p.topics_off).includes(m.topic))).map((p) => p.email));
    const targets = subs.filter((s) => !off.has(s.email));
    if (targets.length) {
      const icon = m.icon ?? (await defaultIcon(env, site, origin));
      const data = JSON.stringify({ title: m.title, body: m.body, url: m.url, icon, tag: m.tag, topic: m.topic, app: appTitle(site), sentAt: now() });
      const v = await vapid(env);
      const outcomes = await Promise.all(targets.map((s) => deliver(v, s, data, m)));
      const t = now();
      const writes: D1PreparedStatement[] = [];
      const reached = new Set<string>();
      outcomes.forEach((o, i) => {
        const s = targets[i]!;
        if (o === "sent") {
          result.sent++;
          reached.add(s.email);
          writes.push(env.DB.prepare("UPDATE push_subscriptions SET last_sent_at = ?, failures = 0 WHERE id = ?").bind(t, s.id));
        } else if (o === "gone") {
          result.removed++;
          writes.push(env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(s.id));
        } else {
          result.failed++;
          writes.push(env.DB.prepare("UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?").bind(s.id));
          writes.push(env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ? AND failures >= ?").bind(s.id, MAX_FAILURES));
        }
      });
      if (writes.length) await env.DB.batch(writes);
      result.people = reached.size;
    }
  }
  await audit(env, sender.email, "notify", `${site.namespace}/${site.mount_path}`, {
    siteId: site.id,
    via: sender.via,
    recipients: m.to.length,
    people: result.people,
    sent: result.sent,
    failed: result.failed,
    removed: result.removed,
    ...(m.topic ? { topic: m.topic } : {}),
  });
  return result;
}

/**
 * Sends from outside the app, as its owner or an editor: the management API
 * (POST /_api/deploy/sites/:id/notifications) and the send_notification MCP tool. This is how a
 * server, a script or an AI tool notifies people while the app is closed.
 */
export async function sendFromOutside(ctx: Ctx, siteId: string, body: unknown, via: "api" | "mcp"): Promise<SendResult> {
  const { site } = await requireManageableSite(ctx, siteId);
  if (!(await flagOnForOwner(ctx.env, "notifications", site.owner_email))) {
    throw err(403, "not_available", "Push notifications aren't available on Formelab yet.", "Check back soon.");
  }
  return sendNotification(ctx.env, site, { email: ctx.user.email, manages: true, role: null, via }, body, siteOrigin(ctx.env, site.host_label, ctx.requestUrl));
}
