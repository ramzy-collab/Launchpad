# Formelab platform investigation for AXCRM (FL-01 to FL-07)

Status: **investigation only, for review.** Update, Dec 6, 2026: backlog items B-1, B-2, B-3 (the
part that can be enforced: apps can no longer create `gmail:` keys), B-4, D-1, D-2 (code comment),
D-3 and D-4 are fixed on branch `claude/formelab-axcrm-investigation-y2e6pm`
(test plan `docs/test-plans/2026-12-06-gmail-status-and-safeguards.md`).

Original status: **investigation only, for review.** Written Dec 5, 2026. No code, migration, binding,
deployment or production setting was changed. Nothing was provisioned.

Scope: the AXCRM production app (`agencyx/axcrm`, site `s_wjvc2u6u46zeykbg`,
`https://axcrm-hpsj.formelab.app/`) and the AXCRM Integration Lab (`agencyx/axcrm-integration-lab`),
measured against this repository at commit `7d3416c` (main, Dec 5, 2026).

Evidence labels, as in the earlier specs:

- **Repo**: read in this repository, with `file:line`.
- **Live**: seen today through a read-only call (Formelab MCP `whoami` on production and staging,
  `read_file` of the two AXCRM apps' `formelab.json`).
- **Docs**: Cloudflare or Google documentation. Not re-fetched for this report; carried from the
  Dec 3 specs or from general knowledge, and marked for re-verification.
- **Unverified**: an assumption, or something only a console, an admin or a lawyer can confirm.

Related specs: [Background automation](2026-12-03-background-automation.md),
[Google infrastructure audit](2026-12-03-google-infrastructure-audit.md),
[Agent access](2026-11-22-agent-access.md).

---

## Executive summary

**Supported today (repo, and live where noted)**

- One Worker, one shared platform D1 database (`DB`, `launchpad` / `launchpad-staging`) and one R2
  bucket (`launchpad-sites`) per environment (`wrangler.toml:39-47`, `:120-128`).
- Apps store data as **JSON values in a key/value table inside that D1** (`kv`, `kv_user`;
  `migrations/0001_init.sql:33-39`, `src/kv.ts`). Access rules in `formelab.json` give roles
  `all`/`own`/`none` per key prefix, with `own` meaning "the record's `owner_field` is my email"
  (`src/rules.ts:305-379`). This is enforced on the server for the browser SDK
  (`src/runtime.ts:151-174`) and for each app's own MCP address (`src/appmcp.ts:183-275`).
- Each app has its own OAuth-protected MCP address with generated `list_/get_/save_/delete_<type>`
  tools, per-call role checks, token binding to the app, revocation on removal, a rate limit and
  call metrics (`src/appmcp.ts`).
- Gmail: per-person mailbox connections (joinax.com only), per-app grants, owner approval of the
  exact automations (hash), a once-a-minute cron poll, declarative `gmail.message`/`gmail.reply`
  automations (match, extract, save, reply, notify), a duplicate-safe outbox with dry run by
  default and a global live-send kill switch (`src/gmail.ts`, `src/automations.ts`,
  `src/automationspec.ts`, `migrations/0033`, `0034`). The Integration Lab's synthetic probe uses
  exactly this path (live: its `formelab.json`).

**Broken or misleading**

1. `whoami` never reports Gmail. Its `connectedApps` object was written on Oct 23, 2026, six weeks
   before Gmail shipped (Dec 3), and was never extended (`src/mcp.ts:94-112`). Same gap on the
   app's Connected apps tab (`src/connections.ts:35-43`). **Bug (FL-02).**
2. The `gmail:` restriction is enforced **only on the MCP paths**. The browser SDK can read
   `gmail:` records (intended), but can also **write** `gmail:` keys and copy their contents into
   ordinary keys, which MCP then serves (`src/runtime.ts:162-168` has no prefix check). The
   protection is a key-name convention, not provenance. **Bug plus compliance gap (FL-03).**
3. An app has at most **1,000 shared keys** (`src/kv.ts:16`). AXCRM stores one key per lead,
   showing, task and audit entry, so it will hit the cap. When it does, Gmail automation saves fail,
   runs go dead after 3 attempts and the automation pauses itself after 10, with no message to the
   owner (`src/kv.ts:123-147`, `src/automations.ts:249-299`). **Bug in failure handling; the cap
   itself is the reason FL-01 is a blocker.**
4. Doc drift: `src/index.ts:261` and the Dec 3 spec say Gmail is "staging only", while commit
   `5d28d68` ("Run Gmail automations on production (config)") added the production cron and
   `GMAIL_ALLOWED_DOMAINS` (`wrangler.toml:31-37`). Whether production Gmail secrets are set
   could not be verified. **Documentation gap.**

**Needs development (none of these exist in any form)**

| Capability | Issue | Verdict |
|---|---|---|
| Relational per-app data (tables, indexes, foreign keys, joins, atomic multi-row writes) | FL-01 | Feature enhancement, P0 |
| Business actions as MCP tools (`update_lead_stage`, ...) with transitions and audit | FL-06 | Feature enhancement |
| Time-based and conditional automations (delays, schedules, cancel, guards, stop rules) | FL-05 | Feature enhancement |
| Historical Gmail import (date range, paging, progress, resume, dry run) | FL-04 | Feature enhancement, explicitly blocked by current design |
| App file storage in R2 (uploads, protected downloads, retention) | FL-07 | Feature enhancement |
| AI access to Gmail-derived fields under a reviewed policy | FL-03 | Compliance decision first, then a feature |

**The central recommendation**: build one reusable **App Data** layer (declared tables in a
dedicated D1 shard pool, a server-side query and policy engine, field-level provenance) and
put **Actions** on top of it. Browser UI, app MCP tools, automations, scheduled jobs and Gmail
import then all write data through the same checked, audited Actions. Everything else in this
report is sequenced around that.

---

## Issue-by-issue findings

### FL-01: Native relational database access (P0)

**Classification:** Feature enhancement (P0 blocker). D1 is used, but only by the platform.

**Current implementation**

| Question | Finding | Evidence |
|---|---|---|
| How Formelab uses D1 | One database per environment, bound as `DB`: `launchpad` (production, `wrangler.toml:39-43`) and `launchpad-staging` (`wrangler.toml:120-124`), plus a local dev copy. It holds the whole control plane (users, sites, tokens, audit, flags, connections, runs, outbox) and **all app data** | Repo; 34 migrations in `migrations/` |
| App data model | `kv(site_id, key, value JSON, updated_at)` with primary key `(site_id, key)`; per-person `kv_user` | `migrations/0001_init.sql:33-39`, `0012_kv_access.sql` |
| Limits per app | 1,000 shared keys, 200 private keys per person, 64 KB per value, 256-character keys | `src/kv.ts:5-18` |
| Queries | Prefix scan in key order only, 100 rows a batch, ~4 MB a page. No filter, sort, index, join or count | `src/kv.ts:49-67` |
| Dedicated databases or tables per app | None. No code creates D1 databases or tables at run time; tables only come from `migrations/` at deploy | Repo |
| App-defined schemas or migrations | None. `formelab.json` declares key prefixes, roles, an optional `fields` list (used only as MCP input hints) and `owner_field` | `src/rules.ts:15-21`, `src/appmcp.ts:197-199` |
| SDK or MCP for relational operations | None. SDK: `formelab.kv` get/set/list/delete (`src/sdk.js:100`). MCP: generic record CRUD (`src/appmcp.ts`) and owner `kv_*` tools (`src/mcp.ts:340-420`) | Repo |
| Server-side identity and roles | Yes, for kv: role from `app_members` or `default_role`, `manages` for owner/editors (`src/members.ts:26-34`); `mayRead`/`checkWrite` (`src/rules.ts:357-379`); the `own` write check is in the same SQL statement as the write, so it can't race (`src/kv.ts:98-147`) | Repo |
| Transactions, indexes, foreign keys | The platform uses `DB.batch()` (atomic) in 15 places and declares foreign keys in its own tables. Apps get none of it: every app write is one key | Repo |
| Dynamic per-app bindings | Not possible in this architecture: Worker bindings are fixed at deploy time | Docs (Cloudflare bindings model; re-verify) |

**Root cause / missing capability.** App storage was designed for "small self-contained apps"
(README). There is no schema, no secondary index, no relation, and no multi-record atomic write,
and the 1,000-key cap is the hard stop. AXCRM's current `formelab.json` (live) already emulates
eight tables as prefixes (`lead:`, `conversation:`, `listing:`, `showing:`, `task:`,
`application:`, `routing:`, `audit:`), each needing a full prefix scan to filter.

**Options evaluated**

| | A. Database per app (D1 created via Cloudflare API) | B. Tables in the platform `DB` | C. **Shared App Data shard pool (recommended)** |
|---|---|---|---|
| How | Worker calls the D1 REST API (`api.cloudflare.com/.../d1/database/{id}/query`) with an account token | New tables in `launchpad` with `site_id` on every row | 1 to N extra D1 databases bound at deploy (`APPDATA_0..N`); each app is assigned a shard; platform-generated physical tables per app inside it |
| Isolation | Strongest (separate files) | Weakest: app data and control plane share a database, size and blast radius | Separate from the control plane; per-app tables, and every generated query carries the app's table names, never caller input |
| Latency and binding | HTTP API per query from the Worker (slower than a binding; adds an account-level credential to the Worker) | Native binding | Native binding |
| Cloudflare limits (Docs, re-verify) | Database count per account is capped (tens of thousands on Workers Paid); API rate limits | One 10 GB database for everything | 10 GB per shard; add shards by config; a large tenant can get a dedicated shard |
| Ops | Provisioning, migrations and backups per database via API; orphan cleanup | Easiest; but app growth threatens the platform | Moderate: one migration runner, shards added by deploy |
| Cross-app risk | None | One bad query pattern can slow every app and the sign-in tables | Contained to a shard; never touches the control plane |

**Recommended solution: "App Data" (tables), option C.**

1. **Declared schema** in `formelab.json` under `"tables"`: columns with types (`text`, `integer`,
   `real`, `boolean`, `timestamp`, `json`, `ref:<table>`), `required`, `default`, `enum`, `unique`,
   indexes, and an access block reusing today's role levels (`all`/`own`/`none`) plus
   `owner_column` (multi-owner later). Example for AXCRM: `leads`, `contacts`, `properties`,
   `units`, `listings`, `conversations`, `messages`, `showings`, `rsvps`, `applications`,
   `tasks`, `workflows`, `assignments`, plus a platform-owned `audit` table.
2. **Platform-generated DDL.** On publish, the platform diffs the declared schema with the
   stored one and applies only **additive** changes automatically (new table, new nullable
   column, new index). Destructive changes (drop, rename, type change) need an explicit owner
   confirmation in the app page, run in a batch, and snapshot first. Table names are generated
   (`a_<site_hash>_<table>`), so app input never reaches SQL identifiers.
3. **No raw SQL from the browser or MCP.** A structured query API:
   `formelab.db.select("leads", { where: { stage: "new", listing_id: id }, order: "-updated_at",
   limit: 50, include: ["contact"] })`, `insert`, `update`, `delete`, `count`. The server compiles
   it to parameterized SQL, adds the row-level predicate (for an `own` role, `AND assigned_to = ?`)
   **inside** the statement, and limits joins to declared `ref` columns.
4. **Atomicity.** D1 bindings have no interactive transactions; `batch()` is atomic (Docs). Multi-row
   operations (an Action, below) compile to one batch, with conditional statements
   (`UPDATE ... WHERE stage = ?`) for optimistic checks.
5. **Foreign keys and indexes.** Generated tables declare `REFERENCES` within the same app, with
   `ON DELETE` behavior from the schema; indexes from the schema plus one per `ref` and owner column.
6. **Field-level provenance** (needed by FL-03): every column can be marked with a source class
   (`user`, `gmail`, `system`); automation writes stamp it, and the policy engine filters by it.
7. **Migration path from kv.** Keep kv for small apps forever. Offer an owner-triggered import
   that maps a prefix to a table (dry run first).
8. **Shard assignment** in a new control-plane table `app_data(site_id, shard, schema_json,
   schema_hash, bytes, updated_at)`. Size metering per app; a dedicated shard later for large apps.

**Dependencies:** none upstream. FL-03 (provenance), FL-05, FL-06 and FL-07 build on it.

**Security considerations:** all SQL generated server-side from validated schema and
parameterized values; no identifiers from input; row predicates applied in SQL, not after the
fetch; strict per-app table naming plus a test that a forged table name can't reach another app;
quotas (rows, bytes, queries per minute) to bound noisy tenants; destructive migrations gated.

**Complexity:** XL (about 4 to 6 engineer-weeks for schema, DDL runner, query compiler, policy,
SDK, MCP read tools and tests).

**Acceptance criteria**

- An app declares tables in `formelab.json`; publish creates them in its shard; republishing with
  an added column alters them; a removed column is refused without confirmation.
- `select` with `where`, `order`, `limit`, cursor paging and one level of `include` works; an
  `own` role sees only its rows, with the filter in SQL.
- An app can't read or write another app's tables through any API, including forged names.
- A 50,000-row table answers an indexed filter in under 100 ms p95 (staging, synthetic data).
- The control-plane database is untouched by app data growth.

**Required tests:** schema parser (valid, invalid, limits); DDL diff (additive, destructive,
idempotent re-run); query compiler (injection attempts in values and names; joins only on refs);
policy (owner, editor, each role, `own`, guest, removed member); cross-app isolation; batch
atomicity (a failing statement rolls back the batch); quotas; kv import dry run and real run.
Browser test plan per `CLAUDE.md` when it ships.

---

### FL-02: Gmail connector visibility (P1)

**Classification:** Bug (reporting gap), plus documentation gap.

**Current implementation**

- `whoami` (`src/mcp.ts:94-112`) returns `connectedApps: { gemini, googleSheets }` and the
  custom `connectors`, only when the `connected_apps` flag is on. Gmail is never read.
- The schema predates Gmail: `connectedApps` dates from commit `599cc2a` (Oct 23, 2026); Gmail
  arrived in `72a4b5c` (Dec 3, 2026), which did not touch `whoami` (repo, `git log -S`).
- Not intentional: no comment, test or spec excludes Gmail from `whoami`. The only intentional
  exclusion is of `gmail:` **records** (FL-03), not connection status.
- Gmail status exists elsewhere, only for a signed-in owner in a browser: `GET /api/gmail`
  (`src/api.ts:295-308` → `gmailOverview`, `src/automations.ts:524`), which returns mailboxes,
  status (`active`/`needs_reconnect`), `canSend`, `lastPollAt`, `lastError`, per-app grants and
  approval hashes, plus `/api/gmail/runs` and `/api/gmail/emails`. No MCP tool exposes any of it.
- The app's Connected apps tab model also omits Gmail (`src/connections.ts:35-43`).
- Staging vs production: **same code, different data.** Live today: production
  `{gemini: true, googleSheets: true}`, staging `{gemini: false, googleSheets: true}`. Neither
  shows Gmail. Gmail itself is gated per environment by the `gmail` flag and by
  `GMAIL_CLIENT_ID/SECRET` being set (`src/gmail.ts:37`); production secrets: unverified.

**Root cause:** `whoami` was not extended when Gmail shipped.

**Recommended solution**

1. Add, behind the `gmail` flag, a `gmail` block to `whoami` (the caller's own data only):
   ```json
   "gmail": {
     "available": true,
     "mailboxes": [{
       "account": "agent@joinax.com", "status": "active", "canSend": false,
       "lastPollAt": 1733400000000, "healthy": true, "problem": null,
       "apps": [{ "app": "agencyx/axcrm-integration-lab", "read": true, "send": false,
                  "background": true, "automationsApproved": true }]
     }]
   }
   ```
   `problem` is a fixed code (`needs_reconnect`, `backing_off`, `automations_changed`,
   `domain_not_allowed`), never Google's raw error text. No tokens, scopes strings, message ids,
   subjects or counts of messages.
2. Add `connectedApps.gmail: boolean` for symmetry with Gemini and Sheets.
3. "Operational" for an agent means: connection `active`, polled within the last 3 minutes, no
   backoff, the app's grant has `read` and `background`, and `approved_hash` equals the current
   automations hash. Compute it server-side as `healthy`.
4. On each app's MCP address, a manager-only `get_app_status` tool returning the same per-app
   view (grant, approval, automation modes, last run time, dead-run count), so an AI client
   connected to AXCRM can tell whether ingestion is working without the Formelab connector.
5. Add Gmail to the Connected apps tab model (`src/connections.ts`).
6. Document all of it in `src/guide.md` and in the `whoami` description.

**Dependencies:** none. **Security:** only the caller's own mailboxes; the mailbox address is
already the caller's; no content; app-level status only to managers. **Complexity:** S (1 to 2
days). **Acceptance:** `whoami` shows Gmail for a connected owner on staging and production with
the flag on, omits the block with the flag off, shows `needs_reconnect` after a revoked token,
and never includes tokens or content. **Tests:** unit tests on `whoami` output (flag on/off,
zero/one/three mailboxes, each `problem`), a snapshot test asserting no secret-looking fields,
`get_app_status` role checks (owner, editor, agent refused), browser test plan.

---

### FL-03: Gmail-derived data and MCP access (P0, architecture and compliance)

**Classification:** Security or compliance restriction (a deliberate product decision based on a
conservative reading of Google policy), with an **enforcement bug** and a **documentation gap**.

**Where it is enforced (repo)**

| Layer | What | Where |
|---|---|---|
| Automations can only save under `gmail:` | publish refuses other keys | `src/automationspec.ts:232` |
| The prefix test | `isGmailKey`, `refuseGmailKey` (answers "not found") | `src/kv.ts:7-14` |
| App MCP, per-type tools | list filters, get/save/delete refuse | `src/appmcp.ts:212, 227, 249, 266` |
| App MCP, open apps | `list_data`, `get_data`, `save_data`, `delete_data` | `src/appmcp.ts:289, 298, 313, 329` |
| Formelab connector `kv_*` | same filters | `src/mcp.ts:360, 375, 397, 416` |
| Browser SDK | **not enforced** (reads intended; writes not refused) | `src/runtime.ts:151-174` |
| Promise to users | privacy page: records saved from email "aren't shown to AI tools" | `src/privacy.ts:48`; guide `src/guide.md:718` |

**What it covers.** Every record whose key starts with `gmail:`, in full. Raw emails are not
stored by the platform (only message ids in `gmail_messages`, and an outgoing reply's own body in
`outbox`, purged 30 days after settling: `src/automations.ts:503-510`). But an automation can put
`{{message.body}}` or `{{message.snippet}}` into a record (`src/guide.md:722`), so a `gmail:`
record can hold raw text, extracted fields, and anything people later add to it (stage, notes).
Because MCP also refuses **writes** to `gmail:` keys, an AI client can't update the stage of a
lead that an automation created. This is the direct blocker for AXCRM's AI workflows.

**Product decision, technical limit or requirement?**

- Technical limitation: **no**. Filtering is a one-line prefix check.
- Product decision: **yes**, recorded in the Dec 3 audit section 7.3. The built version is
  simpler than that design: the audit proposed field-level provenance and an owner opt-in for
  structured fields; what shipped is a blanket key prefix with no opt-in.
- Compliance requirement: **partly confirmed, partly assumed.**

| Statement | Status |
|---|---|
| Google API Services User Data Policy and its Limited Use rules apply to Gmail data used by Formelab, Internal apps included; no use for training generalized models; transfers only to provide user-facing features or as the user directs | **Confirmed** (Docs; linked from `src/privacy.ts:47`; Dec 3 audit 7.1) |
| `gmail.readonly` is a restricted scope; External apps need restricted-scope verification and annual CASA; Internal apps don't | **Confirmed** (Docs, Dec 3 audit section 3) |
| A Workspace AI Tools Addendum (enforcement from Feb 1, 2027) governs AI agents reaching Workspace data, with retention limits on derived data (30 days reported) and a preferred channel through Google's own MCP servers | **Unverified detail.** The audit cites a security research note for the 30 days and says Google's own wording was unconfirmed. Must be re-read in full by a person before any decision |
| Giving Gmail-derived structured fields to a user-chosen AI client is a "user-directed transfer" allowed by Limited Use | **Assumption.** Plausible, but the downstream client's training and retention terms are outside Formelab's control |
| Data the agent or prospect provides outside Gmail (a phone call, a showing outcome, a stage change made by a person) is not Gmail data | **Reasonable inference**, needs legal confirmation; it is the basis of the compliant design below |
| joinax.com's Admin console API controls (Gmail Restricted or not, trusted apps, AI agent controls) | **Unverified** (Dec 3 audit section 11 checks still open) |

**Enforcement bug (repo).** Because the restriction is a key name, not a property of the data:

1. A browser user with write access can **create** records under `gmail:` (hiding ordinary data
   from AI tools, or forging "email-derived" records). `src/runtime.ts:162-168` applies only the
   role rules.
2. App code can read a `gmail:` record and save its fields under `lead:`, which MCP then serves.
   This is exactly the "copy or rename" bypass the brief forbids, and nothing detects it. The
   privacy page's promise is therefore stronger than what the platform enforces.

**Compliant architecture (recommended)**

1. **Provenance as data, not as a key name.** In App Data tables (FL-01), each column has a source
   class. Automation and import writes stamp `gmail` on the columns they fill. Values written by a
   person or an Action from a person's input are `user`; platform values are `system`.
2. **Separate records by purpose.**
   - `inquiries` (Gmail-derived, provenance `gmail`): message and thread ids, source site,
     extracted prospect name, email, phone, the listing reference, received-at. Never exposed to MCP
     by default. Raw bodies are not stored; snippets only if the owner turns that on, with a
     30-day expiry.
   - `leads` (operational): id, `inquiry_id` (reference), stage, assignee, listing, next action,
     timestamps, opt-out flag, and notes, showings, applications and tasks as their own rows.
     Created by the automation **without copying Gmail content into it**; only references and
     non-content facts (created from an inquiry at time T, source site = "zillow").
3. **MCP sees operational data.** Search by stage, assignee, listing, dates; update stage; add
   notes; schedule showings; RSVPs; application status; tasks; reassignment. None of that needs
   Gmail content. For "search authorized leads by name", the AI client gets a lead's display label
   only if the policy in step 4 allows it; otherwise it searches by id, listing or stage.
4. **Owner opt-in for structured Gmail-derived fields, after compliance sign-off.** A per-app
   setting listing which `gmail` columns (for example `prospect_name`, `prospect_phone`) MCP may
   return, with consent text naming the AI client and stating that its own data terms apply. Off by
   default; never covers body or snippet; logged in the audit; withdrawable.
5. **Close the bypass.** Browser and MCP writes can never set `gmail`-class columns; the platform
   strips or refuses them. App code can still display Gmail-derived values (the agent needs to
   see them), so a determined app author can copy displayed values into `user` columns. That is a
   policy matter: the guide, publish-time warnings when an app's code writes values it read from
   `gmail` columns (best effort), and terms. State this residual risk plainly in the privacy page.
6. **For "let my AI read my email"**, point users to Google's own Workspace MCP servers (Google
   governs them, admins control them), as the Dec 3 audit recommends.

**Short-term fix within kv (before FL-01 lands):** refuse browser writes to `gmail:` keys from
anyone but the owner (or entirely), document that AI tools also can't write `gmail:` records, and
have AXCRM keep operational state (stage, notes, showings) in non-`gmail:` records that store only
the thread id. This is consistent with the restriction: it moves no Gmail content.

**Dependencies:** FL-01 for column provenance; legal review for step 4. **Security:** default
deny; field allowlist; audit every opt-in change and every MCP read of `gmail` columns; purge on
disconnect (`disconnectMailbox`, `src/gmail.ts:234`) should also delete or anonymize `inquiries`
rows if the policy review requires it. **Complexity:** S for the kv fix; M (on top of FL-01) for
provenance and opt-in. **Acceptance:** MCP never returns a `gmail`-class value unless the owner
opted that column in; browser and MCP writes can't set `gmail` columns; a lead can be fully worked
(stage, notes, showings, tasks) through MCP with zero Gmail-derived values returned.
**Tests:** provenance stamping by automation and import; refusal of client writes to `gmail`
columns and `gmail:` keys; MCP filtering with and without opt-in; disconnect purge; regression of
today's `gmail:` filters.

---

### FL-04: Historical Gmail ingestion (P1)

**Classification:** Feature enhancement. History is **deliberately excluded** today.

**Current implementation**

| Capability | Today | Evidence |
|---|---|---|
| Historical search | No. A new or newly polled mailbox starts at its current history point ("Nothing already there is handled") | `src/automations.ts:159-164`; grant reset `src/gmail.ts:299` |
| Mail older than the grant | Explicitly skipped | `src/automations.ts:321` |
| Date-range search | Only in `recover()`: `in:inbox after:<t>`, used when the history cursor expires, look back at most 3 days | `src/gmail.ts:415-420`, `src/automations.ts:48, 172` |
| Pagination | History: up to 5 pages per tick. `recover()`: one page of at most 100, no paging | `src/gmail.ts:396-412`, `:35` |
| Thread retrieval | No `threads.get`. Threads are tracked by id (`gmail_threads`) for reply detection | `migrations/0033:48-55` |
| Replay | No | |
| Progress, resume | No | |
| Deduplication | Yes per message, `gmail_messages (connection_id, message_id)`, but rows are deleted after 30 days; runs are unique per `(connection, message, site)` | `src/automations.ts:187-190, 503-510`; `migrations/0033:38-46, 74` |
| Dry run | Only for replies (outbox `dry_run`); saves and notifications always happen | `src/automations.ts:373-405` |
| App-specific authorization | Yes: grants per connection and app, owner approval hash | `src/gmail.ts:266-303` |
| Zero-width padding in lead emails | Handled by `normalizeText` | `src/gmail.ts:522-531` |

**Proposed reusable feature: Gmail import (backfill).**

- **Model:** `gmail_imports(id, connection_id, site_id, automation, query, after, before,
  mode ('dry_run'|'import'), status ('queued'|'running'|'paused'|'done'|'failed'|'cancelled'),
  page_token, listed, matched, imported, skipped, errors, created_by, created_at, updated_at)`.
- **Query:** built by the platform from the owner's choices: date range (at most 90 days to start),
  `in:inbox`, and optional sender filters (`from:(zillow.com OR ...)`). The exact sender domains of
  Zillow, MLS feeds, YGL and Apartments.com must come from a redacted corpus of real emails
  (unverified today).
- **Runner:** the existing cron tick processes one page (`messages.list`, 100 ids) per import per
  tick under the connection lease, then `messages.get` for new ids, stores `page_token` after each
  page (resumable), and counts quota in `usage_daily.gmail_calls`.
- **Execution:** each message becomes a run with trigger `gmail.import`. Import runs execute
  **only** `match`, `extract` and `save` (and in App Data, `inquiries` and `leads` inserts).
  `reply`, `notify` and any scheduled follow-up are **structurally skipped** by the trigger type,
  not by a flag. Imported leads are marked `imported_at` so FL-05 workflows ignore them unless the
  owner chooses otherwise.
- **Thread state:** after import, record each thread in `gmail_threads`, so a later live reply is
  recognized as a reply.
- **Dedup:** keep a permanent `(site_id, connection_id, message_id)` uniqueness for imported
  messages (separate from the 30-day `gmail_messages`), and key records on thread id so a rerun
  updates instead of duplicating. Live polling and an import can overlap safely.
- **Dry run:** lists and parses, then reports per source how many matched, how many would create
  or update a lead, and samples of extracted fields shown to the owner only (not stored after the
  report expires).
- **UI and API:** start, pause, resume, cancel and progress on the Gmail page; `get_app_status`
  (FL-02) reports import progress.

**Dependencies:** FL-03 provenance (imports create `gmail` data); FL-01 preferred. Can be built on
kv first, but the 1,000-key cap makes a 90-day import impractical there. **Security:** owner only;
mailbox granted to the app; quota caps per import; no outbound path; imported data covered by the
same retention and disconnect rules. **Complexity:** M (about 1.5 to 2 weeks).
**Acceptance:** a 90-day dry run on a synthetic mailbox reports correct counts per source; the
import creates exactly one inquiry and one lead per thread; a rerun creates nothing new; pausing
and resuming loses nothing; **zero outbox rows and zero notifications** are created by an import;
a live message arriving mid-import is handled once. **Tests:** query builder; paging and resume
after a simulated crash; dedupe across live and import; structural suppression of reply and
notify; quota exhaustion and backoff; cancel.

---

### FL-05: Scheduled and conditional automations (P1)

**Classification:** Feature enhancement. The engine's foundations exist; time and conditions don't.

**What exists (repo)**

| Need | Today | Evidence |
|---|---|---|
| Cron Triggers | One, every minute, production and staging | `wrangler.toml:34-35, 116-117`; `src/index.ts:448-450` |
| Queues, Workflows, Durable Objects | None bound | `wrangler.toml`, `src/env.ts` |
| Runs without a browser | Yes: the cron polls and runs automations | `src/automations.ts:83-124` |
| Retries and dead letters | 3 attempts, exponential backoff, `dead` state; automation pauses after 10 dead runs | `src/automations.ts:45-46, 249-299` |
| Idempotency | `once_per` key per reply (`UNIQUE(site_id, connection_id, once_key)`); per-step progress so a retry never repeats a step | `migrations/0033:115`; `src/automations.ts:336-345` |
| Duplicate-send protection | Outbox state machine; an uncertain send is never resent, it's checked in Sent by `X-Formelab-Send-Id`, then left for the owner | `src/automations.ts:440-501` |
| Dry run and explicit activation | Default `dry_run`; owner switches to `live`; global `gmail_live_send` kill switch; owner re-approval when automations change | `src/automations.ts:373-420, 568-585`; `src/flags.ts:42-50` |
| Caps | per mailbox per day, per recipient per day, platform per hour, runs per month | `src/automations.ts:51-58` |
| Audit | Runs and outbox in D1 (no content); setting changes in `audit` | `src/automations.ts:584, 587-610` |
| Triggers | Only `gmail.message`, `gmail.reply` | `src/automationspec.ts:8` |
| Delays, schedules, cancel, reschedule | **None** | |
| Checks right before execution | Only "is it still live / allowed / approved" for sends | `src/automations.ts:469-476` |
| Stop rules (reply, inactive listing, takeover, opt-out, goal met) | **None.** A reply only stops a second *reply* via `once_per` | |

**Proposed generic engine: Formelab Jobs (extends today's runs).**

1. **New triggers** in `formelab.json`:
   - `schedule`: `{"on": "schedule", "cron": "0 8 * * 1-5", "tz": "America/New_York"}` for the
     morning digest and stale-lead sweep.
   - `after`: relative to an event or a record time, `{"on": "after", "event": "lead.created",
     "delay": "P1D"}`, or `{"before": "showing.starts_at", "delay": "PT2H"}` for reminders.
   - `record.created` / `record.changed` on App Data tables (fired by Actions, FL-06).
2. **One `jobs` table** in the control plane: `(id, site_id, automation, subject_table,
   subject_id, due_at, status, dedupe_key UNIQUE, cancel_keys, attempts, lease_until, last_error,
   created_at, updated_at)`. Creating a job is idempotent through `dedupe_key`
   (`followup_1d:<lead_id>`). Rescheduling updates `due_at`; cancelling sets `cancelled`.
3. **Guards evaluated at execution**, against current data, in a small fixed expression language
   (no code): `"when": {"all": [{"lead.stage": {"in": ["new", "contacted"]}}, {"lead.replied_at":
   null}, {"lead.opted_out": false}, {"lead.owner_mode": "auto"}, {"listing.status": "active"}]}`.
   A false guard marks the job `skipped` with the reason.
4. **Stop rules** as declarative `cancel_on`: `gmail.reply` in the lead's thread, `lead.stage`
   reaching a goal, `listing.status` changing to inactive, `owner_mode` set to `manual` (agent
   takeover), opt-out. Implemented both as immediate cancellation when the event happens and as
   guards (belt and braces).
5. **Opt-out**: a platform `suppressions(site_id, email, reason, at)` table checked in `sendOne`
   before every send, plus an opt-out detector on replies (configurable phrases). Always on.
6. **Sending** reuses the outbox unchanged (dry run, live switch, caps, uncertain handling), with a
   new step `email` that can start or continue a thread outside a Gmail trigger.
7. **Timing:** "within about two minutes" holds today: poll at most 1 minute after arrival, run in
   the same tick, send in the same or next tick. Keep the one-minute cron; due jobs are claimed with
   leases like runs. Add a Cloudflare Queue only when one tick can't drain due work (the Dec 3 spec's
   threshold); Workflows or Durable Object alarms are not needed for minute-level timing and make
   cancellation queries harder (a D1 table is directly queryable).
8. **Audit:** every job state change kept for 400 days (like `usage_daily`), with app, automation,
   subject id, decision and reason, never message content.

**Dependencies:** FL-01 (guards and subjects read tables), FL-06 (record events come from
Actions). **Security:** declarative only; guards can read only the app's own tables; per-app job
caps; outbound always through the outbox and its switches; production live sending stays off
until explicitly enabled. **Complexity:** L (about 3 weeks). **Acceptance:** a 1-day follow-up is
scheduled when a lead is created, fires once in dry run, and is cancelled by a reply, a manual
takeover, an opt-out or an inactive listing (each tested); rescheduling a showing moves its
reminder; the digest runs once per day per timezone across DST; a crash mid-job never sends twice.
**Tests:** schedule parsing with timezones and DST; dedupe keys; cancel and reschedule races
(job claimed while cancelled); every guard and stop rule; outbox reuse; caps; dry-run snapshots.

---

### FL-06: Dedicated application MCP capabilities (P1)

**Classification:** Feature enhancement. Identity, roles, record-level reads and revocation exist;
custom actions do not.

**Current implementation (repo)**

| Topic | Today | Evidence |
|---|---|---|
| OAuth and identity | Each app host is its own OAuth server (workers-oauth-provider); tokens bound to `https://<app>/mcp`; consent on Formelab's origin; `props.email` and `siteId` checked on every call | `src/appmcp.ts:41-75, 94-114` |
| Role enforcement | `appAccess` on every request: owner/editors manage; members' roles from `app_members`; `default_role` | `src/appmcp.ts:107-109`; `src/members.ts:26-34` |
| Record-level permissions | `mayRead`/`checkWrite` per record; `own` via `owner_field` | `src/appmcp.ts:183-275`; `src/rules.ts:349-379` |
| Custom tool registration | **None.** Tools are only generated from `records` (or `openTools` for open apps) | `src/appmcp.ts:337-357` |
| Input validation | Zod: `fields` become optional keys of a loose object; any extra key passes; no types | `src/appmcp.ts:197-199` |
| Database integration | kv only | |
| Tool audit | `mcp_calls` (tool, client, ok, ms, site); `audit` rows for saves and deletes (key, never value). Reads and arguments aren't audited | `src/usage.ts:8`; `src/appmcp.ts:173-174` |
| Revocation and expiry | Grants revoked when a person is removed or the app deleted; read-only connections | `src/appmcp.ts:483-489`; token lifetimes are the library defaults (unverified values) |
| External clients | Built for Claude, ChatGPT and others (CIMD, dynamic registration, RFC 9207 issuer) | `src/appmcp.ts:46-60`; `test/chatgpt.test.ts` |

**Gap for AXCRM (live).** AXCRM's rules give agents `write: none` on every type, so through MCP an
agent can do nothing but read their own records. Giving them `own` write would let them replace
the whole record (any field, any stage, even remove themselves as assignee, then lose access).
There is no way to say "an agent may change only `stage`, only along allowed transitions, and
every change is logged." That is what Actions are for.

**Proposed reusable feature: App Actions.**

```json
"actions": {
  "update_lead_stage": {
    "description": "Move a lead to its next pipeline stage.",
    "input": { "lead_id": "ref:leads", "stage": { "enum": ["contacted", "showing_scheduled", "applied", "lost"] }, "reason": "text?" },
    "roles": { "admin": "all", "agent": "own" },
    "subject": "lead_id",
    "require": { "transition": { "field": "stage", "allowed": { "new": ["contacted", "lost"], "contacted": ["showing_scheduled", "lost"] } } },
    "do": [
      { "update": "leads", "id": "{{input.lead_id}}", "set": { "stage": "{{input.stage}}", "updated_at": "{{now}}" } },
      { "insert": "notes", "values": { "lead_id": "{{input.lead_id}}", "text": "{{input.reason}}", "author": "{{user.email}}" }, "if": "input.reason" }
    ],
    "returns": { "lead": "{{input.lead_id}}" }
  }
}
```

- **Declarative, no server code**: typed input (JSON Schema generated for MCP and SDK), required
  role and record-level scope (`own` = the subject row's owner column is the caller), preconditions
  (transitions, field equals, related row exists), effects (`update`, `insert`, `delete`,
  `enqueue` a job, `notify`), compiled into **one atomic D1 batch** with optimistic checks
  (`UPDATE ... WHERE stage = 'new'`; zero rows changed means a conflict).
- **Same Actions everywhere:** registered as MCP tools on the app address (`buildAppServer`), in the
  browser SDK (`formelab.actions.run(name, input)`), and usable as automation and job steps. One
  rule set for people, AI and background work.
- **Built-in read tools from tables**: `search_<table>` (declared filterable columns only, paging),
  `get_<table>` with declared includes, and an aggregate helper for summaries
  (`get_pipeline_summary` = count by stage within the caller's scope).
- **Audit:** every action call writes an audit row with actor, client, action, subject ids, changed
  columns and outcome (values only for non-sensitive columns marked `audit: true`), in the same
  batch as the change, so it can't be skipped.
- **Exceptions** ("explicitly authorized" cross-agent access): an `access_grants(site_id, table,
  row_id, email, level, expires_at, granted_by)` table that the policy engine ORs into `own`; time
  bounded, audited, and only creatable by an Action restricted to admins.
- **AXCRM mapping:** `search_leads`, `get_lead`, `get_pipeline_summary` are generated read tools;
  `update_lead_stage`, `add_lead_note`, `assign_lead` (admin, or `own` with a transfer rule),
  `schedule_showing`, `update_showing_rsvp`, `record_application_sent`,
  `record_application_received`, `create_task`, `archive_lead` are declared actions.
- **Hardening of the existing generic tools** for apps that adopt Actions: an `"mcp": {"generic":
  false}` switch so AI clients see only Actions and read tools.

**Dependencies:** FL-01. **Security:** server-side compilation; inputs validated before any SQL;
subject loaded and authorized inside the batch; no wildcard writes; rate limits as today;
destructive actions marked `destructiveHint`; read-only connections expose read tools only.
**Complexity:** L (about 3 weeks after FL-01). **Acceptance:** an agent can move only their own
lead, only along allowed transitions, and each call leaves one audit row; an admin can reassign;
an agent can't reach another agent's lead by id, search or include; removing an agent revokes their
AI connection on the next call; Claude and ChatGPT both list and call the tools.
**Tests:** action schema parser; input validation; transition matrix; `own` and grants;
concurrency (two stage changes race, one wins, one conflicts); audit-in-batch; MCP listing per role
and read-only mode; SDK parity; client compatibility tests like `test/chatgpt.test.ts`.

---

### FL-07: Cloudflare R2 attachment storage (P2)

**Classification:** Feature enhancement.

**Current implementation:** one bucket per environment (`BUCKET`), used only for published app
files under `sites/<id>/<version>/` (`src/sites.ts:683-879`, `src/serve.ts:134`), app icons and
share images. Uploads are publish-time only (`src/upload.ts`: 25 MB upload, 100 MB total). There is
no runtime upload API, no per-record files, no signed URLs, no retention.

**Proposed reusable feature: App Files.**

- A **separate bucket** (`formelab-appfiles`, staging twin) so user content never mixes with app
  code and can get its own lifecycle rules. Keys `a/<site_id>/<file_id>` (opaque ids, no names).
- A `files` table: `(id, site_id, table, row_id, name, content_type, bytes, sha256, created_by,
  created_at, retention_until, deleted_at)`. Access follows the referenced row's rules (FL-01).
- **Upload:** through the Worker (`formelab.files.upload(file, {table, row})`) with size and type
  limits per app; the Worker streams to R2. (Direct-to-R2 presigned PUTs need an R2 S3 credential
  in the Worker; defer until large files need them.)
- **Download:** the Worker checks access and streams with `Content-Disposition: attachment`,
  `X-Content-Type-Options: nosniff` and a sandbox CSP, from a path the app host can't script
  against; or a short-lived Formelab-signed URL (HMAC, 5 minutes, bound to file and person) for
  `<img>` previews. No public R2 URLs.
- **Deletion and retention:** soft delete, purge job (FL-05) after a grace period, per-app
  retention defaults, deletion when the row is deleted (FK cascade), quota per app.
- AXCRM keeps sensitive application, financial and screening documents in its dedicated system;
  the feature should state that limit in the guide and offer a per-app content-type allowlist.

**Dependencies:** FL-01 (row-level access), FL-05 (purge). **Security:** no browser access to R2
credentials; per-file authorization on every download; malware scanning not provided (state it);
quotas. **Complexity:** M (about 1.5 weeks). **Acceptance:** an agent uploads a photo to their
showing and downloads it; another agent gets 404; a signed URL expires; deleting the showing
removes the file after the grace period. **Tests:** access per role; signed URL expiry and
tampering; content-type and size limits; cascade and purge; quota.

---

## Security requirements: current posture

| Requirement | Today | Gap |
|---|---|---|
| Server-side authN/authZ | Yes for kv, MCP, Gmail grants | Tables and Actions must keep the same model |
| App and org isolation | `site_id` scoping everywhere; tokens bound per app | App data shares the control-plane database (FL-01 C fixes) |
| No infra credentials in clients | Yes: connectors and secrets proxied (`src/secrets.ts`, `src/connectors.ts`) | Keep presigned R2 out of the browser |
| Audit history | Changes audited; high-volume rows kept a year (`src/audit.ts:7-30`) | Browser kv writes aren't audited (`src/runtime.ts` has no `audit`); MCP reads aren't; Actions will close this |
| No cross-agent access | `own` rules | Whole-record writes; no field-level writes; fixed by Actions |
| Gmail provenance | Prefix on MCP paths | Browser bypass (FL-03) |
| No production outbound email | `gmail_live_send` flag default off; dry run default | Confirm the production flag state (unverified) |
| Synthetic data | Integration Lab uses a synthetic fixture (live) | Keep for all new tests |
| No breaking changes | kv stays; new features opt-in through `formelab.json` | Refusing browser writes to `gmail:` is a behavior change: check which apps write `gmail:` keys first |

---

## Recommended architecture

```mermaid
flowchart LR
  subgraph Clients
    UI[AXCRM app in browser<br/>formelab.db / actions / files]
    AI[Claude, ChatGPT, Grok<br/>app MCP address]
  end
  subgraph Worker[Formelab Worker]
    AUTH[Identity and roles<br/>appAccess, app_members]
    POL[Policy engine<br/>roles, own, grants, provenance]
    ACT[Actions engine<br/>validate, precondition, one D1 batch, audit]
    Q[Query compiler<br/>select / include / count]
    JOBS[Jobs + automations<br/>cron tick, leases, guards, cancel]
    GM[Gmail poller and importer]
    OUT[Outbox<br/>dry run, live switch, caps, suppression]
    FILES[Files service]
  end
  CP[(Control-plane D1<br/>users, sites, grants, jobs, runs, outbox, audit)]
  AD[(App Data D1 shards<br/>per-app tables)]
  R2[(R2 app files bucket)]
  G[Gmail API]
  UI --> AUTH
  AI --> AUTH
  AUTH --> POL
  POL --> Q --> AD
  POL --> ACT --> AD
  ACT --> CP
  ACT --> JOBS
  JOBS --> ACT
  GM --> G
  GM --> ACT
  JOBS --> OUT --> G
  FILES --> R2
  POL --> FILES
```

Principles:

1. **One write path.** People, AI clients, automations, jobs and imports change data only through
   Actions (or the generic table writes, for apps that allow them), so validation, permissions,
   provenance and audit happen in one place.
2. **Control plane apart from app data.** Grants, jobs, runs and outbox stay in the platform D1;
   app rows live in App Data shards.
3. **Provenance travels with columns.** Gmail-derived values are stamped by the platform and filtered
   by policy for every reader, browser included where the policy says so.
4. **Declarative only on the server.** Apps never ship server code; schemas, actions, automations
   and guards are data the platform validates at publish.
5. **Every outbound email** goes through the outbox, its dry run, live switch, caps and
   suppression list.

---

## Implementation roadmap

| Phase | Content | Why here | Size |
|---|---|---|---|
| 0. Decisions (no code) | Approve this report; compliance review of FL-03 step 4 and the Workspace AI Tools Addendum text; confirm Admin console API controls; collect a redacted corpus of Zillow, MLS, YGL and Apartments.com emails; confirm production Gmail secrets and `gmail_live_send` state | Everything later depends on these answers | |
| 1. Fixes | FL-02 whoami and Connected apps tab; FL-03 kv bypass fix (refuse browser writes to `gmail:`, after checking existing apps); alert the owner when automation saves fail or an automation auto-pauses; doc fixes (backlog D-items) | Small, independent, removes confusion now | S, about 1 week |
| 2. App Data | FL-01 tables, query compiler, policy, provenance columns, kv import | The foundation; doing Actions or Jobs on kv would be rework | XL, 4 to 6 weeks |
| 3. Actions | FL-06 Actions, generated search/get/summary tools, audit, grants | Business rules before automation uses them | L, about 3 weeks |
| 4. Jobs | FL-05 schedules, delays, guards, cancel, suppression; Gmail automations save into tables through Actions | Uses tables and Actions as steps | L, about 3 weeks |
| 5. Import | FL-04 Gmail backfill with dry run | Needs provenance tables and the run engine | M, about 2 weeks |
| 6. Files | FL-07 App Files | Lowest priority, needs tables | M, about 1.5 weeks |

AXCRM can migrate in step with phases 2 to 5 on the Integration Lab first, then production, with
live sending staying off until a separate approval.

---

## Consolidated backlog

| ID | Type | Title | Issue | Priority | Size |
|---|---|---|---|---|---|
| B-1 | Bug | `whoami` omits Gmail connection status | FL-02 | P1 | S |
| B-2 | Bug | Connected apps tab model omits Gmail | FL-02 | P2 | S |
| B-3 | Bug | Browser SDK can write `gmail:` keys and copy Gmail-derived data into MCP-visible keys | FL-03 | P0 | S |
| B-4 | Bug | Automation saves that hit the 1,000-key cap fail silently; auto-pause after 10 dead runs sends no message | FL-01, FL-05 | P1 | S |
| B-5 | Bug (minor) | `save.merge`/`append` is read-then-write, not atomic; two mailboxes writing the same record can lose an update (`src/automations.ts:348-370`) | FL-05 | P3 | S |
| E-1 | Enhancement | App Data: declared tables in D1 shards, query compiler, policy, provenance | FL-01 | P0 | XL |
| E-2 | Enhancement | App Actions with transitions, atomic batches, audit; generated read tools | FL-06 | P1 | L |
| E-3 | Enhancement | Access grants for authorized cross-agent exceptions | FL-06 | P2 | S |
| E-4 | Enhancement | Jobs: schedule, after, record triggers, guards, cancel_on, reschedule | FL-05 | P1 | L |
| E-5 | Enhancement | Suppression list and opt-out detection, checked before every send | FL-05 | P1 | S |
| E-6 | Enhancement | Gmail import (backfill) with dry run, progress, resume, dedupe, no outbound | FL-04 | P1 | M |
| E-7 | Enhancement | `get_app_status` manager tool on app MCP (grant, approval, health, import progress) | FL-02 | P2 | S |
| E-8 | Enhancement | Owner opt-in for structured Gmail-derived fields in MCP (after C-1) | FL-03 | P1 | M |
| E-9 | Enhancement | App Files on R2 with protected downloads and retention | FL-07 | P2 | M |
| E-10 | Enhancement | Audit browser data writes and MCP reads of sensitive tables | Security | P2 | S |
| D-1 | Docs | Guide: Gmail automations start from "now"; no history; MCP can't write `gmail:` records either | FL-03, FL-04 | P1 | S |
| D-2 | Docs | `src/index.ts:261` and the Dec 3 spec say "staging only", while production cron and config exist | FL-02 | P2 | S |
| D-3 | Docs | Document `whoami` fields and how an agent checks Gmail health | FL-02 | P2 | S |
| D-4 | Docs | Privacy page promise vs actual enforcement (state the residual risk of app code copying values) | FL-03 | P1 | S |
| D-5 | Docs | Guide: kv limits (1,000 keys) as a reason to use tables, once E-1 ships | FL-01 | P2 | S |
| C-1 | Compliance | Legal review: exposing structured Gmail-derived fields to user-chosen AI clients under Limited Use | FL-03 | P0 | |
| C-2 | Compliance | Read the Workspace AI Tools Addendum in full; confirm retention limits and channel requirements before Feb 1, 2027 | FL-03 | P0 | |
| C-3 | Compliance | Confirm joinax.com Admin console API controls and agent controls | FL-03, FL-04 | P1 | |
| C-4 | Compliance | Outbound follow-up obligations (opt-out wording, sending identity) for automated leasing emails | FL-05 | P1 | |
| C-5 | Compliance | Retention of imported 90-day history and deletion on disconnect | FL-04 | P1 | |

---

## Backlog status (Dec 23, 2026)

Built and merged: B-1 to B-4 and D-1, D-3 (the Dec 6 fixes); E-1 Tables (#86); E-2 and E-3 Actions
and grants (#87); E-4 and E-5 Scheduled jobs and the opt-out list (#88); E-6 Gmail import (#90); E-9
App Files (#91). In the cleanup PR (test plan `docs/test-plans/2026-12-23-status-and-activity.md`):

- **B-5:** `merge` and `append` saves go through `kvUpdate` (`src/kv.ts`), a compare-and-swap on the
  stored text retried up to 5 times, so a concurrent save is redone on the latest version, never lost.
- **E-7:** `get_app_status` on each app's address for AI tools (`src/appstatus.ts`), for owners and
  editors only: features, automations (mode, paused, dead runs in a row, last day's runs), the owner's
  mailboxes the app uses (address shown to the owner only), a count of members' mailboxes, imports,
  jobs and file storage. Counts, codes and times only.
- **E-10:** browser writes to shared kv add `app_kv_set` / `app_kv_delete` Activity rows; AI reads
  (search, get and named queries, not counts) of tables marked `"audit_reads": true` or holding
  `source: "gmail"` columns add `ai_read` rows with the tool, row count and up to 20 ids. All three
  are high-volume actions, kept a year, and the app's Activity list fetches them apart (at most a quarter of the list) so a busy app can't push other changes out. A delete of a missing key logs nothing, and rows a named query includes from a sensitive table are logged as reads of that table. Table writes were already in each row's history.
- **D-2:** the cron comment in `src/index.ts` and the Dec 3 spec now say the cron runs on staging and
  production.

Still open: E-8 (waits on C-1) and the compliance items C-1 to C-5.

---

## Not verified in this investigation

- Whether `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` are set on the production Worker, and the
  production state of the `gmail` and `gmail_live_send` flags (no admin or Cloudflare read was
  made). The Integration Lab's probe running on `formelab.app` implies Gmail works in production,
  but its run records weren't read.
- The Integration Lab's run history and the `gmail:axcrm-probe:` record (MCP refuses them by design;
  the app page would show them).
- Current Cloudflare limits (D1 database count per account, size per database, queries per
  invocation, Workers request body size) and Google policy wording: carried from the Dec 3 specs or
  general knowledge, not re-fetched today.
- The OAuth provider's default access and refresh token lifetimes for app MCP tokens.
- Sender domains and formats used by Zillow, MLS feeds, YGL and Apartments.com lead emails.
- Legal conclusions in FL-03 and FL-05 (C-1 to C-5).
