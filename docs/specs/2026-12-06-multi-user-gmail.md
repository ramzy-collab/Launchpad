# Multi-user Gmail for apps (AXCRM multi-agent)

Status: **approved Dec 6, 2026 (decisions in section 12); phase 1 next.** Priority P0 for the AXCRM multi-agent launch.
Covers section 7 of the request: audit, reuse, scopes, migrations, data use, SDK and event schemas,
risks, and a phased build and test plan. Builds on
[background automation](2026-12-03-background-automation.md) and the
[Google infrastructure audit](2026-12-03-google-infrastructure-audit.md); nothing here changes their
decisions G1 to G8.

---

## 1. Audit: what exists today (verified from code, Dec 6, 2026)

| Area | Today | File |
|---|---|---|
| OAuth client | Internal Google client in its own project (option D), PKCE, state bound to the session, `prompt=consent`, `hd` = allowed domain. Verified `email_verified` and `hd` on the id_token | `src/gmail.ts` `gmailConnect`, `gmailCallback` |
| Who can connect | **Any** Formelab user at a `GMAIL_ALLOWED_DOMAINS` domain (joinax.com), up to 3 mailboxes each. Not limited to app owners | `gmailEligible`, `MAILBOXES_PER_PERSON` |
| Connection row | `connections(owner_email, account_email, scopes, encrypted tokens, history cursor, lease, backoff, status)`, unique per (person, mailbox) | `migrations/0033` |
| Scopes | `gmail.readonly` at connect; `gmail.send` added incrementally per mailbox (Allow sending) | `READ_SCOPE`, `SEND_SCOPE` |
| Tokens | AES-GCM under `SECRETS_KEK`, AAD `connection:<id>`; refreshed lazily; `invalid_grant` marks `needs_reconnect` and emails the person once. Never sent to a browser, app or MCP | `token()`, `tellReconnect` |
| Grant to an app | `connection_grants(connection_id, site_id, can_read, can_send, background, approved_hash)`. **Only when the mailbox owner also owns the app** (`setGrant`: `site.owner_email !== user.email` → 404) | `setGrant` |
| Polling | Cron each minute, per mailbox lease, `history.list` with compare-and-set cursor, bounded recovery after a lost cursor. Runs only grants whose app is **owned by the mailbox owner** (`poll`: `site.owner_email !== conn.owner_email → skip`) | `src/automations.ts` `poll` |
| Dedupe | `gmail_messages (connection_id, message_id)` insert-or-ignore; `automation_runs UNIQUE (connection_id, message_id, site_id)`; outbox `UNIQUE (site_id, connection_id, once_key)` | `0033` |
| Reply detection | `gmail_threads (site_id, connection_id, thread_id)`: a later message in a handled thread is `gmail.reply`. **Per mailbox only** | `poll`, `execute` |
| Sending | Automations only: outbox state machine `dry_run / pending / sending / sent / failed / uncertain / needs_review / cancelled`; `X-Formelab-Send-Id` reconciled against Sent; never re-sent on its own. Sender is always `conn.account_email`; header injection stripped | `processOutbox`, `sendOne`, `buildRaw` |
| Gates for a real send | grant `can_send` + Google send scope + automation `mode = live` + `gmail_live_send` flag for the mailbox owner | `liveAllowed`, `whyNotLive` |
| Caps | 100 sends/mailbox/day, 3/recipient/day, 200/hour platform, 10k runs and 30k inbound per owner per month | `CAPS` |
| Approval | The mailbox owner approves the hash of the app's automations; a republish with different automations stops runs until approved again | `0034`, `approved` |
| AI restriction | Automation records must use keys starting `gmail:`; MCP (Formelab connector and each app's AI address) never reads or writes them | `src/kv.ts` `isGmailKey`, `src/mcp.ts`, `src/appmcp.ts` |
| Message fields exposed to automations | `mailbox`, `message.{id, thread_id, from, from_email, from_name, reply_to, to, subject, date, snippet, body}`. `Mail` also parses `messageId` and `references` but does not expose them; `In-Reply-To` and `Cc` are not parsed | `varsOf`, `parseMessage` |
| Browser SDK | **No Gmail calls at all.** Mailboxes are managed only on `/connected/gmail` | `src/sdk.js` |
| Members and roles | `app_members` with roles from `formelab.json`; `owner_field` gives row-level "own" access; removing a member calls `revokeAppGrants` | `src/members.ts`, `src/rules.ts`, `src/appmcp.ts` |
| Audit | `audit(env, actor, action, target, details)`: connect, disconnect, grant, refusals, recovery, reconnect needed, automation changes, send anyway, cancel | `src/audit.ts` |

### What that means

FL-GMAIL-01 is **mostly built**: an agent can already connect their own mailbox. The real gaps:

1. **A member cannot give their mailbox to an app they do not own.** `setGrant` and `poll` both
   require the app owner to be the mailbox owner. This is the main blocker.
2. **No manual send** from an app, and no status or connect calls in the SDK.
3. **Reply detection stops at the mailbox.** After reassignment, a lead's reply to the new agent
   lands in a thread Formelab never saw in that mailbox, so it arrives as `gmail.message`, not
   `gmail.reply`, and the app gets no link to the existing conversation.
4. **Automations only reply from the receiving mailbox.** No "send as the assigned agent".
5. **RFC 822 identifiers** (`Message-ID`, `In-Reply-To`, `References`, `Cc`) are not exposed, and
   the Message-ID of what Formelab sends is not recorded (Gmail replaces ours on send).
6. **Removing a member does not touch their mailbox grants**, and the dashboard lists only apps the
   person owns.
7. **App users can't connect at all.** Agents are app users (`status = 'app_user'`): people who only
   sign in to apps they were added to. They are kept out of the Formelab web app
   (`src/index.ts:153`), where Connect, Allow sending, automation approval and Disconnect live.

---

## 2. Reuse (no new infrastructure)

Everything stays on the existing Worker, D1, cron tick, OAuth client, token vault, outbox state
machine, reconciliation, caps, flags, approval hash and `gmail:` provenance rule. No Pub/Sub, no
queue, no new Google project, no new scope. A manual send is an outbox row sent right away instead
of on the next tick, so it gets the same idempotency, uncertain-send handling and audit for free.

---

## 3. Google OAuth scopes and Workspace

- **No scope change.** `gmail.readonly` + `gmail.send` cover reading, sending, reconciliation and
  fetching the sent Message-ID. No `gmail.modify`, no `mail.google.com`.
- **Internal client means joinax.com mailboxes only.** Every AXCRM agent must be a licensed
  joinax.com Workspace user. An agent with an outside address (another brokerage, a personal
  gmail.com) cannot connect without decision G8 (a new External project, restricted-scope
  verification and annual CASA). Decided: all agents are joinax.com (M1).
- Workspace sending limit is about 2,000 per user per day; Formelab's own caps stay far below it.
- Each agent sees Google's consent screen for their own mailbox. Admin console API controls
  (audit section 3) apply to every agent, not just the owner: if Gmail is Restricted, the client
  must be trusted once, domain-wide.

---

## 4. Proposed model

### 4.1 Who may connect a mailbox to an app

An app opts in by declaring, in `formelab.json`, which roles may bring their own mailbox:

```json
{
  "records": { "...": "..." },
  "mailboxes": { "roles": ["agent", "admin"], "send": true, "background": true }
}
```

- Without `mailboxes`, nothing changes: only the owner's own mailboxes, exactly as today.
- A person may grant **their own** mailbox to an app when they can open it and their role is listed
  (the owner and editors always can). The grant can never exceed what the app declares.
- The grant records `granted_by` (always the mailbox owner). Nobody else, including the app owner
  or a Formelab admin, can create, widen or read it. The app owner can **remove** a member's grant
  from the app (that is assignment management, not mailbox access).
- Background automations on a member's mailbox still need that member's approval of the
  automations' hash, as today. An editor republishing different automations pauses them for every
  agent until each approves again (decision M3).

### 4.2 Who acts, checked again at every use

At poll, run and send time the server re-checks, in one place (`grantUsable`):

1. The connection is `active`, and for sends has the send scope.
2. The grant exists with the needed right (`can_read`, `can_send`, `background`).
3. The mailbox owner **still has access to the app** (`appAccess(...).allowed`), and, for member
   grants, still holds a role listed in `mailboxes.roles`.
4. Flags: `gmail` for the mailbox owner; `gmail_live_send` for **both** the mailbox owner and the
   app owner.

Removing a member (`revokeAppGrants`) also deletes their mailbox grants for that app and cancels
their pending outbox rows for it. Disconnecting a mailbox already cancels and deletes everything.

### 4.3 Conversation continuity across mailboxes

New table `gmail_rfc_ids (site_id, rfc_id, connection_id, conversation, created_at)`, scoped by
app. It holds the RFC Message-ID of every message an app handled or sent, with the app's own
conversation key:

- **Inbound:** a new message whose `In-Reply-To` or any `References` id is in the table for this
  app is a `gmail.reply`, whatever mailbox it reached, and carries `{{conversation}}`. The existing
  same-mailbox `gmail_threads` check stays as the first test.
- **Outbound:** after a send, one `messages.get?format=metadata&metadataHeaders=Message-ID` call
  records the real Message-ID Gmail assigned.
- **Conversation key:** the automation's rendered `save.key` (for example
  `gmail:lead:{{mailbox_user}}:{{message.from_email}}`, one record per agent and lead, decision M5),
  or the `conversation` the app passes on a manual send. Gmail thread ids are kept only as
  `(connection_id, thread_id)` pairs; nothing assumes they are global.
- **Matching is exact** on Message-IDs; no subject or sender guessing. A reply with headers stripped
  arrives as a plain `gmail.message`, and the app's own matching (sender email) is the fallback.

### 4.4 Sending as the assigned agent (automations)

`reply.from` (new, optional) picks the sending mailbox:

```json
"reply": { "body": "...", "once_per": "{{conversation}}", "from": "assignee:{{record.assigned_to}}" }
```

- `"receiving"` (default) is today's behavior.
- `"assignee:<email>"` resolves to **that person's** mailbox granted to this app with
  `can_send + background`. No grant, no send: the outbox row is kept as `needs_review` with the
  reason, never moved to another mailbox.
- The outbox row stores `send_as` (the Formelab user) and `conversation`. Just before sending,
  `sendOne` re-reads the conversation record and cancels the send if `assigned_to` changed
  (`Reassigned before sending`) or `grantUsable` fails.

**As built (Dec 24, 2026).** Migration `0039_gmail_continuity.sql`: `gmail_rfc_ids` also keeps
the mailbox's `thread_id`, so a reply in a handled thread that carries no headers still finds its
conversation; outbox gains `conversation`, `send_as` and `send_as_field`. Detection by Message-ID
happens in the run, after the message is fetched (poll has only thread ids): once an app has any
linked conversation, every new email it could see gets a run, which turns into `gmail.reply` when
its `In-Reply-To` or `References` match. `reply.from` accepts exactly `"receiving"` or
`"assignee:{{record.<field>}}"`, checked at publish; `{{record.<field>}}` is the conversation's
record after the run's save. An assignee reply never falls back to the receiving mailbox: no
usable mailbox (granted for sending and the background, automations approved, still in a mailbox
role) means `needs_review`, and the owner's **Send anyway** refuses it. Just before sending,
`sendOne` checks the row's mailbox is the assignee's, re-reads the record's field, and cancels with
`Reassigned before sending`. A `gmail.reply` automation may save to `"key": "{{conversation}}"`.
Not built: appending sent emails to the record's `messages` (manual sends keep `outbound`, phase 2).
A link by headers needs the sender to be one of the addresses the answered email was from or to (`participants`), so a copied Message-ID links nothing, and only when Google's own check of the sender passed (`senderVerified`: the topmost Authentication-Results is mx.google.com's, read part by part, with DMARC passing for the From domain, or with no DMARC result, DKIM or SPF passing for it), so a forged From links nothing either. The From address is read from the raw header (the last `<...>` outside quoted text and comments, so a display name can't stand in for it), and a From with several addresses is unverified. The same people check applies to a reply Gmail threads into a handled thread: anyone else gets no conversation (no `{{conversation}}`, record or assignee), a plain thread reply as before phase 3, and their Reply-To isn't followed. A linked reply keeps the conversation's people as they were; a first email adds its From, To and Cc, never its Reply-To. In a linked conversation, a Reply-To outside them isn't followed. A save into `{{conversation}}` uses only a real link, and `conversation` and `record` can't be extract names. On disconnect, a mailbox's Message-IDs are kept with its threads under `gone:<owner>:<account>` for 90 days and come back on reconnect; deleting a person's account deletes them.

### 4.5 Agents stay app users; their Gmail page is out of the app's reach

App members are not Formelab users, never need to become one, and are never asked to sign in to
Formelab. They sign in to the app ("Sign in to AXCRM", the existing app sign-in, which makes them
app users) and manage their mailbox on a Formelab page **on Formelab's own origin**, like the
existing "Connect Claude to AXCRM?" page (`/app-authorize/<label>`):

- **Why not the app's address** (changed Dec 7, 2026 after a security review): any page on the
  app's origin can be read and driven by the app's own scripts, and an app may install a service
  worker there. App code could then approve automations, allow sending or disconnect for an agent
  without them seeing it, and would see Google's authorization code. On Formelab's origin it can't.
- **Page:** `DOMAIN/app-gmail/<label>`, drawn by Formelab, showing only the agent's own mailbox
  for this app: Connect or Reconnect, Allow sending, the app's automations to approve, Stop using,
  Disconnect. Never framed (`frame-ancestors 'none'`); its forms are accepted only from its own
  origin. The app's `/_platform/gmail` and `formelab.gmail.open()` only redirect there, and
  "Back to AXCRM" returns to the app.
- **Google round trip:** the page starts the flow (state, PKCE verifier and session tag in a
  cookie on Formelab's origin; the state leads with the app's host label). Google returns to the
  one registered redirect URI on `app.DOMAIN`, which forwards app-started sign-ins, untouched, to
  `DOMAIN/app-gmail/callback`, where the cookie is checked and the code exchanged. Google's code
  never reaches the app's host.
- **Who may:** signed in, able to open the app, role in `mailboxes.roles` (owner and editors
  always). App users are let in on `/app-gmail/*` only; the web app stays closed to them.
- **Flags:** `gmail` is checked for the **app owner**; `gmail_live_send` for both the agent and the
  app owner (M8). Flags are stored by email, so app users can be added without an account.
- **Messages to agents:** the reconnect email names the app and links to its Gmail page. The
  owner's own mailboxes keep today's email and page.
- **Account deletion:** dropping an app user (`dropUnlistedAppUsers`) disconnects their mailboxes.
- **Google's consent screen** shows the Gmail project's app name; renaming it is the owner's choice.

### 4.6 Manual sends from the app

**As built (phase 2, Dec 23).** `formelab.gmail.send` only: connecting, allowing or stopping
sending and disconnecting stay on the Formelab page `formelab.gmail.open()` opens (decision M11),
so there are no `connect` or `disconnect` calls. Migration `0038_gmail_manual_send.sql` adds
`outbox.recipients` (JSON to, cc, bcc) and `outbox.gmail_thread_id`; manual rows use
`automation = '@manual'`, a name no automation can have. Recipients must be bare addresses (no
comments, quotes, groups or routes), checked again before sending, so opt-outs and caps check the
mailbox Gmail delivers to. The Gmail page's Allow sending now says the app's own code can send
from the mailbox while the person uses it, not only its automations. The answer has no `messageId`: Gmail replaces the Message-ID we set, so
phase 3 reads it back with `messages.get` when it needs it for reply linking. Caps and opt-outs
are checked as the email goes out, so a send over a limit answers `status: "failed"` with the
reason in `error`; only too many calls in a day (dry runs included) answers `daily_limit`.

A new runtime endpoint behind the SDK. The sender is **always** the signed-in person's own mailbox
granted to this app; there is no `from` parameter and any sent is rejected.

Authorization, server-side:

1. Signed in, app access, role in `mailboxes.roles`, grant with `can_send`, flags on.
2. `conversation` is required and must be a `gmail:` record the caller may **write** under the
   app's rules (so `owner_field: "assigned_to"` with `"agent": "own"` limits agents to their own
   leads). This is how "agents can't reach unassigned conversations" is enforced by Formelab, not
   just by AXCRM's UI.
3. Recipients: 1 to 10 valid addresses in total over to, cc and bcc; header injection stripped
   (existing `headerValue`).
4. `threadId`, if given, must be one Formelab has seen in **this** mailbox for this app; otherwise
   it is dropped and threading relies on `In-Reply-To` / `References` (taken from `gmail_rfc_ids`
   for the conversation, never from the browser).
5. Caps: 100 per mailbox per day, shared with automation replies; 20 per recipient per day for
   manual sends (decision M4). Automation replies keep 3 per recipient.

---

## 5. SDK interface

```js
// Status of *my* mailbox for this app. Never another person's.
const s = await formelab.gmail.status();
// { connected: true, email: "sam@joinax.com", canSend: true, background: true,
//   status: "active" | "needs_reconnect" | "not_connected" | "not_allowed",
//   liveSending: false }

// Connect, reconnect or allow sending: a full-page redirect to Formelab, then Google,
// then back to `returnTo` with ?gmail=<outcome>. Formelab shows its own consent page first.
formelab.gmail.connect({ send: true, background: true, returnTo: "/settings" });

// Take my mailbox away from this app (does not disconnect it from my account).
await formelab.gmail.disconnect();

// Send from my mailbox. Idempotent on `key`: a retry returns the first result.
const r = await formelab.gmail.send({
  key: crypto.randomUUID(),          // the composer keeps it across retries
  conversation: "gmail:lead:abc",    // required; caller must be allowed to write it
  to: ["tenant@example.com"], cc: [], bcc: [],
  subject: "Re: 12 Main St",
  text: "Hi Sam, ...",
  threadId: "18c...",                // optional, only a thread of my mailbox
});
// { id: "ob_...", status: "sent" | "dry_run" | "uncertain" | "failed",
//   gmailMessageId, gmailThreadId, messageId: "<...@mail.gmail.com>",
//   mailbox: "sam@joinax.com", sentAt }
```

Errors use the existing `{ error: { code, message, hint } }` shape. Codes the app can act on:
`not_connected`, `needs_reconnect`, `send_not_allowed` (no send grant or scope), `live_send_off`
(answer is a dry run instead), `not_allowed` (role or conversation), `bad_address`,
`daily_limit`, `rate_limited`, `uncertain` (may have gone out: shown, never re-sent).

Not exposed: tokens, other members' status or addresses, search or read of the mailbox from the
browser. The send endpoint is **not** added to MCP (Formelab connector or app AI address).

---

## 6. Event schema (automation variables)

Additions are marked **new**; existing names are unchanged.

```text
mailbox                 receiving Gmail address
mailbox_user            new: Formelab user who owns the receiving mailbox
conversation            new: app conversation key when matched through Message-IDs, else ""
message.id              Gmail message id (scoped to mailbox)
message.thread_id       Gmail thread id (scoped to mailbox)
message.message_id      new: RFC 822 Message-ID
message.in_reply_to     new
message.references      new
message.from / from_email / from_name / reply_to / to / subject / date / snippet / body
message.cc              new
message.internal_date   new: ms since epoch, Gmail's receive time
```

`match` gains `mailbox` (pattern on the receiving address) for routing. Typical AXCRM save:

```json
"save": { "key": "gmail:lead:{{mailbox_user}}:{{message.from_email}}", "merge": true,
  "value": { "assigned_to": "{{mailbox_user}}" },
  "append": { "messages": { "mailbox": "{{mailbox}}", "gmail_id": "{{message.id}}",
    "thread": "{{message.thread_id}}", "message_id": "{{message.message_id}}",
    "from": "{{message.from_email}}", "at": "{{message.internal_date}}" } } }
```

Each agent has their own record per lead (decision M5): a lead who writes to two agents, for
example about two listings, gets two independent records. Reassignment moves only the record being
reassigned; if the new agent already has a record for that person, both stay, as separate leads.
Replies are routed by Message-ID to the record whose email was answered.

Each sent email is appended by Formelab to the conversation record's `messages` with
`direction: "out"`, `sent_by`, `mailbox`, ids and time, so sender attribution survives
reassignment without the app doing anything.

---

## 7. Migrations (one file, `0035_gmail_members.sql`, additive only)

**Phase 1 needed none.** Whether a grant is a member's is known from the app's owner and the
mailbox's owner, so `granted_by` was left out, and the callback relay carries the app's host label
in the OAuth `state` instead of a table. The columns and table below arrive with phases 2 and 3.

```sql
ALTER TABLE connection_grants ADD COLUMN granted_by TEXT;          -- NULL = legacy owner grant
CREATE TABLE gmail_rfc_ids (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  rfc_id TEXT NOT NULL, connection_id TEXT NOT NULL,
  conversation TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, rfc_id)
);
ALTER TABLE outbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'automation'; -- automation | manual
ALTER TABLE outbox ADD COLUMN send_as TEXT;        -- Formelab user whose mailbox sends
ALTER TABLE outbox ADD COLUMN conversation TEXT;
ALTER TABLE outbox ADD COLUMN cc TEXT;             -- JSON arrays, purged with the body
ALTER TABLE outbox ADD COLUMN bcc TEXT;
ALTER TABLE outbox ADD COLUMN rfc_message_id TEXT;
ALTER TABLE outbox ADD COLUMN gmail_thread_id TEXT;
```

Manual rows use `automation = 'manual'`, `run_id = ''`, `once_key = 'manual:<key>'`.
`gmail_rfc_ids` rows are deleted with the connection on disconnect and after 180 days
(housekeeping), like `gmail_messages`. No existing column changes meaning.

---

## 8. Data use (Google Limited Use, AI addendum)

- Manual sends and member mailboxes are user-facing features the person turns on for their own
  mailbox: inside Limited Use. No AI step touches Gmail data (unchanged).
- Conversation records stay under `gmail:` and so stay out of MCP. The new send endpoint is not
  in MCP either. AXCRM's own UI may show them to people the app's rules allow.
- Outbox bodies (including manual ones, cc, bcc) are purged 30 days after settling, as today.
  `gmail_rfc_ids` holds ids only.
- **Kept indefinitely, no legal review** (decision M6, owner's call): AXCRM keeps conversation
  history in `gmail:` records with no time limit. Our reading is that the AI addendum's 30-day
  derived-data limit covers only AI paths, which these are not. Accepted risk: if Google reads it
  differently, history would need trimming later.
- The privacy page gets one line: mailboxes can be connected by an app's members, each for their
  own mailbox only.

---

## 9. Audit events

Each with actor, app (`namespace/path`), mailbox, result; never tokens or content.

| Event | Actor | Details |
|---|---|---|
| `service_connect`, `service_disconnect`, `gmail_send_allowed` | mailbox owner | existing |
| `gmail_grant` | mailbox owner | existing, plus `member: true` |
| `gmail_grant_removed` | app owner or system | new: member removed, role lost, owner removed it |
| `gmail_send` | sender | new: `kind`, outbox id, recipient count, status |
| `gmail_send_failed` | sender | new: reason code |
| `gmail_denied` | caller | new: operation, reason (`no_grant`, `role`, `conversation`, `flag`) |
| ingestion | | `automation_runs` already records each message per app (ids only); no extra audit row per email |

---

## 10. Security risks and how they are handled

| Risk | Handling |
|---|---|
| App sets another sender | No `from` input anywhere; sender is resolved server-side from the session user's own grant (`buildRaw` uses the connection's verified address) |
| App owner or admin uses an agent's mailbox | Only the mailbox owner can create a grant; the app owner can only remove it. Background sends need the agent's approval of the automations' hash |
| App code sends silently while the agent is in the app | Inherent to any browser SDK. Bounded by: the agent's explicit per-app send grant, conversation write check, caps, audit of every send, dry run until live sending is on. No per-send confirm at launch (decision M7) |
| Agent replies to a lead they do not own | Conversation write check under the app's rules (4.6 step 2) |
| Removed agent keeps sending | Grant deleted on member removal; `grantUsable` re-checks access and role at every poll, run and send |
| Reassignment between scheduling and sending | `sendOne` re-reads `assigned_to` and cancels |
| Duplicate sends on retry | Idempotency key on manual sends, `once_per` on automations, existing uncertain-send reconciliation |
| Header injection via cc, bcc, subject | Address validation, line breaks stripped (existing) |
| Thread id from another mailbox | Accepted only if seen in this mailbox for this app |
| Gmail content to AI tools | Unchanged `gmail:` rule; nothing new in MCP |

**Backward compatibility:** apps without `mailboxes` behave exactly as now. Legacy grants have
`granted_by` NULL and pass the new check because the owner always has access. Existing automation
variables keep their names; `reply.from` defaults to today's behavior. The per-recipient cap for
automations is unchanged.

---

## 11. Phased plan

Each phase is its own PR with its own test plan in `docs/test-plans/` (CLAUDE.md), staging only,
synthetic joinax.com test mailboxes, `gmail_live_send` off until you approve a controlled test.

| Phase | Builds | Acceptance criteria covered |
|---|---|---|
| **0. Setup** (no code) | Decisions M1 to M8 made; create 2 or 3 synthetic joinax.com mailboxes and a test AXCRM app with `agent` and `admin` roles | |
| **1. Member mailboxes** (built Dec 6, 2026; [test plan](/test-plans/2026-12-06-gmail-member-mailboxes)) | `mailboxes` in `formelab.json` (validated at publish); Gmail page on Formelab's origin with the callback relay (4.5); `formelab.gmail.status()` and `.open()`; members may grant their own mailbox (`setGrant`); `mailboxUse` re-checked at grant, poll, run and send; grants dropped when a member is removed; app owner may drop but not send an agent's uncertain email; reconnect email points app users to the app; new message fields, `mailbox_user`, `match.mailbox`; audits `gmail_grant` (member), `gmail_grant_removed`, `gmail_denied` | 1, 2, 9 (reads), 11, 12 |
| **2. Manual send SDK** (built Dec 23, 2026; [test plan](/test-plans/2026-12-23-gmail-manual-send)) | `formelab.gmail.status / connect / disconnect / send`; runtime endpoints; conversation write check; immediate send through `sendOne`; Message-ID recorded; outbound appended to the conversation; caps; audits | 3, 4, 8, 9, 10 |
| **3. Cross-mailbox continuity and assignee sends** (built Dec 24, 2026; [test plan](/test-plans/2026-12-24-gmail-continuity)) | `gmail_rfc_ids`; reply detection by Message-ID; `{{conversation}}`; `reply.from: "assignee:..."` with revalidation before send | 5, 6, 7 |
| **4. Rollout** | Cowork runs the test plans on staging; controlled live test with two synthetic mailboxes and your approval; production behind the flags, AXCRM agents first | all |

Test focus per phase (detailed in each phase's plan): two agents connect independently; mail to
each is attributed to the right mailbox; agent A cannot send as B (status, send and grant calls
with B's ids return `not_allowed` or `not_found`); admin cannot grant or use an agent's mailbox;
removing an agent stops their sends within one tick; disconnect cancels pending sends; a retried
send with the same key sends once; reassign A to B, B replies, the lead's reply to B arrives as
`gmail.reply` on the same conversation; an app without `mailboxes` behaves as before (regression
pass of `2026-12-03-gmail-automations`); `gmail:` records still absent from MCP.

Coordination: the migration number follows whatever lands first among the D1, scheduling and MCP
work; the cron tick is shared, so phase 3's extra `messages.get` per send counts toward the same
per-mailbox call budget.

---

## 12. Decisions (made Dec 6, 2026)

| # | Decision | Outcome |
|---|---|---|
| M1 | Which agents connect Gmail | All AXCRM agents are joinax.com Workspace users. No Google changes; outside addresses stay blocked |
| M2 | Who in an app may bring a mailbox | Roles listed per app in `formelab.json` (`mailboxes.roles`) |
| M3 | Approval when automations change | Each agent re-approves for their own mailbox |
| M4 | Manual send limits | 20 per recipient per day, 100 per mailbox per day (shared with automations); automation replies unchanged |
| M5 | A lead who contacts several agents | Each agent has an independent record (key includes `mailbox_user`); no shared owner, no "set only if empty" |
| M6 | Retention of Gmail-derived history | Kept indefinitely, no legal review (accepted risk, section 8) |
| M7 | Confirmation before manual sends | None at launch; revisit if misuse appears |
| M8 | Live sending switch | `gmail_live_send` must be on for both the mailbox owner and the app owner |
| M9 | App sign-in page at a Formelab address ("Sign in to AXCRM") | Keep for launch; sign-in on each app's own address is a possible separate project later |
| M10 | Google return passes through `app.DOMAIN` | Keep the invisible relay to Formelab's origin (4.5); no per-app redirect URIs |
| M11 | Where an agent's Gmail page lives | Formelab's own origin, not the app's (security review, Dec 7): app code must not drive it or see Google's code. Agents see a Formelab address on that page |
