# Gmail for each person in an app: test plan

Hands-on browser test plan for phase 1 of multi-user Gmail, written to hand to Claude Cowork. An app's people (agents) connect their own Gmail mailbox from inside the app, on a Formelab page out of the app's code's reach, without a Formelab account. The app's automations then handle new email in each agent's mailbox, and every record says whose mailbox it came from. Nobody can use or give away someone else's mailbox, the app's owner included. Design: `docs/specs/2026-12-06-multi-user-gmail.md` (sections 4.1, 4.2, 4.5 and 6).

**Staging only.** Real sending stays off (`gmail_live_send` off for everyone). Section 9 runs only after Ramzy approves a controlled send test; until then mark it Blocked.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `AC-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, test mailboxes and test app below. Never connect a real customer mailbox, and only send test emails from the Lead sender to the test mailboxes.
- After any action that saves (connecting, letting the app use a mailbox, stopping, disconnecting, changing a role), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on.
- Background work runs once a minute. After sending a test email, wait up to 2 minutes, then reload.
- Use a separate private window for each person, so sign-ins don't mix. Ramzy signs in to the agents' Google accounts when asked; never type or note a password or code.
- If a case can't be run, mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after `npx wrangler deploy --env staging`. No database migration is needed for this phase. Gmail can't be tested with `wrangler dev --env dev --var DEV_USER:<email>`: Google only returns people to the staging address.

### Accounts

| Name | Who | Notes |
|---|---|---|
| **Owner** | `ramzy@joinax.com`, admin on staging | Owns the test app; Gmail feature on |
| **Agent 1** | `qa-agent1@joinax.com` | Google Workspace user. **No Formelab account**: added in the app with the `agent` role before signing in |
| **Agent 2** | `qa-agent2@joinax.com` | As Agent 1 |
| **Viewer** | Any other address, for example a personal gmail.com | Added in the app with the `viewer` role |
| **Lead sender** | A personal Gmail not connected to Formelab, with plus addresses (`you+lead1@gmail.com`) | Sends the test "lead" emails |

If Agent 1 or Agent 2 already has a full Formelab account on staging, delete it first in the admin panel (**Users**), so they come back as app users only.

### Feature flags (admin panel, Features)

- `gmail`: Owner added by name. The agents don't need it: it's checked on the app's owner.
- `gmail_live_send`: **Off**, nobody added.

### Test app

Publish as Owner to `qa/agent-crm` with an icon, this `formelab.json`, and an `index.html` that:

- shows `formelab.gmail.status()` as text,
- has a **Gmail settings** button calling `formelab.gmail.open("/")`,
- lists `formelab.kv.list("gmail:lead:")` with each record's key and value.

```json
{
  "records": { "lead": { "prefix": "gmail:lead:", "owner_field": "agent", "read": { "admin": "all", "agent": "own", "viewer": "all" }, "write": { "admin": "all", "agent": "own" } } },
  "mailboxes": { "roles": ["agent", "admin"] },
  "automations": {
    "new_lead": {
      "on": "gmail.message",
      "match": { "subject": "QA lead" },
      "save": { "key": "gmail:lead:{{mailbox_user}}:{{message.from_email}}", "value": { "agent": "{{mailbox_user}}", "mailbox": "{{mailbox}}", "subject": "{{message.subject}}", "message_id": "{{message.message_id}}" }, "merge": true },
      "reply": { "body": "Hi, thanks for your message. This is a QA test.", "once_per": "{{message.thread_id}}" }
    }
  }
}
```

Then, in the app (as Owner), add Agent 1 and Agent 2 with the role `agent` and Viewer with `viewer` (`formelab.roles.set`, or however the app's people screen does it).

A test lead email: from Lead sender to an agent's mailbox, subject `QA lead N` (a new number each time).

## 3. The app's setting

| ID | Steps | Expected |
|---|---|---|
| `MS-01` | Publish the test app with `"mailboxes": { "roles": ["intern"] }`. | Refused: mailboxes.roles "intern" isn't given access to any record. |
| `MS-02` | Publish with `"mailboxes": { "roles": ["guest"] }`. | Refused: mailboxes.roles can't include "guest". |
| `MS-03` | Publish the setup's `formelab.json` again. | Publishes. |

## 4. An agent connects from the app

| ID | Steps | Expected |
|---|---|---|
| `AC-01` | As Agent 1, in a private window, open the test app's address. | "Sign in to" followed by the app's name. Sign in with Google as `qa-agent1@joinax.com`. The app opens. No My apps, New app or other Formelab pages appear at any point. |
| `AC-02` | In the app, read the Gmail status. | `not_connected`, email empty. |
| `AC-03` | Choose **Gmail settings**. | A page titled "Gmail for agent-crm" at Formelab's address (`https://formelab-staging.com/app-gmail/<the app's label>`), not the app's. It lists `new_lead` ("on new email, saves a record, replies by email"), says replies are drafts for now, and has one **Connect Gmail** button. |
| `AC-04` | Choose **Connect Gmail**. | Google's consent screen for `qa-agent1@joinax.com`, asking to read email only (not send). |
| `AC-05` | Allow. | Back on the Gmail page with "Your Gmail is connected." The mailbox reads "used". The address bar may flash `app.formelab-staging.com` for a split second; at no point does the app's own address show Google's `code=`. |
| `AC-06` | Choose **Back to agent-crm**. Read the Gmail status. | `active`, email `qa-agent1@joinax.com`, `canSend` false, `liveSending` false. |
| `AC-07` | Try `https://app.formelab-staging.com/` as Agent 1. | Not the Formelab dashboard: Agent 1 is asked to log in to Formelab or is turned away. |
| `AC-08` | Repeat AC-01 to AC-06 as Agent 2 in another private window. | Same results for `qa-agent2@joinax.com`. |
| `AC-09` | As Agent 1, start **Connect another Gmail account** and pick a personal gmail.com account. | "That Google account can't be connected here. Use your work mailbox." Nothing new is connected. |
| `AC-10` | As Agent 1, start **Connect another Gmail account** and press Cancel on Google's page. | "Nothing changed: Google sign-in was cancelled." |

## 5. Each mailbox, handled in the background

Close every app tab before each "send" step.

| ID | Steps | Expected |
|---|---|---|
| `AT-01` | From `you+lead1@gmail.com`, send a test lead to Agent 1's mailbox. Wait 2 minutes. As Agent 1, open the app. | One record: key `gmail:lead:qa-agent1@joinax.com:you+lead1@gmail.com`, `agent` and `mailbox` both `qa-agent1@joinax.com`, the subject, and a `message_id` like `<…@mail.gmail.com>`. |
| `AT-02` | From `you+lead1@gmail.com`, send a test lead to Agent 2's mailbox. Wait 2 minutes. As Agent 2, open the app. | A separate record `gmail:lead:qa-agent2@joinax.com:you+lead1@gmail.com`. Agent 1's record is unchanged (decision M5). |
| `AT-03` | As Agent 1, look at the list. | Only Agent 1's record. Agent 2's isn't listed. |
| `AT-04` | As Owner, open the app. | Both records (Owner's role reads all). |
| `AT-05` | As Owner, open `/connected/gmail` in Formelab. | Recent runs show both `new_lead` runs for agent-crm; Emails shows both draft replies as "Dry run, not sent". The agents' mailboxes are **not** listed under Owner's mailboxes. |
| `AT-06` | Check the Lead sender's inbox and both agents' Sent folders. | No reply arrived; nothing new in Sent. |
| `AT-07` | From the Lead sender, send Agent 1 an email whose subject doesn't start with "QA lead". Wait 2 minutes. As Owner, open `/connected/gmail`, Recent runs. | One agent-crm run, skipped: "No automation matched: it was a new email (gmail.message) in qa-agent1@joinax.com". No record is saved, no draft reply. |

## 6. Nobody can use someone else's mailbox

| ID | Steps | Expected |
|---|---|---|
| `IS-01` | As Agent 2, open the Gmail page. | Only `qa-agent2@joinax.com` is listed. Agent 1's mailbox isn't shown anywhere. |
| `IS-02` | As Owner, open `/connected/gmail`. | No way to give, use or remove the agents' mailboxes there. |
| `IS-03` | As Viewer, open the app's `/_platform/gmail` (it moves to Formelab's Gmail page). | "Gmail isn't available": the app doesn't let this role connect. No Connect button. The Gmail status reads `not_allowed`. |
| `IS-04` | As Viewer, open `https://formelab-staging.com/app-gmail/<label>/connect` directly. | Back on the Gmail page; Google is never shown. |
| `IS-05` | Open the app's public link (if the owner turns one on) in a signed-out window, then `…/_platform/gmail`. | Sent to "Sign in to" followed by the app's name (the app's own sign-in, not Formelab's "Log in" page with the waitlist), not to a Gmail page. No error in the console. Turn the public link off afterwards. |

## 7. Agent controls

| ID | Steps | Expected |
|---|---|---|
| `AG-01` | As Agent 1, on the Gmail page, choose **Stop using qa-agent1@joinax.com in agent-crm**. | "The app no longer uses your mailbox." The mailbox reads "not used by agent-crm". Status `not_in_app`. |
| `AG-02` | Send a test lead to Agent 1. Wait 2 minutes. | No new record for Agent 1. |
| `AG-03` | Choose **Let agent-crm use qa-agent1@joinax.com**. Send a new test lead. | "Done. The app now uses your mailbox." The new lead is saved. Email that arrived while stopped isn't handled. |
| `AG-04` | As Owner, republish the app with a different reply body. As Agent 1, reload the Gmail page. Send a test lead. | The mailbox reads "the automations changed", with **Approve the changes for qa-agent1@joinax.com**. The lead isn't handled. Status `needs_approval`. |
| `AG-05` | Choose **Approve the changes for…**, then send a new test lead. | Handled with the new reply body (as a draft). |
| `AG-06` | Choose **Disconnect qa-agent1@joinax.com**. | "Your Gmail is disconnected." Status `not_connected`. In Agent 1's Google Account (Security, Third-party connections), the access is gone. |
| `AG-07` | Reconnect Agent 1 (AC-03 to AC-05) for the next sections. | Works as before. |

## 8. Losing access

| ID | Steps | Expected |
|---|---|---|
| `RM-01` | As Owner, change Agent 2's role to `viewer`. Send a test lead to Agent 2. Wait 2 minutes. | No new record. Agent 2's Gmail status is `not_allowed`; the Gmail page says Gmail isn't available. |
| `RM-02` | Change Agent 2 back to `agent`. Send a new test lead. | Handled again, without reconnecting (the earlier lead isn't). |
| `RM-03` | As Owner, remove Agent 2 from the app. | Agent 2 can no longer open the app. In the admin panel's activity, a line shows Agent 2's mailbox was removed from agent-crm. |
| `RM-04` | Add Agent 2 back as `agent`. As Agent 2, open the Gmail page. | The mailbox shows as not used by the app (or Agent 2's account and mailbox are gone, if removal deleted their app-user account); either way Agent 2 must choose again before anything is handled. |

## 9. Controlled live send (only after Ramzy approves)

| ID | Steps | Expected |
|---|---|---|
| `LS-01` | Add only Agent 1 to `gmail_live_send`. Agent 1's Gmail status. | `liveSending` false: the app's owner is still off. |
| `LS-02` | Add Owner to `gmail_live_send` as well. | `liveSending` true for Agent 1. Republish with `"send": true` under `mailboxes`, then continue only if Ramzy approves a real send; otherwise mark the rest Blocked. |
| `LS-03` | As Agent 1, on the Gmail page, choose **Allow sending from qa-agent1@joinax.com** (Google asks to send email on your behalf). Reload. | "Sending is allowed." While new_lead is still a dry run, the mailbox reads "used, may send (nothing is sent for real yet)" (with live sending on for both people: "used, may send (emails sent from the app go out; automation replies are drafts for now)"), with a **Stop sending from qa-agent1@joinax.com** button. |
| `LS-04` | As Owner, on `/connected/gmail`, Automations, choose **Send for real** on agent-crm new_lead. Read the confirmation, then confirm. | The confirmation says replies "go out from the mailbox each email arrived in, for people who allowed sending", not "from your mailbox". Afterwards the line reads "replies for real from qa-agent1@joinax.com", and, if Agent 2 is connected without sending, "dry runs for qa-agent2@joinax.com". Agent 1's Gmail page now reads "used, may send". |
| `LS-05` | Send a test lead to Agent 1. Wait 2 minutes. | One real reply in the thread, from qa-agent1@joinax.com, with the current reply body. `/connected/gmail` Emails shows it as Sent. |
| `LS-06` | As Agent 1, choose **Stop sending from qa-agent1@joinax.com**. Reload. Send another test lead. | "The app no longer sends from your mailbox. Its replies are drafts again. It still handles new email." The mailbox reads "used". The lead is saved, and its reply is a dry run, not sent. Owner's Automations line reads "dry runs for qa-agent1@joinax.com". agent-crm's activity shows "Stopped this app sending from qa-agent1@joinax.com (it still handles new email)". |
| `LS-07` | Put things back: Owner chooses **Back to dry run** on new_lead, and removes both people from `gmail_live_send`. | new_lead reads "replies as a dry run". Agent 1's status shows `liveSending` false. |

## 10. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | On an iPhone (Safari), as Agent 1, run AC-03 to AC-05. | Works; Safari keeps the sign-in across the trip to Google and back. Nothing scrolls sideways at phone width. |
| `UX-02` | With the keyboard only, go through the Gmail page. | Every button is reachable with Tab, has a visible focus ring, and works with Enter. |
| `UX-03` | With VoiceOver or NVDA, read the Gmail page after an action. | The outcome ("Your Gmail is connected.") is read. Each button names the mailbox it acts on. |
| `UX-04` | Switch the system to dark mode, then light. | The page stays light (like Formelab's sign-in pages) and readable in both. |
| `UX-05` | Read all copy on the Gmail page and its messages. | Plain language, no em dashes. |
| `UX-06` | In the app's developer console, run `fetch("https://formelab-staging.com/app-gmail/<label>").then(r => r.text())`, and try to show the Gmail page inside an `<iframe>` in the app. | Both fail (blocked by the browser): the app's code can't read or frame the page. |

## 11. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | As Owner, on `/connected/gmail`, connect or reconnect Owner's own mailbox and give it to the Lead inbox app (`qa/lead-inbox`). | Works exactly as before: back on `/connected/gmail` with "Gmail is connected." (or "Gmail is reconnected." for a mailbox that was already connected) |
| `RG-02` | Send a `QA lead` email to Owner's mailbox. | Lead inbox handles it as before. |
| `RG-03` | Publish an app with `formelab.json` without `mailboxes`. As someone it's shared with, open its `/_platform/gmail`. | "Gmail isn't available". Nothing else about the app changes. |
| `RG-04` | Ask Claude (the Formelab MCP or the app's AI address) to list agent-crm's records. | The `gmail:` records aren't returned, as before. |
| `RG-05` | Sign in to and out of the test app as Agent 1, and open another app shared with you. | Sign-in, sign-out and other apps work as before. |

## 12. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Agents saw no Formelab page except the Gmail page and sign-in (AC-01 to AC-08): yes | no
  Any real email sent before approval: yes | no

Failure
  Case: AT-01
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: LS-02
  Missing: no approval for a real send yet
```

Severity guide: **blocker** sends a real email before approval, lets one person use, see or remove another person's mailbox, lets the app's owner act on an agent's mailbox, handles mail after an agent lost access, shows email data to an AI tool, or breaks an existing feature. **Major** is a wrong result with a workaround (for example, a record saved under the wrong agent). **Minor** is a small wrong behavior. **Cosmetic** is looks only.
