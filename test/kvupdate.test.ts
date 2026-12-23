// kvUpdate: read-modify-write of a shared key that never loses a concurrent change (backlog B-5).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { KV_MAX_KEYS, KV_UPDATE_TRIES, kvUpdate } from "../src/kv";
import { ICON_PAGE, OWNER, publishZip, uniq } from "./helpers";

async function site() {
  const ns = uniq("kvu");
  const res = await publishZip(OWNER, ns, "", { "index.html": ICON_PAGE("x") });
  expect(res.status).toBe(201);
  return (await env.DB.prepare("SELECT id FROM sites WHERE namespace = ?").bind(ns).first<{ id: string }>())!.id;
}
const stored = async (siteId: string, key: string) =>
  JSON.parse((await env.DB.prepare("SELECT value FROM kv WHERE site_id = ? AND key = ?").bind(siteId, key).first<{ value: string }>())!.value);
const write = (siteId: string, key: string, value: unknown) =>
  env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?1, ?2, ?3, 0) ON CONFLICT(site_id, key) DO UPDATE SET value = excluded.value")
    .bind(siteId, key, JSON.stringify(value))
    .run();

describe("kvUpdate (atomic merge and append)", () => {
  it("keeps a change another mailbox made between the read and the write", async () => {
    const id = await site();
    await write(id, "gmail:lead:t1", { name: "Ada", replies: ["a"] });
    let calls = 0;
    await kvUpdate(env, id, "gmail:lead:t1", async (old) => {
      calls++;
      // The first time, someone else appends a reply after this read.
      if (calls === 1) await write(id, "gmail:lead:t1", { name: "Ada", replies: ["a", "b"] });
      return { ...(old as object), replies: [...(old as { replies: string[] }).replies, "c"] };
    });
    // The other write happened before the first attempt's UPDATE, so that attempt is refused and redone.
    expect(await stored(id, "gmail:lead:t1")).toEqual({ name: "Ada", replies: ["a", "b", "c"] });
    expect(calls).toBe(2);
  });

  it("creates a new key, and retries if someone created it first", async () => {
    const id = await site();
    let calls = 0;
    await kvUpdate(env, id, "gmail:lead:new", async (old) => {
      calls++;
      if (calls === 1) await write(id, "gmail:lead:new", { phone: "555" });
      return { ...((old as object) ?? {}), name: "Bo" };
    });
    expect(await stored(id, "gmail:lead:new")).toEqual({ phone: "555", name: "Bo" });
    expect(calls).toBe(2);
  });

  it("gives up with busy when the record keeps changing", async () => {
    const id = await site();
    await write(id, "k", { n: 0 });
    let calls = 0;
    const p = kvUpdate(env, id, "k", async () => {
      calls++;
      await write(id, "k", { n: calls });
      return { mine: true };
    });
    await expect(p).rejects.toMatchObject({ code: "busy" });
    expect(calls).toBe(KV_UPDATE_TRIES);
  });

  it("refuses a new key when the app is full, and still updates an existing one", async () => {
    const id = await site();
    const rows = Array.from({ length: KV_MAX_KEYS }, (_, i) => env.DB.prepare("INSERT INTO kv (site_id, key, value, updated_at) VALUES (?, ?, '{}', 0)").bind(id, `k${i}`));
    for (let i = 0; i < rows.length; i += 100) await env.DB.batch(rows.slice(i, i + 100));
    await expect(kvUpdate(env, id, "one-more", () => ({ a: 1 }))).rejects.toMatchObject({ code: "too_many_keys" });
    await kvUpdate(env, id, "k1", (old) => ({ ...(old as object), a: 1 }));
    expect(await stored(id, "k1")).toEqual({ a: 1 });
  });
});
