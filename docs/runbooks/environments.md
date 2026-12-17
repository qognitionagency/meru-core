# Runbook — the two environments: dev and production

**Reader:** the operator, or an engineer acting for them, who has to ship a change, run a migration, reload packs, roll
back, or answer "what is actually running where". Written to be used at 3am: exact commands, what you should see, what to
do when you do not.
**Verified:** 2026-11-17 (Jonas), with `render services -o json`, `render deploys list <id> -o json`,
`neon projects list`, `neon branches list`, `git ls-remote`, `gh api`, and read-only SQL against both databases. Anything I
could not read is marked `[UNVERIFIED: ...]` or `[NEEDS DATA: ...]`. Nothing here was changed to make it true.
**Other runbooks this one leans on, and does not replace:** [`render-deploy.md`](render-deploy.md) (first-deploy history,
encryption-key ruling, verification greps), [`provision-a-database.md`](provision-a-database.md) (roles, the `-pooler` trap),
[`first-customer-readiness.md`](first-customer-readiness.md), [`email-delivery.md`](email-delivery.md).

> **No production change is made by reading this file.** Every command below that writes says which environment it writes to.
> Production writes need an explicit confirmation naming the environment, what changes, and the rollback.

---

## 1. The two environments, as they are

| | **dev** | **production** |
|---|---|---|
| Git branch (both repos) | `staging` | `main` |
| Branch tip today | `meru-core` `1630214`, `meru-core-fe` `a0eba45` | the same commits (`main` = `staging` = `wave0/back-online`) |
| Render workspace / region / plan | "My Workspace" / `ohio` / **`free`**, 1 instance each | same |
| API service | `meru-core-api-dev` (`srv-dbu79sh42hec73bpfirg`) `https://meru-core-api-dev.onrender.com` | `meru-core-api` (`srv-dbu7d6tckfvc73batlsg`) `https://meru-core-api.onrender.com` |
| Operator dashboard | `meru-dashboard-dev` (`srv-dbu7a0h42hec73bpftm0`) `https://meru-dashboard-dev.onrender.com` | `meru-dashboard` (`srv-dbu7d9u8bjmc73ahrh2g`) `https://meru-dashboard.onrender.com` |
| ImmiStack | `immistack-dev` (`srv-dbu7a1142hec73bpfur0`) `https://immistack-dev.onrender.com` | `immistack` (`srv-dbu7dadckfvc73batug0`) `https://immistack.onrender.com` |
| GovernanceX | `governancex-dev` (`srv-dbu7a1jm8hqs73eb4pvg`) `https://governancex-dev.onrender.com` | `governancex` (`srv-dbu7db5ckfvc73batvp0`) `https://governancex.onrender.com` |
| **Auto-deploy** | **on** (`autoDeploy: yes`, trigger `commit`) | **off** (`autoDeploy: no`, trigger `off`) |
| Last deploy seen | all four `live`; API `1630214`, frontends `a0eba45` | all four `live`; same commits; **each service has exactly one deploy** (see section 8) |
| Database | Neon project `meru-dev` (`divine-mud-63739668`, `aws-us-east-2`, Postgres 18), branch `main`, endpoint `ep-calm-dew-bd0oeiv2` | Neon endpoint `ep-small-darkness-aeyx0p5j`, `us-east-2`, database `neondb`, Postgres **18.7** (measured). **Its Neon project is not in the Neon org the CLI is signed into** (section 8) |
| Migrations applied | **56** (last `1757900000000`, applied 2026-12-17, section 5; measured) | 52 (last `1757500000000`) `[UNVERIFIED: not re-read after 2026-11-17]` |
| Data | synthetic: tenants `demo`, `xt-alpha-19305`, `xt-bravo-2311`; 6 users; `watchlist_entries` **0** | real accounts: 4 tenants, 7 users; `watchlist_entries` 31,773 (stale, section 5) |
| Config packs stored | 10; **measured 2026-12-17:** immigration `2.13.0`, au `2.11.0`, ca/uk/nz `2.7.0`, grc and four GRC overlays `2.1.0` (= the files at `ba5225d`) | 10, immigration `2.10.0` as of 2026-11-17 `[UNVERIFIED: not re-read; the loader is skipped, so production holds the old rows until a reload]` |
| Health today | 200, `database: up`, capabilities 1 live / 0 degraded / 13 unconfigured | 200, `database: up`, capabilities 3 live / 0 degraded / 11 unconfigured |

Build and start (both environments): `corepack enable && pnpm install --frozen-lockfile --prod=false && pnpm run build`,
then `node dist/src/main`; API health check path `/api/v1/health`. Frontends: same install, `pnpm build`, `pnpm start`, with the
service's root directory set to the app folder.

**Facts about the dev/production split that matter:**

- **Dev's data was built as a structure-only copy of production** and has its own `meru_app` password, so a dev credential does
  not open production. Production's and dev's owner URLs are different strings; check the host before you run anything (section 6).
- **The default `.env` in `meru-core` is the PRODUCTION owner URL.** `npm run migration:run`, `scripts/seed-demo.js` and the
  TypeORM CLI all call `dotenv.config()`, which does not override a variable that is already set. Running them with no override
  targets production. Section 6 and section 7 show the override.
- **`APP_URL` is a per-environment deploy prerequisite (added 2026-12-17).** Every emailed link is built from it and from
  nothing else: `MailService` has no fallback host (the old `https://app.immistack.com` default sent dev invite and reset
  links to production). Dev: the dev ImmiStack origin (`https://immistack-dev.onrender.com` per the table above).
  Production: the production ImmiStack origin, or whichever domain the operator settles on. Unset or not an absolute
  http(s) URL means no link and no mail, and `inviteUrl: null` with `inviteUrlErrorCode: INVITE_LINK_UNAVAILABLE` to
  operators. **It is not declared in `render.yaml`**, so a blueprint sync does not set it; set it by hand on each API
  service. `[UNVERIFIED: whether it is set on `meru-core-api-dev` or `meru-core-api`; the render CLI v2.19.0 cannot list
  environment values and I did not read the dashboard.]` Code: `src/core/mail/mail.service.ts`, spec `src/core/mail/mail-app-url.spec.ts`.
- **Two things in the repo do not match what is running.** `render.yaml` asks for `plan: starter` and defines two cron services
  (`meru-core-tick-fast`, `meru-core-tick-daily`); the live services are all `free` and **no cron service exists** (`render services`
  lists eight web services and nothing else). The services were created by hand or API (`trigger: manual` / `api`), not from the
  Blueprint. So `render.yaml` is the intended state, not the observed one. `[UNVERIFIED: whether `render.yaml` should be re-synced or rewritten for the free plan; a decision, not mine]`

---

## 2. Promotion flow

```
work branch  ->  PR into staging  ->  CI  ->  Owen  ->  merge  ->  dev deploys itself  ->  smoke on dev
             ->  fast-forward main  ->  YOU deploy production by hand  ->  smoke on production
```

1. **Work on a branch** in the repo you are changing (`meru-core` or `meru-core-fe`; never from the workspace root, which has no git).
2. **Open a PR into `staging`.** CI (`.github/workflows/ci.yml`, "Build, ESM check, tests") runs on every pull request. It
   also runs on pushes to `main` and `wave0/**`. Nothing merges without Owen (`quality`). `[UNVERIFIED: branch protection on
   `staging` and `main`; not readable without admin on the repo]`
3. **Migrations go first, even on dev.** A push to `staging` deploys dev **immediately**. Code that expects a column the dev
   database lacks fails on every request (this is the 2026-09-07 `42703` outage, repeated on a smaller stage). So: if the PR
   contains a migration, **run it on dev (section 6) before you merge**, then merge.
4. **Dev deploys.** Watch it, do not trust it: `render deploys list srv-dbu79sh42hec73bpfirg -o json --confirm`, wait for
   `live`, then:
   ```bash
   API=https://meru-core-api-dev.onrender.com
   curl -sS $API/api/v1/health | grep -o '"database":"[a-z]*"'                # expect "database":"up". HTTP 200 comes back even when it is "down"
   render logs --resources srv-dbu79sh42hec73bpfirg --limit 200 --text 'successfully started' -o text --confirm   # expect a fresh 'Nest application successfully started' line; absent after the route table = DI fault
   ```
   Then `render-deploy.md` section 8 (the greps and the path count), then the cross-tenant proof against dev:
   `BASE_URL=$API SWEEP_EMAIL=... SWEEP_PASSWORD=... bash scripts/smoke/cross-tenant.sh` (operator credentials of **dev**; expect
   `10 passed, 0 failed`). The sweep (`npm run smoke:sweep`) passes on well-formed 503s and cannot see a wrong answer: read bodies.
   **A sleeping dev service takes about a minute to answer the first request (62 s measured today); that is not a failure.**
5. **Promote.** Only after dev is green and, if there is a migration, after the production migration (section 6) has run:
   ```bash
   cd ~/dev/meru/meru-core        # or meru-core-fe
   git fetch origin
   git switch main && git merge --ff-only origin/staging && git push origin main     # moves the branch; deploys NOTHING (auto-deploy is off)
   ```
   If `--ff-only` refuses, someone committed to `main` directly. Stop and find out who; do not force.
6. **Deploy production by hand, naming the commit** (never "latest"):
   ```bash
   SHA=$(git rev-parse origin/main)
   render deploys create srv-dbu7d6tckfvc73batlsg --commit "$SHA" --wait          # API; non-zero exit if the deploy fails
   ```
   For a frontend change repeat with the service id from the table. **Order when both change:** frontend first if the backend
   change breaks the old frontend (e.g. a newly required request field), backend first if the new frontend calls a new route.
   `NEXT_PUBLIC_*` values are baked at build time, so changing one needs a **new deploy**, not a restart.
7. **Verify production the same way as step 4,** against `https://meru-core-api.onrender.com`. A deploy that exited 0 is not
   evidence; the health body and the boot line are.

**Release is a separate decision from deploy.** A change that alters what users see or can do (a new signup path, a gate that
starts refusing writes) goes behind a flag where one exists, or is announced before step 6. `render-deploy.md` section 4 and the
DEF-1 note in the workspace `CLAUDE.md` section 16 are the worked examples.

---

## 3. Where each environment's secrets live

| What | Dev | Production |
|---|---|---|
| Runtime secrets (`JWT_SECRET`, `CRON_SECRET`, the two encryption keys, `DATABASE_APP_URL`, storage and mail keys) | Render environment variables on `meru-core-api-dev` / an env group `[UNVERIFIED: group name and membership; the render CLI v2.19.0 has no command that lists environment variables, and I did not read the dashboard]` | Render environment variables on `meru-core-api` / env group `meru-secrets` per `render.yaml` `[UNVERIFIED: same]` |
| Private local copies | `meru-core/.env.render-dev` (mode 600; holds `JWT_SECRET`, `CRON_SECRET`, `DOCUMENT_ENCRYPTION_KEY`, `CREDENTIALS_ENCRYPTION_KEY`, `DATABASE_APP_URL`, `DEMO_PASSWORD`) | `meru-core/.env.render-prod` (mode 600; the same five plus the `AWS_*` object-storage values) |
| Owner database URL (migrations only) | `meru-core/.env.staging` (mode 600, `DATABASE_URL` and `DATABASE_APP_URL`) | `meru-core/.env` (**mode 644**, `DATABASE_URL` and `DATABASE_APP_URL`; this is the file `dotenv` loads by default) |
| Neon console | org "Qognition" (`org-weathered-dream-47298181`): contains `meru-dev` | `[NEEDS DATA: which Neon account owns production's project]` |
| Render | workspace "My Workspace"; the CLI is signed in on this machine | same |

**Those files exist; their contents are never printed, copied into a document, or committed.** `git check-ignore` them before
you stage anything. **Recommendation:** move all of it into a password manager the operator controls, keep only the owner URL
needed for the task on the machine at the time, and delete `.env.backup-preneon` (an older copy of the environment, mode 644). `.env` should at least be
`chmod 600` today. Two hygiene findings from this pass are in `~/qognition-ops/clients/meru/deliverables/adr-0028-dev-checks.md` F4.

**Rules that apply to both:** one `CRON_SECRET` per environment; never reuse a value across dev and production; the
encryption-key custody ruling and "do not claim encryption at rest" are in `render-deploy.md` sections 1 and 4. Never put a
`VERCEL*` variable into a Render service (it flips the pool and retry code onto the serverless branch).

---

## 4. What the free plan means, for you

Source for the plan limits: `render-deploy.md` section 0b (Render docs read 2026-11-17). `[UNVERIFIED: re-read render.com/docs/free before relying on a figure; they change]`.
Observed today: both API services answered their first request in about **62 seconds** (asleep) and the second in under a second.

- **Services sleep when idle** (after about 15 minutes with no inbound request) and take about a minute to wake. First user
  of the morning waits a minute. A monitor that pings every few minutes keeps a service awake, and see the hours limit below.
- **750 free instance hours per workspace per month, shared by every free service.** One service awake 24/7 uses about 744 of
  them. **Two always-on API services, dev and production, cannot both be kept awake on the free plan;** nothing may keep all
  eight awake.
- **There are no cron services.** Render does not offer a free plan for them, and none exists. **Nothing calls `/jobs/tick`.**
  `INTERNAL_SCHEDULER` is `off` on **both** API services (verified from each service's boot log, 2026-11-17: `INTERNAL_SCHEDULER is off - processor loop disabled`), so there is no in-process scheduler either, and `SKIP_CONFIG_PACK_LOADER=true` is in force on both (`Config pack loader skipped`); neither log shows `Serverless runtime` or `pooler`.
  Last recorded run in production's `job_runs`: **2026-09-23**.
- No shell or SSH, no persistent disk, no scaling past one instance; Render says free services are not for production use.
  `render logs` and the dashboard are the only live window.
- Free Neon branches keep **6 hours** of history (`history_retention_seconds: 21600` on `meru-dev`), so point-in-time restore on
  dev reaches back six hours only. `[UNVERIFIED: the same for production's project, which this CLI cannot see]`

### The jobs that therefore do not run (all 17, from `src/jobs/job-catalogue.ts`)

`/jobs/tick?scope=fast` carries the nine jobs due every 1 to 60 minutes; `scope=daily` carries the eight daily ones.

| Job | Wants to run | What stops happening (from the job's name and the comments beside it in the code) |
|---|---|---|
| `queue-drain` | every 1 min | queued background work is never processed |
| `scheduled-jobs` | 1 min | jobs scheduled for a future time never start |
| `recurring-tasks` | 1 min | recurring tasks are not created |
| `scheduled-notifications` | 1 min | scheduled notifications are never released |
| `notification-dispatch` | 1 min | **notification rows are written and never sent** (the code comment says this in as many words) |
| `sla-watchdog` | 5 min | SLA breaches are not detected or escalated |
| `alert-rules` | 15 min | pack alert rules (overdue payment, expiring document) never fire |
| `messaging-sequences` | 60 min | email and message sequences never advance |
| `scheduled-reports` | 60 min | scheduled reports are not produced |
| `daily-billing` | daily | subscription invoicing does not run |
| `regulatory-radar` | daily | no regulatory-change crawl |
| `audit-archive` | daily | per-tenant audit retention sweep does not run |
| `audit-reconcile` | daily | strict-change audit requests left without an outcome are not closed |
| `watchlist-ingest` | daily | **sanctions lists are not refreshed.** Production's newest entries are OFAC 2026-09-23, UN and EU 2026-09-22, UK 2026-09-10 |
| `rescreening` | daily (after ingest) | existing records are not re-screened against new list entries |
| `digest-emails` | daily | no digest emails |
| `auth-attempts-prune` | daily | `auth_attempts` is never pruned (it grows) |

**Two of those are safety-relevant, not just convenience:** the stale sanctions lists, and the audit jobs. `[UNVERIFIED: whether the
screening response tells the user how old the list is]`; do not describe production screening as current.

### What an external scheduler needs

1. A caller that sends `POST https://<api>/api/v1/jobs/tick?scope=fast` and `?scope=daily` with `Authorization: Bearer <that
   environment's CRON_SECRET>` (the guard fails closed when the secret is unset; GET works too). One secret per environment.
2. A request timeout of **at least 120 seconds**: the first call after a sleep takes about a minute before any job runs. The
   dispatcher stops after 45 s and reports the remainder as `deferred`, so a call that returns 200 may still have `deferred` jobs.
3. A **failure signal**: treat a non-200, **and a 200 whose body has `failed` entries or `deferred` the same job on three
   consecutive runs**, as a failure. `GET /api/v1/jobs/status` with a `platform_admin` token (not the cron secret) shows `lastError` per job.
4. Cadence: `scope=fast` every minute is what the code was designed for; every 5 minutes works because the tick is
   cadence-aware and idempotent, at the cost of a five-minute notification delay. `scope=daily` once a day.
5. **It cannot be free for production:** a pinger that calls every five minutes keeps the API awake (about 744 of the 750
   shared hours). Realistic choices: pay for the API service, or accept daily-only ticks on the free plan (wakes the service
   once a day; the minute-level jobs still do not run). `[NEEDS DATA: operator's plan choice and the current Render price]`
6. **[Superseded 2026-12-17: `cron.yml` no longer has a schedule; the Render crons are the single driver. See `render-deploy.md` section 9b.
   Also, "the host answers 402" below is not true today: see `vercel-vs-render-production.md`. Original text kept as written on 2026-11-17.]**
   **What already exists:** `.github/workflows/cron.yml` ("Scheduled jobs") calls `meru-core.vercel.app` every 5 minutes with a
   `CRON_SECRET` repository secret. It is **dead twice over**: the host answers 402, and GitHub has set the workflow to
   `disabled_inactivity` (`gh api repos/qognitionagency/meru-core/actions/workflows`). It could be re-pointed at Render (the
   repo is public, so runs are free) with the URL and secret taken from a per-environment GitHub environment. That is a code
   change for Luke and Owen; it is not done here.
7. Do **not** set `INTERNAL_SCHEDULER=on` as a substitute: it only runs while the instance is awake, and the `@Cron`
   handlers run with no tenant bound (`render.yaml` comment). Any value other than `on`/`off` refuses to boot.

---

## 5. Migrations, per environment

**Rules.** Read the `down()` before the `up()`. Rehearse on dev first. A migration is applied by TypeORM in one transaction;
a failed run applied nothing. Check the pending list against the files before you run: a migration on disk but missing from
`ALL_MIGRATIONS` (`src/config/migrations.ts`) has happened **four** times and is silently never run. `npm run migration:run`
needs the **owner** URL (`DATABASE_URL`), never `DATABASE_APP_URL`, never a `-pooler` host.

> **Never run a migration from, or into, an empty database.** `MigrateService`'s empty-database path
> (`POST /jobs/migrate/:target`, `src/jobs/migrate.service.ts`) does not run the migration chain; it builds tables from the
> entities, replays seven RLS migrations, and **records all 52 as applied**. Every non-RLS migration (triggers, functions) is then
> marked done without ever running. **That is why neither dev nor production has the audit-log append-only trigger** while their
> `migrations` table says it was applied (`~/qognition-ops/clients/meru/deliverables/adr-0028-dev-checks.md` F1). If a database is empty, stop and ask; the supported path is a restore from a dump (section 8).

**Dated fact, 2026-12-17: `1757600000000-AddTenantConfigPinUnique` was run on dev only** (a unique index on
`tenant_config_pins ("tenantId", "configPackId")`; `up()` refuses to run over duplicates, `down()` is
`DROP INDEX IF EXISTS "UQ_tenant_config_pins_tenant_pack"`). Before: 52 applied, this the only pending one. After:
`migrations` holds 53 rows, latest `1757600000000`, and `pg_indexes` lists `UQ_tenant_config_pins_tenant_pack` as a unique
btree on `("tenantId","configPackId")`; `tenant_config_pins` held 1 row. **Not run on production**, which stays at 52. It
must run there **before** the code that relies on it is deployed, with the production steps below.
**Two traps hit doing it:** the dev **owner** URL is in `.env.staging` (`DATABASE_URL`), **not** in `.env.render-dev`,
which holds no `DATABASE_URL`; and `npm run migration:run` and the TypeORM CLI call `dotenv.config()`, which loads
`meru-core/.env` (production) from the working directory. Running the CLI from an empty directory (`node
node_modules/typeorm/cli.js migration:run -d <abs path>/dist/src/config/data-source.js`) with `DATABASE_URL` exported
loads no `.env` at all. The host label was printed and matched `ep-calm-dew-bd0oeiv2` before anything ran.

**Dated fact, 2026-12-17 (UTC; 2026-12-18 IST): `1757700000000-ExpandLeadIntakeReferredBy` (ADR 0028 D8a, release C1)
was rehearsed forward, back, forward on dev only, before its code was pushed.** Target proven first: host label
`ep-calm-dew-bd0oeiv2`, direct, not a pooler, not `ep-small-darkness`; owner and `meru_app` URLs both from `.env.staging`,
the CLI run from an empty directory so `meru-core/.env` (production) was never loaded. **Restore point:** Neon branch
`pre-m4-rehearsal-20261218` (`br-proud-thunder-bdd0di6g`) of `meru-dev` `main`, created 2026-12-17T19:00:59Z with
`neon branches create --project-id divine-mud-63739668 --parent main --no-compute --no-secrets` (no compute, so it costs
no hours; it is a copy-on-write snapshot, not deleted, `[UNVERIFIED: free-plan branch limit and history window]`).
Measured: 53 applied and this the only pending one; both tables empty, `tenant_isolation` policy and ENABLE+FORCE RLS on
both, no triggers, no functions matching `%referred_by%` in schema `app`. Because both tables were empty, **four marked
rows** (`M4-REHEARSAL-DELETE-ME`, tenant `demo`: two keys, one with a NULL `defaultPartner`, and two submissions, one
with a NULL `partner`) were inserted as the owner **before** the first forward run, to exercise the backfill.
- **Forward:** both new columns, two `BEFORE INSERT OR UPDATE` triggers (enabled) and two `invoker` functions exist;
  `old IS DISTINCT FROM new` counts 0 on both tables; the old value was copied and the NULL stayed NULL.
- **Trigger behaviour, as `meru_app` (no `BYPASSRLS`) with `app.current_tenant_id` bound to `demo`:** an insert writing
  only the old column filled the new one, and the reverse; an update of either side moved the other; clearing the old
  side to NULL cleared the new; one update setting the two to different values left both at the NEW value (as the ADR
  records); an update of an unrelated column left the pair alone; a different dev tenant saw none of the test rows.
  24 checks in that run, 0 failed. This is the first time the trigger ran on a real Postgres.
- **`down()` (`migration:revert`, this migration only):** the schema snapshot (columns, triggers, functions, policies,
  RLS flags, `migrations`) was identical (JSON string comparison) to the one taken before the forward run, and the md5 of every `id:old-value`
  in both old columns was unchanged.
- **Forward again:** same structure as the first forward run, zero differences, backfill repeated. `migrations` holds
  **54** rows, latest `1757700000000`.
- **Removed:** every row I inserted, deleted as `meru_app` (3 keys and 2 submissions from the trigger tests, 2 keys and
  2 submissions seeded), then counted: 0 and 0, as before. Nothing else on dev was changed. Dev `/api/v1/health` 200
  `"database":"up"`, `/api/v1/health/ready` 200 afterwards.
- **Not rehearsed:** an old-code writer and a new-code writer in flight together `[UNVERIFIED]`, production, and the
  empty-database replay by `MigrateService` `[UNVERIFIED]`. Production stays at 52 migrations
  `[UNVERIFIED: not re-read]`; run this one there with the production steps above, after a fresh dump.

**Dated fact, 2026-12-17 (UTC; 2026-12-18 IST): `1757800000000-AddFirmSetup` (ADR 0035 slice 1, M6) was rehearsed forward,
back, forward on dev only, before its code was pushed.** Luke had rehearsed it only on a throwaway local Postgres; this is
its first run on Neon. Target proven first: both the owner and the `meru_app` URL read `ep-calm-dew-bd0oeiv2`, direct,
not a pooler, not `ep-small-darkness`; from `.env.staging`, CLI run from an empty directory so `meru-core/.env`
(production) was never loaded. **Restore point:** Neon branch `pre-m6-rehearsal-20261218` (`br-little-hat-bdhde2wn`),
created 2026-12-17T20:02:44Z from `meru-dev` `main` with `--no-compute --no-secrets`; not deleted (the M4 branch
`pre-m4-rehearsal-20261218` also still exists; `[UNVERIFIED: free-plan branch limit]`).
- **Before (measured):** 54 applied, this the only pending one; none of the four tables, no function
  `app.tenant_bank_accounts_immutable`; 70 public tables, 69 with ENABLE and FORCE RLS; `tenants` 15 columns, **8 rows**
  (1 active, 7 trial), **0 carrying the legacy `settings.branding.onboardingComplete` flag, 2 carrying a branding
  timezone**; md5 of every `tenants` row recorded.
- **Forward:** 55 applied. All four tables (`tenant_profiles`, `tenant_onboarding`, `tenant_bank_accounts`, `import_runs`)
  have ENABLE and FORCE RLS and a `tenant_isolation` policy FOR ALL with USING and WITH CHECK on `"tenantId"`; `meru_app`
  holds SELECT, INSERT, UPDATE and neither DELETE nor TRUNCATE on each (`has_table_privilege`); the BEFORE UPDATE trigger
  and its function exist; the two partial unique indexes exist. Public tables 74, forced 73. **Backfill:**
  `tenant_profiles` 2 rows (each timezone equals the branding timezone), `tenant_onboarding` 0 rows (equal to the 0
  flagged), every backfilled row `completedAt` and `completedBy` NULL (vacuous on 0 rows). `tenants`: same columns and
  the same md5 of every row, so unchanged.
- **Legacy-flag backfill, simulated because dev has no flagged firm:** in a transaction that was **rolled back**, one
  tenant was flagged, the migration's own `INSERT ... SELECT` was run twice: 1 row inserted then 0 on replay, with
  `completedViaLegacyFlag` true and `completedAt` and `completedBy` NULL; afterwards `tenant_onboarding` held 0 rows and
  `tenants` was identical. Nothing persisted. `[UNVERIFIED: the backfill against a firm that really carries the flag;
  production has 4 firms and its flags were not read.]`
- **Cross-tenant, as `meru_app` (no `BYPASSRLS`) with tenant A bound** (two synthetic `sim-harbour-*` dev tenants with no
  profile or onboarding row): own-tenant INSERT into all four tables allowed; INSERT of a row for tenant B refused
  (SQLSTATE 42501, "violates row-level security policy") on all four; a SELECT sees exactly A's one marked row and none
  of B's, and B's import run is not readable by its id; an UPDATE of B's row affects 0 rows and B's row is unchanged;
  DELETE is refused on all four (42501, permission denied). **Trigger:** an UPDATE of `accountName` or
  `detailsCiphertext` is refused (23000), an UPDATE of `status` is allowed, and the owner role is refused too. 24 checks,
  0 failed.
- **Wrote and removed:** marked rows `M6-REHEARSAL-DELETE-ME`: 1 row per table for tenant A (inserted as `meru_app`) and 1
  row per table for tenant B (inserted as owner, to be the "someone else's data"), 8 rows in all per pass; deleted as
  owner by marker, with counts back to backfill-only (profiles 2, onboarding 0, bank accounts 0, import runs 0). Four
  cross-tenant inserts were refused and so wrote nothing. `meru_app` cannot delete, so the owner role did the cleanup.
- **`down()` (`migration:revert`, this migration only):** all four tables and the function are gone; the whole
  snapshot (tables, function, triggers, policies, `tenants` columns and the md5 of every row, public-table counts,
  `migrations`) was identical (JSON string comparison) to the one taken before the forward run: 54 applied, latest
  `1757700000000`. **It drops tables with data:** this rehearsal had none worth keeping; on a firm that has entered
  bank details it destroys them (ADR 0035 section 7: export first or forward-fix only).
- **Forward again:** the same checks passed (12 structure and backfill, 24 cross-tenant, cleanup), structure identical to
  the first forward run, `tenants` unchanged. Dev left at **55** applied, latest `1757800000000`, the four tables present.
  `/api/v1/health` 200 `"database":"up"`, `/api/v1/health/ready` 200 afterwards.
- **`npm run rls:verify` was not run.** It writes and deletes fixture rows in `universal_entities` and does not cover
  these four tables; the cross-tenant checks above are the equivalent for them. [UNVERIFIED: rls:verify and
  scripts/smoke/cross-tenant.sh against the new code, which is not deployed.]
- **Not rehearsed:** the running dev API against these tables (the code is not pushed), `MigrateService`'s empty-database
  replay `[UNVERIFIED]`, and production, which stays at 52 migrations `[UNVERIFIED: not re-read]`.

**Dated fact, 2026-12-17 (UTC; 2026-12-18 IST): `1757900000000-AddSignupInvitePins` was run forward, back, forward on dev
only, before the code that needs it is deployed.** It adds two nullable columns to `tenant_signup_invites`:
`allowedCountry` varchar(2) and `firmName` varchar(120); `down()` drops both (`DROP COLUMN IF EXISTS`). Target proven first:
owner and `meru_app` URLs both read `ep-calm-dew-bd0oeiv2`, direct, not a pooler, not `ep-small-darkness`; from
`.env.staging`, CLI run from an empty directory so `meru-core/.env` (production) was never loaded. **Restore point:** Neon
branch `pre-invitepins-rehearsal-20261218` (`br-lingering-glade-bd6sd6gq`), created 2026-12-17T21:09:43Z with
`--no-compute --no-secrets`; not deleted.
- **Before (measured):** 55 applied, this the only pending one; the table had 10 columns, **2 rows (both used, 0 unused)**,
  ENABLE and FORCE RLS, one `tenant_isolation` policy, 5 indexes, no triggers; md5 of the rows recorded.
- **Forward:** 56 applied. Both columns exist, nullable, no default, all NULL; the 2 existing rows identical on every old
  column (md5); RLS flags, policy, indexes, triggers and `meru_app` grants unchanged; public tables 74, forced 73.
- **Old code against the new columns** (the code is not deployed): `POST /api/v1/tenants/invitations` with no token
  answered **401** before, in between and after, so the route is up. Only the unauthenticated 401 was observed; no mint or
  redeem was exercised. `[UNVERIFIED: mint and signup redeem on old code with the columns present.]`
- **`down()`:** columns gone, snapshot identical (JSON string comparison) to the one before the forward run: 55 applied,
  latest `1757800000000`. **It drops data:** on a dev or production table holding unused invites that carry pins, those
  pins are lost; this table's 2 rows were both used and carried none.
- **Forward again:** identical to the first forward run. Dev left at **56** applied, latest `1757900000000`.
  `/api/v1/health` 200 `"database":"up"`, `/api/v1/health/ready` 200.
- **One interruption:** the first `migration:run` failed to start because `dist/` was being rebuilt by another process at
  that moment (`data-source.js` not found). Nothing had run (applied count re-read: 55, no new columns). The retry, after
  `dist/` was complete, passed. I did not build.
- **Not run:** `npm run rls:verify` (needs `DATABASE_APP_URL` locally); production, still 52 migrations
  `[UNVERIFIED: not re-read]`.

**Dev (writes to dev only).**
```bash
cd ~/dev/meru/meru-core
git switch <the branch carrying the migration>
(
  export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env.staging | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//")"
  echo "$DATABASE_URL" | sed -E 's#^[^@]*@([^/?]*).*#target host: \1#'      # MUST print ep-calm-dew-bd0oeiv2... . Anything else: stop.
  npm run migration:run                                                    # builds, then applies pending migrations
)
# confirm: the rows and the objects, not the exit code
# (read-only) SELECT count(*), max(timestamp) FROM migrations;   and  \d <the table the migration made>
```
Expected: TypeORM prints each migration it executed. If it prints "No migrations are pending" and you expected one, the
migration is not in `ALL_MIGRATIONS`. **Do not** edit the database by hand to compensate.

**Production (writes to production; needs explicit confirmation in the message that asks for it).** Name: environment =
production Neon endpoint `ep-small-darkness-aeyx0p5j`; what changes = the migration list you read; rollback = that migration's
`down()` (`npm run migration:revert`, one migration per call) or the backup (section 8). Preconditions: it ran clean on dev; a
dump taken **now** (section 8) and its restore tested; no deploy is in flight. Then the same block with `.env` (the default, so no
override is needed, but print the host first: it must read `ep-small-darkness-aeyx0p5j`). Run it **before** step 6 of the
promotion flow (the code that needs it). After: `SELECT count(*), max(timestamp) FROM migrations`.

**Never** run `scripts/provision-rls-role.js` to get `DATABASE_APP_URL`: it `ALTER`s `meru_app`'s password and takes the API
down until the Render variable is changed to match. `npm run rls:verify` needs `DATABASE_APP_URL` locally; the HTTP proof
(`cross-tenant.sh`) needs no database credential and is what to use.

---

## 6. Config packs: reload

A pack version bump on disk reaches nothing by itself: the boot-time loader is skipped (`SKIP_CONFIG_PACK_LOADER=true` in the
blueprint) and the loader only upgrades on a strictly greater version. **Measured 2026-12-17, read-only `SELECT code, version
FROM config_packs` on dev:** immigration `2.13.0`, au `2.11.0`, ca/uk/nz `2.7.0`, grc and its four overlays `2.1.0`, all
active; these equal the files in `packages/config-packs` at `ba5225d`. **Production was not read today:** it last held
immigration `2.10.0`, au `2.8.3`, ca/uk/nz `2.4.2` (2026-11-17), so a reload there would move it several versions at once
(`[UNVERIFIED: what it holds now]`). *(This paragraph used to say a pending change would bump to 2.11.0 / 2.9.0 / 2.5.0
and was uncommitted; the pack files at `b7af28a` already read higher, and the work is now committed.)* A reload arms the
payment gate (ADR 0030) for firms **pinned** to `au-immigration` and turns the card-data guard to `block`; an unpinned
firm gets neither, which is why `pin-a-firm-to-a-country-pack.md` matters. Do it on dev first.

```bash
# the environment's own CRON_SECRET, read from its private env file, never echoed
SECRET="$(grep -E '^CRON_SECRET=' ~/dev/meru/meru-core/.env.render-dev | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//")"   # .env.render-prod for production
curl -sS -X POST -H "Authorization: Bearer $SECRET" https://meru-core-api-dev.onrender.com/api/v1/jobs/packs/reload | head -c 1500
```
Expected: a per-pack report with the file version, the version read back after the write, and whether they match. **Any pack
where they differ is a failed reload** (the code comment names two silent causes: the packs directory missing from the build,
and an UPDATE filtered to zero rows by RLS). Then confirm in the database, read-only: `SELECT code, version FROM config_packs ORDER BY code;`.
A 401 means the secret is not the one on that Render service. A reload changes behaviour (rules start evaluating, `lockedWhen`
starts refusing writes): do it on dev first, on production only with confirmation.

---

## 7. Seeding dev

Dev already holds the synthetic tenant `demo` (users `admin@`, `client@`, `platform@`, `staff@demo.com`) and two `xt-*` smoke
tenants. Re-seed only after a dev database rebuild. **Never against production.**

```bash
cd ~/dev/meru/meru-core && npm run build
(
  export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env.staging | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//")"
  echo "$DATABASE_URL" | sed -E 's#^[^@]*@([^/?]*).*#target host: \1#'     # MUST print ep-calm-dew-bd0oeiv2...
  export DEMO_PASSWORD="$(grep -E '^DEMO_PASSWORD=' .env.render-dev | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//")"
  node scripts/seed-demo.js | sed -E 's/(password +: ).*/\1<hidden>/'
)
```
Idempotent (updates rows, does not duplicate). **The script prints the password it was given; the `sed` hides it.** It refuses to
run without `DEMO_PASSWORD`. Dev screening needs sanctions lists: `watchlist_entries` is **0** on dev, so `POST /engines/screening`
answers 503 `listsLoaded: false` (correct, fail-closed) until `POST /api/v1/jobs/watchlist-ingest` with dev's `CRON_SECRET` has run
(it downloads the public OFAC and UN feeds; EU and UK sources `[UNVERIFIED: not exercised today]`).
**`DEMO_PASSWORD` belongs to dev's seeded accounts and is not a production credential. Do not reuse it anywhere.**

---

## 8. Rollback, backups, restore

### Code (Render)

| Situation | Action |
|---|---|
| A bad dev deploy | Fix on a branch and merge again (dev deploys on every push to `staging`), or `render deploys create srv-dbu79sh42hec73bpfirg --commit <good sha> --wait`. |
| A bad production deploy | `render deploys create srv-dbu7d6tckfvc73batlsg --commit <last good sha> --wait`, then verify as promotion step 7. **Production has exactly one deploy today, so the dashboard's "Rollback" has nothing earlier to roll back to;** redeploying a named commit is the only path. Last good commits: `git log --oneline origin/main`. Render keeps the two most recent previous deploys per `render-deploy.md` section 10 `[UNVERIFIED today]`. |
| Env var wrong | Change it, then redeploy or restart; env changes do not redeploy on their own where auto-deploy is off. Frontends: a `NEXT_PUBLIC_*` change needs a rebuild. |
| Need it off the internet | Suspend the five production services in the dashboard. |
| Code rolled back but a migration already ran | Code from before the migration normally still works (additive columns); if not, `npm run migration:revert` after reading that migration's `down()`. Never roll the code back across a migration whose `down()` is empty (`1757400000000`, the key erase, is one-way). |

### Data: what is in `~/dev/meru/_backups` (not synced to iCloud; mode 600; **it contains real personal data and credential hashes: treat as a secret**)

| File | What it is |
|---|---|
| `prod-full-20261117T131919Z.dump` | `pg_dump -Fc` of production `neondb`, **taken 2026-11-17 18:49 IST**, 3.3 MB, 78 tables with data including `neon_auth`, pgcrypto and uuid-ossp, from Postgres 18.7 |
| `prod-full-...log` | empty (0 bytes) |
| `prod-schema-...sql`, `prod-schema-public-app-...sql` | structure only |
| `dev-schema-...sql`, `dev-schema2-...sql`, `dev-restore-...log` | structure of dev, and the log of the dev structure restore |
| `LATEST` | the timestamp string `20261117T131919Z` |

**What that backup is and is not:**
- **It predates Wave 0:** it holds **50 migrations**, not 52; `config_packs` was empty then (10 rows now); `auth_attempts` did not exist.
  Restoring it into production would **undo** `1757400000000` and `1757500000000` and everything written since 18:49 IST.
  (Production's sessions, tenants and users counts matched the dump when checked at about 21:40 IST, so little has been written since.)
- **It was restore-tested (2026-11-17, locally, not on Neon):** `pg_restore --exit-on-error -1` into a throwaway Postgres 18.7
  exited 0; restored counts tenants 4, users 7, sessions 18, audit_logs 10, watchlist_entries 31,773, policies 74, FORCE-RLS tables 68.
- **Not tested:** a restore into Neon itself. `[UNVERIFIED: that a restore into a fresh Neon database as neondb_owner works; roles meru_app and neon_auth must exist or the GRANTs fail]`.
- **It is one file on one laptop.** `[NEEDS DATA: an encrypted off-machine copy and a schedule]`. There is no automated backup.

**Take a fresh production dump before any production migration** (read-only against production; the target file must be `0600`):
```bash
cd ~/dev/meru/_backups && umask 077
TS=$(date -u +%Y%m%dT%H%M%SZ)
URL="$(grep -E '^DATABASE_URL=' ~/dev/meru/meru-core/.env | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//")"
/opt/homebrew/opt/postgresql@18/bin/pg_dump "$URL" -Fc -f prod-full-$TS.dump && echo "$TS" > LATEST
# after ADR 0028 M2 exists, ALSO add:  --exclude-table-data='app.context_hmac_keys'   (schema-qualified, or it silently excludes nothing)
/opt/homebrew/opt/postgresql@18/bin/pg_restore -l prod-full-$TS.dump | grep -c 'TABLE DATA'   # expect about 78
```

**Restore, rehearsal form (proved):** create a throwaway local Postgres 18, create the roles the dump grants to
(`cloud_admin`, `neon_superuser`, `neon_service`, `neondb_owner`, `meru_app`, `neon_auth`), create database `neondb`, then
`pg_restore -h 127.0.0.1 -p <port> -U <super> -d neondb --exit-on-error -1 <dump>`; compare counts; stop and delete the instance.
**Restore into a live environment** is a destructive act on a shared system: restore into a **new** Neon branch or database first,
verify, then repoint `DATABASE_APP_URL`; never restore over the live database. Name the environment and get confirmation.

### Neon side

`meru-dev` keeps 6 hours of history, so a bad dev change inside six hours can be undone by a Neon branch restore in the console.
Production's Neon project **is not visible to the Neon CLI on this machine**: `neon projects list --org-id org-weathered-dream-47298181`
shows six projects (`meru-dev` in `us-east-2`; `followerspike`, `mogbank`, `linkerspro`, `n8n`, `meru` whose only branches are
archived or in other regions), and none holds endpoint `ep-small-darkness-aeyx0p5j`. So **point-in-time restore for production
is unavailable from here, and the dump above is the only restore path this machine can use.**
`[NEEDS DATA: the Neon account and project that own production, and whether it has the history and backup features of a paid plan]`

---

## 9. What is still missing

| Gap | Why it matters | Owner |
|---|---|---|
| **A scheduler** (section 4) | 17 jobs do not run; notifications are never sent; sanctions lists are about two months stale; retention and audit jobs idle | Luke (re-point `cron.yml`) / operator (plan choice) |
| **Custom domains** | everything is on `*.onrender.com`; the dashboard has no public hostname of its own; CORS and emailed links use these hosts `[UNVERIFIED: the allow-list on each service]` | operator, with `site-and-domain-plan.md` |
| **A verified email domain** | Resend refuses every recipient except the account owner; **no customer can be onboarded** ([`email-delivery.md`](email-delivery.md)) | operator (DNS) |
| **An AI key** | `OPENAI_API_KEY` unset; every AI surface answers "not connected"; the DeepSeek/Upstash variables are read by no code | operator, Kyle (ADR 0003) |
| **Monitoring and alerts** | there is none. `/api/v1/health` answers 200 with the database down, so Render's check cannot see it; no uptime monitor, no log drain, no alert, no on-call. A sleeping free service also looks "down" to a naive monitor | Jonas, once a plan and scheduler exist |
| **An off-machine, scheduled, tested backup** (section 8) | one dump on one laptop, taken before Wave 0 | operator, Jonas |
| **Production's Neon project under the operator's control** | cannot be branched, restored or inspected from this machine | operator |
| **The audit-log append-only trigger** | absent in both databases while recorded as applied; the app's login can rewrite audit rows | Luke, Kyle, Owen |
| **A non-sleeping production API** | first request after idle takes about a minute; a customer would call that an outage | operator (plan choice) |
| **Environment variable inventory** | I could not list either environment's variables; the first-customer checklist needs it | Jonas, from the dashboard |
| **Branch protection and required reviewers** | not readable from here | operator |

**Minimum alert set to build once there is somewhere to send it (symptoms users feel, not causes):**
1. `GET /api/v1/health` returns anything but `"database":"up"` for 2 consecutive checks of 1 minute (page).
2. A login by a known demo or monitor account fails (page).
3. No successful `scope=fast` tick in 15 minutes, or any job `failCount` rising in `GET /jobs/status` (page for fast, ticket for daily).
4. `notifications` rows older than 15 minutes still unsent (ticket).
5. Sanctions list newest `lastSeenAt` older than 3 days (ticket) and **screening must say so on screen**.

**Escalation:** platform, deploys, Render, Neon: Jonas (`platform`). Authentication, tenancy, secrets: Anton (`secops`). Any code
change: Owen (`quality`) before merge. Customer-visible or money decisions: the operator.
