import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accounts, appAt, call, OWNER, PAGE, publishHtml, uniq } from "./helpers";

const SHEET = "1AbcDefGhiJklMnoPqrStuVwxYz0123456789abcdEFG";
const setConnectedApps = (state: "on" | "off") =>
  env.DB.prepare("INSERT OR REPLACE INTO feature_flags (name, state, updated_at, updated_by) VALUES ('connected_apps', ?, 0, 'test')").bind(state).run();

async function newApp(title = "Inbox") {
  const ns = uniq();
  const { site } = await (await publishHtml(OWNER, ns, "app", PAGE("x"), { title })).json<{ site: { id: string } }>();
  const origin = await appAt(ns, "app");
  const settings = async (as = OWNER) => (await call(`/app/apps/${site.id}`, { as })).text();
  const keys = (name: string, method: string, json?: unknown, as = OWNER) => call(`/_api/admin/sites/${site.id}/keys/${name}`, { as, method, ...(json ? { json } : {}) });
  const saveSecret = (name: string, value: string, hosts: string[]) => call(`${origin}/_api/secrets/${name}`, { as: OWNER, mount: "/", method: "PUT", json: { value, hosts } });
  return { ns, site, origin, settings, keys, saveSecret };
}

describe("the Connected apps tab, with the feature off", () => {
  it("isn't shown, and its key actions answer 404", async () => {
    await setConnectedApps("off");
    const { settings, keys, saveSecret } = await newApp();
    await saveSecret("quo", "k1", ["api.quo.com"]);
    const html = await settings();
    expect(html).not.toContain('id="tab-connected"');
    expect(html).not.toContain('href="/connected"');
    expect((await keys("quo", "DELETE")).status).toBe(404);
  });
});

describe("the Connected apps tab for editors", () => {
  it("shows the owner's list read-only when only the owner has the feature, and refuses their removals", async () => {
    await setConnectedApps("off");
    await env.DB.prepare("INSERT OR REPLACE INTO feature_flag_users (name, email, added_at) VALUES ('connected_apps', ?, 0)").bind(OWNER).run();
    try {
      const editor = `ed-${uniq()}@example.com`;
      await accounts(editor);
      const { site, settings } = await newApp();
      expect((await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { editors: [editor], sheets: [SHEET] } })).status).toBe(200);
      const mine = await settings();
      expect(mine).toContain(`data-sheet-remove="${SHEET}"`);
      const theirs = await settings(editor);
      expect(theirs).toContain('id="tab-connected"');
      expect(theirs).toContain('<span class="tab-badge" data-conn-count>1</span>');
      expect(theirs).toContain(`https://docs.google.com/spreadsheets/d/${SHEET}/edit`);
      expect(theirs).not.toContain("data-sheet-remove");
      expect(theirs).not.toContain("data-conn-remove");
      expect(theirs).toContain(`Only ${OWNER} can remove them.`);
      // The same call the owner's Remove makes, sent as the editor: refused, and the spreadsheet stays.
      const rm = await call(`/_api/admin/sites/${site.id}`, { as: editor, method: "PATCH", json: { sheets: [] } });
      expect(rm.status).toBe(403);
      expect(await settings(editor)).toContain(`data-sheet="${SHEET}"`);
    } finally {
      await env.DB.prepare("DELETE FROM feature_flag_users WHERE name = 'connected_apps' AND email = ?").bind(OWNER).run();
    }
  });
});

describe("the Connected apps tab", () => {
  beforeAll(() => setConnectedApps("on"));
  afterAll(() => setConnectedApps("off"));

  it("shows nothing connected for a new app, with a way to the Connected apps page", async () => {
    const html = await (await newApp()).settings();
    expect(html).toContain('id="tab-connected"');
    expect(html).toContain('<span class="tab-badge" data-conn-count>0</span>');
    expect(html).toContain("Nothing connected yet.");
    expect(html).toContain('<div class="conn-empty" data-conn-empty>');
    expect(html).toContain('<a href="/connected">Connected apps</a>'); // the menu links Connected apps again
  });

  it("doesn't list Google Sheets for apps without spreadsheets, even with Sheets connected", async () => {
    // The owner's Google Sheets connection (a row is enough for the page; it's never used here).
    await env.DB.prepare(
      "INSERT OR REPLACE INTO service_keys (owner_email, service, iv, ciphertext, hint, created_at, updated_at) VALUES (?, 'google_sheets', 'x', 'x', 'me@gmail.com', 0, 0)",
    ).bind(OWNER).run();
    try {
      const html = await (await newApp()).settings();
      expect(html).not.toContain('data-conn="sheets"');
      expect(html).toContain('<span class="tab-badge" data-conn-count>0</span>');
      expect(html).toContain('<div class="conn-empty" data-conn-empty>');
      // No Google Sheets button of any kind on an app that doesn't use it.
      expect(html).not.toContain("data-sheet-add-open");
      expect(html).not.toContain("spreadsheet</button>");
    } finally {
      await env.DB.prepare("DELETE FROM service_keys WHERE owner_email = ? AND service = 'google_sheets'").bind(OWNER).run();
    }
  });

  it("lists Gemini once the app is built to use it, its spreadsheets and its saved keys", async () => {
    const { site, settings, saveSecret } = await newApp();
    expect((await saveSecret("quo", "k1", ["api.quo.com"])).status).toBe(200);
    expect((await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { sheets: [`https://docs.google.com/spreadsheets/d/${SHEET}/edit`] } })).status).toBe(200);
    expect((await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { connectors: ["gemini"] } })).status).toBe(200);
    await env.DB.prepare("INSERT INTO audit (at, actor, action, target, detail, site_id) VALUES (?, ?, 'gemini', 'x', '{\"status\":200}', ?)").bind(Date.now(), OWNER, site.id).run();
    const html = await settings();
    expect(html).toContain('<span class="tab-badge" data-conn-count>3</span>');
    expect(html).toContain('data-conn="gemini"');
    expect(html).toContain("Last used just now.");
    expect(html).toContain(`<li class="sheet-item" data-sheet="${SHEET}">`);
    expect(html).toContain(`https://docs.google.com/spreadsheets/d/${SHEET}/edit`);
    expect(html).toContain(`>${SHEET}</a>`); // Sheets isn't connected, so its title can't be read
    expect(html).not.toContain("Add a spreadsheet");
    expect(html).toContain('data-key="quo"');
    expect(html).toContain("Only ever sent to api.quo.com, never shown in the app or to people you share it with.");
    expect(html).not.toContain("k1");
    expect(html).toContain("data-key-replace");
  });

  it("replaces a key for the same hosts, and removes one", async () => {
    const { site, keys, saveSecret } = await newApp();
    await saveSecret("quo", "old-key", ["api.quo.com"]);
    const before = await env.DB.prepare("SELECT ciphertext, hosts FROM secrets WHERE site_id = ? AND name = 'quo'").bind(site.id).first<{ ciphertext: string; hosts: string }>();
    const replaced = await keys("quo", "PUT", { value: "new-key" });
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject({ name: "quo", hosts: ["api.quo.com"] });
    const after = await env.DB.prepare("SELECT ciphertext, hosts FROM secrets WHERE site_id = ? AND name = 'quo'").bind(site.id).first<{ ciphertext: string; hosts: string }>();
    expect(after!.ciphertext).not.toBe(before!.ciphertext);
    expect(after!.hosts).toBe(before!.hosts);
    expect((await keys("quo", "PUT", { value: " " })).status).toBe(400);
    expect((await keys("missing", "PUT", { value: "x" })).status).toBe(404);
    expect((await keys("quo", "DELETE")).status).toBe(200);
    expect((await keys("quo", "DELETE")).status).toBe(404);
    const log = await (await call(`/app/apps/${site.id}/activity`, { as: OWNER })).text();
    expect(log).toContain("Removed the secret quo");
  });

  it("lets only the people who manage the app change its keys", async () => {
    const viewer = `v-${uniq()}@example.com`;
    await accounts(viewer);
    const { site, keys, saveSecret } = await newApp();
    await saveSecret("quo", "k1", ["api.quo.com"]);
    await call(`/_api/admin/sites/${site.id}`, { as: OWNER, method: "PATCH", json: { allowed_emails: [viewer] } });
    // Viewers can open the app but not manage it: refused, like its other settings.
    expect((await keys("quo", "PUT", { value: "x" }, viewer)).status).toBe(403);
    expect((await keys("quo", "DELETE", undefined, viewer)).status).toBe(403);
  });

  it("drops Where they're used: each connector has its own page with the apps that use it", async () => {
    const used = await newApp(`Used ${uniq()}`);
    await call(`/_api/admin/sites/${used.site.id}`, { as: OWNER, method: "PATCH", json: { sheets: [SHEET], connectors: ["gemini"] } });
    const page = await (await call("/app/connected", { as: OWNER })).text();
    expect(page).not.toContain("Where they're used");
    expect(page).toContain('<a class="cta" href="/connected/new">+ Custom connector</a>');
    expect(page).toContain('href="/connected/gemini"');
    const gemini = await (await call("/app/connected/gemini", { as: OWNER })).text();
    expect(gemini).toContain("Apps that use it");
    expect(gemini).toContain(`<a href="/apps/${used.site.id}">`);
    const sheets = await (await call("/app/connected/google-sheets", { as: OWNER })).text();
    expect(sheets).toContain(`<a href="/apps/${used.site.id}#connected">`);
  });
});
