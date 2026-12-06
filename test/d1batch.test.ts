// What App Data (docs/specs/2026-12-06-app-data-tables.md) relies on in D1, checked against the local
// D1 that tests run on. If one of these fails after a wrangler or workerd upgrade, the design's write
// path (section 7) or query compiler (section 6) must change. Re-run on staging's App Data database
// before release (build plan step 1): local D1 and production D1 can differ.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const db = () => env.DB;
const T = "spike_rows";
const GUARD = "spike_guard";

/** The guard App Data puts after each conditional write: fails the batch, naming the item, when it changed nothing. */
const guard = (item: number) => db().prepare(`INSERT INTO ${GUARD} (item) SELECT ?1 WHERE changes() = 0`).bind(item);
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};
const stage = async (id: string) => (await db().prepare(`SELECT stage FROM ${T} WHERE id = ?`).bind(id).first<{ stage: string }>())?.stage;

beforeEach(async () => {
  await db().exec(`DROP TABLE IF EXISTS ${T}`);
  await db().exec(`CREATE TABLE ${T} (id TEXT PRIMARY KEY, stage TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0) STRICT`);
  await db().prepare(`INSERT INTO ${T} (id, stage) VALUES ('a', 'new'), ('b', 'new')`).run();
  await db().exec(`DROP TABLE IF EXISTS ${GUARD}`);
  // One named constraint per batch item, so the error says which item changed nothing.
  await db().exec(`CREATE TABLE ${GUARD} (item INTEGER NOT NULL, ${Array.from({ length: 50 }, (_, i) => `CONSTRAINT batch_item_${i + 1} CHECK (item <> ${i + 1})`).join(", ")})`);
});

describe("D1 behavior App Data relies on", () => {
  it("a failing statement rolls back the whole batch", async () => {
    const err = await failure(db().batch([db().prepare(`UPDATE ${T} SET stage = 'x' WHERE id = 'a'`), db().prepare(`INSERT INTO ${T} (id, stage) VALUES ('a', 'dup')`)]));
    expect(err).toContain("UNIQUE constraint failed");
    expect(await stage("a")).toBe("new");
  });

  it("changes() in a batch reports the statement before it", async () => {
    const [, hit] = await db().batch([db().prepare(`UPDATE ${T} SET v = v + 1 WHERE id = 'a'`), db().prepare("SELECT changes() AS c")]);
    const [, miss] = await db().batch([db().prepare(`UPDATE ${T} SET v = v + 1 WHERE id = 'zz'`), db().prepare("SELECT changes() AS c")]);
    expect(hit!.results).toEqual([{ c: 1 }]);
    expect(miss!.results).toEqual([{ c: 0 }]);
  });

  it("the guard fails the batch when a conditional write changed nothing, naming the item, and undoes earlier writes", async () => {
    const err = await failure(
      db().batch([
        db().prepare(`UPDATE ${T} SET stage = 'contacted', v = v + 1 WHERE id = 'b' AND v = 0`),
        guard(1),
        db().prepare(`UPDATE ${T} SET stage = 'showing', v = v + 1 WHERE id = 'a' AND v = 7`), // stale version
        guard(2),
      ]),
    );
    expect(err).toContain("CHECK constraint failed: batch_item_2");
    expect(await stage("b")).toBe("new");
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM ${GUARD}`).first()).toEqual({ n: 0 });
  });

  it("a passing guard writes nothing and resets changes(), so the audit row after it must not depend on changes()", async () => {
    const res = await db().batch([db().prepare(`UPDATE ${T} SET v = v + 1 WHERE id = 'a' AND v = 0`), guard(1), db().prepare("SELECT changes() AS c")]);
    expect(res[2]!.results).toEqual([{ c: 0 }]);
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM ${GUARD}`).first()).toEqual({ n: 0 });
    expect(await db().prepare(`SELECT v FROM ${T} WHERE id = 'a'`).first()).toEqual({ v: 1 });
  });

  it("raise() isn't available outside triggers (why the guard uses a CHECK constraint)", async () => {
    expect(await failure(db().batch([db().prepare("SELECT raise(ABORT, 'x')")]))).toContain("RAISE() may only be used within a trigger-program");
  });

  it("allows at most 100 bound parameters per statement", async () => {
    const cols = (n: number) => db().prepare(`SELECT ${Array.from({ length: n }, (_, i) => `?${i + 1} AS c${i}`).join(", ")}`).bind(...Array<number>(n).fill(1));
    expect(Object.keys((await cols(100).first()) ?? {})).toHaveLength(100);
    expect(await failure(cols(101).first())).toContain("between ?1 and ?100");
  });

  it("supports STRICT tables, enforced foreign keys, RETURNING, row values for paging, and ADD, RENAME and DROP COLUMN", async () => {
    expect(await failure(db().prepare(`INSERT INTO ${T} (id, stage, v) VALUES ('c', 'new', 'abc')`).run())).toContain("cannot store TEXT value in INTEGER column");
    expect(await db().prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
    await db().exec("DROP TABLE IF EXISTS spike_child");
    await db().exec(`CREATE TABLE spike_child (id TEXT PRIMARY KEY, p TEXT REFERENCES ${T}(id) ON DELETE CASCADE)`);
    expect(await failure(db().prepare("INSERT INTO spike_child VALUES ('k', 'missing')").run())).toContain("FOREIGN KEY constraint failed");
    await db().prepare("INSERT INTO spike_child VALUES ('k', 'a')").run();
    await db().prepare(`DELETE FROM ${T} WHERE id = 'a'`).run();
    expect(await db().prepare("SELECT COUNT(*) AS n FROM spike_child").first()).toEqual({ n: 0 });
    expect((await db().prepare(`UPDATE ${T} SET v = v + 1 WHERE id = 'b' RETURNING id, v`).all()).results).toEqual([{ id: "b", v: 1 }]);
    await db().prepare(`INSERT INTO ${T} (id, stage) VALUES ('c', 'new'), ('d', 'won')`).run();
    expect((await db().prepare(`SELECT id FROM ${T} WHERE (stage, id) < ('won', 'zz') ORDER BY stage DESC, id DESC`).all()).results).toEqual([{ id: "d" }, { id: "c" }, { id: "b" }]);
    await db().exec(`ALTER TABLE ${T} ADD COLUMN extra TEXT DEFAULT 'd'`);
    await db().exec(`ALTER TABLE ${T} RENAME COLUMN extra TO _dropped_extra`);
    await db().exec(`ALTER TABLE ${T} DROP COLUMN _dropped_extra`);
  });

  it("refuses SQL functions outside D1's allowlist (the compiler must only use allowed ones)", async () => {
    expect(await failure(db().prepare("SELECT sqlite_version()").first())).toContain("not authorized");
  });
});
