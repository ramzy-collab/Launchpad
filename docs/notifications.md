# Push notifications

Formelab apps can send notifications to the phones and computers of the people who use them, even
while the app is closed. Formelab uses standard Web Push. There is no third-party notification
service, no account to sign up for, no keys to manage and nothing to deploy per app.

The feature is behind the **Push notifications** feature flag (admin panel, **Features**). Like
Responses, it follows the app's owner: an app has notifications when its owner does.

- SDK reference for app builders: the build guide's `formelab.notifications` section (`src/guide.md`).
- Code: `src/push.ts` (server), `src/push-sw.js` (service worker), `src/sdk-notifications.js`
  (browser code, loaded on first use by `src/sdk.js`), migration `migrations/0032_push.sql`.
- Tests: `test/notifications.test.ts`. Browser test plan: `docs/test-plans/2026-12-03-push-notifications.md`.

## How it works

```
 Phone or computer                       Formelab Worker                     Push service
 ─────────────────                       ───────────────                     ────────────
 1. formelab.notifications.subscribe()
    asks permission (during the tap),
    registers /_platform/sw.js,
    pushManager.subscribe(publicKey) ──────────────────────────────────────▶ (Apple, Google,
                                                                              Mozilla, Microsoft)
    POST /_api/notifications/subscriptions ─▶ saves endpoint + keys
                                              for (app, person, device)

 2. Someone sends: formelab.notifications.send(), the management API, or the send_notification MCP tool
                                          checks who may send to whom,
                                          skips people who can't open the app
                                          or turned notifications off,
                                          encrypts per device (RFC 8291),
                                          signs with VAPID (RFC 8292) ───────▶ POST endpoint
 3. Push service wakes the device ◀───────────────────────────────────────────
    service worker: "push" → showNotification
 4. Tap → "notificationclick" → focus the open app or open the notification's page
```

- **Keys.** One VAPID key pair per environment (production, staging, dev), made the first time
  it's needed and stored in `platform_keys`. The private key is encrypted with `SECRETS_KEK`
  (AES-256-GCM, like saved keys) and only read inside the Worker. Browsers only ever get the
  public key. Apps need no setup of their own.
- **Devices.** Each subscription is a row in `push_subscriptions`, tied to the app (its own
  origin), the signed-in person and the device. A person may have up to 10 devices per app;
  a new one replaces their oldest. The same browser subscribing again updates its row.
- **Delivery.** Sent straight from the Worker to each browser's push service with
  [`@block65/webcrypto-web-push`](https://github.com/block65/webcrypto-web-push), which uses Web
  Crypto and works on Cloudflare Workers. (The `web-push` package needs Node's `https` and ECDH
  APIs.) Every payload is padded to the same size. Default time to live is 24 hours, urgency `high`.
- **Errors.** `404` or `410` from the push service means the device is gone (the person
  unsubscribed, turned notifications off or removed the app): the row is deleted. `429` and `5xx`
  are retried once, after up to 2 seconds. A device that fails 5 times in a row is dropped.
- **Service worker.** `/_platform/sw.js` is served on every app's host with
  `Service-Worker-Allowed: /`, so it can control the whole app. It has no `fetch` handler: pages
  load exactly as before, online and offline. Apps that already have a worker add
  `importScripts("/_platform/push-sw.js")` to it; Formelab never replaces an app's own worker.

## Enabling notifications in an app

1. Make sure the app loads the SDK: `<script src="/_platform/sdk.js"></script>`.
2. Add a button that calls `formelab.notifications.subscribe()` (it must run from a tap or click).
3. Send with `formelab.notifications.send()`, from the app or from outside it.
4. If the app registers its own service worker at its root, add
   `importScripts("/_platform/push-sw.js");` as the first line of that worker.

That's all. Publishing a new version doesn't affect existing subscriptions.

## SDK

Every call returns a promise. Errors have `code`, `message` and `hint`, like the rest of the SDK.

| Call | What it does |
| --- | --- |
| `supported()` | `true` when this browser can get notifications from this app now. |
| `status()` | `{ supported, available, signedIn, needsInstall, permission, subscribed }`. `needsInstall` is true on iPhone and iPad in Safari, before the app is on the Home Screen. |
| `permission()` | `"default"`, `"granted"`, `"denied"` or `"unsupported"`. |
| `requestPermission()` | Asks the browser. Call from a tap. |
| `subscribe()` | Asks permission if needed, registers the worker, subscribes and saves the device. Call from a tap. |
| `unsubscribe()` | Removes this device only. |
| `subscribed()` | Whether this device is subscribed. |
| `send({ to, title, body, url, icon, tag, topic, ttl, urgency })` | Sends. Resolves to `{ people, sent, failed, removed }`. |
| `devices.list()`, `devices.remove(id)` | The signed-in person's devices in this app. |
| `preferences.get()`, `preferences.set({ muted, topicsOff })` | The signed-in person's settings in this app. |
| `onMessage(fn)` | Calls `fn({ title, body, url, topic, tag })` when a notification arrives while the app is open. |

`send()` options:

- `to`: an email or a list of up to 50. Default: the sender.
- `title` (required, up to 120 characters), `body` (up to 1,000).
- `url`: the page to open on a tap, a path in the app like `"/leads/123"`. Links to other sites are refused.
- `icon`: a path in the app. By default, the app's icon when it's a PNG.
- `tag`: a notification with the same tag replaces the previous one on the device.
- `topic`: a short name like `"leads"`, so people can turn some kinds off (`preferences.set({ topicsOff: ["leads"] })`).
- `ttl`: seconds the push service keeps it for an offline device (0 to 604800, default 86400).
- `urgency`: `"low"`, `"normal"` or `"high"` (default).

Error codes from `subscribe()`: `install_required` (iPhone or iPad, not on the Home Screen),
`unsupported`, `permission_denied`, `sign_in_required` (public-link guest), `not_available`
(feature off), `worker_conflict` (the app's own worker doesn't import Formelab's), `subscribe_failed` (the
browser couldn't reach its push service, as in Chrome's incognito windows).
From `send()`: `not_allowed`, `rate_limited`, `bad_request`, `not_available`.

### Sending from outside the app

```sh
curl -X POST "https://formelab.ai/_api/deploy/sites/$SITE_ID/notifications" \
  -H "Authorization: Bearer $FORMELAB_DEPLOY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"to": "ada@example.com", "title": "New lead", "body": "Sam Lee wants a quote.", "url": "/leads/123"}'
```

The token's owner must be the app's owner or an editor. The site id is in `list_sites` or the app's
settings URL (`/apps/<id>`). In Claude or another AI tool connected to Formelab, ask it to send a
notification: it uses the `send_notification` tool.

## Example: a CRM that notifies a salesperson about a new lead

`formelab.json`: salespeople see leads; `notifications` lets them notify each other (the owner and
editors can always notify anyone).

```json
{
  "default_role": "rep",
  "records": {
    "leads": { "prefix": "lead:", "read": { "rep": "all" }, "write": { "rep": "all" } }
  },
  "sources": { "connectors": { "notifications": { "rep": "all" } } }
}
```

`index.html`:

```html
<button id="notify">Notify me about new leads</button>
<p id="tip" hidden>On iPhone: tap Share, then Add to Home Screen, and open the app from its icon.</p>
<form id="new-lead">
  <input name="name" placeholder="Name" required>
  <input name="assignee" type="email" placeholder="Assign to (email)" required>
  <button>Add lead</button>
</form>
<script src="/_platform/sdk.js"></script>
<script>
  const n = formelab.notifications;

  n.status().then((s) => {
    document.getElementById("tip").hidden = !s.needsInstall;
    document.getElementById("notify").hidden = s.subscribed || !(s.supported || s.needsInstall);
  });

  document.getElementById("notify").onclick = async () => {
    try {
      await n.subscribe(); // from the tap: asks permission, saves this device
      alert("You'll get a notification for each new lead.");
    } catch (e) {
      alert(e.message + (e.hint ? "\n" + e.hint : ""));
    }
  };

  document.getElementById("new-lead").onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const id = crypto.randomUUID();
    await formelab.kv.set("lead:" + id, { name: f.get("name"), assignee: f.get("assignee"), at: Date.now() });
    await n.send({
      to: f.get("assignee"),
      title: "New lead",
      body: f.get("name") + " just came in.",
      url: "/?lead=" + id,
      topic: "leads",
      tag: "lead-" + id,
    });
  };

  // A notification arriving while the app is open: refresh the list.
  n.onMessage(() => loadLeads());
</script>
```

Leads arriving from a website form or another system can notify through the management API
(curl example above) from a webhook handler the owner runs, or from Formelab responses read by a
script.

## iPhone and iPad

- **iOS and iPadOS 16.4 or later.** Earlier versions have no web push.
- **The app must be on the Home Screen.** In Safari, open the app, tap **Share**, then **Add to
  Home Screen**, then open it from the new icon. Safari tabs don't support web push on iPhone.
  `status().needsInstall` tells the app to show these steps.
- **Permission is asked from a tap**, and iOS asks only once. If someone taps **Don't Allow**, they
  turn it back on in **Settings → Notifications → (the app's name)**.
- **Each Home Screen app is separate.** Removing the app from the Home Screen removes its
  subscription; the next send finds it gone and deletes the row.
- **Focus modes and Notification Summary** apply as for any app. Low Power Mode can delay delivery.
- The notification shows the app's Home Screen icon; the `icon` option is ignored on iOS.
- Every push must show a notification (Formelab's worker always does), or iOS stops delivering.

## Browser support

| Platform | Works | Notes |
| --- | --- | --- |
| iPhone, iPad (iOS 16.4+) | Home Screen app only | Not in Safari tabs, nor in other browsers' tabs. |
| Android: Chrome, Edge, Firefox, Samsung Internet | Yes, in the browser or installed | Delivery while closed depends on the phone's battery settings. |
| Mac: Safari 16+, Chrome, Edge, Firefox | Yes | macOS asks per browser in System Settings → Notifications. |
| Windows, Linux, ChromeOS: Chrome, Edge, Firefox | Yes | The browser usually has to be running (in the background) to receive. |
| In-app browsers (Instagram, Facebook, Gmail) | No | `status().supported` is false. |
| Private or incognito windows | Usually no | |

## Security and privacy

- **Who can send.** Only the app's owner and editors can notify other people, unless the app's
  `formelab.json` gives a role `"notifications"`. Everyone else can notify only themselves. The
  server decides; the SDK's `to` is never trusted on its own.
- **Who receives.** Every recipient must be able to open the app at the moment of sending, checked
  the same way as opening the app (`appAccess`). People removed from an app stop getting its
  notifications at once, even before their subscription is cleaned up.
- **App boundaries.** Each app is its own origin, so its subscriptions are its own. A subscription
  can't be moved to another app, and the runtime API only ever acts on the app whose host it was
  called on. Public-link guests can't subscribe or send.
- **Endpoints.** Only endpoints on known push services (Apple, Google, Mozilla, Microsoft) are
  accepted, so Formelab never sends requests to an address someone made up.
- **Keys.** The VAPID private key never leaves the Worker and is stored encrypted. Payloads are
  end-to-end encrypted to each device: push services can't read them.
- **What's stored.** Per device: the push endpoint and its public keys, a short label like
  "iPhone · Home Screen app", and when it was added and last reached. No device identifiers or
  locations. Rows are deleted when the person unsubscribes, the device is gone, the app is
  deleted, or the person's account is deleted.
- **Abuse limits.** 30 sends a minute per person per app, 2,000 sends a day per app, 50 recipients
  per send, 20 subscribe calls a minute per person per app, 10 devices per person per app.
- **Activity.** Each send appears in the app's Activity: who sent it, to how many people, and how
  many devices it reached. Titles and bodies aren't logged.
- **Don't put secrets in notifications.** They show on lock screens.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `subscribe_failed` | A private or incognito window (Chrome has no push there), an in-app browser, or no connection. |
| `install_required` on iPhone | Open the app from its Home Screen icon, not Safari. |
| No permission prompt | It must come from a tap. On iPhone, only from the Home Screen app. If it was denied, re-enable in the phone's or browser's settings. |
| `worker_conflict` | The app registers its own worker at its root. Add `importScripts("/_platform/push-sw.js");` as its first line, publish, reload. |
| `send()` gives `sent: 0, people: 0` | The recipient hasn't subscribed in this app, can't open the app, muted it, or turned the topic off. Check `devices.list()` as them. |
| `not_allowed` | The sender isn't the owner or an editor, and the rules don't give their role `"notifications"`. |
| `not_available` | The Push notifications feature is off for the app's owner. |
| `failed` > 0 | The push service didn't accept it this time; it will be tried again on the next send. A device failing 5 times in a row is dropped. |
| Arrives late on Android | Battery optimization for the browser. |
| Nothing on a computer | The browser must be running, and the operating system must allow its notifications. |
| Tapping opens the wrong page | `url` must be a path in the app. Check it opens when typed after the app's address. |

## Validating real background delivery

Automated tests cover subscribing, encryption (the test decrypts each push with the browser's
key), VAPID signing, permissions and clean-up against a simulated push service. Background delivery to
a closed app was confirmed on a physical iPhone on 2026-12-03, on staging and production. Repeat
that check after changes to the service worker or delivery: see the test plan's section
"Closed-app delivery on iPhone" and the Push Lab instructions in `docs/examples/push-lab/`.
