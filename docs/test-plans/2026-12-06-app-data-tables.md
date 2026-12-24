# Tables (App Data): test plan

Hands-on browser test plan for **Tables**, the first phase of App Data
(`docs/specs/2026-12-06-app-data-tables.md`), written to hand to Claude Cowork.

Apps can now declare tables in `formelab.json` (`"tables"`) and use them with `formelab.db`: rows
with typed columns, links between tables, filters, sorting, paging, counts, and all-or-nothing
batches. The server decides what each person may see and change from the app's access rules
(`all`, `own` or `none` per role, `readonly` and `hidden` columns), and records who changed what
(never the values). Publishing a new `formelab.json` adds tables and columns; removing ones that hold
data asks the app's owner first and keeps the data 30 days. The app's address for AI tools gets
tools per table, and columns that come from Gmail never reach AI tools. Everything is behind the new
**Tables (App Data)** feature, off by default.

Gmail automations can also save into a table (`"save": {"table": ...}`), adding a row per new lead
and updating it on replies, with the email's text kept in columns AI tools never see.

Not in this phase (don't test): copying kv records into tables, export, scheduled jobs, Actions.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `RD-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts and the test apps below, with made-up data (names like "Test Lead 1", addresses like "1 Test St"). Never type a real person's name, email or phone number.
- After any action that saves (Insert, Update, Delete, Batch, publishing, changing a role), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. An error the Table test page prints in its Result box (`Error not_allowed: ...`) is expected where the case says so, and isn't a console error.
- The Table test page shows the signed-in person at the top. Check it before each case that names a person.
- Never paste a password, token or code into notes or chat.
- If a case can't be run (no second account, no AI tool, feature off), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** locally with `npx wrangler d1 migrations apply launchpad --env dev --local`, then
> `npx wrangler dev --env dev --var DEV_USER:<email>`, which has its own local tables database
> (`APPDATA_0`). Restart with another `DEV_USER` to act as another person. Or on staging
> (`formelab-staging.com`, see `docs/staging.md`), where the tables database is already bound and
> migrated, so there's nothing to set up there. Never production.

### Accounts

| Name | Role in Table test | Notes |
|---|---|---|
| **Owner** | Owns the app | Publishes, confirms removals |
| **Editor** | Editor of the app | A Formelab account |
| **Admin** | Role `admin` (set by Owner) | In allowed emails |
| **Agent** | Role `agent` (the default role) | In allowed emails |
| **Agent 2** | Role `agent` | In allowed emails |
| **Outsider** | Not listed on the app | For "can't open" |

### Feature flags (admin panel, Features)

- `app_tables` (**Tables (App Data)**): **Off**, with Owner added by name. It follows the app's owner, so everyone using Owner's app gets it.
- `app_mcp` (**Each app's address for AI tools**): on for Owner, for section 8.

### Test apps (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Table test** | As Owner, upload a zip of `docs/test-plans/fixtures/app-data/` (`index.html` and `formelab.json`) to `qa/table-test`, then answer **Publish anyway** to the invite question. Allowed emails: Admin, Agent, Agent 2. Editors: Editor. In the app, open the browser console and run `formelab.roles.set("<Admin's email>", "admin")` as Owner | Almost everything |
| **Plain app** | Any app in `qa` that uses `formelab.kv` with records in its `formelab.json` | Regression |

The Table test page: pick a table, put a row id in **Row id** where needed, write JSON in the big
box, and press a button. The result, or `Error <code>: <message>`, shows under **Result**.
For **Update**, the JSON is either the values (`{"stage": "won"}`) or
`{"values": {...}, "ifVersion": 2}`.

## 3. Turning tables on, and publishing

| ID | Steps | Expected |
|---|---|---|
| `TS-01` | In the admin panel, Features, find **Tables (App Data)**. | It's listed with a plain description, set to Off. Owner is listed as having it by name. |
| `TS-02` | As Editor (who doesn't have the feature by name), open Table test and press **Select** on properties with `{}`. | It works: the feature follows the app's owner. Result: `{"rows": [], "next": null}`. |
| `TS-03` | As Owner, remove yourself from the feature (by name), then publish Table test again (same zip). | Publishing is refused with "This app declares tables, which aren't available to it yet." and a plain fix. The live app is unchanged. Add Owner back afterwards. |
| `TS-04` | While Owner doesn't have the feature (step in TS-03), open Table test and press **Select**. | `Error not_available: Tables aren't available to this app.` Add Owner back and the same Select works. |
| `TS-05` | As Owner, change `formelab.json` so `leads.stage.type` is `"varchar"`, zip and upload. | Refused with `formelab.json: tables.leads.columns.stage.type is "varchar". Use "text", ...`. Nothing changes. |
| `TS-06` | Upload a `formelab.json` with a table named `lead` and a record type named `lead`. | Refused: `"lead" is both a record type and a table. Give them different names.` |

## 4. Reading

Start as Admin. Insert test data first (each with **Insert**):
properties `{"name": "1 Test St"}` and `{"name": "2 Test Ave"}`; leads
`{"display_name": "Test Lead 1", "assigned_to": "<Agent>", "stage": "new", "score": 10}`,
`{"display_name": "Test Lead 2", "assigned_to": "<Agent>", "stage": "contacted", "score": 50}`,
`{"display_name": "Test Lead 3", "assigned_to": "<Agent 2>", "stage": "won", "score": 90, "private_note": "test note"}`.
Copy a property id and Test Lead 1's id from the results.

| ID | Steps | Expected |
|---|---|---|
| `RD-01` | As Admin, Select leads with `{}`. | 3 rows, newest first, each with `id` (`r_` and 20 letters and digits), `created_at`, `updated_at`, `created_by` (Admin), `updated_by`, `_version: 1`, and every column, including `private_note` on Test Lead 3. `next` is null. |
| `RD-02` | Select leads with `{"where": {"stage": {"in": ["new", "contacted"]}}, "order": ["stage"]}`. | Test Lead 2 (contacted) then Test Lead 1 (new). |
| `RD-03` | Select leads with `{"where": {"score": {"gte": 20, "lt": 90}}}`, then `{"where": {"display_name": {"prefix": "Test Lead"}}}`, then `{"where": {"last_contact": {"null": true}}}`. | Only Test Lead 2; all 3; all 3. |
| `RD-04` | Select leads with `{"order": ["score"]}`. | `Error bad_request`: score can't be sorted on because it isn't the first column of an index, with a hint to add an index. |
| `RD-05` | Select leads with `{"order": ["-created_at"], "limit": 2}`, then again adding `"after": "<the next value>"`. | First page: 2 rows and a long `next`. Second page: the third row and `next: null`. No row twice. |
| `RD-06` | Repeat the second call with one character of `after` changed. | `Error bad_request: after isn't a cursor from this query...` |
| `RD-07` | Update Test Lead 1 with `{"property_id": "<property id>"}`. Then Select leads with `{"include": {"property": "property_id"}}`. | Test Lead 1 has `property` with the property's row; the others have `property: null`. |
| `RD-08` | Insert two notes for Test Lead 1 (`{"lead_id": "<id>", "text": "Test note A"}` and `B`). Select leads with `{"include": {"notes": {"from": "notes", "by": "lead_id", "limit": 1, "order": ["-created_at"]}}}`. | Test Lead 1 has `notes` with only Test note B; the others have `notes: []`. |
| `RD-09` | Count leads with `{}`, then `{"group": "stage"}`. | `3`; then a list with one entry per stage and its count. |
| `RD-10` | Get leads with Test Lead 1's id and `{}`, then with a made-up id `r_aaaaaaaaaaaaaaaaaaaa`. | The row; then `null`. |
| `RD-11` | Select leads with `{"where": {"stage\" OR 1=1 --": "x"}}`, and with `{"where": {"display_name": "'); DROP TABLE x; --"}}`. | First: `Error bad_request` naming the bad column. Second: no rows, no error. Select leads again: all 3 rows are still there. |

## 5. Writing

| ID | Steps | Expected |
|---|---|---|
| `WR-01` | As Admin, Insert leads `{"display_name": "Test Lead 4"}`. | The new row with `stage: "new"`, `opted_out: false` (the defaults), `_version: 1`, `created_by` Admin. |
| `WR-02` | Insert leads `{"stage": "maybe"}`, then `{"score": 101}`, then `{"assigned_to": "not-an-email"}`, then `{"nope": 1}`. | Each refused with `bad_request` naming the column and the rule, for example `leads.stage: it must be one of new, contacted, showing, won, lost.` Nothing saved. |
| `WR-03` | Insert notes `{"text": "Test"}` (no lead). | `Error bad_request: notes.lead_id is required.` |
| `WR-04` | Update Test Lead 4 with `{"values": {"stage": "contacted"}, "ifVersion": 1}`. Press Update again with the same JSON. | First: the row with `stage: "contacted"`, `_version: 2`. Second: `Error conflict: This leads row was changed by someone else since you read it.` |
| `WR-05` | Update Test Lead 4 with `{"_version": 9}`, then `{"prospect_email": "test@example.com"}`. | `not_allowed`: `_version is set by Formelab and can't be written.`; then `not_allowed` saying the column holds data from Gmail, which only the app's automations can write. |
| `WR-06` | Insert leads `{"inquiry_thread": "qa-thread-1"}` twice. | First works. Second: `Error duplicate: Another leads row already has this inquiry_thread.` |
| `WR-07` | Batch with `[{"insert": "notes", "values": {"lead_id": "<Test Lead 4 id>", "text": "Batch note"}}, {"update": "leads", "id": "<Test Lead 4 id>", "values": {"stage": "won"}, "ifVersion": 1}]`. | `Error conflict: Write 2 (nothing was saved): ...`. Select notes: no "Batch note". Test Lead 4 is still contacted. |
| `WR-08` | Repeat WR-07 with `"ifVersion": 2`. | Two results. The note exists and Test Lead 4 is won. |
| `WR-09` | Delete properties with the property id from RD-07. Then Get Test Lead 1. | The delete works; Test Lead 1's `property_id` is now null (`set_null`). |
| `WR-10` | Delete Test Lead 1. Select notes. | Its notes are gone too (`cascade`). |
| `WR-11` | As Owner, History on leads with Test Lead 4's id. | Newest first: an update by Admin with `columns: ["stage"]`, another with `["stage"]`, and the insert. Each with `via: "app"`. No values (no "contacted", no "won") anywhere in the result. |

## 6. Access by role

| ID | Steps | Expected |
|---|---|---|
| `AC-01` | As Agent, Select leads with `{}`. | Only the leads assigned to Agent. No `private_note` on any row. |
| `AC-02` | As Agent 2, Select leads. | Only Test Lead 3. No `private_note`. |
| `AC-03` | As Agent, Get Test Lead 3's id. | `null`, as if it didn't exist. |
| `AC-04` | As Agent, Insert leads `{"display_name": "Agent Lead"}`. | Works; `assigned_to` is Agent's email. Select as Agent 2: it isn't there. |
| `AC-05` | As Agent, Insert leads `{"display_name": "x", "assigned_to": "<Agent 2>"}`. Then Update Agent Lead with `{"assigned_to": "<Agent 2>"}`. | Both `not_allowed`: rows must stay Agent's own. |
| `AC-06` | As Agent, Update Agent Lead with `{"inquiry_thread": "qa"}`, then `{"private_note": "x"}`. | Both `not_allowed: Your role can't change leads.inquiry_thread.` (then `private_note`). |
| `AC-07` | As Agent, Update Test Lead 3 (Agent 2's) with `{"stage": "lost"}`. | `Error not_found`. Test Lead 3 is unchanged (check as Admin). |
| `AC-08` | As Agent, Delete Agent Lead. | `not_allowed: You can't delete leads rows in this app.` |
| `AC-09` | As Agent, Insert notes for Agent Lead, then for Test Lead 3. | First works. Second: `not_allowed` (the lead isn't Agent's). |
| `AC-10` | As Agent, Insert properties `{"name": "x"}`. Select properties. | `not_allowed`; the Select lists the properties (agents read all). |
| `AC-11` | As Agent, History on leads with Agent Lead's id. | `not_allowed: Only the app's owner and editors can see a row's history.` |
| `AC-12` | As Editor, Select leads, then Update Test Lead 3 with `{"stage": "showing"}`. | Every lead, with `private_note`; the update works. |
| `AC-13` | As Owner, turn on the app's public link. In a private window (not signed in), open it and Select properties, then Select leads, then Insert properties `{"name": "x"}`. | The top says "Not signed in (public link)". Properties are listed, without `created_by` or `updated_by`. Leads: `not_allowed`. Insert: `sign_in_required`. |
| `AC-14` | As Owner, remove Agent 2 from the app. As Agent 2, reload Table test. | Agent 2 can't open the app any more. |
| `AC-15` | As Outsider, open Table test's address. | Outsider can't open it, as for any app not shared with them. |

## 7. Changing tables on publish

Use the fixture's `formelab.json`, changed as each case says, zipped with `index.html`, uploaded as
Owner to `qa/table-test` unless it says Editor.

| ID | Steps | Expected |
|---|---|---|
| `CH-01` | Add to leads' columns `"budget": {"type": "integer", "default": 0}` and to its indexes `["budget"]`. Publish. Select leads with `{"order": ["budget"]}`. | Publishes without a question. Every existing lead has `budget: 0`, and sorting by budget works. |
| `CH-02` | Add a column `"must": {"type": "text", "required": true}` to leads. Publish. | Refused: the new column is required but has no default, and leads already has rows. The live app is unchanged (reload it). |
| `CH-03` | Change `display_name`'s `max` to `5`. Publish. | Refused naming how many rows are longer than 5 characters. |
| `CH-04` | Change `score`'s type to `"text"`. Publish. | Refused: changing the type of leads.score isn't supported yet, with the add-a-new-column hint. |
| `CH-05` | As Editor, remove the `score` column and publish. | Refused: only the app's owner can publish a change that removes data, naming the column. |
| `CH-06` | As Owner, remove the `score` column and the whole `notes` table, and publish. | A dialog: "This publish removes data", listing "the column leads.score and its values" and "the table notes and its N rows", saying it's kept 30 days, with **Cancel** (focused first) and **Remove and publish**. |
| `CH-07` | Press **Cancel**. Reload Table test, Select leads. | Nothing published: rows still have `score`. |
| `CH-08` | Upload again and press **Remove and publish**. Select leads, then Select notes. | Published. Leads no longer have `score`. Notes: `Error bad_request: This app has no table called "notes"...` |
| `CH-09` | Publish the original fixture `formelab.json` again. In the dialog, press **Remove and publish**. Select leads and notes. | The dialog lists only "the column leads.budget and its values" (added in `CH-01`, not in the original file). After publishing, leads have no `budget`, and `score` values and the notes are back as they were. |
| `CH-10` | Ask Claude (Formelab connector) to publish a version of Table test without the `score` column. | Claude reports that publish answered `confirm_schema`, says what would be removed, and asks before publishing again. Answer no: nothing changes. |

## 8. AI tools on the app's address

Connect Claude (or another AI tool) to Table test's address for AI tools (its settings page,
**Use with your AI**), signed in as Agent. Ask Claude to show raw tool results.

| ID | Steps | Expected |
|---|---|---|
| `AI-01` | Ask Claude to list its tools for this app. | Among them: `search_leads`, `get_leads`, `count_leads`, `create_leads`, `update_leads`, `search_properties`, `get_properties`, `count_properties`, `search_notes`, `get_notes`, `count_notes`, `create_notes`. No `delete_leads`, no `create_properties`. |
| `AI-02` | Ask Claude to show the input fields of `create_leads` and `search_leads`, then to search leads and show the raw rows. | `prospect_email` (a Gmail column) isn't in the inputs or in any row. |
| `AI-03` | Ask Claude: "How many of my leads are in each stage?" | Claude uses `count_leads` with `group: "stage"` and answers with Agent's leads only. |
| `AI-04` | Ask Claude to add a lead called "AI Test Lead". Check in the browser as Agent. | The row exists, assigned to Agent. As Owner, its History shows the insert with `via: "ai"` and the tool's name. |
| `AI-05` | Ask Claude to move Test Lead 3 (Agent 2's) to lost. | Claude reports it can't find that lead (not_found). Test Lead 3 is unchanged. |
| `AI-06` | Ask Claude to search leads where `prospect_email` is `test@example.com`. | The tool refuses: prospect_email isn't a column it can use. |
| `AI-07` | Connect again choosing read-only, and list the tools. | Only `search_`, `get_` and `count_` tools. |

## 8b. Gmail automations saving into tables

Staging only (Gmail can't be tested with `wrangler dev`): mark these Blocked when testing locally.
Use the Lead inbox setup from the Gmail automations test plan (Owner's joinax.com mailbox connected,
`gmail` on for Owner, `gmail_live_send` **off**), and publish Table test with this added to its
`formelab.json` (then approve the automations on the Gmail page and give Table test the mailbox
with read and background on):

```json
"automations": {
  "new_lead": {
    "on": "gmail.message",
    "match": { "subject": "QA table lead" },
    "extract": { "name": "Name:\\s*(.+)" },
    "save": { "table": "leads", "upsert_on": "inquiry_thread",
              "values": { "inquiry_thread": "{{message.thread_id}}", "display_name": "{{name}}", "prospect_email": "{{message.from_email}}", "assigned_to": "<Agent>" } }
  },
  "lead_reply": { "on": "gmail.reply", "save": { "table": "leads", "upsert_on": "inquiry_thread", "values": { "inquiry_thread": "{{message.thread_id}}", "stage": "contacted" } } }
}
```

| ID | Steps | Expected |
|---|---|---|
| `GT-01` | From Lead sender, email Owner's mailbox with subject `QA table lead 1` and body `Name: Test Prospect`. Wait up to 2 minutes. As Admin, Select leads with `{"where": {"display_name": "Test Prospect"}}`. | One row: `display_name` "Test Prospect", `prospect_email` Lead sender's address, `assigned_to` Agent, `created_by` `formelab:automation:new_lead`. |
| `GT-02` | Reply to that email from Lead sender. Wait, then Select again. | Still one row, now `stage: "contacted"`, `updated_by` `formelab:automation:lead_reply`. |
| `GT-03` | As Agent, ask Claude (connected to Table test) to show that lead. | Claude shows it without `prospect_email`. |
| `GT-04` | Change the automation so `display_name` is `"{{message.body}}"` and publish. | Refused: the value holds the email's own text, which only goes into columns marked `"source": "gmail"`. |

## 9. Docs

| ID | Steps | Expected |
|---|---|---|
| `DC-01` | As Owner, open `/_platform/guide.md` (or ask Claude to get the guide). | Section 4 has **Tables (`formelab.db`)** with the example, types, access, the SDK calls, error codes, and how changes and removals work. No em dashes. |
| `DC-02` | As Outsider (no Tables feature), open the guide. | No Tables section. |
| `DC-03` | Admin panel, Changelog. | The 2026-12-06 entry describes Tables and links this test plan. |

## 10. Phone width, keyboard, screen reader, themes

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | At 375 px wide, repeat CH-06 up to the dialog. | The dialog fits without sideways scrolling; the list wraps; both buttons are reachable. |
| `UX-02` | With the keyboard only, repeat CH-06: Tab to the upload, publish, then in the dialog use Tab and Enter. | Focus moves into the dialog, starts on Cancel, Escape closes it like Cancel, and focus returns to the upload control afterwards. |
| `UX-03` | With VoiceOver or NVDA, open the dialog. | It's announced as a dialog titled "This publish removes data", and the list of what's removed is read. |
| `UX-04` | Switch the web app between light and dark mode and open the dialog in each. | Readable in both, using the same colors as the other upload dialogs. |

## 11. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | Open Plain app; save and read its kv records as before. | Works as before. |
| `RG-02` | Publish Plain app again with a change. | Publishes without any tables question. |
| `RG-03` | Publish an app whose rules let people invite anyone (manage_roles), new. | The "People using this app can invite anyone" question still shows and works. |
| `RG-04` | Upload an app without `formelab.json` that saves data. | Still refused with the access rules dialog (rules_required). |
| `RG-05` | In Table test, open the console and use `formelab.kv`, `formelab.me()` and `formelab.roles.list()`. | All work as before. |
| `RG-06` | As Owner, delete Table test. Publish the fixture again to the same path. | The new app starts with empty tables (the old rows are gone). |
| `RG-07` | Connect Claude to Plain app's address for AI tools. | Its record tools are as before, with no table tools. |

## 12. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Where tested: wrangler dev | staging

Failure
  Case: AC-03
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: AI-01
  Missing: no AI tool connected
```

Severity guide: **blocker** lets someone see or change rows or columns their role doesn't allow,
shows a Gmail column to an AI tool, lets an editor remove data, loses data without the owner's
confirmation, runs text typed into a query as SQL, or breaks an existing feature. **Major** is a
wrong result or error, a change that doesn't survive a reload, or a dialog that can't be used with
the keyboard or a screen reader. **Minor** is a confusing message or small wrong behavior.
**Cosmetic** is looks only.
