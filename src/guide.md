# Building apps for Formelab

This guide is written for AI agents (and people) building web apps for a Formelab host. Read it
once before you build your first app.

## 1. What Formelab is

Formelab hosts small, self-contained web apps: plain HTML, CSS and JavaScript, with no build step
and no backend of your own. Each app gets its own address, its name plus a short code:

```
https://<name>-<code>.<APP_DOMAIN>/        e.g. https://budget-7kq2.formelab.app/
```

`publish` returns it; always give the user that URL.

- You publish an app to a **namespace** (a "space") and a **mount path** (its name in the space),
  such as space `ramzy`, mount path `budget` or `tools/budget` (`""` is the space's main app).
  Lowercase letters, digits and hyphens. Together they identify the app when you publish or
  update it; the app's address is made from the mount path and never changes.
- A space groups apps and the people who can publish into it (its owner and editors). It isn't an
  address of its own.
- Every app is served from the root of its own address, so `location.pathname` starts at `/`.
- Every page needs a sign-in to Formelab, so you usually know who is looking. The exception is an
  app's **public link** (below): people who open it that way aren't signed in.
- An app is `restricted` by default (only its owner, editors and the emails on its allow-list) or
  `all` (every Formelab member). Either way its owner can also turn on a **public link** that opens
  it for anyone who has the link, no account needed (`update_site` with `public_link: true`).
- Editors can update an app, but only its owner (and the editors the owner lists in `sharers`)
  can change who can open it, and only the owner can delete it. If `update_site` answers
  `sharing_not_allowed` or `delete_site` answers `owner_only`, tell the user to ask the owner.

Apps get platform features through a small browser SDK, `window.formelab`:

- **Identity**: `formelab.me()` tells you who is viewing.
- **Key/value storage**: per-app JSON storage shared by everyone who can see the app.
- **Secrets and a server-side proxy**: store an API key once; call the API through the proxy so
  the key never reaches the browser.
- **Installing on a phone or computer**: every app can be added to a home screen or installed as
  a desktop app, with its own icon and window. Formelab adds the manifest for you (see
  "Installing your app" below).

## 2. Ground rules

1. **Load the SDK only when you need it**:
   `<script src="/_platform/sdk.js"></script>`. A purely static page does not need it.
2. **Use relative URLs for your own assets** (`style.css`, `img/logo.png`, never `/style.css`).
   The platform injects `<base href="/<mount-path>/">` into every HTML page, so relative URLs
   resolve inside your app wherever it is mounted. Always include a `<head>` element.
3. **Never call reserved paths directly.** `/_api/`, `/_platform/`, `/_app/` and `/healthz` belong
   to the platform. Use the SDK instead of calling `/_api/*` by hand. Uploads may not contain files
   under these paths.
4. **Never put secrets in client code.** No API keys in HTML or JS, ever. Store them with
   `formelab.secrets.set()` (or ask the user to paste them into a settings form that calls it),
   then use `formelab.secrets.proxy()` with a `{{value}}` placeholder.
5. **There are no background jobs.** Fetch data when the page loads or when the user acts. Cache
   results (in KV or `localStorage`) so the page paints fast.
6. **Keep uploads small**: at most 25 MB compressed, 100 MB uncompressed, 2,000 files. A single
   HTML file is the best default. Load big libraries from a CDN.
7. **Every app is its own website** (its own browser origin), so `localStorage`, cookies and
   IndexedDB belong to that app alone; no other app can read them. KV and secrets are scoped to
   one app too.
8. Shared KV (`formelab.kv`) is visible to **everyone who can view the app**, and by default only
   the owner and editors can change it. If viewers must write to it (votes, sign-ups, shared
   counters), publish with `data_writes: "everyone"`. Each person's own data (preferences, drafts,
   their answers) goes in `formelab.kv.mine`, which nobody else can read or change.
<!-- flag:responses -->
   **Forms whose answers only the owner should see** (surveys, sign-ups, RSVPs, contact and
   feedback forms) send each answer with `formelab.responses.submit()` instead; see below.
<!-- /flag:responses -->
<!-- flag:connected_apps -->
9. **For AI features, use `formelab.gemini`** (Google Gemini 3.5 Flash-Lite through the owner's
   connected key). Don't ask the user for an AI API key or put one in a secret: they connect
   Gemini once in Formelab (Connected apps → Google Gemini). **An app can only use it once it's
   built to:** after publishing, set `update_site`'s `connectors` to include `"gemini"` (the
   owner only). The `whoami` tool says whether it's connected (`connectedApps.gemini`); if it
   isn't, tell the user to connect it, and build the app to say so too (see
   `formelab.gemini.available()`).
10. **To read or write a spreadsheet, use `formelab.sheets`** (Google Sheets through the owner's
   connected Google account). Never ask for Google credentials. `whoami` says whether it's
   connected (`connectedApps.googleSheets`); if not, tell the user to connect it in Formelab
   (Connected apps → Google Sheets). An app can only use the spreadsheets listed for it: after
   publishing, pass the spreadsheet ids or links the user gave you to `update_site`'s `sheets`.
11. **For any other service with an API key, use the owner's custom connectors**
   (`formelab.connectors.fetch`). `whoami` lists them (`connectors`: name, hosts, how the key is
   sent). Use one by adding its name to `update_site`'s `connectors` after publishing (the owner
   only), then call it by name. Never ask the user to paste a key into chat or into the app: if the
   service isn't there, ask them to add it in Formelab (Connected apps → + Custom connector).
<!-- /flag:connected_apps -->

## 3. SDK reference

Add `<script src="/_platform/sdk.js"></script>`, then use `window.formelab` (also available as
`window.archie`). Every method returns a Promise. On failure it throws an `Error` with `.code`,
`.status` and `.hint` (a plain-language suggestion you can show the user).

### `formelab.me()`

```js
const me = await formelab.me(); // { email: "ana@example.com", name: null, role: "salesperson", manages: false, manages_people: false }
```

`role` is the person's role from the app's access rules (see "Members and roles"), or `null` when
it has none. `manages` is `true` for the app's owner and editors, who see and change everything.
`manages_people` is `true` for those who may use `formelab.roles` (owner, editors and roles in
`manage_roles`): check it before showing a People screen.

`me()` returns `null` for a **guest**: someone who opened the app through its public link and isn't
signed in (or isn't someone the app is shared with). Guests can see the app and read its shared data
(`formelab.kv.get` and `list`), and that's all: every other call fails with code
`sign_in_required`<!-- flag:responses --> (except `formelab.responses.submit`, if the owner lets them)<!-- /flag:responses -->. If the app may be shared by public link, handle `null` and offer a sign-in
button that calls `formelab.signIn()`, which signs them in and brings them back to the same page:

```js
const me = await formelab.me();
if (!me) showReadOnlyView(); // e.g. hide the vote buttons, show "Sign in to vote" → formelab.signIn()
```

`formelab.signOut()` logs the person out of Formelab in this browser and opens the app again, signed
out, on the sign-in page. It ends every sign-in made in this browser: every Formelab app open in it,
and anyone else who signed in to Formelab there. Their other devices stay signed in.

When a different person signs in to Formelab in the same browser, the person before is logged out of
it: their open apps get `401` from their next call, and reloading opens them as the new person.
People who only use apps (added inside an app, with no Formelab account) have no other way to log
out, so an app that may be used on a shared computer should show a small **Log out** link for
signed-in people (`me()` isn't null) that calls it.

### `formelab.kv`

Per-app JSON storage. Keys are 1–256 characters; values are any JSON up to 64 KB; at most 1,000
shared keys per app.

```js
await formelab.kv.set("settings", { theme: "dark", city: "Boston" });
const settings = await formelab.kv.get("settings");   // the value itself, or null if missing
const all = await formelab.kv.list();                  // [{ key, value, updatedAt }] sorted by key
const votes = await formelab.kv.list("vote:");         // only keys starting with "vote:"
await formelab.kv.delete("settings");
```

**Who can change it.** An app with access rules (`formelab.json`, see "Access rules") follows
them, for reading too. Otherwise everyone who can open the app can read shared KV, and changing it
depends on the app's `data_writes` setting: `"editors"` (the default for new apps) lets only the owner and
editors write; `"everyone"` lets every viewer write. Writing without permission fails with
`read_only_data` (403). Set it with `publish` (new apps) or `update_site`. Each change and delete of shared data shows in the app's Activity under the person, by key, never the value; `formelab.kv.mine` doesn't.

**Reading and changing it from an AI.** The app's owner and editors can ask their AI about an app's
saved data, or to change it, through the Formelab connector: `kv_list` (with `prefix` and paging
by `after`), `kv_get`, `kv_set` and `kv_delete`. They reach shared data only, never
`formelab.kv.mine`. Each change is logged in the app's activity under the person, naming the AI
tool, but never the value. Keep a key's value in the shape the app's code expects.

**`formelab.kv.mine`: each person's private data.** The same calls (`get`, `set`, `list`,
`delete`), but the data belongs to the person using the app: nobody else, not even the owner, can
read or change it, whatever `data_writes` says. Up to 200 keys per person per app.

```js
const prefs = (await formelab.kv.mine.get("prefs")) ?? {};
await formelab.kv.mine.set("prefs", { ...prefs, theme: "dark" });
```

<!-- flag:responses -->

### `formelab.responses`: forms, surveys and sign-ups

Answers people send the app, kept for its owner. Anyone who can open the app can **send** one; only
the owner and editors can **list** or **delete** them (everyone else gets 403). Nobody can read
back or change what they sent. Each response is any JSON up to 16 KB (an object of field → answer
is best: the owner downloads them as a spreadsheet with one column per field); at most 5,000 per app.

```js
await formelab.responses.submit({ name: "Ana", email: "ana@example.com", attending: "Yes" });

// Owner and editors only: newest first, up to 500 at a time.
const { total, responses, next } = await formelab.responses.list();
// responses: [{ id, at, email, data }]; email is who sent it, or null for a public-link guest.
const older = next ? await formelab.responses.list({ before: next }) : null;
await formelab.responses.delete(responses[0].id);
```

**Collecting answers from people without a Formelab account.** People who open the app through its
public link are guests (`formelab.me()` is `null`). They can send responses only when the owner
allows it: `update_site` with `guest_responses: true` (and `public_link: true` for the link), or
"Anyone with the link can send answers" on the app's Sharing tab. Otherwise `submit` fails with
`sign_in_required`. Guests can send at most 5 a minute each, and an app takes at most 60 a minute;
guests together can send at most 500 a day unless the owner changes it (`update_site`'s
`guest_responses_per_day`). Too many fails with `rate_limited` (429). The owner and editors read
the answers on the app's **Answers** page, `/answers` on the app's own address (with a
spreadsheet download); Formelab adds a small "Answers" link to the app for them. They can also ask
their AI (the `get_responses` tool). `/answers` and `/answers.csv` are taken by that page, so don't
give the app its own pages at those addresses.

<!-- /flag:responses -->

### `formelab.secrets`

Only the app's owner and editors can set or delete secrets. Anyone who can view the app can *use*
them through the proxy, but nobody can read them back.

Every secret names the **hosts** it may be sent to. The proxy refuses any other host, so a viewer
can't point a secret at a server of their own. List exact host names (`api.example.com`), or
`*.example.com` for any subdomain of `example.com` (not `example.com` itself). Use the API's real
host, with no scheme or path.

```js
await formelab.secrets.set("weather_key", "abc123", { hosts: ["api.openweathermap.org"] });  // a string
await formelab.secrets.set("stripe", { public: "pk_...", secret: "sk_..." }, { hosts: ["api.stripe.com"] });  // an object
await formelab.secrets.list();                                                 // ["stripe", "weather_key"]
await formelab.secrets.delete("weather_key");
```

Names are 1–64 characters of `a-z 0-9 _ -`. Values are at most 8 KB; at most 50 secrets per app.
Setting a secret again replaces both its value and its hosts. To add a host, set the secret again
with the full list. A secret saved before host lists existed fails with `secret_needs_hosts` until it
is set again.

### `formelab.secrets.proxy(name, { url, method, headers, body })`

The server fills placeholders in `url`, header values and `body`, then makes the request:

| Placeholder | Meaning |
|---|---|
| `{{value}}` | the secret, when it is a string |
| `{{field}}` | a field of an object secret, e.g. `{{secret}}` |
| `{{basic}}` | `base64(user:pass)` for objects with `public`+`secret` or `username`+`password` |

```js
const res = await formelab.secrets.proxy("weather_key", {
  url: "https://api.openweathermap.org/data/2.5/weather?q=Boston&appid={{value}}",
});
// res = { status, contentType, text, truncated, json() }
if (res.status === 200) console.log(res.json().main.temp);

await formelab.secrets.proxy("stripe", {
  url: "https://api.stripe.com/v1/customers?limit=3",
  headers: { Authorization: "Basic {{basic}}" },
});

await formelab.secrets.proxy("openai", {
  url: "https://api.example.com/v1/things",
  method: "POST",
  headers: { Authorization: "Bearer {{value}}", "Content-Type": "application/json" },
  body: JSON.stringify({ name: "demo" }), // objects are stringified for you
});
```

Rules: only the secret's own hosts (`host_not_allowed` otherwise); `https` only; public hosts only
(no localhost, private IPs or the platform itself);
GET/POST/PUT/PATCH/DELETE; body up to 1 MB; 20-second timeout; responses are returned as text up
to 5 MB (`truncated: true` if cut); redirects are not followed (you get the 3xx and a `location`);
60 calls per minute per app; an unknown placeholder is an error. If the API echoes the secret back
(as is, or base64-, URL- or hex-encoded), the platform replaces it with `[redacted]`. That's best
effort: only save a secret for hosts you trust with it.

### Installing your app: `formelab.app`

Every app can be installed like a native app: **Add to Home Screen** on iPhone and Android,
**Install** in Chrome and Edge on a computer, **Add to Dock** in Safari on a Mac. It then opens
in its own window with its own icon, starting at the app. You don't need to do anything for this:
Formelab adds a `<link rel="manifest">` to your pages, with the app's title, its icon and its
own address as the scope. (If your app ships its own `<link rel="manifest">`, Formelab leaves it
alone.)

To look good once installed:

- Give it an icon (required anyway). For iPhones and iPads, which only use PNG home screen icons,
  also include a 180×180 PNG as `<link rel="apple-touch-icon" href="apple-touch-icon.png">` in
  the zip; otherwise iOS uses a screenshot. A PNG icon of 192px or more, or an SVG, is used on
  Android and computers.
- Add `<meta name="theme-color" content="#...">` for the title bar color.
- Installed apps have no browser back button or address bar: give every screen a way back.

To offer an **Install** button inside the app:

```js
formelab.app.installed();   // true when running as the installed app
formelab.app.canInstall();  // true when the browser can show its install dialog (Chrome, Edge, Android)
const result = await formelab.app.install(); // "accepted", "dismissed" or "manual"
window.addEventListener("formelab:installchange", update); // canInstall() changed
```

`"manual"` means the browser has no install dialog (Safari on iPhone, iPad and Mac): show the
steps instead, "Tap Share, then Add to Home Screen" on an iPhone or iPad, "File → Add to Dock" in
Safari on a Mac. Hide the button when `installed()` is true.

<!-- flag:notifications -->
### `formelab.notifications`: push notifications

The app can send notifications to the phones and computers of people who use it, **even while the
app is closed**. Formelab does the rest: no keys, no service to sign up for, no server. Each person
turns notifications on for each device, from a button in the app.

```js
const s = await formelab.notifications.status();
// { supported, available, signedIn, needsInstall, permission, subscribed }

// From a tap or click (browsers only ask in answer to one). Asks permission, then saves this device.
button.onclick = async () => {
  try {
    await formelab.notifications.subscribe();
  } catch (e) {
    show(e.message, e.hint); // e.code: install_required, permission_denied, unsupported, subscribe_failed, worker_conflict, ...
  }
};

// Send. to: an email or a list (default: yourself). url: the page a tap opens.
await formelab.notifications.send({ to: "ada@example.com", title: "New lead", body: "Sam Lee wants a quote.", url: "/leads/123", topic: "leads" });
// -> { people, sent, failed, removed }

await formelab.notifications.unsubscribe();          // this device only
await formelab.notifications.devices.list();         // this person's devices in the app
await formelab.notifications.preferences.set({ muted: false, topicsOff: ["marketing"] });
formelab.notifications.onMessage((n) => refresh());  // a notification arrived while the app is open
```

- **Who can send to whom.** The app's owner and editors can notify anyone who can open the app.
  Everyone else can notify only themselves, unless the access rules give their role
  `"notifications"`: `"sources": { "connectors": { "notifications": { "rep": "all" } } }`.
  People who can't open the app are skipped, so removing someone stops their notifications.
  Guests (public link) can't turn notifications on or send.
- **iPhone and iPad (iOS 16.4 or later):** notifications only work once the app is on the Home
  Screen and opened from its icon. In Safari, `status().needsInstall` is true and `subscribe()`
  fails with `install_required`: show "Tap Share, then Add to Home Screen". Android, Chrome, Edge,
  Firefox and Safari on a Mac work in the browser too.
- **Ask at the right moment**, from a clear button ("Notify me about new leads"), never on page load.
- **Sending from outside the app** (a webhook, a script, an AI tool): the owner or an editor calls
  `POST /_api/deploy/sites/<id>/notifications` with a deploy token and the same body as `send()`,
  or asks their AI (the `send_notification` tool).
- **Limits:** title up to 120 characters, body up to 1,000; up to 50 people per send; 30 sends a
  minute per person and 2,000 a day per app (`rate_limited`, 429).
- **Your own service worker.** Formelab registers `/_platform/sw.js` for you. If the app already
  registers its own worker at the app's root, add this as its first line instead, or `subscribe()`
  fails with `worker_conflict`:

  ```js
  importScripts("/_platform/push-sw.js");
  ```
<!-- /flag:notifications -->

<!-- flag:connected_apps -->
### Link previews: how your app looks when it's shared

When someone sends your app's link in iMessage, WhatsApp, Slack, Discord or anywhere else that
shows link previews, Formelab answers the preview with the app's title, a line of description
and a big picture, even though opening the app still needs a sign-in. The picture and the text
are public, so keep anyone's data out of them.

That full preview is for apps open to every Formelab member or with a public link. An app only
some people can open gets a private card instead ("A private app on Formelab"), so its name
doesn't show to everyone in a chat. The owner can choose either with `update_site`'s
`link_preview` (`"full"`, `"private"` or `"auto"`) or on the app's page. Give your app:

- **A `<meta name="description">`**: one plain sentence saying what the app does.
- **A share illustration** that shows what the app is: a stylized drawing, not a screenshot.
  Draw it as an SVG 1200 wide and 630 tall (`viewBox="0 0 1200 630"`), with the app's name in
  big type and a simple picture of what it's for (a calendar for a planner, a ball and hoop for
  a league, a ballot for a poll), in the app's own colors. Name it in `<head>`:

  ```html
  <meta property="og:image" content="share.svg">  <!-- share.svg in the zip -->
  <meta property="og:image" content="data:image/svg+xml,%3Csvg ...">  <!-- or inline, URL-encoded, for a single-file app -->
  ```

  Keep it under 20 KB: flat shapes, no embedded photos or fonts, no scripts, no external
  images (they aren't loaded). Text is drawn in Inter or Bricolage Grotesque, whatever
  `font-family` you name. A PNG or JPEG (`share.png`, 1200×630) works too.

Apps without a share illustration get a card made from their icon, title and description.

### `formelab.gemini`: AI in your app

Calls Google **Gemini 3.5 Flash-Lite** (`gemini-3.5-flash-lite`) with the app owner's Gemini key,
which they connected once in Formelab. The key never reaches the browser. Anyone who can open the
app can use it, on the owner's key; calls show up in the app's activity log. Limits: 60 a minute
per app; for each person other than the owner, 20 a minute and 100 a day across the owner's apps;
and the owner's daily limit for all their apps together (1,000 unless they change it). Past one,
`generate` fails with `rate_limited` (429): show `e.message`, and cache answers in KV instead of
asking again.

```js
const { connected, inApp } = await formelab.gemini.available();   // connected: false when the owner hasn't connected Gemini, or the app isn't built to use it (inApp: false)
const r = await formelab.gemini.generate("Summarize this in one sentence: " + text);
r.text;            // the answer
r.usage;           // { inputTokens, outputTokens, totalTokens }

// Options: a system instruction, JSON output (optionally with a JSON Schema), an answer length cap.
const tags = await formelab.gemini.generate("Suggest 3 tags for: " + note, {
  system: "You label notes. Answer only with JSON.",
  schema: { type: "array", items: { type: "string" } },
  maxOutputTokens: 200,
});
tags.json();       // ["work", "ideas", "q3"]

// Full control: Gemini's own `contents` format (several turns, inline images as base64).
await formelab.gemini.generate({ contents: [{ role: "user", parts: [{ text: "Hi" }] }] });
```

Errors: `connector_not_in_app` (403: the app isn't built to use Gemini; add `"gemini"` to
`update_site`'s `connectors`), `gemini_not_connected` (409: show "Connect Google Gemini in Formelab to use this"),
`gemini_key_rejected`, `gemini_quota` (429 from Google), `rate_limited`, `gemini_unreachable`.
Show `e.message` and `e.hint`. Temperature and top-P/K aren't supported by this model.

### `formelab.connectors`: the owner's custom connectors

A custom connector is a service's API key the owner saved once in Formelab, with the hosts it may
be sent to and how the service expects it (an `Authorization: Bearer` header, a header of its own,
a query parameter, or a `{{value}}` placeholder the app puts in). Formelab adds the key on the way
out, so it never reaches the browser, and scrubs it from the answer. **An app can only use the
connectors listed for it**: add their names to `update_site`'s `connectors` (the owner only;
`whoami` lists the names). Anyone who can open the app can use them, on the owner's key, unless
its access rules say otherwise (`sources`, in Access rules); calls
are limited like `formelab.secrets.proxy` and show up in the app's activity log.

```js
await formelab.connectors.list();                       // ["quo"]: the connectors this app uses
const res = await formelab.connectors.fetch("quo", "/v1/messages", {   // a path goes to its first host
  method: "POST",
  body: { to: "+16175550123", content: "See you at 4" },  // objects are sent as JSON
});
res.status;   // 200
res.json();   // the service's answer
await formelab.connectors.fetch("quo", "https://api.quo.com/v1/contacts?limit=10");
```

`formelab.secrets.proxy(name, { url, headers })` reaches a connector by the same name too, with
`{{value}}` placeholders, so apps written for saved keys keep working when the owner moves them
into connectors. Errors: `connector_not_in_app` (403: add it to `connectors`), `connector_missing`
(409: the owner deleted it), `host_not_allowed` (403), `rate_limited`, `upstream_timeout`.

### `formelab.sheets`: Google Sheets in your app

Reads and writes the app owner's Google Sheets with the Google account they connected once in
Formelab. Anyone who can open the app can use it, as the owner; calls are limited to 60 a minute
per app (and 20 a minute for each person other than the owner, across the owner's apps) and show
up in the app's activity log. A spreadsheet's id is the long part of its URL:
`docs.google.com/spreadsheets/d/<id>/edit`.

**An app can only use the spreadsheets listed for it.** An AI lists them with `update_site`
(`sheets: ["<id or link>"]`) while it builds the app, and the owner can see and remove them on the
app's Connected apps tab in Formelab. Only the owner can change the list, and only the owner can `create()` a spreadsheet; one created through the app is
added to its list automatically. Any other spreadsheet fails with `sheet_not_allowed`.

**People using the app read values and add or change rows; only the owner and editors change the
spreadsheet itself.** The app's access rules can narrow this to some roles, or to each person's own
rows (`sources`, in Access rules). Everyone who can open the app may use `read`, `append` and `update`, plus
`values:batchGet`, `values:batchUpdate` and the spreadsheet's tab names through `request()`. Other
calls (`batchUpdate` on the spreadsheet, clearing, copying tabs, data filters, developer metadata
and `includeGridData`) work only for the owner and editors, and fail with `sheets_editors_only`
(403) for everyone else. Build those parts of an app for its owner and editors only.

```js
const { connected } = await formelab.sheets.available();   // false: the owner hasn't connected it
const rows = await formelab.sheets.read(id, "Sheet1!A1:C50");              // [["Name","Email"], ...]
await formelab.sheets.append(id, "Sheet1!A:C", [["Ada", "ada@example.com", new Date().toISOString()]]);
await formelab.sheets.update(id, "Sheet1!B2", [["done"]]);
const sheet = await formelab.sheets.create("Lunch sign-ups");             // { id, url }: a new spreadsheet
// Anything else in the Sheets API v4 (path relative to https://sheets.googleapis.com/v4/), owner and editors only:
await formelab.sheets.request("POST", `spreadsheets/${id}:batchUpdate`, { body: { requests: [...] } });
```

Values are entered as if typed (`USER_ENTERED`), so numbers, dates and formulas work. Store the
spreadsheet id in KV rather than hard-coding it.
Errors: `sheets_not_connected` (409), `sheet_not_allowed` (403: not on the app's list),
`sheets_owner_only` (403: only the owner can create), `sheets_editors_only` (403: owner and editors only), `sheets_reconnect` (the owner must reconnect),
`sheets_forbidden`, `sheets_not_found`, `rate_limited`. Show `e.message` and `e.hint`.

#### Combining several spreadsheets

An app can list several spreadsheets (up to 50) and combine them, for example sales, stock and
staffing into one dashboard. List every one with `update_site`'s `sheets`. Each spreadsheet read is one call against the app's 60 calls a minute, shared by
everyone using the app, so **don't re-read every sheet for every visitor**. Cache the combined
result in KV and refresh it only when it's a few minutes old:

```js
const SOURCES = [SALES_ID, STOCK_ID, STAFF_ID];   // the ids listed for this app (or keep them in KV)
const MAX_AGE = 5 * 60 * 1000;                     // refresh at most every 5 minutes

async function combined() {
  const cached = await formelab.kv.get("combined");
  if (cached && Date.now() - cached.at < MAX_AGE) return cached.data;
  try {
    const [sales, stock, staff] = await Promise.all([
      formelab.sheets.read(SOURCES[0], "Sheet1!A:F"),
      formelab.sheets.read(SOURCES[1], "Sheet1!A:D"),
      formelab.sheets.read(SOURCES[2], "Roster!A:C"),
    ]);
    const data = summarize(sales, stock, staff);    // keep only what the page shows
    await formelab.kv.set("combined", { at: Date.now(), data });
    return data;
  } catch (e) {
    if (cached) return cached.data;                 // rate-limited or offline: show the last good result
    throw e;
  }
}
```

- Read several ranges of **one** spreadsheet in a single call with
  `formelab.sheets.request("GET", "spreadsheets/" + id + "/values:batchGet", { query: { ranges: ["A!A:C", "B!A:C"] } })`.
- Viewers write the cache, so publish the app with `data_writes: "everyone"`.
- A KV value holds at most 64 KB, so store the summary the page needs, not every raw row. For more,
  split it across keys (`combined:sales`, `combined:stock`).
- Show when the data was last refreshed (`cached.at`), and offer a "Refresh" button that skips the
  cache, for the owner only, so viewers can't use up the limit.

<!-- /flag:connected_apps -->
## 4. Access rules

An app that saves shared data (`formelab.kv`)<!-- flag:connected_apps -->, uses Google Sheets or calls connectors (custom
connectors, saved keys or Gemini)<!-- /flag:connected_apps --> needs **access rules**: a `formelab.json` file at the root of the
app that says who can see and change each kind of record. Formelab refuses to publish a new app
without one (`rules_required`), and refuses a broken one for every app (`rules_invalid`, with the
exact problem). Apps that only use `formelab.kv.mine`<!-- flag:responses --> or `formelab.responses`<!-- /flag:responses -->, or save nothing,
don't need it.

**Ask the person first.** Before you write the file, ask who should see and change each kind of
record. Don't guess: the answer decides who can read other people's data.

**Everyone may read and write everything** (polls, a shared menu, a team board) is one line, and an
explicit, valid choice:

```json
{ "everyone": "all" }
```

**Rules per kind of record**, for apps where people should see only some of the data:

```json
{
  "default_role": "salesperson",
  "manage_roles": ["manager"],
  "records": {
    "lead": {
      "prefix": "lead:",
      "fields": ["name", "stage", "assignedTo"],
      "owner_field": "assignedTo",
      "read":  { "manager": "all", "salesperson": "own" },
      "write": { "manager": "all", "salesperson": "own" }
    }
  }
}
```

- `records`: each kind of record the app saves, by name (lowercase letters, digits, `_` or `-`).
  - `prefix`: the start of its keys, like `"lead:"` for `"lead:42"`. A record you save as one key
    (like `"settings"`) uses the whole key. No prefix may start another (`"lead:"` and
    `"lead:old:"` are refused): use `"lead:"` and `"oldlead:"`.
  - `fields`: the fields in its value (optional; AI tools use them to describe the data).
  - `owner_field`: the field holding the email of the person a record belongs to (letters, digits
    and `_`, like `assignedTo`). Needed for `own`.
  - `read` and `write`: each role gets `"all"`, `"own"` (only records whose `owner_field` is the
    signed-in person's email) or `"none"`. Roles not listed get `"none"`.
- `guest` is the role for people who open the app through its public link, signed out. It gets
  `"none"` unless you grant it.
- `default_role`: the role of the people the app is shared with in Formelab, and of everyone signed
  in who can open it, until they're given another (see "Members and roles" below).
- `manage_roles`: roles that may add people and give them roles inside the app. **Only if the person
  asks for it:** people in these roles can invite anyone, so the app counts as public. Publishing
  asks the person to confirm (`confirm_public`); tell them what it says and publish again with
  `confirm_public: true` only if they say yes. Never confirm on their behalf.
- The owner and editors always see and change everything. Records whose prefix no rule mentions
  are only for them.
- Don't list who holds which role: anyone who can open the app can read its files, `formelab.json`
  included.

<!-- flag:connected_apps -->
**Connected services.** If the app uses Google Sheets, custom connectors, saved keys or Gemini, say
which roles may use each one under `sources`. Ask the person first, as for records. A new app whose
code uses them is refused (`rules_required`) until its rules have `sources`.

```json
{
  "default_role": "salesperson",
  "records": {
    "lead": { "prefix": "lead:", "owner_field": "assignedTo", "read": { "salesperson": "own" }, "write": { "salesperson": "own" } }
  },
  "sources": {
    "sheets": {
      "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms": {
        "owner_column": "Assigned to",
        "read":  { "salesperson": "own" },
        "write": { "salesperson": "own" }
      }
    },
    "connectors": { "quo": { "salesperson": "all" }, "gemini": { "salesperson": "none" } }
  }
}
```

- `sheets`: each spreadsheet by its id, with `read` and `write` levels per role, like records.
  `owner_column` is the heading, in row 1 of the tab, of the column holding the email of the
  person each row belongs to. Needed for `own`.
- `connectors`: each connector, saved key (`formelab.secrets.proxy`) or `"gemini"` by name, with
  `"all"` or `"none"` per role. Formelab can't tell whose data another service returns, so there's
  no `own`. A service the rules don't name is for the owner and editors only.
- `guest` can't be given services: people who open the app through its public link can't use them.

With `"own"` on a spreadsheet, people reach only their rows:

- Ranges must name their tab, like `Sheet1!A2:D`.
- `read` returns the heading row and the person's rows. Other people's rows come back as empty
  rows (`[]`), so row numbers stay the same: row `i` of the result is still row `start + i`.
- `append` needs the person's email (`formelab.me().email`) in the owner column of every row, and
  the range must include that column and start at the table's first column.
- `update` changes only rows that are already theirs, and the owner column must keep their email.
- Cells that start with `=`, `+` or `-` followed by a letter are refused, since a formula could
  show other rows. Put an apostrophe (`'`) before text that starts that way.
- `values:batchGet`, `values:batchUpdate` and everything except tab names fail with `not_allowed`.
  Read one range at a time.

Supabase is a custom connector here: role level only. Never give a connector Supabase's
`service_role` key if people below editor can use it; it skips Supabase's row rules.
<!-- flag:supabase_identity -->
**Supabase, person by person.** A Supabase connector whose owner turned on "Send each person's
identity" sends, with every call, a 60-second token naming the signed-in person, so the project's
own row-level security decides what each person sees. Write the policies with `auth.jwt()`:
`auth.jwt() ->> 'email'` is the person, `'formelab_role'` their role from `formelab.json`, and
`'formelab_manages'` is true for the app's owner and editors, and `'formelab_app'` is the app's id.
`auth.uid()` doesn't work (the subject is an email, not a UUID). A role and manager status only count
in the app they came from, and the owner's other apps can use the same connector, so the owner adds a
restrictive policy that lets in only the right apps (the connector's page in Formelab shows it with
their ids):

```sql
create policy "Only my apps" on leads as restrictive to authenticated
  using (auth.jwt() ->> 'formelab_app' in ('s_abc123'));
```

Call it through Formelab:

```js
const res = await formelab.connectors.fetch("db", "/rest/v1/leads?select=*");
const rows = res.json(); // only the rows this person's policies allow
```

Never use `supabase-js` in the browser for this: those calls skip Formelab and reach Supabase
without anyone's identity. The connector must use the project's publishable (anon) key. Turning
this on gives Formelab full access to the project (Supabase accepts any role from an issuer it
trusts), so it's the owner's choice, made on the connector's page in Formelab.
<!-- /flag:supabase_identity -->
<!-- /flag:connected_apps -->

**Members and roles.** People get roles inside the app, through `formelab.roles`. Only the owner,
editors and roles in `manage_roles` may use it; for everyone else it fails with `not_allowed`
(`roles.list()` checks `manages_people` first, so it fails without a refused request).

```js
await formelab.roles.set("ada@example.com", "manager"); // adds Ada, or changes her role
await formelab.roles.remove("ada@example.com");          // takes her off the list
const people = await formelab.roles.list();
// [{ email: "owner@example.com", role: null, manages: true, member: false }, ...,
//  { email: "ada@example.com", role: "manager", manages: false, member: true }]
```

- Adding someone lets them open the app. Formelab sends them nothing: show a **Copy invite link**
  button that copies the app's address (`location.origin`), so they can be sent it. When they open
  it, they sign in with their email on a page named after the app ("Sign in to Acme CRM"), and
  they don't need a Formelab account.
- Roles must be ones the rules name (`role_unknown` otherwise), never `guest`. The owner and
  editors can't be given a role (`manages_app`): change them in Formelab.
- `list()` includes the owner and editors (`manages: true`) and the people the app is shared with in
  Formelab (`default_role`, `member: false`). `remove()` works only for `member: true`: someone the
  app is shared with in Formelab goes back to `default_role`.
- Apps with `{ "everyone": "all" }` have no roles (`roles_unavailable`).
- A members screen built for this is for managers only: check `me().manages` or `me().role`.
- Removing someone doesn't delete records that name them (like their `owner_field` email). Those
  are the app's data, for the owner to change.

<!-- flag:app_mcp -->
**Use with your AI.** An app with access rules has its own address for AI tools: the app's
address plus `/mcp` (`location.origin + "/mcp"`). Anyone who can open the app can add it to Claude,
ChatGPT or another AI tool, sign in with their email, and ask about the app's data. Their AI sees
and changes only what their role allows, checked on the server like everything in the app.

- The tools come from `formelab.json`: each record type gets `list_<type>`, `get_<type>`,
  `save_<type>` and `delete_<type>`, shown only for what the person's role may do. List each
  record's `fields`, since the tools describe records by them. Apps with `{ "everyone": "all" }`
  get `list_data`, `get_data`, `save_data` and `delete_data`.
- **Only if the person asks for it,** add a small "Use with your AI" section for signed-in people
  (`formelab.me()` isn't null): the address, a **Copy address** button, and "In Claude: Settings,
  Connectors, Add custom connector, then paste this address."
- Don't put files at `mcp` or `.well-known/oauth-…`: the address uses them, and publishing refuses
  them.

<!-- /flag:app_mcp -->
**Publishing it.** A single-file app with rules is published as `files`
(`{ "index.html": "...", "formelab.json": "..." }`) or as a zip, since `html` carries one file.
To add rules to an existing app, publish `files: { "formelab.json": "..." }`.

**What it does in the app.** Formelab applies the rules to every `formelab.kv` call<!-- flag:connected_apps --> and to every Sheets and connector call<!-- /flag:connected_apps -->. Records a
person may not see are left out of `list()`, and `get()` returns `null` for them, as if they didn't
exist, so write the app to cope with missing records. Changing a record they may not change fails
with `not_allowed` (403); with `"own"`, a record must keep their email in its `owner_field`. For an
app with rules, the rules decide who can change its data and `data_writes` no longer applies.
`formelab.kv.mine` isn't affected. An app made since access rules arrived that has no rules can't
use shared data, Sheets or connectors at all: those calls fail with `rules_required`.

<!-- flag:app_tables -->
### Tables (`formelab.db`)

For data with real structure (leads, listings, showings, notes) declare **tables** in
`formelab.json` instead of kv records. Each table has typed columns, links to other tables, and
access per role; the server checks every read and write, so a person only ever gets the rows and
columns their role allows. An app can have both `records` and `tables` (they can't share a name).

```json
{
"default_role": "agent",
"manage_roles": ["admin"],
"tables": {
  "leads": {
    "owner_column": "assigned_to",
    "columns": {
      "assigned_to":  { "type": "email" },
      "stage":        { "type": "text", "enum": ["new", "contacted", "won", "lost"], "default": "new" },
      "name":         { "type": "text", "required": true, "max": 120 },
      "listing_id":   { "type": "ref", "table": "listings", "on_delete": "set_null" },
      "last_contact": { "type": "timestamp" }
    },
    "indexes": [["stage"], ["assigned_to", "stage"]],
    "access": { "read": { "admin": "all", "agent": "own" }, "create": { "admin": "all", "agent": "own" },
                "update": { "admin": "all", "agent": "own" }, "delete": { "admin": "all" } },
    "readonly": { "agent": ["assigned_to"] }
  },
  "listings": {
    "columns": { "address": { "type": "text", "required": true }, "rent": { "type": "integer", "min": 0 } },
    "access": { "read": { "admin": "all", "agent": "all", "guest": "all" }, "create": { "admin": "all" }, "update": { "admin": "all" } }
  }
}
}
```

- **Names**: tables and columns use lowercase letters, digits and `_`, start with a letter, at most 40 characters. At most 30 tables, 60 columns each.
- **Types**: `text` (`max`, default 2,000, at most 64 KB; `enum`; `pattern`), `email` (stored lower-case), `integer`, `real` (`min`, `max`), `boolean`, `timestamp` (milliseconds; ISO strings are converted), `date` (`2026-12-06`), `json` (at most 16 KB; can't be filtered or sorted), `ref` (the id of a row in `table`; `on_delete`: `restrict` (default), `cascade` or `set_null`), `file` (a photo or document, below). Options: `required`, `default`, `unique`.
- **Every row has** `id`, `created_at`, `updated_at`, `created_by`, `updated_by` and `_version`. Formelab sets them; they can't be written.
- **Access**: `read`, `create`, `update` and `delete`, each `all`, `own` or `none` per role; missing roles get `none`. The owner and editors get `all`. `own` needs `owner_column` (an `email` column: the row is that person's) or `owner_via` (a `ref` column: the row is yours when the row it links to is yours). `guest` (public link) can only read. `readonly` lists columns a role can't set; `hidden` lists columns a role never receives. `"audit_reads": true` on a table records every read by an AI tool in the app's Activity (the tool, how many rows and their ids, never values); tables with columns made from email do this anyway.
- **Sorting** works on `created_at`, `updated_at`, `id`, and columns that start an index (links and `owner_column` get one automatically). Add `indexes` for what the app sorts or filters by most.

```js
const { rows, next } = await formelab.db.select("leads", {
  where: { stage: { in: ["new", "contacted"] }, last_contact: { lt: Date.now() - 3 * 864e5 } },
  order: ["-updated_at"],      // up to 2 columns; "-" for newest or largest first
  limit: 50,                   // at most 200
  after: cursor,               // the previous page's next (null on the last page)
  include: { listing: "listing_id" },   // the linked row, or { from: "notes", by: "lead_id", limit: 5 } for rows that link here
});
const lead = await formelab.db.get("leads", id);                  // null if it doesn't exist or isn't theirs
const total = await formelab.db.count("leads", { where: { stage: "new" } });
const perStage = await formelab.db.count("leads", { group: "stage" });   // [{ stage: "new", count: 4 }, ...]
const { row } = await formelab.db.insert("leads", { name: "Ada" });      // an agent's own row gets their email in assigned_to
await formelab.db.update("leads", row.id, { stage: "contacted" }, { ifVersion: row._version });
await formelab.db.delete("leads", row.id);
await formelab.db.batch([{ insert: "notes", values: { lead_id: row.id, text: "Called" } }, { update: "leads", id: row.id, values: { stage: "won" } }]);  // all or nothing, at most 50
const changes = await formelab.db.history("leads", row.id);       // owner and editors: who changed which columns when
```

- **Filters**: a value (equals), or operators `eq`, `ne`, `in` (at most 50), `lt`, `lte`, `gt`, `gte`, `null` (true or false), `prefix`; `or` takes up to 5 groups. At most 10 conditions.
- **Errors** (`e.code`): `not_allowed` (the role can't), `bad_request` (names the column and the rule), `not_found`, `conflict` (`ifVersion` didn't match: read the row again), `duplicate` (a `unique` column), `in_use` (other rows link to it), `too_many_rows` (the app has 100,000 rows), `rate_limited` (120 calls a minute per person).
- **Changing tables**: publish a new `formelab.json`. New tables, columns and indexes are added before the new version goes live. A new `required` column needs a `default` if the table has rows. Tighter rules (`max` down, an `enum` value removed, `required` added, `unique` added) are refused while existing rows don't fit. Changing a column's type or a link's target isn't supported yet: add a new column instead.
- **Removing** a table or column that has data asks the app's owner first: publish answers `confirm_schema` with what would be lost; publish again with `confirm_schema` set to the code it gave only if they say yes. Removed data is kept 30 days, and publishing the old `formelab.json` again within that time brings it back.
- **AI tools**: the app's address for AI tools gets `search_`, `get_`, `count_`, `create_`, `update_` and `delete_<table>` tools for what each person's role allows. Once the app declares actions (below), AI tools get those instead of `create_`, `update_` and `delete_`, unless `formelab.json` says `"mcp": {"generic": true}`. The owner and editors also get `get_app_status`: which features are on, how Gmail automations, mailboxes, imports and scheduled jobs are doing, and file storage used, as counts and times only.

#### Files: photos and documents on rows (`formelab.files`)

A `file` column holds one photo or document per row. **Who can open a file is who can read that
column of that row**: the same roles, `own` rules, grants and `hidden` columns. For many files on one
row (a showing's photos), use a child table with a `ref` and a `file` column. Needs App Files to be
on for the app's owner.

```json
{
"default_role": "agent",
"manage_roles": ["admin"],
"tables": {
  "showings": {
    "owner_column": "agent",
    "columns": {
      "agent":      { "type": "email" },
      "photo":      { "type": "file", "accept": ["image/*"], "max_mb": 10 },
      "floor_plan": { "type": "file", "accept": ["application/pdf"], "keep_days": 365 },
      "lease":      { "type": "file", "accept": ["application/pdf"], "ai": false }
    },
    "access": { "read": { "admin": "all", "agent": "own" }, "create": { "admin": "all", "agent": "own" },
                "update": { "admin": "all", "agent": "own" } }
  }
}
}
```

```js
const file = await formelab.files.upload(input.files[0]);          // { id, name, type, bytes, url }: only you can use it, for a day
await formelab.db.update("showings", showing.id, { photo: file.id });  // now it's on the row (or set it in an action's input of type "file")
img.src = formelab.files.url(row.photo);                           // "/_files/<id>"; { download: true } adds ?download=1
const info = await formelab.files.info(row.photo);                 // name, type, bytes, with the same check
```

- **`accept`** (required) lists what the column takes: `image/*` (PNG, JPEG, GIF, WebP, HEIC), `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/heic`, `application/pdf`, `text/plain`, `text/csv`, `.docx`, `.xlsx`, `.pptx`. Nothing else can be stored: no HTML, SVG, scripts, archives, programs, macro files, audio or video. A file's bytes must match its type.
- **Limits**: 10 MB a file (`max_mb` sets less), 2 GB and 20,000 files per app, 500 MB of uploads a day per app, 60 uploads a minute per person.
- **A row's file column reads as** `{ id, name, type, bytes, url }`, or `null`. Set it to an id from `upload` (or the object you read), or `null` to remove the file. A file goes on one row and column only, and only its uploader can put it there; to use it twice, upload it again.
- **Opening**: `/_files/<id>` uses the person's own sign-in. PNG, JPEG, GIF and WebP open in the page (`<img>` works); everything else downloads. Files are never cached, so a removed file or lost access takes effect at once.
- **Removing**: replacing or clearing a file, or deleting its row (a `cascade` included), deletes the file. Deleted files are kept 7 days, then deleted for good. `keep_days` deletes files that long after they were attached. Files nobody put on a row are deleted after a day.
- **Filters**: file columns can only be filtered on whether they're empty (`{ "photo": { "null": false } }`), and can't be sorted, grouped, indexed or `unique`. Upserts, automations and jobs can't set them (jobs can empty them).
- **AI tools** see a file as its name, type and size, and can read one file at a time (up to 5 MB) with `read_file`, only from rows the person can see. Each read is in the app's Activity. What an AI tool reads is sent to that AI's provider: set `"ai": false` on columns whose files AI tools shouldn't read.
- **Not for sensitive documents**: don't store rental applications, IDs, pay stubs, credit or screening reports, or bank details. Files aren't scanned for viruses.
- **Errors** (`e.code`): `file_type`, `file_too_large`, `files_full` (the app's limit), `file_not_yours` (someone else's upload), `file_used` (already on a row), `not_found`.

### Actions, queries and grants

`own` access lets a role change whole rows. Most apps need narrower rules: an agent may move **their
own** lead to an **allowed next stage**, and every change is logged. Declare these as **actions**:
named operations the server runs for the app's screens (`formelab.actions.run`), its AI tools (one
tool per action) and its automations, all with the same checks. An action writes as itself: a role
with no `update` on a table can still run an action that changes it.

```json
{
"default_role": "agent",
"manage_roles": ["admin"],
"timezone": "America/New_York",
"tables": {
  "leads": {
    "owner_column": "assigned_to",
    "columns": {
      "assigned_to":  { "type": "email" },
      "name":         { "type": "text", "max": 120 },
      "stage":        { "type": "text", "enum": ["new", "contacted", "showing", "won", "lost"], "default": "new" },
      "opted_out":    { "type": "boolean", "default": false },
      "last_contact": { "type": "timestamp" }
    },
    "indexes": [["stage"]],
    "access": { "read": { "admin": "all", "agent": "own" }, "create": { "admin": "all" }, "update": { "admin": "all" } }
  },
  "notes": {
    "owner_via": "lead_id",
    "columns": { "lead_id": { "type": "ref", "table": "leads", "on_delete": "cascade", "required": true }, "text": { "type": "text", "required": true } },
    "access": { "read": { "admin": "all", "agent": "own" } }
  }
},
"actions": {
  "update_lead_stage": {
    "description": "Move a lead to another pipeline stage.",
    "input": {
      "lead_id": { "type": "ref", "table": "leads", "required": true },
      "stage":   { "type": "text", "enum": ["contacted", "showing", "won", "lost"], "required": true },
      "reason":  { "type": "text", "max": 500 }
    },
    "roles": { "admin": "all", "agent": "own" },
    "subject": "lead_id",
    "require": [
      { "transition": { "column": "stage", "to": "{{input.stage}}", "allowed": { "new": ["contacted", "lost"], "contacted": ["showing", "lost"], "showing": ["won", "lost"] } },
        "message": "A lead can't move from {{subject.stage}} to {{input.stage}}." },
      { "where": { "opted_out": false }, "message": "This lead opted out." },
      { "input": { "stage": "lost" }, "then_required": ["reason"], "message": "Say why the lead was lost." }
    ],
    "do": [
      { "update": "subject", "set": { "stage": "{{input.stage}}", "last_contact": "{{now}}" } },
      { "insert": "notes", "values": { "lead_id": "{{input.lead_id}}", "text": "{{subject.stage}} to {{input.stage}}: {{input.reason}}" }, "if": { "input.reason": { "null": false } } }
    ],
    "audit": ["stage"],
    "returns": { "lead": "subject" },
    "idempotent": true
  }
},
"queries": {
  "search_leads": {
    "description": "Find leads by stage or name.",
    "table": "leads",
    "params": { "stage": { "type": "text", "enum": ["new", "contacted", "showing", "won", "lost"] }, "name": { "type": "text", "max": 60 } },
    "where": { "stage": "{{params.stage}}", "name": { "prefix": "{{params.name}}" } },
    "order": ["-updated_at"]
  },
  "pipeline": { "description": "Leads per stage.", "table": "leads", "count": { "group": "stage" } }
},
"grants": { "leads": { "by": ["admin"], "level": ["read", "write"], "max_days": 30 } }
}
```

- **`roles`**: `all`, `own` (only when the subject row is the person's, or shared with them by a grant) or `none`. The owner and editors get `all`. `"system": "all"` lets automations run it; an action whose only role is `system` is for automations alone (even the owner can't run it), and only such actions can write columns marked `"source": "gmail"` or `"system"`.
- **`subject`**: the `ref` input naming the row the action is about. It's read with the person's access (someone else's row looks missing), and its values are `{{subject.<column>}}`, as they were before the action.
- **`require`**, all must hold, at most 10: `transition` (allowed moves of an `enum` column), `where` (conditions on the subject, as in `formelab.db` filters), `exists` and `not_exists` (`{"table": "showings", "where": {...}}`, checked in the same all-or-nothing step as the writes, so two people can't both get through), `input` (with `then_required`: fields that become required). The table `members` (`email`, `role`) is the app's people, for checks like "the new assignee is an agent". Add `"for": ["agent"]` to apply one only to some roles. `message` is what the person or AI tool sees.
- **`do`**, in order, at most 10, all or nothing: `update` (`"subject"`, or a table with `id`), `insert` (`as` names the row for `{{inserted.<as>.id}}` and `returns`), `upsert` (`on`: a `unique` column), `delete` (`"subject"` or a table with `id`; the action must say `"destructive": true`), `notify` (`to`: an email, a list, or `{"role": "admin"}`; `title`, `body`, `url`; sent after the change, never fails it). Any step can have `if` over `input.<field>` and `subject.<column>`. An insert into a table with `owner_column` gets the person's email there unless the step sets it.
- **Values**: `{{input.<field>}}`, `{{subject.<column>}}`, `{{user.email}}`, `{{user.role}}`, `{{now}}` (milliseconds), `{{today}}` (a date in the app's `timezone`, UTC by default), `{{inserted.<as>.id}}`. A value that is one placeholder keeps its type; mixed text becomes text. Publish checks every name and that each value fits its column.
- **`audit`** lists subject columns whose old and new values are kept in the row's history. Every run, and every refused one (`not_allowed`, `precondition_failed`, `conflict`), is logged under `action:<name>`.
- **`returns`**: `"subject"` (the row as the person may see it now), `"inserted.<as>"`, a placeholder or a fixed value; or an object of those.
- **`idempotent`**: callers may pass a key; a repeat with the same key within a day returns the first result instead of running again.
- Limits: 40 actions, 20 queries, 15 inputs per action. Names can't be the same as a tool Formelab makes (`create_leads`, `list_lead`, ...), except that a query named `search_<table>`, `get_<table>` or `count_<table>` replaces that tool for AI tools. The `schedule`, `cancel`, `email` and `optout` steps are under Scheduled jobs below.

```js
const { result } = await formelab.actions.run("update_lead_stage", { lead_id: id, stage: "contacted" });
await formelab.actions.run("delete_lead", { lead_id: id }, { confirm: true });  // destructive actions need confirm, after asking the person
await formelab.actions.run("update_lead_stage", input, { idempotencyKey: "retry-1" });
const { rows, next } = await formelab.queries.run("search_leads", { stage: "new" }, { after: cursor });  // a left-out param drops its condition
const { count } = await formelab.queries.run("pipeline");  // [{ stage: "new", count: 4 }, ...]
await formelab.actions.run("grant_leads_access", { id, email: "cover@example.com", level: "write", days: 7, reason: "Holiday" });
await formelab.actions.run("revoke_leads_access", { id, email: "cover@example.com" });
const shared = await formelab.db.grants("leads", id);  // who the row is shared with now (the roles in "by", owner and editors)
```

- **Errors** (`e.code`): `not_allowed`, `not_found` (the subject isn't there or isn't theirs), `invalid_input` (names the field in `e.details.field`), `precondition_failed` (the `message`), `conflict` (the row changed while the action ran: run it again), `confirm_required`, plus the table errors above.
- **Queries** run with the person's read access (an agent's `search_leads` only sees their leads). `where` values may use `{{params.<name>}}`, `{{user.email}}`, `{{now}}` and `{{today}}`. They can't filter or sort on Gmail columns.
- **Grants** let the roles in `by` (and the owner and editors) share one row of a table that has an `owner_column` with one person who can open the app, for up to `max_days`: `read` lets them see it, `write` also lets them run `own` actions on it. A person with `own` read can share only rows that are their own.

### Scheduled jobs and email

A **job** is one of the app's actions, run later by Formelab with nobody in the app: once for a row
(a follow-up a day after a new lead, a reminder before a showing) or on a schedule (a weekday sweep,
a morning digest). Actions schedule and cancel jobs, and can email people through the owner's
connected Gmail.

```json
{
"default_role": "agent",
"manage_roles": ["admin"],
"timezone": "America/New_York",
"tables": {
  "leads": {
    "owner_column": "assigned_to",
    "columns": {
      "assigned_to": { "type": "email" },
      "name":        { "type": "text", "max": 120 },
      "email":       { "type": "email", "source": "gmail" },
      "thread":      { "type": "text", "max": 64, "source": "gmail" },
      "stage":       { "type": "text", "enum": ["new", "contacted", "won", "lost"], "default": "new" },
      "stale":       { "type": "boolean", "default": false }
    },
    "indexes": [["stage"]],
    "access": { "read": { "admin": "all", "agent": "own" } }
  }
},
"actions": {
  "add_lead": {
    "description": "Add a lead and follow up in a day.",
    "input": { "name": { "type": "text", "required": true, "max": 120 } },
    "roles": { "admin": "all", "agent": "all" },
    "do": [
      { "insert": "leads", "values": { "name": "{{input.name}}" }, "as": "lead" },
      { "schedule": "lead_follow_up", "subject": "{{inserted.lead.id}}", "in": "P1D" }
    ],
    "returns": { "lead": "inserted.lead" }
  },
  "send_follow_up": {
    "description": "Email the lead once, if they're still new.",
    "input": { "lead_id": { "type": "ref", "table": "leads", "required": true } },
    "roles": { "system": "all" },
    "subject": "lead_id",
    "require": [
      { "where": { "stage": "new" }, "message": "The lead moved on." },
      { "not_optedout": "{{subject.email}}", "message": "The lead opted out." }
    ],
    "do": [
      { "email": { "from": "{{subject.assigned_to}}", "to": "{{subject.email}}", "subject": "Still looking?", "body": "Hi {{subject.name}}, are you still interested?", "thread": "{{subject.thread}}" } },
      { "update": "subject", "set": { "stage": "contacted" } }
    ]
  },
  "mark_won": {
    "description": "Mark a lead won. Stops its follow-up.",
    "input": { "lead_id": { "type": "ref", "table": "leads", "required": true } },
    "roles": { "admin": "all", "agent": "own" },
    "subject": "lead_id",
    "do": [
      { "update": "subject", "set": { "stage": "won" } },
      { "cancel": "*", "subject": "{{subject.id}}" }
    ]
  },
  "flag_stale": {
    "description": "Flag a lead that is still new.",
    "input": { "lead_id": { "type": "ref", "table": "leads", "required": true } },
    "roles": { "system": "all" },
    "subject": "lead_id",
    "do": [{ "update": "subject", "set": { "stale": true } }]
  }
},
"queries": {
  "waiting_leads": { "description": "New leads not flagged yet.", "table": "leads", "where": { "stage": "new", "stale": false } }
},
"jobs": {
  "lead_follow_up": { "description": "Email a new lead a day later.", "action": "send_follow_up", "subject": "leads", "late": "PT6H" },
  "stale_sweep": { "description": "Flag leads still new, weekday mornings.", "action": "flag_stale", "every": "weekday", "at": "08:00", "for_each": { "query": "waiting_leads", "max": 500 } }
}
}
```

- **Jobs**: `action` (it must give `"system": "all"`), `description` (the owner sees it). A job without `every` is **one-off**: `subject` is the table of its action's subject, and it runs when an action schedules it for a row. A **repeating** job has `every` (`day`, `weekday`, `monday` … `sunday`, or `hour`) and `at` (`"08:00"` in the app's `timezone`, or `":15"` with `hour`); with `for_each` (a query listing the action's subject table, `max` rows, at most 1,000) it runs the action once per row. `input` gives fixed values for the action's other inputs. `late` (default `PT6H`, at most `P7D`): a run that couldn't start until later than that is skipped. At most 20 jobs.
- **`schedule`** step: `{"schedule": "<job>", "subject": "{{…}}", "in": "P1D"}`, or `"at": "{{subject.starts_at}}"` with an optional `"before": "PT2H"`; `input` gives the job's action other inputs, filled in now. One waiting run per job and row: scheduling again moves it. Delays are 1 minute to 365 days.
- **`cancel`** step: `{"cancel": "<job>", "subject": "{{…}}"}`, or `"cancel": "*"` for all of the row's jobs. Deleting a row cancels its jobs. `schedule` and `cancel` are part of the action's all-or-nothing step; at most 5 per action. An `own` person can only schedule or cancel jobs for their own rows.
- **When a job runs**, its action's `require` checks are made against the data as it is then. If one doesn't hold, or the row is gone, the run is skipped with that reason. So a reply, a stage change or an opt-out stops a follow-up without anything else to declare. Failed runs are tried 3 times; 10 failures in a row pause the job and email the owner.
- **`email`** step: `from` (a Gmail mailbox the app's owner connected and allowed this app to send from), `to`, `subject`, `body`, and `thread` to reply in a thread the app already handled in that mailbox (any other thread is skipped). The email is never sent by the action: it goes to the Gmail page's outbox as a dry run until the owner turns that action to Send for real, and the owner approves the app's actions that email (again after each change). If the mailbox isn't connected or allowed, the email is skipped and the action still succeeds. Columns from Gmail can be `to` and `thread`; in `subject` and `body` only in actions for automations and jobs alone. `subject` and `body` may come from the action's inputs, so a person or an AI agent can write the reply: `"body": "{{input.message}}"` in an action with a `subject` row lets an agent answer a lead in its thread without seeing the address.
- **Opt-outs**: the app never emails an address on its opt-out list. `{"optout": "{{subject.email}}"}` adds one; `{"not_optedout": "{{subject.email}}"}` is a `require` check. A reply in one of the app's threads that asks to stop ("unsubscribe", "remove me", or just "stop") adds the sender automatically. The owner sees the list in the app's Jobs tab and can take an address off it.
- **Owners and editors** see each job's next run and recent runs in the app's **Jobs** tab, and can pause and resume a job there. Publishing a version without a job cancels its waiting runs; Activity says how many.
- Jobs run within about a minute of their time, at most 20,000 a day per app.
<!-- /flag:app_tables -->

<!-- flag:gmail -->
### Automations (Gmail)

An app can handle new email in the background, with nobody in it: its owner connects Gmail on
Formelab's Connected apps → Gmail page and lets the app use the mailbox. Declare what happens in
`formelab.json` under `"automations"` (no app code runs on the server):

```json
{
"records": { "lead": { "prefix": "gmail:lead:", "read": { "owner": "all" } } },
"automations": {
  "new_lead": {
    "on": "gmail.message",
    "match": { "from": "zillow\\.com" },
    "extract": { "name": "Name:\\s*(.+)", "phone": { "in": "body", "pattern": "Phone:\\s*([0-9-]+)" } },
    "save": { "key": "gmail:lead:{{message.thread_id}}", "value": { "name": "{{name}}", "phone": "{{phone}}" }, "merge": true },
    "reply": { "body": "Hi {{name}}, thanks! When would you like to see it?", "once_per": "{{message.thread_id}}" },
    "notify": { "title": "New lead: {{name}}" }
  },
  "lead_reply": { "on": "gmail.reply", "save": { "key": "gmail:lead:{{message.thread_id}}", "append": { "replies": { "text": "{{message.snippet}}" } } } }
}
}
```

- `on`: `gmail.message` (a new email) or `gmail.reply` (a later email in a thread this app handled, or an email answering one the app handled or sent, whatever mailbox of the app it reaches: matched on its Message-ID headers, never by subject or sender, and only from someone that email was from or to, whose address Google verified).
- `gmail.sent`: an email the mailbox sends, from Gmail or from the app, in a conversation the app already has. It can only `save` or run an `action` (whose `email`, `notify` and `schedule` steps are left out), and no other sent mail is read. For a full message history, have `gmail.message`, `gmail.reply` and `gmail.sent` automations each save into one messages table without `upsert_on`, with the thread id, the direction, `{{message.internal_date}}` and `{{message.body}}` (in a `"source": "gmail"` column).
- `match`: patterns (case-insensitive regular expressions) on `from`, `to`, `subject`, `body`, `reply_to`, `reply_to_email`, `reply_to_name`, `labels`; all must match. The first matching automation runs.
- `unless`: patterns on the same fields; an email any one of them matches is left out, like `"unless": { "labels": "^Recruitment$" }`.
- `extract`: a name and a pattern with one group; the group's text becomes `{{name}}`. `in` takes the same fields as `match` (`body` when left out).
- **Reply-To.** `reply_to` is the whole header as sent (`Ada <ada@example.com>`), `reply_to_email` its address and `reply_to_name` its display name. All three are empty when the email has no Reply-To. Listing sites and Google Groups send from their own address and put the person's, or a relay to them, there, so save `{{message.reply_to_email}}` as a lead's address, not `{{message.from_email}}`. Some sites put a no-reply address there: leave those out with `"email": { "in": "reply_to_email", "pattern": "^((?!no-?reply).+)$" }`, or take the address from the body. The sender writes the Reply-To, so it doesn't prove who they are. It doesn't change the thread: `{{message.thread_id}}` is still the conversation.
- **Labels.** `labels` tests each label you made in Gmail on its own, by its full name: `^Lead$`, or `^Rentals/` for every label nested under Rentals. `"property": { "in": "labels", "pattern": "^Rentals/(.+)$" }` takes the first match, in alphabetical order. Gmail's own labels (Inbox, Important, categories) aren't included. An automation with `match.labels` also runs when a label is added later, usually within a minute or two, on archived mail too. The email is then a new email, a reply or a sent one, as `on` has it. Each email is handled once: changing the labels of an email an automation already handled does nothing, taking a label off doesn't undo anything, and email from before the app had the mailbox needs an import. Labels an email gets after it was saved don't update the record.
- `save.key` must start with `gmail:`. Records made from email are kept apart: AI tools can't read, change or delete them. Only automations create them: the app (`formelab.kv.set`) may change or delete one, as its access rules allow, but creating a new `gmail:` key fails with `gmail_key_reserved`. `merge` keeps the record's other fields; `append` adds to a list (the last 100). Both are safe when two mailboxes save the same record at once: neither change is lost.
- Keep what people and AI tools work on (stage, notes, who it's assigned to) in the app's own records, like `lead:<thread id>`, holding the email record's thread id rather than copies of what the email said. AI tools can then work with those records; don't copy email content into them.
- Automations handle email that arrives after the owner gives the app the mailbox. Older email isn't handled on its own: see **Importing past email** below.
- If an automation can't save a record (the app has 1,000 records already, or the record is over 64 KB), the run fails at once and the owner gets an email. An automation whose runs fail 10 times in a row pauses itself, and the owner gets an email too.
- To check from an AI tool that Gmail is working, use `whoami` on the Formelab connector: `gmail.mailboxes` lists each connected mailbox and, for each app, `working` (new email reaches its automations) or a `problem`: `needs_reconnect`, `backing_off`, `not_checked_yet`, `automations_changed` or `not_in_background`. `import` shows a check or import of past email going on now, as counts. On the app's own address for AI tools, its owner and editors can ask `get_app_status` the same about that app, plus each automation's runs.
- `reply` answers in the thread, once per `once_per`. Replies are dry runs (shown on the Gmail page, not sent) until the owner turns sending on for the automation.
- `reply.from` picks the mailbox: `"receiving"` (the default, the mailbox the email arrived in) or `"assignee:{{record.<field>}}"`, the mailbox of the person named in that field of the conversation's record, like `"assignee:{{record.assigned_to}}"`. That person must have let the app use their mailbox, allowed sending, and approved the automations; otherwise the reply waits as Check needed and is never sent from another mailbox. Just before it goes out, the record is read again, and a reply to someone no longer assigned is dropped. From another mailbox, the reply joins the conversation by its headers (Gmail thread ids belong to one mailbox).
- When the automations change, the owner approves them again on the Gmail page before they run.
- Patterns can't repeat a group that already repeats, like `(a+)+`.
- `notify` sends a push notification to the owner.
- Placeholders: your extracted names, `{{message.subject}}`, `{{message.from}}`, `{{message.from_email}}`, `{{message.from_name}}`, `{{message.reply_to_email}}`, `{{message.reply_to_name}}`, `{{message.reply_to}}` (the Reply-To address, or the From address without one), `{{message.labels}}` (names separated by commas), `{{message.to}}`, `{{message.cc}}`, `{{message.date}}`, `{{message.internal_date}}` (ms), `{{message.snippet}}`, `{{message.body}}`, `{{message.thread_id}}`, `{{message.id}}`, `{{message.message_id}}`, `{{message.in_reply_to}}`, `{{message.references}}`, `{{mailbox}}` (the receiving address), `{{mailbox_user}}` (the person whose mailbox it is), `{{conversation}}` (the key of the record a reply answers; for a new email, the key this automation saves to; never taken from the email itself) and `{{record.<field>}}` (that record's fields, read after the save; in `reply` only). A `gmail.reply` automation may save with `"key": "{{conversation}}"` to add to the record the email answers. Gmail's thread and message ids belong to one mailbox only.
- `match.mailbox` matches the receiving address, to route by mailbox.
- Read the saved records in the app with `formelab.kv.list("gmail:lead:")`, and give them an access rule like any record.
<!-- flag:app_tables -->
- **Running an action** instead: `"action": {"name": "create_lead_from_email", "input": {"thread": "{{message.thread_id}}", "name": "{{name}}"}}`. The action must give `"system": "all"`. Inputs are converted to their type like table values; the email's own text only goes into inputs marked `"source": "gmail"` (in an action for automations alone). If one of its `require` checks doesn't hold, the run ends normally without changes; anything else it refuses fails the run and the owner gets an email.
- **Saving into a table** instead: `"save": {"table": "leads", "upsert_on": "thread", "values": {"thread": "{{message.thread_id}}", "name": "{{name}}", "last_email": "{{message.body}}"}}`. With `upsert_on` (a `unique` column, set to exactly `{{message.thread_id}}`, which senders can't choose), a later email in the same thread updates that row (only the columns given); without it, every email adds a row. Values are converted to the column's type (`"1,200"` becomes 1200, `"yes"` true, `""` empty). The email's own text (`{{message.body}}`, `{{message.snippet}}`) may only go into columns marked `"source": "gmail"`, which the app can't change and AI tools don't see unless every mailbox that fed the app lets them (on the Gmail page). Rows show `formelab:automation:<name>` in `created_by`. A value the table refuses fails the run at once, and the owner gets an email.
- **Importing past email.** On the Gmail page (for people on the app who bring their own mailbox, its Gmail page in the app), the mailbox's owner can run an app's automations on mail from before the app had the mailbox, up to 90 days back, from senders or labels they choose (domains like `zillow.com`, addresses, or labels as Gmail's search writes them, like `label:lead` or `label:rentals/12-elm-st`, with `-` for spaces; Sent, Spam and Trash are left out). It works only for automations that save to a table or run an action. A check comes first: it saves nothing and reports how many threads match, what each automation would add or update, and up to 10 examples for the mailbox owner, with the extracted values and the Reply-To and labels the automation uses (deleted when the import starts or after 7 days). The import must start within a day of the check. An import only saves: an action's `email`, `notify` and `schedule` steps are left out and counted, and an old "unsubscribe" or "stop" reply adds the sender's opt-out. A thread the app already handled is skipped, so importing twice adds nothing. Rows an import saves have `created_by` `formelab:import:<id>`. Undo deletes the rows it added that nobody changed since. At most 5,000 threads per import and 20,000 a month per person.
<!-- /flag:app_tables -->

#### Each person's own mailbox

To let the people of an app (not just its owner) bring their own Gmail, list their roles under
`"mailboxes"`. Each person connects, approves the automations and disconnects for themselves, on
a Formelab page the app opens with `formelab.gmail.open()` (out of the app's code's reach); they
never need a Formelab account. Nobody can use or
give away someone else's mailbox, the app's owner included.

```json
{
"records": { "lead": { "prefix": "gmail:lead:", "owner_field": "agent", "read": { "admin": "all", "agent": "own" }, "write": { "admin": "all", "agent": "own" } } },
"mailboxes": { "roles": ["agent", "admin"], "send": true }
}
```

- `roles`: roles whose people may connect their own mailbox. The owner and editors always may.
- `send`: whether they may also let the app send from it (replies stay dry runs until live sending is on).
- Someone who loses the role or is removed from the app stops being served at once.
- Give each person their own records by putting `{{mailbox_user}}` in the key, like `gmail:lead:{{mailbox_user}}:{{message.from_email}}`, with `"owner_field"` set to a field holding `{{mailbox_user}}`.
- `formelab.gmail.status()` gives the signed-in person's own state: `{ status, email, canSend, liveSending }`, where `status` is `not_allowed`, `not_connected`, `not_in_app`, `needs_approval`, `needs_reconnect` or `active`.
- `formelab.gmail.open(returnTo)` opens Formelab's page (connect, allow or stop sending, approve, disconnect) and comes back to `returnTo` in the app. The app's code can't read or press that page. It leaves the app at once, so it returns nothing: don't chain `.then()` or `.catch()` on it.
- `formelab.gmail.send({ key, conversation, to, cc, bcc, subject, text, threadId })` sends an email the person writes in the app, from **their own** mailbox (there is no `from`: nobody can send as someone else). It needs `"send": true` under `"mailboxes"` and the person's **Allow sending** on the Gmail page.
  - `key`: any id the composer keeps across retries (`crypto.randomUUID()`); sending again with the same key returns the first result and sends nothing more.
  - `conversation`: the key of the `gmail:` record it belongs to, which the person must be allowed to change (so with `"agent": "own"`, agents only email from their own leads). The sent email is added to that record's `outbound` list (the last 100, without `bcc`).
  - `to`, `cc`, `bcc`: lists of addresses, 1 to 10 in all. `threadId` (the record's `thread`) replies in that thread when it's one from this person's mailbox and this app handled it (a disconnect and reconnect of the same Google account keeps those, for 90 days); otherwise a new thread starts.
  - It returns `{ id, status, mailbox, gmailMessageId, gmailThreadId, sentAt, error }`. `status` is `sent`, `dry_run` (live sending is off: nothing went out), `uncertain` (it may have gone out: never sent again by itself), `pending` (sent within the hour), `failed` or `cancelled`, with `error` saying why (a daily limit: 100 emails a mailbox, 20 to one address).
  - Errors (`err.code`): `not_connected` or `needs_reconnect` (call `formelab.gmail.open()`), `send_not_allowed`, `not_allowed` (role or conversation), `not_found` (no such conversation), `bad_address`, `daily_limit`.
<!-- /flag:gmail -->

## 5. Patterns

### Dashboard over an external API

1. A settings panel (shown to editors) calls `formelab.secrets.set("api_key", value, { hosts: ["api.example.com"] })`.
2. On load, render the last snapshot from `localStorage` immediately, then refresh via the proxy.
3. Save the fresh snapshot to `localStorage` (and to KV if every viewer should share it).

```js
const CACHE = location.pathname + ":snapshot";
const cached = localStorage.getItem(CACHE);
if (cached) render(JSON.parse(cached));
try {
  const res = await formelab.secrets.proxy("api_key", { url: "https://api.example.com/stats?key={{value}}" });
  if (res.status === 200) { localStorage.setItem(CACHE, res.text); render(res.json()); }
  else showError("The API answered " + res.status);
} catch (e) {
  showError(e.message + " " + (e.hint || ""));
}
```

### Shared counter or config in KV

Viewers write to this, so publish the app with `data_writes: "everyone"`.

```js
const n = (await formelab.kv.get("count")) ?? 0;
await formelab.kv.set("count", n + 1); // last write wins; fine for small teams
```

Config only the owner should change (titles, settings) works with the default
`data_writes: "editors"`: viewers can read it but not change it.

### Per-viewer data

```js
const { email } = await formelab.me();
const mine = (await formelab.kv.mine.get("prefs")) ?? {};   // only this person can read or change it
await formelab.kv.mine.set("prefs", { ...mine, lastSeen: Date.now() });
```

<!-- flag:responses -->

### A form for the public (survey, sign-up, RSVP)

Publish it, then turn on the public link and guest responses with `update_site`
(`public_link: true, guest_responses: true`) and give the user `site.publicUrl` to share. Don't
put the answers in shared KV: everyone who can open the app could read them.

```js
form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await formelab.responses.submit(Object.fromEntries(new FormData(form)));
    form.replaceWith(Object.assign(document.createElement("p"), { textContent: "Thanks! Your answer was sent." }));
  } catch (e) {
    showError(e.message + " " + (e.hint || ""));
  }
});
```

<!-- /flag:responses -->

## 6. Starter app

A complete single-file app that uses `me`, `kv` and `secrets.proxy`. It greets the viewer, counts
visits, lets an editor store a key, and calls `https://httpbin.org/anything` through the proxy.
Every visitor updates the visit counter, so publish it with `data_writes: "everyone"`.
It saves shared data, so it needs access rules too: publish it with
`files: { "index.html": "...", "formelab.json": "{ \"everyone\": \"all\" }" }` (see "Access rules").

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Starter</title>
  <meta name="description" content="Greets you, counts visits and calls an API through the proxy.">
  <meta property="og:image" content="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1200 630'%3E%3Crect width='1200' height='630' fill='%23EFEDFE'/%3E%3Ccircle cx='930' cy='315' r='190' fill='%235B4CF5'/%3E%3Cpath d='M850 320l55 55 110-125' stroke='white' stroke-width='40' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ctext x='90' y='350' font-family='sans-serif' font-weight='800' font-size='110' fill='%231C1B19'%3EStarter%3C/text%3E%3C/svg%3E">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%235B4CF5'/%3E%3Cpath d='M20 34l8 8 16-18' stroke='white' stroke-width='6' fill='none' stroke-linecap='round'/%3E%3C/svg%3E">
  <style>
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; }
    pre { background: #f4f4f4; padding: .75rem; overflow: auto; }
    .err { color: #b00; }
  </style>
  <script src="/_platform/sdk.js"></script>
</head>
<body>
  <h1 id="hello">Hello</h1>
  <p>This page has been opened <strong id="count">…</strong> times.</p>

  <h2>API key</h2>
  <form id="keyform">
    <input id="key" type="password" placeholder="paste a test key" required>
    <button>Save key</button>
  </form>

  <h2>Proxy call</h2>
  <button id="call">Call httpbin through the proxy</button>
  <pre id="out"></pre>
  <p id="error" class="err"></p>

  <script>
    const $ = (id) => document.getElementById(id);
    const fail = (e) => { $("error").textContent = e.message + (e.hint ? " " + e.hint : ""); };

    (async () => {
      try {
        const me = await formelab.me();
        $("hello").textContent = "Hello, " + (me.name || me.email);
        const count = ((await formelab.kv.get("visits")) ?? 0) + 1;
        await formelab.kv.set("visits", count);
        $("count").textContent = count;
      } catch (e) { fail(e); }
    })();

    $("keyform").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      try {
        await formelab.secrets.set("demo_key", $("key").value, { hosts: ["httpbin.org"] });
        $("key").value = "";
        $("error").textContent = "Key saved.";
      } catch (e) { fail(e); }
    });

    $("call").addEventListener("click", async () => {
      try {
        const res = await formelab.secrets.proxy("demo_key", {
          url: "https://httpbin.org/anything?source=formelab",
          headers: { "X-Api-Key": "{{value}}" },
        });
        $("out").textContent = res.status + "\n" + JSON.stringify(res.json(), null, 2);
      } catch (e) { fail(e); }
    });
  </script>
</body>
</html>
```

## 7. Publishing

### With the MCP `publish` tool (preferred)

If the Formelab MCP server is connected (tools named `publish`, `list_sites`, …). This works in
Claude Code (deploy token), Claude chat and ChatGPT (custom connectors with sign-in).

1. `list_namespaces` to see where you can publish. If there are none, pick a short namespace
   name; publishing to a free namespace creates it.
2. `publish` with `html` (a complete document as a string) or `zip_base64`, plus `namespace` and
   `mount_path`. Optional: `title`, `spa`, `visibility`, `allowed_emails`, `data_writes`
   (`"everyone"` if viewers write to shared KV; the default `"editors"` otherwise). If the app saves shared
   data<!-- flag:connected_apps --> or uses Sheets or connectors<!-- /flag:connected_apps -->, include `formelab.json` (send `files` or a zip instead of
   `html`; see "Access rules").
3. Give the user the returned `url` (the app's own address, like `https://budget-7kq2.<APP_DOMAIN>/`).

**Changing an existing app: send only the changes.** Don't resend the whole app; for a large app
that takes minutes. Read the file with `read_file` (`namespace`, `mount_path`, `path`, default
`index.html`; large files come in pages, so pass the `offset` it gives you), then `publish` to the
same `namespace` and `mount_path` with:

- `edits`: `[{ "path": "index.html", "old_str": "...", "new_str": "..." }]`. Each `old_str` is
  copied exactly from the current file (spaces and line breaks included) and must occur exactly
  once; edits apply in order, and if one fails nothing is published. `path` defaults to `index.html`.
- `files`: `{ "app.js": "...whole new text..." }` to add or replace whole text files, `null` to
  delete one. Applied before `edits`.

Files you don't mention stay as they are, and the result lists the files that `changed`. Send the
whole app (`html` or `zip_base64`) only for a new app, or when most of it changes.

Publishing to an existing path replaces the app atomically; its KV data, secrets and sharing
settings (who can open and edit it, who can change its data) are kept. `visibility`,
`allowed_emails` and `data_writes` only apply when an app is first published; change them later
with `update_site`.
`update_site` changes settings without re-uploading; `delete_site` is permanent.

**Sharing publicly.** When the user wants anyone to be able to open the app (no Formelab account),
call `update_site` with `public_link: true` and give them the returned `site.publicUrl` (not the
plain `url`, which still asks for a sign-in). `public_link: "new"` replaces the link so the old one
stops working; `false` turns it off. Only do this when the user asks: anyone who gets the link can
open the app and read its shared data.

### With `scripts/publish.sh` and a deploy token

Create a token in the dashboard, then:

```bash
export FORMELAB_TOKEN=fl_...
export FORMELAB_DOMAIN=example.com
scripts/publish.sh --file app.html --namespace ramzy --path budget --title "Budget"
scripts/publish.sh --file site.zip --namespace ramzy --path docs --spa
scripts/publish.sh --dir dist --changed-only --namespace ramzy --path docs
```

`--dir` zips a folder for you. With `--changed-only`, the script compares the folder with the live
app and uploads only the files that differ (and removes the ones that are gone), so updating a
large app sends a few files instead of all of them.

The script calls `POST https://<DOMAIN>/_api/deploy/sites` (multipart: `file`, `namespace`,
`mount_path`, `title`, `spa`, `visibility`, `allowed_emails`; with `merge=true`, `file` is a zip of
only the changed files and `delete` lists paths to remove, one per line).
`GET /_api/deploy/sites/manifest?namespace=…&mount_path=…` lists the live files with their SHA-256
(`&format=sha256sum` for `sha256sum` lines). The JSON body also takes `edits` and `files`, as above.

## 8. Agent checklist

- [ ] One self-contained `index.html` unless the user needs more files.
- [ ] Has `<head>`; all asset URLs are relative; nothing points at `/_api/` or `/_platform/` except the SDK script tag<!-- flag:notifications --> (and a service worker's `importScripts("/_platform/push-sw.js")`)<!-- /flag:notifications -->.
- [ ] No API keys or passwords anywhere in the code. Secrets go through `secrets.set` (with `hosts`) + `secrets.proxy`.
- [ ] Data loads on page load or user action (no background jobs). Fast first paint from a cache where it helps.
- [ ] Every SDK call is wrapped in `try/catch`, and errors show `e.message` and `e.hint` to the user.
- [ ] KV keys are namespaced (`"vote:" + email`), values stay well under 64 KB. Each person's own
      data is in `formelab.kv.mine`; `data_writes: "everyone"` is set only if viewers must write shared KV.
<!-- flag:responses -->
- [ ] Form answers only the owner should see go through `formelab.responses.submit`, not KV. If people
      without a Formelab account must fill it in, `update_site` sets `public_link` and `guest_responses`.
<!-- /flag:responses -->
<!-- flag:notifications -->
- [ ] Notifications are turned on from a button (`formelab.notifications.subscribe()`), with the
      Add to Home Screen steps when `status().needsInstall` is true. Only the owner and editors send to others
      unless `formelab.json` gives a role `"notifications"`.
<!-- /flag:notifications -->
- [ ] Works on a phone (responsive layout, `<meta name="viewport">`), and as an installed app (every screen has a way back).
- [ ] **Has access rules if it saves shared data<!-- flag:connected_apps --> or uses Sheets or connectors<!-- /flag:connected_apps --> (required for new apps):** a `formelab.json` written after asking the person who should see and change each kind of record (see "Access rules")<!-- flag:connected_apps -->, with `sources` naming which roles use each spreadsheet and connector<!-- /flag:connected_apps -->. `manage_roles` only if they asked for in-app invites.
- [ ] **Has an icon (required):** a small SVG that fits the app, linked in `<head>` as `<link rel="icon" href="data:image/svg+xml,...">` (URL-encoded SVG), or as `<link rel="icon" href="icon.svg">` with `icon.svg` in the zip. Formelab shows it on the app's tile, and the `publish` tool refuses apps without one (`icon_required`).
- [ ] **Has a share illustration and description (recommended):** a 1200×630 SVG that shows what the app is, named by `<meta property="og:image">`, and a one-sentence `<meta name="description">`, for link previews in iMessage, Slack and the rest (see "Link previews"). No one's data in them: they're public.
- [ ] Apps are private by default (only the owner and editors). Add `allowed_emails` for the people who should open it; they see it under "My apps".
- [ ] Published with the right `namespace` and `mount_path`; the URL was shared with the user.
