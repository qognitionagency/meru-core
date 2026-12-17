# Meru Core

The **Regulatory Operating System** API: 14 horizontal modules and 4 specialist
engines, with vertical and country behaviour injected as JSON config packs
(`packages/config-packs/`). NestJS 11, TypeORM, Postgres (Neon).

**Direction as of 2026-12-17:** Meru is being built as a platform sold to white-label
partners. Platform and operator dashboard first, then ImmiStack (Australia) under the
partner's brand. The partner level does not exist in code yet. Plan:
`~/.claude/plans/reflective-sprouting-storm-of-22a83e6e-4b3b-44d3-abce-bf6173b99a2d.md`.

## Where things run

Two environments on Render (Ohio, free plan). Source: `docs/runbooks/environments.md`.

| | Branch | API host | Deploys |
|---|---|---|---|
| dev | `staging` | `https://meru-core-api-dev.onrender.com` | automatic on push |
| production | `main` | `https://meru-core-api.onrender.com` | by hand, with the operator's confirmation |

Paths: API `/api/v1`, Swagger `/api`, spec `/api-json`, health `/api/v1/health`,
readiness `/api/v1/health/ready`. A sleeping free-plan service takes about a minute to
answer its first request.

> **Vercel, as of 2026-12-17.** `meru-core.vercel.app` still answered 200 and
> `app.immistack.com` was still served by Vercel (Nadia's curl, recorded in the plan).
> Both hosts were answering; which one is production is being settled (plan task 0.2).
> `vercel.json` and `api/index.js` are still in this repo for that reason.

## Documentation

- [CLAUDE.md](CLAUDE.md): architecture, rules, operations.
- [AGENTS.md](AGENTS.md): current state, gaps, what to build next.
- [CHANGELOG.md](CHANGELOG.md): what shipped, from `git log`.
- `docs/adr/`: decisions. `docs/runbooks/`: procedures, start at `docs/runbooks/README.md`.
- `../CLAUDE.md` (workspace root): cross-repo rules and direction. The `/api-json` spec outranks all prose.

## Getting started

### Prerequisites

- **Node 22.** `.nvmrc` says `22`, and so do `Dockerfile`, `render.yaml` and CI. Check with
  `node -v`; this Mac's default Node was 25.2.1 on 2026-12-17, which is not what CI runs.
- **pnpm 10.26.2**, pinned by `packageManager` in `package.json`. `corepack enable` provides it.
- A Postgres you may write to. Either a local one (`docker compose up postgres`
  starts Postgres 15 on port 5432, defined in `docker-compose.yml`) or the dev Neon
  database, whose URL the operator holds.
- Do not install into a folder under `~/Documents`. The workspace lives at `~/dev/meru`
  because iCloud sync stalls every build there.

### Install

```bash
cd ~/dev/meru/meru-core
corepack enable
pnpm install --frozen-lockfile      # same command CI runs; .npmrc sets legacy-peer-deps
```

### Environment file

```bash
cp .env.example .env     # only if .env does not exist; see the warning below
```

`.env.example` lists every variable name. The ones you need to boot:
`DATABASE_URL` (owner role, migrations only), `DATABASE_APP_URL` (the `meru_app`
role, runtime), `JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY`, `CRON_SECRET`, `PORT`.

**`APP_URL` (since 2026-12-17) is the only source of emailed links.** Set it to the absolute http(s)
origin of the product app this API serves (dev: the dev app; production: the production app). There is no
fallback host. Unset, or not an absolute URL, means no link is built and no invite, signup, welcome or
password-reset email is sent, and the boot log carries an error naming the variable. It is **not declared
in `render.yaml`** (grepped 2026-12-17), so set it by hand on each Render service. `.env.example:71` sets it to
`https://app.immistack.com`, the production app: copying that line into a dev or local `.env` sends links to
production. Replace it with your own environment's origin.
Production boot refuses to start without the encryption keys (`src/config/boot-guards.spec.ts`).
Generate your own random values for local use; never copy another environment's.

Private per-environment files, git-ignored, never to be printed or pasted into a doc or chat:
`.env.render-dev`, `.env.render-prod`, `.env.staging`.

> **Warning: the default `.env` in this checkout points at production.**
> `npm run migration:run`, `scripts/seed-demo.js` and the TypeORM CLI all call
> `dotenv.config()`, which does not override a variable already set in your shell.
> Run with no override and they write to production. Before any command that writes,
> print the target host and read it (`docs/runbooks/environments.md` sections 5 and 7
> show the exact override and host check). Source: that runbook, section 1.

### Do not run `provision-rls-role.js --write-env`

Earlier versions of this README told you to run
`node scripts/provision-rls-role.js --write-env` to create the app role. **Do not.**
`scripts/provision-rls-role.js` executes `ALTER ROLE meru_app LOGIN PASSWORD ...`
(line 84) against whatever `DATABASE_URL` points at, and `--write-env` (line 113)
writes the new password into `.env`. Run it against a database that a deployed API
already uses and that API loses its database login until its `DATABASE_APP_URL` is
changed to match. On production that is an outage. `docs/runbooks/environments.md`
section 5 and the workspace `CLAUDE.md` section 8 both record the same warning.
To stand up a database or its app role, follow
`docs/runbooks/provision-a-database.md`, and read it before touching any connection string.

Also never use a `-pooler` Neon host. Row-level security binds a tenant to the
session, and a transaction pooler leaks it to the next client. The app refuses to boot on one.

### Migrate

```bash
npm run migration:run    # runs `npm run build`, then TypeORM migration:run against DATABASE_URL
```

Read the `down()` of a migration before its `up()`. A migration file missing from
`ALL_MIGRATIONS` (`src/config/migrations.ts`) is silently never run. That has
happened four times. Never run migrations into an empty database; see
`docs/runbooks/environments.md` section 5 for why.
`[UNVERIFIED: a from-zero local bootstrap was not run while writing this README]`

### Run

```bash
npm run start:dev    # nest start --watch
npm start            # nest start
npm run start:prod   # node dist/src/main, after npm run build
```

`PORT` defaults to 3000 in `src/main.ts` if unset; `.env.example` sets 8000.
Success is the log line `Nest application successfully started`. A printed route
table alone is not success: dependency-injection faults print the table and then die.

### Test

```bash
npm test                                   # jest, unit suites; no database needed
npm run test:e2e                           # jest --config ./test/jest-e2e.json
```

Measured 2026-12-17 on the working tree of `phase2/hardening-1`: **200 suites / 2,223 tests, all passing**
(about 13 seconds). Re-run, do not quote. Earlier the same day it read 188 / 2,088, before 19 failing tests in two
VAC suites were fixed. On `main` and `staging` at `1630214` the unit suite is expected green.

**There is no frontend or end-to-end proof for this tree.** The app was not booted locally on 2026-12-17: the
default `.env` points at the production database (warning above), so do not boot it with that file to check.
Boot against a dev or scratch database, or not at all.

### The gate commands

Run these before every push. CI (`.github/workflows/ci.yml`) runs the first four on
every PR and on pushes to `main` and `wave0/**`.

```bash
npm run build        # must be clean
npm run check:cjs    # one ESM-only package in the require graph breaks boot
npm test
npm run rls:verify   # needs DATABASE_APP_URL; skipped in CI unless its secret is set
BASE_URL=https://meru-core-api-dev.onrender.com SWEEP_EMAIL=... SWEEP_PASSWORD=... npm run smoke:tenancy
```

`smoke:tenancy` (`scripts/smoke/cross-tenant.sh`) proves tenant isolation over HTTP with
two live tenants and needs no database credential; use it when `rls:verify` cannot run.
It reaches about 5 of 346 operations, so a pass is necessary, not sufficient.
`npm run smoke:sweep` checks the contract and passes on a well-formed 503, so it cannot
see a wrong answer.

Pack work: after editing a Zod schema, `npm run packs:schema`. A pack version bump on
disk reaches nothing until the packs are reloaded
(`docs/runbooks/environments.md` section 6).

## Branch flow

```
work branch  ->  PR into staging  ->  CI + Owen  ->  dev deploys itself  ->  smoke on dev
             ->  fast-forward main  ->  deploy production by hand  ->  smoke on production
```

- Migrations run on dev **before** the merge, and on production **before** the code that needs them.
- One concern per commit; update the docs in the same change.
- Never run git from `~/dev/meru` itself (it is not a repo). Stand inside `meru-core`.
- Production deploys, and anything destructive, need the operator's explicit confirmation.
- Current work branch: `phase2/hardening-1` (uncommitted, not yet reviewed; see CHANGELOG.md).

## Hard rules in one place

Tenancy is proved, not assumed (`../CLAUDE.md` section 8). Unknown is never rendered as
clear. Audit everything. Vertical vocabulary goes in a pack, never in `src/`. Every route
taking an `entityId` from a client must call `DocumentAccessService.assertOwnsEntity`
or an equivalent own-scope check, not just filter on `tenantId`.
