# AI tools and email details: test plan

Hands-on browser test plan for `docs/specs/2026-12-29-ai-email-access.md`, written to hand to
Claude Cowork.

## 1. Instructions for the tester

- Work through every case in order and mark each **Pass**, **Fail** or **Blocked**. For a Fail, record what happened, the browser, the screen size and a screenshot.
- Use only the test accounts and test mailboxes below, with made-up data. Never connect a real mailbox.
- After any change, reload the page and confirm it stuck.
- Any red error in the developer console is a Fail.

## 2. Setup

Staging only, never production. Live sending (`gmail_live_send`) stays off.

- **Owner:** admin on staging, with joinax.com test mailbox A connected.
- **Agent:** a person with the `agent` role and joinax.com test mailbox B.
- **Sender:** any mailbox not connected to Formelab.
- **Flags:** `app_tables`, `app_mcp`, `gmail` on for Owner. `gmail_ai_read` on for Owner.
- **App:** publish `docs/test-plans/fixtures/gmail-import/` as `qa/ai-mail`, give it mailbox A, approve its automations, then send it one test lead from Sender and wait two minutes.

## 3. Cases

| ID | Steps | Expected |
|---|---|---|
| `AM-01` | As Owner, connect Claude to the app's address and ask to list leads, before allowing anything. | The lead is listed without name, email or other email details. |
| `AM-02` | On the Gmail page, press **Let AI tools see email** for the app. Read the question, then Cancel. | It names the mailbox and says the details go to the AI company. Nothing changes. |
| `AM-03` | Press it again and Allow. Ask Claude to list leads. | The email details are there. |
| `AM-04` | Check the app's Activity. | "Let AI tools see email details from ..." and a read by the AI tool. No email text in Activity. |
| `AM-05` | Ask Claude to change a lead's email address. | Refused: there is no way to write that column. |
| `AM-06` | As Agent, connect mailbox B to the app. As Owner, ask Claude to list leads. | Email details are hidden again, because mailbox B hasn't allowed it. |
| `AM-07` | As Agent, on the app's Gmail page, press **Let AI tools see email from ...**. Ask Claude again. | The details are back. |
| `AM-08` | As Agent, connect Claude and list leads. | Only the Agent's own leads, with details. |
| `AM-09` | As Agent, press **Stop AI tools seeing email from ...**. Ask either Claude again. | Hidden again for everyone. |
| `AM-10` | Turn `gmail_ai_read` off. Reload both Gmail pages and ask Claude. | No switch on either page, and no email details. |
| `AM-11` | Turn the flag back on. Allow both mailboxes, then disconnect mailbox B. Ask Claude. | Details are hidden: disconnecting takes B's yes back. Reconnecting B and allowing it again shows them. |
| `AM-12` | Use only the keyboard to reach the button and answer the question. | Focus is visible and returns to the button. |
| `AM-13` | Both Gmail pages at 320px, light and dark. | No sideways scrolling, text readable. |
| `AM-14` | Open `/privacy`. | It says AI tools can see email details only if you turn it on. |

## 4. Report

Run date, browser and screen, then Pass, Fail and Blocked totals, each failure as
`<ID> [blocker|major|minor|cosmetic] what you did / what happened / what was expected`, and notes.
Blocker: email details visible to an AI tool when the switch is off.
