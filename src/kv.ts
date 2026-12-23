import type { Env } from "./env";
import { now } from "./env";
import { badRequest, err, notAllowed, notFound } from "./errors";

export const KV_MAX_KEY = 256;

/**
 * Records automations made from Gmail (keys starting "gmail:") are never read or written through
 * MCP (the Formelab connector or an app's address for AI tools) until a policy review allows it.
 */
export const isGmailKey = (key: string) => key.startsWith("gmail:");
export function refuseGmailKey(key: string) {
  if (isGmailKey(key)) throw notFound(`Key "${key.slice(0, 80)}"`);
}
/**
 * Only automations make records under "gmail:", so being there means "made from email". The app
 * (formelab.kv) may change or delete one, as its rules allow, but never create one.
 */
export const gmailOnlyFromAutomations = () =>
  err(403, "gmail_key_reserved", 'Only Gmail automations can create records starting "gmail:".', 'Save the app\'s own records under another prefix, like "lead:", and keep the email record\'s key (its thread id) in them to link the two.');
export const KV_MAX_VALUE_BYTES = 64 * 1024;
export const KV_MAX_KEYS = 1000;
/** Keys each person may keep in their private space (formelab.kv.mine) per app. */
export const KV_MAX_USER_KEYS = 200;

/**
 * Where a call reads and writes: the app's shared data, or one person's private data in the app
 * (`email` set). Private rows live in kv_user, so they never mix with, or count against, shared keys.
 */
export interface KvScope {
  siteId: string;
  email?: string;
}

const table = (s: KvScope) => (s.email === undefined ? "kv" : "kv_user");
/** The WHERE clause selecting the scope's rows, with ?1 = site id and ?2 = email (when private). */
const owner = (s: KvScope) => (s.email === undefined ? "site_id = ?1" : "site_id = ?1 AND email = ?2");
const ownerBinds = (s: KvScope) => (s.email === undefined ? [s.siteId, null] : [s.siteId, s.email]);

export function validateKey(key: string) {
  if (!key || key.length > KV_MAX_KEY) {
    throw badRequest(`Keys must be 1–${KV_MAX_KEY} characters.`, "Use a shorter key, like \"settings\" or \"votes:alice\".");
  }
}

/** About how much of the values one list response carries; the rest comes in later pages. */
export const KV_LIST_PAGE_BYTES = 4 * 1024 * 1024;
const LIST_BATCH = 100;

/**
 * The scope's keys in order, starting after `after`, up to about KV_LIST_PAGE_BYTES of values
 * (1,000 keys of 64 KB would be 64 MB in one response). `next` is the key to continue after, or
 * null at the end; the SDK's list() follows it, so apps still get the whole list in one call.
 */
export async function kvList(env: Env, scope: KvScope, prefix = "", after = "") {
  const rows: { key: string; value: unknown; updatedAt: number }[] = [];
  let bytes = 0;
  let cursor = after;
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT key, value, updated_at FROM ${table(scope)} WHERE ${owner(scope)} AND substr(key, 1, ?3) = ?4 AND key > ?5 ORDER BY key LIMIT ${LIST_BATCH}`,
    )
      .bind(...ownerBinds(scope), prefix.length, prefix, cursor)
      .all<{ key: string; value: string; updated_at: number }>();
    for (const r of results) {
      rows.push({ key: r.key, value: JSON.parse(r.value) as unknown, updatedAt: r.updated_at });
      bytes += r.value.length;
      cursor = r.key;
      if (bytes >= KV_LIST_PAGE_BYTES) return { rows, next: cursor };
    }
    if (results.length < LIST_BATCH) return { rows, next: null };
  }
}

/**
 * Like kvList, keeping only rows `keep` allows. Reads on past what's left out, so a page ends on a
 * row the person may see and the cursor never names a key they can't (access rules, spec step 3).
 */
export async function kvListKept(env: Env, scope: KvScope, prefix: string, after: string, keep: (row: { key: string; value: unknown }) => boolean) {
  const kept: { key: string; value: unknown; updatedAt: number }[] = [];
  let bytes = 0;
  for (;;) {
    const { rows, next } = await kvList(env, scope, prefix, after);
    for (const r of rows) {
      if (!keep(r)) continue;
      kept.push(r);
      bytes += JSON.stringify(r.value).length;
      if (bytes >= KV_LIST_PAGE_BYTES) return { rows: kept, next: r.key as string | null };
    }
    if (next === null) return { rows: kept, next: null };
    after = next;
  }
}

export async function kvGet(env: Env, scope: KvScope, key: string) {
  validateKey(key);
  const row = await env.DB.prepare(`SELECT value FROM ${table(scope)} WHERE ${owner(scope)} AND key = ?3`)
    .bind(...ownerBinds(scope), key)
    .first<{ value: string }>();
  if (!row) throw notFound(`Key "${key.slice(0, 80)}"`);
  return { value: JSON.parse(row.value) as unknown };
}

/** The SQL test that a stored value's owner field names the person (?7 = JSON path, ?8 = email). */
const OWNED = "lower(trim(json_extract(value, ?7))) = ?8";
/** For writes limited to records a person owns (see checkWrite in src/rules.ts). */
export interface OwnedBy {
  field: string;
  email: string;
}

/** Whether the key exists in the scope, to tell a refused conditional write from a full app. */
const exists = async (env: Env, scope: KvScope, key: string) =>
  !!(await env.DB.prepare(`SELECT 1 FROM ${table(scope)} WHERE ${owner(scope)} AND key = ?3`).bind(...ownerBinds(scope), key).first());

/**
 * `owned`: only replace an existing record whose owner field names that person (shared data only).
 * `existingOnly`: only replace a record that's already there, never create one (shared data only).
 */
export async function kvSet(env: Env, scope: KvScope, key: string, rawBody: string, owned?: OwnedBy, existingOnly = false) {
  validateKey(key);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw badRequest("The value is not valid JSON.", "Send any JSON value: a string in quotes, a number, an object or an array.");
  }
  const serialized = JSON.stringify(parsed);
  if (new TextEncoder().encode(serialized).length > KV_MAX_VALUE_BYTES) {
    throw err(413, "value_too_large", "Values can be at most 64 KB of JSON.", "Split the data across several keys, or store less.");
  }
  const cap = scope.email === undefined ? KV_MAX_KEYS : KV_MAX_USER_KEYS;
  const t = table(scope);
  // Insert only if under the key cap (or the key already exists); one statement keeps it race-free.
  const res = await env.DB.prepare(
    scope.email === undefined
      ? `INSERT INTO kv (site_id, key, value, updated_at)
           SELECT ?1, ?3, ?4, ?5
            WHERE EXISTS (SELECT 1 FROM kv WHERE site_id = ?1 AND key = ?3)
               ${existingOnly ? "OR ?6 < 0" : "OR (SELECT COUNT(*) FROM kv WHERE site_id = ?1) < ?6"}
         ON CONFLICT(site_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         ${owned ? `WHERE ${OWNED.replace("value", "kv.value")}` : ""}`
      : `INSERT INTO kv_user (site_id, email, key, value, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5
            WHERE EXISTS (SELECT 1 FROM kv_user WHERE site_id = ?1 AND email = ?2 AND key = ?3)
               OR (SELECT COUNT(*) FROM kv_user WHERE site_id = ?1 AND email = ?2) < ?6
         ON CONFLICT(site_id, email, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(...ownerBinds(scope), key, serialized, now(), cap, ...(owned ? [`$.${owned.field}`, owned.email] : []))
    .run();
  if (!res.meta.changes) {
    if (existingOnly && t === "kv" && !(await exists(env, scope, key))) throw gmailOnlyFromAutomations();
    if (owned && (await exists(env, scope, key))) throw notAllowed();
    throw t === "kv"
      ? err(409, "too_many_keys", `This app already has ${KV_MAX_KEYS} keys.`, "Delete keys you no longer need, or combine small values into one key.")
      : err(409, "too_many_keys", `You already have ${KV_MAX_USER_KEYS} keys of your own in this app.`, "Delete keys you no longer need, or combine small values into one key.");
  }
  return { ok: true };
}

/** Tries before kvUpdate gives up because others keep changing the same key. */
export const KV_UPDATE_TRIES = 5;

/**
 * Read-modify-write of one shared key without losing a concurrent change (backlog B-5): reads the
 * stored text, computes the new value, and writes it only if the stored text is still the same
 * (or the key is still absent). If someone else wrote in between, it reads again and retries.
 * `next` gets the old value (undefined for a new key); it may run more than once, so no side effects.
 */
export async function kvUpdate(env: Env, siteId: string, key: string, next: (old: unknown) => unknown | Promise<unknown>) {
  validateKey(key);
  for (let i = 0; i < KV_UPDATE_TRIES; i++) {
    const row = await env.DB.prepare("SELECT value FROM kv WHERE site_id = ?1 AND key = ?2").bind(siteId, key).first<{ value: string }>();
    const serialized = JSON.stringify(await next(row ? (JSON.parse(row.value) as unknown) : undefined));
    if (new TextEncoder().encode(serialized).length > KV_MAX_VALUE_BYTES) {
      throw err(413, "value_too_large", "Values can be at most 64 KB of JSON.", "Split the data across several keys, or store less.");
    }
    const res = row
      ? await env.DB.prepare("UPDATE kv SET value = ?3, updated_at = ?4 WHERE site_id = ?1 AND key = ?2 AND value = ?5").bind(siteId, key, serialized, now(), row.value).run()
      : await env.DB.prepare(
          `INSERT INTO kv (site_id, key, value, updated_at)
             SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM kv WHERE site_id = ?1) < ?5
           ON CONFLICT(site_id, key) DO NOTHING`,
        )
          .bind(siteId, key, serialized, now(), KV_MAX_KEYS)
          .run();
    if (res.meta.changes) return { ok: true };
    // A new key that wasn't written: either someone created it first (retry) or the app is full.
    if (!row && !(await exists(env, { siteId }, key))) {
      throw err(409, "too_many_keys", `This app already has ${KV_MAX_KEYS} keys.`, "Delete keys you no longer need, or combine small values into one key.");
    }
  }
  throw err(409, "busy", "This record kept changing while it was being saved.", "Try again in a moment.");
}

export async function kvDelete(env: Env, scope: KvScope, key: string, owned?: OwnedBy) {
  await kvDeleteCounted(env, scope, key, owned);
  return { ok: true };
}

/** kvDelete, saying whether a row was actually removed (so a delete of nothing isn't logged). */
export async function kvDeleteCounted(env: Env, scope: KvScope, key: string, owned?: OwnedBy): Promise<boolean> {
  validateKey(key);
  if (!owned) {
    const res = await env.DB.prepare(`DELETE FROM ${table(scope)} WHERE ${owner(scope)} AND key = ?3`).bind(...ownerBinds(scope), key).run();
    return res.meta.changes > 0;
  }
  const res = await env.DB.prepare(`DELETE FROM ${table(scope)} WHERE ${owner(scope)} AND key = ?3 AND ${OWNED}`)
    .bind(...ownerBinds(scope), key, null, null, null, `$.${owned.field}`, owned.email)
    .run();
  if (!res.meta.changes && (await exists(env, scope, key))) throw notAllowed();
  return res.meta.changes > 0;
}
