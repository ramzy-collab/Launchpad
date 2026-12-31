# Gmail test run fixes: sending mailbox, Send anyway, one Log out, sign-in restarts: test plan

Hands-on browser test plan for the fixes from the phase 3 Cowork run on Dec 27, 2026, written to hand to Claude Cowork:

- The Emails list on `/connected/gmail` says which mailbox each email goes out from, or that it has none.
- **Send anyway** appears only on emails the owner may actually send; other held emails say why only **Don't send** is offered. Dropping an email keeps the reason it was held.
- Signing in to Formelab in a browser ends the sign-in that browser already had, with the apps it was handed to, so one **Log out** in an app signs out everywhere.
- A Google sign-in interrupted by a sign-in in another tab goes back to Google, not to a generic WorkOS page.
- `formelab.roles.list()` no longer makes a refused request (a red console line) for people who can't manage people, and `formelab.me()` says who can (`manages_people`).

**Staging only.** `gmail_live_send` stays off and no real email is sent.

## 1. Instructions for the tester

- Work through every case in order. Each case has an ID (for example `FX-03`), steps, and the expected result.
- Mark each case **Pass**, **Fail** or **Blocked**. For every Fail, record what happened instead, the browser, the screen size, and a screenshot.
- Only use the test accounts and the `qa/agent-crm` test app below. Send email only to Ramzy's plus addresses and the test mailboxes.
- After any action that saves (dropping an email, signing in or out), reload the page and confirm the change stuck.
- Keep the browser's developer console open. Any red error in the console is a Fail for the case you were on.
- Ramzy signs in to the agents' Google accounts when asked; never type or note a password or code.
- If a case can't be run, mark it Blocked and say what's missing.

## 2. Setup

> **Where to test:** staging only, at `https://app.formelab-staging.com`, after this change is deployed with `npx wrangler deploy --env staging`. Sign-in cases can't be run on `wrangler dev`: Google only returns people to the staging address.

| Name | Who | Notes |
|---|---|---|
| **Owner** | `ramzy@joinax.com` | Owns `qa/agent-crm`; not on `gmail_live_send` |
| **Agent 1** | `qa-agent1@joinax.com` | `agent` role, mailbox connected, may send |
| **Agent 2** | `qa-agent2@joinax.com` | `agent` role, mailbox connected, sending turned off |

The test app is `https://agent-crm-cwnb.formelab-staging.app/`, with the phase 3 automations on dry run. Use the emails already in its Emails list from the phase 3 run (Dec 27).

## 3. The sending mailbox on the Emails list

| ID | Steps | Expected |
|---|---|---|
| `FX-01` | As Owner, open `/connected/gmail` and find the agent-crm emails with subject "Re: QA lead A". | Every email reads "to rhaiderg1@gmail.com, from <mailbox>": new_lead from qa-agent1@joinax.com, the first on_reply from qa-agent2@joinax.com. |
| `FX-02` | Find the on_reply email from Dec 28, 16:47 UTC (held for the lead assigned to nobody@joinax.com). Then find the one from Dec 27, 04:33 UTC. | The Dec 28 email reads "No sending mailbox: meant to go from nobody@joinax.com, which can't send for this app", in the warning colour, and still says why it was held after it was dropped. The Dec 27 email was dropped before Formelab kept the reason and its mailbox was reconnected since, so it reads "sending mailbox not recorded" and never "from nobody@joinax.com". |
| `FX-03` | View the list at phone width (390 px, or an iPhone). | Each line wraps; nothing scrolls sideways; the status chip and time stay readable. |
| `FX-04` | Switch to dark mode and reload. | The "from" text and the "No sending mailbox" warning are readable against the dark background. |
| `FX-05` | With VoiceOver or NVDA, move through one email row. | The sending mailbox (or "No sending mailbox") is read with the subject and recipient. |

## 4. Send anyway only where it works

| ID | Steps | Expected |
|---|---|---|
| `FX-06` | Have the Lead sender reply once more to the lead assigned to nobody@joinax.com, wait 2 minutes, then open the new Check needed email. | Only **Don't send** is offered, with "Only Don't send is possible: it can never go out from another mailbox." No **Send anyway**. |
| `FX-07` | Choose **Don't send**. Reload. | It shows Not sent, and its line still says why it was held. |
| `FX-08` | Using only the keyboard, Tab to **Don't send** on a Check needed email and press Enter. | Focus is visible; the email is dropped. |

## 5. One Log out ends the sign-in

| ID | Steps | Expected |
|---|---|---|
| `FX-09` | In one normal (not private) window, open agent-crm and sign in as qa-agent1. In a second tab of the same window, open `https://formelab-staging.com/auth/login?provider=google` and sign in as qa-agent2. Go back to agent-crm and reload. | agent-crm now shows qa-agent2 (or asks to sign in), never still qa-agent1. |
| `FX-10` | In agent-crm, choose **Log out** once. | The app shows the sign-in page. Opening `https://app.formelab-staging.com` also asks to sign in. |

## 6. Interrupted Google sign-in

| ID | Steps | Expected |
|---|---|---|
| `FX-11` | Signed out, in one normal window. Tab A: open `https://app.formelab-staging.com`, choose **Continue with Google** and stop at Google's account chooser. Tab B: open `https://formelab-staging.com/login` and sign in with email as qa-agent1 until it reaches My apps. Back in tab A, pick the Owner's Google account. Then reload tab B. Run it twice. | Both times tab A ends signed in as the Owner (it may pass through Google again), never as qa-agent1 and never on an "Open the app again" page. After the reload, tab B shows the Owner too. No WorkOS page with Microsoft, GitHub or Apple buttons. |

## 7. Regression checks

| ID | Steps | Expected |
|---|---|---|
| `FX-12` | As qa-agent1, open agent-crm with the console open and reload twice. | No red console error. The People section stays hidden. |
| `FX-13` | As Owner, open agent-crm. | The People section lists everyone, as before. |
| `FX-14` | As Owner, sign out of `app.formelab-staging.com` with **Log out**, then sign in again with Google. | Signs in normally, back on the dashboard. |
| `FX-15` | As Owner, on `/connected/gmail`, find a Re: QA lead A email sent from qa-agent1@joinax.com on Dec 27 (qa-agent1 has reconnected since). | It reads "from qa-agent1@joinax.com, which has since been disconnected". If it is held, only **Don't send** is offered, with "Its mailbox isn't connected any more, so it can't be sent. You can drop it." |

## 8. How to report

When you're done, paste the whole report into the Claude Code chat named **"8tCe · Multi-user Gmail connector for Formelab"**. That chat built these changes and fixes what the run finds.

```
Summary
  Passed: N   Failed: N   Blocked: N
  Browsers covered: …
  Any real email sent: yes | no

Failure
  Case: FX-02
  Where: Chrome 131, macOS, 1440 px, dark mode
  Steps: what you did, exactly
  Expected: from the plan
  Actual: what happened
  Console: any errors, copied
  Screenshot: attached
  Severity: blocker | major | minor | cosmetic
```

Severity guide: **blocker** sends real email, shows a wrong sending mailbox, offers Send anyway on an email the server refuses, or leaves someone signed in after Log out. **Major** is a wrong result with a workaround. **Minor** is a small wrong behavior or confusing message. **Cosmetic** is looks only.
