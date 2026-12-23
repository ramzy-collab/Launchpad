# App status and activity: test plan

Hands-on browser test plan for four follow-ups from the AXCRM platform investigation
(`docs/specs/2026-12-05-axcrm-platform-investigation.md`, backlog B-5, E-7, E-10 and D-2), written
to hand to Claude Cowork.

- **`get_app_status`** (E-7): on each app's address for AI tools, the app's owner and editors get a
  tool that says whether the app's background work is healthy: which features are on; for Gmail,
  each automation's mode, whether it is paused, dead runs in a row and the last day's runs; whether
  the mailboxes the app uses are being checked and why not; any import going on; scheduled jobs
  waiting and failing; and file storage used. Counts, codes and times only. Editors see "the owner's
  mailbox" instead of the owner's address. Other roles don't get the tool.
- **Activity for changes the app's page makes** (E-10): each change and delete of the app's shared
  saved data (`formelab.kv`) shows in the app's Activity under the person, by key, never the value.
  Each person's own data (`formelab.kv.mine`) doesn't.
- **Activity for AI reads of sensitive tables** (E-10): reads by AI tools of tables marked
  `"audit_reads": true`, or holding columns made from email, show in Activity: the tool, how many
  rows, never values. Counting doesn't.
- **Safe merge and append** (B-5): Gmail automations that `merge` into or `append` to a record no
  longer lose a change when two mailboxes save the same record at once. Only the ordinary case can
  be checked in a browser; the race is covered by automated tests.
- D-2 is a wording fix in code comments and a spec, with nothing to test in a browser.

Not in this plan (don't test): the race itself, Activity for `formelab.db` writes (already in each
row's history), and owner opt-in for Gmail fields in AI tools (waits on the compliance review).

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `PA-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts and test apps below, with made-up data ("Test Lead", "1 Test St"). Never type real names, addresses or anything private.
- After any action that saves (Save, Delete, Add note, publishing, pausing an automation), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. An error the Status test page prints in its Result box (`Error not_allowed: ...`) is expected where the case says so, and isn't a console error.
- "Activity" means the app's settings page in Formelab (`https://app.formelab-staging.com`, open the app, **Activity** tab). Reload it before checking for a new entry.
- "Ask Claude" means a chat in the Claude account that has the app's address added as a custom connector, signed in as the person the case names. Quote Claude's tool result, not its summary, when a case fails.
- Never paste a password, token or sign-in code into notes or chat.
- If a case can't be run (no mailbox, no AI tool, feature off), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging (`formelab-staging.com`, see `docs/staging.md`), deployed from the branch
> under test. Or locally with `npx wrangler dev --env dev --var DEV_USER:<email>`, restarting with
> another `DEV_USER` to act as another person (no AI tool or Gmail there, so sections 5 and 6 are
> Blocked). Never production.

### Accounts

| Name | Role in Status test | Notes |
|---|---|---|
| **Owner** | Owns the app | Staging's `OWNER_EMAIL`. Has a joinax.com test mailbox to connect (section 6) |
| **Editor** | Editor of the app | `editor@formelab-staging.com` |
| **Agent** | Role `agent` (the default role) | `rep-a2@formelab-staging.com`, in allowed emails |
| **Agent 2** | Role `agent` | `rep-b@formelab-staging.com`, in allowed emails |
| **Lead sender** | Not on the app | Any test mailbox that plays the lead. Note its domain, written here `<lead domain>` |

One Claude account with custom connectors, used as each person in turn (remove and add the connector
to sign in as someone else).

### Feature flags (admin panel, Features)

- `app_tables` (**Tables (App Data)**): on for admins, with Owner added by name.
- `app_mcp` (**Each app's address for AI tools**): on for Owner.
- `gmail` (**Gmail**): on for Owner. Turned off only for case `ST-08`.
- `gmail_live_send`: **off**. Nothing in this plan sends a real email.
- `app_files` (**App Files**): on for Owner, for case `ST-10`.

### Test apps (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Status test** | In `docs/test-plans/fixtures/app-status/formelab.json`, replace `example\\.net` with `<lead domain>` (dots written `\\.`). Publish the folder as `qa/status` with Editor as an editor and Agent and Agent 2 in allowed emails. | Everything |
| **Jobs test** | The Scheduled jobs fixture (`docs/test-plans/fixtures/scheduled-jobs/`), as in that plan | `ST-09` |
| **File test** | The App Files fixture (`docs/test-plans/fixtures/app-files/`), with at least one file uploaded, as in that plan | `ST-10` |

## 3. Changes the app's page makes, in Activity

| ID | Steps | Expected |
|---|---|---|
| `PA-01` | As Agent, open Status test. Key `lead:1`, value `{"name": "Test Lead"}`, press **Save**. As Owner, open the app's Activity. | Result says "Saved lead:1". Activity has a new entry under Agent: `Changed "lead:1" in the app's data, in the app`. "Test Lead" appears nowhere in Activity. |
| `PA-02` | As Agent, press **Delete** with key `lead:1`. Check Activity. | Result says "Deleted lead:1". A new entry under Agent: `Deleted "lead:1" from the app's data, in the app`. |
| `PA-03` | As Agent, key `draft:1`, press **Save to my own data**. Check Activity. | Result says "Saved to your own data". No new Activity entry. |
| `PA-04` | As Agent, key `lead:2`, value `{"name": "Not mine", "agent": "rep-b@formelab-staging.com"}`, press **Save**. Check Activity. | Result shows `Error not_allowed`. No new Activity entry. |
| `PA-05` | As Owner, open Status test, save key `lead:3` with `{"name": "Owner Lead"}`. Check Activity. | A new entry under Owner, worded as in `PA-01`. |
| `PA-06` | As Agent, save key `lead:` followed by 150 letters `a`. Check Activity. | Saved. The entry shows the key cut to 100 characters, and the page stays readable (no text running off the screen). |
| `PA-07` | As Editor, ask Claude through the **Formelab** connector (not the app's address) to set `lead:4` in qa/status to `{"name": "AI Lead", "agent": "<Editor's email>"}`. Check Activity. | The entry reads `Changed "lead:4" in the app's data, via Claude` (the older wording for AI tools, unchanged). |
| `PA-08` | As Agent, open Formelab's app page for Status test, if Agent can reach it at all. | Agent can't see the Activity tab (only the owner and editors can). |

## 4. AI reads of sensitive tables, in Activity

Before this section: as Agent, press **Add note** twice in Status test (two notes), and as Owner add one tag with the browser console: `formelab.db.insert("tags", {label: "QA"})`.

| ID | Steps | Expected |
|---|---|---|
| `AR-01` | As Agent, add Status test's address (`<app address>/mcp`) to Claude and sign in. Ask "List my notes in Status test". Check Activity as Owner. | Claude uses `search_notes` and lists 2 notes. Activity has an entry under Agent: `Read 2 notes rows with search_notes, via Claude`. The notes' text appears nowhere in Activity. |
| `AR-02` | Ask Claude to open one of those notes by id. Check Activity. | Claude uses `get_notes`. A new entry: `Read 1 notes row with get_notes, via Claude`. |
| `AR-03` | Ask Claude "How many notes do I have?". Check Activity. | Claude uses `count_notes` and says 2. No new Activity entry. |
| `AR-04` | Ask Claude to list the tags. Check Activity. | Claude uses `search_tags` and lists "QA". No new entry (tags isn't marked `audit_reads`). |
| `AR-05` | As Agent 2 (no notes), connect Claude and ask to list notes. Check Activity. | Claude finds none. No new entry: an empty read isn't recorded. |
| `AR-06` | As Owner, change `"audit_reads": true` to `"audit_reads": "yes"` in formelab.json and publish. | Refused with "formelab.json: tables.notes.audit_reads must be true or false." The live app is unchanged. |
| `AR-07` | Remove `"audit_reads"` from notes and publish. As Agent, ask Claude to list notes again. Check Activity. Then put `"audit_reads": true` back and publish. | The publish works. No new entry for that read. After restoring, a further read is recorded again. |
| `AR-08` | Open the Table test app from the Tables plan (its `leads` table has a column marked `"source": "gmail"`). As Owner, connect Claude to its address and ask to list leads. Check that app's Activity. | An entry `Read N leads rows with search_leads, via Claude`, though that table isn't marked `audit_reads`. The Gmail column's values appear neither in Claude's result nor in Activity. |

## 5. `get_app_status`

| ID | Steps | Expected |
|---|---|---|
| `ST-01` | As Owner, connect Claude to Status test's address. Ask Claude which tools it has for the app. | The list includes `get_app_status` ("App status"). |
| `ST-02` | Ask Claude "Is Status test healthy? Use get_app_status." | The result has `app: "qa/status"`, `features` with `tables: true` and `gmail: true`, and a `gmail` section listing `new_lead` and `lead_reply`, each `mode: "dry_run"`, `paused: false`, `deadRunsInARow: 0`. With no mailbox yet, `mailboxes` is empty. |
| `ST-03` | As Agent, connect Claude and ask which tools it has. Then ask it to call `get_app_status` anyway. | `get_app_status` isn't listed. Calling it fails (tool not found). |
| `ST-04` | As Editor, connect Claude and ask for the app's status. | Works, with the same sections as `ST-02`. |
| `ST-05` | As Owner, connect Claude with **Only look** chosen on the consent page. Ask for the app's status. | Works: the tool only reads. |
| `ST-06` | As Owner, ask for the status and read the whole result. | No email subjects, email text, tokens, note text or saved values anywhere. Only names, codes, counts and times. |
| `ST-07` | As Agent, open Status test's address in a browser tab (`<app address>/mcp`). | No status page or data: the address only answers AI tools (an error or sign-in prompt, never app data). |
| `ST-08` | Turn `gmail` off for Owner. As Owner, ask for the status. Turn it back on. | `features.gmail` is false and there's no `gmail` section. After turning it back on, the section returns. |
| `ST-09` | As Owner, connect Claude to Jobs test and ask for its status. Compare with its **Jobs** tab. | A `jobs` list with each job's name, schedule, `paused`, `waiting` and `nextAt`, matching the Jobs tab. |
| `ST-10` | As Owner, connect Claude to File test and ask for its status. Compare with its **Files** tab. | A `files` section whose file count and bytes match the Files tab, with the limits (20,000 files, 2 GB). |
| `ST-11` | As Owner, remove Editor as an editor of Status test. As Editor, ask Claude for the status again. Add Editor back. | Refused: Editor can't open the app any more (`no_access` or not found). Nothing about the app is returned. |

## 6. Gmail: mailbox health in the status, and saves

Needs Owner's joinax.com test mailbox and Lead sender. Mark the section Blocked without them.

| ID | Steps | Expected |
|---|---|---|
| `GS-01` | As Owner, connect the test mailbox on the Gmail page and let Status test use it in the background, but don't approve its automations yet. As Editor, ask Claude for the status. | `mailboxes` has one entry with `mailbox: "the owner's mailbox"`, `working: false`, `problem: "automations_changed"`. The owner's mailbox address appears nowhere in the result. |
| `GS-02` | As Owner, ask for the status. | The same entry, with the mailbox's real address. |
| `GS-03` | As Owner, approve the automations on the Gmail page. Wait 3 minutes. Ask for the status. | `working: true`, `problem: null`, and `lastCheckedAt` within the last few minutes. |
| `GS-04` | From Lead sender, email the test mailbox (subject `QA status lead`). Wait 3 minutes. Ask for the status. | `new_lead.lastDay` shows `done: 1`, and the app-wide `lastDay` and `lastRunAt` are updated. |
| `GS-05` | From the test mailbox, reply in that thread; then from Lead sender, reply `Sounds good`. Wait 3 minutes. On the Gmail page, check the app's record for the thread. | The record still has `subject` from `GS-04` and now has `replies` with one entry (merge and append kept both). `lead_reply.lastDay` shows `done: 1`. |
| `GS-06` | Pause `new_lead` on the Gmail page. Ask for the status. Resume it. | `new_lead` shows `paused: true`, then false after resuming. |
| `GS-07` | As Agent, connect the Agent's own joinax.com mailbox to Status test, if the app allows it (it doesn't list `"mailboxes"`, so it shouldn't). | No way for Agent to connect a mailbox to Status test. `memberMailboxes.connected` in the Owner's status stays 0. |

## 7. Phone width, keyboard, screen reader, light and dark

| ID | Steps | Expected |
|---|---|---|
| `AX-01` | At 390 px wide, as Owner, open Status test's Activity tab after sections 3 and 4. | The new entries wrap and read clearly. Nothing is cut off and there's no sideways scrolling. |
| `AX-02` | Using only the keyboard, tab to the Activity tab and through its entries. | Every control is reachable in order with a visible focus ring. |
| `AX-03` | With a screen reader (VoiceOver or NVDA), read the newest Activity entries. | Each entry is read as one sentence with its person and time, for example "Read 2 notes rows with search_notes, via Claude". |
| `AX-04` | Switch the system to dark mode and reload Activity, then back to light. | Entries are readable in both, with no low-contrast text. |
| `AX-05` | In Activity, look for em dashes in the new entries. | None: the wording uses commas. |

## 8. Regressions in pages that share code

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | In an app without access rules that lets everyone write (`data_writes: "everyone"`), save a key from the page as a viewer. | Saved as before, and an Activity entry under the viewer. |
| `RG-02` | In an app without access rules where only editors write, save a key as a viewer. | Refused with `read_only_data` as before, and no Activity entry. |
| `RG-03` | As Agent in Status test, ask Claude to add a note with `create_notes`. Check the note's history (`formelab.db.history("notes", id)` as Owner) and Activity. | The note is added and its history names Agent via the AI tool, as before. No `ai_read` entry for adding it. |
| `RG-04` | In Status test as Owner, open the Activity tab's older entries (publishing, sharing). | Unchanged wording, in time order with the new entries. |
| `RG-05` | Open `https://formelab-staging.com/privacy`. | The activity log line now says changes an app's page makes to its saved data, and reads by AI tools of data an app marks for it, are kept for a year. |
| `RG-06` | Run cases `AI-01` to `AI-03` of the Tables plan and `AI-01` of the App Files plan. | Unchanged. |

## 9. How to report

Send one report when you're done, in this shape:

```
Run: <date>, staging deploy <version>, browser <name and version>, screen <size>

Summary: <n> Pass, <n> Fail, <n> Blocked

Failures
- <ID> [blocker|major|minor|cosmetic] <what you did> / <what happened> / <what was expected> / <screenshot>

Blocked
- <ID> <what was missing>

Notes
- <anything odd that wasn't a Fail>
```

Severities:

- **Blocker**: data shown to someone who shouldn't see it (another person's mailbox address, email content or saved values in Activity or the status), or a feature that doesn't work at all.
- **Major**: a missing or wrong Activity entry, a wrong status value, or a regression in an existing page.
- **Minor**: confusing wording, a missing count, a layout problem that doesn't block use.
- **Cosmetic**: spacing, colour or alignment.

Results can also be recorded on the plan's admin page (`/test-plans/2026-12-23-status-and-activity`): Pass, Fail or Blocked and a note per case, or pasted in with **Import results**.
