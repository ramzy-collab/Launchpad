// Connected apps: the services a person's apps can use through Formelab, each with its own page
// (/connected/<name>): the apps built to use it, its settings and what happened to it. Built-in
// ones (Google Gemini, Google Sheets) and the person's own custom connectors. Behind the
// connected_apps flag.
import { issuerOf } from "../supabaseid";
import type { Context } from "hono";
import { ctxOf } from "../api";
import { gmailOverview, listOutbox, listRuns } from "../automations";
import { gmailConfigured, gmailEligible, listMailboxes, MAILBOXES_PER_PERSON } from "../gmail";
import { describeImport, IMPORT, importGoing, isoDay, listImports } from "../gmailimport";
import { appsUsing, connectorActivity, getConnector, listConnectors, planKeyMove, useCounts, type AppUse, type ConnectorView } from "../connectors";
import type { AppEnv } from "../env";
import { GEMINI_DAILY_DEFAULT, GEMINI_DAILY_MAX, GEMINI_MODEL_NAME, GEMINI_VIEWER_PER_DAY, geminiStatus } from "../gemini";
import { notFoundPage, plainPage } from "../serve";
import { siteName } from "../sites";
import { sheetsConfigured, sheetsStatus } from "../sheets";
import { ago, escapeHtml as e, parseJsonArray } from "../util";
import { AI_LOGOS } from "./logos";
import { connectorLogo, fmtTime, GMAIL_LOGO, SHEETS_LOGO, shell } from "./page";
import { SERVICE_ICONS, SPRITE_URL } from "./services";

const on = (c: Context<AppEnv>) => !!c.get("features")?.has("connected_apps");

/** The coming-soon wall: each logo drawn once in a cached sprite and reused. */
function soonWall(compact: boolean): string {
  const tiles = Array.from({ length: Math.max(150, SERVICE_ICONS.length) }, (_, n) => {
    const i = n % SERVICE_ICONS.length;
    return `<svg class="svc" viewBox="0 0 48 48"><use href="${SPRITE_URL}#svc-${i}"/></svg>`;
  }).join("");
  return `<section class="soon-wall${compact ? " compact" : ""}">
  <div class="wall" aria-hidden="true">${tiles}</div>
  <div class="soon-card">
    <p class="eyebrow">${compact ? "More coming soon" : "Coming soon"}</p>
    <h2>Plug your apps into the tools you already use</h2>
    <p>${
      compact
        ? "Next up: Stripe, Gmail, Notion and more, built in. Until then, any service with an API key works as a custom connector."
        : "Soon you'll connect services like Google Sheets, Stripe, Gmail and Notion here, once, and any of your apps can use them. No keys to copy, no code to write."
    }</p>
    <p class="muted">Looking for Claude, ChatGPT or Gemini chat? They're under <a href="/connect">Connect your AI</a>.</p>
  </div>
</section>`;
}

const usedBy = (n: number) => (n ? `<strong>${n} app${n === 1 ? "" : "s"}</strong> use${n === 1 ? "s" : ""} it` : "Not used yet");

function tile(o: { href: string; logo: string; name: string; about: string; chip: string; foot?: string; side?: string }): string {
  return `<a class="cx-tile" href="${e(o.href)}">
  <span class="cx-top"><span class="conn-ic">${o.logo}</span>${o.chip}</span>
  <span class="cx-name">${e(o.name)}</span>
  <span class="cx-about">${e(o.about)}</span>
  ${o.foot !== undefined ? `<span class="cx-foot"><span>${o.foot}</span>${o.side ? `<span>${e(o.side)}</span>` : ""}</span>` : ""}
</a>`;
}

const CONNECTED = `<span class="chip ok">Connected</span>`;
const CUSTOM = `<span class="chip custom">Custom</span>`;

const GEMINI_ABOUT = "AI that writes, sorts and summarizes inside your apps.";
const SHEETS_ABOUT = "Read and add rows to the spreadsheets you pick.";

/** Connected apps: what's connected, what else there is, and + Custom connector. */
export async function connectedPage(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  if (!on(c)) return shell(c, user, "connected", soonWall(false));
  const ctx = ctxOf(c);
  const [gemini, sheets, custom, counts, move, sheetsUse] = await Promise.all([
    geminiStatus(c.env, user.email),
    sheetsStatus(c.env, user.email),
    listConnectors(c.env, user.email),
    useCounts(c.env, user.email),
    planKeyMove(ctx),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM sites WHERE owner_email = ? AND json_array_length(sheets) > 0").bind(user.email).first<{ n: number }>(),
  ]);
  const geminiTile = (chip: string, foot?: string) =>
    tile({ href: "/connected/gemini", logo: AI_LOGOS.gemini ?? "", name: "Google Gemini", about: GEMINI_ABOUT, chip, foot, side: gemini.lastUsedAt ? `Used ${ago(gemini.lastUsedAt)}` : undefined });
  const sheetsTile = (chip: string, foot?: string) =>
    tile({ href: "/connected/google-sheets", logo: SHEETS_LOGO(), name: "Google Sheets", about: SHEETS_ABOUT, chip, foot, side: sheets.connected ? sheets.account : undefined });
  const connected: string[] = [];
  const more: string[] = [];
  const connect = `<span class="chip link">Connect</span>`;
  if (gemini.connected) connected.push(geminiTile(CONNECTED, usedBy(counts.get("gemini") ?? 0)));
  else more.push(geminiTile(connect));
  if (sheets.connected) connected.push(sheetsTile(CONNECTED, usedBy(sheetsUse?.n ?? 0)));
  else more.push(sheetsTile(sheetsConfigured(c.env) ? connect : `<span class="chip">Not set up yet</span>`));
  if (c.get("features")?.has("gmail")) {
    const boxes = (await listMailboxes(c.env, user.email)).map((m) => m.account_email);
    const about = "Let apps handle new emails in the background.";
    (boxes.length ? connected : more).push(tile({ href: "/connected/gmail", logo: GMAIL_LOGO, name: "Gmail", about, chip: boxes.length ? CONNECTED : `<span class="chip link">Open</span>`, side: boxes.length ? (boxes.length === 1 ? boxes[0] : `${boxes.length} mailboxes`) : undefined }));
  }
  for (const k of custom) {
    connected.push(
      tile({ href: `/connected/${encodeURIComponent(k.name)}`, logo: connectorLogo(k.label), name: k.label, about: k.description || `Sent only to ${k.hosts.join(", ")}.`, chip: CUSTOM, foot: usedBy(counts.get(k.name) ?? 0), side: k.hosts[0] }),
    );
  }
  const moveable = move.moves.reduce((n, m) => n + m.apps.length, 0);
  const moveBox = move.moves.length
    ? `<section class="cx-move" aria-labelledby="cx-move-title">
  <div class="cx-move-txt">
    <h2 id="cx-move-title">Turn your saved keys into connectors</h2>
    <p>${moveable} key${moveable === 1 ? "" : "s"} saved in your apps can become ${move.moves.length === 1 ? "a connector" : `${move.moves.length} connectors`}: ${move.moves
      .map((m) => `<strong>${e(m.name)}</strong> (${e(m.apps.map((a) => a.name).join(", "))})`)
      .join(", ")}. Apps with the same key share one connector, and they keep working as they are.</p>
    ${move.kept.length ? `<p class="muted">${move.kept.length} stay${move.kept.length === 1 ? "s" : ""} in ${move.kept.length === 1 ? "its app" : "their apps"}: ${e(move.kept.map((k) => `${k.name} in ${k.app}`).join(", "))}.</p>` : ""}
  </div>
  <button type="button" class="secondary" data-action="keys-move">Turn them into connectors</button>
</section>`
    : "";
  const body = `<div class="page-head cx-head">
  <div><h1>Connected apps</h1><p>Connect a service once, then ask your AI to use it in an app. Open one to see the apps that use it.</p></div>
  <a class="cta" href="/connected/new">+ Custom connector</a>
</div>
${moveBox}
<section class="cx-group" aria-labelledby="cx-connected">
  <div class="cx-group-head"><h2 id="cx-connected">Connected</h2><p class="muted">Only you, and the apps built to use them, can use these.</p></div>
  ${connected.length ? `<div class="cx-grid">${connected.join("\n")}</div>` : `<div class="conn-empty"><strong>Nothing connected yet.</strong><br>Connect one below, or make a custom connector for any service with an API key.</div>`}
</section>
${
  more.length
    ? `<section class="cx-group" aria-labelledby="cx-more">
  <div class="cx-group-head"><h2 id="cx-more">More to connect</h2><p class="muted">Built into Formelab. Don't see yours? Make a <a href="/connected/new">custom connector</a>.</p></div>
  <div class="cx-grid">${more.join("\n")}</div>
</section>`
    : ""
}
${soonWall(true)}`;
  return shell(c, user, "connected", body, "Connected apps", { pageHead: false });
}

/** The top of a connector's page: back to Connected apps, its logo, name and state. */
function pageTop(logo: string, name: string, line: string, action = ""): string {
  return `<nav class="crumb" aria-label="Breadcrumb"><a href="/connected">Connected apps</a><span aria-hidden="true">/</span><span>${e(name)}</span></nav>
<div class="cx-page-head">
  <span class="conn-ic big">${logo}</span>
  <div class="cx-page-title"><h1>${e(name)}</h1><p>${line}</p></div>
  ${action}
</div>`;
}

/** Apps that use a connector, each with its calls in the last 30 days. */
function appsPanel(apps: AppUse[], what: string, empty: string): string {
  const rows = apps
    .map(
      (a) => `<li><span class="cx-app">${e((a.name[0] ?? "?").toUpperCase())}</span><span class="cx-app-txt"><a href="/apps/${e(encodeURIComponent(a.id))}">${e(a.name)}</a><span>${
        a.lastUsedAt ? `Last used ${e(ago(a.lastUsedAt))}` : "Not used in the last 30 days"
      }</span></span><span class="cx-num">${a.calls} ${what}${a.calls === 1 ? "" : "s"}</span></li>`,
    )
    .join("");
  return `<div class="cx-panel-head"><h2>Apps that use it</h2>${apps.length ? `<span class="muted">Last 30 days</span>` : ""}</div>
  ${apps.length ? `<ul class="cx-apps">${rows}</ul>` : `<div class="conn-empty">${empty}</div>`}`;
}

function activityList(items: { at: number; text: string }[]): string {
  if (!items.length) return "";
  return `<h2>Recent activity</h2>
  <ul class="cx-log">${items.map((i) => `<li><span>${e(i.text)}</span><time>${e(ago(i.at))}</time></li>`).join("")}</ul>`;
}

const ACTIVITY: Record<string, (d: Record<string, unknown>) => string> = {
  connector_create: () => "You made this connector",
  connector_update: (d) =>
    Array.isArray(d.fields) && d.fields.length === 1 && d.fields[0] === "identity"
      ? `You turned ${d.identity === false ? "off" : "on"} sending each person's identity`
      : `You changed its ${(Array.isArray(d.fields) ? d.fields.map(String) : []).map((f) => (f === "auth" ? "way of sending the key" : f === "hosts" ? "hosts" : f === "label" ? "name" : f)).join(", ") || "settings"}`,
  connector_key: () => "You replaced the key",
  connector_identity_key: () => "You replaced the signing key for each person's identity",
  connector_move: (d) => `You turned the saved keys${d.apps ? ` of ${d.apps} app${d.apps === 1 ? "" : "s"}` : ""} into this connector`,
};

/** /connected/<name>: one connector's page. */
/**
 * The starter policies for a Supabase connector (spec step 6b). Several of the owner's apps can use one
 * connector, and a token's formelab_role and formelab_manages only mean something in the app it came
 * from, so the first, restrictive policy lets in only the apps the owner meant, by id.
 */
function identitySql(apps: { id: string }[]): string {
  // Only Formelab's own ids go into SQL the owner will run: app names are text editors can change.
  const ids = apps.filter((a) => /^s_[a-z2-7]{1,40}$/.test(a.id)).map((a) => `'${a.id}'`);
  return `-- Only these apps' calls, whatever else uses this connector later.
create policy "Only my apps" on leads as restrictive to authenticated
  using (auth.jwt() ->> 'formelab_app' in (${ids.join(", ") || "'<app id>'"}));

-- Then who sees which rows.
create policy "Own rows" on leads for select to authenticated
  using (
    auth.jwt() ->> 'email' = assigned_to
    or coalesce((auth.jwt() ->> 'formelab_manages')::boolean, false)
  );`;
}

/** "Each person's identity" for a Supabase connector (spec step 6b): the switch, then how to set it up. */
function identityBlock(k: { name: string; identity: boolean }, issuer: string, apps: { id: string; name: string }[]): string {
  const setup = k.identity
    ? `<p class="muted">In Supabase: Authentication, Sign In / Providers, <strong>Third-Party Auth</strong>, Add provider, <strong>Custom OIDC</strong>. Paste this as the Issuer URL:</p>
    <div class="linkbox"><code>${e(issuer)}</code><button type="button" class="small" data-copy-text="${e(issuer)}" data-copied="Issuer URL copied" aria-label="Copy the issuer URL">Copy</button></div>
    <p class="muted"><strong>After a new signing key</strong> (turning this off and on again, or Replace signing key below), remove the issuer URL in Supabase and add it again. Supabase doesn't pick up a new key by itself, and calls fail until you do.</p>
    <p class="muted">Then write row-level security policies that read the person from the token: <code>auth.jwt() -&gt;&gt; 'email'</code>, <code>'formelab_role'</code> (their role in the app's rules), <code>'formelab_manages'</code> (true for the app's owner and editors) and <code>'formelab_app'</code> (which app is calling). <code>auth.uid()</code> doesn't work here.</p>
    <p class="muted"><strong>Check the app too.</strong> Any of your apps you let use ${e(k.name)} sends tokens to this project, and a role or manager status only counts in the app it came from: an editor of one app would otherwise get what managers of another get. The first policy below lets in only the apps that use it now.</p>
    ${apps.length ? `<p class="muted">The apps in it: ${apps.map((a) => `${e(a.name)} (<code>${e(a.id)}</code>)`).join(", ")}.</p>` : ""}
    <pre class="cx-code">${e(identitySql(apps))}</pre>
    <h3 class="subhead">If the signing key may have leaked</h3>
    <p class="muted">Replace it: Formelab signs with a new key from now on and stops publishing the old one. Supabase doesn't pick up a new key by itself, so calls fail until you remove the issuer URL under Third-Party Auth and add it again.</p>
    <button type="button" class="secondary" data-identity-rotate data-name="${e(k.name)}">Replace signing key</button>`
    : "";
  return `<h2>Each person's identity</h2>
    <p class="muted">For a Supabase project. With every call, Formelab sends a token naming the signed-in person, good for 60 seconds, so your row-level security policies decide what each person sees. Use the project's publishable (anon) key, never its secret one.</p>
    <p class="note" id="identity-power"><strong>This gives Formelab full access to the project.</strong> Supabase accepts any role in a token from an issuer it trusts, including service_role, which skips your policies. Formelab only ever sends "authenticated", but anyone who got this connector's signing key could read and change everything in the project, the same as with its service key. Formelab keeps the key encrypted and it never leaves the server. Turn this on only if you trust Formelab with that.</p>
    <div class="setting"><div class="setting-text"><strong id="lbl-identity">Send each person's identity</strong><span>Only to your project's supabase.co address.</span></div><label class="switch"><input type="checkbox" role="switch" data-connector-identity data-name="${e(k.name)}" aria-labelledby="lbl-identity" aria-describedby="identity-power"${k.identity ? " checked" : ""}><span aria-hidden="true"></span></label></div>
    ${setup}`;
}

export async function connectorPage(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  if (!on(c)) return notFoundPage();
  const name = c.req.param("name") ?? "";
  if (name === "gemini") return geminiPage(c);
  if (name === "google-sheets") return sheetsPage(c);
  if (name === "new") return newConnectorPage(c);
  const k = await getConnector(c.env, user.email, name);
  if (!k) return plainPage(404, "Not found", "You don't have a connector by that name. It may have been deleted.");
  const [apps, log] = await Promise.all([appsUsing(c.env, user.email, k.name), connectorActivity(c.env, user.email, k.name)]);
  const path = k.hosts.find((h) => !h.startsWith("*.")) ? "/v1/..." : `https://${k.hosts[0]!.slice(2)}/...`;
  const sample = k.identity
    ? `const res = await formelab.connectors.fetch("${k.name}", "/rest/v1/leads?select=*");\nconst rows = res.json(); // only the rows your policies let this person see`
    : k.auth === "placeholder"
      ? `await formelab.secrets.proxy("${k.name}", {\n  url: "https://${k.hosts[0]!.replace(/^\*\./, "")}/...",\n  headers: { Authorization: "Bearer {{value}}" },\n});`
      : `const res = await formelab.connectors.fetch("${k.name}", "${path}", {\n  method: "POST",\n  body: { ... },\n});\nconst data = res.json();`;
  const body = `${pageTop(connectorLogo(k.label), k.label, `${CUSTOM} ${e(k.description || `Sent only to ${k.hosts.join(", ")}.`)}`)}
<div class="cx-cols">
  <section class="cx-panel">
    ${appsPanel(apps, "request", `No app uses ${e(k.label)} yet. Ask your AI to build an app with it, or to add it to one you have, for example "text me when a new lead comes in, with ${e(k.label)}".`)}
    <p class="muted">An app uses ${e(k.label)} when it's built to. To stop an app using it, remove it on the app's Connected apps tab.</p>
    <h2>How apps use it</h2>
    <p class="muted">The app names ${e(k.name)} in its code. Formelab adds the key on the way out, so it never reaches the app, its code or the people you share it with. People who can open the app can still make their own calls with it to ${e(k.hosts.join(", "))}, not only the ones the app makes.</p>
    <pre class="cx-code">${e(sample)}</pre>
  </section>
  <section class="cx-panel">
    <h2>Settings</h2>
    <p class="muted">Changes save as you make them.</p>
    ${settingsFields(k)}
    <h2>Key</h2>
    <p class="muted">${k.hint ? `Saved, ending in <code>…${e(k.hint)}</code>.` : "Saved."} Nobody can see it again, including you.</p>
    <form class="inline" data-action="connector-key" data-name="${e(k.name)}">
      <input type="password" name="key" required autocomplete="off" spellcheck="false" placeholder="Paste the new key" aria-label="New key for ${e(k.label)}">
      <button class="secondary">Replace key</button>
    </form>
    ${k.identity || c.get("features")?.has("supabase_identity") ? identityBlock(k, issuerOf(c.env, k.id), apps) : ""}
    ${activityList(log.map((l) => ({ at: l.at, text: (ACTIVITY[l.action] ?? (() => l.action))(l.detail) })))}
  </section>
</div>
<section class="cx-danger">
  <h2>Delete connector</h2>
  <p>${apps.length ? `${e(apps.map((a) => a.name).join(", "))} can't reach ${e(k.label)} after this.` : "No app uses it."} The key is deleted from Formelab.</p>
  <button type="button" class="danger" data-action="connector-delete" data-name="${e(k.name)}" data-label="${e(k.label)}" data-apps="${apps.length}">Delete ${e(k.label)}</button>
</section>`;
  return shell(c, user, "connected", body, k.label, { pageHead: false });
}

const AUTH_OPTIONS: [ConnectorView["auth"], string][] = [
  ["bearer", "Authorization: Bearer <key>"],
  ["header", "A header of its own, like X-API-Key"],
  ["query", "A query parameter, like ?api_key="],
  ["placeholder", "The app puts it in with {{value}}"],
];

/** Name, what it's for, hosts and how it's sent: on the new connector form, and its page (autosaved). */
function settingsFields(k: ConnectorView | null): string {
  const id = (f: string) => `cx-${f}`;
  const auth = k?.auth ?? "bearer";
  return `<div class="cx-form"${k ? ` data-connector-settings data-name="${e(k.name)}"` : ""}>
  <div class="cx-pair">
    <label for="${id("label")}">Name<input id="${id("label")}" name="label" required maxlength="60" value="${e(k?.label ?? "")}" placeholder="Quo"${k ? "" : " data-connector-label"}>
      <span class="hint">${k ? `Apps ask for it as <code>${e(k.name)}</code>.` : `Apps ask for it as <code data-connector-slug>…</code>.`}</span></label>
    <label for="${id("description")}"><span>What it's for <span class="muted">(optional)</span></span><input id="${id("description")}" name="description" maxlength="200" value="${e(k?.description ?? "")}" placeholder="Texts and calls from the business number"></label>
  </div>
  <div class="cx-pair">
    <label for="${id("hosts")}">Only send it to<input id="${id("hosts")}" name="hosts" required value="${e(k?.hosts.join(", ") ?? "")}" placeholder="api.quo.com" autocomplete="off" spellcheck="false">
      <span class="hint">The address of the service's API. Add more with commas; *.example.com allows its subdomains.</span></label>
    <label for="${id("auth")}">Send it as<select id="${id("auth")}" name="auth" data-connector-auth>${AUTH_OPTIONS.map(([v, t]) => `<option value="${v}"${v === auth ? " selected" : ""}>${e(t)}</option>`).join("")}</select>
      <span class="hint">The service's API docs say which. Most use the first one.</span></label>
  </div>
  <label for="${id("authName")}" data-connector-auth-name${auth === "header" || auth === "query" ? "" : " hidden"}>${auth === "query" ? "Query parameter" : "Header"}<input id="${id("authName")}" name="authName" value="${e(k?.authName ?? "")}" placeholder="${auth === "query" ? "api_key" : "X-API-Key"}" autocomplete="off" spellcheck="false"></label>
</div>`;
}

/** /connected/new: make a custom connector. */
async function newConnectorPage(c: Context<AppEnv>): Promise<Response> {
  const body = `<nav class="crumb" aria-label="Breadcrumb"><a href="/connected">Connected apps</a><span aria-hidden="true">/</span><span>Custom connector</span></nav>
<div class="page-head"><h1>Custom connector</h1><p>For any service that gives you an API key. Your apps use it without ever seeing the key.</p></div>
<section>
  <form data-action="connector-create" class="cx-new">
    ${settingsFields(null)}
    <label for="cx-key">API key<input id="cx-key" type="password" name="key" required autocomplete="off" spellcheck="false" placeholder="Paste the key">
      <span class="hint">Saved encrypted. Nobody can see it again, including you; you can replace it.</span></label>
    <p class="note">No app uses it yet. Once it's made, ask your AI to build an app with it, or to add it to one you have.</p>
    <div class="cx-actions"><a class="ghost" href="/connected">Cancel</a><button>Create connector</button></div>
  </form>
</section>`;
  return shell(c, c.get("user"), "connected", body, "Custom connector", { pageHead: false });
}

/** /connected/gemini */
async function geminiPage(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  const [gemini, apps] = await Promise.all([geminiStatus(c.env, user.email), appsUsing(c.env, user.email, "gemini")]);
  const calls = apps.reduce((n, a) => n + a.calls, 0);
  const keyForm = `<form class="inline" data-action="service-connect" data-service="gemini">
      <input type="password" name="apiKey" required autocomplete="off" spellcheck="false" placeholder="Paste your Gemini API key" aria-label="Gemini API key">
      <button${gemini.connected ? ` class="secondary"` : ""}>${gemini.connected ? "Replace key" : "Connect"}</button>
    </form>`;
  const body = `${pageTop(
    AI_LOGOS.gemini ?? "",
    "Google Gemini",
    gemini.connected ? `${CONNECTED} with your key ending in <code>…${e(gemini.hint ?? "")}</code>. ${e(GEMINI_MODEL_NAME)}.` : `Give your apps AI: answering questions, summarizing, drafting, sorting, with ${e(GEMINI_MODEL_NAME)}.`,
  )}
<div class="cx-cols">
  <section class="cx-panel">
    ${appsPanel(apps, "call", `No app uses Gemini yet. Ask your AI for an app "that uses Gemini".`)}
    <p class="muted">An app uses Gemini when it's built to. To stop an app using it, remove it on the app's Connected apps tab.</p>
  </section>
  <section class="cx-panel">
    ${
      gemini.connected
        ? `<h2>Use</h2>
    <dl class="cx-facts"><dt>Calls, 30 days</dt><dd>${calls}</dd><dt>Today (UTC)</dt><dd>${gemini.usedToday ?? 0} of ${gemini.dailyLimit ?? GEMINI_DAILY_DEFAULT}</dd><dt>Added</dt><dd>${e(fmtTime(gemini.createdAt ?? null))}</dd></dl>
    <h2>Daily limit</h2>
    <p class="muted">Past the limit, Gemini stops answering in all your apps until tomorrow, so someone you share an app with can't run up your Google bill. Each person other than you can also use it at most ${GEMINI_VIEWER_PER_DAY} times a day.</p>
    <form class="inline" data-action="gemini-limit">
      <label>Most calls a day, all apps together <input type="number" name="dailyLimit" min="0" max="${GEMINI_DAILY_MAX}" step="1" value="${gemini.dailyLimit ?? GEMINI_DAILY_DEFAULT}"></label>
      <button class="secondary">Save</button>
    </form>
    <h2>Replace the key</h2>
    ${keyForm}`
        : `<h2>Connect it</h2>
    <ol>
      <li>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio → API keys</a> and sign in with Google.</li>
      <li>Click <strong>Create API key</strong> and copy it.</li>
      <li>Paste it here and click <strong>Connect</strong>. Formelab checks it with Google first.</li>
    </ol>
    ${keyForm}`
    }
    <p class="muted">Your key is encrypted and never shown to apps or to anyone. Apps you share use your key, so calls from people you share them with count toward your Google usage.</p>
    ${c.get("features")?.has("app_builder") ? `<p class="muted">This is also the key behind <strong>Make it with Gemini</strong> on <a href="/new">New app</a>: save or remove it in either place and it changes in both.</p>` : ""}
  </section>
</div>
${
  gemini.connected
    ? `<section class="cx-danger">
  <h2>Disconnect</h2>
  <p>${apps.length ? `${e(apps.map((a) => a.name).join(", "))} can't use Gemini` : "Your apps can't use Gemini"} until you connect it again. Your key is deleted from Formelab.</p>
  <button type="button" class="danger" data-action="service-disconnect" data-service="gemini">Disconnect Google Gemini</button>
</section>`
    : ""
}`;
  return shell(c, user, "connected", body, "Google Gemini", { pageHead: false });
}

const SHEETS_OUTCOME: Record<string, [boolean, string]> = {
  connected: [true, "Connected. Your apps can use your Google Sheets now."],
  denied: [false, "You didn't allow access in Google, so nothing was connected."],
  expired: [false, "That sign-in took too long or was already used. Try Connect again."],
  failed: [false, "Google didn't complete the sign-in. Try Connect again."],
  scope: [false, "Google didn't give access to spreadsheets. Try again and leave the spreadsheets box ticked."],
};

/** /connected/google-sheets */
async function sheetsPage(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  const sheets = await sheetsStatus(c.env, user.email);
  const ready = sheetsConfigured(c.env);
  const { results } = await c.env.DB.prepare(
    "SELECT id, title, mount_path, namespace, sheets FROM sites WHERE owner_email = ? AND json_array_length(sheets) > 0 ORDER BY title, mount_path",
  )
    .bind(user.email)
    .all<{ id: string; title: string | null; mount_path: string; namespace: string; sheets: string }>();
  const outcome = SHEETS_OUTCOME[c.req.query("sheets") ?? ""];
  const rows = results
    .map((s) => {
      const n = parseJsonArray(s.sheets).length;
      const name = siteName(s);
      return `<li><span class="cx-app">${e((name[0] ?? "?").toUpperCase())}</span><span class="cx-app-txt"><a href="/apps/${e(encodeURIComponent(s.id))}#connected">${e(name)}</a><span>Its spreadsheets are listed on its Connected apps tab</span></span><span class="cx-num">${n} spreadsheet${n === 1 ? "" : "s"}</span></li>`;
    })
    .join("");
  const body = `${pageTop(SHEETS_LOGO(), "Google Sheets", sheets.connected ? `${CONNECTED} as ${e(sheets.account ?? "")}.` : e(SHEETS_ABOUT))}
${outcome ? `<p class="cx-flash ${outcome[0] ? "ok" : "error"}" role="status">${e(outcome[1])}</p>` : ""}
<div class="cx-cols">
  <section class="cx-panel">
    <div class="cx-panel-head"><h2>Apps that use it</h2></div>
    ${results.length ? `<ul class="cx-apps">${rows}</ul>` : `<div class="conn-empty">No app uses Google Sheets yet. Ask your AI for an app "that saves to Google Sheets", and give it the spreadsheet's link.</div>`}
    <p class="muted">An app can only reach the spreadsheets listed for it, nothing else in your Drive.</p>
  </section>
  <section class="cx-panel">
    ${
      !ready
        ? `<p class="note">Google Sheets isn't set up on this Formelab yet: the admin needs to add a Google sign-in client first.</p>`
        : sheets.connected
          ? `<h2>Your Google account</h2>
    <dl class="cx-facts"><dt>Account</dt><dd>${e(sheets.account ?? "")}</dd><dt>Added</dt><dd>${e(fmtTime(sheets.createdAt ?? null))}</dd><dt>Last used</dt><dd>${e(fmtTime(sheets.lastUsedAt ?? null))}</dd></dl>
    <p><a class="ghost" href="/services/google-sheets/connect">Reconnect with Google</a></p>`
          : `<h2>Connect it</h2>
    <p class="muted">Let your apps read and add to your spreadsheets: a sign-up form that saves into a sheet, a dashboard over your numbers, a tracker everyone on your team can use. Sign in with Google once; no keys to copy.</p>
    <p><a class="cta" href="/services/google-sheets/connect">Connect with Google</a></p>
    <p class="muted">Google asks you to pick an account and allow access to your spreadsheets.</p>`
    }
    <p class="muted">Apps use your Google account, also when people you share them with use them. They can read and change the rows of the spreadsheets you list for an app, also outside the app's own screens. Only you and the app's editors can change a spreadsheet itself, like deleting a tab. Your sign-in is encrypted and never shown to apps or people.</p>
  </section>
</div>
${
  sheets.connected
    ? `<section class="cx-danger">
  <h2>Disconnect</h2>
  <p>${results.length ? `${e(results.map((s) => s.title || s.mount_path).join(", "))} can't reach their spreadsheets` : "Your apps can't use Google Sheets"} until you connect it again.</p>
  <button type="button" class="danger" data-action="service-disconnect" data-service="google-sheets">Disconnect Google Sheets</button>
</section>`
    : ""
}`;
  return shell(c, user, "connected", body, "Google Sheets", { pageHead: false });
}


// ---------------------------------------------------------------------------
// Gmail (behind the gmail flag): mailboxes, what each app may do with them, emails and runs.
// ---------------------------------------------------------------------------

const GMAIL_OUTCOME: Record<string, [boolean, string]> = {
  connected: [true, "Gmail is connected. Choose which apps may use it below."],
  reconnected: [true, "Gmail is reconnected."],
  send_allowed: [true, "Sending is allowed for this mailbox. Apps still need your OK to send."],
  not_allowed: [false, "Only accounts at an allowed company domain can connect Gmail here."],
  wrong_account: [false, "That was a different Google account. Choose the mailbox you're allowing to send."],
  too_many: [false, "You can connect up to 3 mailboxes. Disconnect one first."],
  denied: [false, "Google didn't connect. Nothing changed."],
  scope: [false, "Google didn't give the access needed. Try again and leave the boxes ticked."],
  expired: [false, "That sign-in expired. Try again."],
  failed: [false, "Google didn't answer. Try again in a minute."],
};
const EMAIL_STATUS: Record<string, string> = {
  dry_run: "Dry run, not sent",
  pending: "Waiting to send",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
  uncertain: "Checking if it went out",
  needs_review: "Check needed",
  cancelled: "Not sent",
};

/**
 * A button that calls the management API, then reloads. `focus` names it across the reload (the
 * page puts focus back on it, so a screen reader keeps its place); `aria` is its full spoken name.
 */
const apiBtn = (label: string, method: string, path: string, o: { body?: unknown; done: string; cls?: string; confirm?: [string, string, string]; pressed?: boolean; danger?: boolean; cancelFirst?: boolean; focus?: string; aria?: string }) =>
  `<button type="button" class="${o.cls ?? "secondary"}"${o.focus ? ` id="${e(`act-${(path + "-" + o.focus).replace(/[^a-zA-Z0-9_-]/g, "-")}`)}"` : ""}${o.aria ? ` aria-label="${e(o.aria)}"` : ""} data-action="api-call" data-method="${method}" data-path="${e(path)}"${o.body !== undefined ? ` data-body="${e(JSON.stringify(o.body))}"` : ""} data-done="${e(o.done)}"${
    o.confirm ? ` data-confirm-title="${e(o.confirm[0])}" data-confirm-text="${e(o.confirm[1])}" data-confirm-yes="${e(o.confirm[2])}"${o.danger ? ' data-danger="true"' : ""}${o.cancelFirst ? ' data-cancel-first="true"' : ""}` : ""
  }${o.pressed !== undefined ? ` aria-pressed="${o.pressed}"` : ""}>${e(label)}</button>`;

/** /connected/gmail */
export async function gmailPage(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  const ready = gmailConfigured(c.env);
  const eligible = gmailEligible(c.env, user.email);
  const [o, { emails }, { runs }, { imports }] = await Promise.all([gmailOverview(c.env, user), listOutbox(c.env, user), listRuns(c.env, user), listImports(c.env, user)]);
  const outcome = GMAIL_OUTCOME[c.req.query("gmail") ?? ""];
  const appName = (id: string) => o.apps.find((a) => a.id === id)?.title ?? "An app";

  const mailboxes = o.mailboxes
    .map((m) => {
      const state =
        m.status === "needs_reconnect" ? `<span class="chip shared">Reconnect needed</span>` : `<span class="chip ok">Connected</span>`;
      const grantRows = o.apps
        .map((a) => {
          const g = m.grants.find((x) => x.siteId === a.id) ?? { read: false, send: false, background: false, ai: false, hash: null };
          const path = `/gmail/mailboxes/${encodeURIComponent(m.id)}/apps/${encodeURIComponent(a.id)}`;
          const use = g.read && g.background;
          const changed = use && g.hash !== a.hash;
          const state = changed
            ? "Its automations or emails changed since you allowed them. Nothing runs or sends until you approve."
            : !use
              ? "Not using this mailbox"
              : g.send && m.canSend
                ? "Reads new mail and may send replies"
                : g.send
                  ? "Reads new mail. It can't send: Google sending is off for this mailbox, choose Allow sending."
                  : "Reads new mail in the background. It can't send replies.";
          return `<li><span class="cx-app" aria-hidden="true">${e((a.title[0] ?? "?").toUpperCase())}</span><span class="cx-app-txt"><strong>${e(a.title)}</strong><span>${state}</span></span>
          ${changed ? apiBtn("Approve changes", "PUT", path, { focus: "use", aria: `Approve changes for ${a.title}`, cls: "cta", body: { approve: a.hash }, done: "Approved. New mail is handled again.", confirm: [`Approve ${a.title}'s changes?`, "Check its automations and actions that email in its formelab.json first: they decide what is saved and who emails go to.", "Approve"] }) : ""}
          ${
            use
              ? apiBtn("Stop", "PUT", path, { focus: "use", aria: `Stop ${a.title} using this mailbox`, body: { read: false, send: false, background: false }, done: "The app no longer uses this mailbox." })
              : apiBtn("Use this mailbox", "PUT", path, { focus: "use", aria: `Let ${a.title} use this mailbox`, body: { read: true, background: true, approve: a.hash }, done: "The app now handles new mail.", confirm: [`Let ${a.title} read new mail?`, `It runs its automations on new emails in ${m.account}, also when nobody has it open. Emails already there are left alone.`, "Allow"] })
          }
          ${
            use && m.canSend
              ? g.send
                ? apiBtn("Stop sending", "PUT", path, { focus: "send", aria: `Stop ${a.title} sending`, body: { send: false }, done: "The app can't send from this mailbox now." })
                : apiBtn("Allow replies", "PUT", path, { focus: "send", aria: `Allow ${a.title} to send replies`, body: { send: true }, done: "The app may send replies. They stay dry runs until you turn one live.", confirm: [`Let ${a.title} send from ${m.account}?`, "Its replies go out from this mailbox. Each automation starts as a dry run: you see the email, nothing is sent.", "Allow replies"] })
              : ""
          }
          ${
            a.ai && use
              ? g.ai
                ? apiBtn("Hide email from AI tools", "PUT", path, { focus: "ai", aria: `Stop AI tools seeing email from ${m.account} in ${a.title}`, body: { ai: false }, done: "AI tools can't see email details in this app now." })
                : apiBtn("Let AI tools see email", "PUT", path, { focus: "ai", aria: `Let AI tools see email from ${m.account} in ${a.title}`, body: { ai: true }, cancelFirst: true, done: "AI tools may see these details, once every mailbox this app uses allows it.", confirm: [`Let AI tools see email in ${a.title}?`, `AI tools connected to the app can read names, addresses, phone numbers and messages saved from ${m.account}, and send them to the AI company you use. It applies once every mailbox the app uses allows it.`, "Allow"] })
              : ""
          }</li>`;
        })
        .join("");
      return `<section class="cx-panel" aria-labelledby="mb-${e(m.id)}">
  <div class="cx-panel-head"><h2 id="mb-${e(m.id)}">${e(m.account)}</h2>${state}</div>
  <dl class="cx-facts"><dt>Last checked</dt><dd>${e(fmtTime(m.lastPollAt))}</dd><dt>Sending</dt><dd>${m.canSend ? "Allowed by Google" : "Not allowed"}</dd>${m.lastError ? `<dt>Problem</dt><dd>${e(m.lastError)}</dd>` : ""}</dl>
  ${o.apps.length ? `<h3>Apps</h3><ul class="cx-apps">${grantRows}</ul>` : `<div class="conn-empty">None of your apps has automations yet. Ask your AI for an app that handles new emails.</div>`}
  <p class="cx-actions">
    ${m.status === "needs_reconnect" ? `<a class="cta" href="/connections/gmail/connect?reconnect=1">Reconnect</a>` : ""}
    ${!m.canSend ? `<a class="ghost" href="/connections/gmail/connect?send=${e(encodeURIComponent(m.id))}">Allow sending</a>` : ""}
    ${apiBtn("Disconnect", "DELETE", `/gmail/mailboxes/${encodeURIComponent(m.id)}`, { cls: "danger", done: "Mailbox disconnected.", danger: true, confirm: [`Disconnect ${m.account}?`, "Formelab's access is removed at Google, and emails waiting to go out are dropped. Records your apps saved stay. Formelab keeps the IDs of the conversations your apps handled in it, and the email addresses of the people in them, for 90 days, so replies still join the right conversation and they carry on if you connect it again. It never keeps what the emails say. After 90 days it deletes them.", "Disconnect"] })}
  </p>
</section>`;
    })
    .join("\n");

  const automations = o.apps
    .map((a) =>
      a.automations
        .map((x) => {
          const path = `/gmail/apps/${encodeURIComponent(a.id)}/automations/${encodeURIComponent(x.name)}`;
          const isAction = x.on === "action";
          const label = isAction ? x.name.slice(7) : x.name;
          const what = isAction ? "emails" : "replies";
          const canReply = o.mailboxes.some((m) => m.canSend && m.grants.some((g) => g.siteId === a.id && g.send));
          // Apps with "mailboxes": each email is answered from the mailbox it arrived in, so judge each one.
          const people = a.memberMailboxes;
          const sendsFrom = [...(canReply ? ["your mailbox"] : []), ...people.filter((p) => p.send).map((p) => p.person)];
          const draftsFor = people.filter((p) => !p.send).map((p) => p.person);
          const perBox = `${sendsFrom.length ? `${what} for real from ${sendsFrom.join(", ")}` : `set to send for real, but no mailbox can send yet, so ${what} stay dry runs`}${draftsFor.length ? `; dry runs for ${draftsFor.join(", ")} (sending not allowed or turned off for them)` : ""}`;
          const replies =
            x.mode !== "live" ? `${what} as a dry run` : !o.liveSending ? `set to send for real, but sending is turned off, so ${what} stay dry runs` : a.members ? perBox : canReply ? `${what} for real` : `set to send for real, but the app can't send yet (see Apps above), so ${what} stay dry runs`;
          // reply.from "assignee:{{record.<field>}}": from the assigned person's own mailbox, never the one the email reached.
          const goesOut = x.assignee
            ? `Its ${what} go out from the mailbox of the person each record is assigned to (its ${x.assignee} field), if they allowed sending, from now on. Never from anyone else's mailbox.`
            : a.members
              ? `Its ${what} go out from the mailbox each email arrived in, for people who allowed sending, from now on.`
              : `Its ${what} go out from your mailbox from now on.`;
          return `<li><span class="cx-app-txt"><strong>${e(a.title)}: ${e(label)}</strong><span>${x.on === "gmail.reply" ? "On replies" : x.on === "gmail.sent" ? "On emails you send in its conversations" : isAction ? "Action, when someone or a job runs it" : x.labels ? "On emails with certain Gmail labels, whenever you add them" : "On new emails"}${x.replies ? `, ${e(replies)}` : ""}${x.paused ? ", paused" : ""}${x.failures ? `, ${x.failures} failed in a row` : ""}</span></span>
          ${x.replies && o.liveSending ? apiBtn(x.mode === "live" ? "Back to dry run" : "Send for real", "PATCH", path, { focus: "mode", aria: `${x.mode === "live" ? "Back to dry run" : "Send for real"}: ${label} in ${a.title}`, body: { mode: x.mode === "live" ? "dry_run" : "live" }, done: "Saved.", ...(x.mode === "live" ? {} : { confirm: [`Send real emails from ${label}?`, goesOut, "Send for real"] as [string, string, string] }) }) : ""}
          ${isAction ? "" : apiBtn(x.paused ? "Resume" : "Pause", "PATCH", path, { focus: "pause", aria: `${x.paused ? "Resume" : "Pause"} ${x.name} in ${a.title}`, body: { paused: !x.paused }, done: x.paused ? "Resumed." : "Paused." })}</li>`;
        })
        .join(""),
    )
    .join("");

  const day = isoDay;
  const going = (m: string) => importGoing(imports, m);
  const importForms = o.mailboxes
    .flatMap((m) =>
      o.apps
        .filter((a) => a.importable)
        .map((a) => {
          const g = m.grants.find((x) => x.siteId === a.id);
          if (!g || !g.read || !g.background || g.hash !== a.hash) return "";
          const id = `imp-${m.id}-${a.id}`.replace(/[^a-zA-Z0-9_-]/g, "-");
          // The first whole day an import may start from (the server refuses anything earlier).
          const earliest = Math.ceil((g.since - IMPORT.maxDays * 86_400_000) / 86_400_000) * 86_400_000;
          return `<li><form class="cx-form" data-action="gmail-import-check" data-path="/gmail/mailboxes/${e(encodeURIComponent(m.id))}/apps/${e(encodeURIComponent(a.id))}/imports" aria-labelledby="${id}-h">
  <h3 id="${id}-h">${e(a.title)} from ${e(m.account)}</h3>
  <p class="muted">Mail that arrived before ${e(day(g.since))}, when the app started getting new mail from this mailbox. Up to ${IMPORT.maxDays} days back.</p>
  <label for="${id}-after">Start from</label>
  <input id="${id}-after" name="after" type="date" required min="${day(earliest)}" max="${day(g.since)}" value="${day(Math.max(earliest, g.since - 30 * 86_400_000))}">
  <label for="${id}-senders">From these senders or labels</label>
  <input id="${id}-senders" name="senders" type="text" required autocomplete="off" aria-describedby="${id}-sh" value="${e(a.senders.join(", "))}">
  <p id="${id}-sh" class="muted">Domains like zillow.com, email addresses, or Gmail labels like label:Lead (write a space in a label's name as -), separated by commas.</p>
  <p class="cx-form-error" role="alert"></p>
  <button type="submit" class="secondary"${going(m.account) ? " disabled" : ""}>Check first</button>
  ${going(m.account) ? `<p class="muted">This mailbox has an import going. Wait for it to finish, or cancel it.</p>` : ""}
</form></li>`;
        }),
    )
    .join("");

  const importRows = imports
    .map((x) => {
      const d = describeImport(x);
      const path = `/gmail/imports/${encodeURIComponent(x.id)}`;
      const samples = d.samples.length
        ? `<details><summary>Examples (only you see these, deleted in 7 days)</summary><ul>${d.samples.map((s) => `<li>${s.map(([k, v]) => `<strong>${e(k)}</strong>: ${e(v)}`).join(", ")}</li>`).join("")}</ul></details>`
        : "";
      const btns = [
        x.canImport ? apiBtn(d.startLabel, "POST", `${path}/start`, { cls: "cta", focus: "start", aria: `${d.startLabel} into ${x.app}`, done: "Importing. It runs in the background.", cancelFirst: true, confirm: [`Import into ${x.app}?`, "What the check found is saved to the app's tables. No emails, notifications or jobs go out. You can undo it afterwards.", "Import"] }) : "",
        d.canPause ? apiBtn("Pause", "PATCH", path, { focus: "pause", aria: `Pause: ${d.name}`, body: { paused: true }, done: "Paused." }) : "",
        d.canResume ? apiBtn("Resume", "PATCH", path, { focus: "pause", aria: `Resume: ${d.name}`, body: { paused: false }, done: "Resumed." }) : "",
        d.canCancel ? apiBtn("Cancel", "DELETE", path, { focus: "cancel", aria: `Cancel: ${d.name}`, done: "Cancelled. What was already saved stays.", confirm: [d.dry ? "Cancel this check?" : "Cancel this import?", d.dry ? "Nothing was saved." : "What was already saved stays. You can undo it afterwards.", "Cancel it"] }) : "",
        d.canUndo ? apiBtn("Undo import", "POST", `${path}/undo`, { cls: "danger", danger: true, focus: "undo", aria: `Undo: ${d.name}`, done: "Undoing. Records it added are removed in the background.", confirm: [`Undo the import into ${x.app}?`, "Records it added are deleted, unless someone changed them since. Opt-outs stay.", "Undo import"] }) : "",
      ].join("");
      return `<li><div class="cx-app-txt"><strong>${e(d.name)}</strong>
  <span>${e(d.where)} <span class="chip">${e(d.status)}</span></span>
  ${d.perAutomation.length ? `<ul>${d.perAutomation.map((p) => `<li>${e(p)}</li>`).join("")}</ul>` : ""}${d.notes.map((n) => `<p class="muted">${e(n)}</p>`).join("")}${samples}</div>
  ${btns ? `<p class="cx-actions">${btns}</p>` : ""}</li>`;
    })
    .join("");
  const importPanel =
    importForms || importRows
      ? `<section class="cx-panel" aria-labelledby="gm-import"><h2 id="gm-import">Import past emails</h2>
<p class="muted">Run an app's automations on mail from before it had this mailbox. A check comes first: it saves nothing and shows what an import would do. Imports only save: no emails, notifications or jobs go out.</p>
${importForms ? `<ul class="cx-apps cx-import">${importForms}</ul>` : ""}
${importRows ? `<h3>Checks and imports</h3><ul class="cx-apps">${importRows}</ul>` : ""}
</section>`
      : "";

  const NOT_SEND: Record<string, string> = {
    no_mailbox: "Only Don't send is possible: it can never go out from another mailbox.",
    someone_else: "It would go out from someone else's mailbox, so only they can send it. You can drop it.",
    live_off: "Sending real emails isn't turned on for your account, so you can only drop it.",
    disconnected: "Its mailbox isn't connected any more, so it can't be sent. You can drop it.",
  };
  const emailRows = emails
    .map((m) => {
      const r = m as { id: string; title: string | null; mount_path: string; automation: string; to_email: string; subject: string; body: string | null; status: string; error: string | null; created_at: number; mailbox: string | null; disconnected: boolean; unknown: boolean; meant_from: string | null; why_not_send: string | null; may_have_gone: boolean };
      const from = r.unknown ? `<span class="muted">sending mailbox not recorded</span>` : r.disconnected ? `from ${e(r.mailbox)}, which has since been disconnected` : r.mailbox ? `from ${e(r.mailbox)}` : `<span class="cx-nofrom">No sending mailbox${r.meant_from ? `: meant to go from ${e(r.meant_from)}, which can't send for this app` : ""}</span>`;
      const confirm: [string, string, string] = r.may_have_gone
        ? ["Send it anyway?", "Formelab couldn't tell if it went out. Check your Sent folder first: sending again may make a duplicate.", "Send anyway"]
        : ["Send it anyway?", `It goes out from ${r.mailbox ?? "your mailbox"} on the next check.`, "Send anyway"];
      return `<li><details class="cx-mail-row"><summary><strong>${e(r.subject)}</strong> to ${e(r.to_email)}, ${from} <span class="chip">${e(EMAIL_STATUS[r.status] ?? r.status)}</span> <span class="muted nowrap">${e(fmtTime(r.created_at))}</span></summary>
        <p class="muted">${e(r.title || r.mount_path)}, ${e(r.automation)}${r.error ? `. ${e(r.error)}` : ""}</p>
        ${r.body ? `<pre class="cx-code cx-mail">${e(r.body)}</pre>` : ""}
        ${
          r.status === "needs_review"
            ? `${r.why_not_send ? `<p class="muted">${e(NOT_SEND[r.why_not_send] ?? "")}</p>` : ""}<p class="cx-actions">${apiBtn("Don't send", "POST", `/gmail/emails/${encodeURIComponent(r.id)}`, { body: { action: "cancel" }, focus: `drop-${r.id}`, done: "It won't be sent." })}${
                r.why_not_send ? "" : apiBtn("Send anyway", "POST", `/gmail/emails/${encodeURIComponent(r.id)}`, { body: { action: "send" }, done: "It will be sent on the next check.", confirm })
              }</p>`
            : ""
        }</details></li>`;
    })
    .join("");

  const runRows = runs
    .slice(0, 20)
    .map((x) => {
      const r = x as { site_id: string; trigger: string; status: string; automation: string | null; error: string | null; created_at: number };
      return `<li><span>${e(appName(r.site_id))}${r.automation ? `: ${e(r.automation)}` : ""} <span class="chip">${e(r.status)}</span>${r.error ? ` <span class="muted">${e(r.error)}</span>` : ""}</span><time>${e(fmtTime(r.created_at))}</time></li>`;
    })
    .join("");

  const connect =
    !ready
      ? `<p class="note">Gmail isn't set up on this Formelab yet.</p>`
      : !eligible
        ? `<p class="note">Gmail can only be connected by accounts at an allowed company domain.</p>`
        : o.mailboxes.length < MAILBOXES_PER_PERSON
          ? `<a class="cta" href="/connections/gmail/connect">Connect Gmail</a>`
          : "";
  const body = `${pageTop(GMAIL_LOGO, "Gmail", "Let your apps handle new emails in the background: save leads, reply in the thread, notify you.", connect)}
${outcome ? `<p class="cx-flash ${outcome[0] ? "ok" : "error"}" role="status">${e(outcome[1])}</p>` : ""}
${o.liveSending ? "" : `<p class="note">Replies are dry runs: you see each email here, and nothing is sent.</p>`}
${mailboxes || `<div class="conn-empty"><strong>No mailbox connected.</strong><br>Google asks you to allow reading your email. Sending is asked for separately, only if you want replies.</div>`}
${automations ? `<section class="cx-panel" aria-labelledby="gm-auto"><h2 id="gm-auto">Automations</h2><ul class="cx-apps">${automations}</ul></section>` : ""}
${importPanel}
<section class="cx-panel" aria-labelledby="gm-emails"><h2 id="gm-emails">Emails</h2>${emailRows ? `<ul class="cx-apps">${emailRows}</ul>` : `<p class="muted">No replies yet.</p>`}</section>
<section class="cx-panel" aria-labelledby="gm-runs"><h2 id="gm-runs">Recent runs</h2>${runRows ? `<ul class="cx-log">${runRows}</ul>` : `<p class="muted">Nothing has run yet.</p>`}</section>
<p class="muted">Formelab keeps message ids, not your emails. Records your apps save from email are kept apart: AI tools can't read them unless you turn that on for an app. Your Google sign-in is encrypted and never shown to apps or people.</p>`;
  return shell(c, user, "connected", body, "Gmail", { pageHead: false });
}
