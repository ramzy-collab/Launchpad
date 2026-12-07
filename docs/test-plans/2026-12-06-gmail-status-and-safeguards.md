# Gmail status and safeguards: test plan

Hands-on browser test plan for three fixes from the AXCRM platform investigation
(`docs/specs/2026-12-05-axcrm-platform-investigation.md`, backlog B-1 to B-4), written to hand to
Claude Cowork:

1. **Gmail status for AI tools and the app page.** The Formelab connector's `whoami` now lists each
   connected Gmail mailbox and, per app, whether new email reaches its automations (`working`) or
   why not (`problem`). An app's Connected apps tab has a Gmail row.
2. **Records under `gmail:` are made only by automations.** An app's own code (`formelab.kv.set`) can
   change or delete a `gmail:` record, but creating a new one fails with `gmail_key_reserved`.
3. **The owner hears when an automation stops.** A record the app has no room for fails the run at
   once (no retries), and the owner gets an email and an Activity line. An automation that pauses
   itself after 10 failed runs also emails the owner. At most one email a day per app and reason.

Real sending stays off (`gmail_live_send` off) for this whole plan.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `WS-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, the test mailboxes and the test apps below. Never connect a real customer mailbox, and only send test emails from the Lead sender mailbox to Owner's mailbox.
- After any action that saves (giving an app a mailbox, approving automations, pausing, publishing), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on.
- Background work runs once a minute. After sending a test email, wait up to 2 minutes, then reload.
- Never paste a password, token, code or client secret into notes or chat.
- If a case can't be run (no second account, feature off, no AI tool), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after deploying the PR branch with `npx wrangler deploy --env staging`. No migration is needed. Gmail can't be tested with `wrangler dev`: Google only sends people back to the staging address. Don't test on production data.

### Accounts

| Name | Role | Notes |
|---|---|---|
| **Owner** | A joinax.com person, admin on staging | Owns the test apps; has a joinax.com Gmail mailbox connected on staging |
| **Editor** | Editor on Lead inbox | A Formelab staging account |
| **Outsider** | A Formelab staging account without the Gmail feature | For "Gmail left out" |
| **Lead sender** | Any mailbox not connected to Formelab | Sends test lead emails |

### Feature flags (admin panel, Features)

- `gmail`: **Off**, with Owner and Editor added by name (not Outsider).
- `gmail_live_send`: **Off**.
- `connected_apps`: on for Owner and Editor (by name or for everyone).

### Test apps (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Lead inbox** | The app from the Gmail automations test plan (`qa/lead-inbox`), given Owner's mailbox with read and background on, automations approved. Editor added as an editor | Status, Connected apps tab |
| **No mailbox app** | Publish to `qa/no-mailbox` with the same `formelab.json` as Lead inbox, and don't give it a mailbox | "No mailbox" row |
| **Plain app** | Any app in `qa` without automations | Regression |
| **Full inbox** | Publish to `qa/full-inbox` with Lead inbox's `formelab.json`, plus a **Fill** button that runs `for (let i = 0; i < 1000; i++) await formelab.kv.set("fill:" + i, 1)`. Give it Owner's mailbox (read and background), approve its automations, and press **Fill** once (it takes a minute or two) | Save failure, auto-pause |
| **Key test** | Publish to `qa/key-test` with `{"everyone": "all"}` as `formelab.json`, and an `index.html` with a **Create** button running `formelab.kv.set("gmail:lead:forged", {name: "x"})` and an **Update** button running `formelab.kv.set("gmail:lead:seeded", {name: "y", stage: "contacted"})`, each showing the result or error on the page | `gmail:` keys |

For Key test, Ramzy also seeds one record made by an automation: give Key test the mailbox, publish
it once with Lead inbox's automations but with `"save": {"key": "gmail:lead:seeded", ...}`, send one
test lead, then publish it back to `{"everyone": "all"}`. Or mark `GK-03` Blocked.

A test lead email: from Lead sender to Owner's mailbox, subject `QA lead 1` (a new number each time), body `Name: Grace Hopper`.

## 3. Gmail status in whoami

Use Claude (or another AI tool) connected to the Formelab staging connector.

| ID | Steps | Expected |
|---|---|---|
| `WS-01` | As Owner, ask Claude to run `whoami` and show the raw result. | It has `gmail.mailboxes` with Owner's mailbox: `account`, `status: "active"`, `canSend`, `lastPollAt` (a recent time), `healthy: true`, `problem: null`, and `apps` listing Lead inbox (`qa/lead-inbox`) with `read: true`, `background: true`, `automationsApproved: true`, `working: true`, `problem: null`. `connectedApps.gmail` is `true`. |
| `WS-02` | Read the same result looking for secrets. | No token, no `scopes`, no history id, no message ids, no subjects or email text, no app ids (`s_…`). |
| `WS-03` | On the Gmail page, turn off **Background** for Lead inbox. Run `whoami` again. | Lead inbox shows `working: false`, `problem: "not_in_background"`. Turn Background back on afterwards and confirm `working: true` again within 2 minutes. |
| `WS-04` | As Editor, publish Lead inbox with one automation renamed (for example `new_lead` to `new_lead2`). As Owner, run `whoami`. | Lead inbox shows `automationsApproved: false`, `working: false`, `problem: "automations_changed"`. Approve them on the Gmail page, run `whoami`: `working: true`. |
| `WS-05` | As Outsider, run `whoami`. | No `gmail` block and no `connectedApps.gmail`. Everything else looks as before. |
| `WS-06` | As Owner, ask Claude: "Is Gmail working for Lead inbox?" | Claude answers from `whoami` (working, last checked) without guessing or calling other tools first. |

## 4. The Gmail row on an app's Connected apps tab

| ID | Steps | Expected |
|---|---|---|
| `CT-01` | As Owner, open Lead inbox's settings, Connected apps tab. | A **Gmail** row with the Gmail logo and a green **Working** chip, the line "Runs the app's automations on new email in your mailboxes, with nobody in the app.", and Owner's mailbox: "New email reaches this app's automations. Last checked …". An **Open** link goes to the Gmail page. The tab's count includes Gmail. |
| `CT-02` | Open No mailbox app's Connected apps tab. | Gmail row with a **No mailbox** chip and "This app has automations for new email, but no mailbox is connected to it, so they don't run. Give it one on Gmail." The link opens the Gmail page. |
| `CT-03` | Turn off **Background** for Lead inbox on the Gmail page, reload Lead inbox's tab. | Chip reads **Needs attention**; the mailbox line says "The app can't use this mailbox in the background, so its automations don't run. Fix it on Gmail." Turn Background back on afterwards. |
| `CT-04` | As Editor, open Lead inbox's Connected apps tab. | Same Gmail row, saying "Owner's mailboxes" by their email, no **Open** link, and any fix line says "Ask <Owner's email> to fix it." |
| `CT-05` | Open Plain app's Connected apps tab. | No Gmail row. |
| `CT-06` | Turn the `gmail` flag off for Owner (remove them by name), reload Lead inbox's tab. Then add them back. | No Gmail row while off; it returns when on. |

## 5. Records under gmail: are made only by automations

| ID | Steps | Expected |
|---|---|---|
| `GK-01` | Open Key test as Owner and press **Create**. | It fails with code `gmail_key_reserved` and the message "Only Gmail automations can create records starting "gmail:"." |
| `GK-02` | Ask Claude (Formelab connector) to list Key test's data. | No `gmail:lead:forged` key exists (and no `gmail:` keys are listed at all). |
| `GK-03` | Press **Update** (it changes the seeded `gmail:lead:seeded` record). | It works. Reload: the app shows `stage: "contacted"` on the seeded record. |
| `GK-04` | In Key test, save an ordinary key (for example from the console: `await formelab.kv.set("lead:1", {stage: "new"})`). | Works as before. |
| `GK-05` | Send a new test lead to Lead inbox. | The automation still creates its `gmail:lead:` record (it shows in the app within 2 minutes). |

## 6. The owner hears when an automation stops

| ID | Steps | Expected |
|---|---|---|
| `AL-01` | With Full inbox filled (1,000 keys), send one test lead. Wait 2 minutes and open the Gmail page's runs. | The run for Full inbox is failed (dead) after **one** attempt, with an error saying the app already has 1000 keys. |
| `AL-02` | Check Owner's inbox. | One email "An automation in Full inbox couldn't save an email", saying which automation, the reason, and linking to the Gmail page. No email text from the lead is in it. |
| `AL-03` | Open Full inbox's Activity tab. | A line "The automation new_lead couldn't save a record from an email (…)". |
| `AL-04` | Send a second test lead. | Another dead run and Activity line, but **no second email** today. |
| `AL-05` | (Optional, takes 8 more emails.) Send test leads until 10 runs in a row have failed. | The automation shows as paused on the Gmail page, Activity has "Paused the automation new_lead after 10 failed runs in a row", and Owner gets one email "An automation in Full inbox was paused". Mark Blocked if skipped. |
| `AL-06` | Delete the fill keys (or 10 of them) in Full inbox, resume the automation, send a test lead. | The run is done and the record is saved. |

## 7. Docs

| ID | Steps | Expected |
|---|---|---|
| `DC-01` | Open the guide (`https://formelab-staging.com/_platform/guide.md`) as Owner, Automations section. | It says AI tools can't read, change or delete `gmail:` records; only automations create them (`gmail_key_reserved`); keep working state in the app's own records holding the thread id, not copies of the email; email already in the mailbox isn't handled; save failures and auto-pauses email the owner; and how to check status with `whoami`. |
| `DC-02` | Open the privacy page (`https://formelab-staging.com/privacy`). | The Gmail paragraph says Formelab doesn't give records saved from email to AI tools, and that what an app's own code does with them is up to the app. Limited Use is still named. |

## 8. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | Open Lead inbox's Connected apps tab at 375 px wide. | The Gmail row fits with no sideways scrolling; a long mailbox address wraps. |
| `UX-02` | Using only the keyboard, Tab to the Gmail row's **Open** link and press Enter. | Focus is visible on it, and it opens the Gmail page. |
| `UX-03` | With VoiceOver or NVDA, read the Gmail row. | It reads "Gmail", the chip ("Working", "Needs attention" or "No mailbox"), the description and each mailbox line. The logo isn't read. The link is read as "Open Gmail". |
| `UX-04` | Switch the system to dark mode, then light, on the Connected apps tab. | The Gmail row, its chips and its mailbox lines are readable in both. |

## 9. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Open the Connected apps tab of an app using Gemini, a spreadsheet, a custom connector and a saved key. | Those rows look and work as before (Open, Remove, Replace key). |
| `RG-02` | Open `/connected` and the Gmail page. | The Gmail tile and page look and work as before (the logo moved in code). |
| `RG-03` | Ask Claude to list and read an ordinary app's data, and save a key. | Works as before. `gmail:` keys are still hidden. |
| `RG-04` | Run the Gmail automations test plan's cases `PO-01` to `PO-04` (new email, in the background). | All pass as before; replies stay dry runs. |
| `RG-05` | In an app with access rules, save, change and delete ordinary records as a role with `own` write. | Works as before, and someone else's record is still refused. |

## 10. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Any real email sent to a lead: yes | no

Failure
  Case: WS-03
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: AL-05
  Missing: skipped the 10-email run
```

Severity guide: **blocker** shows a token, scope, message id or email content in `whoami`, the app
page or an owner email; lets an app create a `gmail:` record; sends a real email to a lead; or breaks
an existing feature. **Major** is a wrong status or a missing owner email. **Minor** is a small wrong
behavior (for example a second email on the same day). **Cosmetic** is looks only.
