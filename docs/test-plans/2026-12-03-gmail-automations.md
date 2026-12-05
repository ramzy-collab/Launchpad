# Gmail automations: test plan

Hands-on browser test plan for Gmail connections and background automations, written to hand to Claude Cowork. A joinax.com person connects a Gmail mailbox, lets an app use it, and the app's automations (in `formelab.json`) handle new email every minute with nobody in the app: save a record, draft or send a reply in the thread, notify the owner. Design: `docs/specs/2026-12-03-background-automation.md` and `docs/specs/2026-12-03-google-infrastructure-audit.md`.

**Staging only.** Real sending stays off (`gmail_live_send` off) until Ramzy approves a controlled test. Section 9 runs only after that approval; until then mark it Blocked.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `PO-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, the test mailboxes and the test app below. Never connect a real customer mailbox, and only send test emails between the test mailboxes.
- After any action that saves (connecting, giving an app a mailbox, pausing, disconnecting), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on.
- Background work runs once a minute. After sending a test email, wait up to 2 minutes, then reload the Gmail page.
- Never paste a password, token, code or client secret into notes or chat.
- If a case can't be run (no second mailbox, feature off), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after `npm run db:migrate:remote -- --env staging` and `npx wrangler deploy --env staging`. Gmail can't be tested with `wrangler dev`: Google only sends people back to the staging address.

### Accounts

| Name | Role | Notes |
|---|---|---|
| **Owner** | A joinax.com person, admin on staging | Owns the test app; has a joinax.com Gmail mailbox |
| **Second** | Another joinax.com person | Has a Formelab staging account and a joinax.com mailbox |
| **Outsider** | A Formelab staging account at another domain (for example a gmail.com address) | For refusals |
| **Lead sender** | Any mailbox not connected to Formelab (a personal Gmail) | Sends the test "lead" emails |

### Feature flags (admin panel, Features)

- `gmail`: **Off**, with Owner, Second and Outsider added by name.
- `gmail_live_send`: **Off** (stays off until the controlled send test is approved).

### Test app

| App | How to set it up | Used for |
|---|---|---|
| **Lead inbox** | Publish as Owner to `qa/lead-inbox`: an `index.html` with an icon that lists `formelab.kv.list("gmail:lead:")`, and the `formelab.json` below | Every automation case |
| **Plain app** | Any app in `qa` without automations | Regression |

```json
{
  "records": { "lead": { "prefix": "gmail:lead:", "read": { "owner": "all" } } },
  "automations": {
    "new_lead": {
      "on": "gmail.message",
      "match": { "subject": "QA lead" },
      "extract": { "name": "Name:\\s*(.+)" },
      "save": { "key": "gmail:lead:{{message.thread_id}}", "value": { "name": "{{name}}", "subject": "{{message.subject}}" }, "merge": true },
      "reply": { "body": "Hi {{name}}, thanks for your message. This is a QA test.", "once_per": "{{message.thread_id}}" },
      "notify": { "title": "New lead: {{name}}" }
    },
    "lead_reply": { "on": "gmail.reply", "save": { "key": "gmail:lead:{{message.thread_id}}", "append": { "replies": { "text": "{{message.snippet}}" } } } }
  }
}
```

A test lead email: from Lead sender to Owner's mailbox, subject `QA lead 1` (a new number each time), body `Name: Grace Hopper`.

## 3. Feature switch

| ID | Steps | Expected |
|---|---|---|
| `FS-01` | Remove Owner from `gmail`. Open `/connected/gmail` and `/connected`. | The Gmail page is Not found. No Gmail tile on Connected apps. |
| `FS-02` | Add Owner back to `gmail`. Reload `/connected`. | A Gmail tile shows. It opens `/connected/gmail`. |
| `FS-03` | As Owner, with no mailbox, look at the Gmail page. | "No mailbox connected", a **Connect Gmail** button, and the dry-run note "Replies are dry runs". No em dashes in the copy. |

## 4. Connecting

| ID | Steps | Expected |
|---|---|---|
| `CN-01` | As Owner, choose **Connect Gmail**. | Google's page names the app "Formelab" (the consent screen's app name) and asks only to read email (and your email address), not to send. If you allowed it before, Google may skip the permission list; that's fine. |
| `CN-02` | Choose Owner's joinax.com account and allow. | Back on the Gmail page: "Gmail is connected." The mailbox shows with **Connected**, "Sending: Not allowed", and Last checked. |
| `CN-03` | Reload. | The mailbox is still there. Nothing on the page shows a token or code. |
| `CN-04` | As Owner, choose **Connect Gmail** again and pick a personal gmail.com account. | "Only accounts at an allowed company domain can connect Gmail here." No new mailbox. |
| `CN-05` | As Outsider, open the Gmail page. | "Gmail can only be connected by accounts at an allowed company domain." No Connect button. |
| `CN-06` | As Owner, start Connect Gmail, then press Cancel on Google's page. | "Google didn't connect. Nothing changed." |
| `CN-07` | Start Connect Gmail, copy Google's address, open it in a private window signed in as Second, and finish there. | Refused ("That sign-in expired") or Google refuses; no mailbox is added to Second or Owner. |

## 5. Giving the app the mailbox

| ID | Steps | Expected |
|---|---|---|
| `GR-01` | On the Gmail page, under the mailbox, find Lead inbox and choose **Use this mailbox**. | A question: "Let Lead inbox read new mail?" saying emails already there are left alone. Choose **Allow**. |
| `GR-02` | Reload. | Lead inbox reads "Reads new mail in the background", with a **Stop** button. |
| `GR-03` | Look for **Allow replies** on Lead inbox. | Not shown: the mailbox hasn't allowed sending. |
| `GR-04` | As Second, open the Gmail page. | Owner's mailbox and Lead inbox aren't listed. |
| `GR-05` | The Automations section lists `new_lead` and `lead_reply`. | "On new emails, replies as a dry run" and "On replies". No **Send for real** button (live sending is off). |
| `GR-06` | Publish Lead inbox again with a changed reply body (as Owner or an editor). Reload the Gmail page. Send a test lead. | Lead inbox reads "Its automations changed since you allowed them" with **Approve changes**; the test lead isn't handled. After **Approve changes**, the next test lead is. |

## 6. New email, in the background

Close every Formelab tab before each "send" step, to prove nothing depends on the browser.

| ID | Steps | Expected |
|---|---|---|
| `PO-01` | Right after GR-01, check Owner's inbox has older emails with "QA lead" in the subject (send one before GR-01 if not). Wait 2 minutes, open the Gmail page. | Recent runs has nothing for those older emails. No record in Lead inbox. |
| `PO-02` | Close Formelab. From Lead sender, send a test lead email. Wait 2 minutes, then open the Gmail page. | Recent runs: "Lead inbox: new_lead done". Emails: "Re: QA lead N to (Lead sender) Dry run, not sent". |
| `PO-03` | Open that email's row. | The body reads "Hi Grace Hopper, thanks for your message. This is a QA test." |
| `PO-04` | Open Lead inbox. | One lead with name Grace Hopper and the subject. |
| `PO-05` | Check Lead sender's inbox. | No reply arrived. Owner's Sent folder has nothing new. |
| `PO-06` | If Owner has notifications on for Lead inbox (on a device), check it. | "New lead: Grace Hopper". Otherwise mark Blocked. |
| `PO-07` | From Lead sender, send an email with subject "Hello" (no "QA lead"). Wait 2 minutes. | A run "skipped" (No automation matched). No new record or email. |
| `PO-08` | From Owner's own mailbox, send itself a test lead email. Wait 2 minutes. | The run is skipped ("Sent from this mailbox"), or there's none. No draft reply to itself. |

## 7. Replies and duplicates

| ID | Steps | Expected |
|---|---|---|
| `RP-01` | In Lead sender's mailbox, reply to the test lead thread (the original from PO-02) with "Saturday works". Wait 2 minutes. | Recent runs: "Lead inbox: lead_reply done". The lead in Lead inbox has a replies list with that text. |
| `RP-02` | Look at Emails. | Still one email for that thread: no second dry-run reply. |
| `RP-03` | Send three test leads quickly (QA lead 7, 8, 9). Wait 3 minutes. | Exactly three runs and three dry-run emails, one per thread. Reload twice: the counts don't grow. |
| `RP-04` | Pause `new_lead` in Automations. Send a test lead. Wait 2 minutes. | Its run is skipped with "new_lead is paused". **Resume** brings it back for the next email. |

## 8. Mailbox state: sending, reconnect, disconnect

| ID | Steps | Expected |
|---|---|---|
| `MB-01` | Choose **Allow sending** on the mailbox. | Google asks for permission to send email, for the same account. After allowing: "Sending is allowed for this mailbox." Sending reads "Allowed by Google". |
| `MB-02` | During MB-01 pick a different joinax.com account. | "That was a different Google account." Nothing changes. Mark Blocked without a second joinax.com mailbox. |
| `MB-03` | Now choose **Allow replies** on Lead inbox and confirm. | "The app may send replies. They stay dry runs until you turn one live." Emails stay "Dry run, not sent". |
| `MB-04` | In Owner's Google Account (Security, Third-party connections), remove "Formelab Gmail Internal". Wait 2 minutes, reload the Gmail page. | The mailbox shows **Reconnect needed** and a **Reconnect** button. Owner gets one email "Reconnect your Gmail in Formelab". |
| `MB-05` | Choose **Reconnect** and allow. | "Gmail is reconnected." The mailbox is Connected; Lead inbox still uses it. Emails that arrived while disconnected are not handled. |
| `MB-06` | Choose **Disconnect** and confirm. | "Mailbox disconnected." It's gone after reload; Lead inbox's saved leads stay. In Google's Third-party connections, Formelab is gone. |
| `MB-07` | Connect three mailboxes (if available), then try a fourth. | "You can connect up to 3 mailboxes." Mark Blocked if fewer mailboxes exist. |

## 9. Controlled live send (only after Ramzy approves)

| ID | Steps | Expected |
|---|---|---|
| `LS-01` | Ramzy turns `gmail_live_send` on for Owner only. Reload the Gmail page. | The dry-run note is gone. `new_lead` shows **Send for real**. |
| `LS-02` | Check Lead inbox reads "Reads new mail and may send replies" (if not: **Allow sending** on the mailbox, then **Allow replies** on Lead inbox). Choose **Send for real** and confirm; `new_lead` reads "replies for real". Send one test lead from Lead sender. Wait 2 minutes. | Lead sender gets one reply, in the same thread, from Owner's mailbox. Emails shows "Sent". |
| `LS-03` | Reply again in that thread. | No second automatic reply (once per thread). |
| `LS-04` | Ramzy turns `gmail_live_send` off. Send a new test lead. | No email is sent; the reply shows "Dry run, not sent" or "Not sent". |

## 10. AI tools can't see email data

| ID | Steps | Expected |
|---|---|---|
| `AI-01` | Connect Claude to Formelab staging as Owner. Ask it to list the data of `qa/lead-inbox`. | No `gmail:` keys are listed. |
| `AI-02` | Ask Claude to read the key `gmail:lead:<a thread id from Lead inbox>`. | Not found. |
| `AI-03` | Connect Claude to Lead inbox's own address for AI tools (if app MCP is on). Ask it to list records. | No `gmail:` records. Mark Blocked if app MCP is off. |

## 11. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | Open the Gmail page at 375 px wide. | No sideways scrolling. Buttons wrap and are easy to tap. |
| `UX-02` | Use only the keyboard: Tab through the page, open an email row (Enter), use **Use this mailbox** and its question, then open **Disconnect**'s question. | Every control is reachable, focus is visible, and Escape closes the question. Disconnect's question starts on **Cancel**. |
| `UX-03` | With VoiceOver or NVDA, read the page, then press **Pause** and **Resume** on `new_lead`. | Each mailbox section is announced by its address. Buttons say what they act on ("Pause new_lead in Lead inbox"), and the app's initial isn't read. After each press the page reloads, focus is back on the same button, and the outcome ("Paused.") is read out. |
| `UX-04` | Switch the system to dark mode, then light. | Text is readable in both; chips and the flash message have enough contrast. |

## 12. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Open `/connected` with `connected_apps` on. | Gemini, Google Sheets and custom connectors look and work as before. |
| `RG-02` | Connect or reconnect Google Sheets, and open an app that uses a sheet. | Works as before; Sheets still uses the original Google sign-in, not the Gmail one. |
| `RG-03` | Publish Plain app again, and an app with `formelab.json` without automations. | Both publish as before. |
| `RG-04` | Publish Lead inbox with `"save": {"key": "lead:1", ...}` in an automation. | Refused: save.key must start with "gmail:". |
| `RG-05` | Ask Claude (Formelab MCP) to list and read another app's ordinary data. | Works as before. |
| `RG-06` | Open the privacy page on staging (`https://formelab-staging.com/privacy`; production only once this is deployed there). | The Google user data section mentions Gmail and still names the Limited Use requirements. |

## 13. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Background detection with no browser open (PO-02): verified | not verified
  Any real email sent before approval: yes | no

Failure
  Case: PO-02
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: MB-02
  Missing: no second joinax.com mailbox
```

Severity guide: **blocker** sends a real email before approval, sends a duplicate, handles an email from before the app had the mailbox, lets a non-joinax.com account connect, shows email data to another person or an AI tool, or breaks an existing feature. **Major** is a wrong result with a workaround (for example, a reply not detected). **Minor** is a small wrong behavior. **Cosmetic** is looks only.
