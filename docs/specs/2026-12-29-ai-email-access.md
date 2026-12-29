# AI tools and email details

Status: built behind the `gmail_ai_read` flag (off). Decided by the owner on December 29, 2026:
AXCRM's purpose is that people and their AI agents read a lead's name, email, phone and messages
and follow up. This replaces "owner opt-in for structured fields" (E-8) with one switch that also
covers message text.

## What it does
- Columns marked `"source": "gmail"` are visible to AI tools on the app's address (search, get,
  count, filters) only when the flag is on for the app's owner and every mailbox that fed the app
  allows it. They are never writable by AI tools.
- Each mailbox's owner chooses for their own mailbox, on the Gmail page or the app's Gmail page.
- `app_mail_sources` keeps one row per mailbox that fed an app. It outlives a disconnect, since the
  app keeps the rows.
- Stopping the app's use of a mailbox, disconnecting it, or removing its owner from the app turns
  that mailbox's choice off. Because every source must agree, AI tools are then out of the app until
  that mailbox is back and its owner allows it again. If it never comes back, they stay out.
- Writes by AI tools answer without the email columns. A count filtered or grouped by one is logged.
- Deleting an account anonymises its row and turns its choice off: what was saved from that mailbox
  stays hidden from AI tools.
- Checked on every request. Reads are logged in Activity (`ai_read`), as before.

## Not covered
- Named queries and records under `gmail:` keys stay hidden from AI tools.
- One choice per app, not per column or per mailbox's rows: rows don't record their mailbox.
- Past mailboxes are found from grants, threads, runs and a year of Activity. Older rows than that
  have no known source.

## Risks
- Google's Limited Use rules: whether this counts as a transfer the user directed is not
  confirmed (compliance item C-1). A lawyer should check before the flag goes on in production.
- Email text is written by strangers, and an AI tool that reads it may also be able to send
  through the app's actions. Results are marked as untrusted data, and sends are dry runs until
  the owner turns live sending on.
