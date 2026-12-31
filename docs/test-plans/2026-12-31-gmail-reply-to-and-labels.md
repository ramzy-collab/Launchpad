# Gmail Reply-To and labels: test plan

Hands-on browser test plan for Reply-To and Gmail labels in automations, written to hand to Claude
Cowork.

## 1. Instructions for the tester

- Work through every case in order and mark each **Pass**, **Fail** or **Blocked**. For a Fail, record what happened, the browser, the screen size and a screenshot.
- Use only the test mailboxes below, with made-up data. Never connect a real mailbox.
- After any change, reload the page and confirm it stuck. Any red error in the developer console is a Fail.
- "Wait" means up to three minutes: Formelab checks Gmail once a minute.

## 2. Setup

Staging only, never production. Live sending stays off: no case sends email from Formelab.

- **Owner:** admin on staging with joinax.com test mailbox A.
- **Member:** another person on the app as `agent`, with joinax.com test mailbox B.
- **Outsider:** a signed-in person who isn't on the app.
- **Sender:** any mailbox not connected to Formelab. In its Gmail settings, Accounts, edit "Send mail as" and set the reply-to address to `sender+relay@...` (its own address with `+relay`). If Gmail won't save that address, use any other mail app or service that can set a Reply-To. Turn it off again when a case says "without a Reply-To".
- **Labels in mailboxes A and B:** `Lead`, `Recruitment`, `Rentals`, and nested under Rentals `12 Elm St`.
- **Before connecting:** send mailbox A two emails from Sender with the subject "Old lead", and label one `Lead` and the other `Lead` and `Recruitment`.
- **Flags:** `app_tables` and `gmail` on for Owner.
- **App:** publish as `qa/labels` a page with an icon that lists `formelab.db.leads` rows and has a button calling `formelab.gmail.open("/")`, with this `formelab.json`:

```json
{
  "mailboxes": { "roles": ["agent"] },
  "tables": { "leads": { "columns": {
    "thread": { "type": "text", "max": 64, "unique": true, "source": "gmail" },
    "kind": { "type": "text", "max": 20 },
    "email": { "type": "email", "source": "gmail" },
    "name": { "type": "text", "max": 200, "source": "gmail" },
    "property": { "type": "text", "max": 200, "source": "gmail" },
    "labels": { "type": "text", "max": 500, "source": "gmail" },
    "replies": { "type": "text", "max": 20 }
  }, "access": { "read": { "agent": "all" } } } },
  "automations": {
    "portal": { "on": "gmail.message", "match": { "subject": "^Portal lead$", "reply_to_email": "\\+relay@" }, "save": { "table": "leads", "upsert_on": "thread", "values": { "thread": "{{message.thread_id}}", "kind": "portal", "email": "{{message.reply_to_email}}", "name": "{{message.reply_to_name}}" } } },
    "labelled": { "on": "gmail.message", "match": { "labels": "^Lead$" }, "unless": { "labels": "^Recruitment$" }, "extract": { "property": { "in": "labels", "pattern": "^Rentals/(.+)$" } }, "save": { "table": "leads", "upsert_on": "thread", "values": { "thread": "{{message.thread_id}}", "kind": "label", "email": "{{message.reply_to}}", "property": "{{property}}", "labels": "{{message.labels}}" } } },
    "answer": { "on": "gmail.reply", "save": { "table": "leads", "upsert_on": "thread", "values": { "thread": "{{message.thread_id}}", "replies": "yes" } } }
  }
}
```

## 3. Cases

### Approving

| ID | Steps | Expected |
|---|---|---|
| `AP-01` | Connect mailbox A, let `qa/labels` use it, and open Connected apps, Gmail. | `labelled` reads "On emails with certain Gmail labels, whenever you add them". `portal` reads "On new emails". |
| `AP-02` | As Member, open the app and its Gmail page. | `labelled` reads "on email with certain Gmail labels, whenever you add them". Connecting and approving mailbox B works. |
| `AP-03` | Publish again with `"unless": { "label": "x" }`. | Publishing is refused and names `unless.label`. |
| `AP-04` | Publish again with `match.labels` changed to `^Leads$`. | The Gmail page asks for approval again, and nothing runs until then. Put it back and approve. |

### Reply-To

| ID | Steps | Expected |
|---|---|---|
| `RT-01` | From Sender, with the reply-to set, send "Portal lead" to mailbox A. Wait. | One row, kind `portal`, whose email is the `+relay` address, not Sender's own. |
| `RT-02` | Answer again from Sender in the same thread. Wait. | The same row gets replies `yes`. No second row. |
| `RT-03` | Send "Portal lead" without a Reply-To. Wait. | No row. The run on the Gmail page says no automation matched. |

### Labels

| ID | Steps | Expected |
|---|---|---|
| `LB-01` | In mailbox A, make a Gmail filter that adds `Lead` to mail with the subject "Filtered". Send that from Sender. Wait. | One row, kind `label`. |
| `LB-02` | Send "Plain question". Wait. | No row. |
| `LB-03` | Add `Lead` to "Plain question". Wait. | One row appears. |
| `LB-04` | Add `Rentals/12 Elm St` to that email, then remove `Lead` and add it again. Wait each time. | Still one row, unchanged, and no new run. |
| `LB-05` | Send "Unit question", add `Lead` and `Rentals/12 Elm St` together. Wait. | One row with property `12 Elm St` and both label names. |
| `LB-06` | Send "Job question", add `Lead` and `Recruitment` together. Wait. | No row. |
| `LB-07` | Send "Archived question", archive it, then add `Lead`. Wait. | One row. |
| `LB-08` | Send two emails in one thread, then label the whole conversation `Lead`. Wait. | One row, with replies `yes`. |
| `LB-09` | Label an email from before the app had the mailbox. Wait. | No row: old mail needs an import. |
| `LB-10` | Move an email to Trash, then add `Lead` to it. Wait. | No row. |
| `LB-11` | As Member, repeat `LB-03` in mailbox B. | One row, from mailbox B only. |
| `LB-12` | Pause `labelled`, label a new email, wait, then resume. | No row, and the run says it is paused. |

### Checking past email (never press Import)

| ID | Steps | Expected |
|---|---|---|
| `IM-01` | On Connected apps, Gmail, open Import past email for `qa/labels`. | "From these senders or labels" suggests `label:Lead`, and the hint explains labels. |
| `IM-02` | Check from 30 days back with `label:Lead`. | Two threads found: one would be added, and a note says one matches no automation. The button says **Import 1 thread**. Nothing is saved. |
| `IM-03` | Open the examples. | The matched email shows its labels. |
| `IM-04` | Check again with `label:lead} in:sent`. | It is refused, and a message by the button says what can be entered. The browser logs the refused request (400) in the console: that one is expected. |
| `IM-05` | As Member, open the app's Gmail page. | The same field, hint and suggestion, for mailbox B only. |

### Access, display and regressions

| ID | Steps | Expected |
|---|---|---|
| `AC-01` | As Outsider, open the app and its Gmail page. | No access to either. |
| `AC-02` | Both Gmail pages at 320px, in light and dark mode. | Text readable, no sideways scrolling. |
| `AC-03` | Go through both import forms with the keyboard only. | Focus is visible and in order, and the form can be sent. |
| `AC-04` | Read both import forms with a screen reader. | The field is announced with its label and its hint. |
| `AC-05` | Open `/privacy`. | It says Formelab also reads emails you give a label an approved app looks for. |
| `RG-01` | Open an app with older automations that use neither feature, such as `qa/lead-inbox`. | It doesn't ask for approval again, and a new lead still arrives once. |
| `RG-02` | On the Gmail page, look at emails waiting and sent. | Nothing was sent during this plan. |

## 4. Report

Run date, browser and screen, then Pass, Fail and Blocked totals, each failure as
`<ID> [blocker|major|minor|cosmetic] what you did / what happened / what was expected`, and notes.
Blocker: a lead saved twice, an email sent, or mail saved that has none of the labels asked for.
