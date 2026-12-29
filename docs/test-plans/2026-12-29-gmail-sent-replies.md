# Replies sent from Gmail: test plan

Hands-on browser test plan for `docs/specs/2026-12-29-gmail-sent-replies.md`, written to hand to
Claude Cowork.

## 1. Instructions for the tester

- Work through every case in order and mark each **Pass**, **Fail** or **Blocked**. For a Fail, record what happened, the browser, the screen size and a screenshot.
- Use only the test mailboxes below, with made-up data. Never connect a real mailbox.
- After any change, reload the page and confirm it stuck. Any red error in the developer console is a Fail.

## 2. Setup

Staging only, never production. Live sending stays off unless a case says otherwise.

- **Owner:** admin on staging with joinax.com test mailbox A.
- **Sender:** any mailbox not connected to Formelab.
- **Flags:** `app_tables` and `gmail` on for Owner.
- **App:** publish as `qa/sent-mail` a page with an icon that lists `formelab.db.messages` rows, and this `formelab.json`:

```json
{
  "tables": { "messages": { "columns": { "thread": { "type": "text", "max": 64, "source": "gmail" }, "direction": { "type": "text", "max": 10 }, "body": { "type": "text", "max": 64000, "source": "gmail" } }, "access": {} } },
  "automations": {
    "lead": { "on": "gmail.message", "match": { "subject": "QA lead" }, "save": { "table": "messages", "values": { "thread": "{{message.thread_id}}", "direction": "in", "body": "{{message.body}}" } } },
    "answer": { "on": "gmail.reply", "save": { "table": "messages", "values": { "thread": "{{message.thread_id}}", "direction": "in", "body": "{{message.body}}" } } },
    "mine": { "on": "gmail.sent", "save": { "table": "messages", "values": { "thread": "{{message.thread_id}}", "direction": "out", "body": "{{message.body}}" } } }
  }
}
```

## 3. Cases

| ID | Steps | Expected |
|---|---|---|
| `SR-01` | Open the app's Gmail page before approving. | `mine` is listed as running on emails you send in its conversations. |
| `SR-02` | Approve, then send "QA lead" from Sender to mailbox A. Wait two minutes. | One `in` row with the email's text. |
| `SR-03` | In Gmail, reply from mailbox A in that thread. Wait two minutes. | One `out` row with your reply. |
| `SR-04` | Sender answers again. | One more `in` row. |
| `SR-05` | From mailbox A, send an unrelated new email to Sender. | No row, and no run for it on the Gmail page. |
| `SR-06` | Reply to some other email in mailbox A that the app never handled. | No row. |
| `SR-07` | From mailbox A, start a new thread with Sender (no earlier lead). | No row. |
| `SR-08` | Pause `mine`, reply in the lead thread, wait, then resume. | No row for that reply; the run says it is paused. |
| `SR-09` | Stop the app using the mailbox, reply in the thread, wait. | No row. |
| `SR-10` | Both Gmail pages at 320px, light and dark, keyboard only. | Text readable, no sideways scrolling, focus visible. |
| `SR-11` | Open `/privacy`. | It says an approved app can save emails you send in conversations it has, and no other sent mail. |
| `SR-12` | Publish an `on: gmail.sent` automation with a `notify`. | Publishing is refused and says it can only save or run an action. |

## 4. Report

Run date, browser and screen, then Pass, Fail and Blocked totals, each failure as
`<ID> [blocker|major|minor|cosmetic] what you did / what happened / what was expected`, and notes.
Blocker: any sent email saved from a conversation the app didn't already have.
