# Scheduled jobs and email from actions: test plan

Hands-on browser test plan for **scheduled jobs**, the third phase of App Data
(`docs/specs/2026-12-06-scheduled-jobs.md`), written to hand to Claude Cowork.

Apps with tables can now declare **jobs** in `formelab.json`: one of the app's actions, run later by
Formelab with nobody in the app. One-off jobs are scheduled by actions for a row ("follow up in a
day") and cancelled by actions or by deleting the row; repeating jobs run on a schedule (every hour,
day, weekday, or a day of the week), optionally once per row of a query. When a job runs, its
action's checks are made against the data as it is then, so a lead that moved on is skipped, not
emailed. Actions get an **email** step that goes through the owner's connected Gmail (dry run until
turned live, never sent to an address on the app's **opt-out list**), an **optout** step, and a
`not_optedout` check. A reply asking to stop in one of the app's threads opts the sender out. Owners
and editors see jobs, their next run and recent runs in the app's new **Jobs** tab and can pause
them; only the owner sees and edits the opt-out list. Everything is behind **Tables (App Data)**; the
email part also needs **Gmail**.

Not in this plan (automated tests cover them): auto-pause after 10 failures, the 20,000 runs a day
cap, daylight-saving changes, and a worker that stops mid-run.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `SC-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts, the test app and the test mailboxes below, with made-up data (names like "Test Lead 1", addresses of the test mailboxes or `@example.com`). Never type a real person's name, email or phone number, and never send to an address outside the test mailboxes.
- After anything that saves (running an action, pausing a job, removing an opt-out, publishing), reload the page and confirm the change stuck. A change that shows but doesn't survive a reload is a Fail.
- Jobs run on Formelab's background check, once a minute. When a case says **wait for a tick**, wait 1 to 2 minutes (or, locally, reload the tick tab from Setup once), then reload the page you check.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on. An error the Job test page prints in its Result box (`Error precondition_failed: ...`) is expected where the case says so, and isn't a console error.
- The Job test page shows the signed-in person at the top. Check it before each case that names a person.
- Never paste a password, token or code into notes or chat.
- If a case can't be run (no mailbox, feature off, no second account), mark it Blocked and say what's missing. Don't skip silently.

## 2. Setup and test data

Ramzy prepares these before Cowork starts.

> **Where to test:** sections 3 to 7 and 10 to 12 locally: `npx wrangler d1 migrations apply launchpad --env dev --local`,
> then `npx wrangler dev --env dev --test-scheduled --var DEV_USER:<email>`. Locally nothing runs on
> its own: open `http://localhost:8787/__scheduled?cron=*+*+*+*+*` in a second tab and reload it
> for each tick. Restart with another `DEV_USER` to act as another person. Sections 8 and 9 (email)
> need real Gmail: staging, with `formelab-staging-appdata-0` bound as `APPDATA_0` and migrations
> `0035_app_data.sql` and `0036_optouts.sql` applied. Never production, and never production mailboxes.

### Accounts

| Name | Role in Job test | Notes |
|---|---|---|
| **Owner** | Owns the app | A joinax.com account with a test Gmail mailbox (sections 8 and 9) |
| **Editor** | Editor of the app | A Formelab account |
| **Admin** | Role `admin` (set by Owner) | In allowed emails |
| **Agent** | Role `agent` (the default role) | In allowed emails |
| **Agent 2** | Role `agent` | In allowed emails |
| **Lead sender** | Not on the app | A second test mailbox that plays the lead: receives follow-ups and replies |

### Feature flags (admin panel, Features)

- `app_tables` (**Tables (App Data)**): **Off**, with Owner added by name.
- `gmail` (**Gmail**): Owner added by name (sections 8 and 9).
- `gmail_live_send` (**Gmail live sending**): **Off** until case `EM-06`, then Owner added by name. Turn it off again at the end.

### Test app (space `qa`)

| App | How to set it up | Used for |
|---|---|---|
| **Job test** | As Owner, upload a zip of `docs/test-plans/fixtures/scheduled-jobs/` (`index.html` and `formelab.json`) to `qa/job-test`, then answer **Publish anyway** to the invite question. Allowed emails: Admin, Agent, Agent 2. Editors: Editor. In the app's console as Owner, run `formelab.roles.set("<Admin's email>", "admin")` | Everything |
| **Action test** | From the Actions test plan (`qa/action-test`) | Regression |
| **Lead inbox** | From the Gmail automations test plan, if it exists on the test deploy | Regression (Gmail) |

The Job test page works like Action test: type a name in **Action, query or table name**, write JSON
in the big box, and press a button. **Run action** runs it with that JSON as input; **Run action,
confirmed** adds `confirm: true`; **Select table** with `leads` and `{}` lists the leads you can see;
**History** takes `{"id": "<lead id>"}`. The result, or `Error <code>: <message>`, shows under **Result**.

What the fixture does: `add_lead` adds a lead assigned to whoever runs it and schedules `follow_up`
in 2 minutes. `follow_up` runs `send_follow_up`, which only goes ahead if the lead is still `new`
and not opted out, emails the lead from the mailbox of the person it's assigned to, and moves it to
`contacted`. `snooze` moves the follow-up to 10 minutes from now. `mark_won` cancels all the lead's
jobs. `book_call` schedules `call_reminder` 2 minutes before the call, which sets `reminded`.
`do_not_contact` opts the lead's address out. `stale_sweep` runs every hour at the minute in its `at`,
flagging at most 2 new leads per run.

The app's **Jobs** tab: open the app's settings page (gear on My apps), then **Jobs**.

## 3. Publishing

| ID | Steps | Expected |
|---|---|---|
| `PB-01` | Publish the fixture as in Setup. Open the app's settings page. | Publishes. A **Jobs** tab is there, between Connected apps (if shown) and Update. |
| `PB-02` | In `formelab.json`, give `send_follow_up` the role `"admin": "all"` instead of `"system": "all"`. Zip and upload. | Refused with `rules_invalid`: `jobs.follow_up: send_follow_up must give "system": "all" in its roles to be run by a job.` The live app is unchanged. |
| `PB-03` | Change `follow_up`'s `"subject"` to `"notes"`. Upload. | Refused: `jobs.follow_up.subject must be "leads", the table send_follow_up is about.` |
| `PB-04` | Set `stale_sweep`'s `"every"` to `"fortnight"`, then (separately) its `"at"` to `"25:00"`, then `"late"` to `"P8D"`. Upload each. | Each is refused with a message naming the field: `jobs.stale_sweep.every must be one of "hour", "day", "weekday", "monday", …`; `jobs.stale_sweep.at must be the minute past each hour, like ":15".` (with `every` still `hour`); `jobs.stale_sweep.late must be a duration from 1 minute to 7 days`. |
| `PB-05` | In `add_lead`, change the schedule step's `"in"` to `"PT10S"`, then to `"P400D"`. Upload each. | Both refused: `… .in must be a delay from 1 minute to 365 days, like "PT30M", "PT2H" or "P1D".` |
| `PB-06` | In `snooze`, set the schedule step's `"subject"` to `"x"`. Upload. | Refused: `subject must be one {{…}} value naming the row`. |
| `PB-07` | In `send_follow_up`'s email step, set `"from": "owner"`. Upload. | Refused: `email.from must be an email address` (or a `{{…}}` value). |
| `PB-08` | Add a job `"ghost": {"description": "x", "action": "nope", "subject": "leads"}`. Upload. | Refused: `jobs.ghost.action must name one of the app's actions.` |
| `PB-09` | As Editor, change `follow_up`'s description and publish. Open the Jobs tab. | Publishes. The new description shows. |

## 4. Scheduling and cancelling

| ID | Steps | Expected |
|---|---|---|
| `SC-01` | As Agent, run `add_lead` with `{"name": "Test Lead 1", "email": "lead1@example.com"}`. Copy the lead's id from the result. | Works; `result.lead` has `assigned_to` Agent and `stage: "new"`. |
| `SC-02` | As Owner, open the Jobs tab. | Three jobs: `follow_up` "Email a new lead 2 minutes later. When an action schedules it. 1 waiting. next <time about 2 minutes ahead>.", `call_reminder` "Nothing waiting.", `stale_sweep` "Every hour at 00 past. 1 waiting. next <the next full hour>." Each has a **Pause** button. |
| `SC-03` | As Agent, run `snooze` on Test Lead 1 (`{"lead_id": "<id>"}`). Reload the Jobs tab. | `follow_up` still shows **1 waiting** (moved, not added), next about 10 minutes ahead. |
| `SC-04` | As Agent 2, run `snooze` on Test Lead 1. | `Error not_found`, as if the lead didn't exist. The Jobs tab's next time is unchanged. |
| `SC-05` | As Agent, run `add_lead` for "Test Lead 2" (`lead2@example.com`). Then run `mark_won` on it. Reload the Jobs tab. | `follow_up` shows 1 waiting (Test Lead 1 only). **Recent runs** has `follow_up` **Cancelled** "Cancelled by mark_won". |
| `SC-06` | As Admin, run `add_lead` for "Test Lead 3" (`lead3@example.com`), then `delete_lead` on it with **Run action, confirmed**. Reload the Jobs tab. | Recent runs: `follow_up` **Cancelled** "The row was deleted". |
| `SC-07` | As Agent, run `book_call` on Test Lead 1 with `{"lead_id": "<id>", "at": <now + 5 minutes in ms>}` (in the console: `Date.now() + 300000`). | Works. Jobs tab: `call_reminder` 1 waiting, next about 3 minutes ahead (2 minutes before the call). |
| `SC-08` | Run `book_call` again on Test Lead 1 with `"at"` 1 minute from now. | Works. `call_reminder` still 1 waiting; the next time is now in the past or right now, so it runs on the next tick. |
| `SC-09` | As Agent, open the console and run `formelab.db.select("_jobs", {})`. | Refused with `bad_request`: the app has no table called "_jobs". No job data comes back. |

## 5. Runs

| ID | Steps | Expected |
|---|---|---|
| `RN-01` | Wait for a tick after SC-08. As Agent, Select leads. | Test Lead 1 has `reminded: true`. Jobs tab: `call_reminder` **Done** in Recent runs, "Nothing waiting". |
| `RN-02` | Wait until Test Lead 1's follow-up time from SC-03, then a tick. As Agent, Select leads. | Test Lead 1 is `contacted`. Recent runs: `follow_up` **Done**. |
| `RN-03` | As Owner, History on leads with Test Lead 1's id. | Lines by actor `formelab:job:follow_up` with `via: "job"`: `action:send_follow_up` (`stage` new to contacted), a line `job:follow_up` `done`, and a line `action:send_follow_up` with outcome `email_skipped` and reason "Not sent: that mailbox isn't connected to this app" (no mailbox yet). No email address or email text in any line. |
| `RN-04` | Locally, read the wrangler terminal (on staging, Owner's inbox). | One email to Owner, "Job test couldn't email from <Agent>", saying the mailbox isn't connected to this app and linking the Gmail page. After the next follow-up of an Agent lead (RN-06 and later), no second one: at most one a month per mailbox. |
| `RN-05` | As Agent, `add_lead` "Test Lead 4" (`lead4@example.com`). Before the 2 minutes are up, run `do_not_contact` on it. Wait 3 minutes and a tick. | Jobs tab: `follow_up` for it **Cancelled** "Cancelled by do_not_contact". Test Lead 4 is still `new`. |
| `RN-06` | As Agent, `add_lead` "Test Lead 5" with the same address `lead4@example.com`. Wait 3 minutes and a tick. | Recent runs: `follow_up` **Skipped** "The lead opted out." Test Lead 5 is still `new`. |
| `RN-07` | Locally only. As Agent, `add_lead` "Test Lead 6" (`lead6@example.com`). Don't reload the tick tab for 3 minutes, so the follow-up is due but hasn't run. Run `mark_won` on it, then tick. | The run is **Cancelled** "Cancelled by mark_won", never run. Lead 6 is `won`. No `email_skipped` line in its History. |
| `RN-08` | As Owner, run `send_follow_up` with `{"lead_id": "<Test Lead 1>"}`. | `Error not_allowed`: only Formelab's jobs and automations may run it. Nothing is emailed or changed. |

## 6. Repeating jobs

| ID | Steps | Expected |
|---|---|---|
| `RJ-01` | Change `stale_sweep`'s `"at"` to the minute 3 minutes from now (for example `":42"`). Publish. Open the Jobs tab. | `stale_sweep`: "Every hour at 42 past. 1 waiting. next <today at hh:42>." Recent runs: the old waiting run **Cancelled** "The schedule changed". |
| `RJ-02` | As Agent, `add_lead` "Test Lead 7", "Test Lead 8" and "Test Lead 9", then `mark_won` each right away (the sweep only looks at `new` leads, so it picks from the earlier ones). Wait until the minute, then a tick. | Recent runs: `stale_sweep` **Done** "Ran for 2 rows, 0 skipped, 0 refused; more rows were left for next time (the most is 2)". Select leads (Admin): exactly 2 of the `new` leads have `stale: true`. Owner also gets the email "Jobs in Job test need a look", because the sweep hit its limit. |
| `RJ-03` | Reload the Jobs tab. | `stale_sweep` has 1 waiting run, next an hour after the last one. |
| `RJ-04` | Remove `stale_sweep` from `formelab.json` and publish. Open the app's **Activity** tab. | The publish line ends with "Jobs removed: stale_sweep (1 waiting run cancelled)". The Jobs tab no longer lists it. Publish the fixture back afterwards (with your `at`). |

## 7. Jobs tab, pausing, roles

| ID | Steps | Expected |
|---|---|---|
| `JT-01` | As Owner, `add_lead` "Test Lead 10" (`lead10@example.com`). On the Jobs tab, press **Pause** on `follow_up`. | Message "Paused. Its runs wait until you resume it." After reload the row says "Paused." and the button reads **Resume**. |
| `JT-02` | Wait 3 minutes and a tick. Reload. | Test Lead 10's run hasn't happened: still 1 waiting, no new `follow_up` line in Recent runs. Test Lead 10 is `new`. |
| `JT-03` | Press **Resume**. Wait for a tick. | Message "Resumed. Runs that are too late are skipped." Then the run happens: **Done** (or **Skipped** with a reason, never twice). |
| `JT-04` | Open the app's **Activity** tab. | Lines "You paused the job follow_up" and "You resumed the job follow_up". |
| `JT-05` | As Editor, open the Jobs tab. Pause and resume `stale_sweep`. | Editor sees the jobs and recent runs and can pause and resume. No **Opt-outs** section. Activity shows Editor's name on those lines. |
| `JT-06` | As Agent, open `/apps/<Job test's id>` (the settings page address Owner used). | Not found, like any app Agent doesn't manage. In the console, `fetch("/_api/admin/sites/<id>/jobs/follow_up", {method: "PATCH", body: '{"paused":true}', headers: {"content-type": "application/json"}})` answers 403 or 404. |
| `JT-07` | As Owner, open the **Opt-outs** section of the Jobs tab. | `lead4@example.com` with "Asked by phone (test)" and a time. The note "The app never emails these addresses. Only you see this list." |
| `JT-08` | Press **Remove** next to it. | A question "Email lead4@example.com again?" with "Only do this if they asked to hear from you again." It starts on Cancel. Press **Remove**: "Removed. The app may email them again." After reload, "Nobody has opted out." Activity: "Took an address off the opt-out list". |
| `JT-09` | Open the Jobs tab of an app without jobs or email actions (Action test). | No Jobs tab at all. |

## 8. Email through Gmail (staging)

Owner connects their test mailbox first: Connected apps, Gmail, **Connect**, then **Allow sending**,
then **Use this mailbox** for Job test and allow it to send. Leads in this section are added by
**Owner**, so the follow-up is from Owner's mailbox. Use Lead sender's address as the lead's email.

| ID | Steps | Expected |
|---|---|---|
| `EM-01` | Open Connected apps, Gmail. | Under Automations: "Job test: send_follow_up", "Action, when someone or a job runs it, emails as a dry run". No Pause button on it. |
| `EM-02` | As Owner, `add_lead` "Test Lead 11" with Lead sender's address. Wait 3 minutes. Reload the Gmail page. | Emails: "QA follow-up to <Lead sender> **Dry run, not sent**", from Job test, `action:send_follow_up`. Opening it shows "Hi Test Lead 11, this is a test follow-up from Job test." Lead sender's inbox gets nothing. |
| `EM-03` | As Agent, `add_lead` "Test Lead 12" with Lead sender's address. Wait 3 minutes. | No email in the Gmail page for it, and Lead sender gets nothing: an agent's leads can only be emailed from the owner's mailbox for now. History (as Owner) has `email_skipped` "Not sent: that mailbox isn't connected to this app". Owner gets at most one "Job test couldn't email from <Agent>" email this month. |
| `EM-04` | Change `send_follow_up`'s body text in `formelab.json` and publish. Open the Gmail page. | Job test shows "Its automations or emails changed since you allowed them. Nothing runs or sends until you approve." and **Approve changes**. |
| `EM-05` | Before approving, `add_lead` "Test Lead 13" as Owner; wait 3 minutes. Then press **Approve changes**, confirm. | Before: no outbox email; History has `email_skipped` "Not sent: the app's sending rules changed and need approving again". After approving: the next lead's follow-up appears as a dry run again. |
| `EM-06` | Turn on `gmail_live_send` for Owner. On the Gmail page, press **Send for real** on send_follow_up. | A question "Send real emails from send_follow_up?" "Its emails go out from your mailbox from now on." After **Send for real**: the row says "emails for real". |
| `EM-07` | `add_lead` "Test Lead 14" as Owner with Lead sender's address. Wait 3 minutes. | Lead sender receives one email "QA follow-up" from Owner's mailbox. The Gmail page shows it **Sent**. Test Lead 14 is `contacted`. Reload twice more: no second email. |
| `EM-08` | Press **Back to dry run**. | Saved. The next follow-up is a dry run again. |

## 9. Opt-outs from replies (staging)

| ID | Steps | Expected |
|---|---|---|
| `OP-01` | With send_follow_up on **Send for real**, from Lead sender, reply to the EM-07 email with "Thanks, I'm still looking." Wait 2 minutes. | Nothing is added to the opt-out list. |
| `OP-02` | From Lead sender, reply in the same thread "Please unsubscribe me." Wait 2 minutes. Open Job test's Jobs tab. | Opt-outs lists Lead sender's address, "Replied asking to stop". Activity: "Stopped emailing someone who replied asking to stop". |
| `OP-03` | As Owner, `add_lead` "Test Lead 15" with Lead sender's address. Wait 3 minutes. | Recent runs: `follow_up` **Skipped** "The lead opted out." Lead sender gets nothing. |
| `OP-04` | Reply from Lead sender to an older email in that thread, quoting "unsubscribe" only in the quoted text below "On … wrote:", after removing the opt-out with **Remove**. | Not opted out again: quoted text doesn't count. |
| `OP-05` | Remove Lead sender from the list. Turn send_follow_up back to dry run and `gmail_live_send` off. | Clean state for the next tester. |
| `OP-06` | With Lead sender off the list, reply in the thread with only "Stop". Wait 2 minutes and reload the Jobs tab. | Opt-outs lists Lead sender's address, "Replied asking to stop". |
| `OP-07` | Take Lead sender off the list, then reply "Can I stop by on Friday?". Wait 2 minutes and reload. Leave the list empty when done. | Nothing is added to the opt-out list. |

## 10. Phone width, keyboard, screen reader, light and dark

| ID | Steps | Expected |
|---|---|---|
| `UX-01` | Open the Jobs tab at 390 by 844, then at 320 wide. | Jobs, Recent runs and Opt-outs fit with no sideways scroll; long addresses and reasons wrap. Buttons are at least 44px tall. |
| `UX-02` | With only the keyboard, Tab to **Pause** on `follow_up`, press Enter, then Tab to **Resume** and press Enter. | Focus is visible on each. After each reload focus comes back to the same job's button, and the message is announced. |
| `UX-03` | With VoiceOver or NVDA, move through the Jobs tab. | Headings "Jobs", "Recent runs", "Opt-outs". Buttons read "Pause the job follow_up" (not just "Pause") and "Take lead4@example.com off the opt-out list". Statuses (Done, Skipped) are read with their reason. |
| `UX-04` | Open the Remove question with the keyboard. Press Escape, then open it again and press Enter right away. | Escape closes it with nothing removed. Enter on the first focus (Cancel) removes nothing. |
| `UX-05` | Switch between light and dark mode on the Jobs tab and the Gmail page. | All text, chips and buttons are readable in both, with the Formelab colors. |
| `UX-06` | Read all copy on the Jobs tab and the new Gmail page lines. | Plain words, no em dashes, no internal names like `_jobs` or `formelab:job`. |

## 11. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `RG-01` | In Action test, run the cases RN-01 to RN-04 of the Actions plan. | Work as before. |
| `RG-02` | On a deploy with Lead inbox (Gmail automations, no actions that email): publish it again unchanged and open the Gmail page. | No "changed since you allowed them": its approval is kept. New mail is still handled. |
| `RG-03` | Lead inbox: from Lead sender, reply "Saturday works" in a handled thread. | Its `lead_reply` automation runs as before. Nothing is added to any opt-out list. |
| `RG-04` | Open the settings page of an app without tables. | Tabs as before (Sharing, Update, Activity); no Jobs tab, no errors. |
| `RG-05` | Delete Job test (its settings page, **More** menu, Delete). Wait for a tick. | Deleted with no error; nothing about it runs again. Publish it again if more testing follows. |

## 12. How to report

Finish with a summary, then one block per failure.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Where tested: wrangler dev | staging

Failure
  Case: SC-03
  Where: Chrome 131, macOS, 1440 px, light mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic

Blocked
  Case: EM-01
  Missing: no staging mailbox
```

Severity guide: **blocker** sends an email that should not go out (dry run sent, opted-out address
emailed, a lead emailed twice, an email sent without approval), lets someone schedule, cancel or see
jobs for a row that isn't theirs, shows the opt-out list to anyone but the owner, runs a system-only
action as a person, or breaks an existing feature. **Major** is a job that doesn't run, runs at the
wrong time or runs for a row that moved on; a missing History or Activity line; a change that doesn't
survive a reload; or a control that can't be used with the keyboard or a screen reader. **Minor** is
a confusing message or small wrong behavior. **Cosmetic** is looks only.
