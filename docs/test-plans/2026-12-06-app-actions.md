# Actions, queries and grants (App Data): test plan

Hands-on browser test plan for **Actions**, the second phase of App Data
(`docs/specs/2026-12-06-app-actions.md`), written to hand to Claude Cowork.

Apps with tables can now declare **actions** in `formelab.json`: named operations like "move a lead
to the next stage" that the server runs with fixed checks (who may run them, allowed moves,
conditions on the row and other tables) and fixed steps, all or nothing. The app's screens run them
with `formelab.actions.run`, AI tools get one tool per action, and Gmail automations can run them as
the `system` role. **Named queries** (`formelab.queries.run`) give business-level searches that only
ever return what the person may see. **Grants** let an admin share one lead with one person for a
few days. Every run, and every refused run, is logged; the values of chosen columns are kept in the
row's history. Once an app has actions, AI tools no longer get the generic create, update and delete
tools. Everything is behind the **Tables (App Data)** feature, off by default.

Not in this phase (don't test): the `schedule` and `email` steps (they come with scheduled jobs),
an Activity tab view of runs, copying kv records into tables.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `RN-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts and the test app below, with made-up data (names like "Test Lead 1"). Never type a real person's name, email or phone number.
- After anything that saves (running an action, granting, publishing, changing a role), reload the page and confirm the change stuck with **Select table**. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. An error the Action test page prints in its Result box (`Error precondition_failed: ...`) is expected where the case says so, and isn't a console error.
- The Action test page shows the signed-in person at the top. Check it before each case that names a person.
- Never paste a password, token or code into notes or chat.
- If a case can't be run (no second account, no AI tool, feature off), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** locally with `npx wrangler d1 migrations apply launchpad --env dev --local`, then
> `npx wrangler dev --env dev --var DEV_USER:<email>`, which has its own local tables database
> (`APPDATA_0`). Restart with another `DEV_USER` to act as another person. Or on staging once
> `formelab-staging-appdata-0` exists and is bound as `APPDATA_0` in `[env.staging]`, with migration
> `0035_app_data.sql` applied. Never production.

### Accounts

| Name | Role in Action test | Notes |
|---|---|---|
| **Owner** | Owns the app | Publishes |
| **Editor** | Editor of the app | A Formelab account |
| **Admin** | Role `admin` (set by Owner) | In allowed emails |
| **Agent** | Role `agent` (the default role) | In allowed emails |
| **Agent 2** | Role `agent` | In allowed emails |
| **Outsider** | Not listed on the app | For "can't open" and grants |

### Feature flags (admin panel, Features)

- `app_tables` (**Tables (App Data)**): **Off**, with Owner added by name.
- `app_mcp` (**Each app's address for AI tools**): on for Owner, for section 8.
- `notifications` (**Push notifications**): on for Owner, for NT cases. Admin and Agent 2 turn on notifications for Action test on the device they test with (the app's own button isn't in this fixture: run `formelab.notifications.subscribe()` in the console).

### Test app (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Action test** | As Owner, upload a zip of `docs/test-plans/fixtures/app-actions/` (`index.html` and `formelab.json`) to `qa/action-test`, then answer **Publish anyway** to the invite question. Allowed emails: Admin, Agent, Agent 2. Editors: Editor. In the app's console as Owner, run `formelab.roles.set("<Admin's email>", "admin")` | Everything |
| **Table test** | From the Tables test plan (`qa/table-test`) | Regression |

The Action test page: type a name in **Action, query or table name** (the list suggests them), write
JSON in the big box, and press a button. **Run action** runs the action with that JSON as its input;
**Run action, confirmed** adds `confirm: true`; **Run query** runs a named query with the JSON as its
params; **Select table** runs `formelab.db.select` with the JSON as the query; **History** and **Who
has access** take `{"id": "<row id>"}`. The result, or `Error <code>: <message>`, shows under **Result**.

Test data: as Owner, open the console on Action test and run
`formelab.db.insert("leads", {display_name: "Test Lead 1", assigned_to: "<Agent>"})`, the same for
"Test Lead 2" (Agent), "Test Lead 3" (Agent 2) and "Test Lead 4" (no `assigned_to`). Copy their ids.

## 3. Publishing

| ID | Steps | Expected |
|---|---|---|
| `PB-01` | Publish the fixture as in Setup. | Publishes. The app's Activity shows the publish; its details list the actions that were added. |
| `PB-02` | Change `update_lead_stage`'s transition so `"new": ["sold"]`, zip and upload. | Refused with `rules_invalid`, naming `actions.update_lead_stage.require[0].transition.allowed.new must list values of stage`. The live app is unchanged. |
| `PB-03` | Change `add_lead_note`'s insert to `"text": "{{input.nope}}"`. Upload. | Refused: `{{input.nope}} isn't a value this action has.` |
| `PB-04` | Remove `"destructive": true` from `delete_lead`. Upload. | Refused: it deletes rows, so it must say `"destructive": true`. |
| `PB-05` | In `create_lead_from_email`, add `"admin": "all"` to its roles. Upload. | Refused: the `email` input holds Gmail data, which only actions run by automations can take. |
| `PB-06` | In `add_lead_note`, set the note's text to `"{{subject.prospect_email}}"`. Upload. | Refused: it uses Gmail data, which can only go into columns marked `"source": "gmail"`. |
| `PB-07` | Rename `add_lead_note` to `create_leads`. Upload. | Refused: the same name as a tool Formelab makes for the app's tables. |
| `PB-08` | Add a step `{"schedule": "reminder", "subject": "x", "at": "{{now}}"}` to `add_lead_note`. Upload. | Refused: the schedule step comes with scheduled jobs, which Formelab doesn't have yet. |
| `PB-09` | Set `"timezone": "Mars/Olympus"`. Upload. | Refused: timezone must be a time zone name. |
| `PB-10` | As Editor, change `add_lead_note`'s description and publish. Then, as Owner, open the app's Activity. | Publishes. The Activity line for Editor's publish lists `add_lead_note` as changed. |

## 4. Running actions

| ID | Steps | Expected |
|---|---|---|
| `RN-01` | As Agent, run `update_lead_stage` with `{"lead_id": "<Test Lead 1>", "stage": "won"}`. | `Error precondition_failed: A lead can't move from new to won.` Select leads: Test Lead 1 is still `new`. |
| `RN-02` | As Agent, run `update_lead_stage` with `{"lead_id": "<Test Lead 1>", "stage": "lost"}`. | `Error precondition_failed: Say why the lead was lost.` |
| `RN-03` | As Agent, run `update_lead_stage` with `{"lead_id": "<Test Lead 1>", "stage": "contacted", "reason": "Called back"}`. | Result has `ok: true`, `result.lead` with `stage: "contacted"`, `_version: 2`, `updated_by` Agent, and `result.day` is today's date in New York. Select notes: one note "Stage: new to contacted. Called back". |
| `RN-04` | As Agent, run `update_lead_stage` on Test Lead 2 with `{"stage": "contacted"}` (no reason). | Works. Select notes: no new note (the note step only runs with a reason). |
| `RN-05` | As Agent, run `add_lead_note` with `{"lead_id": "<Test Lead 3>", "text": "x"}` (Agent 2's lead). | `Error not_found`, as if the lead didn't exist. Nothing saved. |
| `RN-06` | As Agent, run `add_lead_note` on Test Lead 1 with `{"text": "Test note"}` added. Then, in the console, run `formelab.db.insert("notes", {lead_id: "<Test Lead 1>", text: "direct"})`. | The action works and returns `result.note`. The direct insert fails with `not_allowed`: agents can only add notes through the action. |
| `RN-07` | As Agent, run `assign_lead` with `{"lead_id": "<Test Lead 1>", "assignee": "<Agent 2>"}`. | `Error not_allowed: You can't run assign_lead in this app.` |
| `RN-08` | As Admin, run `assign_lead` on Test Lead 4 with `"assignee": "stranger@example.com"`, then with Admin's own email, then with Agent 2. | First: `precondition_failed: stranger@example.com isn't an agent in this app.` Second: the same message for Admin (not an agent). Third: works; the result is the lead with `assigned_to` Agent 2. |
| `RN-09` | As Agent, run `add_lead_note` with `{"lead_id": "<Test Lead 1>", "text": 5}`, then with `{"lead_id": "<Test Lead 1>", "text": "x", "extra": 1}`, then run `nope`. | `invalid_input` naming `text`; `invalid_input` naming `extra`; `not_found: This app has no action called "nope".` |
| `RN-10` | As Owner, run `create_lead_from_email` with `{"thread": "qa"}`. | `Error not_allowed`: even the owner can't run an automation-only action. |
| `RN-11` | As Admin, run `delete_lead` on Test Lead 4 with **Run action**. Then with **Run action, confirmed**. | First: `Error confirm_required: delete_lead can't be undone, so it needs confirm: true.` Second: works; Select leads no longer has Test Lead 4. |
| `RN-12` | As Admin, note a note's id from Select notes. Run `touch_and_fix_note` with Test Lead 2's id and `"note_id": "r_aaaaaaaaaaaaaaaaaaaa"`. | `Error not_found: Step 2 of touch_and_fix_note found no notes row ...`. Select leads: Test Lead 2's name is unchanged (not "Touched"). |
| `RN-13` | As Agent, run `schedule_showing` on Test Lead 1 with `{"at": 1893456000000}`. Run it again. | First works: a showing, and Test Lead 1 is `showing`. Second: `precondition_failed: This lead already has a showing waiting for an answer.` |
| `RN-14` | Open Action test as Agent in two browser tabs on Test Lead 2 (`contacted`). In both, prepare `update_lead_stage` with `"stage": "showing"`, then press Run in both as fast as you can. | One works. The other answers `conflict` (changed by someone else while it ran) or `precondition_failed` (can't move from showing to showing). Test Lead 2 is `showing` once, `_version` went up by one. |
| `RN-15` | As Agent, type `k-1` in **Idempotency key** and run `update_lead_stage` on Test Lead 2 with `{"stage": "applied", "reason": "r"}`. Press Run again with the same key. | First works. Second returns `repeated: true` with the same result. Select notes: only one "Stage: showing to applied" note. |
| `RN-16` | With the same key, run `add_lead_note`. | `invalid_input: add_lead_note doesn't take an idempotency_key.` |
| `RN-17` | As Agent, run `release_lead` on Test Lead 1 without a reason, then with `{"reason": "Moving away"}`. | First: `invalid_input` naming `reason`. Second works. As Admin, Select leads: Test Lead 1 has no `assigned_to`; Select notes: "Handed back by <Agent>: Moving away". As Agent, Select leads: Test Lead 1 is gone from the list. |

## 5. Audit and history

| ID | Steps | Expected |
|---|---|---|
| `AU-01` | As Owner, **History** on leads with `{"id": "<Test Lead 1>"}`. | Newest first, including `op: "action:update_lead_stage"` by Agent with `vals: {"stage": ["new", "contacted"]}`, `outcome: "ok"`, and the two refused runs from RN-01 and RN-02 with `outcome: "precondition_failed"` and no `vals`. Each says `via: "app"`. |
| `AU-02` | History on leads with Test Lead 3's id. | A line `action:add_lead_note` by Agent with `outcome: "not_found"` (RN-05). |
| `AU-03` | History on leads with Test Lead 1's id, and find the `assign_lead` line. | RN-07's refusal: `op: "action:assign_lead"`, actor Agent, `outcome: "not_allowed"`, no `vals`. |
| `AU-04` | As Agent, History on leads with Test Lead 2's id. | `not_allowed: Only the app's owner and editors can see a row's history.` |

## 6. Named queries

| ID | Steps | Expected |
|---|---|---|
| `QY-01` | As Agent, run query `search_leads` with `{}`. | Only Agent's leads, each with `display_name`, `stage`, `assigned_to` and the system columns, never `prospect_email`. |
| `QY-02` | As Agent, run `search_leads` with `{"stage": "showing"}`, then `{"name": "Test Lead 2"}`. | Only matching leads of Agent's. A left-out param doesn't filter. |
| `QY-03` | As Admin, run `search_leads` with `{}`. | Every lead. |
| `QY-04` | As Agent, run `pipeline` with `{}`. | A list of stages with counts for Agent's leads only. |
| `QY-05` | Run `search_leads` with `{"stage": "sold"}`, then `{"color": "red"}`. | `invalid_input` naming `stage`; `invalid_input` naming `color`. |
| `QY-06` | As Owner, turn on the app's public link. In a private window, open it and run `search_leads`. | The top says "Not signed in (public link)". `Error not_allowed`: guests can't read leads. Turn the public link off. |

## 7. Grants

| ID | Steps | Expected |
|---|---|---|
| `GR-01` | As Agent 2, Select leads. | Only Agent 2's leads. Not Test Lead 2. |
| `GR-02` | As Agent, run `grant_leads_access` with `{"id": "<Test Lead 2>", "email": "<Agent 2>", "days": 3}`. | `not_allowed: You can't share leads rows in this app.` |
| `GR-03` | As Admin, run it with Outsider's email. | `invalid_input`: Outsider can't open this app; add them first. |
| `GR-04` | As Admin, run it with Agent 2 and `"days": 31`. | `invalid_input` naming `days` (at most 30). |
| `GR-05` | As Admin, run it with `{"id": "<Test Lead 2>", "email": "<Agent 2>", "level": "read", "days": 3, "reason": "Cover this week"}`. As Agent 2, Select leads. | The result names the grant with `expires_at` 3 days ahead. Agent 2 now sees Test Lead 2. |
| `GR-06` | As Agent 2, run `add_lead_note` on Test Lead 2. | `not_allowed`: read access doesn't let them run actions. |
| `GR-07` | As Admin, grant again with `"level": "write"`. As Agent 2, run `add_lead_note` on Test Lead 2. | Works. |
| `GR-08` | As Admin, **Who has access** on `leads` with `{"id": "<Test Lead 2>"}`. As Agent, the same. | Admin: one entry for Agent 2, `level: "write"`, `granted_by` Admin, the reason. Agent: `not_allowed`. |
| `GR-09` | As Admin, run `revoke_leads_access` with `{"id": "<Test Lead 2>", "email": "<Agent 2>"}`. As Agent 2, Select leads. | `revoked: true`. Test Lead 2 is gone from Agent 2's list. History on Test Lead 2 (as Owner) shows the grants and the revoke. |
| `GR-10` | As Admin, grant Agent 2 again. As Owner, remove Agent 2 from the app. As Agent 2, reload. | Agent 2 can't open the app at all, so the grant gives nothing. |

## 8. AI tools on the app's address

Connect Claude (or another AI tool) to Action test's address for AI tools (its settings page,
**Use with your AI**), signed in as Agent. Ask Claude to show raw tool results.

| ID | Steps | Expected |
|---|---|---|
| `AI-01` | Ask Claude to list its tools for this app. | Actions Agent may run (`update_lead_stage`, `add_lead_note`, `release_lead`, `schedule_showing`), the queries (`search_leads`, `pipeline`), and `get_`/`count_` tools for each table and `search_notes`, `search_showings`. No `create_`, `update_` or `delete_` table tools, no `assign_lead`, `delete_lead`, `create_lead_from_email` or grant tools. |
| `AI-02` | Ask Claude to show the inputs of `update_lead_stage`. | `lead_id`, `stage` (with its allowed values), `reason`, and `idempotency_key`. It's not marked destructive. |
| `AI-03` | Ask Claude: "Move Test Lead 2 back to contacted." Then: "Move Test Lead 2 to won." | First: Claude runs `update_lead_stage` and reports the app's message, "A lead can't move from applied to contacted." Nothing changes. Second: it works; Test Lead 2 is `won`. |
| `AI-04` | Ask Claude to add the note "AI test note" to one of Agent's leads. Then, as Owner, History on that lead. | The note exists. History shows `action:add_lead_note` with `via: "ai"` and the tool's name. |
| `AI-05` | Ask Claude to find Agent's leads in stage `showing` and to show the raw rows. | Claude uses `search_leads`. No `prospect_email` anywhere. |
| `AI-06` | Connect again choosing read-only, and list the tools. | Only `search_leads`, `pipeline` and the `get_`/`count_`/`search_` table tools. No actions. |
| `AI-07` | Connect as Admin and list the tools. | Also `assign_lead`, `delete_lead` (marked destructive), `grant_leads_access` and `revoke_leads_access`. Still no `create_lead_from_email`. |

## 8b. Gmail automations running an action

Staging only (Gmail can't be tested with `wrangler dev`): mark these Blocked when testing locally.
Use the Lead inbox setup from the Gmail automations test plan (Owner's joinax.com mailbox connected,
`gmail` on for Owner, `gmail_live_send` **off**), and publish Action test with this added to its
`formelab.json` (then approve the automations on the Gmail page and give Action test the mailbox with
read and background on):

```json
"automations": {
  "new_lead": {
    "on": "gmail.message",
    "match": { "subject": "QA action lead" },
    "extract": { "name": "Name:\\s*(.+)" },
    "action": { "name": "create_lead_from_email", "input": { "thread": "{{message.thread_id}}", "email": "{{message.from_email}}", "name": "{{name}}" } }
  }
}
```

| ID | Steps | Expected |
|---|---|---|
| `GA-01` | From Lead sender, email Owner's mailbox with subject `QA action lead 1` and body `Name: Test Prospect`. Wait up to 2 minutes. As Admin, run `search_leads` with `{"name": "Test Prospect"}`, then Select leads with `{"where": {"display_name": "Test Prospect"}}`. | One lead, `created_by` `formelab:automation:new_lead`; the Select shows `prospect_email` (Admin's page reads it, AI tools never do). The Gmail page shows the run as done. |
| `GA-02` | Change the automation's `name` input to `"{{message.body}}"` and publish. | Refused: the input holds the email's own text, which only goes into inputs marked `"source": "gmail"`. |
| `GA-03` | Change the automation's action to `add_lead_note` and publish. | Refused: add_lead_note must give `"system": "all"` to be run by an automation. |

## 8c. Notifications from actions

| ID | Steps | Expected |
|---|---|---|
| `NT-01` | As Admin, run `assign_lead` on a lead with `"assignee": "<Agent 2>"`. | Agent 2's device gets "New lead: <the lead's name>". The action's result came back before or without waiting for it. |
| `NT-02` | As Agent 2, run `release_lead` on that lead with a reason. | Admin's device gets "Lead handed back: <name>" with the reason. |
| `NT-03` | Turn the **Push notifications** feature off for Owner and repeat NT-01. | The action still works; no notification arrives and nothing fails. Turn it back on. |

## 9. Docs

| ID | Steps | Expected |
|---|---|---|
| `DC-01` | As Owner, open `/_platform/guide.md`. | Section 4 has **Actions, queries and grants** after Tables, with the example, every part, the SDK calls and error codes. Tables' AI tools bullet says actions replace the generic writes. No em dashes. |
| `DC-02` | As Outsider (no Tables feature), open the guide. | No Actions section. |
| `DC-03` | Admin panel, Changelog. | The 2026-12-06 entry describes Actions and links this test plan. |

## 10. Phone width, keyboard, screen reader, themes

Actions have no new Formelab screens: these check the parts that changed around them.

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | At 375 px wide, open the admin panel's **Test plans** and open this plan. | The cases table fits or scrolls inside itself; Pass, Fail and Blocked controls are reachable. |
| `UX-02` | With the keyboard only, upload the PB-02 zip from the dashboard. | The refusal message is reachable and read without a mouse; focus isn't lost. |
| `UX-03` | With VoiceOver or NVDA, upload the PB-02 zip. | The refusal is announced with the exact problem. |
| `UX-04` | Switch the web app between light and dark mode and repeat UX-02. | The refusal is readable in both. |

## 11. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Open Table test (no actions). As Agent, Insert and Update a lead with `formelab.db`. | Works as before: `own` writes are allowed there. |
| `RG-02` | Connect Claude to Table test as Agent and list the tools. | `create_leads` and `update_leads` are still there (no actions, so generic tools stay). |
| `RG-03` | In Action test, add `"mcp": {"generic": true}` and publish. Connect Claude as Owner and list the tools. | The generic `create_`, `update_` and `delete_` table tools are back, next to the actions. Remove it again. |
| `RG-04` | As Owner on Table test, History on any lead. | Works as before; the lines now also have `outcome: "ok"`. |
| `RG-05` | Publish Table test again unchanged. | Publishes without any question. |
| `RG-06` | Open any app without tables; use `formelab.kv`. | Works as before. |

## 12. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Where tested: wrangler dev | staging

Failure
  Case: RN-05
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: GA-01
  Missing: no staging mailbox
```

Severity guide: **blocker** lets someone run an action their role doesn't allow, change or see a row
that isn't theirs (or shared with them), shows a Gmail column to an AI tool, saves part of an action,
runs an automation-only action as a person, or breaks an existing feature. **Major** is a wrong result
or error, a missing audit line, a change that doesn't survive a reload, or a refusal that can't be
read with the keyboard or a screen reader. **Minor** is a confusing message or small wrong behavior.
**Cosmetic** is looks only.
