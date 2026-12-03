# Google infrastructure audit for Gmail automations

Status: **option D approved; staging built** (update below). Follow-up to
[Background automation and integrations](2026-12-03-background-automation.md). Written Dec 3,
2026; **revised the same day after a live, read-only audit** of the Google Cloud organization, the
Cloudflare account and the production database. No Google Cloud project, API, OAuth client, service
account, IAM binding, billing setting or Pub/Sub resource was created or changed. No Cloudflare
resource, binding or setting was changed. No code, migration or deployment. The `gcloud` sign-in
used for the audit was revoked at the end (`gcloud auth revoke`).


> **Update, Dec 3, 2026: option D chosen and set up by the owner.** Project *Formelab Gmail Internal*
> (joinax.com organization), Gmail API only, Internal audience with `openid`, `userinfo.email`,
> `gmail.readonly` and `gmail.send`; one web client, "Formelab Gmail – Staging", whose only redirect is
> `https://app.formelab-staging.com/connections/gmail/callback`; Gmail API set to Unrestricted for
> internal apps in the Workspace. The client's id and secret are the staging Worker secrets
> `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` (never in the repository or logs). Section 5.2's
> polling flow is what was built (every minute); 5.3 (Pub/Sub) stays deferred. A production client
> (redirect `https://app.formelab.ai/connections/gmail/callback`) is added only when production is approved.

Evidence labels used throughout:

- **Live**: seen during this audit through an authenticated, read-only command (`gcloud` signed in as
  the joinax.com owner, used only for `list`, `describe` and `get-iam-policy`; the Cloudflare API with
  the environment's account token; aggregate `SELECT` queries on D1).
- **Docs**: stated in current official Google documentation, found through web search of the official
  page (direct fetches of Google's documentation hosts are blocked from this environment).
- **Repo**: read from this repository.
- **Unverified**: an assumption, a secondary source, or something only a console page or the Admin
  console can show. Each one has a manual check in section 11.

Contents: [Summary](#summary) · [1 Inventory](#1-verified-inventory) ·
[2 OAuth configuration](#2-oauth-configuration-of-the-existing-project) ·
[3 Workspace and Google rules](#3-workspace-configuration-and-googles-current-rules) ·
[4 Options A to D](#4-project-strategy-options-a-to-d) · [5 Gmail design](#5-gmail-integration-design) ·
[6 Reliability](#6-reliability-and-duplicate-email-protection) ·
[7 Data policy and AI](#7-google-data-policy-and-ai-access) · [8 Costs](#8-google-side-costs) ·
[9 AXCRM validation](#9-axcrm-validation) · [10 Setup steps](#10-setup-steps-cli-versus-console) ·
[11 Your manual steps](#11-manual-steps-for-you) · [12 Decisions](#12-decisions) ·
[13 Sources](#13-sources)

---

## Summary

- **The Formelab project is `formelab-511505`**, inside the joinax.com organization, with only the
  Google Sheets API enabled. **Billing is off**: the organization's one billing account is closed,
  and no project has billing. No Gmail API, no Pub/Sub, no service accounts, no explicit org
  policies. (Live)
- **Gemini is not in that project.** Formelab's Gemini feature uses each person's own API key
  (repo). The only Gemini project in the organization, `gen-lang-client-0013567672`, is an unbilled
  AI Studio project holding two keys, which looks like the owner's personal key, not Formelab
  infrastructure. (Live for the project, unverified for its purpose)
- **Outside users depend on Formelab's Google setup.** 19 of the 20 production accounts are outside
  joinax.com. Only one Sheets connection exists today, and it belongs to joinax.com, so no outside user
  depends on Sheets *yet*. Whether the WorkOS Google sign-in client also lives in `formelab-511505` is
  the one fact that decides whether that project could ever change audience; only the console shows
  it. (Live for the counts, unverified for WorkOS)
- **Recommendation changed: Option D, "Internal and lean".** One new Internal project under
  joinax.com with **only the Gmail API enabled**: no billing account, no Pub/Sub, no service accounts.
  Formelab's existing once-a-minute scheduler polls each connected mailbox with `history.list`. That
  is the same latency target as push (under a minute) at AXCRM's scale, and it removes the push
  endpoint, the OIDC verification and its five configuration items. Leaving billing off also acts as
  a hard cap on Google charges. Pub/Sub push becomes a later, additive step when the number of
  mailboxes or a public launch needs it.
- **Gmail rewrites the `Message-ID` you set** (secondary reports, consistent across sources), so the
  earlier duplicate-send design is replaced. It now uses a pending, sending, sent, failed and
  uncertain state machine with a custom `X-Formelab-Send-Id` header. Uncertain sends are never
  resent automatically, and dry run comes first (section 6).
- **New Google terms matter for AI access.** Google's Workspace AI Tools Addendum (effective
  Feb 1, 2027) governs AI agents reaching Workspace data. Gmail-derived records are therefore
  **excluded from per-app MCP by default** (section 7).
- **Cost for AXCRM: $0 at Google and $0 incremental at Cloudflare.** Cloudflare usage today is under
  2% of the Workers Paid allowances. (Live)

---

## 1. Verified inventory

### 1.1 Google Cloud

| Item | Finding | Label | Evidence |
|---|---|---|---|
| Signed-in identity | `ramzy@joinax.com`, holding Organization Administrator, Project Creator and Billing Account Creator at the organization | Live | `gcloud organizations get-iam-policy` filtered to that member |
| Organization | `joinax.com`, ID `335018516914` (Workspace customer `C01nr0pkk`) | Live | `gcloud organizations list` |
| Formelab project | `formelab-511505` ("Formelab"), parent: the organization, created Oct 13, 2026 | Live | `gcloud projects list` |
| Its enabled APIs | `sheets.googleapis.com` plus Google's defaults (Logging, Monitoring, Storage, BigQuery and similar). **No** `gmail`, `pubsub`, `generativelanguage`, `iap` | Live | `gcloud services list --enabled` |
| Its billing | Not enabled, no billing account linked | Live | `gcloud billing projects describe` |
| Its IAM | One binding: `roles/owner` for `ramzy@joinax.com` | Live | `get-iam-policy` |
| Its service accounts | None | Live | `iam service-accounts list` |
| Its Pub/Sub | None (API not enabled) | Live | services list |
| Gemini | Project `gen-lang-client-0013567672` ("Default Gemini Project", the one AI Studio creates). `generativelanguage` enabled; billing off, so free tier. Two API keys, "Default Gemini API Key" (Mar 3, 2026) and "Orbit test key" (Oct 9, 2026), both restricted to `generativelanguage.googleapis.com`. Key strings were not read | Live | `services api-keys list` (names and restrictions only) |
| How Gemini is billed in Formelab | Each person saves their own Gemini API key; Formelab stores it encrypted in `service_keys` and enforces daily caps. Formelab pays nothing | Repo | `src/gemini.ts`, `migrations/0008`, `0022` |
| Other projects | `bamboo-insight-410000` and `onyx-zodiac-410000` ("My First Project", 2024; onyx-zodiac has Sheets enabled and is linked to the closed billing account); two `sys-…` projects in folder `apps-script` (Apps Script's own) | Live | projects list, folders describe |
| Billing accounts | One: "My Billing Account", **closed** (`open: False`). No budgets readable | Live | `billing accounts list/describe` |
| Spend | $0: no open billing account, no project with billing | Live (inferred from the above) | |
| Org policies | No explicit policies. Effective values: `iam.allowedPolicyMemberDomains` allows all; `gcp.resourceLocations` allows all; key-creation and default-SA constraints not enforced | Live | `org-policies list` and `describe --effective` |
| OAuth clients, audience, publishing, verification | **Not readable by CLI.** The IAP OAuth Admin API that `gcloud iap oauth-brands` used is shut down (gcloud's own warning: turned down Jan 19, 2026, permanently Mar 19, 2026) | Live (the warning); values unverified | Needs the console (section 11) |

### 1.2 Formelab's use of Google (production database, aggregate counts only)

| Item | Finding | Label |
|---|---|---|
| Accounts | 20 people: 1 at joinax.com, 19 elsewhere | Live (`SELECT … GROUP BY domain`) |
| Sheets connections (`service_keys`, `google_sheets`) | Production: 1, joinax.com. Staging: 1, joinax.com | Live |
| Gemini keys | Production: 2 (1 joinax.com, 1 elsewhere) | Live |
| Sheets OAuth scopes | `openid email https://www.googleapis.com/auth/spreadsheets`, offline, `prompt=consent`, PKCE | Repo (`src/sheets.ts`) |
| Sheets clients | Production and staging web clients in "the Formelab Google Cloud project", redirect `…/services/google-sheets/callback` | Repo (`docs/staging.md`, README 1.9) |
| Sign-in | WorkOS AuthKit. README 1.7 says production uses Formelab's own Google client inside WorkOS. Which project holds it: **unknown** | Repo; project unverified |

### 1.3 Cloudflare (for the Google-side decisions; full table in the [architecture doc](2026-12-03-background-automation.md#24-consumption-and-spend))

Last 30 days, production plus staging: 175,000 Worker requests, 571 CPU-seconds, 1.77 M D1 rows read,
57,600 rows written, D1 5.4 MB, R2 4.4 MB. No Cron Triggers, Queues or Workflows. (Live)

---

## 2. OAuth configuration of the existing project

| Question | Answer | Label |
|---|---|---|
| Internal or External | External. Only External apps have a publishing status, and the repo describes the app as published. The project is inside the organization, so Internal would be *technically* selectable | Repo + live (parent); needs screenshot |
| Testing or Production | Production ("published") | Repo (`docs/staging.md`, Nov 28, 2026; `DECISIONS.md` saying Testing is older) |
| Verification | Not verified ("Google hasn't verified this app" for the Sheets scope) | Repo |
| Scopes | `openid`, `email`, `spreadsheets` (sensitive) | Repo |
| Clients and redirect URIs | Production `https://app.formelab.ai/services/google-sheets/callback`, staging `https://app.formelab-staging.com/services/google-sheets/callback`; possibly a WorkOS client | Repo; WorkOS unverified |
| Do outside users depend on it today? | For Sheets, no: the only connections are joinax.com. For sign-in, **possibly**: if the WorkOS Google client is in this project, all 19 outside accounts that use Google sign-in depend on it | Live counts; WorkOS unverified |
| Would changing the audience to Internal disrupt anyone? | It would stop every outside person from connecting Sheets (`org_internal`), and, if the WorkOS client is here, from **signing in with Google**. It would also end Sheets as a public feature. **Don't change it** | Docs (`org_internal`) + live counts |

---

## 3. Workspace configuration and Google's current rules

| Question | Answer | Label |
|---|---|---|
| Does joinax.com qualify for Internal apps? | Yes. Internal needs a project whose parent is a Workspace or Cloud Identity organization, which `335018516914` is | Live + docs |
| Is the Gmail API restricted in the Admin console? | Unknown. In Admin console → Security → Access and data control → API controls, Gmail can be Unrestricted, Restricted (only Trusted apps), or restricted for high-risk scopes only. Switching to Restricted revokes tokens of untrusted apps | Docs; our setting unverified |
| Are domain-owned apps trusted automatically? | Unknown. The same page has a setting to trust all domain-owned apps; otherwise the new client is trusted individually (needs the Service Settings admin privilege, which an owner has) | Docs; setting unverified |
| Is admin approval required for Internal clients? | Only if Gmail is Restricted and domain-owned apps aren't trusted. Admins can block any app, Internal included | Docs |
| Org policies that would block the design? | None. No explicit policies; member domains and resource locations allow all; nothing restricts Gmail API, Pub/Sub or service accounts | Live |
| Extra licenses or subscriptions? | None from Google Cloud. Each connected mailbox must be a licensed Workspace user with Gmail (a Google Group or alias can't sign in to OAuth). Workspace edition: unverified | Docs + inference |
| Persistent background access without the 7-day expiry? | Yes. The 7-day refresh-token expiry applies to External apps in Testing; it doesn't apply to Internal apps. Tokens still end on: revocation by the user or admin; the 100-refresh-tokens-per-account-per-client limit (oldest silently invalidated); a password change when the token has Gmail scopes; 6 months unused; account suspension | Docs for the 7-day rule; the other causes from Google's OAuth page as quoted by secondary sources |
| Restricted-scope verification and CASA | `gmail.readonly` is restricted. External apps using it need restricted-scope verification, and apps that store or transmit restricted-scope data on servers need an **annual** CASA security assessment. Internal apps aren't submitted for verification, and their restricted scopes need no further review | Docs (scopes page, CASA page); Internal exemption from the verification FAQ and audience pages, checked in the first audit |
| Sending limits | Workspace: about 2,000 messages per user per rolling 24 hours (500 for trial accounts); exceeding it blocks sending for up to 24 hours. API sends count | Docs (some page versions differ; recheck when building) |

---

## 4. Project strategy: options A to D

The audit adds two facts that the first version didn't have. First, `formelab-511505` is already in
the organization, has billing off, and must stay External because outside people sign in or will
connect Sheets. Second, **Pub/Sub is the only piece that needs billing**. The Gmail API works on
unbilled projects, as Sheets does on `formelab-511505` today (live).

| | **A. Extend `formelab-511505`** | **B. New Internal project, Gmail + Pub/Sub push** (previous recommendation) | **C. Customer-owned projects** | **D. New Internal project, Gmail API only, polled** (recommended) |
|---|---|---|---|---|
| What gets created | Gmail API on the existing project; Gmail scopes on the External app; Pub/Sub topic, SA, push subscription; **billing account reopened** | Project; Gmail + Pub/Sub APIs; billing account; 2 clients; 2 topics; push SA and IAM; 2 push subscriptions | Per customer: project, client, topic, subscription | Project; Gmail API; 2 clients. **Nothing else** |
| Implementation complexity | Medium; plus risk work on the live app | Medium-high: OIDC push endpoint, watch renewal, sweep, polling fallback anyway | High | **Lowest**: one cron loop calling `history.list` |
| Incremental cost | Pub/Sub $0 at our scale, but needs billing | $0 at our scale, but needs billing | Moved to customers | **$0, and no billing account at all** |
| OAuth verification | Needed for Gmail scopes on an External app; meanwhile the unverified-app screen and the 100-user cap, shared with Sheets | None (Internal) | Their concern | None (Internal) |
| CASA | Required (restricted scope, data on servers) before going beyond a handful of users | None while Internal | Their concern | None while Internal |
| Security, isolation | Gmail and Sheets (and maybe sign-in) share one client, consent screen and blast radius; a Google enforcement action on Gmail could hit Sheets and sign-in | Separate project | Strongest | Separate project; also the smallest attack surface (no public push endpoint, no SA) |
| Sheets, Gemini, sign-in | **At risk** | Untouched | Untouched | Untouched |
| Background reliability | Push + fallback | Push + fallback; depends on watch renewal and Pub/Sub | Varies per customer | Polling has no watch to expire and no dropped notifications; latency is the poll interval (≤ 1 min) |
| Production and staging | Existing clients plus new | Two clients, two topics | Customers' | Two clients in one project |
| External users later | Verification + CASA on the project that runs Sheets | Needs a separate External project | Possible for Workspace customers | Needs a separate External project (same as B); add Pub/Sub there |
| Maintenance, scale | Couples features | More moving parts | Heavy support | Polling cost is negligible; Gmail quota is the ceiling: one poll a minute is 3,300 to 11,000 units per mailbox per day, so about 7,000 heavy to 24,000 light mailboxes reach Google's reported 80 M units per day threshold (half that if new-project costs doubled). Push is added at about 1,000 mailboxes, well before |

**Recommendation: D.** It is the simplest architecture that meets both goals. It creates the least
infrastructure (one project, one API, two clients), leaves Sheets, Gemini and sign-in untouched,
needs no verification or CASA, and needs no billing account. It also doesn't build a push pipeline
that AXCRM's scale doesn't need. The data model is identical to B (a `historyId` cursor per
mailbox), so push is an additive trigger later, not a rewrite.

**Why not A, even though it creates fewer projects:** the shared External app would put Gmail's
restricted scope on the app that serves Sheets and possibly sign-in for outside people. Google's
verification and CASA would then apply to the shared app, and any enforcement would hit all of it.
A saves one project and spends that saving on risk to live features.

**Also considered and rejected for now:**

- *Forwarding plus send-only*: a Gmail filter forwards inquiries to a Cloudflare Email Routing
  address, and `gmail.send` replies. It needs no restricted scope, but each user must set up filters
  and verify forwarding, replies are hard to capture reliably, and uncertain sends can't be
  reconciled without reading Sent. Keep it as the fallback if an admin policy blocks restricted
  scopes.
- *Google's Workspace MCP servers* are for an AI assistant reading mail, not for deterministic
  background automation. They are useful in section 7.

---

## 5. Gmail integration design

### 5.1 Scopes

| Need | Scope | Class |
|---|---|---|
| Identify the account | `openid email` | non-sensitive |
| List history, read new messages, find replies, reconcile sends in Sent | `gmail.readonly` | restricted |
| Send templated replies | `gmail.send` | sensitive |

Request `gmail.readonly` at connect time, and request `gmail.send` incrementally when an app is first
granted send, with `include_granted_scopes=true`. A read-only grant then never holds send power.
`gmail.modify` and `mail.google.com` aren't needed.

### 5.2 Flow (polling, phase 2)

```mermaid
sequenceDiagram
  participant U as Agent (joinax.com)
  participant W as Formelab Worker
  participant D as D1
  participant G as Gmail API
  U->>W: Connect Gmail (Internal client, PKCE, offline, prompt=consent)
  W->>G: token exchange; users.getProfile → historyId
  W->>D: connections row: encrypted refresh token, historyId, status active
  loop every minute (existing cron tick)
    W->>D: claim due mailboxes (lease, compare-and-set)
    W->>G: history.list(startHistoryId, historyTypes=messageAdded, labelId=INBOX)
    alt no changes
      W->>D: nothing written (cursor unchanged)
    else new messages
      W->>G: messages.get(id) for each new id
      W->>D: insert inbound row (unique connection_id + message id) for matched messages
      W->>W: enqueue automation run (Queue)
      W->>D: advance historyId only forward (compare-and-set)
    end
  end
  W->>G: messages.send (via outbox, section 6.2)
  W->>U: push notification (existing src/push.ts)
```

- **Poll cost**: one `history.list` (2 quota units) per mailbox per minute, about 1.5 ms of CPU, made
  inline in the cron tick in batches. Mailboxes aren't queued one by one, which is what made polling
  expensive in the first report's model (that figure is corrected in the architecture doc).
- **Threads**: store Gmail `threadId` and the inbound `Message-ID` on the lead. Replies go out with
  `threadId`, `In-Reply-To`, `References` and a `Re:` subject. A later inbound message in a known
  `threadId` is a tenant reply.
- **Listing-site leads** often carry the tenant in `Reply-To` (often a relay address); reply there.
- **Several mailboxes**: one `connections` row per mailbox; a person can connect several (default cap
  3, section 8).
- **Refresh**: tokens are refreshed lazily when within 5 minutes of expiry, as `src/sheets.ts` does
  today, and only one refresh per connection runs at a time (lease). `invalid_grant` sets
  `needs_reconnect` (section 6.1).
- **Disconnect**: revoke the token at Google, delete the stored token, pause the connection's
  automations, keep the lead records (they're app data), and purge stored message bodies.
- **Existing integrations are protected**: new secrets `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` per
  Worker env. `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and the `service_keys` rows for Sheets
  and Gemini are untouched.

### 5.3 Later: Pub/Sub push (phase 5, or before about 1,000 mailboxes)

When it's needed, add it to the Internal project (and to the External project for a public launch).
That means reopening or creating a billing account, enabling Pub/Sub, creating a topic with
`roles/pubsub.publisher` for `gmail-api-push@system.gserviceaccount.com`, and creating a push service
account. The Pub/Sub service agent gets Token Creator on that account. The push subscription uses
OIDC, and its audience is the endpoint URL. The Worker verifies `iss`, `aud`, `email`,
`email_verified` and the signature (jose is already a dependency). Push only *triggers* the same
`history.list` sync, so polling stays as a slower fallback (every 15 minutes) and watch renewal
runs daily. The topic must be in the same project as the OAuth client (docs).

---

## 6. Reliability and duplicate-email protection

### 6.1 Failure matrix (inbound)

| Failure | Design |
|---|---|
| Duplicate notifications (push mode) | A notification carries no work, only "sync this mailbox". Syncs are idempotent, so duplicates cost one `history.list` |
| Out-of-order notifications | Ignored. Sync always reads from the stored cursor, and the cursor only moves forward: `UPDATE … SET history_id = ? WHERE id = ? AND history_id = ?` with the larger value |
| Overlapping history ranges | Unique `(connection_id, gmail_message_id)` on inbound rows; a second insert is a no-op, so no second run |
| Concurrent processing of one mailbox | Per-connection lease (`sync_lease_until`) claimed by compare-and-set; a second tick or push skips it. Lease 2 minutes, so a crashed holder frees it |
| Queue retries | Runs are keyed by inbound row id; the consumer checks run status before work; every step is idempotent (6.3) |
| Worker crash mid-sync | Cursor advances only after inbound rows are written, so the next tick re-reads the range and dedupes |
| Expired watch (push mode) | Renewed daily; if no notification for 15 minutes, the fallback poll runs anyway. Polling mode has no watch |
| Stale `historyId` (404) | Read `users.getProfile` historyId first, then bounded full sync: `messages.list q="in:inbox newer_than:3d"` (max 500), dedupe, then set the cursor to the profile value |
| Revoked token or `invalid_grant` | Connection set to `needs_reconnect`; its automations pause; owner gets one email and one push; polling stops until reconnect |
| Rate limits (429, `rateLimitExceeded`, `userRateLimitExceeded`) | Per-connection `backoff_until` with exponential backoff and Retry-After; a platform token bucket keeps total Gmail calls under a set rate; never retried tighter than 1 minute |
| Missed notifications | Polling can't miss. In push mode, the fallback poll covers it |
| Partial automation failure | Steps record completion per run (`run_steps`); a retried run skips completed steps; data writes use deterministic keys; `email.send` goes through the outbox, so a retry can never send again |
| Gmail outage | Polling backs off; cursors hold; on recovery the history range is processed in order |

### 6.2 Outbound state machine

Gmail has no idempotency key, and **Gmail replaces a client-supplied `Message-ID`** with its own.
Several independent developer reports say so, and that the original is kept only in
`X-Google-Original-Message-ID`. The same reports say custom `X-` headers survive (unverified with
Google; a phase 2 test confirms it). So the design never relies on `Message-ID`, and never assumes an
outbox row proves anything about delivery.

```mermaid
stateDiagram-v2
  [*] --> dry_run: automation in dry-run mode
  [*] --> pending: automation live
  pending --> sending: claim (compare-and-set, attempt += 1, lease 2 min)
  sending --> sent: 2xx with Gmail message id
  sending --> failed: definite rejection (400, 401 after refresh, 403 permission, 429 quota)
  sending --> uncertain: timeout, network error, 5xx, or lease expired (Worker died)
  failed --> pending: retryable (429, 401 fixed) and attempts < 3
  failed --> [*]: terminal (bad address, permission) → owner notified
  uncertain --> sent: reconciliation finds it in Sent
  uncertain --> needs_review: not found after the reconciliation window
  needs_review --> pending: owner chooses Send anyway
  needs_review --> cancelled: owner chooses Don't send
  dry_run --> [*]
```

- **Before sending**: insert `outbox` with a unique `(connection_id, once_per_key)` and a random
  `send_id`. A conflict means this email already exists in some state, so stop.
- **The send** carries `X-Formelab-Send-Id: <send_id>`. Only a 2xx with an `id` moves the row to
  `sent`; Gmail's id and `threadId` are stored.
- **Uncertain is never resent automatically.** Reconciliation waits 5 minutes (search indexing),
  then lists `in:sent to:<recipient> after:<attempt time − 1 min>`. It fetches each candidate's
  metadata with `metadataHeaders=X-Formelab-Send-Id` and matches the exact id. Found means `sent`;
  not found after two checks (5 and 30 minutes) means `needs_review`. The owner gets a push, and the
  Automations tab shows "We couldn't confirm this email was sent", with **Check Sent** (opens Gmail),
  **Send anyway** and **Don't send**.
- **Pre-send failures** (token refresh failed, rendering failed) happen before any request leaves,
  so the row returns to `pending` safely.
- **Sent search reliability** (unverified): Gmail search is eventually consistent, which is why the
  window is 5 and 30 minutes and the final step is a person, not a resend.
- **Caps**: per connection, 100 sends a day; per person, 3,000 a month; per recipient, one email per
  `once_per` key forever, plus at most 3 automated emails a day.

### 6.3 Dry run

Every new automation that has an `email.send` step **starts in dry run**. Runs execute fully: they
match, extract, write records and render the email. The email is written as an `outbox` row in
`dry_run` with recipient, subject and body, and nothing is sent. The Automations tab lists "Would
have sent" emails. The owner turns on live sending per automation, and every connection also has a
**Pause sending** switch. Dry-run rows count toward run limits but not send limits. A later option
is "approve each email" mode (each send waits for a tap). It isn't needed in phase 3.

---

## 7. Google data policy and AI access

### 7.1 What applies (docs)

- **Workspace API user data and developer policy, Limited Use.** It applies to every app using
  Workspace APIs, and nothing exempts Internal apps. The rules: use Gmail data only to provide
  user-facing features; no selling; no ads; human access only with consent, for security or for
  legal needs; no transfer except as needed for the feature, as the user directs, or by law; and
  **no use or transfer to train non-personalized AI or ML models**. Apps must state publicly that they
  follow the Limited Use requirements.
- **Workspace AI Tools Addendum** (published Nov 24, 2026; enforcement from Feb 1, 2027). It covers
  software in which an AI agent, harness or model reaches Workspace user data. Such agents must use
  Google's Workspace MCP servers or the CLI rather than raw REST; direct-REST agents are reportedly
  held to Standard-tier quotas. It bars training on Workspace data, bars permanent raw storage, and
  caps retention of derived data (30 days, per a security research note on the addendum; Google's
  own wording unconfirmed). Data must be deleted when a user disconnects. Admins get agent controls
  under API controls.

### 7.2 What it means for Formelab

| Question | Answer |
|---|---|
| Is Formelab's Gmail automation covered by the AI addendum? | Not as designed: steps are deterministic (match, extract, template), with no AI model reaching Gmail data. Keep phases 2 to 4 that way. (Inference; get legal review) |
| Are user-directed transfers to the person's own AI client allowed? | Limited Use permits transfers the user directs for a user-facing feature. But once a Formelab MCP tool hands Gmail-derived content to an AI agent, Formelab arguably becomes part of an AI tool's path to Workspace data, which brings in the addendum's rules on retention, deletion and channel. Uncertain; don't depend on it |
| Do consumer AI plans add training risk? | Yes. Some consumer plans train on conversations unless the user opts out, and Formelab can't control that, while Google forbids transfers used to train generalized models |
| Is explicit consent enough? | Necessary but not sufficient. It doesn't cure training by the downstream client, and the addendum has no personal-use exception (secondary source) |
| Does Formelab need technical restrictions? | Yes, below |

### 7.3 Conservative design (recommended)

1. **Provenance on every record.** App data written by an automation from a Gmail message carries
   `source = 'gmail'` (a column on `kv` rows written by automations, or a reserved key prefix).
2. **Excluded from MCP by default.** `src/appmcp.ts` filters out Gmail-sourced records and fields.
   This needs no setting, so the Formelab connector's `kv_get`/`kv_list` and every per-app MCP
   address return them only if step 3 applies.
3. **Owner opt-in per app, structured fields only.** An owner may allow AI clients to read
   *structured* lead fields (name, phone, property, status, dates) that an automation extracted.
   Raw message bodies and quoted email text are never exposed through MCP. The opt-in screen says
   plainly that the AI client's own data rules apply.
4. **Bounded storage.** Raw bodies are kept only on the inbound row, for 30 days (aligned with the
   addendum's derived-data limit), then trimmed to the structured fields. Everything goes on
   disconnect.
5. **For "let my AI read my email"**, point people to Google's own Workspace MCP servers, which
   Google governs and admins control, instead of relaying mail through Formelab.
6. **Privacy page** (`src/privacy.ts`): add a Google user data section that includes the required
   Limited Use statement, says what Gmail data is read, stored and for how long, and confirms no
   training and no selling. This is needed even for Internal.
7. **No Formelab AI on Gmail data** until a separate review. AI steps (later phases) run with the
   user's key and are excluded from Gmail-derived input until that review.

This keeps Formelab eligible for public verification later: Google's reviewers check the privacy
page, scope minimization and data handling, and this design already meets them.

---

## 8. Google-side costs

| Adoption (mailboxes) | Design | Google cost per month | Gmail quota units per day (moderate) |
|---|---|---|---|
| AXCRM, 3 to 10 | D (polling) | **$0** | 15,000 to 49,000 |
| 100 | D | $0 | 0.5 M |
| 1,000 | D | $0 | 4.9 M (heavy 11 M) |
| 10,000 | push (Pub/Sub) | $0 light, $2 moderate, $10 heavy | about 25 M |
| 100,000 | push | $5 light, $25 moderate, $100 heavy | about 250 M: **over the reported 80 M/day overage threshold** |

- Polling: 2,880 units per mailbox per day plus fetches and sends, so 3,300 to 11,000 units per
  mailbox per day. Push removes the polling term. Per-user limits (6,000 units per user per minute
  for new projects) are far away.
- **Gmail overage** is announced for "later in 2026", with 90 days' notice and rates unpublished.
  **With no billing account on the project, there is nothing for Google to charge**: requests
  would fail at quota instead. That is a real hard cap, and the reason to keep billing off until
  push is needed. (Inference from how Cloud billing works; confirm when Google publishes the
  overage rules.)
- Pub/Sub (later): $40 per TiB beyond 10 GiB free, 1 KB minimum per message; 2 KB per notification
  modeled.
- **Compliance**: $0 while Internal. A public External Gmail client needs restricted-scope
  verification (no Google fee) and an annual CASA assessment by an authorized lab. The lab sets the
  fee; it wasn't checked and is commonly reported as hundreds to a few thousand dollars a year
  (unverified).
- **One-time**: $0 cash. About an hour of your console and Admin work (section 11).

Cloudflare costs and the combined model are in the
[architecture doc, section 8](2026-12-03-background-automation.md#8-infrastructure-cost-projections).

---

## 9. AXCRM validation

| Step | How it works | Exists today | Missing |
|---|---|---|---|
| 1. Tenant inquires on a listing site | Outside Formelab | | |
| 2. Inquiry arrives in Gmail | The agent's licensed joinax.com mailbox | Yes | Decide which mailbox(es) (G5) |
| 3. Formelab is notified | Cron poll, ≤ 1 minute (push later) | Nothing | Cron tick, Gmail connection, sync loop |
| 4. Fetch the message | `messages.get`, decrypt token in the Worker | Token encryption, lazy refresh pattern (`src/sheets.ts`) | Gmail client, `connections` table |
| 5. Identify lead and property | Deterministic parsers per source (sender domain + patterns), property match on address and listing ID from app data | Nothing server-side | `match`/`extract` steps; parsers for each listing site. Lead emails contain zero-width characters that break naive text matching, so normalize first |
| 6. Create or update the lead | `kv.set`/`kv.update` under the app's rules | App data, rules engine | Server-side writes by automations, with provenance |
| 7. Send the intro email | Template + outbox + dry run | Nothing | `email.send` step, outbox, `gmail.send` |
| 8. Capture replies | Known `threadId` = reply; appended to the lead | Nothing | Thread association in the sync loop |
| 9. Phone push with the app closed | `sendNotification` with a system sender | **Yes** (shipped Dec 3, tested on iPhone) | A "system" sender variant |
| 10. Manage in AXCRM and AI client | AXCRM app UI; MCP per section 7.3 | Per-app MCP | Provenance filter; the AXCRM app itself |

**No paid AI is needed.** Every step is deterministic. **Unresolved dependencies**: listing-site
formats change, so parsers need a test corpus of real (redacted) lead emails and a "couldn't parse"
path that still creates a lead and notifies. Also needed: which mailboxes connect, and the Admin
console settings (section 11).

---

## 10. Setup steps: CLI versus console

None of these have been run. Option D needs only rows 1 to 6 and 12 to 13.

| # | Step | How | Notes |
|---|---|---|---|
| 1 | Create project `formelab-gmail` under org `335018516914` | CLI: `gcloud projects create formelab-gmail --organization=335018516914` | You have Project Creator (live) |
| 2 | Enable Gmail API | CLI: `gcloud services enable gmail.googleapis.com --project formelab-gmail` | No billing needed |
| 3 | Branding and audience **Internal** | **Console only**: Google Auth Platform → Branding, Audience | The CLI path (IAP OAuth API) is shut down |
| 4 | Data access: `openid`, `email`, `gmail.readonly`, `gmail.send` | **Console only** | |
| 5 | Web clients: production redirect `https://app.formelab.ai/connections/gmail/callback`; staging `https://app.formelab-staging.com/connections/gmail/callback` | **Console only** | Secrets go straight into `wrangler secret put`, never into chat |
| 6 | Admin console: Gmail API access; trust the two client IDs if Gmail is Restricted | **Admin console only** | |
| 7 | Billing account (push only) | Console (reopen the closed account or create one; payment method) | Not needed for D |
| 8 | Pub/Sub API, topics (push only) | CLI | Later |
| 9 | Publisher grant for `gmail-api-push@system.gserviceaccount.com` | CLI | Later |
| 10 | Push service account and Token Creator for the Pub/Sub agent | CLI | Later |
| 11 | Push subscriptions with OIDC | CLI | Later |
| 12 | Worker secrets `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` (staging, then production) | `wrangler secret put` | You run it |
| 13 | Gmail API quota caps lowered | Console (APIs → Gmail → Quotas) | A real cap, unlike budgets |

Offline tokens, refresh, polling, recovery, several mailboxes, revocation and protection of existing
integrations are all code (sections 5 and 6).

---

## 11. Manual steps for you

**Before approval (read-only, about 10 minutes).** Screenshots without secrets; hide client IDs
if you like:

1. Google Cloud console → project **formelab-511505** → Google Auth Platform → **Audience**: user type
   and publishing status.
2. Same project → **Clients**: each client's name and authorized redirect URIs. *This answers whether
   the WorkOS Google client lives here* (a redirect to WorkOS's domain or your auth domain).
3. Same project → **Data access** (scopes) and **Verification center** (status).
4. WorkOS dashboard → Authentication → Google OAuth: whether it uses your own client, and the client
   ID's prefix only, enough to match it to step 2.
5. Admin console → Security → Access and data control → **API controls**: the Gmail row of
   "Manage Google services" (Restricted or not), and the "trust domain-owned apps" setting.
6. Admin console → Billing → Subscriptions: the Workspace edition, to confirm Gmail licenses for the
   AXCRM mailboxes.
7. Cloudflare: add **Billing Read** to the existing account token (it expires Dec 28, 2026), or send
   screenshots of Billing → Subscriptions and Billing → Notifications. These are the only
   Cloudflare facts not checked live.

**After approval (setup):** section 10, rows 1 to 6 and 12 to 13, in that order. I'll give exact
click paths and confirm each result with you. Rows 7 to 11 wait for push.

---

## 12. Decisions

| # | Decision | Recommendation |
|---|---|---|
| G1 | Option **D**: new Internal project, Gmail API only, polling; no billing, Pub/Sub or service accounts | Approve |
| G2 | One Gmail project with production and staging clients (vs two projects) | One project |
| G3 | Keep Google billing off until push is needed | Yes; it is the hard cap |
| G4 | `formelab-511505` stays External and unchanged | Yes |
| G5 | Which mailboxes connect first (each agent's own, or a shared licensed leads mailbox) | Your call; the design supports both |
| G6 | Gmail-derived records excluded from MCP by default; owner opt-in for structured fields only (7.3) | Approve |
| G7 | New email automations start in dry run (6.3) | Approve |
| G8 | Public Gmail later: a new External project with push, verification and CASA | Decide at the first outside customer |

---

## 13. Sources

Official (checked Dec 3, 2026 through search; direct fetches blocked here):

- Gmail push and `users.watch` (topic in the client's project, renewal): <https://developers.google.com/workspace/gmail/api/guides/push>
- Gmail sync and history 404 recovery: <https://developers.google.com/workspace/gmail/api/guides/sync>
- Gmail quota and planned overage charges: <https://developers.google.com/workspace/gmail/api/reference/quota>
- Gmail scopes (restricted, security assessment when stored or transmitted): <https://developers.google.com/workspace/gmail/api/auth/scopes>
- OAuth verification FAQ (Internal apps): <https://support.google.com/cloud/answer/13463817>
- Security assessment (CASA, annual): <https://support.google.com/cloud/answer/13465431>
- Workspace API user data and developer policy (Limited Use, AI training): <https://developers.google.com/workspace/workspace-api-user-data-developer-policy>
- Workspace AI Tools Addendum: <https://workspace.google.com/terms/ai-tools/>
- AI agent protections announcement: <https://workspace.google.com/blog/product-announcements/built-for-trust-and-control-new-ai-agent-protections-and-developer-tools-in-google-workspace>
- MCP servers, CLI and usage tiers: <https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html>, <https://developers.google.com/workspace/guides/quota-usage-tiers>
- Admin: control which apps access Workspace data: <https://knowledge.workspace.google.com/admin/apps/control-which-apps-access-google-workspace-data>
- Gmail sending limits: <https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace>
- Pub/Sub pricing: <https://cloud.google.com/pubsub/pricing>; push authentication: <https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions>

Secondary (used only where marked unverified):

- Message-ID rewriting: [Mixmax](https://www.mixmax.com/engineering/moving-to-the-gmail-api), [pl_mail PR](https://github.com/karatektus/pl_mail/pull/706), [TabMail issue](https://github.com/TabMail/tabmail-ios/issues/1546), [ConnectOnion](https://docs.connectonion.com/blog/gmail-kept-the-body-and-changed-the-id)
- Addendum analysis: [Cloud Security Alliance note](https://labs.cloudsecurityalliance.org/research/csa-research-note-platform-agent-access-chokepoints-20261129/)
- Refresh-token limits: [Formstack](https://help.formstack.com/hc/en-us/articles/44593146748051-Google-Account-Token-Limitations)
- Gmail quota changes for new projects: [mishmail issue](https://github.com/ronboger/mishmail/issues/16)
