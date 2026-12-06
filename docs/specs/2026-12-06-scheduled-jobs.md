# Scheduled jobs: follow-ups, reminders, sweeps and emails that happen later

Status: **built (section 15), design approved with the decisions in section 13, Dec 6, 2026.** Written Dec 6, 2026. Backlog items E-4 and
E-5 (FL-05) of the [AXCRM platform investigation](2026-12-05-axcrm-platform-investigation.md).
Builds on [App Data](2026-12-06-app-data-tables.md) and [Actions](2026-12-06-app-actions.md), both
built. Finishes the `schedule`, `cancel` and `email` effects that Actions refuses at publish today.

Labels: **repo** (read in this repository), **decision** (made by Ramzy, section 13).

---

## 1. The problem

Everything an app does on the server today starts with something arriving: an email in a
connected mailbox (`src/automations.ts`) or a person or AI tool running an action
(`src/appdata/actions.ts`). Nothing happens **later** on its own. AXCRM needs:

- A follow-up email a day after a new lead, **only if** they haven't replied, haven't opted out,
  the listing is still active and no agent has taken the lead over.
- A reminder to the agent two hours before a showing, which moves when the showing moves and
  disappears when it's cancelled.
- A weekday morning sweep that flags leads nobody has touched in five days.
- A morning digest for admins: new leads, showings today, stale leads.
- An agent sending a message to a prospect from the app's screens.

And it needs all of that to stay inside the rules already in place: dry run first, explicit
activation, the live-send switch, caps, no duplicate sends, opt-outs respected, Gmail data kept
away from AI tools, and every step audited.

## 2. Goals and non-goals

**Goals**

1. Apps declare **jobs** in `formelab.json`. A job is **one of the app's actions, run later** as
   `system`: once for a row (a follow-up, a reminder), or on a repeating schedule (a sweep, a
   digest).
2. Actions schedule, move and cancel jobs with the `schedule` and `cancel` effects, **in the same
   batch** as the action's writes: if the action fails, no job is scheduled; if it succeeds, the job
   exists.
3. Conditions are checked **when the job runs**, against the data as it is then, using the action's
   own `require` list. A job whose conditions no longer hold is skipped with the reason.
4. The `email` effect queues an email in the **existing outbox**, so every send goes through dry
   run, the live switch, the mailbox owner's approval, caps and duplicate protection.
5. A per-app **opt-out list** checked before every send, including today's Gmail reply step.
6. Time zones and daylight saving handled, using the app's `timezone` (default UTC).

**Non-goals**

- No code runs on the server; jobs are declarations, like actions.
- No new Cloudflare products (Queues, Workflows, Durable Objects). The one-minute cron is enough for
  minute-level timing (section 8).
- No sending from production. `gmail_live_send` stays off in production until you turn it on.
- No SMS or other channels.
- No jobs on kv records: jobs belong to App Data tables.

## 3. Declaring jobs

```json
"jobs": {
  "lead_follow_up": {
    "description": "Email a new lead a day later if they haven't replied.",
    "action": "send_follow_up",
    "subject": "leads",
    "late": "PT6H"
  },
  "showing_reminder": {
    "description": "Remind the agent two hours before a showing.",
    "action": "remind_showing",
    "subject": "showings"
  },
  "stale_sweep": {
    "description": "Flag leads nobody has touched in five days.",
    "action": "flag_stale_lead",
    "every": "weekday",
    "at": "08:00",
    "for_each": { "query": "stale_leads", "max": 500 }
  },
  "morning_digest": {
    "description": "Tell admins what's on today.",
    "action": "send_digest",
    "every": "weekday",
    "at": "07:45"
  }
}
```

| Part | Meaning |
|---|---|
| `description` | Shown to owners in the app's Jobs list and Activity; required, at most 300 characters |
| `action` | The action the job runs. Its `roles` must include `system` (checked at publish) |
| `subject` | For one-off jobs: the table whose rows the job is about. The action's `subject` input gets the row's id when the job runs |
| `input` | Fixed inputs for the action (no templates: the job runs later, so the values are taken when it's scheduled, section 4) |
| `every` + `at` | For repeating jobs: `day`, `weekday`, `monday` … `sunday`, or `hour` (with `at` as `:15`). `at` is a local time in the app's time zone (decision 4) |
| `for_each` | For repeating jobs: run the action once per row of a named query, at most `max` rows (at most 1,000) |
| `late` | How late a job may still run (ISO 8601 duration, default `PT6H`, at most `P7D`). Later than that, it's skipped with "too late". Decision 5 |

A job without `every` is **one-off**: it does nothing until an action schedules it for a row. A job
with `every` is **repeating**: it runs on its own from the moment it's published.

## 4. Scheduling, moving and cancelling

Two effects, usable in any action (including those run by Gmail automations and by jobs):

| Effect | Shape | Meaning |
|---|---|---|
| `schedule` | `{"schedule": "lead_follow_up", "subject": "{{inserted.lead.id}}", "in": "P1D"}` | Run the job for that row in one day |
| | `{"schedule": "showing_reminder", "subject": "{{subject.id}}", "at": "{{subject.starts_at}}", "before": "PT2H"}` | Run two hours before a time column |
| | `"input": {"template": "day1"}` | Inputs for the job's action, rendered **now**, stored with the job |
| `cancel` | `{"cancel": "showing_reminder", "subject": "{{subject.id}}"}` | Cancel that job for that row |
| | `{"cancel": "*", "subject": "{{subject.id}}"}` | Cancel every pending job for that row |

- **One pending job per job name and row.** Scheduling again **moves** it (new time, new inputs).
  So rescheduling a showing is an action that updates `starts_at` and schedules
  `showing_reminder` again; the old reminder is gone.
- A time in the past runs at the next tick. Delays are 1 minute to 365 days.
- Both effects are statements in the action's batch (section 6), so they're atomic with its
  writes. Cancelling a job that doesn't exist is not an error.
- A deleted row's pending jobs are cancelled in the same batch as the delete.

**Stop rules are ordinary actions.** The investigation proposed a separate `cancel_on` list. With
actions it isn't needed, and having one place for the logic is easier to check:

| Stop rule | How AXCRM declares it |
|---|---|
| The lead replied | The Gmail `gmail.reply` automation runs `record_reply`, whose `do` has `{"cancel": "lead_follow_up", "subject": "{{subject.id}}"}` |
| An agent took the lead over | `take_over_lead` sets `owner_mode = "manual"` and cancels `*` |
| Opted out | `record_opt_out` adds the address to the opt-out list (section 7) and cancels `*` |
| Listing inactive | `send_follow_up` has `{"exists": {"table": "listings", "where": {"id": "{{subject.listing_id}}", "status": "active"}}}` in `require` |
| Goal met | `send_follow_up` requires `{"where": {"stage": {"in": ["new", "contacted"]}}}` |

**Belt and braces.** Whatever cancelled or didn't cancel the job, the action's `require` list is
checked again when it runs, inside the batch, against the data as it is then. A job only does
anything if its action's conditions hold at that moment.

## 5. The email effect

```json
{ "email": {
    "from": "{{subject.assigned_to}}",
    "to": "{{subject.email}}",
    "subject": "Following up on {{subject.listing_title}}",
    "body": "Hi {{subject.first_name}}, …",
    "thread": "{{subject.inquiry_thread}}"
} }
```

- **Never sent by the action.** It adds an outbox row (`src/automations.ts`, `outbox`) in state
  `dry_run` or `pending`, after the action's batch commits, keyed so the same action run can never
  queue it twice (`once_key = action:<audit id>:<effect index>`, the existing
  `UNIQUE(site_id, connection_id, once_key)`).
- **From:** a mailbox connected to Formelab whose owner **granted it to the app with sending
  allowed** (`connection_grants.can_send`). The address can be a template, such as the lead's
  agent; if that agent hasn't connected and granted their mailbox, the email isn't queued and the
  action's audit row says why. The action itself still succeeds (decision 2).
- **Approval.** The mailbox owner already approves an app's automations before they run in the
  background (`approved_hash`, `src/automations.ts:156`). That approval now also covers the app's
  actions with `email` effects and its jobs. Changing any of them asks again, and sends stop until
  then.
- **Dry run first.** Each action with an `email` effect has a mode, like automations today
  (`automation_settings`, keyed `action:<name>`): `dry_run` by default, `live` only when the app's
  owner switches it on. In dry run, the outbox row shows exactly what would have been sent.
- **Then the existing checks at send time:** `gmail_live_send` (off in production), Google's send
  permission, the per-mailbox and per-recipient daily caps, the platform hourly cap, and the
  uncertain-send check against Sent. Plus the opt-out list (section 7).
- **Gmail data.** The address and thread come from Gmail, so they're `gmail` columns. They may be
  used in `to` and `thread` of an `email` effect (read on the server, never returned to the
  caller or an AI tool). They're refused in `subject` and `body` unless the action is system-only,
  as today. Decision 3.
- **Who can send.** An action's `roles` decide who may run it, as for any action. So an AXCRM
  agent can send to their own leads from the app's screens, and an AI tool can too if the agent's
  role allows the action. The outbox, not the caller, does the sending.

## 6. Storage and running

**Where jobs live: in the app's App Data shard, `_jobs`.** (The investigation proposed the
control-plane database; decision 1.) Scheduling must be atomic with the action's writes, and D1
batches are atomic only within one database. The shard is the database the action writes to.

```sql
CREATE TABLE _jobs (
  id          TEXT PRIMARY KEY,
  site_key    TEXT NOT NULL,
  job         TEXT NOT NULL,          -- name in formelab.json
  row_id      TEXT NOT NULL,          -- '' for repeating jobs; the date for each repeat (below)
  due_at      INTEGER NOT NULL,
  input       TEXT,                   -- JSON, rendered when scheduled
  status      TEXT NOT NULL,          -- pending | running | done | skipped | failed | cancelled
  attempts    INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  reason      TEXT,                   -- why skipped or failed, never content
  scheduled_by TEXT NOT NULL,         -- action:<name> and its audit id, or "repeat"
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX _jobs_one_pending ON _jobs(site_key, job, row_id) WHERE status = 'pending';
CREATE INDEX _jobs_due ON _jobs(status, due_at);
```

- `schedule` is `INSERT … ON CONFLICT … DO UPDATE SET due_at, input` on the pending row.
- **Repeating jobs** get one row per occurrence, created for the next occurrence when the last one
  finishes (and at publish). `row_id` is the local date and time of the occurrence, so a crash
  between ticks can't create two.
- **Claiming.** Each cron tick, per shard: `UPDATE _jobs SET status = 'running', lease_until = ?
  WHERE id IN (SELECT id FROM _jobs WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT
  ?) RETURNING *`. A lease that expires puts the job back to `pending`.
- **Running** a job is `runAction` as `system` with `via: "job"`, the subject row's id and the
  stored input, and an idempotency key of the job's id. So a job retried after a crash returns the
  first result instead of acting twice (the 24-hour `_action_keys`), and the outbox's `once_key`
  stops a second email in any case.
- **Outcomes.** Success → `done`. `precondition_failed` or a missing row → `skipped` with the
  message. `conflict` → retried at the next tick. Anything else → retried up to 3 times with
  backoff, then `failed`; 10 failures in a row pause the job and tell the owner, as automations do.
- **`for_each`** runs the named query as `system` and then the action once per row, each with its
  own idempotency key (`<job id>:<row id>`), up to `max` rows. Rows past `max` wait for the next
  occurrence; the owner is told once.
- **Pausing.** The owner can pause a job or all of an app's jobs. Paused jobs stay pending; on
  resume, those later than `late` are skipped.

## 7. Opt-outs

- `optouts(site_id, email, reason, by, at)` in Formelab's own database (migration `0036`), one per
  address per app, deleted with the app. Built there rather than in the App Data shard (as first
  planned) so it also covers apps without tables and their Gmail reply steps; it holds only the
  address, never email text.
- Checked **when each email is sent** (in `sendOne`), for every outbox row of the app: from the
  `email` effect and from today's Gmail `reply` step. An opted-out address gets `cancelled` with
  "opted out", never sent.
- Added three ways: the `optout` effect in an action (`{"optout": "{{subject.email}}"}`), the
  owner on the app's page, and **automatically** when a reply in a thread the app emailed says
  something like "unsubscribe", "stop emailing", "remove me" (decision 6). An automatic opt-out is
  audited and shown to the owner, who can undo it.
- Removing an address from the list is owner-only and audited.
- `{"not_optedout": "{{subject.email}}"}` is a precondition, so an action can refuse before
  queueing at all.

## 8. Timing

- The cron runs every minute (`wrangler.toml`), so a job runs within about a minute of its time.
  Per tick: at most 100 jobs per shard and 20 per app, so one app can't hold up the rest.
- If a tick can't drain what's due, jobs run late rather than being dropped; `late` decides when
  they're no longer worth running. A Cloudflare Queue is the next step only if that happens in
  practice (the Dec 3 spec's threshold).
- **Daylight saving.** Repeating jobs run at the local time. A time that doesn't exist that day
  (02:30 on the spring change) runs at the next valid minute; a time that happens twice (01:30 in
  the autumn) runs once, the first time.
- `in` and `before` are exact durations (`P1D` is 24 hours), not calendar days. Decision 4.

## 9. Limits

| Limit | Value |
|---|---|
| Jobs declared per app | 20 |
| Pending one-off jobs per app | 50,000 |
| `schedule` and `cancel` effects per action | 5 |
| Delay | 1 minute to 365 days |
| `for_each` rows per occurrence | 1,000 |
| Job runs per app per day | 20,000 (then they wait for the next day; the owner is told) |
| Outbox caps | unchanged (`CAPS`, `src/automations.ts:54`) |

## 10. Owners' view

- **Jobs** on the app's page: each declared job, its next run, pending count, and the last 50 runs
  with outcome and reason. Pause and resume.
- **Activity:** "Job lead_follow_up skipped for lead 3f2… : This lead replied" style lines, from
  the audit.
- **Outbox** (existing Gmail page): emails from actions and jobs appear alongside automation
  replies, with which action or job queued them.
- The owner's MCP status tool (FL-02's `get_app_status`, not built yet) reports paused jobs and failures.

## 11. Audit

- Every job state change is written to the app's audit table: `op = job:<name>`, the row id, the
  outcome (`done`, `skipped`, `failed`, `cancelled`) and reason. Never inputs that are `gmail`
  values, never email content. Kept as long as the app's audit (400 days).
- The action the job ran writes its own audit row, as today, with `via = "job"`.
- `schedule` and `cancel` effects are listed in the scheduling action's audit row.
- Opt-out changes are audited with who and why.

## 12. Security review

| Risk | Answer |
|---|---|
| A job running something nobody approved | A job can only run one of the app's actions, and only one whose `roles` include `system`; actions are reviewed in Activity at publish (Actions decision 3) |
| Emails going out by mistake | Dry run per action by default, owner switches each to live; the mailbox owner approves the app's sending rules and is asked again after any change; `gmail_live_send` off in production; caps; opt-outs |
| Sending twice | Idempotency key per job run, `once_key` per email, the outbox never resends an uncertain send |
| Agent sending from a colleague's mailbox | Only mailboxes granted to the app with sending. An action that names another agent's mailbox only works if that agent granted it; AXCRM's actions use `{{subject.assigned_to}}`, and `own` agents can only run them on their own leads |
| Gmail data reaching AI | Allowed only in `to` and `thread` of an email; refused in AI-visible results as today; the outbox page is owner-only |
| Cross-app reach | Jobs are in the app's shard, keyed by `site_key`, run with the app's own rules |
| Runaway apps | Per-app pending, per-tick and per-day caps; pausing after repeated failures |
| Deleted or unpublished apps | Pending jobs cancelled when the app is deleted or its tables dropped (`dropAppData`); a removed job's pending rows are cancelled at publish |

## 13. Decisions (made by Ramzy, Dec 6, 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Where jobs are stored | **In the app's App Data shard** (`_jobs`), so scheduling and cancelling are atomic with the action's writes |
| 2 | An email whose "from" mailbox isn't connected and granted | **Skip the email; the action still succeeds.** The audit row says why and the owner is told once per mailbox |
| 3 | Gmail-derived addresses and threads in `email` | **Allowed in `to` and `thread` only**: never in the subject or text (unless the action is system-only), never returned to the caller, never shown to AI tools |
| 4 | Repeating schedules | **Plain `every` + `at`** in the app's time zone; no cron expressions |
| 5 | Late jobs | **Skipped when later than `late`**, default 6 hours, at most 7 days, set per job |
| 6 | Automatic opt-out from replies | **On**: added automatically, pending emails cancelled, shown in Activity, the owner can undo |
| 7 | A published change removes a job | **Its pending runs are cancelled** at publish and counted in Activity; republishing the job doesn't bring them back |

## 14. Build plan (one PR)

1. `_jobs` and `_optouts` in `ensureShard`; housekeeping keeps finished jobs 30 days.
2. `jobs` in `formelab.json` (`parseLogic`), with publish checks: action exists and allows
   `system`, subject table matches the action's subject, `for_each` query exists, limits.
3. `schedule`, `cancel`, `optout` effects and `not_optedout` precondition in `runAction`.
4. Job runner in the cron (`src/index.ts`): claim, run, outcomes, repeating occurrences, leases.
5. `email` effect: outbox row after the batch, mode per action, approval hash extended.
6. Opt-out check in `sendOne`; reply detection in the Gmail `gmail.reply` path.
7. Jobs list, pause and resume on the app's page; Activity lines.
8. Guide section, CHANGELOG line, browser test plan for Claude Cowork.

**Tests:** parsing and refusals; schedule, move and cancel inside a failed and a successful action;
a job skipped when its conditions no longer hold; crash mid-job (lease expiry) never acts or sends
twice; `late`; DST spring and autumn in `America/New_York`; `for_each` with `max`; per-app caps;
email in dry run and live with `gmail_live_send` on in tests only; opt-out blocks both the `email`
effect and the Gmail reply step; approval asked again after an email action changes; cross-app
isolation.

**Acceptance** (from the investigation): a one-day follow-up is scheduled when a lead is created,
runs once in dry run, and is cancelled by a reply, a takeover, an opt-out or an inactive listing,
each tested; moving a showing moves its reminder; the digest runs once a day across daylight
saving; a crash mid-job never sends twice.

## 15. What was built (Dec 6, 2026)

As designed in sections 3 to 12, with the decisions in section 13. Differences and limits found
while building:

- **Opt-outs live in Formelab's own database** (`optouts`, section 7), not the shard, so a reply
  asking to stop also protects apps that only have Gmail automations. Adding an address also cancels
  emails to it still waiting in the outbox.
- **Replies in every thread the app emailed reach it.** The poll now records a run for every reply in
  the app's threads (before, only when the app had a `gmail.reply` automation), so opt-out detection
  works for every app. An email an action sends without `thread` starts a new thread, which is
  recorded once sent.
- **Approval covers sending actions.** For an app whose actions email, what the owner approves is
  the digest of its automations, those actions and the jobs that run them. Apps without them keep the
  automations-only digest, so no existing approval is lost on deploy.
- **An agent's own mailbox can't be used by someone else's app.** Giving an app a mailbox needs one
  person to own both (Gmail spec). So `"from": "{{subject.assigned_to}}"` only sends when the lead is
  assigned to the app's owner; for anyone else the email is skipped, the action still runs, and the
  owner is told once a month per mailbox. Letting agents connect their mailbox to an app they use is
  a separate decision (FL-04).
- **`thread` must already be the app's** in that mailbox (a thread its automations handled or its
  email started); any other id is skipped with `email_skipped`, so an action can't send into, or
  start reading replies from, a private conversation. Ref inputs handed to a job are checked like the subject: an
  `own` caller can only pass rows they may change, since the job runs as `system`.
- **At most once, not at least once, for email.** The outbox row is added right after the action's
  data is saved. If the worker stops between the two, the action's changes are kept and that one
  email isn't queued. A retry of the job is refused by the action's own checks or its idempotency
  key, so it never sends twice.
- Auto-pause after 10 failures, the daily cap and daylight-saving times are covered by automated
  tests (`test/jobs.test.ts`), not the browser plan.

