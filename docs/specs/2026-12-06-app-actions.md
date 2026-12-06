# App Actions: business operations for people, AI tools and automations

Status: **built behind the Tables (App Data) feature (section 15), Dec 6, 2026.** Design approved (decisions in section 14). Written Dec 6, 2026. Backlog items E-2 and E-3 (FL-06) of
the [AXCRM platform investigation](2026-12-05-axcrm-platform-investigation.md). Builds on
[App Data](2026-12-06-app-data-tables.md) (approved): tables, roles, the query compiler, the batch
guard and per-app audit.

Labels: **repo** (read in this repository), **decision** (needs Ramzy's approval, section 14).

---

## 1. The problem

App Data gives each role `all`, `own` or `none` on whole rows. A CRM needs narrower rules:

- An agent may change a lead's **stage**, only to an allowed next stage, only on **their own**
  leads, and every change is logged with who and from where.
- Recording "application sent" sets a status, stamps a time and adds a note, **all or nothing**.
- Reassigning a lead is for admins, or an agent handing over to a colleague with a reason.
- An AI client should see `update_lead_stage(lead_id, stage, reason)`, not "replace this row".

Today's app MCP tools are generic record tools (`src/appmcp.ts:183-275`), and AXCRM's live rules
give agents no write access at all, because `own` write would let them overwrite any field.

## 2. Goals and non-goals

**Goals**

1. Apps declare named **actions** in `formelab.json`: typed input, who may run them, preconditions,
   effects, and what they return.
2. The platform runs them on the server, atomically, with the check and the write in the same batch.
3. The same action is a tool on the app's MCP address, a call in the browser SDK, and a step in
   automations and scheduled jobs. One set of rules for people, AI tools and background work.
4. Named, parameterized **queries** give business-level read tools (`search_leads`).
5. Every run is audited.
6. Time-limited **access grants** cover "explicitly authorized exceptions" to `own`.

**Non-goals:** server code from apps (never); loops, branches beyond `if` on an effect, or calls to
outside services from actions (connectors stay in the browser through the proxy; later, a
`connector` effect may be considered on its own review).

---

## 3. Declaring an action

```json
"actions": {
  "update_lead_stage": {
    "description": "Move a lead to another pipeline stage.",
    "input": {
      "lead_id": { "type": "ref", "table": "leads", "required": true },
      "stage":   { "type": "text", "enum": ["contacted", "showing", "applied", "won", "lost"], "required": true },
      "reason":  { "type": "text", "max": 500 }
    },
    "roles": { "admin": "all", "agent": "own" },
    "subject": "lead_id",
    "require": [
      { "transition": { "column": "stage", "to": "{{input.stage}}",
          "allowed": { "new": ["contacted", "lost"], "contacted": ["showing", "lost"], "showing": ["applied", "lost"], "applied": ["won", "lost"] } },
        "message": "A lead can't move from {{subject.stage}} to {{input.stage}}." },
      { "where": { "opted_out": false }, "message": "This lead opted out." }
    ],
    "do": [
      { "update": "subject", "set": { "stage": "{{input.stage}}", "last_contact": "{{now}}" } },
      { "insert": "notes", "values": { "lead_id": "{{input.lead_id}}", "text": "Stage: {{subject.stage}} → {{input.stage}}. {{input.reason}}" }, "if": { "input.reason": { "null": false } } }
    ],
    "audit": ["stage"],
    "returns": { "lead": "subject" }
  }
}
```

### 3.1 Parts

| Part | Meaning |
|---|---|
| `description` | Shown to AI clients and in the guide; required, at most 300 characters |
| `input` | Fields with App Data column types and options (`required`, `enum`, `max`, `min`, `pattern`), plus `ref` (an id in a table of the app). At most 15 fields |
| `roles` | Role to level: `all` (any row), `own` (only when the subject row is the person's, by the table's `owner_column`/`owner_via` or an access grant), `none`. Owners and editors always `all`. `system` (automations, jobs) is a role here: listed explicitly when an action may run in the background |
| `subject` | Optional: the input field naming the row the action is about. Loaded, checked against `roles`, and available as `{{subject.<column>}}` |
| `require` | Preconditions, all must hold (section 4). Each may have a `message` |
| `do` | Effects, in order, at most 10 (section 5) |
| `audit` | Columns whose old and new values are written to the audit row (only non-`gmail` columns; others are logged by name only, as App Data does) |
| `returns` | What the caller gets back: `"subject"` (the updated row as the caller may see it), rows inserted by name, or fixed values |
| `destructive` | `true` for actions that delete or can't be undone: AI clients get `destructiveHint`, and the SDK asks for `confirm: true` |
| `idempotent` | `true` lets callers pass an `idempotency_key` (section 6.4) |

### 3.2 Values

Templates use `{{…}}`, as automations do (`src/automationspec.ts`), with these names:
`input.<field>`, `subject.<column>` (the row as it was before the action), `user.email`,
`user.role`, `now` (ms), `today` (date in the app's time zone, decision), `inserted.<name>.id`
(a row inserted by an earlier effect with `"as": "<name>"`). A value that is exactly one template
keeps its type (`"{{now}}"` is a number); mixed text becomes text. Templates are checked at publish:
every name must exist and the type must fit the target column.

---

## 4. Preconditions

| Kind | Example | Compiled as |
|---|---|---|
| `transition` | allowed moves of an enum column | `AND stage IN (<from-states allowing the target>)` on the subject update, plus a guard |
| `where` | conditions on the subject row (App Data `where` language) | the same conditions on the subject update or a guard select |
| `exists` | a related row exists: `{"exists": {"table": "showings", "where": {"lead_id": "{{input.lead_id}}", "status": "scheduled"}}}` | `INSERT INTO _guard … WHERE NOT EXISTS (…)` |
| `not_exists` | no such row: no other active showing at that time | `… WHERE EXISTS (…)` |
| `input` | conditions on input combinations: `{"input": {"stage": "lost"}, "then_required": ["reason"]}` | checked before the batch (input only) |
| `role` | a rule only for some roles: `{"for": ["agent"], "where": {"assigned_to": "{{user.email}}"}}` | as `where`, only for those roles |

**Atomicity.** Every precondition that reads data becomes part of the batch: a condition on the
statement that writes, or a guard statement (`INSERT INTO _guard (item) SELECT n WHERE …`, tested in
`test/d1batch.test.ts`). So nothing can change between the check and the write. The subject is also
read once before the batch, for templates and messages; its `_version` from that read is a
condition on the first statement (`AND _version = ?`), so a row changed in between makes the action
fail with `conflict` and the caller retries.

**Messages.** When a guard fails, the server knows which item failed (the constraint name) and
returns that precondition's `message` with code `precondition_failed`. Messages are templates over
`input` and `subject`, written by the app author for the person or the AI to read.

---

## 5. Effects

| Effect | Shape | Notes |
|---|---|---|
| `update` | `{"update": "subject" \| "<table>", "id": "…", "set": {…}}` | Columns must be writable by the effect's identity (see 6.2). `_version` incremented |
| `insert` | `{"insert": "<table>", "values": {…}, "as": "showing"}` | Owner column defaults to the caller for `own` tables |
| `upsert` | `{"upsert": "<table>", "on": "<unique column>", "values": {…}}` | |
| `delete` | `{"delete": "subject" \| "<table>", "id": "…"}` | Makes the action `destructive` unless declared otherwise; App Data's 30-day keep doesn't apply to rows, so archiving (an update) is preferred |
| `notify` | `{"notify": {"to": "{{subject.assigned_to}}", "title": "…", "body": "…", "url": "…"}}` | Push through `src/push.ts`, after the batch commits; never fails the action |
| `schedule` | `{"schedule": "<job>", "subject": "…", "at": "…"}` / `{"cancel": "<job>", "subject": "…"}` | Hooks into Jobs (E-4) once it exists; refused at publish before then |
| `email` | `{"email": {"mailbox": "{{subject.assigned_to}}", "to": "…", "subject": "…", "body": "…", "thread": "{{subject.inquiry_thread}}"}}` | Emails the prospect from a connected mailbox. Never sent from the action itself: it queues a row in the existing outbox (`src/automations.ts`), so dry run by default, the `gmail_live_send` switch, the owner's per-app send grant, caps, duplicate protection and (with Jobs) the opt-out list all apply. Built with Jobs (E-4); refused at publish before then |

Any effect can have `"if"` (a condition over `input` and `subject`, evaluated before the batch,
since both are known then). Writes to `gmail` and `system` columns are refused at publish unless the
action's only role is `system` (an automation's action, for example "create the lead from this
email").

Every write effect is followed by a guard, so an `update` of a row the person can't touch, or that
another effect deleted, fails the whole action instead of quietly doing part of it.

---

## 6. Running an action

### 6.1 Steps

1. **Who**: the caller's role (App Data, `src/members.ts`), or `system` for automations and jobs.
2. **May they run it**: the role's level in `roles` (`not_allowed` if `none`).
3. **Input**: validated against `input` (`invalid_input`, naming the field).
4. **Subject**: loaded with the caller's read access; not visible means `not_found`. For `own`,
   the row must be theirs or granted (section 8).
5. **Input-only preconditions and `if`s** evaluated.
6. **Compile** effects, conditions, guards and the audit row into one batch; run it.
7. **On a guard failure**: map the constraint name to the precondition or effect, return its message.
8. **After commit**: `notify` effects, events for Jobs (`record.changed`), the result per `returns`
   (filtered by what the caller may read; `gmail` columns removed for AI tools).

### 6.2 Identity of writes

Effects write as the action, not as the caller's row permissions: an agent with no `update` on
`leads` can still run `update_lead_stage`, because the action is the narrower permission. The table
access block keeps governing generic writes and reads. `readonly` and `hidden` (App Data 3.3) still
apply to what the caller sees in `returns`.

### 6.3 Surfaces

| Surface | How |
|---|---|
| App MCP | One tool per action the caller's role may run, named as declared. Input schema generated from `input` (enums, limits, required). Annotations: `destructiveHint` for `destructive`, `idempotentHint` for `idempotent`. Read-only connections get no actions |
| Browser SDK | `await formelab.actions.run("update_lead_stage", { lead_id, stage })` → `{ ok, result }` or a thrown error with `code` and `message`. The app's own screens use the same actions as AI tools: in AXCRM an agent changes a lead's status, adds a note or sends a message from the UI by running the action (decision 1) |
| HTTP | `POST /_api/actions/<name>` on the app host |
| Automations and jobs | A step `{"action": "create_lead_from_inquiry", "input": {…}}`, run as `system` |
| Formelab connector | Not exposed: it acts for owners across apps; owners use the app's own address |

### 6.4 Idempotency

For `idempotent` actions, callers may pass `idempotency_key` (AI clients retry). The first run's
result is stored for 24 hours in the shard (`_action_keys(site_key, action, key, email, result,
at)`, written in the same batch); a repeat with the same key and caller returns it without running
again.

---

## 7. Named queries (business-level read tools)

```json
"queries": {
  "search_leads": {
    "description": "Find leads by stage, listing or name.",
    "table": "leads",
    "params": { "stage": { "type": "text", "enum": ["new", "contacted", "showing", "applied", "won", "lost"] }, "listing_id": { "type": "ref", "table": "listings" }, "name": { "type": "text", "max": 60 } },
    "where": { "stage": "{{params.stage}}", "listing_id": "{{params.listing_id}}", "display_name": { "prefix": "{{params.name}}" } },
    "order": ["-updated_at"],
    "include": { "listing": "listing_id" },
    "select": ["display_name", "stage", "listing_id", "assigned_to", "last_contact"]
  },
  "get_pipeline_summary": { "description": "Count of leads per stage that you can see.", "table": "leads", "count": { "group": "stage" } }
}
```

- A condition whose parameter is left out is dropped (so `search_leads` with only `stage` filters
  by stage).
- Queries run with the caller's read access: an agent's `search_leads` only ever sees their leads.
- They become MCP tools with the declared name, and `formelab.queries.run(name, params)` in the SDK.
- They're compiled once at publish and checked against the App Data limits (indexed order, at most
  10 conditions).
- With `"mcp": {"generic": false}`, AI tools get only actions and named queries, not the generated
  `search_/get_/create_/update_/delete_<table>` tools.

---

## 8. Access grants (authorized exceptions)

```json
"grants": { "leads": { "by": ["admin"], "level": ["read", "write"], "max_days": 30 } }
```

- Lets the listed roles give a person `own`-level access to a specific row for a limited time
  ("cover my leads this week").
- Built-in actions per declared table: `grant_<table>_access(id, email, level, days, reason)` and
  `revoke_<table>_access(id, email)`, audited.
- Stored per shard: `_grants(site_key, tbl, row_id, email, level, expires_at, granted_by, reason)`.
- The App Data `own` predicate becomes
  `(assigned_to = ?me OR id IN (SELECT row_id FROM _grants WHERE site_key = ? AND tbl = ? AND email = ?me AND level >= ? AND expires_at > ?now))`.
- The person must still be able to open the app (member or share list); removing them from the app
  makes their grants useless at once and housekeeping deletes them.

---

## 9. Audit

One App Data audit row per action run, in the same batch:

| Field | Value |
|---|---|
| `op` | `action:<name>` |
| `actor`, `via`, `client` | the person (or `formelab:automation:<name>`), `app` / `ai` / `automation` / `job`, the AI tool's name |
| `row_id`, `tbl` | the subject |
| `columns` | changed columns across all effects |
| `values` | old and new values only for `audit` columns |
| outcome | refused runs (`not_allowed`, `precondition_failed`, `conflict`) are logged too, without values, outside the failed batch |

Visible on the app's Activity tab and as per-row history; filterable by action and person for
managers. The `mcp_calls` metrics (`src/usage.ts:8`) keep counting tool calls as today.

---

## 10. Publish-time checks

`formelab.json` is refused (`rules_invalid`, with the exact problem) when:

- an action or query names a table, column, input or template name that doesn't exist, or a value
  type doesn't fit its column;
- a `transition` names states outside the column's `enum`;
- an action writes `gmail` or `system` columns without being `system`-only;
- an action deletes without `destructive` (or explicitly `"destructive": false` with a reason in
  `description`);
- limits are exceeded: 40 actions, 20 queries, 10 effects, 10 preconditions per action, 15 inputs;
- a name collides with a generated tool name or another action or query.

Changing an action is a normal publish (no data migration). Removing one removes its tool: AI
clients see the new list on their next connection, and calls to a removed action fail with
`not_found`.

---

## 11. AXCRM mapping

| Operation | How | Who |
|---|---|---|
| `search_leads` | named query | admin: all; agent: own (and granted) |
| `get_lead` | generated `get_leads`, or a named query with includes | same |
| `get_pipeline_summary` | named query, `count` grouped by stage | same |
| `update_lead_stage` | action (section 3) | admin all, agent own |
| `add_lead_note` | action: insert into `notes` | admin all, agent own |
| `send_lead_message` | action: record the message in `messages` and, with the `email` effect, queue the email in the outbox (dry run until sending is turned on) | admin all, agent own |
| `assign_lead` | action: update `assigned_to`; `require` the new assignee is an `agent` member (an `exists` on the app's members table, decision 5); notify the new assignee | app `admin` role only (decision 6) |
| `release_lead` (hand back) | action: on the agent's own lead, `reason` required; sets `assigned_to` to empty (the unassigned queue admins see), adds a note with the reason, notifies the app's `admin` members | agent own; admin all |
| `schedule_showing` | action: insert `showings` with a `not_exists` on overlapping showings for the listing; set lead stage `showing`; schedule a reminder job (after E-4) | admin all, agent own |
| `update_showing_rsvp` | action on `showings` with an enum transition (`invited → confirmed / declined / no_show`) | admin all, agent own (via `owner_via` lead) |
| `record_application_sent` | action: insert or update `applications` (`status: sent`, `sent_at: now`), lead stage `applied` if earlier | admin all, agent own |
| `record_application_received` | action: transition `sent → received`, `received_at: now` | admin all, agent own |
| `create_task` | action: insert `tasks` (assignee defaults to the caller) | admin all, agent own |
| `archive_lead` | action: update `archived = true`, `stage` kept; not a delete | admin all |
| create lead from email | action run by the Gmail automation as `system`; fills `gmail` columns | system only |

No Gmail-derived column is returned to AI tools by any of these (App Data section 8).

---

## 12. Security review

| Threat | Mitigation |
|---|---|
| An agent changing what the action doesn't allow | Effects are fixed by the app author; inputs are only values, never column or table names |
| Checking then writing with a gap | Preconditions compiled into the batch; subject `_version` condition |
| Partial effects | One batch; a guard after every write |
| Reaching others' rows | Subject loaded with the caller's read access; `own` predicate (plus grants) on writes |
| An editor publishing a dangerous action | Actions are the app's code, like its HTML: editors can already change the app. Owners see actions added or changed in the app's Activity (no separate email, decision 3) |
| Prompt injection through returned data | `returns` filtered by role; the "treat as data" note (`src/appmcp.ts:152`); no free-text Gmail columns to AI tools |
| AI retry storms | Idempotency keys; per-person rate limit (App Data 3.4) |
| Grant abuse | Only declared roles; `max_days`; audited; revoked by removal from the app |
| Laundering Gmail data | Only `system`-only actions write `gmail` columns; templates can't copy a `gmail` column into a `user` column (checked at publish: `{{subject.<gmail column>}}` may only target `gmail` columns) |

---

## 13. Build plan (after App Data step 4, the write path)

| Step | Content | Size |
|---|---|---|
| 1 | Parser and publish checks for `actions`, `queries`, `grants`; template type checking | 1 week |
| 2 | Compiler: preconditions and effects into one batch with guards; failure mapping to messages; idempotency | 1 week |
| 3 | Surfaces: app MCP tools, `formelab.actions` and `formelab.queries`, HTTP route, `mcp.generic` switch | 0.5 week |
| 4 | Audit rows and refused-run logging; Activity and per-row history | 0.5 week |
| 5 | Grants (E-3) and their predicate | 0.5 week |
| 6 | Guide section, AXCRM example on the Integration Lab with synthetic data, browser test plan | 0.5 week |

About 4 weeks, starting once App Data's write path exists.

**Tests:** parser (every part, every limit, every refusal in section 10); transition matrix;
`where`, `exists`, `not_exists` preconditions under races (two runs at once, one wins); subject
`_version` conflicts; partial-effect rollback; `own` and grants (expiry, revocation by removal);
role per surface (MCP lists only allowed actions; read-only connections none); idempotency;
`returns` filtering and `gmail` exclusion for AI tools; audit rows for success and refusals;
Claude and ChatGPT tool listing and calls (like `test/chatgpt.test.ts`).

---

## 14. Decisions (made by Ramzy, Dec 6, 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Actions write as the action | **Yes.** And the app's own screens use the same actions: AXCRM agents change a lead's status, leave notes and send messages from the UI through actions, exactly as AI tools do. Sending an email goes through the `email` effect and the outbox (section 5) |
| 2 | Generic create, update and delete tools for AI once an app has actions | **Off by default**; an app can turn them back on with `"mcp": {"generic": true}` |
| 3 | Owner email when an editor publishes risky actions | **No**: the app's Activity is enough |
| 4 | Time zone | **Per app**, `"timezone"` in `formelab.json`, **default UTC** |
| 5 | Members visible to actions | **Yes**: a read-only members table (email, role) for action conditions and managers |
| 6 | AXCRM: who reassigns leads | **The app's `admin` role only** (`assign_lead`). An agent can **hand their own lead back** to admins with a reason (`release_lead`): it goes to the unassigned queue and the app's admins are notified |

"Admin" here is a role inside the app (AXCRM's `admin` in its `formelab.json`), not a Formelab
platform admin. Formelab platform admins get no access to an app's data from being platform admins:
only the app's owner, its editors and its space's editors manage everything
(`canManageSite`, `src/auth.ts:246-247`); everyone else gets what their app role allows.

---

## 15. What was built (Dec 6, 2026)

Code: `src/appdata/actions.ts` (parsing and publish checks, the runner, named queries, grants),
wired into `src/rules.ts`, `src/runtime.ts` (`POST /_api/actions/<name>`, `/_api/queries/<name>`,
`/_api/grants/<table>`), `src/sdk.js` (`formelab.actions.run`, `formelab.queries.run`,
`formelab.db.grants`), `src/appmcp.ts` (tools), `src/automations.ts` and `src/automationspec.ts` (the
`action` step), and `src/appdata/db.ts` (grants in the `own` predicate). Tests: `test/actions.test.ts`,
plus cases in `test/appmcp.test.ts` and `test/gmail.test.ts`. Browser test plan:
`docs/test-plans/2026-12-06-app-actions.md`.

Where the build differs from the sections above, and why:

| Topic | As built |
|---|---|
| Subject conditions (`transition`, `where`, `input`, `if`) | Evaluated in the Worker against the subject read before the batch. The batch's first statement checks the subject's `_version` (guard item 1), so if the row changed after it was read the whole action fails with `conflict`: the same guarantee as compiling them into the update, with simpler SQL. `exists` and `not_exists` on tables are guard statements in the batch, as designed |
| `members` table | Checked just before the batch, from Formelab's own database (owner and editors with no role, share list with `default_role`, member rows), since it can't join the App Data shard. A table the app declares called `members` takes precedence |
| Gmail inputs | An action input may be `"source": "gmail"`, only in an action whose only role is `system`; its value may only go into `gmail` columns. Automations' `{{message.body}}` and `{{message.snippet}}` may only fill such inputs |
| Query names | A query named `search_<table>`, `get_<table>` or `count_<table>` replaces that generated tool for AI tools (the spec's own `search_leads` example needs this); all other collisions are refused |
| Generic tools (decision 2) | With actions and no `"mcp": {"generic": true}`, AI tools lose `create_`, `update_` and `delete_<table>`; `search_`, `get_` and `count_` stay |
| Grants | Only on tables with an `owner_column`; a grant also reaches rows that point at the granted row through `owner_via` (a covered lead's notes). `read` grants let the person see the row; `write` grants also let them make `own` writes and run `own` actions on it. Granters with `own` read may only share rows that are directly theirs. The person must be able to open the app when granted; removing them from the app makes the grant useless at once, and hourly housekeeping deletes expired grants. `formelab.db.grants(table, id)` lists a row's current grants for those who may grant |
| `precondition_failed` | HTTP 409. In an automation's action step it ends the run normally (for example "the lead already exists"); any other refusal fails the run and tells the owner, as table saves do |
| Audit | One row per run in the app's audit table, now with `vals` and `outcome`; audit tables made before this get the two columns on the next publish. Refused runs are logged outside the batch with no values. The publish audit lists actions added or changed (decision 3) and the app's Activity shows them, with removed data |
| Upserts | Reserve one row against the app's limit even when they update; the hourly recount corrects it |
| `returns` | Without `returns`, an action returns `{ inserted: { <as>: <id> } }` for named inserts, else `{}` |
| `notify` | After the commit, through `sendNotification` as a manager (the action decided who may notify), only when push notifications are on for the app's owner; `{"role": "<role>"}` sends to that role's members (at most 50) |

Not built yet: the `schedule`, `cancel` and `email` steps (with Jobs, E-4, refused at publish until
then), an Activity tab view filtered by action and person, and the AXCRM example on the Integration
Lab.

