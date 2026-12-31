# Gmail: conversations across mailboxes, and replies from the assigned agent: test plan

Hands-on browser test plan for phase 3 of multi-user Gmail, written to hand to Claude Cowork. A lead's conversation now follows them from agent to agent:

- An email that answers one the app handled or sent is a reply in that conversation (`gmail.reply`, with `{{conversation}}`), whatever agent's mailbox it reaches. Matching is on the email's Message-ID headers only, never on subject or sender.
- An automation can reply from the mailbox of the agent the lead is assigned to (`"from": "assignee:{{record.assigned_to}}"`), never from anyone else's. If the lead is reassigned before the reply goes out, it is dropped. If the assigned person has no usable mailbox, the reply waits as Check needed and the app's owner can't send it from another mailbox.

Design: `docs/specs/2026-12-06-multi-user-gmail.md` (sections 4.3 and 4.4).

**Staging only.** Real sending stays off (`gmail_live_send` with nobody on it) except in section 6, which runs only after Ramzy approves a controlled send; until then mark it Blocked.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `CN-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, test mailboxes and test app below. Only send to the Lead sender's addresses and the test mailboxes.
- After any action that saves (approving, reassigning, sending), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on, except the error a case says to expect.
- Use a separate private window for each person, so sign-ins don't mix. Ramzy signs in to the agents' Google accounts when asked; never type or note a password or code.
- If a case can't be run, mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after `npm run db:migrate:remote -- --env staging` (this phase adds migration `0039_gmail_continuity.sql`) and `npx wrangler deploy --env staging`. Gmail can't be tested with `wrangler dev --env dev --var DEV_USER:<email>`: Google only returns people to the staging address.

### Accounts

| Name | Who | Notes |
|---|---|---|
| **Owner** | `ramzy@joinax.com`, admin on staging | Owns the test app; no mailbox connected to it |
| **Agent 1** | `qa-agent1@joinax.com` | `agent` role, mailbox connected, **Allow sending** done |
| **Agent 2** | `qa-agent2@joinax.com` | `agent` role, mailbox connected, **Allow sending** done for this plan |
| **Lead sender** | Ramzy's personal Gmail with plus addresses (`you+lead2@gmail.com`) | Sends test leads, receives replies |

### Test app

`qa/agent-crm`, republished by Claude for this plan with these access rules and automations (records are owned by `assigned_to`; both automations reply from the assigned agent's mailbox):

```json
{
  "records": { "lead": { "prefix": "gmail:lead:", "owner_field": "assigned_to", "read": { "admin": "all", "agent": "own", "viewer": "all" }, "write": { "admin": "all", "agent": "own" } } },
  "mailboxes": { "roles": ["agent", "admin"], "send": true },
  "automations": {
    "new_lead": {
      "on": "gmail.message", "match": { "subject": "QA lead" },
      "save": { "key": "gmail:lead:{{mailbox_user}}:{{message.from_email}}", "value": { "assigned_to": "{{mailbox_user}}", "subject": "{{message.subject}}", "thread": "{{message.thread_id}}" }, "merge": true },
      "reply": { "body": "Hi, thanks for reaching out. This is QA test reply v3.", "once_per": "{{conversation}}", "from": "assignee:{{record.assigned_to}}" }
    },
    "on_reply": {
      "on": "gmail.reply",
      "save": { "key": "{{conversation}}", "append": { "messages": { "mailbox": "{{mailbox}}", "from": "{{message.from_email}}", "subject": "{{message.subject}}" } } },
      "reply": { "body": "Thanks, noted. QA reply to a reply.", "once_per": "{{conversation}}:{{message.id}}", "from": "assignee:{{record.assigned_to}}" }
    }
  }
}
```

The app's page also gets an **Assign to** box under each lead (Owner only), which saves the lead's `assigned_to`. Both automations stay on **dry run** until section 6.

## 3. Approving the new automations

| ID | Steps | Expected |
|---|---|---|
| `AP-01` | As Agent 1, open the app, choose **Gmail settings**. | The mailbox reads "the automations changed". The list says new_lead "saves a record, replies by email from the mailbox of the person the record is assigned to", and on_reply the same on replies. Above **Approve the changes**, the sending note includes "including replies to email that reached someone else's mailbox when the record is assigned to you". |
| `AP-02` | Choose **Approve the changes for qa-agent1@joinax.com**. Reload. | The mailbox reads "used, may send (nothing is sent for real yet)". |
| `AP-03` | As Agent 2, repeat AP-01 and AP-02. | Same, for qa-agent2@joinax.com. |
| `AP-04` | Switch to dark mode and reload the Gmail page; then view it at phone width (iPhone Safari, or 390 px). | Readable in both; the new wording wraps without sideways scrolling. |
| `AP-05` | Using only the keyboard, reach **Approve the changes** with Tab. With VoiceOver or NVDA, read the note above it. | Focus is visible; the note is read before the button. |

## 4. Replies from the assigned agent (dry run)

| ID | Steps | Expected |
|---|---|---|
| `AS-01` | The Lead sender emails qa-agent1 with subject `QA lead A`. Wait 2 minutes. As Owner, open `/connected/gmail`, Recent runs and Emails. | A `new_lead` run for agent-crm in qa-agent1's mailbox. One email "Dry run, not sent", from qa-agent1@joinax.com, to the Lead sender. In the app, Agent 1's lead shows `assigned_to: qa-agent1@joinax.com`. |
| `AS-02` | As Owner in the app, under that lead, **Assign to** `qa-agent2@joinax.com`. Reload as Agent 2. | Agent 2 now sees the lead; Agent 1 no longer does. |
| `AS-03` | The Lead sender replies in the same Gmail conversation as AS-01 (to qa-agent1). Wait 2 minutes. As Owner, open `/connected/gmail`. | An `on_reply` run in qa-agent1's mailbox. Its email is a dry run **from qa-agent2@joinax.com**, not qa-agent1. The lead's record has one entry in `messages`. |
| `AS-04` | As Owner, **Assign to** an address that has no mailbox here, like `nobody@joinax.com`. The Lead sender replies again in the same conversation. Wait 2 minutes. | The `on_reply` email shows **Check needed** with "Not sent: nobody@joinax.com has no mailbox this app may send from. It is never sent from another mailbox." |
| `AS-05` | As Owner, open that email on `/connected/gmail`. | Its line reads "No sending mailbox: meant to go from nobody@joinax.com, which can't send for this app". Only **Don't send** is offered, with "Only Don't send is possible: it can never go out from another mailbox." **Don't send** works, and after a reload the email still shows why it was held. (The server's refusal of a direct send is covered by an automated test.) |
| `AS-06` | As Agent 2, on the Gmail page, **Stop sending from qa-agent2@joinax.com**. As Owner, assign the lead to qa-agent2 again; the Lead sender replies again. | The reply is Check needed (Agent 2's mailbox can't send for the app), never a draft from another mailbox. Allow sending again afterwards. |
| `AS-07` | Assign the lead back to `qa-agent2@joinax.com`. | Done (used again in section 6). |

## 5. Mistakes and limits

| ID | Steps | Expected |
|---|---|---|
| `ER-01` | As Owner, ask Claude to republish agent-crm with `"from": "qa-agent2@joinax.com"` in new_lead's reply. | Publish is refused: `reply.from must be "receiving" (the mailbox the email arrived in) or "assignee:{{record.<field>}}"`. Nothing changes. |
| `ER-02` | The Lead sender writes a **new** email (not a reply) to qa-agent2 with subject `Re: QA lead A`. Wait 2 minutes. | A `new_lead` run (`gmail.message`): a look-alike subject doesn't make it a reply. |
| `ER-03` | Ask Claude to list agent-crm's records through its AI address. | No `gmail:` records are returned, and there is no tool that sends email. |

## 6. Live: a conversation that moves between agents (only after Ramzy approves)

| ID | Steps | Expected |
|---|---|---|
| `LV-01` | Add Owner, Agent 1 and Agent 2 to `gmail_live_send`. On `/connected/gmail`, set new_lead and on_reply to **Send for real**. The Lead sender emails qa-agent1 with subject `QA lead B`. Wait 2 minutes. | The Lead sender gets one reply from qa-agent1@joinax.com, in the same conversation. |
| `LV-02` | As Owner, assign that lead to qa-agent2. As Agent 2, in the app, write from that lead (To the Lead sender) and **Send**. | `status: "sent"`, `mailbox: "qa-agent2@joinax.com"`. The Lead sender gets it from qa-agent2. |
| `LV-03` | The Lead sender replies to **Agent 2's** email. Wait 2 minutes. As Owner, open Recent runs. | An `on_reply` run (`gmail.reply`) in **qa-agent2's** mailbox. No new lead record for qa-agent2: the reply is added to the same lead's `messages`. The Lead sender gets "Thanks, noted" from qa-agent2. |
| `LV-04` | The Lead sender replies to **Agent 1's** first email (LV-01) instead. Wait 2 minutes. | An `on_reply` run in qa-agent1's mailbox, but the reply comes **from qa-agent2@joinax.com** (the lead is assigned to them), in the Lead sender's same conversation. Nothing from qa-agent1. |
| `LV-05` | Put things back: set both automations to dry run, and remove everyone from `gmail_live_send`. | Agents' Gmail status shows `liveSending` false. |

## 7. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Run the manual send plan's SD-01 to SD-04 as Agent 1 (on a lead assigned to them). | All still pass. |
| `RG-02` | Run the phase 1 plan's AG-01 to AG-06 as Agent 1. | All still pass. |
| `RG-03` | As Agent 1 with live sending on (LV-01 to LV-04 only), open the Gmail page while both automations are dry run. | The mailbox reads "used, may send (emails sent from the app go out; automation replies are drafts for now)". |

## 8. How to report

When you're done, paste the whole report into the Claude Code chat named **"8tCe · Multi-user Gmail connector for Formelab"**. That chat built these changes and fixes what the run finds.

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Any reply sent from a mailbox other than the assigned agent's: yes | no
  Any real email sent before approval: yes | no

Failure
  Case: AS-03
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: LV-01
  Missing: no approval for a real send yet
```

Severity guide: **blocker** sends a real email before approval, sends from a mailbox that isn't the assigned agent's, lets the owner send someone else's reply, or breaks an existing feature. **Major** is a wrong result with a workaround (for example, a reply that starts a new lead instead of joining the conversation). **Minor** is a small wrong behavior or confusing message. **Cosmetic** is looks only.
