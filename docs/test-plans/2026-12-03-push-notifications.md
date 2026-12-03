# Push notifications: test plan

Hands-on browser test plan for push notifications in Formelab apps (`formelab.notifications`), written to hand to Claude Cowork. Apps turn notifications on per device and send them to the people who use them, even while the app is closed. Developer docs: `docs/notifications.md`.

Section 6, **Closed-app delivery on iPhone**, needs a person holding a physical iPhone: Cowork prepares and sends, the person confirms what the phone shows. Background push isn't working until `CD-01` to `CD-06` pass on a real iPhone.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `SU-04`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the device and screen size, and a screenshot.
- Only use the test accounts and the test apps below. Never send notifications from, or change, an app outside the test space.
- After any action that saves (turning notifications on or off, muting, removing a device), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. On an iPhone, use Safari's Web Inspector from a Mac when you can.
- Push Lab's **Log** box shows each SDK result and error code. Copy its lines into failures.
- If a case can't be run (no iPhone, feature off, no second account), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy (or whoever hands this off) prepares these before Cowork starts.

> **Where to test:** deploy the branch to staging (`npx wrangler deploy --env staging`, then `npm run db:migrate:remote -- --env staging`), or production only after review, with the feature limited as below. Web push needs HTTPS and real push services, so `wrangler dev` on localhost only covers the cases marked *(local ok)*. Don't send notifications to people outside the test accounts.

### Accounts

| Name | Role | Notes |
|---|---|---|
| **Owner** | Owns every test app | Signed in on the iPhone and on a computer |
| **Editor** | Editor on CRM push | Has a Formelab account |
| **Rep** | Shared with CRM push; role `rep` (from `default_role`) | `formelab.json` gives `rep` notifications |
| **Viewer** | Shared with CRM push; role `viewer` set on the app's People list | No notifications grant |
| **Stranger** | No access to the test apps | Has a Formelab account |
| **Guest** | Not signed in, opens CRM push through its public link | A private window |

### Feature flags (admin panel, Features)

- `notifications`: **Admins only**, or **Off** with Owner added by name, so only test accounts have it. Turn it **Off** for case `FL-01`, then back.

### Test apps (space `qa`, or the real Push Lab for section 6)

| App | How to set it up | Used for |
|---|---|---|
| **Push Lab** | `ramzy/push-lab`, republished from `docs/examples/push-lab/` (both files) after this change is deployed | Its own service worker, iPhone tests |
| **CRM push** | Publish the CRM example in `docs/notifications.md` (its `index.html` and `formelab.json`, plus an icon) as `qa/crm-push`. Editor as editor; share with Rep and Viewer; give Viewer the role `viewer` (add a `viewer` read rule if needed); public link on | Permissions, Formelab's own worker |
| **Plain app** | Any app in `qa` without the SDK's notifications code | Regression |

### Devices

- A physical **iPhone** on iOS 16.4 or later (iOS 18 preferred), with Push Lab added to the Home Screen.
- A **computer** with Chrome and Safari (Mac) or Edge (Windows).
- An **Android** phone with Chrome, if available (otherwise mark `MD-03` Blocked).
- **Firefox** on a computer.

## 3. Feature switch

| ID | Steps | Expected |
|---|---|---|
| `FL-01` | With `notifications` off for Owner, open Push Lab on the computer. | "Notifications supported" reads No; **Turn on notifications** is disabled. Tapping **Send me a notification** logs "Push notifications aren't available on Formelab yet. [not_available]". No console errors. *(local ok)* |
| `FL-02` | Turn `notifications` back on for Owner, reload Push Lab. | "Notifications supported" reads Yes in Chrome on a computer. |
| `FL-03` | Ask Claude (connected to Formelab as Owner) which tools it has. | `send_notification` is listed while the flag is on for Owner, and absent for an account without it. |

## 4. Turning notifications on

Signed in as Owner, on the computer in Chrome, unless the case says otherwise.

| ID | Steps | Expected |
|---|---|---|
| `SU-01` | Open Push Lab. Look at "This device". | Rows for Opened from Home Screen, Notifications supported (Yes), Permission (`default`), Turned on here (No). **Turn on notifications** shows. |
| `SU-02` | Tap **Turn on notifications**. | The browser asks for permission. Allow. Log: "Notifications on for Mac · Chrome." (or your OS). The button changes to **Turn off on this device**. My devices lists the device. |
| `SU-03` | Reload. | Still on; the device is still listed once. |
| `SU-04` | Tap the button again after reloading (DevTools console: `formelab.notifications.subscribe()`). | No second device row; the same device is refreshed. |
| `SU-05` | In a new profile, tap **Turn on notifications** and choose **Block**. | Log shows "Notifications are blocked for this app." with the hint about settings, `[permission_denied]`. No device is added. |
| `SU-06` | Open CRM push (no service worker of its own) and tap **Notify me about new leads**. | Permission is asked, then the alert says notifications are on. DevTools → Application → Service workers shows `/_platform/sw.js` with scope `/`. |
| `SU-07` | On CRM push, check that pages still load as before, then go offline (DevTools) and reload. | The app behaves exactly as before the change offline (the browser's own offline page). Formelab's worker doesn't cache or intercept pages. |
| `SU-08` | DevTools → Application → Service workers on Push Lab. | Push Lab's own `/sw.js` is the worker, not `/_platform/sw.js`; it wasn't replaced. |

## 5. Sending

| ID | Steps | Expected |
|---|---|---|
| `SD-01` | On Push Lab (computer, notifications on), tap **Send me a notification** with the page open. | A system notification "Push Lab", "Sent at <time>. Tap to open Push Lab." The Log shows "Arrived while open: …" and "Sent: reached 1 device(s)." |
| `SD-02` | Click the notification. | Push Lab comes to the front with the banner "Opened from a notification sent at <time>." The address bar returns to `/`. |
| `SD-03` | Send three times quickly. | Only one notification stays on screen at a time (same tag); each replaces the last and alerts again. |
| `SD-04` | As Owner on CRM push, add a lead assigned to Rep (after Rep turned notifications on, `AU-01`). | Rep's device shows "New lead", "<name> just came in." Clicking opens CRM push at `/?lead=<id>`. |
| `SD-05` | In the console on CRM push, as Owner: `formelab.notifications.send({ to: "<Rep>", title: "Hi", url: "https://example.com" })`. | Fails with `bad_request`: the url must be in this app. Nothing is sent. |
| `SD-06` | `formelab.notifications.send({ to: "<Rep>" })` (no title). | Fails with `bad_request`, "title is required." |
| `SD-07` | Send 31 notifications within a minute from the console as Owner. | The 31st fails with `rate_limited` and a hint to wait. A minute later sending works again. |
| `SD-08` | Open CRM push's settings in Formelab → Activity. | Lines like "Sent a notification to 1 person (reached 1 device)". No titles or bodies appear. |
| `SD-09` | With a deploy token for Owner: `curl -X POST https://<domain>/_api/deploy/sites/<CRM push id>/notifications -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"to":"<Rep>","title":"From the API","url":"/"}'`. | `{"people":1,"sent":1,…}`; Rep's device shows it. Activity says "through the API". |
| `SD-10` | Ask Claude (as Owner): "Send a notification to <Rep> in qa/crm-push saying the test passed." | Claude uses `send_notification`; Rep's device shows it. Activity says "through an AI tool". |

## 6. Closed-app delivery on iPhone

A person holds the iPhone. Cowork sends from the computer and records what the person reports. Push Lab is on the iPhone's Home Screen and signed in as Owner.

| ID | Steps | Expected |
|---|---|---|
| `CD-01` | On the iPhone, open Push Lab **in Safari** (not from the Home Screen). | "Notifications supported" reads "After Add to Home Screen". The note "On iPhone and iPad: tap Share, then Add to Home Screen…" shows. Tapping **Turn on notifications** logs `[install_required]`. |
| `CD-02` | Open Push Lab **from its Home Screen icon**. Tap **Turn on notifications**, then **Allow**. | Log: "Notifications on for iPhone · Home Screen app." My devices lists it. |
| `CD-03` | Swipe Push Lab away in the app switcher (fully closed). Lock the phone. On the computer, open Push Lab as Owner and tap **Send me a notification**. | Within about 30 seconds the iPhone shows a notification with Push Lab's icon, "Push Lab", "Sent at <time>…", on the lock screen. The computer's log says it reached the iPhone (2 devices if the computer is on too). |
| `CD-04` | Tap the notification on the iPhone (unlock if asked). | Push Lab opens from the Home Screen app (not Safari), with the banner "Opened from a notification sent at <time>." |
| `CD-05` | Put Push Lab in the background (go to the Home Screen without closing it). Send again from the computer. Tap the notification. | It arrives; tapping brings the existing Push Lab window forward with the banner. |
| `CD-06` | Close Push Lab, then ask Claude to send a notification to Owner in `ramzy/push-lab`. | It arrives on the closed iPhone app. |
| `CD-07` | Turn on Focus (Do Not Disturb), send, then turn Focus off. | Held per iOS Focus rules and shown in Notification Center afterwards; nothing is lost. |
| `CD-08` | In iPhone Settings → Notifications → Push Lab, turn **Allow Notifications** off. Send from the computer twice. | No notification. The first or second send reports "removed 1 gone" (or "failed"), and the iPhone drops off My devices. Turning it back on and tapping **Turn on notifications** again restores it. |

## 7. Several devices, turning off, and gone devices

| ID | Steps | Expected |
|---|---|---|
| `MD-01` | With notifications on for Owner on the iPhone, the computer's Chrome and Safari (or Edge), send once. | Every device shows it. "Sent: reached 3 device(s)." My devices lists each with a plain name like "Mac · Safari". |
| `MD-02` | On the computer, tap **Remove** next to the iPhone. Send. | The iPhone gets nothing; the other devices do. Reload: the iPhone stays removed. |
| `MD-03` | Turn on notifications in Chrome on Android, close Chrome, send. | Arrives on Android while Chrome is closed (allow battery settings). Tapping opens Push Lab in Chrome or the installed app. |
| `MD-04` | Firefox on the computer: turn on, send, click. | Arrives and opens Push Lab. |
| `UN-01` | On the computer in Chrome, tap **Turn off on this device**. | Log "Notifications off on this device." Turned on here: No. The device leaves My devices. A send no longer reaches it; the others still get it. |
| `UN-02` | Reload. | Still off. |
| `UN-03` | In Chrome site settings for Push Lab, reset notification permission, then send from another device. | The next send reports the Chrome device removed ("removed 1 gone"), and it disappears from My devices. |
| `UN-04` | Clear site data for Push Lab in Chrome, reopen, send from another device. | Same as `UN-03`: the old device is removed by the first send, with no error. |

## 8. Who can send and receive

On CRM push.

| ID | Steps | Expected |
|---|---|---|
| `AU-01` | As Rep, open CRM push and turn notifications on. | Works, like `SU-06`. |
| `AU-02` | As Viewer, in the console: `formelab.notifications.send({ to: "<Owner>", title: "x" })`. | Fails with `not_allowed`: "You can only send notifications to yourself in this app." Owner gets nothing. |
| `AU-03` | As Viewer: `formelab.notifications.send({ title: "Me" })`. | Works: only Viewer's own devices get it. |
| `AU-04` | As Rep (role `rep`, granted `notifications`): send to Owner. | Works. |
| `AU-05` | As Editor, send to Rep from the console. | Works without any grant. |
| `AU-06` | As Owner, send to Stranger (who turned notifications on in another app). | `{"people":0,"sent":0,…}`. Stranger gets nothing. |
| `AU-07` | Remove Rep from CRM push's share list, then as Owner send to Rep. | Rep's devices get nothing (`sent: 0`), even though the subscription still exists. Re-share Rep afterwards. |
| `AU-08` | As Guest (public link, private window): run `formelab.notifications.status()`, then `subscribe()` from a click. | status says `signedIn: false`; subscribe fails with `sign_in_required`. |
| `AU-09` | As Stranger, `curl` the management API (`SD-09`) with Stranger's deploy token. | 404 (the app isn't revealed). Nothing is sent. |
| `AU-10` | In the console on Push Lab, POST a fake subscription: `fetch("/_api/notifications/subscriptions", { method: "POST", headers: { "x-formelab-mount": "/", "content-type": "application/json" }, body: JSON.stringify({ endpoint: "https://example.com/x", keys: { p256dh: "x", auth: "y" } }) })`. | 400 `bad_subscription`. *(local ok)* |

## 9. Preferences

| ID | Steps | Expected |
|---|---|---|
| `PR-01` | On Push Lab, tick **Mute Push Lab on all my devices**. Reload. Send. | Still ticked after reload. Nothing arrives anywhere; the log says reached 0. |
| `PR-02` | Untick it. Send. | Arrives again. |
| `PR-03` | As Rep on CRM push: `formelab.notifications.preferences.set({ topicsOff: ["leads"] })`. Owner adds a lead for Rep. Then send to Rep without a topic. | The lead notification (topic `leads`) doesn't arrive; the one without a topic does. |

## 10. Unsupported browsers

| ID | Steps | Expected |
|---|---|---|
| `UB-01` | Open Push Lab inside an in-app browser (paste its link in Instagram, Gmail or Slack on a phone and open it there). | "Notifications supported" reads No (or "After Add to Home Screen" on iPhone); turning on fails with a clear message and code. Nothing crashes. |
| `UB-02` | Open Push Lab in a private or incognito window in Safari or Firefox. | Either works, or fails with `subscribe_failed`, `unsupported` or `permission_denied` and a hint (Chrome incognito: `subscribe_failed`). No console errors from Formelab. |
| `UB-03` | On an iPhone below iOS 16.4, if one is available. | Supported: No, with no errors. Otherwise mark Blocked. |

## 11. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `AX-01` | Push Lab at 375px wide (DevTools phone mode) and on the iPhone. | No sideways scrolling; buttons are full width and easy to tap; device rows wrap without overlapping their Remove buttons. |
| `AX-02` | Use only the keyboard on Push Lab: Tab through every control and press Enter or Space. | Every button and the mute checkbox can be reached and used, with a visible focus ring. |
| `AX-03` | With VoiceOver (Mac or iPhone) or NVDA, turn notifications on and send. | Each section is announced with its heading; Remove buttons say which device ("Remove iPhone · Home Screen app"); new Log lines are read out. |
| `AX-04` | Switch the device to dark mode, then light mode. | Push Lab follows; text stays readable in both. The system notification follows the operating system's own theme. |
| `AX-05` | Read the error messages shown in Push Lab's log for `SU-05`, `CD-01`, `AU-02`. | Plain language, no em dashes, each with a hint saying what to do. |

## 12. Apps with their own service worker

| ID | Steps | Expected |
|---|---|---|
| `SW-01` | Publish a copy of Push Lab as `qa/own-worker` whose `sw.js` is its **old** version (no `importScripts`). Open it and tap **Turn on notifications**. | Fails with `worker_conflict`, and the hint says to add `importScripts("/_platform/push-sw.js");` as the worker's first line. The app's own worker is still registered. |
| `SW-02` | Add the line, publish, reload twice, turn on and send. | Works. Each push shows exactly one notification (not two). |

## 13. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Open Plain app and an app that uses `formelab.kv`, `formelab.responses` and `formelab.app.install()`. | Everything works as before. DevTools → Network shows `/_platform/notifications.js` is **not** downloaded by apps that don't use notifications. |
| `RG-02` | Install CRM push and Push Lab to the computer (Chrome **Install**) and on the iPhone. | The install dialog and Home Screen icon work as before; the app opens standalone. |
| `RG-03` | Formelab's own web app (`app.<domain>`): install it, go offline, reload. | Its offline page still shows (its own `/sw.js` is unchanged). |
| `RG-04` | Delete `qa/own-worker` from its settings page. | Deleted without errors; its devices are gone with it. |
| `RG-05` | In the admin panel, delete a test account that had notifications on (use a throwaway account). | Deleted without errors; sends to it reach nothing. |
| `RG-06` | Admin panel → Features. | The "Push notifications" feature shows with its description; switching states saves. |
| `RG-07` | Read the build guide as Owner (`/_platform/guide.md` on an app) with the flag on, then as an account without it. | The `formelab.notifications` section shows only with the flag on. |

## 14. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Devices and browsers covered: …
  Closed-app delivery on a physical iPhone (CD-03): verified | not verified

Failure
  Case: CD-03
  Where: iPhone 15, iOS 18.2, Push Lab from the Home Screen, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Push Lab log: copied lines
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: MD-03
  Missing: no Android phone
```

Severity guide: **blocker** stops notifications arriving on a supported device, sends them to someone who shouldn't get them, or breaks an existing app. **Major** is a wrong result with a workaround (for example, the tap opens the wrong page). **Minor** is a small wrong behavior. **Cosmetic** is looks only.
