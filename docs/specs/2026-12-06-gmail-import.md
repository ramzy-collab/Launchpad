# Gmail import: past emails into an app, and agents' own mailboxes

Status: **built (section 15), Dec 7, 2026; decisions in section 13.** Backlog item E-6 (FL-04) of the
[AXCRM platform investigation](2026-12-05-axcrm-platform-investigation.md), plus the mailbox limit
found while building [scheduled jobs](2026-12-06-scheduled-jobs.md) (section 15 there). Builds on
[Gmail automations](2026-12-03-background-automation.md), [App Data](2026-12-06-app-data-tables.md)
and [Actions](2026-12-06-app-actions.md), all built.

Labels: **repo** (read in this repository), **unverified** (general knowledge, not re-checked
today), **decision** (made by Ramzy, section 13).

---

## 1. The problem

Gmail automations only handle mail that arrives **after** an app is given a mailbox. That's
deliberate today (repo):

- A newly polled mailbox starts at its current point (`poll`, `src/automations.ts`).
- A run skips any message older than the grant (`execute`: "Arrived before the app had this mailbox").
- The only look back is `recover()`: at most 3 days and 100 messages, after a lost cursor.

So an agency that moves its lead handling into AXCRM starts with an empty pipeline. The leads from
the last weeks, with their replies, stay in Gmail. Re-sending them by hand isn't possible, and
copying them in through the app's code would break the Gmail provenance rules.

The second problem: **only the app's owner can give it a mailbox.** `setGrant` requires one person
to own both. In an agency, leads often arrive in each agent's own mailbox, and follow-ups should come
from the agent who has the lead. Today an agent's mailbox can't feed the owner's app, and
`"from": "{{subject.assigned_to}}"` only sends for leads assigned to the owner.

## 2. Goals and non-goals

**Goals**

1. The mailbox's owner can **import** past emails into an app: a date range (decision 2), senders
   they choose, the app's own `gmail.message` and `gmail.reply` automations deciding what's saved.
2. **Check first:** a dry run reports what the import would do before anything is written
   (decision 6).
3. An import **never emails, notifies or schedules anything** (decision 4). This is enforced by the
   way imports run, not by a setting.
4. Progress, pause, resume and cancel. Nothing is lost or doubled if a worker stops; rerunning adds
   nothing new; live mail arriving during an import is handled once.
5. **Members' mailboxes** (decision 1): someone who uses the app can connect their own mailbox to
   it, with the app owner's OK, so their leads come in and follow-ups go out from them.
6. Same provenance, approval and audit rules as live automations.

**Non-goals**

- **Imports write to App Data only** (a table `save` or an action), not to kv `gmail:` records:
  kv holds at most 1,000 records per app, too few for weeks of leads.
- No import of Sent mail as leads, and no attachments (FL-07).
- No code runs on the server; imports run the app's declared automations.
- Nothing changes for production: imports, like automations, need the **Gmail** feature.

## 3. What the owner does

On the Gmail page (Connected apps, Gmail), each app under a mailbox gets **Import past emails**:

1. **Choose:** from when (a date, at most decision 2 back), which senders (prefilled from the
   app's automations' `match.from` when they are plain domains like `zillow\.com`, editable), and
   which of the app's automations run (its `gmail.message` and `gmail.reply` ones; all by default).
2. **Check first** (dry run): Formelab reads the matching threads and reports, per automation, how
   many threads it found, how many would add a row and how many would update one, how many matched
   nothing, plus a few examples of the values it would save (decision 7), shown to the mailbox owner
   only.
3. **Import N threads:** runs it. The page shows progress ("1,240 of 2,000 threads, 310 leads added,
   12 updated"), with **Pause**, **Resume** and **Cancel**.
4. When it's done: a summary line in the app's Activity, and **Undo import** (decision 8).

Only the **mailbox's owner** can start, pause or cancel an import of their mailbox (it's their mail),
and only for an app the mailbox is given to, with the app's automations approved for it.

## 4. What is imported

- **By thread.** `threads.list` with the query below, then `threads.get` for each thread, oldest
  message first (Gmail returns them in order; unverified detail, to check while building). Within a
  thread, the first message from someone other than the mailbox runs as `gmail.message`; once an
  automation handled the thread, later messages from others run as `gmail.reply`. This is the same
  meaning the live poll gives them, so a thread gives one lead, updated by its replies.
- **The query** is built by Formelab, never typed by the owner:
  `after:<from> before:<to> from:(<sender> OR ...) -in:sent -in:spam -in:trash` (decision 3 for
  inbox only or all mail). `<to>` is the moment the mailbox was given to the app: from then on live
  polling has it, so the two never overlap.
- Each message is read as today (`getMessage` parsing, zero-width padding removed), runs the same
  `match` and `extract`, and the same `save` or `action` step, writing with `via: "import"` and
  actor `formelab:import:<import id>`. Placeholders with email text still only go into
  `"source": "gmail"` columns (checked at publish, unchanged).
- Messages the mailbox sent are skipped, as live.
- A historical reply asking to stop adds the sender to the app's opt-out list (decision 5).
- Each thread an automation handled is recorded in `gmail_threads`, so a live reply later in that
  thread is a reply, not a new lead.

## 5. What an import never does

An import run executes **only** `match`, `extract`, `save` and `action`. Enforced in three places:

1. `execute` in import mode never reaches the `reply` and `notify` steps (the trigger is
   `gmail.import`, and those steps aren't wired for it).
2. An action run by an import gets the caller `via: "import"`, and `runAction` then **drops** its
   `email`, `notify` and `schedule` effects (decision 4). They are counted, and the dry run reports
   them ("send_follow_up would have emailed 40 people: imports never email"). Checks, writes,
   `cancel` and `optout` still run.
3. No outbox row can carry an import's run id. A test asserts zero outbox rows, notifications and
   `_jobs` rows after an import.

## 6. Dry run

- Same reading and matching as the import, with **no writes**: for a table `save` with
  `upsert_on`, it looks up whether the row exists (add or update); for an action, it runs the
  action's checks without the batch (a new `dryRun` option in `runAction`) and reports "would run"
  or the check that would refuse.
- The report lives on the import row: counts per automation, per outcome, and the dropped effects.
- Examples (decision 7) are kept on the import row, shown only to the mailbox owner, and deleted
  when the import starts, is cancelled, or after 7 days.
- An import can start only from a dry run finished in the last 24 hours, with the same choices
  (decision 6). If the app's automations changed since, it asks for a new check.

## 7. Storage and running

**Control plane** (Formelab's own database, next to `automation_runs`; no email content):

```sql
gmail_imports(id, connection_id, site_id, created_by, after, before, senders, automations,
  mode,            -- dry_run | import
  status,          -- listing | running | paused | done | cancelled | failed | undone
  page_token, listed, done_threads, added, updated, skipped, failed, dropped_effects,
  report, samples, error, created_at, updated_at, finished_at)
gmail_import_threads(import_id, thread_id, status, rows, error, PRIMARY KEY(import_id, thread_id))
```

**Runner:** in each mailbox's existing tick (`tickConnection`), after live runs and the outbox, so
live mail always goes first:

- **Listing:** while `page_token` isn't done, one `threads.list` page (up to 100 thread ids) per
  tick, inserted into `gmail_import_threads`; the page token is saved after each page.
- **Processing:** then up to 20 threads per tick, in list order, each claimed with the same lease
  pattern as runs. A thread already in `gmail_threads` for this app (live or an earlier import)
  is skipped, so a rerun adds nothing.
- A tick stopped mid-thread retries that thread; each message's steps record progress like
  `automation_runs.progress`, and `upsert_on` keys make a repeated save an update.
- At most one import (or dry run) per mailbox at a time.

**Caps:** at most 5,000 threads per import and 20,000 threads imported per person per month, on
top of today's live caps, which imports don't use up. Gmail calls are counted in
`usage_daily.gmail_calls` as today. Quota: about 10 units per `threads.list` or `threads.get`
call against Google's per-user limit of 250 units a second (unverified); 20 threads a tick is far
below it. Rate limits and 401s back the mailbox off as today, and the import resumes after.

**Time:** about 1,200 threads an hour per mailbox. A busy 90 days (2,000 lead threads) takes about 2
hours.

## 8. Members' mailboxes (decision 1)

Today a grant needs the mailbox owner to own the app. Proposed:

- Anyone who can open the app (on its allowed list or a member with a role) and has the **Gmail**
  feature can offer their own mailbox to it from their Gmail page: **Use with <app>**. They choose
  read, background and send, and approve the app's automations and sending actions (the same
  approval hash) because it's their mail.
- The **app owner accepts** it on the app's Connected apps tab: "agent@joinax.com offers their
  mailbox. Leads from it are saved in this app." Until accepted, nothing runs. The owner can remove
  it any time; the member can disconnect or withdraw any time.
- The owner sees the mailbox's address and health, never its email. What the app's automations save
  from it is the app's data, under the app's access rules (an agent with `own` sees their leads).
- Sending from a member's mailbox needs the member's send permission, the owner turning that action
  to Send for real, and **Gmail live sending** on for the member. `"from": "{{subject.assigned_to}}"`
  then works for every agent who connected.
- Imports of a member's mailbox are started by the member only.
- The member leaving the app (removed from allowed emails) ends the grant at once.

## 9. Retention, disconnect and undo

- Imported values are app data like live-saved ones: kept until the app deletes them, under the
  same provenance (`gmail` columns are never shown to AI tools).
- **Disconnecting** a mailbox stops live handling and any running import, as today; saved rows stay
  (decision 8). Open compliance item C-5 (retention of imported history) is noted for review, and
  doesn't block staging.
- **Undo import** (decision 8) deletes the rows the import **added** that nobody changed since
  (`created_by` and `updated_by` both still `formelab:import:<id>`), in batches, and says how many it couldn't
  undo (changed since, or rows it updated rather than added).

## 10. Audit and status

- App Activity: "Imported past emails from <mailbox>: 2,000 threads, 310 added, 12 updated",
  "Paused / cancelled / undid an import". Each row write is in the row's history with
  `via: "import"`.
- The Gmail page and `whoami`'s Gmail status (FL-02) show a running import's progress.
- No email text in any log, audit line or the control plane, except the dry run's examples,
  deleted as section 6 says.

## 11. API

All under the management API, owner-checked on the server:

- `POST /gmail/mailboxes/:id/apps/:siteId/imports` `{after, senders, automations}`: starts a dry run.
- `POST /gmail/imports/:importId/start`: imports from a finished dry run.
- `PATCH /gmail/imports/:importId` `{paused}`, `DELETE /gmail/imports/:importId` (cancel),
  `POST /gmail/imports/:importId/undo`.
- `GET /gmail/imports?site=:siteId`: list with progress.
- Members' mailboxes: `PUT /gmail/mailboxes/:id/apps/:siteId` accepts member grants (pending),
  `POST /sites/:siteId/mailboxes/:connectionId/accept`, `DELETE` to remove.

## 12. Security review

| Risk | Control |
|---|---|
| Reading mail the person didn't intend | Only the mailbox owner starts it; a query built from their dates and senders; their approval of the app's automations |
| An import emailing hundreds of old leads | Structural: no reply or notify step, `email` and `schedule` dropped for `via: "import"`; tested as zero outbox and `_jobs` rows |
| Gmail data reaching AI tools | Unchanged provenance: email text only into `gmail` columns, which AI tools never get |
| Doubles from reruns or live overlap | `before` = grant time; threads already in `gmail_threads` skipped; `upsert_on` |
| An agent's mail into someone else's app without consent | Member offers, owner accepts; either can end it; the member leaving the app ends it |
| An owner reading an agent's mail | The owner only gets what the app's declared, approved automations save; no email view |
| Quota abuse or runaway cost | 5,000 threads per import, 20,000 a month per person, one import per mailbox, live first |
| Sample values lingering | Owner-only, deleted on start, cancel or after 7 days |

## 13. Decisions (made by Ramzy, Dec 6, 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Members' mailboxes | **In this phase**: members offer their mailbox, the owner accepts, either can end it; sending from each agent's mailbox works |
| 2 | How far back | **90 days** per import |
| 3 | Which mail | **All mail except Sent, Spam and Trash**, limited to the chosen senders and dates |
| 4 | What imported messages may do | **Save and actions only**: `email`, `notify` and `schedule` dropped and counted |
| 5 | An old reply asking to stop | **Adds the sender to the opt-out list** (owner can undo) |
| 6 | Check first | **Required**: an import starts only from a dry run of the last 24 hours with the same choices |
| 7 | Examples in the dry run | **Up to 10, mailbox owner only**, deleted on start, cancel or after 7 days |
| 8 | Disconnect and undo | **Rows stay on disconnect; Undo import** removes rows the import added and nobody changed since |

## 14. Build plan (one PR)

1. Migration: `gmail_imports`, `gmail_import_threads`, member grant columns (`offered_by`,
   `accepted_at`) on `connection_grants`.
2. `src/gmail.ts`: `threadsList`, `getThread`; query builder; member grants in `setGrant` and the
   poll's owner check.
3. `src/gmailimport.ts`: runner (listing, processing, leases, caps), dry run, undo.
4. `src/automations.ts`: `execute` split so a message can run in import mode; tick hook.
5. `src/appdata/actions.ts`: `via: "import"` drops `email`, `notify`, `schedule`; `dryRun` option.
6. API routes; Gmail page (import form, report, progress, controls); app page (offered mailboxes).
7. Guide, privacy page line, tests (query builder, paging and resume after a crash, rerun, live
   overlap, zero outbox, notify and jobs, dry run, undo, member offer and accept, member removed),
   browser test plan, CHANGELOG.

## 15. What was built

Built as planned in section 14, with these differences:

- **No `offered_by` column.** A grant's mailbox owner is the one who offered it, so
  `connection_grants.accepted_at` alone says whether it is in use. A SQLite trigger,
  `sites_mailbox_acceptance`, clears acceptances when the app's people, editors or owner change
  (whatever code path changes them) and counts the new owner's own mailboxes as accepted. A member
  asking for more (read, send or background) clears acceptance too, and the owner is emailed again.
- **Undo goes by last writer, not `_version`.** Replies in the same import update the rows it added,
  so undo deletes rows whose `created_by` and `updated_by` are both still `formelab:import:<id>`,
  each with the version it read (a change in between keeps the row). A tick that deletes nothing
  ends the undo; the report says how many rows were kept.
- **Undo needs a place on the app.** From the security review: someone taken off the app can't undo
  their own import (403 `not_on_app`), and an undo going on stops when its mailbox owner is taken
  off.
- **Live sending from a member's mailbox** needs `gmail_live_send` for both the app's owner (to set
  an action or automation live) and the mailbox's owner (to send).
- **Oldest first.** Gmail lists newest first, so every thread is listed before any runs, and they run
  in reverse listing order: a reply never runs before the message that started its thread.
- **Senders are required** (1 to 20 domains or addresses). The Gmail page suggests them from the
  app's `gmail.message` automations' plain-domain `from` patterns.
- **Audit** lines: `gmail_import_start`, `gmail_import_done`, `gmail_import_pause`,
  `gmail_import_resume`, `gmail_import_cancel`, `gmail_import_undo`, `gmail_member_accept`,
  `gmail_member_remove`. `whoami`'s Gmail status gains `import` (counts only) and the problems
  `waiting_for_owner` and `not_on_app`.
- **Test plan:** `docs/test-plans/2026-12-06-gmail-import.md`.
