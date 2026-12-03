# Google infrastructure audit for Gmail automations

Status: **research only, awaiting approval.** Follow-up to
[Background automation and integrations](2026-12-03-background-automation.md). No Google Cloud
project, API, OAuth client, service account, IAM binding or Pub/Sub resource was created or changed,
and no code or configuration was modified. Written Dec 3, 2026.

Labels used throughout:

- **Verified (live)**: seen through an authenticated, read-only session during this audit.
- **Verified (docs)**: stated in current official Google documentation (checked through web search
  of the official page; direct fetches of developers.google.com were blocked from this
  environment).
- **Inferred**: follows from repository files or from other verified facts, not seen directly.
- **Unverified**: assumption or secondary source; needs checking before we rely on it.

Contents: [1 Inventory](#1-existing-google-infrastructure-inventory) ·
[2 Findings](#2-verified-findings-and-evidence) · [3 Project strategy](#3-recommended-google-project-strategy) ·
[4 Internal OAuth](#4-internal-oauth-eligibility) · [5 Gmail and Pub/Sub](#5-gmail-and-pubsub-architecture) ·
[6 Security and compliance](#6-security-and-compliance) · [7 Costs](#7-updated-cost-projections) ·
[8 Prerequisites](#8-configuration-and-implementation-prerequisites) · [9 Your manual steps](#9-manual-steps-for-you) ·
[10 Decisions](#10-open-questions-and-decisions) · [11 References](#11-official-documentation) ·
[12 Sequence](#12-recommended-implementation-sequence)

---

## Summary

- **Live Google Cloud access: none.** `gcloud` is installed in this environment but has no signed-in
  account, and no Google credentials are configured. Everything about the Cloud projects themselves
  comes from the repository and from Google's notification emails in your Gmail (read-only).
- **The existing Formelab Google project serves Google Sheets with an External, published,
  unverified OAuth app** (inferred from `docs/staging.md`). It has separate production and staging
  web clients. Its people are not all on joinax.com. That rules out switching it to Internal.
- **Google requires the Gmail watch topic to be in the same project as the OAuth client that makes
  the watch request** (verified, docs). So the Gmail client and its Pub/Sub topic must live
  together, and a bring-your-own-project model means each organization also brings its own topic.
- **Recommendation: Option B.** Create one new Google Cloud project under the joinax.com organization, with
  an **Internal** OAuth audience, Gmail API and Pub/Sub, two web clients (production, staging) and
  two topics. Internal apps skip Google's verification and the CASA security assessment and aren't
  subject to the 7-day testing expiry. Leave the Sheets project untouched. Public Gmail
  later uses a separate External project, which is a separate decision.
- **Cost for AXCRM: $0.** A handful of mailboxes is far inside Pub/Sub's 10 GiB free tier and
  Gmail's quotas. Google-side cost stays under $20 a month even at 100,000 moderate mailboxes. The
  real exposure at scale is Gmail API overage charges that Google has announced for later in 2026
  (rates unpublished) and the CASA assessment for a public launch.
- **Internal doesn't relax data rules.** Google's Workspace API user data policy still applies, and
  sending Gmail-derived content to third-party AI clients through per-app MCP needs care (section 6.3).

---

## 1. Existing Google infrastructure inventory

| Item | What we know | Label | Evidence |
|---|---|---|---|
| Google Workspace for joinax.com | Active and billed monthly ("Google Workspace: Your invoice is available for joinax.com", latest Nov 2026) | **Verified (live)**, Gmail | Invoices from payments-noreply@google.com |
| Google Cloud organization for joinax.com | Exists; you receive organization-level notices ("an upcoming security update for your organization", mandatory 2SV for Cloud Identity users from Oct 20, 2026) | **Inferred** from Gmail | Email from CloudPlatform-noreply, Jul 23, 2026 |
| Your role in that organization | You manage projects and get org notices; likely Organization Administrator | **Inferred** | Same emails; not checked in IAM |
| Formelab Google Cloud project ("the Formelab Google Cloud project") | Holds the Google Sheets OAuth clients. Name and ID **unknown**. Parent organization **unknown** (you said it was set up under the Workspace organization) | **Inferred** from `docs/staging.md` | Not seen live |
| Sheets OAuth clients | Two Web clients: production redirect `https://app.formelab.ai/services/google-sheets/callback`; staging redirect `https://app.formelab-staging.com/services/google-sheets/callback`. Secrets `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` per Worker env | **Inferred** from README 1.9, `docs/staging.md`, `src/sheets.ts` | No values read |
| Sheets scopes requested | `openid email https://www.googleapis.com/auth/spreadsheets`, offline access, `prompt=consent`, PKCE, `include_granted_scopes=true` | **Verified (code)** | `src/sheets.ts` lines 60 to 80 |
| Audience and publishing status | External (only External apps have a publishing status). "Published, so testers don't need to be test users, but Google shows 'Google hasn't verified this app'" | **Inferred** from `docs/staging.md` (Nov 28, 2026). `DECISIONS.md` still says Testing, which is older | Doc conflict: staging doc is newer |
| Verification status | Not verified | **Inferred** | Same |
| Enabled APIs | Google Sheets API at least | **Inferred** from README 1.9 | Not seen |
| Other projects | `onyx-zodiac-410000` (auto-generated ID) had inactive OAuth clients flagged for deletion (Nov 3, 2026). Google later said the notice was sent wrongly to some projects. Purpose unknown; probably not Formelab (it predates Formelab) | **Verified (live)** name only, Gmail | Google Auth Platform emails Nov 3 and Nov 6, 2026 |
| Firebase Studio projects | Some exist (migration notices) | **Verified (live)** existence only | firebase-noreply emails |
| Cloud billing | A free trial ran in early 2024 and ended ("Your trial is over"). No Cloud invoices found in Gmail. Current billing account and whether any project is linked: **unknown** | **Inferred** | googlecloud@google.com emails, 2024 |
| Pub/Sub topics, subscriptions | None referenced anywhere in the repo | **Inferred: none for Formelab** | Not seen live |
| Service accounts, IAM | Nothing referenced in the repo | **Unverified** | |
| Workspace Admin API controls (Gmail restricted? internal apps trusted?) | **Unknown** | **Unverified** | Needs Admin console |
| Google sign-in for Formelab login | Through WorkOS. Production uses Formelab's own Google client inside WorkOS per README 1.7; whether that client is in the same project is **unknown** | **Inferred** | README 1.7 |

**Not exposed in this report:** no client IDs, secrets, tokens or project numbers were read or
copied. The only identifier quoted is the project ID from Google's email.

---

## 2. Verified findings and evidence

1. **No live Cloud access.** `gcloud auth list` returned "No credentialed accounts"; no Google
   environment variables are set; wrangler is not logged in either. (Verified, live.)
2. **Workspace is real and active for joinax.com.** Monthly Workspace invoices. (Verified, live.)
3. **The Sheets app is External and published but unverified.** From `docs/staging.md`: "The
   project's app is published, so testers don't need to be test users, but Google shows 'Google
   hasn't verified this app' for the spreadsheets scope." (Inferred, repository.) An unverified
   External app using sensitive scopes is limited to 100 new users over its lifetime. (Verified,
   docs.)
4. **Watch topic and OAuth client must share a project.** The `users.watch` reference: the topic's
   project ID "must exactly match your Google developer project id (the one executing this watch
   request)". Developers hitting `Invalid topicName does not match projects/<id>/topics/*` confirm
   it. (Verified, docs.)
5. **Internal apps don't need verification.** "Internal" is only available for projects under a
   Workspace (or Cloud Identity) organization; internal apps aren't subject to the unverified-app
   screen or the 100-user cap, and restricted or sensitive scopes "don't require further review".
   Users outside the organization get `org_internal`. (Verified, docs.)
6. **Testing status expires refresh tokens after 7 days**, and organization users aren't exempt
   unless the user type is Internal. (Verified, docs.)
7. **Workspace admins can block any app, Internal included,** and can mark Gmail as a restricted
   service, which revokes tokens of apps they haven't trusted. (Verified, docs.)
8. **Gmail API overage billing is announced, not live.** Google's quota page says exceeding quota
   "is planned to incur charges to your Google Cloud billing account later in 2026"; Google has
   promised 90 days' notice. Projects created after May 1, 2026 get 6,000 units per user per minute
   and reportedly higher per-method costs; an 80 M units per day per project billing threshold is
   reported by secondary sources. (Docs for the announcement; threshold and new costs unverified.)

---

## 3. Recommended Google project strategy

| | **A. Extend the existing Formelab project** | **B. New Internal project in the joinax.com org** | **C. Bring your own Google project** |
|---|---|---|---|
| What it means | Add Gmail API, Pub/Sub, Gmail scopes to the Sheets project | A dedicated project, audience Internal, Gmail + Pub/Sub only | Each organization creates its own OAuth client, topic and push subscription; Formelab stores their client per connection |
| Complexity | Low to set up, high to make work (see next row) | Low: one project, two clients, two topics | High: per-organization setup guide, per-org OIDC identities, support burden |
| Verification and CASA | Stays External: `gmail.readonly` is restricted, so verification **and** an annual CASA assessment before more than a handful of users; switching it to Internal instead would lock Sheets to joinax.com | **None** while Internal | None for each Internal org that does it; External orgs would face it themselves |
| Effect on existing integrations | High risk: switching to Internal breaks Sheets for everyone outside joinax.com; staying External puts Gmail behind the unverified-app screen and the 100-user cap shared with Sheets | **None**: Sheets project untouched | None |
| Isolation | Gmail and Sheets share one client, one consent screen, one quota pool, one blast radius | Separate project, separate secrets, separate quotas and IAM | Strongest per tenant |
| Dev / staging / prod | Already two clients | Two clients and two topics in one project (or two projects if you prefer hard separation) | Customers' problem, plus ours for testing |
| Cost | Same Google costs | $0 at AXCRM scale; one more project to watch | Moves Pub/Sub and quota to customers; Formelab pays support time |
| Scale | Shares quota with Sheets | Internal = joinax.com users only | Scales by customers, not by us |
| Later public Gmail | Needs verification + CASA on the project that also runs Sheets | Needs a separate External project then (or flip B to External and verify) | Possible for Workspace customers who want it; consumer Gmail users can't realistically do it |

**Recommendation: B, now.** It is the only option that gives AXCRM Gmail with no Google review, no
7-day expiry and no risk to Sheets. A is wrong for our actual setup because the Sheets app is
External and has outside users. C is B generalized. Keep it as a later enterprise option, and
make sure the data model supports it from day one (`connections.oauth_client`).

**For the public release (later):** a separate External project ("Formelab Gmail") that goes
through verification and CASA, or the Sheets project if you'd rather verify both scopes in one
review. Decide when there's a first outside customer who needs Gmail. Joinax.com connections can
stay on the Internal client indefinitely: each connection records which client minted its token,
so both clients run side by side.

---

## 4. Internal OAuth eligibility

| Question | Answer | Label |
|---|---|---|
| Does our Workspace organization qualify? | Yes, if the new project's parent is the joinax.com organization. Workspace is active; a Cloud organization exists | Verified (Workspace), inferred (org parent) |
| Are Internal apps exempt from restricted-scope verification and CASA? | Yes. Internal apps aren't submitted for verification; restricted and sensitive scopes need no further review; the CASA assessment is part of restricted-scope verification | Verified (docs) |
| Is admin approval or API access configuration needed? | Possibly. If Gmail is set to "Restricted" in Admin console → Security → Access and data control → API controls, the client must be trusted there (or "trust domain-owned apps" turned on). Admins can block any app, Internal included | Verified (docs); our setting unverified |
| Do Internal refresh tokens support long-running background work? | Yes in general: the 7-day expiry applies to External apps in Testing, and organization users are exempt when the user type is Internal. Tokens still end on revocation, admin action, account suspension, and (from memory, unverified) password changes for Gmail scopes and a per-account limit on live refresh tokens per client. Health monitoring handles these | Verified (docs) for the 7-day point; rest unverified |
| Can Formelab keep serving external users while Gmail is joinax.com-only? | Yes. The Gmail client is separate; outside users simply aren't offered Gmail (feature flag), and if they try, Google returns `org_internal`. Sign-in, Sheets and everything else are unaffected | Verified (docs) for `org_internal`; rest by design |
| Can the Internal client later become External without disrupting connections? | The user type can be changed, but then the restricted Gmail scopes need verification and CASA before outside users can connect. What happens to existing Internal-era tokens on a switch is not documented; forum reports suggest re-consent | Unverified |
| Is a separate External project better for the public release? | Yes. It keeps the working Internal client stable for joinax.com, separates review risk, and lets the public client be verified with exactly the scopes it needs | Recommendation |

**Limitations:** only joinax.com accounts can connect (personal Gmail and other Workspaces can't);
Workspace admin policies apply; Google's data-use policy still applies (section 6).

---

## 5. Gmail and Pub/Sub architecture

### 5.1 Scopes (minimum)

| Need | Scope | Class | Notes |
|---|---|---|---|
| Identify the account | `openid email` | non-sensitive | As Sheets does |
| Watch the mailbox, read new messages, detect replies, thread ids | `https://www.googleapis.com/auth/gmail.readonly` | restricted | `users.watch` needs one of `mail.google.com`, `gmail.modify`, `gmail.readonly`, `gmail.metadata`. Metadata can't read bodies, which AXCRM needs to parse leads |
| Send templated replies | `https://www.googleapis.com/auth/gmail.send` | sensitive | `gmail.send` is not a watch scope. Whether `gmail.modify` includes sending is unverified, so ask for `send` explicitly |
| Not needed | `gmail.modify`, `mail.google.com` | restricted | Only if we later label or archive messages |

Request `gmail.readonly` first and `gmail.send` incrementally when an app is granted send
(`include_granted_scopes=true`), so a read-only grant never holds send power.

### 5.2 Flow

```mermaid
sequenceDiagram
  participant U as Person (joinax.com)
  participant W as Formelab Worker
  participant G as Gmail API
  participant T as Pub/Sub topic (same project as client)
  U->>W: Connect Gmail (Internal client, PKCE, offline)
  W->>G: users.watch {topicName, labelIds:[INBOX], labelFilterBehavior: INCLUDE}
  G-->>W: {historyId, expiration}
  Note over W: store historyId and expiration on the connection
  G->>T: notification {emailAddress, historyId}
  T->>W: push POST /_hooks/google/pubsub, Authorization: Bearer OIDC JWT
  W->>W: verify JWT (Google certs, aud, email = push SA, email_verified)
  W->>W: enqueue, return 204 (ack)
  W->>G: history.list(startHistoryId = stored) → messageAdded ids
  W->>G: messages.get(id) for new ones only
  W->>W: dedupe by message id; known threadId → reply; else run automations
  W->>G: messages.send {raw with In-Reply-To/References, threadId}
```

- **Watch**: `labelIds: ["INBOX"]`, include. A custom "Leads" label alone would miss tenant replies,
  because Gmail filters label individual messages, not whole threads. The Worker filters by sender
  and thread.
- **Renewal**: watches must be renewed at least every 7 days; Google recommends daily. The cron tick
  re-calls `users.watch` for each active connection once a day (100 quota units each).
- **Delivery guarantees**: Pub/Sub retries until a 2xx ack (at-least-once, may duplicate). Gmail
  itself drops notifications beyond one per second per user and doesn't queue them. Recovery: an
  hourly `history.list` from the stored `historyId` per mailbox with no recent notification; if it
  returns 404 (history too old, kept at least a week), do a bounded full sync of recent INBOX
  messages, deduped by message id.
- **Threads**: store Gmail `threadId` and the RFC 822 `Message-ID` on each lead message. Replies are
  sent with `threadId` plus `In-Reply-To` and `References` headers and a matching `Re:` subject, so
  they thread for both sides. A later inbound message in a known `threadId` is a reply.
- **Lead emails from listing sites** often have the tenant in `Reply-To`; replies go there, and the
  tenant's answer threads back.

### 5.3 Push authentication (verified, docs)

- The push subscription uses a dedicated service account (e.g. `formelab-gmail-push@…`) for OIDC.
  The Pub/Sub service agent `service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com` needs
  Service Account Token Creator (or `getOpenIdToken`) on it; whoever creates the subscription
  needs `iam.serviceAccounts.actAs` on it.
- The Worker verifies: RS256 signature against Google's certs (jose, already a dependency),
  `iss` = `https://accounts.google.com`, `aud` = the exact configured audience (the endpoint URL),
  `email` = the push service account, `email_verified` = true, not expired. Tokens can be up to an
  hour old. Anything else: 401 with no D1 write.
- `gmail-api-push@system.gserviceaccount.com` needs `roles/pubsub.publisher` on each topic.

### 5.4 No duplicate outbound emails

Gmail's send API has no idempotency key, so Formelab supplies one:

1. Before sending, insert an `outbox` row keyed by `(connection_id, once_per_key)` with a unique
   index, status `sending`, and a generated `Message-ID` (`<send-id@formelab.ai>`). If the insert
   conflicts, the email was already sent or is in flight: stop.
2. Send with that `Message-ID` header.
3. On success, mark `sent` with Gmail's message id.
4. If the Worker dies between 2 and 3, the retry finds `sending` and checks Gmail before resending:
   search `rfc822msgid:<send-id@formelab.ai>` in Sent (needs `gmail.readonly`, which we have). If
   found, mark `sent`; if not found and the row is older than a few minutes, send once more.
   **Unverified:** whether Gmail keeps a client-supplied `Message-ID` on API sends. Test in phase 1.
   If it doesn't, fall back to searching Sent for the recipient and subject within the last hour.
5. Inbound side: unique `(connection_id, gmail_message_id)`; replays of Pub/Sub messages and
   overlapping history ranges are no-ops.
6. `once_per` keys (e.g. `lead_email:property_id`) stop a second intro even if a tenant sends two
   inquiries.

### 5.5 Platform fit

Gmail uses the `connections` and `connection_grants` tables from the original proposal unchanged:

- `provider = 'gmail'`, one row per mailbox, so a person can connect several mailboxes.
- `oauth_client` names which Google client minted the token (Internal now, External later,
  customer-owned for option C). Refresh uses that client's secret.
- `scopes` records what was granted. A grant's `access` (`read`, `send`) can't exceed the scopes.
  `background = 1` is the explicit consent for automations to use it while nobody is in the app.
- `provider_state` holds `{historyId, watchExpiration, lastNotificationAt}`.
- New secrets per Worker env: `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_PUBSUB_TOPIC`,
  `GMAIL_PUSH_AUDIENCE`, `GMAIL_PUSH_SERVICE_ACCOUNT`. **The Sheets variables `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` and the `service_keys` rows (`google_sheets`) are not touched**, so Sheets
  connections keep working.
- Push notifications for replies reuse `sendNotification` (`src/push.ts`).

---

## 6. Security and compliance

### 6.1 Security

- Tokens encrypted with `SECRETS_KEK`, AAD `connection:<id>`, never sent to a browser or MCP client
  (existing pattern).
- One OAuth client per environment; production secrets only in the production Worker.
- Push endpoint accepts only verified OIDC tokens. Bodies are tiny; anything over 64 KB is rejected.
- Disconnect: `users.stop` for the watch, revoke the token at Google, delete the row, pause
  automations.
- Health: `invalid_grant` on refresh → `needs_reconnect`, email the owner, pause automations.
- Store as little mail as possible: only messages an automation matched, as the app's own data.
  Never store whole mailboxes or put bodies in logs or run rows.

### 6.2 Google's data policy still applies to Internal apps

Internal status skips **verification**; it doesn't exempt an app from the **Google Workspace API
user data and developer policy** (inferred: the policy addresses every app using Workspace APIs, and
nothing we found carves out internal apps; unverified). Its key rules, verified in Google's text:

- Use Gmail data only to provide or improve user-facing features the user asked for.
- No selling, no advertising use.
- No transfer of Workspace data to train generalized AI or ML models. Developers must commit to
  this in their privacy policies.
- Human access is restricted to user-consented support, security or legal needs.

### 6.3 Gmail-derived data through per-app MCP and third-party AI clients

AXCRM step 9 has the person's AI client (Claude, ChatGPT) read the conversation through the app's
MCP address. Our reading of the policy:

- **Likely fine**: the person explicitly connects their own AI client to their own app and asks
  it to work on their own leads. That is a user-facing feature at the user's direction.
- **The risk**: some consumer AI plans may use conversations for model training unless the user
  opts out. Formelab can't control that, and the policy forbids transfers for generalized model
  training.
- **Mitigations to adopt**:
  - Gmail-derived content reaches MCP only as the app's own records, in apps whose owner turned
    this on.
  - The MCP tool descriptions and the Connections page say plainly that Gmail content can go to
    the AI client the person connects.
  - Formelab's privacy page commits to no training and no transfer beyond the user's own
    direction.
  - Recommend business plans of AI clients (they don't train by default).

This is interpretation, not legal advice. Have it reviewed before Gmail is offered outside
joinax.com.

---

## 7. Updated cost projections

Same scenarios as the original report, per connected mailbox per month:

| Scenario | Relevant inbound emails | Mailbox notifications (all INBOX changes) | Templated sends |
|---|---|---|---|
| Light | 300 | 450 | 100 |
| Moderate | 1,500 | 2,250 | 500 |
| Heavy | 6,000 | 9,000 | 2,000 |

Assumptions: 2 KB of Pub/Sub throughput billed per notification (the 1 KB minimum on publish and on
push delivery); Gmail quota units of 2 for `history.list`, 5 for `messages.get`, 100 for
`messages.send` and `watch` (older published costs, unverified for projects created after May 1,
2026, which may be higher); daily watch renewal; hourly catch-up sweep.

### 7.1 Google-side cost Formelab pays (option B)

| Mailboxes | Light: Pub/Sub $/mo | Moderate: Pub/Sub $/mo | Heavy: Pub/Sub $/mo | Gmail units/day (moderate) | Over 80 M/day overage threshold? |
|---|---|---|---|---|---|
| AXCRM (≈3) | $0 | $0 | $0 | 6,644 | No |
| 10 | $0 | $0 | $0 | 22,147 | No |
| 100 | $0 | $0 | $0 | 221,467 | No |
| 1,000 | $0 | $0 | $0.28 | 2.2 M | No |
| 10,000 | $0 | $1.29 | $6.31 | 22 M | Heavy: yes (84 M) |
| 100,000 | $2.96 | $16.37 | $66.66 | 221 M | Moderate and heavy: yes |

- **Free allowances**: Pub/Sub's first 10 GiB a month per billing account; Gmail API usage is free
  within quota today.
- **Gmail overage**: none today. Once Google starts billing (at least 90 days' notice), a project
  passes the reported 80 M units/day at about 36,000 moderate or 9,500 heavy mailboxes (half that
  if per-method costs doubled for new projects). Under option B only joinax.com mailboxes count, so
  this can't happen before a public launch. Rates aren't published.
- **Verification and CASA**: $0 under option B. A public External Gmail client needs restricted-
  scope verification and an annual CASA assessment through an authorized lab; fees are set by the
  lab and were not checked (unverified).
- **Cloudflare side** (from the original report): about $10 per million inbound events and $7 per
  million job runs, $0 at AXCRM scale (inside Workers Paid allowances).

### 7.2 Who pays

| | |
|---|---|
| Formelab | Pub/Sub on its project (free at our scale); Gmail API quota on its project (free today; possible overage later); CASA for a public client |
| Users, through accounts they already have | Their Workspace or Gmail subscription; outgoing mail counts against their own daily sending limit (Workspace about 2,000 a day; unverified today) |
| Movable to user-owned projects (option C) | Pub/Sub, Gmail quota and overage, and verification (their own Internal client needs none) |

### 7.3 Safeguards against surprise Google charges

1. Billing budget with alerts at $1, $5 and $20 on the billing account linked to the Gmail project
   (alerts only; budgets don't cap spend).
2. Lower the Gmail API quota caps on the project to a small multiple of expected use (a real hard
   cap; requests fail instead of billing).
3. Watch only `INBOX`, not all labels; stop watches on disconnect, on deleted connections and after
   30 days without a granted app.
4. Per-connection rate limits in the Worker well under Google's per-user limit.
5. Meter Gmail units per connection in `usage_daily` (`provider_calls`), and alert in the admin
   panel at 50% of the overage threshold.
6. Pub/Sub subscription: message retention 1 day, no snapshots, no dead-letter topic (Formelab's
   queue and the catch-up sweep handle failures). Fewer billable features.

---

## 8. Configuration and implementation prerequisites

| # | Prerequisite | Who |
|---|---|---|
| P1 | A Google Cloud project under the joinax.com organization, linked to a billing account (Pub/Sub is pay-as-you-go; whether the free tier works without billing is unverified, so plan on linking one) | You |
| P2 | Gmail API and Cloud Pub/Sub API enabled on it | You |
| P3 | Google Auth Platform: audience **Internal**; app name Formelab; support and developer contact; scopes `openid`, `email`, `gmail.readonly`, `gmail.send` | You |
| P4 | Web clients: production redirect `https://app.formelab.ai/connections/gmail/callback`; staging `https://app.formelab-staging.com/connections/gmail/callback` (path to be fixed in implementation) | You |
| P5 | Topics `gmail-production` and `gmail-staging`; `roles/pubsub.publisher` for `gmail-api-push@system.gserviceaccount.com` on each | You |
| P6 | Service account `formelab-gmail-push`; Pub/Sub service agent gets Token Creator on it | You |
| P7 | Push subscriptions: production endpoint `https://formelab.ai/_hooks/google/pubsub`, staging `https://formelab-staging.com/_hooks/google/pubsub`; authentication on with the service account; audience = the endpoint URL; ack deadline 30 s; exponential retry | You |
| P8 | Workspace Admin console: check whether Gmail is a restricted service; if so, trust the two client IDs | You (Workspace admin) |
| P9 | Billing budget alerts; reduced Gmail API quota caps | You |
| P10 | Worker secrets per env (section 5.5); no changes to Sheets secrets | You, with `wrangler secret put` |
| P11 | Code: `connections`, `connection_grants`, `outbox`, Gmail connect and callback, push endpoint with OIDC check, watch renewal and catch-up in the cron tick | Implementation (after approval) |
| P12 | Local dev: Pub/Sub can't push to localhost, so dev replays captured notifications against `/_hooks/google/pubsub`; tests mock Google | Implementation |

---

## 9. Manual steps for you

**Now (read-only, to replace inferences with facts).** Run these on your own machine signed in as
ramzy@joinax.com and paste the output, or grant this session a read-only identity (Organization
Viewer, Security Reviewer, Billing Account Viewer). None of them changes anything:

```bash
gcloud organizations list
```

```bash
gcloud projects list --format="table(projectId,name,parent.type,parent.id,createTime)"
```

```bash
gcloud billing accounts list
```

For the project that holds the Sheets clients (replace `PROJECT_ID`):

```bash
gcloud billing projects describe PROJECT_ID
```

```bash
gcloud services list --enabled --project PROJECT_ID
```

```bash
gcloud pubsub topics list --project PROJECT_ID
```

```bash
gcloud iam service-accounts list --project PROJECT_ID
```

`gcloud` doesn't show OAuth consent settings, so also send screenshots (no secrets) of these pages:

- Google Auth Platform → Audience: user type and publishing status.
- Google Auth Platform → Clients: client names and redirect URIs. Hide the client IDs if you like.
- Google Auth Platform → Data access: the scopes.
- Admin console → Security → Access and data control → API controls: the Gmail service setting and
  whether domain-owned apps are trusted.

**After approval (setup):** P1 to P10 in section 8. I'll write the exact click-path and commands
for those when you approve, and confirm each step's result with you.

---

## 10. Open questions and decisions

| # | Question or decision | Recommendation |
|---|---|---|
| G1 | Approve **option B**: a new Internal project under joinax.com for Gmail, leaving the Sheets project alone | Approve |
| G2 | One Gmail project with production and staging clients and topics, or two projects | One project (simpler); two if you want staging fully separate |
| G3 | Which billing account to link (any Cloud billing account active now?) | One with budget alerts at $1, $5, $20 |
| G4 | Is the Formelab Sheets project inside the joinax.com organization, and is its audience External? | Please confirm with the screenshots above |
| G5 | Gmail through per-app MCP to AI clients (section 6.3): allow with owner opt-in and disclosure | Allow for joinax.com with opt-in; legal review before external launch |
| G6 | Public Gmail later: new External project, or verify the Sheets project for both scopes | Decide at first outside customer; leaning new project |
| G7 | Workspace 2SV enforcement (since Oct 20, 2026) for any Cloud Identity accounts: make sure the account that will own the project has 2SV | Confirm |

### Updated decisions from the original proposal

- **D1 (how AXCRM reads Gmail): option b, refined.** Formelab owns a new **Internal** project in
  the joinax.com organization (option B here). No Google verification or CASA, long-lived tokens,
  no effect on Sheets. Option a (verified External client) moves to the public launch. Option c
  (forwarding, no read scope) stays as the fallback only if Admin policy blocks the Internal app.
- **D8 (access needed): updated.** Google: the read-only commands and screenshots in section 9, or
  a read-only identity; then the setup steps P1 to P10 done by you after approval. Cloudflare,
  still needed: a read-only API token (Account Analytics, Billing read) and billing alerts. No
  write access to Google or Cloudflare is needed for me at any point; setup steps are yours.

---

## 11. Official documentation

Checked Dec 3, 2026 through web search of the official pages (direct fetches blocked here).

- Gmail push notifications: <https://developers.google.com/workspace/gmail/api/guides/push>
- `users.watch` (scopes, topic project rule, expiration): <https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/watch>
- Gmail sync and `history.list` 404 recovery: <https://developers.google.com/workspace/gmail/api/guides/sync>
- Gmail quota and planned overage charges: <https://developers.google.com/workspace/gmail/api/reference/quota>
- Gmail scopes: <https://developers.google.com/workspace/gmail/api/auth/scopes>
- OAuth production readiness and Internal apps: <https://developers.google.com/identity/protocols/oauth2/production-readiness/overview>
- OAuth app verification FAQ: <https://support.google.com/cloud/answer/13463817>
- Manage app audience (Testing 7-day expiry, `org_internal`): <https://support.google.com/cloud/answer/15549945>
- Restricted scope verification: <https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification>
- Security assessment (CASA): <https://support.google.com/cloud/answer/13465431>
- Workspace API user data and developer policy: <https://developers.google.com/workspace/workspace-api-user-data-developer-policy>
- Workspace blog on AI and API policy: <https://workspace.google.com/blog/ai-and-machine-learning/api-policy-protections>
- Admin: control which apps access Workspace data: <https://support.google.com/a/answer/13152743>
- Pub/Sub push authentication: <https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions>
- Pub/Sub pricing: <https://cloud.google.com/pubsub/pricing>

Secondary, used only where marked unverified: [Gmail quota change on May 1, 2026](https://github.com/ronboger/mishmail/issues/16),
[Nylas Gmail quota guide](https://cli.nylas.com/guides/gmail-api-quotas-2026),
[topic-project mismatch reports](https://github.com/superset-sh/superset/pull/8586).

---

## 12. Recommended implementation sequence

1. **You:** the read-only checks in section 9; decisions G1 to G7.
2. **You:** create the Internal project and resources (P1 to P9) in staging configuration first;
   budget alerts before anything else.
3. **Build (after approval), staging only:** `connections` and `connection_grants`, Gmail
   connect and callback, push endpoint with OIDC verification, watch and renewal, `history.list`
   sync, inbound dedupe, `outbox` with idempotent send. Feature flag `automations`, admins only.
4. **Prove it on staging** with a joinax.com test mailbox:
   - replayed notifications produce no duplicates;
   - a killed Worker between send and record doesn't resend;
   - a dropped notification is caught by the sweep;
   - a revoked token pauses cleanly;
   - Sheets connections still work.
5. **Production:** add the production client and topic secrets, turn the flag on for you, build
   AXCRM on the automation engine.
6. **Later:** Connections page with multiple mailboxes and grants for everyone at joinax.com;
   decide G6 before any outside customer.
