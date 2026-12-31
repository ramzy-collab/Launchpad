# Staging

A copy of Formelab for testing, with its own Worker, domains, database, files bucket, OAuth store and rate-limit counters. Nothing is shared with production: a test account, app or saved key made here never reaches formelab.ai. The browser test plans in `docs/test-plans/` are run here.

| | Production | Staging |
|---|---|---|
| Site, sign-in, MCP connector | `formelab.ai` | `formelab-staging.com` |
| Web app | `app.formelab.ai` | `app.formelab-staging.com` |
| Admin panel | `admin.formelab.ai` | `admin.formelab-staging.com` |
| Apps | `<label>.formelab.app` | `<label>.formelab-staging.app` |
| Worker | `formelab` | `formelab-staging` |
| D1 | `launchpad` | `launchpad-staging` |
| Tables (App Data) D1 shard | not created yet | `formelab-staging-appdata-0` |
| R2 | `launchpad-sites` | `launchpad-staging-sites` |
| R2, App Files | not created yet | `formelab-appfiles-staging` |
| OAuth KV | `formelab-oauth-kv` | `formelab-staging-oauth-kv` |
| Rate-limit namespaces | 1001 to 1005 | 2001 to 2005 |
| `ENVIRONMENT` | `production` | `staging` (never `dev`, so the `DEV_USER` bypass stays off) |

The settings are `[env.staging]` in `wrangler.toml`.

## Deploying

```bash
npm run db:migrate:remote -- --env staging
npx wrangler deploy --env staging
```

Deploy the branch you want to test. Run migrations first when the branch adds any.

## How staging is set up (Nov 28, 2026)

Everything below is done. It's here so it can be checked or rebuilt.

- **Domains:** zones `formelab-staging.com` and `formelab-staging.app`, each with proxied `AAAA @ 100::` and `AAAA * 100::` records.
- **Storage and Worker:** D1, R2 and KV created, migrations 0001 to 0031 applied (0032 to 0040 since), Worker deployed with its four routes.
- **Secrets** (Workers & Pages, `formelab-staging`, Settings, Variables and Secrets): `SECRETS_KEK` (its own, generated for staging), `OWNER_EMAIL`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set to `unused-in-staging` (staging doesn't use Cloudflare Access), plus the ones below. When pasting a value, check there's no space before or after it: a stray space breaks sign-in.
- **Sign-in (WorkOS Staging environment):** Email + Magic Auth, Email + Password and Google OAuth on. Redirects `https://formelab-staging.com/auth/callback` (default) and `https://admin.formelab-staging.com/auth/callback`, password reset `https://formelab-staging.com/reset-password`, initiate login `https://formelab-staging.com/auth/login`. Secrets `WORKOS_CLIENT_ID` and `WORKOS_API_KEY`. Production uses the WorkOS Production environment.
- **Sending email:** Email Service, Email Sending, `formelab-staging.com` onboarded. The sender is `hello@formelab-staging.com` in `wrangler.toml`. Sign-in codes come from WorkOS. The daily limit is 200 emails, shown on its Overview page.
- **Test inboxes:** Email Routing on `formelab-staging.com` with a catch-all rule that sends every address to the owner's inbox. Any `…@formelab-staging.com` address works as a test account without making a mailbox.
- **Google Sheets:** a separate web client in the Formelab Google Cloud project, with redirect URI `https://app.formelab-staging.com/services/google-sheets/callback`. Secrets `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The project's app is published, so testers don't need to be test users, but Google shows "Google hasn't verified this app" for the spreadsheets scope.
- **Features** (admin panel, Features): `connected_apps`, `responses`, `app_mcp`, `supabase_identity`, `app_builder`, `notifications`, `gmail`, `app_tables` and `app_files` on for admins.
- **Tables and App Files (Dec 23, 2026):** D1 `formelab-staging-appdata-0` bound as `APPDATA_0` (Formelab makes its tables itself, no migrations) and R2 `formelab-appfiles-staging` bound as `FILES`. Migration `0037` applied, `main` deployed. A check app, `claude-smoke/files-check`, was published to confirm tables with a file column publish; it holds no data and can be deleted.
- **Supabase:** the Supabase plan uses the test project `formelab-oidc-test`. Delete it when testing is done.

## Test accounts

`OWNER_EMAIL` is the staging admin and the **Owner** in every plan. These active accounts were invited from the admin panel (Waitlist, **Invite someone**). An invited account is created the first time it signs in, and until then it can't be made an editor (`needs_account`). Sign each one in once before running a plan that makes it an editor or shares an app with it:

| Address | Used as |
|---|---|
| `owner2@formelab-staging.com` | Owner 2 (deleting people who use apps) |
| `other@formelab-staging.com` | Other owner. Keep `app_mcp` and `supabase_identity` off for it |
| `admin@formelab-staging.com` | Admin (app members and roles) |
| `editor@formelab-staging.com` | Editor |
| `rep-a2@formelab-staging.com` | Rep A. Use this one: WorkOS stopped delivering codes to `rep-a@` after a bounce on Nov 27, before the catch-all existed |
| `rep-b@formelab-staging.com` | Rep B |
| `boss@formelab-staging.com` | Boss (app members and roles) |
| `rep@formelab-staging.com` | Rep (app members and roles) |
| `member@formelab-staging.com` | Member |

Two kinds of account are left for the plans themselves:

- **Waiting** (`waiting@`): joins the waitlist on the home page and signs in once, and is never let in or invited.
- **People who have never used Formelab** (`friend@`, `added@`, `stranger@`, `newcomer@`, `ada@`, `bo@`, `cy@`, `boss-ai@`): never invited or signed in beforehand, since those cases test someone Formelab hasn't seen. Use fresh addresses if a plan is run again.

The app address plan also needs outside test accounts: one Claude, and one ChatGPT with custom connectors on.

## Running the test plans

Hand them to Claude Cowork one at a time, each against staging. Give it the plan's admin page (`https://admin.formelab-staging.com/test-plans/<file name>`), the addresses above for the plan's Accounts table, and a reminder that it tests on staging only and can read every `@formelab-staging.com` address in the owner's inbox.

1. [Access rules over outside data](/test-plans/2026-11-24-access-rules-outside-data)
2. [App members and roles](/test-plans/2026-11-24-app-members-roles)
3. [Signing in to an app](/test-plans/2026-11-24-app-sign-in)
4. [Deleting people who use apps](/test-plans/2026-11-24-app-user-deletion)
5. [Each app's address for AI tools](/test-plans/2026-11-25-app-ai-address)
6. [Use with your AI](/test-plans/2026-11-25-use-with-your-ai)
7. [Supabase person by person](/test-plans/2026-11-27-supabase-identity)
8. [Privacy page](/test-plans/2026-11-28-privacy-page)
9. [Features page with one Save button](/test-plans/2026-11-28-features-one-save)

The AXCRM platform plans (Dec 2026). Run Tables first: the rest build on it.

10. [Tables (App Data)](/test-plans/2026-12-06-app-data-tables)
11. [App Files](/test-plans/2026-12-19-app-files)
12. [App Actions](/test-plans/2026-12-06-app-actions)
13. [Scheduled jobs](/test-plans/2026-12-06-scheduled-jobs)
14. [Gmail status and safeguards](/test-plans/2026-12-06-gmail-status-and-safeguards)
15. [Gmail for each person's mailbox](/test-plans/2026-12-06-gmail-member-mailboxes)
16. [Gmail import](/test-plans/2026-12-06-gmail-import)
17. [Gmail Reply-To and labels](/test-plans/2026-12-31-gmail-reply-to-and-labels)

The Gmail plans need a joinax.com test mailbox connected on staging, and the fixtures in `docs/test-plans/fixtures/` for their test apps. `gmail_live_send` is off on staging, so every outbound email stays a dry run. Leave it off unless a plan case says to turn it on for a staging test address.

Several plans in one day can get close to the 200-email limit.

Results go in the admin panel's **Test plans** page on production (Import results), since that's where the plans live.
