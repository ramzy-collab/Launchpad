# Background automation and bring-your-own-provider integrations

Status: **approved in its lean form and built for staging** (see the update below). Production is not deployed.
Research and architecture only. Written Dec 3, 2026. **Revised the same day after a live, read-only
audit** of the Cloudflare account, the Google Cloud organization and the production database (see
the [Google infrastructure audit](2026-12-03-google-infrastructure-audit.md)). Revised sections:
1, 2.4, 8.6, 9, 10, 13, 14, 15, 16. Labels: **live** (seen in the accounts), **docs** (official
documentation), **repo** (this repository), **unverified**.


> **Update, Dec 3, 2026: approved and built for staging ("Internal and lean").** The decisions below
> replace the proposal where they differ; the rest of this document stays as background.
>
> - **Gmail only, joinax.com only**: a new Internal project, *Formelab Gmail Internal*, with only the
>   Gmail API and one web client (staging redirect `https://app.formelab-staging.com/connections/gmail/callback`).
>   `formelab-511505`, Sheets and WorkOS are untouched. No Google billing, Pub/Sub or service accounts.
> - **Polling, not push**: one shared Cron every minute (`[triggers]` and `[env.staging.triggers]`; production's cron does nothing until the Gmail secrets are set and the `gmail` flag is on for someone)
>   polls each mailbox that an app may use in the background, with Gmail's history cursor
>   (`history.list`, INBOX, up to 5 pages a tick), and a bounded look back (3 days, 100 messages,
>   deduplicated) if the cursor expires. Section 5.6 (push first) and the Pub/Sub parts of 3, 4 and 8 are deferred.
> - **No Queue yet**: runs, retries (3, with backoff) and dead letters live in D1 (`automation_runs`).
>   A Queue is added when one tick can't keep up (about 25 mailboxes a minute today; raise
>   `CONNECTIONS_PER_TICK` first). Incremental cost at AXCRM's size: **$0** (inside Workers Paid).
> - **Built** (migration `0033_gmail_automations.sql`, `src/gmail.ts`, `src/automations.ts`,
>   `src/automationspec.ts`): connect with read access first, Allow sending later (incremental
>   consent); per-app grants (read, send, background); declarative automations in `formelab.json`
>   (match, extract, save under `gmail:`, reply once per thread, notify); thread-aware replies and
>   reply detection; an outbox that never resends an uncertain email (checked in Sent by
>   `X-Formelab-Send-Id`, then left for the owner); dry run by default; caps (section 10's numbers);
>   flags `gmail` (everything) and `gmail_live_send` (the send kill switch, off on staging);
>   Gmail-derived records hidden from MCP (`gmail:` keys). Test plan:
>   `docs/test-plans/2026-12-03-gmail-automations.md`.

Contents:

1. [Executive summary](#1-executive-summary)
2. [Existing infrastructure audit](#2-existing-infrastructure-audit)
3. [Recommended platform architecture](#3-recommended-platform-architecture)
4. [Architecture diagrams](#4-architecture-diagrams)
5. [Background execution architecture](#5-background-execution-architecture)
6. [External integrations architecture](#6-external-integrations-architecture)
7. [Provider authentication and billing comparison](#7-provider-authentication-and-billing-comparison)
8. [Infrastructure cost projections](#8-infrastructure-cost-projections)
9. [Cost per active user](#9-cost-per-active-user)
10. [Cost protection and usage metering](#10-cost-protection-and-usage-metering)
11. [Security and multi-tenant isolation](#11-security-and-multi-tenant-isolation)
12. [Recommended initial release scope](#12-recommended-initial-release-scope)
13. [Implementation plan](#13-implementation-plan-revised-phases-0-to-5)
14. [Risks and tradeoffs](#14-risks-and-tradeoffs)
15. [Decisions that need your approval](#15-decisions-that-need-your-approval)
16. [Final recommendation](#16-final-recommendation)
- [Appendix A: sources and verification](#appendix-a-sources-and-verification)
- [Appendix B: cost model](#appendix-b-cost-model)

---

## 1. Executive summary

**The one fact that shapes everything:** Formelab apps are static HTML, CSS and JS. They have no
server code. Everything an app does today happens in a browser tab, through `window.formelab`
(`src/sdk.js`) calling the Worker. "Business logic that runs when nobody has the app open" therefore
needs a place for that logic to live and run on the server. That is the real new capability; the
scheduling plumbing around it is cheap and small.

**Recommendation in one paragraph.** Keep the single Worker. Add one Cron Trigger (a one-minute
scheduler tick), one Cloudflare Queue (with a dead-letter queue) consumed by the same Worker, and a
handful of D1 tables. Apps declare **automations** in `formelab.json` (the access-rules file they
already ship): a trigger (schedule, delay, incoming webhook, provider event such as a new Gmail
message, or a data change) and a short list of **steps** from a fixed catalog (match and extract,
save to app data, send an email from the user's own mailbox, send a push notification, call a
connector, call an AI model with the user's own key). Steps run in Formelab's Worker under the
app's access rules, with the app owner's authorized connections, never with code the app ships.
External services are reached through a generalized **Connections** layer that grows out of
today's `connectors`, `service_keys` and Google Sheets OAuth code: people connect an account once,
then grant individual apps read, write or send permission. **Revised:** new Gmail messages are found
by the existing one-minute scheduler polling each connected mailbox with `history.list`, through a
new Internal Google project that has only the Gmail API enabled. No Pub/Sub and no Google billing
until mailbox count or a public launch needs push
([audit, section 4](2026-12-03-google-infrastructure-audit.md#4-project-strategy-options-a-to-d)).

**Cost.** Formelab already pays the $5/month Workers Paid plan (repo; the subscription itself wasn't
readable). Live usage is under 2% of its allowances. **Revised:** with the per-person caps in section
10.1, the worst case is about **$0.11 per active person per month**. The earlier $0.15 holds only
if inbound mail is capped per person rather than per mailbox; uncapped, 3 mailboxes reach $0.35. A
typical person costs **$0.003 to $0.03**. Up to roughly 1,000 typical people the incremental bill is **$0 to $5 a month**, because
the Workers Paid allowances absorb it. The every-minute job is the single most expensive pattern
($0.30 per job per month, about 15 times a 15-minute job), so it is gated. AI, SMS, search and email
volume are paid by users on their own accounts.

**AXCRM can be built on existing infrastructure plus the three additions above.** Inbound lead to
introductory email in well under a minute under normal conditions, replies pushed to the iPhone
with the push code shipped Dec 3, 2026, and the conversation readable by the user's AI through the
per-app MCP address (agent access step 5). The hard part is not Cloudflare; it is **Google's
restricted-scope rules for reading Gmail**, which need a decision from you (section 15, D1).

**What I could not verify (revised).** Current consumption, crons, queues and Google projects are now
verified live (section 2.4 and the audit). Still unverified: the Cloudflare subscription, invoices and
billing notifications (the account token lacks Billing Read), the OAuth audience and clients of
the Google project (console only), and the Workspace Admin API settings. Direct page fetches of developers.cloudflare.com, developers.google.com and
learn.microsoft.com are blocked from this environment; prices were checked through web search of
those official pages on Dec 3, 2026, and each figure in Appendix A is marked with how it was
verified.

---

## 2. Existing infrastructure audit

### 2.1 What is deployed (verified from the repository)

One Worker (`formelab`, `src/index.ts`) serves every host: the home page and sign-in, the web app,
the admin panel, the MCP connector and OAuth provider, the deploy API, and every published app on
`<label>.formelab.app`. Staging is a full copy (`docs/staging.md`). `wrangler.toml`:

| Component | Binding / config | Current purpose | Reuse for this initiative |
|---|---|---|---|
| **Workers** | `formelab`, `limits.cpu_ms = 30000`, `nodejs_compat`, observability on | Everything. Hono router; one fetch handler dispatching by host | **Yes.** Add `scheduled` and `queue` handlers to the same Worker. No new Worker needed |
| **D1** | `DB` = `launchpad` (staging `launchpad-staging`) | People, apps, spaces, sharing, app data (`kv`, `kv_user`), secrets, connectors, service keys, audit, usage (`mcp_calls`, `app_visits`), rate counters, push devices and prefs | **Yes** for automations, runs, connections, grants and usage rollups. Run history must shard or move out at scale (section 5.7) |
| **R2** | `BUCKET` = `launchpad-sites` | Published app files | Optional: archived run history and large email bodies |
| **Workers KV** | `OAUTH_KV` | OAuth grants for the Formelab MCP connector and per-app MCP (`workers-oauth-provider`) | No new use. Not used for app data (app data is D1) |
| **Rate limiting** | `PROXY_LIMITER`, `WAITLIST_LIMITER`, `LOGIN_LIMITER`, `RESPONSES_LIMITER`, `VIEWER_LIMITER` | Per-minute limits | **Yes**: add an `AUTOMATION_LIMITER` per owner. Also D1 `rate_counters` (`bumpCounter`, `dailyLimit` in `src/secrets.ts`) for daily caps |
| **Email Service** | `EMAIL` send_email, sender `hello@formelab.ai` | Platform notification emails (waitlist, sharing) | Platform alerts only. App emails should go from the user's own mailbox |
| **Durable Objects** | none | | Not needed for the initial release |
| **Cron Triggers** | none | | **Add one** (`* * * * *`) |
| **Queues** | none | | **Add one** plus a dead-letter queue |
| **Workflows** | none | | Defer (section 5.3) |
| **Background processing** | `ctx.waitUntil` only (emails, usage writes, R2 cleanup). Housekeeping is probabilistic: `pruneAudit` runs on 1% of high-volume audit writes, `rate_counters` cleanup on 2% of limiter calls | | The cron tick can take over housekeeping deterministically |

### 2.2 Capabilities the design builds on (verified from code)

| Capability | Where | State | Reuse |
|---|---|---|---|
| **Auth** | WorkOS AuthKit (`src/login.ts`, `src/signin.ts`), per-app host sessions, Access fallback | Shipped | Automations act as the app owner; no new sign-in |
| **Multi-tenancy** | Every app is its own origin; `canViewSite`; `requireManageableSite`; access rules `formelab.json` (`src/rules.ts`), app members and roles (`src/members.ts`) | Shipped | Automations are declared in the same file and checked by the same rules engine |
| **Secrets** | AES-256-GCM with `SECRETS_KEK`, AAD binding each ciphertext to its owner (`src/secrets.ts`). App secrets with host allow-lists, a proxy, SSRF guard (`src/ssrf.ts`) | Shipped | Same encryption for connection tokens |
| **Integrations** | `connectors` table: a person's API key, host allow-list and auth style, used by apps that list it (`src/connectors.ts`). Built-in Gemini (`src/gemini.ts`, `service_keys`). Google Sheets OAuth with lazy token refresh (`src/sheets.ts`). Supabase per-person identity tokens (`src/supabaseid.ts`) | Shipped behind `connected_apps` | **Extend, don't replace.** These are already "connect once, apps use it without seeing the key". Missing: multiple accounts per provider (`service_keys` key is `(owner_email, service)`), per-app read/write/send grants, health status, background use |
| **MCP** | Formelab connector (`src/mcp.ts`, OAuth via `src/oauth.ts`), per-app address `<app-host>/mcp` with rules-scoped tools (`src/appmcp.ts`) | Shipped; `app_mcp` flag | AXCRM step 9 needs nothing new: the conversation lives in app data, which the app's MCP address already exposes per the app's rules |
| **Push notifications** | Web Push with VAPID, `sendNotification(env, site, sender, raw, origin)` and `sendFromOutside` (`src/push.ts`), limits of 30 sends per person per minute and 2,000 per app per day | Shipped Dec 3, 2026, verified on a physical iPhone with the app closed | Called directly from an automation step with a "system" sender |
| **Usage metering** | `mcp_calls`, `app_visits`, admin Metrics page (`src/metrics.ts`), daily Gemini caps per owner and per viewer | Shipped | Add `usage_daily` rollups keyed by owner, app, connection and automation |
| **Audit** | `audit` table, app Activity tab | Shipped | Every automation run that changes data or sends something writes an activity row |

### 2.3 Live apps (verified through the Formelab MCP connector)

There is no AXCRM app yet. Related apps in the `agencyx` space: **Unified Inbox** (uses Gemini),
**AX Listings**, **AX Apply**. Connectors already in use across apps: `gemini`, `serpapi`,
`unsplash`, `elevenlabs`, and one Google Sheet. So the "user brings the key" pattern is already
proven in production for four providers.

### 2.4 Consumption and spend

**Revised with live data** (Cloudflare API with the account's token, GraphQL analytics, last 30 days
to Dec 3, 2026; D1 aggregate queries).

| Item | Production (`formelab`) | Staging | Allowance used | Label |
|---|---|---|---|---|
| Worker requests | 153,060 | 21,580 | 1.7% of 10 M | Live |
| Worker CPU | 483 s | 88 s | 1.9% of 30 M ms | Live |
| D1 rows read | 1,687,755 | 80,940 | < 0.01% of 25 B | Live |
| D1 rows written | 49,898 | 7,693 | 0.1% of 50 M | Live |
| D1 storage | 4.9 MB | 0.5 MB | 0.1% of 5 GB | Live |
| R2 | 4.37 MB, 126 objects | 47 KB, 36 objects | negligible | Live |
| Workers KV (`OAUTH_KV`) | small (OAuth grants only) | small | negligible | Live |
| Workers Logs | about one event per request (estimated from requests; not separately readable) | | about 1% of 20 M | Unverified |
| Cron Triggers | none | none | | Live |
| Queues, Workflows | none | none | | Live |
| Rate limiting | 5 bindings (`PROXY`, `WAITLIST`, `LOGIN`, `RESPONSES`, `VIEWER`) plus D1 `rate_counters` | same | free | Repo |
| Subscription and bill | Workers Paid $5/month is required by `send_email`; invoices, other subscriptions and **billing notifications not readable** (token lacks Billing Read) | | | Repo; unverified |
| Accounts | 20 people (1 joinax.com) | | | Live |
| WorkOS | Free up to 1M MAU (`src/vendors.ts`) | | | Repo |
| Google Cloud | Project `formelab-511505` in the joinax.com org, Sheets API only, **billing off**; organization's only billing account is closed | | | Live |

**Headroom before automations cost anything:** about 9.8 M requests, 29 M CPU ms, 49.9 M D1 writes
and 1 M queue operations a month. Queue operations bind first: about 333,000 automation runs a month
fit before the first cent. That covers about 160 moderate people or AXCRM many hundred times over.

---

## 3. Recommended platform architecture

Principles applied: one Worker, shared infrastructure, nothing provisioned per user or per app,
event-driven where the provider supports it, a fixed catalog of steps rather than arbitrary code in
the first release, and every unit of work metered and capped.

**Formelab owns:** scheduling, the queue, retries, run history, the step engine, the connections
vault and token refresh, webhook endpoints, the single Pub/Sub topic and push endpoint, push
notifications, metering and limits.

**Users bring:** their accounts with external services (Gmail or Outlook mailbox, AI API keys,
Twilio, SerpAPI, Supabase). Every message sent, every AI token, every SMS and every search is billed
by that provider to the user.

**New infrastructure, total:**

1. One Cron Trigger on the existing Worker (`* * * * *`).
2. One Queue `automation-jobs` and one dead-letter queue `automation-dlq`, consumed by the existing
   Worker. Repeated for staging and dev.
3. D1 migrations for automations, schedules, runs, connections, grants, event dedupe and usage.
4. On Google Cloud: one Pub/Sub topic and one push subscription (only if Gmail goes the Formelab-
   client route; see D1 in section 15).

No Durable Objects, no Workflows, no Workers for Platforms, no per-app Workers in the initial
release.

---

## 4. Architecture diagrams

### 4.1 Platform overview

```mermaid
flowchart LR
  subgraph Sources[Triggers]
    CRON[Cron tick, every minute]
    HOOK[Incoming webhooks<br/>/_hooks/:id]
    PS[Google Pub/Sub push<br/>/_hooks/google/pubsub]
    GRAPH[Microsoft Graph notifications<br/>later]
    DATA[App data change<br/>formelab.kv set]
  end

  subgraph Worker[formelab Worker, one deploy]
    SCHED[scheduled handler:<br/>find due schedules]
    INGEST[ingest: verify, dedupe,<br/>match automations]
    Q[(Queue<br/>automation-jobs)]
    RUN[queue handler:<br/>step engine]
    CONN[Connections vault:<br/>decrypt, refresh, rate limit]
    METER[Usage + limits]
  end

  subgraph Stores
    D1[(D1: automations, schedules,<br/>runs, connections, grants,<br/>usage_daily, app kv)]
    DLQ[(Dead-letter queue)]
  end

  subgraph Out[Effects]
    MAIL[User's Gmail / Outlook send]
    PUSH[Web Push<br/>src/push.ts]
    KV[App data<br/>src/kv.ts]
    API[User's APIs: OpenAI,<br/>Anthropic, Twilio, SerpAPI...]
  end

  CRON --> SCHED --> Q
  HOOK --> INGEST
  PS --> INGEST
  GRAPH -.-> INGEST
  DATA --> INGEST
  INGEST --> Q
  Q --> RUN
  RUN --> CONN --> MAIL & API
  RUN --> PUSH & KV
  RUN --> METER --> D1
  RUN --> D1
  Q -- after 3 retries --> DLQ
```

### 4.2 Connect once, grant per app

```mermaid
flowchart TB
  U[Person] -- Connect, OAuth or key --> C[(connections<br/>one row per account)]
  C -- grant read / write / send --> G1[(connection_grants<br/>app A)]
  C -- grant read only --> G2[(connection_grants<br/>app B)]
  A[App A: browser SDK or automation] -->|formelab.connections.gmail.send| V{Vault checks grant,<br/>rules, rate, budget}
  V -->|token never leaves Worker| P[Provider API]
```

### 4.3 AXCRM inbound lead

```mermaid
sequenceDiagram
  participant T as Tenant
  participant G as Gmail (user's mailbox)
  participant PS as Google Pub/Sub
  participant W as Formelab Worker
  participant Q as Queue
  participant D as D1 (AXCRM data)
  participant P as iPhone (Web Push)
  participant AI as User's AI (MCP)

  T->>G: Inquiry email
  G->>PS: watch notification {email, historyId}
  PS->>W: POST /_hooks/google/pubsub (OIDC token)
  W->>W: verify token, look up mailbox
  W->>Q: enqueue {connection, historyId}
  W-->>PS: 204 (ack)
  Q->>W: consume
  W->>G: history.list since stored historyId
  W->>G: messages.get (new messages only)
  W->>D: dedupe by message id, store historyId
  W->>W: run "new inquiry" automation: match lead source, extract contact and property
  W->>D: upsert lead, log activity
  W->>G: messages.send (template, from user's address, in thread)
  W->>D: record run, usage
  Note over T,G: Later: tenant replies
  G->>PS: notification
  PS->>W: push, same path
  W->>W: "reply" automation: thread belongs to a lead
  W->>D: append message to lead
  W->>P: sendNotification "Sam replied about 12 Main St"
  AI->>W: <axcrm-host>/mcp read lead conversation (per app rules)
```

---

## 5. Background execution architecture

### 5.1 Where app logic runs: three options

| Option | How | Cost | Safety | Maturity | Verdict |
|---|---|---|---|---|---|
| **A. Declarative steps** | `automations` in `formelab.json`; Formelab's Worker runs a fixed catalog of steps | Lowest: shares the one Worker | Highest: no foreign code, every step metered, analyzable before publish | Ours to build; reuses rules, kv, push, connectors | **Initial release** |
| **B. App code in Dynamic Workers** | App ships `automations/*.js`; Formelab loads it with the Worker Loader API in an isolate with no network except Formelab bindings | $0.002 per unique Worker loaded per day after beta (secondary sources; waived in beta) plus normal CPU. 1,000 active apps ≈ $60/month, 10,000 ≈ $600/month | Good (isolate per app, `globalOutbound` can be cut off) | **Open beta**, no GA date found | Phase 3 "code step", when GA |
| **C. Workers for Platforms** | One user Worker per app in a dispatch namespace | $25/month plan (20M requests, 60M CPU ms, 1,000 scripts, then $0.02 per script) on top of Workers Paid | Good | GA | Not justified: per-app deploy pipeline and cost for logic option A covers |

Why A first: the use cases listed (reminders, follow-ups, digests, sync, auto-reply, notify) are
mostly "when X, do a few known things". A fixed catalog lets publish-time checks (the builder
already validates `formelab.json`) reject automations that exceed limits, lets the cost of every
run be known up front, and needs no sandbox. When people need real logic, B adds a `code` step
without changing triggers, queue, history or limits.

### 5.2 Engine: Cron + Queue + D1

- **Scheduler tick** (`scheduled` handler, every minute): `SELECT ... FROM schedules WHERE
  next_run_at <= ?now AND paused = 0 LIMIT 500`, enqueue each as a job, advance `next_run_at` in
  the same batch with a compare-and-set so two overlapping ticks can't double-enqueue. Also runs
  housekeeping: Gmail watch renewal, catch-up sweeps, history pruning, health checks.
- **One-time delayed tasks**: delays up to 24 hours go straight to the queue with `delaySeconds`
  (Queues' maximum is 24 hours). Longer delays are a `schedules` row with a single `next_run_at`.
- **Events** (webhook, Pub/Sub, data change) are verified and deduplicated at ingest, answered
  quickly, then enqueued. The provider gets its acknowledgment in milliseconds; the work happens in
  the consumer.
- **Consumer** (`queue` handler): loads the automation, checks the owner's budget and the app's
  limits, runs the steps in order, writes one run row, adds to the usage rollup.
- **Retries**: the queue retries a failed job (default 3, with backoff); then the message goes to
  the dead-letter queue and the run is marked failed. Steps that send something carry an
  idempotency key (`run_id:step_index`) stored before the send, so a retry never sends twice.
- **Cancellation**: a job carries `run_id`; cancelling sets `runs.status = 'cancelled'`, which the
  consumer checks before each step. Schedules are paused or deleted in D1.
- **Execution history**: `runs` rows, shown on the app's page (new Automations tab) and readable
  by the owner's AI through MCP.

### 5.3 Why not Workflows or Durable Objects now

- **Workflows** give durable multi-step execution, per-step retries, `sleep` up to 365 days and
  `waitForEvent`. They cost more per unit for this shape of work: AXCRM's lead flow is about 5
  steps, which is 5 billed steps per lead ($0.80 per 100,000 beyond 500,000 a month) against one
  queue message (3 operations at $0.40 per million). Their state retention (7 days default, 30 max)
  also doesn't replace our own run history. **Adopt later** for long, multi-day sequences ("if no
  reply in 3 days, follow up; then in 7 days..."), where `step.sleep` and `waitForEvent` are
  exactly right and the step count is low.
- **Durable Objects** would serialize work per mailbox or per owner. D1 compare-and-set on the
  stored `historyId` and a unique index on message ids give the same safety for Gmail at this scale.
  **Adopt later** as the sharding unit for run history and per-owner counters once a single D1
  becomes the bottleneck (section 5.7).

### 5.4 Triggers in scope

| Trigger | Initial release | Notes |
|---|---|---|
| Schedule (cron-like or "every N minutes") | Yes | Minimum interval 15 minutes by default |
| One-time delay ("in 2 hours") | Yes | Queue `delaySeconds` up to 24 h; D1 schedule beyond |
| Incoming webhook | Yes | `https://formelab.ai/_hooks/<id>` with a per-endpoint secret; HMAC or provider signature check |
| Gmail new message | Yes (AXCRM) | Pub/Sub push, label-filtered watch |
| App data change | Yes | When an app writes a key under a watched prefix; fires after commit |
| Google Calendar, Outlook mail, Outlook calendar | Phase 2 | Calendar push channels; Microsoft Graph subscriptions |
| Twilio inbound SMS | Phase 2 | Webhook with `X-Twilio-Signature` |

### 5.5 Step catalog (initial)

`match` (conditions on the event: sender domain, subject, regex), `extract` (named regex captures,
header and address parsing, zero-width-space stripping for syndicated lead emails), `lookup` (find
a record in app data by field), `kv.set` / `kv.update` (app data, under the app's rules acting as
the owner), `email.send` (through a granted mailbox connection, from a template with `{{field}}`
placeholders, threaded as a reply), `notify` (push, reusing `sendNotification`), `connector.fetch`
(an owner connector, existing host allow-list), `ai.generate` (Phase 3: the owner's own key), and
`stop`. No loops; at most 20 steps.

### 5.6 Polling vs push

Push wherever the provider offers it (Gmail via Pub/Sub, Microsoft Graph subscriptions, Calendar
push channels, Twilio webhooks). Polling is the fallback only: an hourly catch-up `history.list` per
connected mailbox, which Google itself recommends because Gmail drops notifications beyond one per
second per user and doesn't queue them. Polling a mailbox every minute to hit the 1 to 2 minute
target would cost about 30 times more than push for Formelab and use far more of the Google quota
(section 8.4).

### 5.7 Scaling limits to plan for

- **D1 is one database with a 10 GB cap and serialized writes.** Run history at 7-day retention is
  about 0.03 MB per light user, 0.34 MB per moderate user and 6 MB per heavy user. 100,000 moderate
  users is about 34 GB: over the cap. Plan: from about 10,000 active users, move `runs` and
  `usage_daily` into a few separate D1 databases sharded by owner (or per-owner Durable Object
  SQLite), keep only failures plus the last 100 runs per automation, and roll successes into daily
  counts. Write throughput hits the same wall: 100,000 people with an every-minute job is about
  1,700 jobs a second, which is why every-minute schedules are gated.
- **Queue** consumers autoscale; set `max_concurrency` so a burst can't overwhelm D1 or a provider.
- **CPU**: steps are I/O-bound. Web Push encryption and MIME parsing are the CPU hot spots,
  estimated at 10 to 25 ms per run; the global `cpu_ms = 30000` limit is far away.

---

## 6. External integrations architecture

### 6.1 Extend what exists

Today there are three storage shapes for the same idea: `connectors` (custom API keys, many per
person), `service_keys` (Gemini key, Google Sheets OAuth tokens; one per person per service) and app
`secrets` (per app). The proposal adds one general table and moves the first two into it over time,
keeping every existing SDK call working.

```sql
-- One row per connected external account. A person may have several per provider.
CREATE TABLE connections (
  id TEXT PRIMARY KEY,                 -- c_...
  owner_email TEXT NOT NULL REFERENCES users(email),
  provider TEXT NOT NULL,              -- 'gmail', 'google-calendar', 'outlook', 'openai', 'anthropic', 'twilio', 'custom:<name>'...
  label TEXT NOT NULL,                 -- 'ramzy@joinax.com', 'Work OpenAI key'
  auth TEXT NOT NULL,                  -- 'oauth' | 'api_key'
  scopes TEXT NOT NULL DEFAULT '[]',   -- what the person allowed at the provider
  iv TEXT NOT NULL, ciphertext TEXT NOT NULL,   -- tokens or key, AES-256-GCM, AAD 'connection:<id>'
  kek_version INTEGER NOT NULL DEFAULT 1,
  oauth_client TEXT,                   -- NULL = Formelab's client; else the person's own client id (BYO)
  status TEXT NOT NULL DEFAULT 'ok',   -- 'ok' | 'needs_reconnect' | 'error' | 'revoked'
  last_ok_at INTEGER, last_error TEXT, expires_at INTEGER,
  provider_state TEXT,                 -- e.g. Gmail {historyId, watchExpiration}
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

-- Which apps may use which connection, and how.
CREATE TABLE connection_grants (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  access TEXT NOT NULL,                -- JSON: ["read"] | ["read","write"] | ["send"] ...
  background INTEGER NOT NULL DEFAULT 0, -- may automations use it while nobody is in the app
  granted_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, site_id)
);
```

Rules carried over unchanged from today's connectors: the credential never reaches a browser; an
app uses only what its owner granted; people the app is shared with act through the owner's
connection only within the app's access rules (`src/rules.ts`, step 6 of agent access); every use
is audited.

### 6.2 Lifecycle

- **Connect**: OAuth authorization-code flow on `app.formelab.ai/connections/<provider>/callback`
  (the Sheets callback is the model), PKCE, `state` bound to the session, refresh token required.
  Or paste an API key, checked with one cheap provider call before saving.
- **Token refresh**: lazy, on use, 60 seconds before expiry (as `sheets.ts` does today), plus the
  cron tick refreshing connections with background grants before they expire, so a 3 a.m. job
  isn't the first to find a dead token. Concurrent refreshes are tolerated by Google and Microsoft;
  the row update is compare-and-set on `updated_at`.
- **Health**: a failed refresh (`invalid_grant`) sets `needs_reconnect`, pauses dependent
  automations, emails the owner once and shows a banner on the Connections page. `last_ok_at`
  drives a green, yellow or red dot.
- **Revoke**: Disconnect calls the provider's revoke endpoint, stops any Gmail watch or Graph
  subscription, deletes the row (grants cascade) and pauses automations that used it.
- **Rate limits**: per connection with the Rate Limiting binding, set below the provider's limit
  (Gmail: Formelab keeps each mailbox well under Google's per-user quota). 429 responses back off
  through the queue.

### 6.3 The Connections page

An account-level page in the web app (next to Connected apps, which it absorbs): each connected
account with its status, last use, and the apps allowed to use it, each with a read, write or send
badge and a Remove button. One primary action per screen: **Connect an account**. On an app's own
page, an Automations tab lists its automations, their last runs, and Pause.

### 6.4 SDK (illustrative)

Declared in `formelab.json`, so the builder can check it at publish:

```json
{
  "everyone": "none",
  "roles": { "agent": { "leads": "all" } },
  "connections": {
    "inbox": { "provider": "gmail", "access": ["read", "send"], "background": true }
  },
  "automations": [
    {
      "id": "new-inquiry",
      "on": { "gmail.message": { "connection": "inbox", "label": "Leads" } },
      "steps": [
        { "match": { "from_domain": ["zillow.com", "apartments.com", "yougotlistings.com", "rent.com"] } },
        { "extract": { "name": "reply_to.name", "email": "reply_to.email",
                       "address": { "regex": "(\\d+ [A-Za-z ]+ (St|Ave|Rd|Blvd)[^,\\n]*)", "from": "subject+body" } } },
        { "lookup": { "collection": "properties", "by": "address", "as": "property" } },
        { "kv.update": { "collection": "leads", "key": "{{email}}",
                         "set": { "name": "{{name}}", "property": "{{property.id}}", "status": "new" },
                         "append": { "messages": "{{event.message}}" } } },
        { "email.send": { "connection": "inbox", "reply": true, "template": "intro",
                          "once_per": "{{email}}:{{property.id}}" } },
        { "notify": { "to": "owner", "title": "New lead: {{name}}", "body": "{{property.address}}",
                      "url": "/leads/{{email}}", "topic": "leads" } }
      ]
    },
    { "id": "follow-up", "every": "1 day at 09:00 America/New_York",
      "steps": [ { "kv.query": { "collection": "leads", "where": { "status": "new", "age_days": 2 } } },
                 { "notify": { "to": "owner", "title": "{{count}} leads waiting on you" } } ] }
  ]
}
```

From app code (browser), for things people do by hand:

```js
// Use a granted connection; the token never reaches the page.
await formelab.connections.gmail("inbox").send({ to, subject, text, threadId });
const { messages } = await formelab.connections.gmail("inbox").search("label:Leads newer_than:7d");

// One-time and recurring jobs created at runtime (limits apply).
const job = await formelab.jobs.schedule("follow-up", { in: "2h", data: { lead: email } });
await formelab.jobs.cancel(job.id);
const runs = await formelab.automations.runs("new-inquiry", { limit: 20 });
```

---

## 7. Provider authentication and billing comparison

"Who pays" means usage charges; Formelab's own cost per call is the Worker request and CPU in
section 8 (fractions of a cent per thousand calls). Verification levels are in Appendix A.

| Provider | Official auth | OAuth for third parties | Consumer subscription usable by Formelab's backend? | Formelab needs its own developer app? | Background use | Token refresh | Who pays usage |
|---|---|---|---|---|---|---|---|
| **OpenAI** | API key (platform.openai.com) | No general OAuth for API billing. "Sign in with ChatGPT" lets partner tools spend a Plus or Pro plan's allowance; reported as a partner program, not open to any app | **No.** OpenAI: API usage is billed separately from ChatGPT. Legit subscription path is the reverse direction: Formelab as an MCP app inside the user's ChatGPT (already works) | No (keys); yes if Formelab later joins Sign in with ChatGPT | Yes with API key | None (keys) | User's OpenAI API account |
| **Anthropic** | API key (Console) or cloud providers | Not for Claude.ai plans. Anthropic: third parties may not "offer Claude.ai login" or "collect, store, or intermediate Claude.ai credentials or session tokens" | **No** for backend calls. Same reverse path: the user's Claude (any plan, including Free) connects to Formelab's MCP | No | Yes with API key | None | User's Anthropic API account |
| **xAI (Grok)** | API key (console.x.ai), prepaid credits or invoiced | No | **No.** API credits and SuperGrok / X subscriptions are separate billing systems | No | Yes | None | User's xAI account |
| **Google Gemini** | API key (AI Studio); Vertex AI with Google Cloud auth | Vertex via Google OAuth (`cloud-platform`), heavy | Free tier exists per project; consumer Google AI plans don't fund the API (not verified today) | No (keys). Already built in (`src/gemini.ts`) | Yes | None | User's Google project (free tier or billed) |
| **Gmail** | OAuth 2.0 only for consumer and Workspace mailboxes | Yes | n/a | **Yes**: an OAuth client, consent screen, and Google's verification. `gmail.readonly` / `gmail.modify` are **restricted** (annual CASA security assessment when data is stored or processed on servers); `gmail.send` is **sensitive** (verification, no assessment) | Yes: offline refresh token; `users.watch` with Pub/Sub, renewed at least every 7 days (daily recommended) | Access token about 1 hour; refresh token long-lived once verified; **7 days while in Testing** | Free API within quota. Sending counts against the user's own Gmail daily limit |
| **Google Calendar** | OAuth | Yes | n/a | Same Google client; calendar scopes are sensitive (verification, no assessment) | Push channels (`events.watch`) with expiry, renew | As Gmail | Free within quota |
| **Google Cloud Pub/Sub** | Service accounts; push subscriptions with OIDC tokens | n/a | n/a | One topic in the project that owns the Gmail OAuth client (reported requirement; see risks) | Push to Formelab endpoint | n/a | First 10 GiB a month free, then $40 per TiB, 1 KB minimum per request. Whoever owns the project |
| **Microsoft Outlook mail / calendar** | Microsoft identity platform OAuth (multi-tenant app registration) | Yes | n/a | Yes: Entra app registration; publisher verification for broad consent (not verified today) | Graph change-notification subscriptions, max 10,080 minutes for messages and events (under 7 days), lifecycle notifications to reauthorize | Access ~1 h, refresh with `offline_access` | Free within Graph throttling limits |
| **Twilio** | Account SID with auth token or API key; OAuth client-credentials for Twilio's own APIs (GA Apr 2026) | Twilio Connect for delegated third-party access | n/a | Optional (Connect app) | Yes; inbound via webhooks signed with `X-Twilio-Signature` | None (keys) | User's Twilio account (every SMS and call) |
| **SerpAPI** | API key | No | n/a | No | Yes | None | User's plan: Free 250 searches a month (50 an hour); Developer $75 for 5,000 |
| **Supabase** (existing) | Project keys; per-person identity tokens signed by Formelab | n/a | n/a | No | Yes | Formelab signs 60-second tokens | User's Supabase project |

**What this means for "use my existing subscription":** for AI, the legitimate way to use a
consumer subscription is to let the user's own AI client (ChatGPT, Claude, Gemini) drive Formelab
through MCP, which Formelab already supports (the Formelab connector and per-app MCP addresses).
That covers AXCRM step 9 and any "assist me" scenario where a person is present. Unattended
background AI needs an API key the user pays for. No session-token extraction, ever.

---

## 8. Infrastructure cost projections

### 8.1 Prices used (Workers Paid, checked Dec 3, 2026)

| Item | Included each month | Price beyond |
|---|---|---|
| Workers base | | $5 / month (already paid) |
| Worker requests | 10 M | $0.30 / M |
| Worker CPU | 30 M ms | $0.02 / M ms |
| Queues | 1 M operations | $0.40 / M operations (write, read, delete each count; per 64 KB) |
| D1 rows read | 25 B | $0.001 / M |
| D1 rows written | 50 M | $1.00 / M |
| D1 storage | 5 GB | $0.75 / GB-month |
| Workers Logs | 20 M events | $0.60 / M |
| Workflows steps (not used initially) | 500,000 | $0.80 / 100,000 |
| Workflows storage | 1 GB-month | $0.20 / GB-month |
| Durable Objects (not used initially) | 1 M requests | $0.15 / M; $12.50 / M GB-s |
| Email Service | 3,000 emails | $0.35 / 1,000 |
| Cron Triggers | 250 per account | no charge beyond the requests they make |
| Google Pub/Sub | 10 GiB | $40 / TiB, 1 KB minimum per request |
| Dynamic Workers (phase 3 option) | beta | $0.002 per unique Worker per day after beta |
| Workers for Platforms (not recommended) | 20 M req, 60 M CPU ms, 1,000 scripts | $25 / month base |

### 8.2 Resource use per unit of work (assumptions, adjustable)

| Unit | Requests | CPU ms | Queue ops | D1 writes | D1 reads | Log events | Other | Cost each |
|---|---|---|---|---|---|---|---|---|
| **Scheduled or delayed job run** | 1 | 10 | 3 | 4 (claim, run row, usage, next run) | 20 | 2 | | $6.92 per M |
| **Inbound event** (Gmail message, webhook) | 2 (ingest + consume) | 25 | 3 | 6 (dedupe, historyId, lead, run, usage, activity) | 40 | 3 | 1 KB Pub/Sub | $10.18 per M |
| **Push notification** (2 devices) | 0 (inside a run) | 10 | 0 | 2 | 5 | 1 | | $2.80 per M |
| **AI call with user's key** | 1 | 3 | 0 | 1 | 5 | 1 | Tokens: user | $1.96 per M |
| **Mailbox upkeep** (hourly sweep, daily watch renewal) | 0 (inside cron) | 3 | 0 | 0.2 | 3 | 0 | | $0.26 per M |

Retries add one job's cost per retry; at a 2% retry rate that is under 2% more. External API calls
from the Worker (Gmail, OpenAI, push services) are subrequests: Cloudflare doesn't bill them, and
time spent waiting on them is wall time, not CPU.

**With two cheap optimizations** (one D1 write per run by batching the usage rollup in the queue
consumer, and logging 10% of successful runs): a job drops to $3.34 per M and an event to $6.56 per
M. Both are planned for the initial release.

### 8.3 Scenarios (per active person per month)

| Scenario | Jobs | Inbound events | Push | AI calls | Upkeep |
|---|---|---|---|---|---|
| **Light**: one daily job, 10 lead emails a day | 30 | 300 | 30 | 150 | 750 |
| **Moderate**: three hourly jobs, 50 relevant emails a day | 2,160 | 1,500 | 300 | 900 | 750 |
| **Heavy**: five 15-minute jobs and one every-minute job, 200 emails a day | 57,600 | 6,000 | 1,500 | 6,000 | 750 |

### 8.4 Monthly cost, Cloudflare plus Pub/Sub, before optimizations

"Gross" is usage priced from zero; "incremental" subtracts the Workers Paid allowances, assuming
today's Formelab traffic uses little of them (unverified, section 2.4). Add the $5 base Formelab
already pays.

| Active people | Light gross | Light incremental | Moderate gross | Moderate incremental | Heavy gross | Heavy incremental |
|---|---|---|---|---|---|---|
| 10 | $0.04 | $0 | $0.33 | $0 | $4.76 | $0.36 |
| 100 | $0.38 | $0 | $3.30 | $0.04 | $47.59 | $8.15 |
| 1,000 | $3.84 | $0 | $33.02 | $4.73 | $475.85 | $408.19 |
| 10,000 | $38.37 | $5.12 | $330.20 | $262.70 | $4,758.50 | $4,677.79 |
| 100,000 | $383.69 | $315.73 | $3,302.03 | $3,224.50 | $47,585.03 | $47,493.64 |

With the two optimizations: moderate at 100,000 people is about $1,908 a month and heavy about
$24,700. With the **default limits** in section 10 (15-minute minimum, 10,000 runs per person a
month), "heavy" can't exist as modeled; a person maxed out costs about $0.15 a month.

Where the money goes at scale (moderate, 100,000 people, unoptimized): D1 writes $1,879 (58%),
Workers Logs $589, Queue operations $439, requests $179, CPU $134, Pub/Sub $5. **D1 writes are the
cost to engineer down**, then logs.

Specific patterns, per job per month: daily $0.0002, hourly $0.005, every 15 minutes $0.02,
**every minute $0.30**. ~~Gmail polling every minute costs $0.30 per mailbox.~~ **Corrected in 8.6:**
that figure priced each poll as a queued job. Polling inline in the cron tick (one `history.list`
subrequest, about 1.5 ms of CPU, no queue operation, no D1 write when nothing changed) costs about
**$0.0013 per mailbox per month**.

### 8.5 Who pays what

| | Examples |
|---|---|
| **1. Formelab already pays** | Workers Paid $5 base; the Worker, D1, R2, KV and Email allowances; WorkOS (free tier); domains |
| **2. Formelab's incremental cost** | Requests, CPU, queue operations, D1 writes and storage, logs for automations; the Pub/Sub topic beyond 10 GiB a month; Google verification and the annual CASA assessment if Formelab owns the Gmail client (third-party assessor fees, not priced here; typically hundreds to a few thousand dollars a year, unverified) |
| **3. Paid directly by users** | AI tokens (OpenAI, Anthropic, xAI, Gemini), SMS and calls (Twilio), searches (SerpAPI), their own database (Supabase), mail sent from their own Gmail or Outlook (free, counts against their daily sending limit) |
| **4. Can optionally move to users** | Pub/Sub and Google verification (if users bring their own Google OAuth client, D1-b); high-frequency schedules (a paid add-on); run-history retention beyond the default; emails sent through Formelab's own Email Service (prefer their mailbox) |
| **5. Can't reasonably move** | The scheduler, queue, run records, connection vault, webhook ingest, push delivery, metering, and the abuse margin. These are the platform |

### 8.6 Updated model with live baseline (supersedes 8.3 and 8.4)

Changes from 8.4: today's live usage is subtracted from the allowances first. Heavy usage is
clipped to the per-person caps in 10.1. Gmail is polled inline (8.4 correction). Units per item:
automation run $3.34/M, inbound Gmail message $1.15/M, poll $0.03/M, push $2.80/M, outbound send
state changes $4.41/M (the optimized figures from 8.2, now the plan). Script: Appendix B, updated.

| Per active person per month | Automation runs | Inbound Gmail messages | Sends | Push | Mailbox polls |
|---|---|---|---|---|---|
| **Light** | 330 | 450 | 100 | 30 | 43,200 |
| **Moderate** | 2,000 | 2,250 | 500 | 300 | 43,200 |
| **Heavy** (at the run cap) | 10,000 | 9,000 | 2,000 | 1,500 | 43,200 |

**Recurring monthly cost by adoption** (incremental over what Formelab pays today; Google with
polling up to 1,000 people and Pub/Sub push from 10,000):

| Adoption | People | | Existing | Incremental Cloudflare | Incremental Google | Per person |
|---|---|---|---|---|---|---|
| Initial AXCRM | 3 to 10 | light / moderate / heavy | $5 Workers Paid | $0 / $0 / $0 | $0 | $0 |
| Early | 100 | light / moderate / heavy | $5 | $0 / $0 / $0.80 | $0 | ≤ $0.008 |
| Small | 1,000 | light / moderate / heavy | $5 | $0.83 / $3.40 / $15.58 | $0 | $0.001 / $0.003 / $0.016 |
| Growth | 10,000 | light / moderate / heavy | $5 | $17 / $74 / $512 | $0.11 / $2.12 / $9.67 (Pub/Sub) | $0.002 / $0.008 / $0.052 |
| Large | 100,000 | light / moderate / heavy | $5 | $278 / $1,288 / $5,712 | $4.64 / $24.76 / $100 (Pub/Sub) + **possible Gmail overage** (rates unpublished) | $0.003 / $0.013 / $0.058 |

At 10,000 and 100,000 the Cloudflare figures still include polling CPU; switching to push removes
about $13 and $130 of it and adds roughly the same in push requests, so they stand within a few
percent.

**Other cost categories:**

| Category | Amount | When |
|---|---|---|
| Paid directly by users | AI tokens (only in later phases, their own key), Twilio, SerpAPI, Supabase; Gmail sending uses their Workspace seat | Always |
| Compliance and verification | $0 while Gmail is Internal. Public Gmail: Google verification (no fee) plus an annual CASA assessment by an authorized lab (fee set by the lab, unverified; commonly hundreds to a few thousand dollars a year); legal review of the privacy page and MCP data policy | Before a public Gmail launch |
| One-time setup | $0 cash. A Google project and two OAuth clients (no billing); Cloudflare queue, dead-letter queue and cron (free to create) | Phase 0 |
| Recurring | The table above. **$0 for AXCRM** | Monthly |

---

## 9. Cost per active user

| | Light | Moderate | Heavy (no limits) | At default caps (worst case) |
|---|---|---|---|---|
| Gross, unoptimized | $0.0038 | $0.033 | $0.476 | about $0.15 |
| Gross, optimized | $0.0026 | $0.020 | $0.248 | about $0.08 |
| Incremental at 1,000 people | $0.000 | $0.005 | $0.408 | |
| Incremental at 100,000 people | $0.003 | $0.032 | $0.475 | |

**Is $0.15 per person a realistic ceiling? (revised)** Only with per-person caps. Priced at its
caps, a person costs:

| Caps | Worst case per person per month |
|---|---|
| Original caps, 1 mailbox (10,000 runs; 2,000 inbound a day per connection; 200 sends a day per connection) | $0.158 |
| Original caps, 3 mailboxes | **$0.351** |
| **Proposed (10.1)**: 10,000 runs, 30,000 inbound messages, 3,000 sends a month, 3 mailboxes, all per person | **$0.113** |

Those figures are gross. Allowances make the real figure lower until roughly 1,000 heavy people.

Most likely to become expensive as the platform grows, in order: **every-minute schedules**, **D1
writes per run**, **log volume**, **run-history storage** (D1's 10 GB cap arrives before the bill
matters), queue operations. AI, SMS and email stay off Formelab's bill by design.

---

## 10. Cost protection and usage metering

### 10.1 Default limits for the initial release

| Control | Default | Why |
|---|---|---|
| Minimum schedule interval | **15 minutes** (every-minute: admin-enabled per person) | Every-minute is 15 times the cost of 15-minute and 63% of the heavy scenario |
| Active automations | 10 per app, 25 per person | Bounds scheduler work |
| Runs per person per month | **10,000**, scheduled and event runs together (≈ two 15-minute jobs plus 100 events a day) | Part of the $0.11 worst case |
| Inbound messages per person per month (revised) | **30,000** across all mailboxes; beyond it, polling continues to advance cursors but messages aren't fetched or run, and the owner is told | Per-mailbox caps let 3 mailboxes reach $0.35 |
| Connected mailboxes per person (new) | **3** (admin can raise) | Bounds polling and quota |
| Gmail poll interval (new) | 1 minute; 5 minutes for a mailbox with no matching automation; paused when no app holds a grant | Gmail quota, not money, is the limit |
| Steps per run | 20, no loops | Known cost per run |
| Wall time per run | 60 s; each provider call 15 s timeout | Stops slow providers holding consumers |
| CPU | existing 30 s Worker limit; alert if p99 run > 200 ms | |
| Retries | 3 with backoff, then dead-letter queue | Queue default |
| Consecutive failures | 10 → pause automation, email owner once | Stops a broken token or bad template from retrying forever |
| Queue concurrency | `max_concurrency` 10 to start | Protects D1 and providers |
| Emails sent by automations (revised) | 100 per connection per day, 3,000 per person per month, at most 3 per recipient per day; `once_per` key required; **new automations start in dry run**; uncertain sends never resent automatically ([audit 6.2](2026-12-03-google-infrastructure-audit.md#62-outbound-state-machine)) | Protects users and their sender reputation; Workspace's own 2,000 a day applies on top |
| Push | existing: 30 per person a minute, 2,000 per app a day | |
| Formelab Email Service from automations | Off; platform alerts only | Keeps the 3,000 allowance and sender reputation for platform mail |
| Run history | Failures 30 days; successes 7 days; last 100 per automation kept; daily rollups 13 months | D1 storage cap |
| Logs | 10% of successful runs, all failures | Logs are the second-largest cost |

### 10.2 Platform safeguards

- **Per-owner budget**: a monthly run budget checked in the consumer from `usage_daily`; at 80% the
  owner gets an email, at 100% schedules pause and new events are acknowledged and dropped at ingest (one rate-limiter check, no D1 write) until the month
  turns or an admin raises it.
- **Platform circuit breaker**: a daily platform-wide run counter; above a threshold (start at
  2 M runs a day ≈ $14 of usage) non-essential schedules pause and admins are emailed. Thresholds
  live in the admin panel next to Features.
- **Abuse signals**: an app whose runs are mostly failures, an automation whose sends hit the cap
  daily, a webhook endpoint receiving unsigned traffic. Shown on the admin Metrics page; automatic
  pause for the first two.
- **Cloudflare billing alerts** on the account (dashboard setting, needs your login). **Alerts
  only: they cap nothing.** The controls that actually stop spend are the ones in code, below.

**Enforceable controls (revised), from hardest to softest:**

| Layer | Control | Stops spend by |
|---|---|---|
| Google | **No billing account** on the Gmail project | Nothing to bill; quota exhaustion fails requests instead |
| Google | Gmail API quota overrides lowered to about 5 times expected use (console, per project) | Google refuses calls beyond it |
| Google, later | Pub/Sub subscription with 1-day retention, no snapshots, no dead-letter topic | Fewer billable features |
| Cloudflare | Queue `max_concurrency` and batch size; Worker `cpu_ms` limit (existing 30 s) | Bounding throughput |
| Formelab, per person | Caps in 10.1, checked before enqueueing work; at 100% schedules pause and inbound is dropped at the poll (cursor advances, nothing fetched) | Not doing the work |
| Formelab, per connection | Backoff on 429s; auto-pause after 10 consecutive failures; `needs_reconnect` on revoked tokens | Not retrying |
| Formelab, platform | **Circuit breakers** in D1 counters checked by the cron tick: runs per day (start 2 M ≈ $7), Gmail calls per day (start 5 M units, a fraction of quota), queue backlog (pause producers above 50,000), sends per hour platform-wide (start 2,000). Tripping pauses the affected work and emails admins; admin panel shows and resets them | Pausing everything non-essential |
| Formelab, kill switches | Feature flag `automations` off stops all scheduling and sending; per-connection **Pause sending**; per-automation pause | Manual stop in one click |

### 10.3 Metering

```sql
CREATE TABLE usage_daily (
  day TEXT NOT NULL,                     -- 'YYYY-MM-DD' UTC
  owner_email TEXT NOT NULL,
  site_id TEXT NOT NULL,
  automation_id TEXT NOT NULL DEFAULT '',
  connection_id TEXT NOT NULL DEFAULT '',
  runs INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0, cpu_ms INTEGER NOT NULL DEFAULT 0,
  provider_calls INTEGER NOT NULL DEFAULT 0, emails INTEGER NOT NULL DEFAULT 0, pushes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, owner_email, site_id, automation_id, connection_id)
);
```

One upsert per run batch, not per step. The admin Metrics page gets a cost estimate per owner and
app (units from section 8.2 times prices); people see their own usage against their limits on the
Connections and Automations pages.

### 10.4 Pricing or credits

Not yet. At $0.003 to $0.03 per typical person a month, charging would cost more in friction than
it recovers. Meter from day one so the data exists, and introduce a paid tier when one of these is
true: people ask for every-minute schedules or more than 10,000 runs; or automation usage passes
about $100 a month. A credit system ("runs") maps cleanly onto `usage_daily`.

---

## 11. Security and multi-tenant isolation

- **Credentials**: AES-256-GCM under `SECRETS_KEK` with AAD `connection:<id>` (the existing
  pattern), decrypted only inside the step that needs it, never logged (existing `redact`), never
  returned to a browser or an MCP client. Add `kek_version` so the KEK can be rotated.
- **Scopes**: ask for the narrowest scopes per provider and only when an app needs them
  (incremental authorization); store granted scopes; grants per app separate read, write and send.
- **Identity of a run**: an automation runs as its app, with the owner's connections, within the
  app's access rules. If the owner loses the app (transfer, deletion) or a grant is removed, the
  automation pauses.
- **Isolation**: every query is scoped by `site_id` and `owner_email`; a step can only reach its
  own app's data, as the runtime router enforces today. No app code runs on the server in the first
  release.
- **Webhooks**: Pub/Sub push verified by its OIDC token (audience = Formelab's endpoint, issuer
  Google, the subscription's service account); Twilio by `X-Twilio-Signature`; generic endpoints
  by a per-endpoint HMAC secret and timestamp window. Bodies capped (existing 1 MB limits).
  Unknown or unsigned traffic is dropped before any D1 write.
- **Outbound**: `connector.fetch` keeps the host allow-list and the SSRF guard (`src/ssrf.ts`).
- **Dedupe and idempotency**: unique index on `(connection_id, provider_message_id)`; `once_per`
  keys on sends; compare-and-set on schedule claims and Gmail `historyId`. **Revised:** outbound
  email uses the pending, sending, sent, failed, uncertain state machine; uncertain sends go to
  reconciliation and then a person, never an automatic resend
  ([audit, section 6](2026-12-03-google-infrastructure-audit.md#6-reliability-and-duplicate-email-protection)).
- **Data handling (revised)**: email content stored only as the app's own data (the lead record),
  never in logs; run rows hold ids and statuses, not bodies; raw bodies kept at most 30 days.
  Records derived from Gmail carry provenance and are **excluded from MCP by default**, with an owner
  opt-in for structured fields only. Google's Limited Use rules and the Workspace AI Tools Addendum
  (Feb 1, 2027) apply ([audit, section 7](2026-12-03-google-infrastructure-audit.md#7-google-data-policy-and-ai-access)).
  The privacy page (`src/privacy.ts`) gets a Google user data section **before the first Gmail
  connection**, not just before a public launch.
- **Deletion**: deleting an app cascades grants and automations; disconnecting stops watches and
  revokes tokens; deleting an account removes connections.

---

## 12. Recommended initial release scope

**In** (behind a new `automations` feature flag, first for admins, then AXCRM):

- Cron tick, queue and dead-letter queue, step engine, run history, cancellation, pause.
- Triggers: schedule (15-minute minimum), one-time delay, incoming webhook, Gmail message, app data
  change.
- Steps: match, extract, lookup, kv.set / kv.update, email.send (Gmail), notify, connector.fetch.
- `connections` and `connection_grants` with Gmail as the first provider; existing connectors and
  Gemini keep working where they are.
- Limits and metering in section 10; Automations tab on the app page; Connections page (minimal:
  list, status, apps, Remove).
- Test plan per the repo's rules when it ships.

**Deferred**: Outlook, Google Calendar, Twilio inbound, AI steps, `formelab.jobs` runtime API,
Workflows, Dynamic Workers code steps, DO sharding, credits, user-owned Cloudflare.

---

## 13. Implementation plan (revised: phases 0 to 5)

Each phase ships behind the `automations` feature flag (new entry in `src/flags.ts`), staging first,
admins only, then you, then AXCRM users. Migrations start at `0033`. Each user-visible phase
gets a browser test plan in `docs/test-plans/` and a CHANGELOG line, per `CLAUDE.md`. Nothing
below starts before your approval.

### Phase 0: verification and setup (you, with me guiding; no code)

| | |
|---|---|
| Dependencies | Approval of G1 to G8 (audit) and D1 to D11 (section 15) |
| Steps | The screenshots in [audit section 11](2026-12-03-google-infrastructure-audit.md#11-manual-steps-for-you); Cloudflare token gets Billing Read, or screenshots; Cloudflare billing notifications set (alerts, not caps); create `formelab-gmail` (Internal, Gmail API only, 2 clients); Admin console trust if Gmail is restricted; Gmail quota overrides lowered; Worker secrets `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` on staging |
| Files, migrations | None |
| Infrastructure | One Google project, two OAuth clients. No billing, Pub/Sub or service accounts |
| Acceptance | WorkOS client location known; `formelab-511505` unchanged (same screenshots after); the Internal client can complete consent for a joinax.com test account on staging (checked in phase 2) |
| Rollback | Delete the `formelab-gmail` project (30-day recovery window); remove the two secrets. Nothing else depends on it |

### Phase 1: background automation platform

| | |
|---|---|
| Dependencies | Phase 0 Cloudflare items. No Google dependency |
| Files | `src/index.ts` (add `scheduled` and `queue` handlers to the default export), new `src/automations.ts` (engine, step catalog, limits), new `src/scheduler.ts` (cron tick: due schedules, housekeeping now done probabilistically in `audit.ts` and `secrets.ts`, circuit breakers), `src/rules.ts` (validate `automations` in `formelab.json`), `src/usage.ts` and `src/metrics.ts` (`usage_daily`, cost panel), `src/push.ts` (system sender), `src/flags.ts`, `src/dashboard/apps.ts` and `site.js` (Automations tab: list, pause, runs, "Would have sent"), `src/dashboard/admin.ts` (breakers, DLQ view), `src/guide.md`, `wrangler.toml` (cron `* * * * *`, queue and DLQ producer and consumer bindings in all three envs), tests under `test/` |
| Migrations | `0033_automations.sql`: `automations`, `automation_runs`, `run_steps`, `usage_daily`, `breakers`; provenance column on automation-written `kv` rows |
| Infrastructure | Queues `automations` and `automations-dlq` (production and staging); one Cron Trigger per env. Created with `wrangler queues create` after approval |
| Acceptance | Schedules fire within 1 minute of due; a run retried 3 times then lands in the DLQ; per-person caps, breakers and the kill switch stop work in tests; existing tests pass; apps without `automations` behave exactly as before; cost panel matches section 8.2 units within 20% on staging |
| Rollback | Flag off (stops all scheduling); remove the cron and queue consumer from `wrangler.toml` and redeploy; new tables are additive, left in place |

### Phase 2: Gmail integration

| | |
|---|---|
| Dependencies | Phases 0 and 1 |
| Files | New `src/gmail.ts` (OAuth with PKCE and incremental `gmail.send`, token refresh with lease, `history.list` sync, full-sync recovery, `messages.get`, send, Sent reconciliation), `src/connections.ts` (extend the Connected apps logic with `connections` and `connection_grants`), `src/dashboard/connect.ts`/`connected.ts` and `services.ts` (Connections: connect mailbox, status, apps, Pause sending, Remove), `src/scheduler.ts` (poll loop), `src/appmcp.ts` and `src/mcp.ts` (provenance filter), `src/privacy.ts` (Google user data and Limited Use section), `src/env.ts` (secrets), tests with a mocked Gmail |
| Migrations | `0034_connections.sql`: `connections` (provider, account email, `oauth_client`, encrypted tokens, `kek_version`, scopes, status, `history_id`, `sync_lease_until`, `backoff_until`), `connection_grants`, `inbound_messages` (unique `connection_id, gmail_message_id`; body purged after 30 days), `outbox` (state machine, unique `connection_id, once_per_key`, `send_id`) |
| Infrastructure | None new (secrets from phase 0) |
| Acceptance | On staging with a joinax.com test mailbox: a new message is seen within 70 s p95; 1,000 replayed history ranges produce zero duplicate inbound rows; killing the Worker after send, before recording, ends in `uncertain`, then `sent` by reconciliation, **never a second email**; a send that never left ends in `needs_review`, not a resend; **live test confirms whether `X-Formelab-Send-Id` survives and whether `Message-ID` is rewritten**; revoking access at Google gives `needs_reconnect` and pauses within one tick; 404 history triggers bounded full sync; Sheets connect and Gemini unaffected; MCP doesn't return Gmail-derived records |
| Rollback | Pause sending on all connections, flag off; revoke Gmail tokens (`Remove`); tables additive. The Google project can be left idle or deleted |

### Phase 3: AXCRM

| | |
|---|---|
| Dependencies | Phase 2; decision G5 (mailboxes); a redacted corpus of real lead emails from each listing site |
| Files | The AXCRM app (a Formelab app in the `agencyx` space: `index.html`, `formelab.json` with access rules and automations, templates), parsers as `extract` step definitions (sender rules, normalization of zero-width characters); platform fixes as needed in `src/automations.ts` |
| Migrations | None expected (app data in `kv`) |
| Infrastructure | None |
| Acceptance | Each listing source in the corpus parsed into a lead with property match, or a "couldn't parse" lead plus notification; intro emails reviewed for a week in **dry run**, then live; tenant replies appear on the lead and push to the agent's phone with AXCRM closed; one email per lead per `once_per` key across duplicate inquiries |
| Rollback | Automations back to dry run or paused; the app stays usable as a manual CRM |

### Phase 4: testing and production rollout

| | |
|---|---|
| Dependencies | Phases 1 to 3 on staging |
| Work | Browser test plan (Cowork) covering roles, phone width, keyboard, screen reader, light and dark mode; failure drills from the [reliability matrix](2026-12-03-google-infrastructure-audit.md#61-failure-matrix-inbound); tenant isolation (another person's app can't read grants, runs or Gmail-derived data); push on iPhone and Android; breakers and caps tripped deliberately; backward compatibility of existing apps and SDK; production secrets; flag on for you, then AXCRM agents |
| Files | `docs/test-plans/YYYY-MM-DD-automations.md`, `CHANGELOG.md`, `README.md` (setup sections for the Gmail project and queues) |
| Acceptance | Test plan passes with no blocker or major; 2 weeks of production AXCRM with zero duplicate sends, zero unexplained `needs_review`, cost panel at $0 incremental |
| Rollback | Flag off in production; Pause sending; staging keeps running for diagnosis |

### Phase 5: expansion (each item needs its own approval)

| Item | Trigger | Notes |
|---|---|---|
| Pub/Sub push for Gmail | About 1,000 mailboxes, or the public launch | Billing account, topic, SA, OIDC endpoint (audit 5.3) |
| Public Gmail (External project) | First outside customer | Verification, CASA, legal review |
| Customer-owned Google projects (option C) | Enterprise ask | `connections.oauth_client` already supports it |
| Outlook, Calendar, Twilio inbound | Demand | Same connections layer |
| User-funded AI steps | Demand; data review for Gmail-derived input | User's own key, never Formelab's |
| Run-history sharding, paid every-minute schedules, credits | About 10,000 active users or $100/month | Section 5.7 |

---

## 14. Risks and tradeoffs

| Risk | Impact | Mitigation |
|---|---|---|
| **Gmail restricted scopes.** Reading mail needs `gmail.readonly` or `gmail.modify`, which require Google verification and an annual third-party security assessment when data is processed on servers. In Testing mode, refresh tokens expire after 7 days, which breaks background work | Blocks a public Gmail launch; cost and weeks of lead time | D1 options in section 15: Internal Workspace app or user-owned client for AXCRM now; verification later |
| Gmail drops notifications beyond one a second per user and doesn't queue them | Missed leads during bursts | **Revised:** polling first, so nothing is dropped; when push comes, polling stays as fallback |
| Stale `historyId` (history.list 404) after a long outage | Gap in sync | Full sync of the label's recent messages, deduped by message id |
| Pub/Sub topic must be in the same project as the Gmail OAuth client (verified, docs) | BYO-client users need their own topic | Setup guide creates the topic and grants `gmail-api-push@system.gserviceaccount.com` publish rights; push still lands on Formelab |
| **Gmail rewrites client `Message-ID`** (secondary reports) | Reconciliation by `rfc822msgid` fails | Custom `X-Formelab-Send-Id` header, Sent search by recipient and time, then a person; verified in phase 2 |
| **Workspace AI Tools Addendum** (enforced Feb 1, 2027) | Exposing Gmail data to AI clients through Formelab could fall under it | Gmail-derived records out of MCP by default; structured-field opt-in; legal review before any wider exposure |
| Gmail polling quota at scale | Polling every minute uses 3,300 to 11,000 units per mailbox per day, so about 7,000 heavy to 24,000 light mailboxes reach the reported 80 M units/day threshold (half that if new-project method costs doubled) | Push (phase 5) at about 1,000 mailboxes, well before it; slower polling for idle mailboxes |
| WorkOS Google client location unknown | Changing `formelab-511505` could break sign-in | Don't change it (G4); confirm with screenshots |
| D1 single-database write throughput and 10 GB cap | Ceiling around tens of thousands of active automation users | Retention policy now; shard runs and usage at phase 4 |
| Declarative steps too limited | Some apps can't be expressed | Phase 3 code step; meanwhile `connector.fetch` to a user's own endpoint (Supabase function, etc.) |
| Automations emailing the wrong people | Reputational harm for the user | `once_per` required, daily send cap, a test mode that writes "would have sent" runs before going live |
| Cloudflare Email Service and Dynamic Workers are beta; Workflows billing changed in 2026 | Price or behaviour change | Don't depend on them in phase 1 |
| Gmail API overage charges: Google's quota page says exceeding quota is planned to be charged to the Cloud billing account later in 2026 (not confirmed) | New cost line on Formelab's project | Stay well under per-user quota; meter Gmail units per connection |
| No live billing data | **Revised:** usage is now live; only the Cloudflare subscription, invoices and alerts are unread | Billing Read on the token in phase 0 |

---

## 15. Decisions that need your approval

| # | Decision | Options | Recommendation |
|---|---|---|---|
| **D1** | **How AXCRM reads Gmail** | **a.** Formelab's own Google client, go through verification and CASA (needed eventually for public launch). **b.** User-owned Google client: the person creates an OAuth client and Pub/Sub topic in their own Google Cloud project; if their mailbox is Google Workspace and the client is "Internal", no Google verification is needed. **c.** No reading scope: a Gmail filter forwards inquiries to a Formelab inbound address (Cloudflare Email Routing, free), and replies go out with `gmail.send` (sensitive, no assessment). Simpler approvals, but no thread ids and the user sets up a filter | **Revised after the live audit** ([Google infrastructure audit, section 4](2026-12-03-google-infrastructure-audit.md#4-project-strategy-options-a-to-d)): **option D**, a new **Internal** project in the joinax.com organization with **only the Gmail API**, polled by the cron tick. No billing account, Pub/Sub or service accounts. No verification or CASA, long-lived tokens, and `formelab-511505` (Sheets, possibly WorkOS sign-in) untouched. **a** waits for the public launch; **c** only if Workspace admin policy blocks the Internal app |
| D2 | Declarative steps first, code later | A then B (section 5.1) vs B now on a beta product | A first |
| D3 | Queue + D1 now, Workflows and DO later | | Yes |
| D4 | Default limits (section 10.1), especially the 15-minute minimum and 10,000 runs; **revised:** caps per person (30,000 inbound, 3,000 sends, 3 mailboxes) | | Approve as listed |
| D5 | Unify `connectors` and `service_keys` into `connections` over time, keeping SDK calls | | Yes, new providers go straight into `connections`; migrate the rest in phase 2 |
| D6 | No usage pricing yet; meter from day one | | Yes |
| D7 | User-owned Cloudflare accounts | | Not now (section 16) |
| D8 | Access for phase 0 | | **Revised:** Google and Cloudflare usage audited live. Still needed: the console and Admin screenshots in [audit section 11](2026-12-03-google-infrastructure-audit.md#11-manual-steps-for-you), Billing Read on the Cloudflare token, and Cloudflare billing notifications. Google setup is done by you after approval |
| D9 | Outbound email state machine: uncertain sends are never resent automatically; reconciliation, then a person | | Approve |
| D10 | Dry run first for every new email automation | | Approve |
| D11 | Gmail-derived records excluded from MCP by default; owner opt-in for structured fields only; privacy page updated before the first Gmail connection | | Approve |

---

## 16. Final recommendation

### 16.1 Does the live audit change the architecture? (revised)

| Original recommendation | After the audit |
|---|---|
| Existing shared Worker | **Unchanged.** Under 2% of allowances used |
| One Cron Trigger per environment | **Unchanged, and does more**: it also polls Gmail |
| One queue and dead-letter queue per environment | **Unchanged.** None exist today; queue operations are the first allowance to bind (about 333,000 runs a month free) |
| Existing D1 | **Unchanged.** 5.4 MB of 10 GB; writes are 0.1% of allowance |
| Declarative automation engine | **Unchanged** |
| Generalized Connections layer | **Unchanged**; built by extending `src/connections.ts` and adding `connections` and `connection_grants` tables |
| Push notifications | **Unchanged** (system sender added) |
| Per-app MCP | **Changed:** Gmail-derived records filtered out by default |
| Gmail via Pub/Sub push | **Changed:** polling first; push in phase 5 |
| Gmail project | **Changed:** Internal project with Gmail API only, no billing |
| Duplicate-send design | **Changed:** state machine with uncertain and needs_review; custom send-id header; dry run |
| Cost caps | **Changed:** per person, not per connection; worst case $0.11 |

Every stated principle still holds: Formelab owns the shared execution; users connect their own
accounts and bring their own AI keys; Formelab pays for no AI inference; credentials stay in the
Worker; nothing is created per user or per app; existing apps and SDK calls are unchanged (apps
without `automations` see no difference); and automations run with every browser and installed app
closed.

### 16.2 Summary (original, with revisions noted)

- **What Formelab owns:** the scheduler, queue, retries, step engine, run history, connections
  vault, token refresh, Gmail polling (push later), webhook ingest, push delivery, metering, limits. All on the
  existing Worker and D1.
- **What users bring:** their Gmail or Outlook mailbox, AI API keys, Twilio, SerpAPI, Supabase; for
  joinax.com, nothing Google-side: Formelab's Internal client (revised). Their own
  ChatGPT or Claude subscription is used the supported way: their AI connects to Formelab over MCP
  (Gmail-derived records excluded by default, revised).
- **Additional infrastructure actually needed:** one Cron Trigger, one Queue plus a dead-letter
  queue, D1 tables, and (revised) one Google project with the Gmail API and two OAuth clients, no
  billing and no Pub/Sub. Nothing per user or per app.
- **Cost by adoption** (revised, section 8.6; incremental over today's $5, moderate usage): $0 for
  AXCRM and at 100 people, about $3 at 1,000, about $77 at 10,000, about $1,310 at 100,000 (plus
  possible Gmail overage once Google prices it). Per-person caps bound the worst case at about
  $0.11 per person per month.
- **Preventing surprises:** 15-minute minimum interval, monthly run budgets per person, per-app
  automation caps, step and time limits, retry limits with a dead-letter queue, auto-pause on
  repeated failure, a platform circuit breaker, sampled logs, bounded history, and Cloudflare
  billing alerts (alerts only), plus the hard controls in 10.2: no Google billing account,
  Gmail quota overrides, platform circuit breakers and kill switches.
- **Smallest viable implementation:** phases 1 to 3 in section 13: cron, queue, step engine,
  Gmail by polling, outbox with dry run, seven step types, an Automations tab, limits, then AXCRM.
  About three to four weeks including AXCRM.
- **Defer:** Outlook, Calendar, Twilio inbound, AI steps, Workflows, Durable Objects, code steps
  (Dynamic Workers, once GA), sharding, credits, Google CASA (until a public Gmail launch), and
  user-owned Cloudflare accounts. User-owned Cloudflare looks attractive but moves onboarding,
  deploys, secrets and debugging onto each person, loses Formelab's sign-in, rules and metering at
  the boundary, and saves at most cents per person at the costs above. Bringing their own database
  (Supabase, already supported) and their own Google project (D1-b) gives most of the benefit for a
  fraction of the work.
- **Can AXCRM run on existing infrastructure with minimal incremental expense?** **Yes.** Its
  expected load (tens of leads a day for a handful of agents) fits inside the Workers Paid
  allowances: about $0 incremental. Lead to intro email within about a minute (the poll interval),
  inside the 1 to 2 minute target, with no missed notifications to recover. Push and MCP are
  already shipped. No paid AI is needed. The gating items are your phase 0 steps (screenshots,
  the Internal project) and a corpus of real lead emails for the parsers, not cost.

---

## Appendix A: sources and verification

Checked Dec 3, 2026. Direct page fetches of developers.cloudflare.com, developers.google.com,
learn.microsoft.com, help.openai.com, docs.x.ai, ai.google.dev, twilio.com and serpapi.com failed
(blocked hosts in this environment). Figures were confirmed through web search results quoting
those official pages, except where marked.

| Fact | Source | How verified |
|---|---|---|
| Queues $0.40/M operations, 64 KB per operation, DLQ writes billed | [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) | Search of official page; 1 M/month Paid allowance seen on a mirror, treat as likely |
| Queues: `delaySeconds` max 24 h, default 3 retries, DLQ, retention up to 14 days, batch 100 | [Queues limits](https://developers.cloudflare.com/queues/platform/limits/), [Batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/) | Search of official pages |
| D1: 25 B reads, 50 M writes, 5 GB included; $0.001/M reads, $1.00/M writes, $0.75/GB-month | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) | Search of official page |
| Durable Objects: 1 M requests included, $0.15/M; $12.50/M GB-s; alarms count as requests | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) | Search of official page |
| Workflows: 500,000 steps included, $0.80/100,000; storage 1 GB-month, $0.20/GB-month; billing no earlier than Aug 10, 2026 | [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/), [changelog 2026-07-07](https://developers.cloudflare.com/changelog/post/2026-07-07-workflows-billing-updates/) | Search of official pages |
| Workflows: sleep up to 365 days, retention 7 days default, 30 max, 1 GB state per instance | [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/) | Search; step and concurrency limits conflict between versions |
| KV: 10 M reads, 1 M writes included; $0.50/M, $5.00/M | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) | Search of official page |
| R2: $0.015/GB-month, Class A $4.50/M, Class B $0.36/M, free egress | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) | Search of official page |
| Email Service: 3,000 emails/month on Paid, then $0.35/1,000 | [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/) | Search of official page; matches README 1.8 |
| Cron Triggers: 250 per account on Paid | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) | Search of official page |
| Workers: 10 M requests and 30 M CPU ms included, $0.30/M and $0.02/M ms | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) | **Not confirmed today** (search excerpt cut off); from the published price list as of 2025 and consistent with the Workflows page's request pricing |
| Workers Logs $0.60/M events, 20 M included on Paid | same | $0.60 confirmed via a mirror; 20 M Paid allowance **not confirmed** |
| Dynamic Workers: open beta, $0.002 per unique Worker per day after beta | [Cloudflare blog](https://blog.cloudflare.com/dynamic-workers/) | Search; secondary sources for price |
| Workers for Platforms $25/month, 20 M requests, 60 M CPU ms, 1,000 scripts | [WfP pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) | Search of official page |
| Pub/Sub: 10 GiB free, $40/TiB, 1 KB minimum per request | [Pub/Sub pricing](https://cloud.google.com/pubsub/pricing) | Search of official page |
| Gmail watch: renew at least every 7 days, daily recommended; Pub/Sub publish rights for `gmail-api-push@system.gserviceaccount.com`; ack by HTTP 200 | [Gmail push](https://developers.google.com/workspace/gmail/api/guides/push) | Search of official page |
| Gmail: one notification a second per user, excess dropped; fall back to history.list; 404 → full sync | [Gmail push](https://developers.google.com/workspace/gmail/api/guides/push), [Gmail sync](https://developers.google.com/workspace/gmail/api/guides/sync) | Search of official pages |
| Gmail quota: per-project 1,200,000 units/min; per-user 6,000 or 15,000 units/min (pages disagree); watch 100 units; overage billing planned later in 2026 | [Gmail quota](https://developers.google.com/workspace/gmail/api/reference/quota) | Search; messages.get 5, history.list 2, messages.send 100 units are **from memory**, not confirmed |
| Gmail scopes: readonly, modify, compose restricted; send sensitive; restricted + server-side → security assessment at least every 12 months | [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification), [Security assessment](https://support.google.com/cloud/answer/13465431) | Search of official pages |
| Testing mode: refresh tokens expire after 7 days, 100 test users | README 1.9 (this repo) | Repo; consistent with Google's documented behaviour |
| Pub/Sub topic must be in the Gmail client's project | developer reports | **Not confirmed** |
| Graph: Outlook message, event, contact subscriptions max 10,080 min; rich notifications 1,440; lifecycle `reauthorizationRequired` | [Graph subscription](https://learn.microsoft.com/graph/api/resources/subscription), [Lifecycle](https://learn.microsoft.com/graph/change-notifications-lifecycle-events) | Search; older docs say 4,230 min |
| OpenAI: API billed separately from ChatGPT | [OpenAI help](https://help.openai.com/en/articles/8156019-is-api-usage-included-in-chatgpt-plus) | Search of official page |
| Sign in with ChatGPT: partner tools spend Plus/Pro allowance | [The New Stack](https://thenewstack.io/sign-in-with-chatgpt/) | Secondary sources only |
| Anthropic: no Claude.ai login in third-party apps; no collecting or intermediating Claude.ai tokens; use API keys; consumer automation only via API key | [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [Consumer terms](https://www.anthropic.com/legal/consumer-terms) | **Fetched directly** |
| xAI: API credits separate from SuperGrok and X subscriptions | [xAI billing](https://docs.x.ai/console/billing) | Search of official page |
| Gemini API: rate limits per project, free tier, billing in AI Studio | [Gemini rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) | Search; "consumer AI plans don't include API" **not confirmed** |
| Twilio: OAuth client credentials GA Apr 6, 2026; Connect for delegated access | [Twilio OAuth apps](https://www.twilio.com/docs/iam/oauth-apps/overview), [changelog](https://www.twilio.com/en-us/changelog/oauth-apis-ga) | Search of official pages; webhook signature from memory |
| SerpAPI: Free 250 searches/month, 50/hour; Developer $75, 5,000 | [SerpAPI pricing](https://serpapi.com/pricing) | Search of official page |

## Appendix B: cost model

Formula, per resource `r`:

```
monthly_cost(r) = max(0, Σ_units count(unit) × use(unit, r) × people − included(r)) × price(r)
total = Σ_r monthly_cost(r)            # plus the $5 base already paid
```

Script used for the tables (Python 3, no dependencies). Change `U` (resource use per unit), `S`
(scenarios) or `P`/`FREE` (prices) and rerun.

```python
P = dict(req=0.30/1e6, cpu=0.02/1e6, qop=0.40/1e6, d1w=1.00/1e6, d1r=0.001/1e6, log=0.60/1e6, pubsub_gib=40/1024)
FREE = dict(req=10e6, cpu=30e6, qop=1e6, d1w=50e6, d1r=25e9, log=20e6, pubsub_gib=10)
U = {
 "job":    dict(req=1, cpu=10, qop=3, d1w=4, d1r=20, log=2),
 "event":  dict(req=2, cpu=25, qop=3, d1w=6, d1r=40, log=3, pubsub_gib=1024/2**30),
 "push":   dict(cpu=10, d1w=2, d1r=5, log=1),
 "ai":     dict(req=1, cpu=3, d1w=1, d1r=5, log=1),
 "upkeep": dict(cpu=3, d1w=0.2, d1r=3),
}
S = {
 "light":    dict(job=30, event=300, push=30, ai=150, upkeep=750),
 "moderate": dict(job=2160, event=1500, push=300, ai=900, upkeep=750),
 "heavy":    dict(job=57600, event=6000, push=1500, ai=6000, upkeep=750),
}
def use(s, n):
    tot = {}
    for unit, count in S[s].items():
        for k, v in U[unit].items(): tot[k] = tot.get(k, 0) + v * count * n
    return tot
def cost(tot, allow=True):
    return {k: max(0, v - (FREE[k] if allow else 0)) * P[k] for k, v in tot.items()}
for s in S:
    for n in [10, 100, 1000, 10000, 100000]:
        t = use(s, n)
        print(s, n, round(sum(cost(t, False).values()), 2), round(sum(cost(t).values()), 2))
```

Optimized variant: `job` with `d1w=1.5, log=0.2`; `event` with `d1w=4, log=0.3`.

### Revised model (section 8.6)

Live 30-day usage is subtracted from the allowances first; Gmail is polled inline in the cron tick.

```python
# Updated cost model, Dec 3 2026. Cloudflare Workers Paid prices; live 30-day baseline from the account.
P = dict(req=0.30e-6, cpu=0.02e-6, qop=0.40e-6, d1w=1.00e-6, d1r=0.001e-6, log=0.60e-6)
FREE = dict(req=10e6, cpu=30e6, qop=1e6, d1w=50e6, d1r=25e9, log=20e6)
BASE = dict(req=153060+21580, cpu=(483+88)*1000, qop=0, d1w=49898+7693, d1r=1687755+80940, log=175000)  # live, prod+staging, 30 days
U = {  # resource use per unit of work
 "run":   dict(req=1, cpu=10, qop=3, d1w=1.5, d1r=20, log=0.2),   # one automation run via the queue
 "msg":   dict(cpu=4, d1w=1, d1r=5, log=0.1),                     # inbound Gmail message fetched + filtered in the poll/consumer (no own request)
 "poll":  dict(cpu=1.5, d1r=0.05),                                  # one history.list per mailbox per minute, inline in cron batch
 "push":  dict(cpu=10, d1w=2, d1r=5, log=1),                        # phone notification
 "send":  dict(cpu=5, d1w=4, d1r=10, log=0.5),                      # outbox state transitions
}
# per active person per month; runs already clipped to the 10,000 default cap
S = {
 "light":    dict(run=300+30,   msg=450,  push=30,   send=100,  poll=43200),
 "moderate": dict(run=1500+500, msg=2250, push=300,  send=500,  poll=43200),
 "heavy":    dict(run=10000,    msg=9000, push=1500, send=2000, poll=43200),
}
def use(s, n): 
    t = {}
    for u, c in S[s].items():
        for k, v in U[u].items(): t[k] = t.get(k, 0) + v*c*n
    return t
def bill(t, base=True):
    out = 0
    for k, v in t.items():
        b = BASE.get(k, 0) if base else 0
        out += max(0, v + b - FREE[k])*P[k] - max(0, b - FREE[k])*P[k]
    return out
gross_pu = {s: sum(v*P[k] for k, v in use(s, 1).items()) for s in S}
print("gross per person (no allowances):", {s: round(v, 4) for s, v in gross_pu.items()})
# Gmail units/day per mailbox (polling 1/min + fetch + send + reconcile)
def gunits(s): return (1440*2 + S[s]["msg"]/30*5 + S[s]["send"]/30*100)
print("gmail units/day/mailbox:", {s: round(gunits(s)) for s in S})
for n in [10, 100, 1000, 10000, 100000]:
    row = []
    for s in S:
        cf = bill(use(s, n)); gu = gunits(s)*n
        row.append(f"{s}: CF ${cf:,.2f} (${cf/n:.4f}/u) gmail {gu/1e6:.2f}M u/day")
    print(n, " | ".join(row))
# push alternative at 10k/100k: Pub/Sub 2 KB per notification, notifications = 1.5x msg
for n in [10000, 100000]:
    for s in S:
        gib = 1.5*S[s]["msg"]*n*2048/2**30
        print("pubsub", n, s, f"{gib:,.1f} GiB ${max(0,gib-10)*40/1024:,.2f}")
```
