# Gmail: sending by hand from your own mailbox: test plan

Hands-on browser test plan for phase 2 of multi-user Gmail, written to hand to Claude Cowork. People in an app write an email in the app and send it with `formelab.gmail.send()`, always from **their own** mailbox: there is no "from", so nobody can send as someone else, the app's owner included. The email belongs to a conversation (a `gmail:` record) the person may change, replies in that lead's thread when it's from their mailbox, and is added to the record's `outbound` list. Design: `docs/specs/2026-12-06-multi-user-gmail.md` (sections 4.6 and 5).

**Staging only.** Real sending stays off (`gmail_live_send` off for everyone) except in section 7, which runs only after Ramzy approves a controlled send; until then mark it Blocked.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `SD-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, test mailboxes and test app below. Only send to the Lead sender's addresses and the test mailboxes.
- After any action that saves (sending, allowing or stopping sending, changing a role), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on, except the error a case says to expect.
- Use a separate private window for each person, so sign-ins don't mix. Ramzy signs in to the agents' Google accounts when asked; never type or note a password or code.
- If a case can't be run, mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after `npm run db:migrate:remote -- --env staging` (this phase adds migration `0038_gmail_manual_send.sql`) and `npx wrangler deploy --env staging`. Gmail can't be tested with `wrangler dev --env dev --var DEV_USER:<email>`: Google only returns people to the staging address.

### Accounts

| Name | Who | Notes |
|---|---|---|
| **Owner** | `ramzy@joinax.com`, admin on staging | Owns the test app; Gmail feature on; no mailbox connected to the test app |
| **Agent 1** | `qa-agent1@joinax.com` | App user with the `agent` role, mailbox connected to the test app, **Allow sending** done |
| **Agent 2** | `qa-agent2@joinax.com` | App user with the `agent` role, mailbox connected to the test app, sending **not** allowed at first |
| **Viewer** | A personal address | `viewer` role in the test app |
| **Lead sender** | A personal Gmail with plus addresses (`you+lead1@gmail.com`) | Sends test leads and receives the agents' emails |

### Feature flags (admin panel, Features)

- `gmail`: on for Owner (staging admins).
- `gmail_live_send`: **Off**, nobody added, until section 7.

### Test app

`qa/agent-crm`, with `"mailboxes": { "roles": ["agent", "admin"], "send": true }` in its `formelab.json` (the rest as in the phase 1 plan's setup). Its page lists the signed-in person's `gmail:lead:` records and, under each, a **Write** form (To, Cc, Subject, Message, **Send**) that calls:

```js
formelab.gmail.send({ key, conversation: record.key, to, cc, subject, text, threadId: record.value.thread })
```

with a `key` made once per form (`crypto.randomUUID()`), and shows the result as JSON. The record's `outbound` list is shown under it. The page also has a **Send as someone else** button that calls the same with `conversation` set to a key typed in a box, for the isolation cases.

The app's `new_lead` automation also saves the lead's `thread`, a change since the phase 1 run, so each agent first opens **Gmail settings** and chooses **Approve the changes for <their mailbox>**. For Agent 1, whose sending is allowed, check that the line "Sending is allowed, so once you approve, agent-crm can send email from qa-agent1@joinax.com, to any address: ..." shows above that button (mark it as `SD-00` in the notes).

Before section 3, send one test lead (subject `QA lead N`) to each agent's mailbox so each has a record. Leads saved before the change have no `thread`, so their emails start a new thread.

## 3. Sending from your own mailbox

| ID | Steps | Expected |
|---|---|---|
| `SD-01` | As Agent 1, open the app. Under Agent 1's lead, write To `you+lead1@gmail.com`, a subject and a message. Choose **Send**. | The result shows `status: "dry_run"`, `mailbox: "qa-agent1@joinax.com"`, `gmailMessageId: null`. No error in the console. |
| `SD-02` | Reload. Look at the lead's `outbound` list. | One entry: from and by `qa-agent1@joinax.com`, to `you+lead1@gmail.com`, the subject and message, `status: "dry_run"`. |
| `SD-03` | Choose **Send** again on the same form without reloading (same key). | The same result as SD-01, same `id`. Still one entry in `outbound`. |
| `SD-04` | Open the form again (a new key), add Cc `you+cc@gmail.com`, send. | A second `outbound` entry with the cc. |
| `SD-05` | Check the Lead sender's inbox and Agent 1's Sent folder. | Nothing arrived, nothing new in Sent (live sending is off). |
| `SD-06` | As Owner, open `/connected/gmail`, Emails. | Agent 1's emails are listed as "Dry run, not sent", with nothing that would send them. |
| `SD-07` | As Owner, open agent-crm's activity in Formelab. | Lines like "Drafted (live sending is off) an email from qa-agent1@joinax.com to 1 recipient", by Agent 1. |

## 4. Nobody sends as anyone else

| ID | Steps | Expected |
|---|---|---|
| `IS-01` | As Agent 2 (sending allowed for this case: on the Gmail page, read the line above the button, which says agent-crm can send from the mailbox "emails sent from the app while you use it, to any address", then choose **Allow sending from qa-agent2@joinax.com**), use **Send as someone else** with Agent 1's lead key. | Refused: `not_allowed` ("You can only save records with your own email in "agent"."). Nothing new in Agent 1's `outbound`. |
| `IS-02` | As Agent 2, send from Agent 2's own lead. | `dry_run`, `mailbox: "qa-agent2@joinax.com"`, never Agent 1's address. |
| `IS-03` | As Owner, open the app and send from Agent 1's lead. | Refused: `not_connected` (Owner has no mailbox in this app). Owner can't send from Agent 1's mailbox. |
| `IS-04` | As Viewer, send from any lead (type a key). | Refused: `not_allowed`. |
| `IS-05` | In the console on the app as Agent 1, run `formelab.gmail.send({ key: "x1", conversation: "<Agent 1's lead key>", to: ["you+lead1@gmail.com"], subject: "s", text: "t", from: "qa-agent2@joinax.com" })`. | `mailbox: "qa-agent1@joinax.com"`: the `from` is ignored. |
| `IS-06` | From a different site (any page on another domain), in its console, run `fetch("https://<agent-crm address>/_api/gmail/send", { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-formelab-mount": "/" }, body: "{}" })`. | Refused by the browser or with 403 "Cross-origin requests are not allowed." Nothing is sent. |
| `IS-07` | As Agent 1, use **Send as someone else** with `gmail:lead:nobody`. | `not_found`. |
| `IS-08` | As Owner, in agent-crm's activity. | Lines "Was refused sending an email from this app (a conversation they can't change)" for IS-01, and similar for IS-04. |

## 5. Mistakes and limits

| ID | Steps | Expected |
|---|---|---|
| `ER-01` | As Agent 1, send with To empty. | `bad_address`. |
| `ER-02` | Send with To `a,b@example.com`, then `a(b)@example.com`, then `a@[127.0.0.1]`. | `bad_address` each time. |
| `ER-03` | In the console, send to 11 addresses over to and cc. | `bad_address` ("Send to 1 to 10 addresses in all"). |
| `ER-04` | Send with an empty subject, then with an empty message. | `bad_request`, naming the missing field. |
| `ER-05` | As Agent 1, on the Gmail page, choose **Stop sending from qa-agent1@joinax.com**. Back in the app, send. | `send_not_allowed`. Allow sending again afterwards. |
| `ER-06` | As Agent 1, choose **Stop using qa-agent1@joinax.com in agent-crm**, then send. | `not_connected`. Let the app use it again afterwards. |
| `ER-07` | As Owner, republish agent-crm with `"send": false` under `mailboxes`. As Agent 1, send. | `send_not_allowed` ("This app doesn't let its people send from their own mailbox."). Republish with `"send": true` afterwards. |
| `ER-08` | As Owner, open the app through its public link in a signed-out window and try to send. | Refused with `sign_in_required`. Turn the public link off afterwards. |

## 6. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | On an iPhone (Safari), as Agent 1, send from the app. | Works; no sideways scroll. |
| `UX-02` | Using only the keyboard, fill the Write form and send with Enter on **Send**. | Works; focus is visible. |
| `UX-03` | With VoiceOver or NVDA, send and listen. | The result is read out. |
| `UX-04` | Switch the system to dark mode and reload the Gmail page (`formelab.gmail.open()`). | The page stays readable; the **Stop sending** button is visible. |

## 7. Controlled live send (only after Ramzy approves)

| ID | Steps | Expected |
|---|---|---|
| `LS-01` | Add Agent 1 and Owner to `gmail_live_send`. As Agent 1, under the lead from section 2, send to `you+lead1@gmail.com`. | `status: "sent"`, a `gmailMessageId`, `gmailThreadId` equal to the lead's `thread`. The Lead sender gets one email from `qa-agent1@joinax.com`, in the same conversation as the lead they sent. |
| `LS-02` | Choose **Send** again on the same form (same key). | The same result; the Lead sender gets nothing more. |
| `LS-03` | The Lead sender replies to that email. Wait 2 minutes. As Owner, open `/connected/gmail`, Recent runs. | The reply arrives as a `gmail.reply` run for agent-crm in qa-agent1's mailbox. |
| `LS-05` | Still live. As Agent 1, on the Gmail page, **Disconnect qa-agent1@joinax.com**, then **Connect Gmail** with the same account and **Allow sending** again. In the app, under the lead from LS-01 (saved before the reconnect), choose **New email** and send to `you+lead1@gmail.com`. | `status: "sent"`, `gmailThreadId` equal to the lead's `thread`; the Lead sender gets it in the same conversation as LS-01. (Before the Dec 24 fix it started a new conversation.) |
| `LS-06` | Still as Agent 1, in **Send as someone else**, type Agent 1's lead key and To `you+lead1@gmail.com`, and send. That box passes no thread. | A new conversation (`gmailThreadId` not the lead's `thread`). |
| `LS-04` | Put things back: remove Agent 1 and Owner from `gmail_live_send`. | Agent 1's Gmail status shows `liveSending` false. |

## 8. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Run the phase 1 plan's AG-01 to AG-06 as Agent 1. | All still pass. |
| `RG-02` | Send a test lead to Agent 1. | The automation saves the record and drafts its reply as before; the record keeps its `outbound` list. |
| `RG-03` | Ask Claude (the Formelab MCP or the app's AI address) to list agent-crm's records, and look for a send tool. | `gmail:` records aren't returned, and there is no tool that sends email. |

## 9. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Anyone sent as someone else (section 4): yes | no
  Any real email sent before approval: yes | no

Failure
  Case: IS-01
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: LS-01
  Missing: no approval for a real send yet
```

Severity guide: **blocker** sends a real email before approval, sends from a mailbox that isn't the signed-in person's, lets someone email from a conversation they can't change, sends twice for one key, or breaks an existing feature. **Major** is a wrong result with a workaround (for example, a missing `outbound` entry). **Minor** is a small wrong behavior or confusing message. **Cosmetic** is looks only.
