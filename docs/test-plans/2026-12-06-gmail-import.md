# Gmail import and members' mailboxes: test plan

Hands-on browser test plan for **importing past email** into an app and **members' mailboxes**
(`docs/specs/2026-12-06-gmail-import.md`), written to hand to Claude Cowork.

Until now an app's Gmail automations only handled email that arrived after its owner gave it the
mailbox. Now, on the Gmail page, the mailbox's owner can **import past emails**: run an app's
automations on mail from before then, up to 90 days back, from senders they choose. A **check**
always comes first: it saves nothing and reports what an import would do, with up to 10 example
values only the mailbox's owner sees. The import starts from that check within a day, runs in the
background a little each minute, and can be paused, resumed and cancelled. An import only saves:
emails, notifications and scheduled jobs its actions would make are left out and counted, and an old
reply asking to stop adds the sender's opt-out. **Undo import** removes the rows it added that nobody
changed since.

People named on an app can now **offer their own mailbox** to it. Nothing from that mailbox reaches
the app until the app's owner **accepts** it on the app's page. Taking the person off the app, or
them asking for more (sending), needs a new acceptance. AI tools see both in `whoami`.

Not in this plan (automated tests cover them): imports over 5,000 threads or 20,000 a month, a
worker that stops mid-thread, Gmail paging with hundreds of threads, the 7 day expiry of examples,
a check older than a day, and an import racing a new email in the same thread.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `CK-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, the test app and the test mailboxes below, with made-up data (names like "Test Lead 1"). Never type a real person's name, email or phone number, never import from a real mailbox, and never send to an address outside the test mailboxes.
- After anything that saves (a check, an import, Pause, Cancel, Undo, Accept, Remove), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Imports run on Formelab's background check, once a minute. When a case says **wait for a tick**, wait 1 to 2 minutes, then reload the page you check. A check of the test mail takes 1 to 3 ticks.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. An error the Import test page prints in its Result box is expected where the case says so, and isn't a console error.
- The Gmail page is **Connected apps, then Gmail**. The app's page is **Apps**, then **Import test**.
- Never paste a password, token or code into notes or chat. Don't copy email text into notes beyond the made-up names below.
- If a case can't be run (no second mailbox, feature off), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** staging only, with migration `0037_gmail_import_members.sql` applied and
> `formelab-staging-appdata-0` bound as `APPDATA_0`. Imports need real Gmail, so `wrangler dev`
> can't run them. Never production, and never production mailboxes. **Gmail live sending stays off
> for the whole plan**: nothing in it should send an email.

### Accounts

| Name | Role in Import test | Notes |
|---|---|---|
| **Owner** | Owns the app | A joinax.com account with test mailbox **A** connected on the Gmail page |
| **Agent** | In allowed emails (role `agent`) | A joinax.com account with test mailbox **B** connected |
| **Editor** | Editor of the app | A Formelab account, no mailbox needed |
| **Outsider** | Not on the app | A joinax.com account with test mailbox **C** connected |
| **Lead sender** | Not on the app | Any test mailbox that plays the lead. Note its domain, here written `<lead domain>` |

### Feature flags (admin panel, Features)

- `app_tables` (**Tables (App Data)**): Owner added by name.
- `gmail` (**Gmail**): Owner, Agent and Outsider added by name.
- `connected_apps`: on for Owner and Agent, so the app's page shows its connections.
- `gmail_live_send` (**Gmail live sending**): **Off**, for everyone, the whole plan.

### Test mail (before the app exists)

Send these **before** publishing Import test, so they are past email. From Lead sender to mailbox A:

1. Subject `QA lead`, body `Name: Test Lead 1`.
2. Subject `QA lead`, body `Name: Test Lead 2`. Then from A, reply `Sure, Saturday?`. Then from Lead sender, reply `Saturday works` in the same thread.
3. Subject `QA lead`, body `Name: Test Lead 3`. Then from Lead sender, reply `Please unsubscribe me.` in the same thread.
4. Subject `Hello`, body `Just saying hello`.
5. Subject `QA lead`, body `Name: Spam Lead`. In mailbox A, mark it as spam.

From Lead sender to mailbox B: subject `QA lead`, body `Name: Agent Lead 1`.

### Test app (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Import test** | After the test mail, as Owner, upload a zip of `docs/test-plans/fixtures/gmail-import/` (`index.html` and `formelab.json`) to `qa/import-test`, then answer **Publish anyway** to the invite question. Allowed emails: Agent. Editors: Editor | Everything |
| **Lead inbox** | From the Gmail automations test plan, if it exists on staging | Regression |

What the fixture does: `new_lead` runs on new email with subject `QA lead`, and its action
`create_lead` adds a lead assigned to the mailbox, emails a welcome and schedules a follow-up in a
day. `lead_reply` marks the lead `replied` on a later email in its thread. `listing_alert` saves
email from `zillow.com` to `alerts` (only there so the page suggests `zillow.com` as a sender). The
Import test page's **Show leads** and **Show alerts** list what you may see; **History of a lead**
takes `{"id": "<lead id>"}`; **Run action** with `touch` and `{"lead_id": "<lead id>"}` marks a lead
contacted.

Then, as Owner on the Gmail page, under mailbox A, choose **Use this mailbox** for Import test, and
answer **Allow**. Note the date shown in the import form as "before <date>".

## 3. Getting ready

| ID | Steps | Expected |
|---|---|---|
| `PR-01` | As Owner, open the Gmail page. | A section **Import past emails** shows, below Automations, with a form **Import test from <mailbox A>**. |
| `PR-02` | Read the form. | It says mail that arrived before today's date (when the app started getting new mail), up to 90 days back. **Start from** is a date 30 days back; **From these senders** shows `zillow.com`. |
| `PR-03` | Open the **Start from** date picker. | Dates more than 90 days back and after the "before" date can't be picked. |
| `PR-04` | As Owner, on Import test, open **Show leads**. | An empty list: the past email wasn't handled on its own. |
| `PR-05` | As Outsider, open the Gmail page. | No form for Import test: Outsider isn't on it. If Outsider has no apps with automations, the Import past emails section doesn't show. |

## 4. Checking first

| ID | Steps | Expected |
|---|---|---|
| `CK-01` | As Owner, in the Import test form, clear **From these senders** and choose **Check first**. | The browser asks to fill in the field. Nothing is started. |
| `CK-02` | Type `not a domain` in **From these senders** and choose **Check first**. | A message says senders must be domains like zillow.com or email addresses. Nothing in **Checks and imports**. |
| `CK-03` | Type `<lead domain>` (or Lead sender's address), keep the date 30 days back, and choose **Check first**. | A message says it's checking and nothing is saved. After reload, **Checks and imports** shows **Check for Import test from <mailbox A>**, with the dates, the sender and the status **Finding emails** or **Working**. The form's button is now disabled, saying the mailbox has an import going. |
| `CK-04` | Wait for a tick, then reload until the check says **Done**. | It reads **4 of 4 threads**. new_lead: 3 emails matched, 3 actions would run. lead_reply: 2 emails matched. A line says 6 emails, notifications and jobs were left out (3 welcome emails and 3 follow-ups). A line says 1 person who asked to stop would get an opt-out. |
| `CK-05` | Open **Examples (only you see these, deleted in 7 days)**. | Up to 10 lines like `automation: new_lead, name: Test Lead 1`. Test Lead 1, 2 and 3 show. **Spam Lead** does not (Spam is left out). Nothing from the `Hello` email. |
| `CK-06` | On Import test, open **Show leads**. Open the Activity tab of the app's page. | Still no leads: a check saves nothing. No import lines in Activity. |
| `CK-07` | In mailbox A, check Sent. | Nothing sent by the check. |
| `CK-08` | On the Gmail page, look at the check's buttons. | **Import 4 threads** (the one main button) and nothing to undo. |

## 5. Importing

| ID | Steps | Expected |
|---|---|---|
| `IM-01` | Choose **Import 4 threads** on the check. | A question asks whether to import into Import test, saying nothing goes out and it can be undone. Focus starts on Cancel. |
| `IM-02` | Answer **Import**. Reload. | **Import for Import test from <mailbox A>** shows, **Finding emails** or **Working**. The check's **Import 4 threads** button is gone, and its Examples are gone. |
| `IM-03` | Wait for ticks until the import is **Done**. | **4 of 4 threads**, with counts like the check's ("ran" instead of "would run"). |
| `IM-04` | On Import test, **Show leads**. | Test Lead 1, 2 and 3, each assigned to mailbox A. Test Lead 2 has stage `replied`. Test Lead 3 has stage `replied`. No Spam Lead. |
| `IM-05` | Open **History of a lead** for Test Lead 1. | The change is by the import (`formelab:import:...`), not a person. |
| `IM-06` | In mailbox A, check Sent. On the Gmail page, look at **Emails**. On the app page, look at its Jobs tab. | Nothing was sent, no welcome emails are queued as dry runs, and no follow-up jobs were scheduled. |
| `IM-07` | On the app page, look at the opt-out list (owner only). | Lead sender's address is on it, from the old "unsubscribe" reply. |
| `IM-08` | Open the app page's Activity tab. | Lines: "Started importing past email from <mailbox A>" and "Imported past email from <mailbox A>" with counts. |
| `IM-09` | Run a check again with the same choices, wait until Done. | 4 threads; a line says 3 threads the app already handled would be skipped, and no actions would run. |
| `IM-10` | Choose **Import** on that check, wait until Done, then **Show leads**. | Still exactly 3 leads: importing twice adds nothing. |
| `IM-11` | From Lead sender, send a new email to A with subject `QA lead`, body `Name: Test Lead 4`. Wait for a tick. | Test Lead 4 is added by the live automation as before, and a welcome email shows on the Gmail page as a dry run. Past and new email don't overlap. |

## 6. Pause, cancel and undo

| ID | Steps | Expected |
|---|---|---|
| `UN-01` | On Import test, run `touch` with Test Lead 1's id. | Test Lead 1 is now `contacted`. |
| `UN-02` | On the Gmail page, on the first import, choose **Undo import**. | A question warns that records it added are deleted unless someone changed them, and opt-outs stay. It's styled as a danger action, and focus starts on Cancel. |
| `UN-03` | Answer **Undo import**. Wait for a tick and reload. | The import reads **Undone**, with a line that 1 record was kept because someone changed it. |
| `UN-04` | **Show leads** on Import test. | Test Lead 1 (changed by you) and Test Lead 4 (from new mail) stay. Test Lead 2 and 3 are gone. The opt-out stays. |
| `UN-05` | Activity tab of the app. | "Undid the import from <mailbox A>, keeping 1 changed since". |
| `UN-06` | Run a new check (date 30 days back, `<lead domain>`), and as soon as it reads **Finding emails** or **Working**, choose **Pause**. Reload, wait for a tick, reload. | It reads **Paused** and the counts don't move. A **Resume** and a **Cancel** button show. |
| `UN-07` | Choose **Resume**. Wait for ticks. | It carries on to **Done**. |
| `UN-08` | Import from that check and, while it is working, choose **Cancel**, answer **Cancel it**. | It reads **Cancelled**. Whatever was already saved stays; an **Undo import** button shows. |
| `UN-09` | With an import going, look at the form for Import test. | **Check first** is disabled with the note that an import is going. |

## 7. Members' mailboxes

| ID | Steps | Expected |
|---|---|---|
| `MM-01` | As Agent, open the Gmail page. | Under mailbox B, Import test shows "<Owner>'s app. You can offer it this mailbox." with **Offer this mailbox**. No Pause or Send for real buttons for its automations, and they say Owner decides these settings. |
| `MM-02` | Choose **Offer this mailbox**, answer **Offer**. | It reads "Offered. Waiting for <Owner> to accept it." Owner gets an email with a link to the app's page. |
| `MM-03` | From Lead sender, send B a new email `QA lead` / `Name: Agent Lead 2`. Wait for a tick. As Owner, **Show leads**. | No Agent Lead 2: nothing reaches the app before Owner accepts. As Agent on the Gmail page, no import form for Import test yet. |
| `MM-04` | As Editor, open Import test's app page. | Editor has no **Accept** button for mailbox B: only the owner decides. |
| `MM-05` | As Owner, open Import test's app page. | "Mailboxes from people on this app" lists mailbox B from Agent, waiting, with **Accept** and **Remove**. |
| `MM-06` | Choose **Accept**. Wait for a tick. | B reads as in use. New mail to B from now on reaches the app: send another `QA lead` / `Name: Agent Lead 3`, wait for a tick, and it shows in Owner's **Show leads**, assigned to mailbox B. Activity: "Accepted <mailbox B> from <Agent>". |
| `MM-07` | As Agent, on the Gmail page, run a check for Import test with `<lead domain>`, then import it. | The check finds Agent Lead 1 (sent before the offer). After the import, Agent's **Show leads** lists their own leads only (role `agent` sees own). Owner sees all of them. |
| `MM-08` | As Owner, open the Gmail page's Checks and imports. | Agent's check and import don't show there (they belong to mailbox B), and Owner never sees Agent's examples. |
| `MM-09` | As Agent, choose **Allow replies** for Import test under mailbox B (Allow sending first if Google asks). | It goes back to waiting for Owner: asking for more needs a new acceptance. Owner gets the email again. As Owner, accept again. |
| `MM-10` | As Owner, on Sharing, take Agent off allowed emails. Save. As Agent, open the Gmail page. | Mailbox B no longer reaches the app. If Agent tries **Undo import** on their import, a message says they aren't on that app any more. |
| `MM-11` | As Owner, add Agent back. Look at the app page. | Mailbox B waits for acceptance again: it isn't used until Owner accepts again. |
| `MM-12` | As Owner, choose **Remove** for mailbox B, answer the question. | B is gone from the app's list, Activity says "Removed <mailbox B> from <Agent>", and as Agent the Gmail page shows **Offer this mailbox** again. |
| `MM-13` | As Owner, in an AI tool connected to staging Formelab, call `whoami`. | `gmail.mailboxes` shows mailbox A. With an import running, the app shows `import` with counts only (no names, no email text). |

## 8. Who sees and does what

| ID | Steps | Expected |
|---|---|---|
| `PV-01` | As Outsider, open `/app/connected/gmail`. | No Import test form and none of Owner's checks or imports. |
| `PV-02` | As Editor, open the Gmail page. | No checks or imports of Owner's mailbox. |
| `PV-03` | As Owner, change `formelab.json` of Import test (for example the `QA welcome` subject) and publish. Open the Gmail page. | The import form for Import test is gone until **Approve changes**. A check made before the change can no longer be imported. |
| `PV-04` | Approve the changes. | The form comes back. |
| `PV-05` | On the Gmail page, read the note at the bottom, and the privacy page's Gmail part. | It says Formelab keeps message ids, not emails; the privacy page mentions importing past email and offering a mailbox to someone else's app. |

## 9. Phone width, keyboard, screen reader, light and dark

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | At 375 px wide, open the Gmail page with a finished check and an import. | The form, report and buttons fit, with no sideways scrolling. Date and text fields are full width and usable. |
| `UX-02` | With the keyboard only, run a check: Tab to **Start from**, change the date, Tab to senders, type, Enter. | Works with no mouse; the focus outline is visible on each control. |
| `UX-03` | With the keyboard, use **Import**, **Pause**, **Resume** and **Undo import**, and the question dialogs. | Each works with Enter and Space; Escape closes a question without doing anything; after the reload, focus comes back to the same button. |
| `UX-04` | With a screen reader (VoiceOver or NVDA), go through the Import past emails section. | The heading is announced; each field is read with its label and the senders hint; buttons name what they act on ("Pause: Import for Import test from ..."); the outcome after each action is read out. |
| `UX-05` | Switch between light and dark mode on the Gmail page and the app page. | All text, chips, the date picker and buttons are readable in both, with the Formelab colors. |
| `UX-06` | Read all copy in the new section, the questions, the app page's mailbox list and the emails to Owner. | Plain words, no em dashes, no internal names like `gmail_imports`, `dry_run` or `formelab:import`. |

## 10. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | On Lead inbox (if on staging): from Lead sender, send a new matching email. Wait for a tick. | Handled as before, reply as a dry run on the Gmail page. |
| `RG-02` | As Owner, choose **Stop** then **Use this mailbox** again for Import test under mailbox A. | Works as before; the import form shows again. |
| `RG-03` | Open the Gmail page of a person with a mailbox but no apps with automations. | As before: no Import past emails section, no errors. |
| `RG-04` | Open the settings page of an app without tables or Gmail. | Tabs as before; no mailbox list, no errors. |
| `RG-05` | As Owner, **Disconnect** mailbox A (only at the very end). | Disconnected. Import test's leads stay. Its checks and imports are gone from the Gmail page. |

## 11. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Where tested: staging

Failure
  Case: CK-03
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: MM-01
  Missing: no second joinax.com mailbox
```

Severity guide: **blocker** sends an email or schedules a job from an import, saves anything during
a check, imports Spam, Sent or Trash mail, lets mail from an offered mailbox reach the app before the
owner accepts it (or after the person was taken off the app), shows examples or another person's
imports to anyone but the mailbox's owner, lets Undo delete a row someone changed, or breaks an
existing feature. **Major** is an import that adds the same lead twice, misses a matching thread,
doesn't finish, or can't be paused, cancelled or undone; a missing Activity line; a change that
doesn't survive a reload; or a control that can't be used with the keyboard or a screen reader.
**Minor** is a confusing message or a wrong count. **Cosmetic** is looks only.
