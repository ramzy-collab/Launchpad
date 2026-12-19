// App Files: photos and documents attached to table rows (a "file" column).
// Design: docs/specs/2026-12-19-app-files.md. The bytes are in the FILES bucket under
// f/<site_key>/<file id>; the shard's _files table says whose upload it is and which row and
// column it's on. Who can open a file is who can read that column of that row.
import { audit } from "../audit";
import type { Env } from "../env";
import { now } from "../env";
import { ApiError, err } from "../errors";
import { flagOnForOwner } from "../flags";
import { rateLimit } from "../secrets";
import { b64encode, randomId } from "../util";
import { level, readFilter, visibleColumns, type AppDb, type Caller } from "./db";
import { acceptedTypes, FILE_ID_RE, FILE_MAX_MB, FILE_TYPES, fileColumns, maxFileBytes, type Column, type Table } from "./schema";
import { appDataOf, auditName, ensureShard, fileGuard, MAX_FILE_GUARDS, q, schemaOf, shardDb, shards, tableName, type AppDataRow } from "./store";

const DAY = 86_400_000;
/** A deleted file can't be opened at once, and is purged for good after this (decision 5). */
export const GRACE_MS = 7 * DAY;
/** A pending upload must be put on a row within this, or it's purged. */
export const PENDING_MS = DAY;
/** Per app (decision 3). Pending and attached files count; deleted ones don't. */
export const APP_MAX_BYTES = 2 * 1024 ** 3;
export const APP_MAX_FILES = 20_000;
export const DAY_MAX_BYTES = 500 * 1024 ** 2;
export const UPLOADS_PER_MINUTE = 60;
/** The most an AI tool reads of one file (decision 8). */
export const AI_MAX_BYTES = 5 * 1024 ** 2;
/** Files purged from the bucket per cron tick. */
export const PURGE_PER_TICK = 200;

export interface FileRow {
  id: string;
  site_key: string;
  status: "pending" | "attached" | "deleted";
  tbl: string | null;
  row_id: string | null;
  col: string | null;
  name: string;
  type: string;
  bytes: number;
  sha256: string;
  uploaded_by: string;
  created_at: number;
  attached_at: number | null;
  deleted_at: number | null;
  purge_after: number | null;
}

/** What apps see of a file. */
export interface FileInfo {
  id: string;
  name: string;
  type: string;
  bytes: number;
  url?: string;
}

export const fileKey = (siteKey: string, id: string) => `f/${siteKey}/${id}`;
const isPlatform = (c: Caller) => c.via === "automation" || c.via === "import" || c.via === "job";
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MB`;
const typesLabel = (c: Column) => acceptedTypes(c).map((t) => FILE_TYPES[t]?.label ?? t).join(", ");

/** Files is on for an app: the bucket is bound on this server and App Files (app_files) is on for its owner (decision 9). */
export async function filesAvailable(env: Env, ownerEmail: string): Promise<boolean> {
  return !!env.FILES && (await flagOnForOwner(env, "app_files", ownerEmail));
}

export const filesOff = () =>
  err(404, "not_available", "Files aren't available to this app.", "Ask a Formelab admin to turn on App Files for the app's owner.");

// ---------------------------------------------------------------------------
// Types and names (section 6)
// ---------------------------------------------------------------------------

const starts = (b: Uint8Array, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, s: string, at = 0) => starts(b, [...s].map((ch) => ch.charCodeAt(0)), at);
const HEIC_BRANDS = ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"];

/** Whether a file's bytes are what its type says: magic numbers, or UTF-8 text without NUL. */
export function bytesMatch(type: string, b: Uint8Array): boolean {
  switch (type) {
    case "image/png":
      return starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return starts(b, [0xff, 0xd8, 0xff]);
    case "image/gif":
      return ascii(b, "GIF87a") || ascii(b, "GIF89a");
    case "image/webp":
      return ascii(b, "RIFF") && ascii(b, "WEBP", 8);
    case "image/heic":
      return ascii(b, "ftyp", 4) && HEIC_BRANDS.some((brand) => ascii(b, brand, 8));
    case "application/pdf":
      return ascii(b, "%PDF-");
    case "text/plain":
    case "text/csv":
      if (b.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b);
        return true;
      } catch {
        return false;
      }
    default:
      // The Office formats are ZIP files.
      return FILE_TYPES[type] !== undefined && type.startsWith("application/vnd.openxmlformats") && starts(b, [0x50, 0x4b, 0x03, 0x04]);
  }
}

/** The uploader's file name for display and downloads only: no folders, control characters, quotes or direction marks; at most 200 characters. */
export function cleanName(raw: string | null | undefined, type: string): string {
  let n = raw ?? "";
  try {
    n = decodeURIComponent(n);
  } catch {
    /* keep it as sent */
  }
  n = n.split(/[\\/]/).pop() ?? "";
  n = n
    .replace(/[\u0000-\u001f\u007f-\u009f"'`<>\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  n = [...n].slice(0, 200).join("");
  return n || `file.${FILE_TYPES[type]?.ext ?? "bin"}`;
}

// ---------------------------------------------------------------------------
// Uploading (sections 4 and 8)
// ---------------------------------------------------------------------------

/** The file columns the caller could put a new file in: tables they may add or change rows in. */
function writableFileColumns(a: AppDb, c: Caller): Column[] {
  const out: Column[] = [];
  for (const t of Object.values(a.tables)) {
    if (level(t, "create", c) === "none" && level(t, "update", c) === "none") continue;
    const role = c.who.manages ? null : c.who.role;
    const blocked = new Set([...(role && t.readonly && Object.hasOwn(t.readonly, role) ? t.readonly[role]! : []), ...(role && t.hidden && Object.hasOwn(t.hidden, role) ? t.hidden[role]! : [])]);
    for (const n of fileColumns(t)) if (!blocked.has(n)) out.push(t.columns[n]!);
  }
  return out;
}

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const tooLarge = (maxBytes: number) =>
  err(413, "file_too_large", `This file is larger than ${mb(maxBytes)}, the most this app takes.`, "Pick a smaller file, or shrink the photo first.");
const full = (why: string) => err(507, "files_full", why, "Ask the app's owner to delete files the app no longer needs.");

/** Totals the app's quotas count: pending and attached files, and bytes uploaded in the last day. */
export async function fileTotals(a: AppDb): Promise<{ files: number; bytes: number; today: number }> {
  const r = await a.db
    .prepare(
      "SELECT (SELECT COUNT(*) FROM _files WHERE site_key = ?1 AND status IN ('pending', 'attached')) AS files, (SELECT COALESCE(SUM(bytes), 0) FROM _files WHERE site_key = ?1 AND status IN ('pending', 'attached')) AS bytes, (SELECT COALESCE(SUM(bytes), 0) FROM _files WHERE site_key = ?1 AND created_at > ?2) AS today",
    )
    .bind(a.key, now() - DAY)
    .first<{ files: number; bytes: number; today: number }>();
  return { files: r?.files ?? 0, bytes: r?.bytes ?? 0, today: r?.today ?? 0 };
}

function quotaRefusal(t: { files: number; bytes: number; today: number }, size: number): ApiError | null {
  if (t.files + 1 > APP_MAX_FILES) return full(`This app has ${APP_MAX_FILES.toLocaleString("en-US")} files, the most it can keep.`);
  if (t.bytes + size > APP_MAX_BYTES) return full("This app's files have reached 2 GB, the most it can keep.");
  if (t.today + size > DAY_MAX_BYTES) return full("This app has had 500 MB of files uploaded today, the most it takes in a day. Try again tomorrow.");
  return null;
}

/**
 * Stores an upload as a pending file: checks who, the rate, the type (declared and by its bytes),
 * the size and the app's quotas, puts the bytes in the bucket, then records it. Only its uploader
 * can put it on a row, within a day.
 */
export async function uploadFile(
  env: Env,
  a: AppDb,
  c: Caller,
  siteId: string,
  req: { body: ReadableStream<Uint8Array> | null; type: string | null; name: string | null; length: string | null },
): Promise<FileInfo> {
  if (c.who.guest || !c.who.email) throw err(403, "not_allowed", "People who open the app through its public link can't upload files.", "Sign in to the app to upload files.");
  const columns = writableFileColumns(a, c);
  if (!columns.length) throw err(403, "not_allowed", "Your role can't add files to anything in this app.", "The app's access rules (formelab.json) don't let your role do that. Ask the app's owner.");
  await rateLimit(env, `files:${siteId}:${c.who.email}`, UPLOADS_PER_MINUTE, `You uploaded more than ${UPLOADS_PER_MINUTE} files to this app in a minute.`, null, "Wait a minute, then upload the rest.");

  const type = (req.type ?? "").split(";")[0]!.trim().toLowerCase();
  const takes = columns.filter((col) => acceptedTypes(col).includes(type));
  if (!FILE_TYPES[type] || !takes.length) {
    const any = [...new Set(columns.flatMap((col) => acceptedTypes(col)))].map((t) => FILE_TYPES[t]?.label ?? t);
    throw err(415, "file_type", `This app doesn't take ${FILE_TYPES[type] ? `a ${FILE_TYPES[type]!.label}` : `files of type ${type || "(none)"}`}. It takes: ${any.join(", ")}.`, "Pick a file of one of those types. Send the file's own type as content-type.");
  }
  const maxBytes = Math.max(...takes.map(maxFileBytes));
  const declared = Number(req.length);
  if (req.length !== null && Number.isFinite(declared) && declared > maxBytes) throw tooLarge(maxBytes);
  const before = await fileTotals(a);
  const early = quotaRefusal(before, Number.isFinite(declared) ? declared : 0);
  if (early) throw early;

  const bytes = await readCapped(req.body, maxBytes);
  if (!bytes) throw tooLarge(maxBytes);
  if (!bytes.byteLength) throw err(400, "bad_request", "The file is empty.", "Pick a file with something in it.");
  if (!bytesMatch(type, bytes)) {
    throw err(415, "file_type", `This file isn't a ${FILE_TYPES[type]!.label}: its contents don't match its type.`, "Pick the file again, or save it in that format first.");
  }
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const id = randomId("fl_", 20);
  const name = cleanName(req.name, type);
  const at = now();
  await env.FILES!.put(fileKey(a.key, id), bytes, { httpMetadata: { contentType: type }, sha256 });
  // The quotas are checked again in the same statement that records the file, so two uploads at once can't both fit.
  const res = await a.db
    .prepare(
      `INSERT INTO _files (id, site_key, status, name, type, bytes, sha256, uploaded_by, created_at, purge_after)
       SELECT ?1, ?2, 'pending', ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE (SELECT COUNT(*) FROM _files WHERE site_key = ?2 AND status IN ('pending', 'attached')) < ?10
         AND (SELECT COALESCE(SUM(bytes), 0) FROM _files WHERE site_key = ?2 AND status IN ('pending', 'attached')) + ?5 <= ?11
         AND (SELECT COALESCE(SUM(bytes), 0) FROM _files WHERE site_key = ?2 AND created_at > ?12) + ?5 <= ?13`,
    )
    .bind(id, a.key, name, type, bytes.byteLength, sha256, c.who.email, at, at + PENDING_MS, APP_MAX_FILES, APP_MAX_BYTES, at - DAY, DAY_MAX_BYTES)
    .run();
  if (!res.meta.changes) {
    await env.FILES!.delete(fileKey(a.key, id)).catch(() => {});
    throw quotaRefusal(await fileTotals(a), bytes.byteLength) ?? full("This app can't take more files now.");
  }
  return { id, name, type, bytes: bytes.byteLength };
}

// ---------------------------------------------------------------------------
// Attaching, replacing and removing (sections 4 and 7), inside a write's batch
// ---------------------------------------------------------------------------

/** A file statement in a write's batch, for the app's Activity once the batch has run. */
export interface FileOp {
  stmt: D1PreparedStatement;
  kind: "attach" | "remove";
  table: string;
  col: string | null;
  rowId: string;
  id?: string;
  at: number;
}

/** What a failed attach guard was checking, to explain it. */
export interface FileGuardInfo {
  id: string;
  table: string;
  col: string;
  column: Column;
}

/**
 * The statements that keep _files in step with a row's file columns, for a write that sets them:
 * the file in the column before (if it changes) becomes deleted, and the new one is attached,
 * guarded so the batch fails unless it was the caller's own pending upload of a type and size the
 * column takes (or already this row's file). `guards` collects what each guard checks.
 */
export function fileWrites(a: AppDb, c: Caller, tn: string, t: Table, rowId: string, stored: Record<string, string | number | null>, isNew: boolean, guards: FileGuardInfo[], at = now(), ops?: FileOp[]): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  for (const col of fileColumns(t)) {
    if (!(col in stored)) continue;
    const v = stored[col] as string | null;
    if (v !== null && isPlatform(c)) {
      throw err(403, "not_allowed", `${tn}.${col} is a file column. Jobs and automations can only empty it: files are uploaded by people in the app.`, "Leave it out, or set it to null.");
    }
    if (!isNew) {
      const stmt = a.db
        .prepare("UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?2 WHERE site_key = ?3 AND tbl = ?4 AND row_id = ?5 AND col = ?6 AND status = 'attached' AND id IS NOT ?7")
        .bind(at, at + GRACE_MS, a.key, tn, rowId, col, v);
      stmts.push(stmt);
      ops?.push({ stmt, kind: "remove", table: tn, col, rowId, at });
    }
    if (v === null) continue;
    if (guards.length >= MAX_FILE_GUARDS) throw err(400, "bad_request", `A write can attach at most ${MAX_FILE_GUARDS} files.`, "Send fewer at once.");
    const column = t.columns[col]!;
    const attach = a.db
        .prepare(
          `UPDATE _files SET status = 'attached', tbl = ?1, row_id = ?2, col = ?3,
             attached_at = CASE WHEN status = 'pending' THEN ?4 ELSE attached_at END,
             purge_after = CASE WHEN status = 'pending' THEN ?5 ELSE purge_after END
           WHERE id = ?6 AND site_key = ?7 AND (
             (status = 'pending' AND uploaded_by = ?8 AND created_at > ?9 AND type IN (SELECT value FROM json_each(?10)) AND bytes <= ?11)
             OR (status = 'attached' AND tbl = ?1 AND row_id = ?2 AND col = ?3))
           RETURNING attached_at, name`,
        )
        .bind(tn, rowId, col, at, column.keep_days ? at + column.keep_days * DAY : null, v, a.key, c.who.email ?? "", at - PENDING_MS, JSON.stringify(acceptedTypes(column)), maxFileBytes(column));
    stmts.push(attach);
    ops?.push({ stmt: attach, kind: "attach", table: tn, col, rowId, id: v, at });
    guards.push({ id: v, table: tn, col, column });
    stmts.push(fileGuard(a.db, guards.length));
  }
  return stmts;
}

/** A deleted row's files become deleted in the same batch (rows a cascade removes are found by the sweep). */
export function fileDeletes(a: AppDb, tn: string, t: Table, rowId: string, at = now(), ops?: FileOp[]): D1PreparedStatement[] {
  if (!fileColumns(t).length) return [];
  const stmt = a.db
    .prepare("UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?2 WHERE site_key = ?3 AND tbl = ?4 AND row_id = ?5 AND status = 'attached'")
    .bind(at, at + GRACE_MS, a.key, tn, rowId);
  ops?.push({ stmt, kind: "remove", table: tn, col: null, rowId, at });
  return [stmt];
}

/**
 * After a write's batch: files newly put on rows (file_upload) and files removed from them
 * (file_delete) go in the app's Activity. Pending uploads don't: most are attached at once.
 */
export async function auditFileOps(a: AppDb, c: Caller, stmts: D1PreparedStatement[], results: D1Result<unknown>[], ops: FileOp[]) {
  for (const op of ops) {
    const r = results[stmts.indexOf(op.stmt)];
    if (!r) continue;
    try {
      if (op.kind === "attach") {
        const got = (r.results as { attached_at: number; name: string }[])[0];
        if (got?.attached_at === op.at) await audit(a.env, c.actor, "file_upload", null, { siteId: a.site.id, file: op.id, name: got.name, table: op.table, column: op.col, row: op.rowId, via: c.via, client: c.client ?? null });
      } else if (r.meta.changes) {
        await audit(a.env, c.actor, "file_delete", null, { siteId: a.site.id, count: r.meta.changes, table: op.table, column: op.col, row: op.rowId, via: c.via, client: c.client ?? null });
      }
    } catch (e) {
      console.error("file audit failed", e instanceof Error ? e.message : "");
    }
  }
}

/** The failed file guard in a batch's error message, if that's why it failed. */
export const failedFileGuard = (message: string, guards: FileGuardInfo[]) => {
  const m = /CHECK constraint failed: file_item_(\d+)/.exec(message);
  return m ? guards[Number(m[1]) - 1] ?? null : null;
};

/** Why a file couldn't be attached, worked out after the batch failed. */
export async function explainFile(a: AppDb, c: Caller, g: FileGuardInfo, prefix = ""): Promise<ApiError> {
  const f = await a.db.prepare("SELECT * FROM _files WHERE id = ? AND site_key = ?").bind(g.id, a.key).first<FileRow>();
  const where = `${prefix}${g.table}.${g.col}`;
  if (!f || f.status === "deleted" || (f.status === "pending" && f.created_at <= now() - PENDING_MS)) {
    return err(404, "not_found", `${where}: there's no file ${g.id} to put there. A file has to go on a row within a day of uploading it.`, "Upload the file again with formelab.files.upload, then use the new id.");
  }
  if (f.status === "pending" && f.uploaded_by !== c.who.email) {
    return err(403, "file_not_yours", `${where}: someone else uploaded that file. Only the person who uploads a file can put it on a row.`, "Upload the file yourself, then use the id you get back.");
  }
  if (f.status === "attached") {
    return err(409, "file_used", `${where}: that file is already on another row. A file belongs to one row and column.`, "Upload the file again to put it here too.");
  }
  if (!acceptedTypes(g.column).includes(f.type)) {
    return err(415, "file_type", `${where} takes ${typesLabel(g.column)}, not a ${FILE_TYPES[f.type]?.label ?? f.type}.`, "Pick a file of a type the column takes.");
  }
  if (f.bytes > maxFileBytes(g.column)) {
    return err(413, "file_too_large", `${where} takes files up to ${mb(maxFileBytes(g.column))}; this one is ${mb(f.bytes)}.`, "Pick a smaller file, or shrink the photo first.");
  }
  return err(409, "conflict", `${where}: the file changed while it was being saved.`, "Try again.");
}

// ---------------------------------------------------------------------------
// Reading (sections 4 and 7)
// ---------------------------------------------------------------------------

/**
 * A row's file columns as objects ({id, name, type, bytes, url}) instead of ids, or null when the
 * file is gone. AI tools get no url (they read files with read_file).
 */
export async function withFiles(a: AppDb, c: Caller, tn: string, rows: Record<string, unknown>[]): Promise<void> {
  const t = a.tables[tn];
  if (!t || !rows.length) return;
  const cols = fileColumns(t).filter((n) => rows.some((r) => n in r));
  if (!cols.length) return;
  const ids = [...new Set(rows.flatMap((r) => cols.map((n) => r[n]).filter((v): v is string => typeof v === "string")))];
  const found = new Map<string, Pick<FileRow, "id" | "name" | "type" | "bytes" | "tbl" | "row_id" | "col">>();
  if (ids.length) {
    const { results } = await a.db
      .prepare("SELECT id, name, type, bytes, tbl, row_id, col FROM _files WHERE site_key = ? AND status = 'attached' AND id IN (SELECT value FROM json_each(?))")
      .bind(a.key, JSON.stringify(ids))
      .all<Pick<FileRow, "id" | "name" | "type" | "bytes" | "tbl" | "row_id" | "col">>();
    for (const f of results) found.set(f.id, f);
  }
  for (const r of rows) {
    for (const n of cols) {
      if (!(n in r)) continue;
      const f = typeof r[n] === "string" ? found.get(r[n] as string) : undefined;
      r[n] =
        f && f.tbl === tn && f.row_id === r.id && f.col === n
          ? { id: f.id, name: f.name, type: f.type, bytes: f.bytes, ...(c.via === "ai" ? {} : { url: `/_files/${f.id}` }) }
          : null;
    }
  }
}

/**
 * The file if the caller may open it: their own pending upload, or a file on a row and column they
 * may read now (role, own rows, grants, hidden columns, guests). Anything else is null, the same as
 * a file that doesn't exist.
 */
export async function findFile(a: AppDb, c: Caller, id: unknown): Promise<{ f: FileRow; column: Column | null } | null> {
  if (typeof id !== "string" || !FILE_ID_RE.test(id)) return null;
  const f = await a.db.prepare("SELECT * FROM _files WHERE id = ? AND site_key = ?").bind(id, a.key).first<FileRow>();
  if (!f) return null;
  if (f.status === "pending") {
    return !c.who.guest && c.who.email && f.uploaded_by === c.who.email && f.created_at > now() - PENDING_MS ? { f, column: null } : null;
  }
  if (f.status !== "attached" || !f.tbl || !f.col || !f.row_id || !Object.hasOwn(a.tables, f.tbl)) return null;
  const t = a.tables[f.tbl]!;
  const column = Object.hasOwn(t.columns, f.col) ? t.columns[f.col]! : null;
  if (column?.type !== "file" || !visibleColumns(t, c).includes(f.col)) return null;
  const filter = readFilter(a, t, c);
  if (!filter) return null;
  const row = await a.db
    .prepare(`SELECT ${q(f.col)} AS v FROM ${q(tableName(a.key, f.tbl))} WHERE ${q("id")} = ? AND ${filter.sql}`)
    .bind(f.row_id, ...filter.binds)
    .first<{ v: unknown }>();
  return row?.v === f.id ? { f, column } : null;
}

const SAFE_HEADERS = {
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};

/** The same answer for "not allowed" and "not found", so ids can't be probed. */
export const fileNotFound = () =>
  new Response("There's no file here that you can open.", { status: 404, headers: { ...SAFE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });

const disposition = (kind: "inline" | "attachment", name: string) => {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

/** GET /_files/:id: the read check, then the bytes with headers that keep them from running as the app. */
export async function serveFile(env: Env, a: AppDb, c: Caller, id: string, req: Request): Promise<Response> {
  const found = await findFile(a, c, id);
  if (!found || !env.FILES) return fileNotFound();
  const { f } = found;
  let range = req.headers.get("range");
  let obj: R2ObjectBody | null;
  try {
    obj = await env.FILES.get(fileKey(a.key, f.id), range ? { range: req.headers } : undefined);
  } catch {
    // A range R2 can't serve: send the whole file instead.
    range = null;
    obj = await env.FILES.get(fileKey(a.key, f.id));
  }
  if (!obj) return fileNotFound();
  const download = new URL(req.url).searchParams.has("download");
  const inline = !download && !!FILE_TYPES[f.type]?.inline;
  const headers = new Headers({
    ...SAFE_HEADERS,
    "Content-Type": f.type.startsWith("text/") ? `${f.type}; charset=utf-8` : f.type,
    "Content-Disposition": disposition(inline ? "inline" : "attachment", f.name),
    "Accept-Ranges": "bytes",
  });
  const r = (obj as R2ObjectBody & { range?: R2Range }).range;
  if (range && r) {
    const total = obj.size;
    const offset = "suffix" in r && r.suffix !== undefined ? Math.max(total - r.suffix, 0) : ("offset" in r ? r.offset ?? 0 : 0);
    const length = "suffix" in r && r.suffix !== undefined ? total - offset : ("length" in r && r.length !== undefined ? r.length : total - offset);
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${total}`);
    headers.set("Content-Length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

/** GET /_api/files/:id: what a file is, with the same check. */
export async function fileInfo(a: AppDb, c: Caller, id: unknown): Promise<FileInfo & { status: "pending" | "attached" }> {
  const found = await findFile(a, c, id);
  if (!found) throw err(404, "not_found", "There's no file with this id that you can open.", "Check the id; the file may have been removed.");
  const { f } = found;
  return { id: f.id, name: f.name, type: f.type, bytes: f.bytes, url: `/_files/${f.id}`, status: f.status as "pending" | "attached" };
}

// ---------------------------------------------------------------------------
// AI tools (section 9, decision 8)
// ---------------------------------------------------------------------------

export type AiContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

/**
 * One file's contents for an AI tool: only a file on a row and column the person may read, in a
 * column that doesn't opt out ("ai": false), at most 5 MB. Every read is in the app's Activity.
 */
export async function readFileForAi(env: Env, a: AppDb, c: Caller, id: unknown, target: string, tool: string): Promise<{ info: FileInfo; content: AiContent }> {
  const found = await findFile(a, c, id);
  if (!found || found.f.status !== "attached" || !env.FILES) {
    throw err(404, "not_found", `There's no file ${typeof id === "string" ? id.slice(0, 40) : ""} that you can open.`, "Use the id of a file on a row a search or get tool returned.");
  }
  const { f, column } = found;
  if (column?.ai === false) {
    throw err(403, "not_allowed", `The app doesn't let AI tools read files in ${f.tbl}.${f.col}.`, "Open the file in the app instead. Its name, type and size are on the row.");
  }
  if (f.bytes > AI_MAX_BYTES) throw err(413, "file_too_large", `This file is ${mb(f.bytes)}; AI tools can read files up to ${mb(AI_MAX_BYTES)}.`, "Open the file in the app instead.");
  const obj = await env.FILES.get(fileKey(a.key, f.id));
  if (!obj) throw err(404, "not_found", "This file is no longer there.", "It may have been removed.");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  await audit(env, c.actor, "file_ai_read", target, { siteId: a.site.id, file: f.id, name: f.name, table: f.tbl, column: f.col, tool, client: c.client ?? null });
  const info: FileInfo = { id: f.id, name: f.name, type: f.type, bytes: f.bytes };
  if (f.type.startsWith("text/")) return { info, content: { type: "text", text: new TextDecoder().decode(bytes) } };
  if (FILE_TYPES[f.type]?.inline) return { info, content: { type: "image", data: b64encode(bytes), mimeType: f.type } };
  return { info, content: { type: "resource", resource: { uri: `formelab-file:${f.id}/${encodeURIComponent(f.name)}`, mimeType: f.type, blob: b64encode(bytes) } } };
}

// ---------------------------------------------------------------------------
// Owners' view (section 10)
// ---------------------------------------------------------------------------

export interface FilesSummary {
  files: number;
  bytes: number;
  maxFiles: number;
  maxBytes: number;
  columns: { table: string; column: string; files: number; bytes: number }[];
}

export async function filesSummary(env: Env, siteId: string): Promise<FilesSummary | null> {
  const row = await appDataOf(env, siteId);
  if (!row) return null;
  const tables = schemaOf(row);
  if (!Object.values(tables).some((t) => fileColumns(t).length)) return null;
  const db = shardDb(env, row.shard);
  await ensureShard(db, row.shard);
  const { results } = await db
    .prepare("SELECT tbl, col, COUNT(*) AS files, SUM(bytes) AS bytes FROM _files WHERE site_key = ? AND status IN ('pending', 'attached') GROUP BY tbl, col ORDER BY bytes DESC")
    .bind(row.site_key)
    .all<{ tbl: string | null; col: string | null; files: number; bytes: number }>();
  return {
    files: results.reduce((s, r) => s + r.files, 0),
    bytes: results.reduce((s, r) => s + r.bytes, 0),
    maxFiles: APP_MAX_FILES,
    maxBytes: APP_MAX_BYTES,
    columns: results.filter((r) => r.tbl && r.col).slice(0, 5).map((r) => ({ table: r.tbl!, column: r.col!, files: r.files, bytes: r.bytes })),
  };
}

// ---------------------------------------------------------------------------
// The cron: retention, the sweep, and purging (section 7)
// ---------------------------------------------------------------------------

/**
 * Every tick: files past keep_days are removed from their rows; files whose row, column or table
 * is gone become deleted (rows a cascade removed); pending uploads past a day and deleted files
 * past the grace period are purged from the bucket, at most PURGE_PER_TICK.
 */
export async function filesHousekeeping(env: Env, sweep = true): Promise<{ purged: number }> {
  if (!env.FILES) return { purged: 0 };
  const t = now();
  const { results: apps } = await env.DB.prepare("SELECT * FROM app_data").all<AppDataRow>();
  const byKey = new Map(apps.map((r) => [r.site_key, r]));
  let budget = PURGE_PER_TICK;
  let purged = 0;
  for (const s of shards(env)) {
    const db = shardDb(env, s);
    await ensureShard(db, s);

    // Retention per column (decision 6): the file leaves its row, which is recorded in the row's history.
    const { results: expired } = await db
      .prepare("SELECT id, site_key, tbl, row_id, col FROM _files WHERE status = 'attached' AND purge_after IS NOT NULL AND purge_after <= ? LIMIT ?")
      .bind(t, PURGE_PER_TICK)
      .all<Pick<FileRow, "id" | "site_key" | "tbl" | "row_id" | "col">>();
    for (const f of expired) {
      const mark = db.prepare("UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?2 WHERE id = ?3 AND status = 'attached'").bind(t, t + GRACE_MS, f.id);
      try {
        await db.batch([
          db
            .prepare(`UPDATE ${q(tableName(f.site_key, f.tbl!))} SET ${q(f.col!)} = NULL, ${q("updated_at")} = ?1, ${q("updated_by")} = 'formelab:retention', ${q("_version")} = ${q("_version")} + 1 WHERE ${q("id")} = ?2 AND ${q(f.col!)} = ?3`)
            .bind(t, f.row_id, f.id),
          db.prepare(`INSERT INTO ${q(auditName(f.site_key))} (at, actor, via, client, op, tbl, row_id, columns) VALUES (?, 'formelab:retention', 'job', NULL, 'update', ?, ?, ?)`).bind(t, f.tbl, f.row_id, JSON.stringify([f.col])),
          mark,
        ]);
      } catch {
        await mark.run();
      }
    }

    // The sweep: attached files whose row, column or table is gone.
    if (sweep) {
      for (const app of apps.filter((r) => r.shard === s && r.state === "ready")) {
        const tables = schemaOf(app);
        const slots = Object.entries(tables).flatMap(([tn, tt]) => fileColumns(tt).map((col) => `${tn}.${col}`));
        const stmts = [
          db
            .prepare("UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?2 WHERE site_key = ?3 AND status = 'attached' AND (tbl || '.' || col) NOT IN (SELECT value FROM json_each(?4))")
            .bind(t, t + GRACE_MS, app.site_key, JSON.stringify(slots)),
          ...Object.entries(tables)
            .filter(([, tt]) => fileColumns(tt).length)
            .map(([tn]) =>
              db
                .prepare(`UPDATE _files SET status = 'deleted', deleted_at = ?1, purge_after = ?2 WHERE site_key = ?3 AND tbl = ?4 AND status = 'attached' AND NOT EXISTS (SELECT 1 FROM ${q(tableName(app.site_key, tn))} r WHERE r.${q("id")} = _files.row_id)`)
                .bind(t, t + GRACE_MS, app.site_key, tn),
            ),
        ];
        try {
          await db.batch(stmts);
        } catch (e) {
          console.error("files sweep failed", e instanceof Error ? e.message : "");
        }
      }
    }

    // Purge: deleted files past the grace period, then pending uploads nobody used.
    for (const status of ["deleted", "pending"] as const) {
      if (budget <= 0) break;
      const { results: due } = await db
        .prepare("SELECT id, site_key FROM _files WHERE status = ? AND purge_after <= ? LIMIT ?")
        .bind(status, t, budget)
        .all<{ id: string; site_key: string }>();
      if (!due.length) continue;
      await env.FILES.delete(due.map((f) => fileKey(f.site_key, f.id)));
      await db.prepare("DELETE FROM _files WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(due.map((f) => f.id))).run();
      budget -= due.length;
      purged += due.length;
      if (status !== "deleted") continue;
      const perApp = new Map<string, number>();
      for (const f of due) perApp.set(f.site_key, (perApp.get(f.site_key) ?? 0) + 1);
      for (const [key, n] of perApp) {
        const app = byKey.get(key);
        if (app && app.state !== "dropping") await audit(env, "formelab:files", "files_purged", null, { siteId: app.site_id, count: n }).catch(() => {});
      }
    }
  }
  return { purged };
}
