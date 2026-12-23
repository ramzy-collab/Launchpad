// App Files (docs/specs/2026-12-19-app-files.md): file columns, uploading, attaching, opening with
// the row's read access, removal, retention and purging, through the app's runtime API.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { openDb, write, type Caller } from "../src/appdata/db";
import { bytesMatch, cleanName, fileKey, filesHousekeeping, GRACE_MS } from "../src/appdata/files";
import { checkTableSave, parseTables } from "../src/appdata/schema";
import { appAt, call, OWNER, PAGE, publishZip, uniq } from "./helpers";
import FIXTURE from "../docs/test-plans/fixtures/app-files/formelab.json";

const ADMIN = "boss@example.com";
const AGENT = "agent@example.com";
const AGENT2 = "agent2@example.com";

type Err = { error: { code: string; message: string } };
type FileOut = { id: string; name: string; type: string; bytes: number; url?: string };
type Row = Record<string, unknown> & { id: string; _version: number };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2, 3, 4, 5, 6, 7, 8]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj << >> endobj\ntrailer\n%%EOF\n");
const BIG_PDF = new Uint8Array(30_000).fill(32);
BIG_PDF.set(PDF);
const CSV = new TextEncoder().encode("name,stage\nAda,new\n");
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");

const TABLES = {
  showings: {
    owner_column: "agent",
    columns: {
      agent: { type: "email" },
      address: { type: "text", max: 200 },
      photo: { type: "file", accept: ["image/*"] },
      floor_plan: { type: "file", accept: ["application/pdf"], max_mb: 0.02 },
      office_doc: { type: "file", accept: ["text/plain", "text/csv", "application/pdf"] },
    },
    access: { read: { admin: "all", agent: "own", guest: "all" }, create: { admin: "all", agent: "own" }, update: { admin: "all", agent: "own" }, delete: { admin: "all", agent: "own" } },
    hidden: { agent: ["office_doc"], guest: ["photo", "floor_plan", "office_doc"] },
  },
  showing_photos: {
    owner_via: "showing",
    columns: {
      showing: { type: "ref", table: "showings", on_delete: "cascade", required: true },
      photo: { type: "file", accept: ["image/*"], required: true, keep_days: 30 },
      caption: { type: "text", max: 200 },
    },
    access: { read: { admin: "all", agent: "own" }, create: { admin: "all", agent: "own" }, delete: { admin: "all" } },
  },
};
const ACTIONS = {
  add_photo: {
    description: "Add a photo to a showing.",
    input: { showing: { type: "ref", table: "showings", required: true }, photo: { type: "file", accept: ["image/*"], required: true }, caption: { type: "text", max: 200 } },
    roles: { admin: "all", agent: "own" },
    subject: "showing",
    do: [{ insert: "showing_photos", values: { showing: "{{input.showing}}", photo: "{{input.photo}}", caption: "{{input.caption}}" }, as: "photo" }],
    returns: { photo: "inserted.photo" },
  },
  clear_photo: {
    description: "Take the main photo off a showing.",
    input: { showing: { type: "ref", table: "showings", required: true } },
    roles: { admin: "all", agent: "own" },
    subject: "showing",
    do: [{ update: "subject", set: { photo: null } }],
  },
};
const RULES = { default_role: "agent", manage_roles: ["admin"], tables: TABLES, actions: ACTIONS };

const flag = (name: string, state: "on" | "off") =>
  env.DB.prepare("INSERT INTO feature_flags (name, state, updated_at) VALUES (?1, ?2, 0) ON CONFLICT(name) DO UPDATE SET state = ?2").bind(name, state).run();

beforeAll(async () => {
  await flag("app_tables", "on");
  await flag("app_files", "on");
});

async function app(rules: unknown = RULES) {
  const ns = uniq();
  const res = await publishZip(OWNER, ns, "crm", { "index.html": PAGE("<script>formelab.db; formelab.files</script>"), "formelab.json": JSON.stringify(rules) }, { allowed_emails: `${ADMIN}, ${AGENT}, ${AGENT2}`, confirm_public: "true" });
  expect(res.status, await res.clone().text()).toBe(201);
  const { site } = await res.json<{ site: { id: string } }>();
  const origin = await appAt(ns, "crm");
  await call(`${origin}/_api/roles/${encodeURIComponent(ADMIN)}`, { as: OWNER, mount: "/", method: "PUT", json: { role: "admin" } });
  const upload = (as: string, bytes: Uint8Array, type: string, name = "front door.png", headers: Record<string, string> = {}) =>
    call(`${origin}/_api/files`, { as, mount: "/", method: "POST", body: bytes, headers: { "content-type": type, "x-file-name": encodeURIComponent(name), ...headers } });
  const uploaded = async (as: string, bytes: Uint8Array, type: string, name?: string) => {
    const res = await upload(as, bytes, type, name);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json<{ file: FileOut }>()).file;
  };
  const db = (as: string, op: string, body: unknown) => call(`${origin}/_api/db/${op}`, { as, mount: "/", method: "POST", json: body });
  const writeOne = async (as: string, w: unknown) => {
    const res = await db(as, "write", { writes: [w], single: true });
    const body = await res.json<{ results: { row: Row }[] } & Err>();
    return { status: res.status, row: body.results?.[0]?.row, error: body.error };
  };
  const open = (as: string | null, path: string, headers: Record<string, string> = {}) => call(`${origin}${path}`, { ...(as ? { as } : {}), headers });
  const store = () => openDb(env, { id: site.id, owner_email: OWNER });
  return { ns, id: site.id, origin, upload, uploaded, db, writeOne, open, store };
}

const fileRow = async (key: string, id: string) => env.APPDATA_0!.prepare("SELECT * FROM _files WHERE id = ? AND site_key = ?").bind(id, key).first<Record<string, unknown>>();

describe("App Files: declaring file columns", () => {
  const access = { read: { admin: "all" } };
  const one = (columns: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    try {
      parseTables({ t: { columns, access, ...extra } });
      return "ok";
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("takes accept from the allowlist, max_mb, keep_days and ai, and refuses everything else", () => {
    expect(one({ f: { type: "file", accept: ["image/*", "application/pdf", ".docx"], max_mb: 5, keep_days: 365, ai: false } })).toBe("ok");
    expect(one({ f: { type: "file" } })).toMatch(/accept must list the types/);
    expect(one({ f: { type: "file", accept: ["image/svg+xml"] } })).toMatch(/accept must list the types.*HTML, SVG/);
    expect(one({ f: { type: "file", accept: ["text/html"] } })).toMatch(/accept must list/);
    expect(one({ f: { type: "file", accept: ["application/zip"] } })).toMatch(/accept must list/);
    expect(one({ f: { type: "file", accept: ["image/*"], max_mb: 11 } })).toMatch(/max_mb must be a number of megabytes up to 10/);
    expect(one({ f: { type: "file", accept: ["image/*"], keep_days: 0 } })).toMatch(/keep_days must be a whole number/);
    expect(one({ f: { type: "file", accept: ["image/*"], ai: "no" } })).toMatch(/ai must be true or false/);
    expect(one({ f: { type: "file", accept: ["image/*"], unique: true } })).toMatch(/file columns can't be unique/);
    expect(one({ f: { type: "file", accept: ["image/*"], source: "gmail" } })).toMatch(/source can only be "user"/);
    expect(one({ f: { type: "text", accept: ["image/*"] } })).toMatch(/accept, max_mb, keep_days and ai are for file columns/);
    expect(one({ f: { type: "file", accept: ["image/*"] } }, { indexes: [["f"]] })).toMatch(/file columns can't be indexed/);
  });

  it("keeps automations from saving into file columns", () => {
    const tables = parseTables({ t: { columns: { f: { type: "file", accept: ["image/*"] } }, access } }).tables;
    expect(() => checkTableSave("a", { table: "t", values: { f: "x" } }, tables)).toThrow(/file column/);
  });

  it("refuses an upsert that sets a file column, and publishing file columns while App Files is off", async () => {
    const upsert = {
      ...RULES,
      tables: { ...TABLES, showings: { ...TABLES.showings, columns: { ...TABLES.showings.columns, address: { type: "text", max: 200, unique: true } } } },
      actions: { put: { description: "Upsert.", input: { photo: { type: "file", accept: ["image/*"] } }, roles: { admin: "all" }, do: [{ upsert: "showings", on: "address", values: { address: "x", photo: "{{input.photo}}" } }] } },
    };
    const ns = uniq();
    const res = await publishZip(OWNER, ns, "crm", { "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(upsert) }, { confirm_public: "true" });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/upsert can't set/);

    await flag("app_files", "off");
    try {
      const off = await publishZip(OWNER, uniq(), "crm", { "index.html": PAGE("<script>formelab.db</script>"), "formelab.json": JSON.stringify(RULES) }, { confirm_public: "true" });
      expect(off.status).toBe(400);
      expect((await off.json<Err>()).error).toMatchObject({ code: "not_available" });
    } finally {
      await flag("app_files", "on");
    }
  });
});

describe("App Files: the browser test plan's fixture", () => {
  it("publishes", async () => {
    const a = await app(FIXTURE);
    expect((await a.uploaded(AGENT, PNG, "image/png")).type).toBe("image/png");
  });
});

describe("App Files: types and names", () => {
  it("checks a file's first bytes against its type", () => {
    expect(bytesMatch("image/png", PNG)).toBe(true);
    expect(bytesMatch("image/png", HTML)).toBe(false);
    expect(bytesMatch("image/jpeg", JPEG)).toBe(true);
    expect(bytesMatch("application/pdf", PDF)).toBe(true);
    expect(bytesMatch("text/csv", CSV)).toBe(true);
    expect(bytesMatch("text/plain", new Uint8Array([104, 105, 0, 1]))).toBe(false);
    expect(bytesMatch("text/plain", new Uint8Array([0xff, 0xfe, 0xfd]))).toBe(false);
    expect(bytesMatch("application/vnd.openxmlformats-officedocument.wordprocessingml.document", new Uint8Array([0x50, 0x4b, 3, 4, 0]))).toBe(true);
    expect(bytesMatch("image/svg+xml", new TextEncoder().encode("<svg/>"))).toBe(false);
  });

  it("cleans names: no folders, control characters, quotes or direction marks", () => {
    expect(cleanName(encodeURIComponent("../../etc/pass\u0000wd\".png"), "image/png")).toBe("passwd.png");
    expect(cleanName("C:\\Users\\me\\kitchen 'unit 3'.jpg", "image/jpeg")).toBe("kitchen unit 3.jpg");
    expect(cleanName("evil\u202egnp.exe", "image/png")).toBe("evilgnp.exe");
    expect(cleanName("", "application/pdf")).toBe("file.pdf");
    expect(cleanName("x".repeat(300), "image/png")).toHaveLength(200);
  });
});

describe("App Files: uploading and attaching", () => {
  it("an agent uploads a photo, puts it on their showing, and opens it with safe headers", async () => {
    const a = await app();
    const file = await a.uploaded(AGENT, PNG, "image/png");
    expect(file).toMatchObject({ name: "front door.png", type: "image/png", bytes: PNG.length, url: `/_files/${file.id}` });
    expect(file.id).toMatch(/^fl_[a-z2-7]{20}$/);
    // Pending: only its uploader can open it or see what it is.
    expect((await a.open(AGENT, `/_files/${file.id}`)).status).toBe(200);
    expect((await a.open(AGENT2, `/_files/${file.id}`)).status).toBe(404);
    const info = await call(`${a.origin}/_api/files/${file.id}`, { as: AGENT, mount: "/" });
    expect(await info.json()).toMatchObject({ file: { id: file.id, status: "pending" } });

    const made = await a.writeOne(AGENT, { insert: "showings", values: { address: "12 Elm St", photo: file.id } });
    expect(made.status, JSON.stringify(made.error)).toBe(200);
    expect(made.row!.photo).toEqual({ id: file.id, name: "front door.png", type: "image/png", bytes: PNG.length, url: `/_files/${file.id}` });
    const read = await a.db(AGENT, "get", { table: "showings", id: made.row!.id });
    expect(((await read.json<{ row: Row }>()).row.photo as FileOut).id).toBe(file.id);

    const res = await a.open(AGENT, `/_files/${file.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="front door.png"; filename\*=UTF-8''front%20door.png$/);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect((await a.open(AGENT, `/_files/${file.id}?download=1`)).headers.get("content-disposition")).toMatch(/^attachment;/);
    // A range, for resuming large downloads.
    const part = await a.open(AGENT, `/_files/${file.id}`, { range: "bytes=0-7" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-7/${PNG.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(PNG.slice(0, 8));
    const odd = await a.open(AGENT, `/_files/${file.id}`, { range: "bytes=999-5" });
    expect(odd.status).toBeLessThan(500);

    // Who else may open it: the admin (all rows) yes; another agent and a stranger's guess, the same 404.
    expect((await a.open(ADMIN, `/_files/${file.id}`)).status).toBe(200);
    const other = await a.open(AGENT2, `/_files/${file.id}`);
    const missing = await a.open(AGENT2, "/_files/fl_aaaaaaaaaaaaaaaaaaaa");
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await other.text()).toBe(await missing.text());
    expect(other.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

    // The app's Activity has the upload (attached files only).
    const act = await env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = 'file_upload'").bind(a.id).all<{ detail: string }>();
    expect(act.results.map((r) => JSON.parse(r.detail))).toEqual([expect.objectContaining({ file: file.id, name: "front door.png", table: "showings", column: "photo" })]);
  });

  it("serves documents only as downloads, and hides files in columns a role can't see", async () => {
    const a = await app();
    const doc = await a.uploaded(ADMIN, CSV, "text/csv", "leads.csv");
    const made = await a.writeOne(ADMIN, { insert: "showings", values: { agent: AGENT, address: "1 Oak", office_doc: doc.id } });
    expect(made.status, JSON.stringify(made.error)).toBe(200);
    const res = await a.open(ADMIN, `/_files/${doc.id}`);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="leads.csv"/);
    // The row is the agent's, but office_doc is hidden from agents: not in the row, and the file is a 404.
    const row = (await (await a.db(AGENT, "get", { table: "showings", id: made.row!.id })).json<{ row: Row }>()).row;
    expect(row).not.toHaveProperty("office_doc");
    expect((await a.open(AGENT, `/_files/${doc.id}`)).status).toBe(404);
  });

  it("refuses uploads of the wrong type, disguised files, oversize files, and from people who can't add files", async () => {
    const a = await app();
    const fail = async (res: Response) => ({ status: res.status, ...(await res.json<Err>()).error });
    expect(await fail(await a.upload(AGENT, HTML, "text/html", "x.html"))).toMatchObject({ status: 415, code: "file_type" });
    expect(await fail(await a.upload(AGENT, new TextEncoder().encode("<svg/>"), "image/svg+xml"))).toMatchObject({ status: 415, code: "file_type" });
    // HTML sent as a PNG: its bytes give it away.
    expect(await fail(await a.upload(AGENT, HTML, "image/png"))).toMatchObject({ status: 415, code: "file_type", message: expect.stringMatching(/contents don't match/) });
    expect(await fail(await a.upload(AGENT, new Uint8Array(), "image/png"))).toMatchObject({ status: 400 });
    const big = new Uint8Array(10 * 1024 * 1024 + 10);
    big.set(PNG);
    expect(await fail(await a.upload(AGENT, big, "image/png"))).toMatchObject({ status: 413, code: "file_too_large" });

    // A role with no table it may add to or change can't upload at all.
    const readOnly = { default_role: "viewer", tables: { t: { columns: { f: { type: "file", accept: ["image/*"] } }, access: { read: { viewer: "all" } } } } };
    const b = await app(readOnly);
    expect(await fail(await b.upload(AGENT, PNG, "image/png"))).toMatchObject({ status: 403, code: "not_allowed" });
  });

  it("checks the column, the uploader and that a file is used once when it's put on a row", async () => {
    const a = await app();
    const mine = await a.uploaded(AGENT, PNG, "image/png");
    // Someone else's pending upload.
    const theirs = await a.writeOne(AGENT2, { insert: "showings", values: { address: "x", photo: mine.id } });
    expect(theirs).toMatchObject({ status: 403, error: { code: "file_not_yours" } });
    // A PDF into a column that takes images.
    const pdf = await a.uploaded(AGENT, PDF, "application/pdf", "plan.pdf");
    expect(await a.writeOne(AGENT, { insert: "showings", values: { address: "x", photo: pdf.id } })).toMatchObject({ status: 415, error: { code: "file_type" } });
    // A PDF bigger than floor_plan's max_mb (the upload fit office_doc's 10 MB, the column is smaller).
    // (Agents can't write office_doc, so for them the PDF limit is floor_plan's and the upload itself is refused.)
    expect((await a.upload(AGENT, BIG_PDF, "application/pdf", "big.pdf")).status).toBe(413);
    const big = await a.uploaded(ADMIN, BIG_PDF, "application/pdf", "big.pdf");
    expect(await a.writeOne(ADMIN, { insert: "showings", values: { agent: AGENT, address: "x", floor_plan: big.id } })).toMatchObject({ status: 413, error: { code: "file_too_large" } });
    // Used once: on one row, then refused on another; nothing of the failed write was saved.
    const first = await a.writeOne(AGENT, { insert: "showings", values: { address: "one", photo: mine.id } });
    expect(first.status).toBe(200);
    expect(await a.writeOne(AGENT, { insert: "showings", values: { address: "two", photo: mine.id } })).toMatchObject({ status: 409, error: { code: "file_used" } });
    const rows = (await (await a.db(AGENT, "select", { table: "showings" })).json<{ rows: Row[] }>()).rows;
    expect(rows.map((r) => r.address)).toEqual(["one"]);
    // Saving the row again with the same file (or the object it reads as) keeps it.
    const again = await a.writeOne(AGENT, { update: "showings", id: first.row!.id, values: { photo: first.row!.photo, address: "one!" } });
    expect(again.status, JSON.stringify(again.error)).toBe(200);
    expect((again.row!.photo as FileOut).id).toBe(mine.id);
    // A pending upload older than a day can't be attached.
    const old = await a.uploaded(AGENT, JPEG, "image/jpeg", "old.jpg");
    const store = await a.store();
    await env.APPDATA_0!.prepare("UPDATE _files SET created_at = created_at - 90000000 WHERE id = ?").bind(old.id).run();
    expect(await a.writeOne(AGENT, { insert: "showings", values: { address: "x", photo: old.id } })).toMatchObject({ status: 404, error: { code: "not_found" } });
    expect(store.key).toBeTruthy();
    // Jobs and automations can only empty a file column.
    const job: Caller = { who: { manages: false, guest: false, email: null, role: null }, via: "job", actor: "formelab:job:x" };
    const fresh = await a.uploaded(AGENT, PNG, "image/png");
    await expect(write(store, job, [{ update: "showings", id: first.row!.id, values: { photo: fresh.id } }])).rejects.toMatchObject({ code: "not_allowed" });
    await write(store, job, [{ update: "showings", id: first.row!.id, values: { photo: null } }]);
    expect((await fileRow(store.key, mine.id))!.status).toBe("deleted");
  });

  it("filters file columns only on whether they're empty, and never sorts or groups on them", async () => {
    const a = await app();
    const f = await a.uploaded(AGENT, PNG, "image/png");
    await a.writeOne(AGENT, { insert: "showings", values: { address: "with", photo: f.id } });
    await a.writeOne(AGENT, { insert: "showings", values: { address: "without" } });
    const sel = async (query: unknown) => {
      const res = await a.db(AGENT, "select", { table: "showings", query });
      return { status: res.status, body: await res.json<{ rows: Row[] } & Err>() };
    };
    expect((await sel({ where: { photo: { null: false } } })).body.rows.map((r) => r.address)).toEqual(["with"]);
    expect((await sel({ where: { photo: null } })).body.rows.map((r) => r.address)).toEqual(["without"]);
    expect((await sel({ where: { photo: f.id } })).status).toBe(400);
    expect((await sel({ order: ["photo"] })).status).toBe(400);
    const grouped = await a.db(AGENT, "count", { table: "showings", query: { group: "photo" } });
    expect(grouped.status).toBe(400);
  });

  it("enforces the app's quotas", async () => {
    const a = await app();
    const store = await a.store();
    await env.APPDATA_0!.prepare("INSERT INTO _files (id, site_key, status, name, type, bytes, sha256, uploaded_by, created_at) VALUES ('fl_filler', ?, 'attached', 'x', 'image/png', ?, '', 'x', 0)")
      .bind(store.key, 2 * 1024 ** 3 - 10)
      .run();
    const res = await a.upload(AGENT, PNG, "image/png");
    expect(res.status).toBe(507);
    expect((await res.json<Err>()).error).toMatchObject({ code: "files_full", message: expect.stringMatching(/2 GB/) });
  });
});

describe("App Files: replacing, removing, retention and purging", () => {
  it("replacing or clearing a file deletes the old one; deleting a row deletes its files", async () => {
    const a = await app();
    const store = await a.store();
    const one = await a.uploaded(AGENT, PNG, "image/png");
    const two = await a.uploaded(AGENT, JPEG, "image/jpeg", "two.jpg");
    const row = (await a.writeOne(AGENT, { insert: "showings", values: { address: "x", photo: one.id } })).row!;
    const replaced = await a.writeOne(AGENT, { update: "showings", id: row.id, values: { photo: two.id } });
    expect((replaced.row!.photo as FileOut).id).toBe(two.id);
    const gone = (await fileRow(store.key, one.id))!;
    expect(gone).toMatchObject({ status: "deleted" });
    expect((gone.purge_after as number) - (gone.deleted_at as number)).toBe(GRACE_MS);
    expect((await a.open(AGENT, `/_files/${one.id}`)).status).toBe(404);
    expect((await a.open(AGENT, `/_files/${two.id}`)).status).toBe(200);

    const del = await a.db(AGENT, "write", { writes: [{ delete: "showings", id: row.id }], single: true });
    expect(del.status).toBe(200);
    expect((await fileRow(store.key, two.id))!.status).toBe("deleted");
    expect((await a.open(AGENT, `/_files/${two.id}`)).status).toBe(404);
    const removed = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE site_id = ? AND action = 'file_delete'").bind(a.id).first<number>("n");
    expect(removed).toBe(2);
  });

  it("actions put files on rows and clear them; the sweep catches rows a cascade removed", async () => {
    const a = await app();
    const store = await a.store();
    const showing = (await a.writeOne(AGENT, { insert: "showings", values: { address: "x" } })).row!;
    const f = await a.uploaded(AGENT, PNG, "image/png");
    const run = (as: string, name: string, input: unknown) => call(`${a.origin}/_api/actions/${name}`, { as, mount: "/", method: "POST", json: { input } });
    const added = await run(AGENT, "add_photo", { showing: showing.id, photo: f.id, caption: "Kitchen" });
    expect(added.status, await added.clone().text()).toBe(200);
    const { result } = await added.json<{ result: { photo: Row } }>();
    expect((result.photo.photo as FileOut).id).toBe(f.id);
    // Someone else's upload, through an action.
    const g = await a.uploaded(AGENT, PNG, "image/png");
    const admins = await run(ADMIN, "add_photo", { showing: showing.id, photo: g.id });
    expect(admins.status).toBe(403);
    expect((await admins.json<Err>()).error.code).toBe("file_not_yours");

    // The cascade: deleting the showing removes its photo rows inside SQLite; the sweep marks their files.
    const del = await a.db(ADMIN, "write", { writes: [{ delete: "showings", id: showing.id }], single: true });
    expect(del.status).toBe(200);
    expect((await a.open(AGENT, `/_files/${f.id}`)).status).toBe(404);
    expect((await fileRow(store.key, f.id))!.status).toBe("attached");
    await filesHousekeeping(env, true);
    expect((await fileRow(store.key, f.id))!.status).toBe("deleted");

    // clear_photo empties a file column through an update step.
    const s2 = (await a.writeOne(AGENT, { insert: "showings", values: { address: "y", photo: g.id } })).row!;
    expect((await run(AGENT, "clear_photo", { showing: s2.id })).status).toBe(200);
    expect((await fileRow(store.key, g.id))!.status).toBe("deleted");
  });

  it("purges deleted files after the grace period, unused uploads after a day, and files past keep_days", async () => {
    const a = await app();
    const store = await a.store();
    const unused = await a.uploaded(AGENT, PNG, "image/png");
    const removed = await a.uploaded(AGENT, PNG, "image/png");
    const kept = await a.uploaded(AGENT, PNG, "image/png");
    const showing = (await a.writeOne(AGENT, { insert: "showings", values: { address: "x", photo: removed.id } })).row!;
    await a.writeOne(AGENT, { update: "showings", id: showing.id, values: { photo: null } });
    const photo = (await a.writeOne(AGENT, { insert: "showing_photos", values: { showing: showing.id, photo: kept.id } })).row!;
    const keptRow = (await fileRow(store.key, kept.id))!;
    expect((keptRow.purge_after as number) - (keptRow.attached_at as number)).toBe(30 * 86_400_000);

    // Not yet: nothing is purged inside the grace period or the day.
    await filesHousekeeping(env, false);
    expect(await env.FILES!.head(fileKey(store.key, removed.id))).not.toBeNull();
    expect(await env.FILES!.head(fileKey(store.key, unused.id))).not.toBeNull();

    await env.APPDATA_0!.prepare("UPDATE _files SET purge_after = 1 WHERE id IN (?, ?, ?)").bind(unused.id, removed.id, kept.id).run();
    await filesHousekeeping(env, false);
    expect(await env.FILES!.head(fileKey(store.key, removed.id))).toBeNull();
    expect(await env.FILES!.head(fileKey(store.key, unused.id))).toBeNull();
    expect(await fileRow(store.key, removed.id)).toBeNull();
    // keep_days: the file left its row (in the row's history), and waits out the grace period.
    expect((await fileRow(store.key, kept.id))!.status).toBe("deleted");
    const after = (await (await a.db(ADMIN, "get", { table: "showing_photos", id: photo.id })).json<{ row: Row }>()).row;
    expect(after.photo).toBeNull();
    expect(after.updated_by).toBe("formelab:retention");
    const purged = await env.DB.prepare("SELECT detail FROM audit WHERE site_id = ? AND action = 'files_purged'").bind(a.id).first<string>("detail");
    expect(JSON.parse(purged!)).toMatchObject({ count: 1 });
  });

  it("deleting the app makes its files unreadable at once and purges them", async () => {
    const a = await app();
    const store = await a.store();
    const f = await a.uploaded(AGENT, PNG, "image/png");
    await a.writeOne(AGENT, { insert: "showings", values: { address: "x", photo: f.id } });
    const del = await call(`/_api/admin/sites/${a.id}`, { as: OWNER, method: "DELETE" });
    expect(del.status, await del.clone().text()).toBeLessThan(300);
    expect((await fileRow(store.key, f.id))!.status).toBe("deleted");
    await filesHousekeeping(env, false);
    expect(await env.FILES!.head(fileKey(store.key, f.id))).toBeNull();
  });
});
