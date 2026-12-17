# AGENTS.md — where Meru Core actually stands

> ## 2026-12-17: direction, state, and what is stale below
>
> **Plan (merged findings, decisions, task list):**
> `~/.claude/plans/reflective-sprouting-storm-of-22a83e6e-4b3b-44d3-abce-bf6173b99a2d.md`.
> Resume point for a new session: `../NEXT-SESSION.md`. Release history: [CHANGELOG.md](CHANGELOG.md).
>
> **Direction (operator, confirmed 2026-12-17):**
> - Meru is handed to a client as a **white-label partner on the shared platform**. Order: a stable
>   platform and operator dashboard first, so the operator can onboard the partner; then ImmiStack
>   under the partner's brand, onboarded by the partner for Australian immigration firms.
> - **The partner tier is being built now.** Four levels: Meru admin, partner, firm, users. It does not
>   exist in code: `src/iam/entities/tenant.entity.ts` has no `kind` or `partnerId` (grepped 2026-12-17).
>   Design: ADR 0028 (`docs/adr/0028-partner-tier-and-tenancy-hierarchy.md`, untracked, Proposed).
> - **Ship without AI first.** Overrides the older "AI is a gate for the first partner sale".
> - **Firms are replacing HubSpot** (day one: contacts and pipeline, forms and lead capture), with
>   **one firm setup wizard** (import, brand, banking details, firm profile).
> - **GovX is paused. The marketing site is undecided.** Real client data only once the Stage 0 gates
>   in the plan are met.
>
> **State measured 2026-12-17:**
> - Hosting: Render, Ohio, free plan. Dev = branch `staging` (auto-deploy), production = `main` (by hand).
>   Source: `docs/runbooks/environments.md`. **`meru-core.vercel.app` still answered 200 and
>   `app.immistack.com` was still served by Vercel. Both were answering; which is production is being
>   settled (plan task 0.2).** Older sections below that describe Vercel as the host are marked stale.
> - Both Render APIs serve **291 paths / 346 operations**; `src/migrations/` holds 52 migrations and both
>   databases report 52 applied (`environments.md` §1, measured 2026-11-17).
> - `main` = `staging` = `wave0/back-online` = `1630214`. Branch `phase2/hardening-1` holds **126 changed
>   paths, uncommitted** (`git status --short | wc -l`, 2026-12-17; it was 84 at the first count that day).
>   **Corrected later on 2026-12-17:** it has since passed the code gate (Owen), per the request that asked
>   for this update `[UNVERIFIED: verdict not read by me]`. The earlier "not yet reviewed" no longer holds.
> - `npm test` on that working tree, run 2026-12-17: **200 suites / 2,223 tests, all passing** (re-run, do not
>   quote). It read 188 / 2,088 earlier the same day, before 19 failing tests in two VAC suites were fixed.
> - **The app was not booted locally on this tree.** The local `.env` points at the production database
>   (`docs/runbooks/environments.md` section 1); do not boot it with that file. Nothing here ran against dev.
> - **New deploy prerequisite: `APP_URL`** (item 18 below). Unset means no link and no mail. Not in `render.yaml`.
> - Nothing is signed off: `docs/runbooks/first-customer-readiness.md` 0 of 38 rows done as written (plan).
>
> **Open items I verified against code today (not new, but still true):**
> - `POST /billing/usage` and `POST /billing/credits` are open to firm staff
>   (`src/billing/billing.controller.ts`, `@Roles(STAFF, FIRM_ADMIN)`). Plan: close before partners exist.
> - `dataResidency: "AU"` is still in `packages/config-packs/verticals/immigration.json:763`. Wrong; hosting
>   is the United States. Never write "data stays in Australia".
> - Error `helpUrl` still points at `docs.meru.dev` (`src/core/filters/http-exception.filter.ts:194`).
> - The cross-firm document-fingerprint check (`seenHashes`) is still in `HEAD`'s
>   `src/ai/engines/doc-intel.engine.ts:187` and **removed only in the uncommitted working tree**
>   (item 11 below). Not shipped.
> - `.github/workflows/cron.yml:60` calls `meru-core.vercel.app`; `render.yaml` defines two cron services
>   that do not exist on Render (`environments.md` §1). On the free plan nothing calls `/jobs/tick`.
> - `docs/runbooks/environments.md` §5 reports the append-only `audit_logs` trigger is absent on dev and
>   production. `[UNVERIFIED: not queried by me.]` Verify before quoting CLAUDE.md §5.4.
> - `.env.example` (line 285) still tells readers to run `provision-rls-role.js --write-env`. Do not.
>
> **Stale below, do not quote:** everything dated 2026-09-10 or earlier that names Vercel as the host,
> "286 paths / 341 operations", "47 migrations", "3 live / 11 unconfigured" as the single current figure
> (dev reads 1 live / 13 unconfigured, production 3 / 11, per `environments.md` §1), and the
> "Resuming after 2026-09-10?" note, which pointed at a `NEXT-SESSION.md` that has since been rewritten.

> **[STALE 2026-12-17: `../NEXT-SESSION.md` was rewritten on 2026-12-17; the description below is of the 2026-09-10 version. Use the block above.]**
> **Resuming after 2026-09-10?** Read `../NEXT-SESSION.md` in the workspace root
> first — it carries the exact commits, the five operator-only actions still
> outstanding (Resend domain verification above all, which blocks onboarding any
> real customer), and three pieces of work that were briefed but never written.
> It is not tracked by git: it lives at `~/dev/meru/NEXT-SESSION.md`.

> Current state, verified against the running system rather than against
> documentation. Architecture and rules are in [CLAUDE.md](CLAUDE.md); these two
> files are the entire documentation surface.
>
> **Last verified 2026-09-10 21:25 IST (Jonas).** Live production
> (`meru-core.vercel.app`, `main`) answers **286 paths / 341 operations** on `/api-json`
> (`curl` + a path/operation count this session; 278/331 earlier the same day, 274/326 on
> 2026-09-08, 273/325 on 2026-09-05).
>
> **That number moved twice today and a new Production deployment landed while this file was
> being written.** Re-`curl` it; do not quote this line.
>
> The `alerts` prefix that earlier passes flagged as "not traced to a controller" **is
> traced**: `src/rules/alert-rule.controller.ts:53` declares `@Controller('alerts')` under
> `@ApiTags('rules')`. The prefix and the tag differ, which is exactly why searching the spec
> by tag never found it. `/alerts` and `/alerts/resolved`, staff-and-above.
>
> **Capabilities: 3 live · 0 degraded · 11 unconfigured · 0 unknown** (14 total), read from
> the `capabilities` block of the **unauthenticated** `GET /api/v1/health` at 21:23 IST
> 2026-09-10. The detailed `GET /health/capabilities` returns `MER-AUTH-0001` at HTTP **401**
> without an operator token, so that role check is closed in behaviour, not only in source.
> Both "3 live / 1 degraded / 10 unconfigured" (earlier today) and "2 live / 12 unconfigured"
> are superseded.
>
> **The one that changed is `screening_lists`, degraded → unconfigured, and it is a safety
> item.** `watchlist_entries` on the new control-plane database is **empty — 0 rows, counted
> directly**. The sanctions data did not come across the 2026-09-10 cutover. `CRON_SECRET` is
> set, so the ingest *can* run; it has not. Until it does, `POST /engines/screening` answers
> **503 with `listsLoaded: false`** rather than a clean result — it fails closed, which is
> correct — but **no sanctioned name can match**. Re-run the ingest (§5.1) before anyone
> trusts a screening result.
>
> The remaining 11 unconfigured are the 8 sandbox regulators, `ai` (no `OPENAI_API_KEY` and
> no tenant connector), `billing` (no `STRIPE_SECRET_KEY`) and `screening_lists`. The 3 live
> are therefore `mail`, `scheduler` and `storage` — derived by elimination from the summary
> counts plus `vercel env ls`, not read per-capability, because the detailed route needs an
> operator token.
>
> **`storage` is live, and that is new.** All five S3 variables — `AWS_ACCESS_KEY_ID`,
> `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`, `AWS_S3_ENDPOINT`, `AWS_REGION` — are set on
> Vercel Production (16h old at time of check). **Every doc saying document upload returns a
> 503 naming missing storage variables is stale**, as is the "operator has chosen Supabase,
> only `AWS_REGION` is set" story: no `SUPABASE_*` variable exists on Production and S3 is
> credentialed. `[NEEDS DATA: has an upload/download round trip actually been run against
> this bucket? Credentialed is not the same as working — the same distinction this file
> makes about mail.]`
>
> **`mail` is live and no customer can receive an email.** `RESEND_API_KEY` and `RESEND_FROM`
> are set, which is all the capability check tests. The Resend account has **no verified
> domain**, so every recipient except the account owner is refused (plus-addressed variants
> too). Onboarding is blocked. Full triage and the fix:
> [`docs/runbooks/email-delivery.md`](docs/runbooks/email-delivery.md).
>
> `ALL_MIGRATIONS` in `src/config/migrations.ts` counts **47 entries**, matching **47 files**
> in `src/migrations/` 1:1 (`ls src/migrations/*.ts | grep -v spec | wc -l`) — 46 earlier on
> 2026-09-10, 43 before that, 41 on 2026-09-08. **All 47 are applied to the control plane**:
> `SELECT count(*) FROM migrations` returns 47, queried directly this session — so the chain,
> the files and the database now agree three ways. **Re-count, do not quote — this number
> moved three times in one day.**
>
> **DEPLOYED 2026-09-06.** The paragraph that stood here said "NOT YET
> DEPLOYED… nothing here has merged". That is false and was false for a day:
> the ten commits landed via `integrate/2026-09-06`, `main` is `1841789`,
> `main == origin/main`, and it is live (smoke sweep 856 passed / 1 warn).
> `fix/crm-entity-actor-scoping` still exists locally with 12 unique commits
> whose content is already on `main` — it is **superseded, delete it** rather
> than carrying it as pending work.
>
> **`npm test` runs on this host and is a required gate again.**
> *(Corrected 2026-09-10. The paragraph that stood here said "Jest cannot run on this host"
> and named a worker-pool starvation measurement from 2026-09-07. That was true only while
> the tree sat on a full iCloud Drive; it was **never** a jest problem and it is not one
> now.)*
>
> From `~/dev/meru/meru-core`: **91 suites / 1207 tests, all green, in 8.2 seconds** (measured
> 2026-09-10 21:26). `npm run check:cjs` passes — 52 packages, no ESM-only dependency.
>
> **Do not quote that count.** It has moved 75/925 → 76/938 → 77/953 → 1206 → 1207 across one
> day, because other agents add specs to this tree while it is being measured. Run the suite;
> the number it prints is the number.
>
> Treating the test gate as unavailable is how a deployed build went unverified for days.
>
> A merged commit is still not a shipped one — check `/api-json`'s path count
> after any deploy, not the git log.
>
> ### The database moved on 2026-09-10 — new Neon project
>
> `DATABASE_URL`, `DATABASE_APP_URL`, `IMMISTACK_DB_URL` and `IMMISTACK_DB_APP_URL` were all
> re-set on Vercel Production that day. The control plane is now
> **`ep-small-darkness-aeyx0p5j` (`us-east-2`), database `neondb`**; the old
> `ep-restless-thunder-azgspl7m` (`ap-southeast-1`) is still named by `GOVX_DB_URL`, whose
> Vercel entry is 35 days old and was **not** cut over. 29 Production variables now, not 23.
>
> Two facts that nearly caused incidents, both verified by direct query this session, both
> written up in [`docs/runbooks/provision-a-database.md`](docs/runbooks/provision-a-database.md):
>
> - **`neondb_owner` holds `rolbypassrls = true`; `meru_app` does not.** The owner string is
>   `DATABASE_URL` (migrations) **only**. Used as the runtime URL it makes RLS inert across
>   every tenant-scoped table at once, and boot is *supposed* to refuse under
>   `NODE_ENV=production` (`assertRlsEnforceable`). Do not make that the only control.
> - **Never Neon's `-pooler` endpoint.** Tenant context uses session-scoped
>   `set_config(…, false)`, so a transaction pooler leaks the binding — including
>   `app.bypass_rls` — to the next client. Measured: a fresh pooled connection reported
>   `app.rls_bypassed() = true` and a stale tenant id; `rls:verify` went **10/10 → 4/10**,
>   every write-containment check failing. `applyRlsToDataSource` now throws at boot on a
>   `-pooler` host. **The two connection strings are visually identical apart from six
>   characters.**
>
> Measured on the new database this session: **68 of 68** tenant-scoped public tables carry
> ENABLE **and** FORCE RLS, **74 policies**, `migrations` the one correct exception. This
> supersedes the "63 of 64" and "51 tables" figures below.
>
> **The operator bootstrap is not optional.** A freshly provisioned control plane has zero
> users, and there was **no way to sign into `meru-dashboard` at all** until
> `scripts/seed-demo.js` was run against the new database — `POST /auth/register` is gone,
> and both supported paths need an authenticated caller or an invite token. The script
> refuses to run without `DEMO_PASSWORD`, creates `platform@demo.com` as `platform_admin`,
> and **prints the password to stdout**. `[NEEDS DATA: has `platform@demo.com`'s password
> been rotated since the seed? It is a `platform_admin` — it reaches every tenant via
> `runAsGod`.]`
>
> `npm run rls:verify` cannot be run locally without `DATABASE_APP_URL` set, and
> `vercel env pull` returns encrypted values **blank**, so a pulled `.env` looks
> like the variable is unset when it is not. Note it **writes** synthetic rows to whatever
> database it is pointed at and cleans up afterwards — against production that is a change,
> not a read. It was **not** re-run against the new database in this pass
> `[NEEDS DATA: rls:verify result against ep-small-darkness-aeyx0p5j — needs operator
> confirmation to write to production]`; the read-only coverage query above was used instead,
> which proves the schema but not the connection. Over HTTP,
> `BASE_URL=… bash scripts/smoke/cross-tenant.sh` proves the same property with two real
> tenants.
>
> **Additional pass, `harden/authz-golive`, 2026-09-02** — a second class of
> authorisation gap, not a redeploy: the fifth instance of "a service method
> took no actor" was found on CRM and closed, then the same access model was
> extended to tasks, queue, search, Elasticsearch, forms, workflow, audit,
> billing, notifications, analytics and orchestration. Detail in §3.0c. Two
> compensating (not root-fixed) checks and several deliberately-still-open
> findings are recorded there — do not re-discover them as new. Confirmed this
> session, against the live DB: **RLS covers 63 of 64 public tables** (the
> `migrations` table is the correct exception — no `tenantId` column); older
> text below quoting "51 tables" undercounts.
> `/api-json` currently reports **272 paths** (not all of the growth since 262
> is this branch's — query it, do not carry forward either number).
>
> **`integrate/2026-09-06`, built from `origin/main` 03e4f04.** The ten commits
> named above as "NOT YET DEPLOYED" have been replayed onto current `main`:
> the auth/register removal, adapter vertical/tenant gating, honest adapter
> health + AI capability reporting, the AI-provider model-precedence fix, the
> storage-registry test, and the hermetic `__diag` gate + rate-limiter test all
> cherry-picked cleanly onto files `main` had not touched since this branch was
> cut. Two of the ten were **superseded, not carried forward**: the
> orchestration actor-scoping fix and the `AddInboundWebhooks` migration
> registration were both already closed on `main` (by `739b1c3`/`0309169`) —
> see that integration branch's own report for the full per-commit decision
> table. `documents.service.ts`'s `currentVersionId`-nullability fix was
> cherry-picked and reconciled against `main`'s direct-upload work in the same
> pass. Re-verify the path/operation counts and `ALL_MIGRATIONS` entry count
> above once that branch actually deploys — this paragraph records what was
> integrated, not a new production observation.

---

## 0. Uncommitted on `main` right now — 2026-09-10

**`main` is `02b290a`, level with `origin/main`. None of the following is committed, and
none of it is deployed.** The live `/api-json` still shows the pre-fix surface; that is the
check that matters, not the git log.

> **This inventory is a snapshot at 04:06 on 2026-09-10 and the tree was moving while it was
> written.** `git status` went from 27 entries to 38 during the pass — a `document-request`
> feature (`src/documents/document-request.service.ts` + spec + DTO), `src/core/mail/mail-brand.ts`
> + spec, and two ADRs (`0010-client-and-case-numbering`,
> `0011-record-identity-and-unnamed-client-contract`) appeared after it began and are **not**
> described below. **Run `git status` before trusting this section's completeness.** The three
> items that are described were each read in the code and are accurate as written.

Two authorisation defects, both of which were **live on production**, and one migration.

### 0.1 `POST /documents/generate/:templateKey` — cross-tenant-user data leak

`document-generation.service.ts` read `entityId` from the query string and filtered only
`{ id: entityId, tenantId }`. RLS scopes the tenant, not the user inside it, so a
`client`-role token could name **any** record id in its own tenant and receive a rendered
**PDF** containing another applicant's name, fee schedule and full payment history —
formatted by the firm's own cost-agreement or invoice template.

**Fix:** `await this.access.assertOwnsEntity(tenantId, entityId, actor)` at
`document-generation.service.ts:278`, before the entity is loaded. `tenant`/`god` scope
passes untouched; `own` scope must own the record. Refusal is **404, not 403** — confirming
that a real-but-foreign id exists is itself a disclosure, matching `/payments` and
`DocumentAccessService`'s other callers.

**Spec:** `src/documents/document-generation-authz.spec.ts` (new).
**Not a new predicate** — `DocumentAccessService.assertOwnsEntity` already existed and was
already used by `DocumentChecklistService.forEntity` and `DocumentsService.upload/.create`.
This route simply never called it. That is the whole finding.

> **This is the fifth instance of the within-tenant isolation class** tracked in workspace
> `CLAUDE.md` §8 (`/crm/entities`, `/payments`, `/communications/threads`, `/documents`,
> and now document generation). Four of the five were the same mistake: a service trusting a
> caller-supplied record id because the controller was authenticated and RLS had already
> scoped the tenant. **The review question for any new route accepting an `entityId`,
> `linkedEntityId` or `clientId` from a client-role caller is "does it call
> `assertOwnsEntity`", not "does it filter on `tenantId`".**

### 0.2 DEF-1 — `POST /tenants/signup` was unauthenticated tenant provisioning

`@Public()`, and it **worked on production**: an anonymous request created a TRIAL tenant
*and* a `firm_admin` login with a caller-supplied password. Same defect class as
`POST /auth/register`, removed on 2026-09-04 — one controller over, missed at the time.

Now gated by a single-use, expiring **`TenantSignupInvite`**, minted **`platform_admin`-only**
via `POST /tenants/invitations` (`tenant-provisioning.controller.ts`). That mint runs through
`runAsGod` with a `CRITICAL` audit entry, because no target tenant exists yet to attribute the
write to — same convention as `POST /tenants`.

- Bound to an email; redemption requires `CreateTenantDto.email` to match, checked server-side.
- May pin `allowedSlug` / `allowedVertical` / `allowedPlan`; a redemption that disagrees with a
  pinned value is refused.
- **Only the SHA-256 digest of the token is stored**, never the token — the same discipline as
  `AuthToken` and `sessions.refreshTokenHash`.
- Deliberately not reusing `AuthToken`: that entity requires both `userId` and `tenantId`, and
  neither exists when the invite is minted. Creating them is the point of redeeming it.
- No `tenantId` column, so its RLS policy is bypass-only rather than the standard
  `tenant_isolation` predicate. The migration comment explains why; read it before copying the
  pattern to another table.

**Files:** `src/iam/entities/tenant-signup-invite.entity.ts`,
`src/iam/dto/mint-tenant-signup-invite.dto.ts`, `src/iam/tenant-signup-invite.spec.ts`,
plus changes to `tenant-provisioning.{controller,service}.ts`, `create-tenant.dto.ts`,
`iam.module.ts` and `core/mail/mail.service.ts`.

### 0.3 Migration `1756800000000-AddTenantSignupInvites`

**Rollback, read before the forward was written:**

```
public async down(queryRunner: QueryRunner): Promise<void> {
  await queryRunner.query(`DROP TABLE IF EXISTS "tenant_signup_invites"`);
}
```

Reversible with no loss of pre-existing data — the table is new, so the reverse destroys only
invites minted after the forward ran. Any such invite must be re-minted after a rollback;
nothing else references the table.

**Registered in both `ALL_MIGRATIONS` (`src/config/migrations.ts`) and `ALL_ENTITIES`
(`src/config/entities.ts`) in the same change.** "Migration on disk, missing from
`ALL_MIGRATIONS`" has now been a real production bug **four** times in this repo; the array
carries a comment saying so. Counts stay 1:1 — **46/46** as of the §0.3b block below.

### 0.3b R0 backend — ADR 0010 / ADR 0011 / FR-1.2 (2026-09-10, Luke)

Three migrations, all additive, all registered in `ALL_MIGRATIONS` in the same change:
`1756900000000-AddRecordNumbering`, `1756910000000-BackfillRecordNumbers`,
`1756920000000-AddUserPractitionerCredential`. `TenantRecordCounter` is registered in
`ALL_ENTITIES` too, even though nothing reads it through a repository — the catalogue is
what the govx/immistack DataSources build their schema from.

**ADR 0010 — client/case numbers.** `universal_entities."recordNumber"` (nullable, partial
UNIQUE per tenant) + `tenant_record_counters` (ENABLE + FORCE RLS, `tenant_isolation`
policy). The claim is ONE statement — `INSERT … ON CONFLICT ("tenantId","series") DO UPDATE
SET "value" = "value" + 1 RETURNING "value"` — in `src/crm/record-identity.ts`, run inside
the same `QueryRunner` transaction as the entity insert. `src/crm/record-numbering.spec.ts`
fires 25 parallel creates and asserts 25 distinct contiguous numbers, and carries a control
test proving the `count()+1` shape collides under the identical conditions.

> **`BillingService.generateInvoiceNumber` (`billing.service.ts:626-630`) still does
> `count()+1` with no lock.** Deliberately untouched — ADR 0010 §1.2 flags it as its own
> ticket. Do not read "numbering is done" as covering invoices.

**Beyond the ADR, flagged for Kyle:** ADR 0010 names only `createEntity` and
`convertEntity`. `ImportService.commit` is a **third** producer of `person`/`organization`
rows, so it numbers them too (`import.service.ts`, in the create branch) — otherwise ADR
0011 §2.2's "every client record has a number" is false for a firm's entire imported client
base. Not in a transaction with the insert there, on purpose: the loop runs up to 5,000
rows and holding one counter row lock across all of them would be worse than the accepted
gap of a failed row burning a number.

**ADR 0011 — record identity, server half only.**
`ConfigPackLoaderService.unnamedSubjectMappings` rejects a pack at LOAD whose
`importMappings[]` targets `person`/`organization`/`lead` with nothing mapped to
`firstName`/`lastName`/`email`. All four shipped mappings pass; `grc.json`'s `vendors_csv`
targets `vendor` and is deliberately out of scope. Search-index title chain is now
name → `recordNumber` → email → phone → `'Unknown'`, and `recordNumber` is indexed as
content so `CS-000042` is typeable into search.

> **The frontend half is NOT done and is Mira's:** `leads.service.ts`'s `toEntityDto` must
> lift `first_name`/`last_name` into the promoted columns, and the ten "Unnamed client"
> render sites need the fallback chain. Until the first lands, every lead is still created
> with `firstName = lastName = null`, and `convertEntity` will not fix it — core is
> forbidden from deriving a name from `verticalAttributes` (ADR 0011 §2.2), so the record
> falls through to its `recordNumber`, which is the designed behaviour and not a bug.

**FR-1.2 — practitioner credential.** `users.practitionerCredential` (varchar 64) +
`practitionerCredentialType` (varchar 32), paired by
`CHK_users_practitioner_credential_paired`. Not on `attributes` (ADR 0001 §3's reasoning:
a free-form bag anyone can drop by forgetting to spread) and not on ADR 0001's
`verticalRoles` tag array (a registration NUMBER is a value, not a pack-vocabulary
member — and that column does not exist yet anyway). Admin-only on `PATCH /iam/users/:id`.
`DirectoryUser.practitionerCredentialVerified` is always `false` and always sent: nothing
checks the number against OMARA/OISC/CICC and no adapter could.

> **Sign-off enforcement is NOT built.** FR-1.2's second sentence — "only a credentialed
> user may sign off advice or lodgement" — needs the whole ADR 0001 §7 chain
> (`requiresSignOff`/`signOffRole` in the pack schema → `PackWorkflowService.materialise` →
> a gate in `executeTransition` → `signedOffBy` in `WorkflowInstance.history[]`), none of
> which exists. ADR 0001's `User.verticalRoles` carrier is unbuilt too. Storing the
> credential is a prerequisite, not the requirement.

### 0.4 Deploying this BREAKS ImmiStack onboarding — read before shipping §0.2

> **`CreateTenantDto.token` is REQUIRED, not optional** (`src/iam/dto/create-tenant.dto.ts`,
> `@IsString() @MinLength(1)`). **`immistack/app/(auth)/onboarding/page.tsx:169` posts to
> `/tenants/signup` without one.** Verified in both trees, 2026-09-10.
>
> **Partially closed later on 2026-09-10 — option 1 is now in progress, not hypothetical.**
> The wizard has been wired to read `?token=` from its own query string, and the invite
> email now points at `/onboarding?token=` rather than `/signup?token=` — **`/signup` does
> not exist in the ImmiStack app, so every invite sent before that fix was a 404 the
> operator saw reported as `delivered: true`** (`mail.service.ts`, `signupInviteUrl`). The
> `APP_URL` fallback also moved off `app.meru.com`, which is NXDOMAIN. Re-verify the wizard
> actually sends the field before deploying the backend; the ordering note below still
> holds.
>
> The moment §0.2 deploys, the ImmiStack self-serve onboarding wizard **400s on submit for
> every user**, and `immistack/middleware.ts` still routes `/onboarding` as a public
> self-serve trial signup. The two changes are in two repos and neither deploys the other, so
> nothing will catch this except this paragraph.
>
> **Three ways forward — pick one deliberately, do not discover it in production:**
>
> 1. **Ship the frontend first.** Collect an invite token in the wizard (query param from the
>    invite email → `firm-profile` step → the `token` field) and deploy ImmiStack before
>    `meru-core`. Ordering matters: the backend accepts an unknown extra field today, because
>    `CreateTenantDto` validation ignores what it does not declare — so a frontend that sends
>    `token` early is harmless, while a backend that requires it early is not.
> 2. **Retire self-serve.** If invite-only is the intended commercial model, remove the
>    `/onboarding` wizard route and its public middleware entry in the same release, so users
>    never reach a form that cannot succeed.
> 3. **Make `token` optional behind a flag,** deploy, then flip the flag — deploy and release
>    as separate decisions. Preferred if the answer to (1) vs (2) is not yet settled, because
>    it makes the change reversible without a redeploy.
>
> **Option 3 is the only one that is reversible after the fact.** Whichever is chosen, it is
> the operator's call, not this document's.

Beyond that: §0.2 changes the **only** self-service route into the product. After it ships,
every new workspace requires a `platform_admin` to mint an invite first. Before deploying:

1. Confirm with the operator that no pending self-signups are mid-flight.
2. Mint invites for any that are.

### 0.5 DEF-1 fallout on the tenancy smoke suite — fixed 2026-09-10

`scripts/smoke/cross-tenant.sh` minted its two probe tenants with a bare `POST
/tenants/signup` and no token. §0.2 made that a 400, so both signups failed, `$TOKA`/`$TOKB`
came back empty, and the script exited at "cannot continue" — **a bootstrap failure printed
above `0 passed, 0 failed`, which reads like a suite with nothing to do rather than one that
could not start.** This is the only endpoint-level "valid token, wrong tenant" suite in the
repo and it went quiet without going red.

Three changes, all in this pass:

- `mktenant()` now logs in as `SWEEP_EMAIL`/`SWEEP_PASSWORD` (the same operator-credential
  convention `scripts/smoke/api-sweep.js` already uses — nothing defaulted) and mints an
  invite per probe address via `POST /tenants/invitations`. `XT_INVITE_TOKEN_A`/`_B` are
  accepted instead, for a runner that holds two short-lived tokens rather than a password.
- Bootstrap failures are now counted as **failures** and print the summary line before
  exiting, so this shape cannot go quiet again.
- **`smoke:tenancy` is now a CI step** (`.github/workflows/ci.yml`, after `rls:verify`).
  It was never wired in, which is why nothing caught the regression. Skips with a
  `::warning::` when `SMOKE_BASE_URL` / `SMOKE_OPERATOR_EMAIL` / `SMOKE_OPERATOR_PASSWORD`
  are unset — a fork must not red-X on a missing secret — but a configured runner that
  fails is a hard gate. **Set those three secrets, or the gate is decorative.**

This depends on `mintSignupInvite` returning the raw token to the caller, which it now does
alongside emailing it (`inviteUrl`, `delivered`). That is also the operator recovery path
when mail is slow or misrouted: before it, the token existed only inside a message nobody in
this system can read back.
3. Run the backend gates in workspace `CLAUDE.md` §9 — **including `npm test`, which now
   runs** (75 suites / 925 tests, ~5–9s).
4. Migrate **before** pushing `main`: Vercel's git integration deploys `meru-core` on push.
5. After deploy, check `/api-json` shows `POST /tenants/invitations` and grep the function log
   for `Nest application successfully started`. A route table is not a boot.

### 0.5 Also uncommitted, non-code

`packages/config-packs/countries/au-immigration.json` → **v2.8.1**: `metadata.workflowConditions`
prose corrected — it still claimed pack transition conditions were never evaluated, which
stopped being true when `compileCondition` landed. Version bumped because the loader ignores a
pack whose version is not strictly greater, so a prose-only edit reaches storage only with a
bump. Two new ADRs on disk: `docs/adr/0010-client-and-case-numbering.md`,
`docs/adr/0011-record-identity-and-unnamed-client-contract.md`.

### 0.6 ADR 0023 D15 — the audit trail's chain lock, reconciler, export fields and `/health/ready` (2026-11-17)

**Uncommitted on branch `wave0/back-online`, not deployed.** What is in the tree, read from the
code on 2026-11-17, not from the ADR:

- **The chain cannot fork (D15 item 3).** `AuditService.logEvent` reads the tip and inserts in
  one transaction that first takes `pg_advisory_xact_lock` on a per-tenant key
  (`auditChainLockKey`: first 8 bytes of SHA-256(`audit_chain:` + tenantId)). Two writes in one
  tenant serialise; different tenants do not wait on each other. The timestamp is taken after the
  lock and forced past the tip's. Bounded with `SET LOCAL lock_timeout = '5s'` and
  `statement_timeout = '15s'`; a timeout (55P03 / 57014) is **503** "Audit log busy — write
  refused, retry", which strict callers already treat as refused. `[NEEDS DATA: 5s/15s are
  proposals, not measured p99s — Anton/Jonas.]` Specs: `src/audit/audit-chain-lock.spec.ts`,
  `audit-chain-lock-timeout.spec.ts`. **Consequence learned the hard way (Owen's gate):** anything
  an unauthenticated caller can trigger must not write to `audit_logs`, or it queues on this lock
  — which is why sign-in attempts moved to `auth_attempts` (§8.1 item 8).
- **The reconciler (D15 item 2).** Job `audit-reconcile`, on the daily tick (the sixteenth job in
  `JOB_CADENCE_MINUTES`, `src/jobs/job-catalogue.ts`). Finds `*.requested` rows older than
  `AUDIT_RECONCILE_AFTER_MINUTES` (default **15**, a bad value falls back loudly) with no row
  sharing their `changeId`, and writes `<x>.reconciled` with `context.outcome` ∈ `applied |
  not_applied | indeterminate`. It never assumes `applied`. **No state reader is registered yet,
  so every outcome today is `indeterminate` / `no_state_reader`.** Runs under `runAsSystem`; every
  read after the candidate scan carries the request row's `tenantId`, and the reconciled row is
  written into that tenant. Each reconciled row is logged at error as the alert
  `[NEEDS DATA: the alert channel — ADR 0023 §8 item 29, Jonas]`.
  `src/audit/audit-reconciler.service.ts`, `audit-reconcile.store.ts`; specs
  `audit-reconciler.spec.ts`, `audit-reconcile-scan.spec.ts`,
  `src/jobs/job-dispatch-audit-reconcile.spec.ts`.
- **Export fields (D13/D15).** CSV and XML audit exports now carry four `context` columns,
  appended after the existing ones so a spreadsheet keeps its layout: `changeId`, `event`,
  `reason`, `impersonatedBy` (structured values as JSON; XML-escaped, so a value cannot forge an
  element). JSON exports already carried the whole row. Spec: `src/audit/audit-export.spec.ts`.
- **`GET /health/ready`.** `@Public()`, runs `SELECT 1`, answers `{status:'ready',database:'up'}`
  or **503** "Database unreachable" (detail logged, not returned). Spec:
  `src/health/health-ready.spec.ts`. **Not yet wired as the probe:** `render.yaml` still sets
  `healthCheckPath: /api/v1/health` — Jonas's call whether to point it at `/health/ready`.
- **Still outstanding from D15**, so nobody reads the above as the whole ADR: item 1's
  `ConflictException` → `no_row_updated` classifier in `auditedChange`, and item 5's
  `{ id, tenantId }` lookup plus conditional update in `verifyMfaSetup`/`setupMfa`. (Item 5's
  "refuse when MFA is already enabled, before the request row" **is** in the tree as of this
  round — §8.1 item 8.)

---

## 1. Scope, measured

Two specifications drive this product: the GovernanceX features report (**174
rows**, marketed as "143 feature modules") and the Qognition immigration BRD
(**117 rows**). Every row was mapped onto the 14 modules, the 4 engines and the
pack schema, then checked against the live deployment.

| Verdict | GovX 174 | BRD 117 |
|---|---|---|
| Live in core | 64 (37%) | 44 (38%) |
| Config-pack authoring only, zero code | 17 | 12 |
| Pack-schema extension + generic evaluator | 15 | 17 |
| Core code, small | 39 | 15 |
| Core code, medium | 13 | 12 |
| Core code, large | 2 | 1 |
| Blocked on a credential only | 10 | 9 |
| Blocked on a commercial/government contract | 7 | 4 |
| Impossible on this deployment | 5 | 1 |
| Should not live in horizontal core | 2 | 5 |

**~47% of both specs is satisfied or needs nothing but JSON.** Only 3 rows out
of 291 are large engineering. The bottleneck was never module count — it was
that the pack schema had no vocabulary for 32 of the rows, so each could only
have been built as vertical code inside `src/`, which is the one thing that
would break the architecture.

**That bottleneck is now cleared: all nine pack arrays ship with their
evaluators** (§3), and the packs are restructured into vertical bases with
country overlays, so adding a country is one small file rather than a copy of
the whole vertical.

### 1.1 What the "143 features" document claims that is not true

A circulating "GovernanceX — Comprehensive Features Report" claims 143 feature
modules and 216 database tables, all operational, on a React 19 / Express /
tRPC / MySQL-TiDB / Drizzle stack. **That does not describe this system.** Meru
is Next.js / NestJS / Postgres-Neon / TypeORM. Of 38 named features checked
against the live spec, 4 had a backing route.

Genuinely absent: WorldCheck, Dow Jones, Finacle, adverse media, PEP, TBML
scoring beyond the current heuristics, price benchmarking, fraud-pattern
matching against history, email A/B testing, voice transcription, biometric
auth, digital certificates.

Nine of the names *do* exist as GovX pages — vendor-dd, control-testing,
risk-workshop, roadmap, knowledge-base, training, turnover, rfi, match-review —
built as UI over the generic `/crm/entities?type=X` resource. That is the
correct architecture, and it is not the described capability.

Five claims are **architecturally impossible on this deployment**, not merely
unbuilt: real-time collaboration, team chat, workspace collaboration, user
presence and collaborative editing all need a held-open connection, and Vercel
functions terminate per invocation.

If that document is being used for scoping or sales, the gap between it and the
running system is large, and the frontend is where a customer sees it.

---

## 2. The API surface

**326 operations across 274 paths, re-verified 2026-09-08** (`curl /api-json`
this session). Was 325/273 on 2026-09-05 — `auth` dropped one path (`POST
/auth/register` removed) and a new `alerts` prefix appeared (+2 paths), not yet
traced to a controller in this pass. The count has moved several times this
year (248/297 on 2026-08-11, 262 after the 2026-08-22 gap closures, 272/324 on
2026-08-25, 325/273 on 2026-09-05) — re-query `/api-json` rather than quoting a
number from any document, including this one. Nothing built against an earlier
surface breaks; additions have been additive throughout.

Added: `POST /crm/entities/:id/convert`, `GET /documents/templates`,
`POST /documents/generate/:templateKey`, `GET /analytics/trends/:kpiKey`,
`GET /payments/plans`, `POST /payments/schedule`, `GET /iam/users/directory`,
`GET /crm/entities/export`, and `GET`/`POST /crm/entities/:id/acceptance`.
`GET /tasks` gained `?page`/`?limit` and `GET /tasks/calendar/events` gained
`?scope` — both additive, and `data` is still the array.

### 2.0 Storage is broken in production, and it is not new

`POST /documents/upload` returns **500** —
`{"code":"MER-SRV-0001","message":"timeout exceeded when trying to connect"}` —
because no AWS credentials are configured. `meru-core-fe` lists that route as
wired and working, so this had gone unnoticed. `POST /documents/generate/:key`
without `?store=true` is unaffected and returns real PDF bytes; `?store=true`
inherits the same failure. Belongs on the credentials list in §5, not the code
list in §4.

### 2.1 What the 2026-08-11 validation pass found

Every claim in `BACKEND-HANDOFF.md` and the frontend's
`IMMISTACK-BACKEND-REQUESTS.md` was re-tested over HTTP against production. All
six contract defects the frontend reported reproduced and are fixed. Two defects
nobody had reported were found and fixed, and both were live:

1. **A `client` token read other clients' message bodies.** `/communications/*`
   was tenant-scoped, not user-scoped — the third instance of that shape after
   CRM and payments, so the check now lives in `ThreadService`.
2. **`notification-dispatch` had been dead for 34 hours.** One row with an
   address in the uuid `recipientId` column threw inside the sweep, the throw
   escaped the loop, and because the poison row is read first on every run no
   notification was delivered for any tenant.

Two documented claims turned out to be wrong and are corrected here:

- **`verticalAttributes` merged only one level deep.** BACKEND-HANDOFF said
  "merges"; the frontend said "replaces". Each was right about a different
  depth, and nested siblings were being erased. Now a real deep merge.
- **Screening escalated on noise.** An invented name scored `critical` with a
  "file a SAR" recommendation off one 0.86 match against a *vessel*. Worse, no
  genuine designation ever reached the `alert` band, so the severity distinction
  the docs describe was one the engine could not draw. Both fixed; measured
  before and after against the real 31,579 entries.

Added: pack navigation and dashboards (4), communications threads (5), record
comments (3), entity relations and blockers (4), scoring (2), import (2), TAT
(2). Three existing endpoints gained fields additively:
`watchlist-status.lists[]`, `provenance` on every regulator response, and
`threadKey`/`direction` on notifications. The frontend contract for all of it is
`meru-core-fe/BACKEND-CHANGES-2026-08-11.md`.

Counts by prefix (pre-deploy figures, for shape rather than precision):

| Prefix | Routes | Prefix | Routes |
|---|---|---|---|
| `integrations` | 45 | `notifications` | 12 |
| `auth` | 16 | `billing` | 12 |
| `tasks` | 15 | `analytics` | 11 |
| `storage` | 15 | `crm` | 9 |
| `elasticsearch` | 15 | `workflows` | 8 |
| `tenants` | 14 | `engines` | 8 |
| `config-packs` | 14 | `orchestration` | 7 |
| `queue` | 13 | `jobs` | 7 |
| `forms` | 13 | `audit` | 7 |
| `documents` | 13 | `payments` | 5 |
| | | `communications` | 5 |

`npm run smoke:sweep` walks the whole OpenAPI document against a live instance:
auth posture on every operation, envelope shape and 5xx on reads, junk-body
validation on writes, and literal/param route shadowing. It exits non-zero on
any failure, so it gates a deploy.

### 2.2 The 2026-09-05 validation pass — Anton's security baseline + Owen's CRUD suite

Not yet deployed (see header). Fixed on `fix/crm-entity-actor-scoping`, pending
Owen's re-gate and merge:

1. **Unauthenticated `GET /api/__diag`** returned exact secret **lengths** with
   no guard, and `?db=1`/`?boot=1` opened a live DB connection or a full app
   bootstrap, both unauthenticated, both in production. Gated; see CLAUDE.md §8.6.
2. **No rate limiting on `/auth/*` in `api/index.js`**, the file Vercel actually
   serves — `main.ts` had a limiter that never ran in production. Interim
   in-memory limiter added; durable fix is Upstash per ADR 0004.
3. **`/tasks` has no `@Roles` and no user-scoping** — a `client`-role JWT reads
   every task in the tenant. **Not yet fixed** — tracked as Luke E-8 / ADR 0007,
   the fourth instance of this class after `/crm/entities`, `/payments` and
   `/communications/threads`.
4. **`AddInboundWebhooks` migration on disk, missing from `ALL_MIGRATIONS`** —
   the fourth recurrence of this exact bug in this file. Registered.
5. **Regulator adapters not gated by vertical/tenant enablement** — fixed, along
   with honest adapter-health and AI-capability reporting.
6. **AI-insight reads scoped to tenant only** — orchestration now scopes to the
   acting user, with a spec.
7. **`documents.service.ts:535` unguarded `currentVersionId` null** → 500 — fixed
   with a null guard and a reversible migration relaxing the NOT NULL constraint.
8. **`POST /auth/register` removed**, not repaired — it was `@Public()`, keyed on
   a guessable tenant slug, and a "fixed" version would have let anyone
   self-provision into another firm's or bank's tenant. `POST /tenants/signup`
   and `POST /iam/users/invite` are the two supported paths; no product app has
   ever called `/auth/register`.

**Owen's CRUD suite (`tools/sweep/crud.mjs`), 80 checks, 62 PASS / 4 FAIL / 1
REVIEW / 8 BLOCKED-BY-CREDENTIAL / 3 NO-ROUTE:**

- ~~No invite/reset token reachable without `RESEND_API_KEY`~~ — **`RESEND_API_KEY` and
  `RESEND_FROM` are now set on Production** (confirmed 2026-09-08). Staff and client roles can
  now be created via the invite flow, so **client-thread cross-client isolation** is no longer
  blocked on a credential — it is simply **not yet re-run**. Top priority.
- `POST /documents/upload` → **500 after a connection timeout**
  (`MER-SRV-0001`) in production, not the clean 503 the current source
  suggests — Luke confirmed the upload-timeout does **not** reproduce from
  source (drivers require full creds; the registry throws 503 synchronously),
  so **production is a stale deploy**, not a live defect in this tree.
- `GET /health/capabilities` answers 200 to `firm_admin`; spec says 403 — the
  `@Roles()` decorator on that route has no `@UseGuards`, so the check is inert
  (Kyle, ADR 0007).
- `/analytics` renders `$0.00` on an aborted `GET /billing/metrics` — confirmed
  live, matches the safety-rule violation class in `meru-core-fe`.
- No `DELETE /tenants/:id` — two `sweep-pilot-*` test tenants are stuck
  `suspended` with no way to remove them.
  `TenantProvisioningService.deleteTenant` exists, unwired, with an incomplete
  hard-purge branch; `TenantStatus.DELETED` and a unique slug index already
  exist, so wiring it needs no new migration.
- No task reopen/delete route; `PUT /tasks/:id` accepts no `status`.
- `POST /tenant/settings` 400s with no `fields` sent, though the spec marks
  nothing required.

**`pnpm audit --prod` (Anton, 2026-09-05):** meru-core 28 high / 31 moderate / 5
low / 0 critical — `multer@1.4.5-lts.2` (3 DoS advisories, the exact package
behind upload), `@nestjs/core@11.1.12` (output-injection range), `typeorm@0.3.28`
(MySQL-specific SQLi advisory, lower practical risk on Postgres). All fixable by
a version bump; re-run `check:cjs` and the full suite after each.

### 2.3 Document encryption — known defects, not fixed here (2026-11-17)

Anton's sign-off found the platform `DOCUMENT_ENCRYPTION_KEY` stored in clear in
`document_versions."encryptionKey"` and returned by the version read routes. That
leak is closed on `wave0/back-online`, **not deployed**: the key is no
longer written, the column is `select: false`, the three read paths map it out
(`toVersionView`, `src/documents/documents.service.ts`), and migration
`1757400000000-NullDocumentVersionEncryptionKeys` NULLs the stored copies (**not
yet run; one-way — `down()` restores nothing**). It refuses to run under a role
without BYPASSRLS — `document_versions` has FORCE RLS, so under `meru_app` the
UPDATE would match nothing and report success — and throws if any key is still
stored afterwards. Run it as the owner role (`DATABASE_URL`). Spec:
`src/documents/document-version-key.spec.ts`.

**Treat the key as exposed.** Any authenticated user who could read one encrypted
document could read it back. **It cannot be rotated safely yet** — see the first
row below.

The one-off replacement on the move to Render is a **forced re-key, not a rotation**
(nobody holds the old key); the ruling and what it orphans are in
[`docs/runbooks/render-deploy.md`](docs/runbooks/render-deploy.md) §1, "Ruling on the
document key".

The wider design is broken, and that redesign was deliberately **not** started:

| Defect | Where | Consequence |
|---|---|---|
| One platform-wide key, no key identifier per version | `DocumentsService.encryptFile` (key from `getEncryptionKey`); `DocumentVersion` has no key-id column | Every tenant's encrypted documents are under one key. Rotating `DOCUMENT_ENCRYPTION_KEY` orphans every file encrypted under the old one, because nothing records which key a version used. Needs per-tenant envelope keys plus a key id on the version |
| **Encrypted documents cannot be read back through the product** | `DocumentsService.decryptFile` has **no caller**; `DocumentsService.downloadUrl` returns `StorageService.signedReadUrl` for the stored object as-is | A `standard`/`high` document downloads as ciphertext (`iv ‖ authTag ‖ data`). No route decrypts |
| Key derivation mismatch | `encryptFile` derives `scryptSync(secret, 'salt', 32)`; `decryptFile` expects `Buffer.from(key, 'base64')` | Even wired up, decryption with the configured secret would not reproduce the encryption key |
| Literal salt | `encryptFile`'s `scryptSync` call — the constant string `'salt'` | The salt adds nothing. A fixed salt has to be a migration with the key-id work, or existing files become unreadable |
| The presigned-upload path never encrypts | `DocumentsService.create` writes `encryption: DocumentEncryption.NONE` and copies the caller's `requiredEncryption` | Bytes go browser → bucket, and the server never sees them. A document "requiring" encryption is stored in plaintext; a later `DocumentsService.createNewVersion` on it **does** encrypt (it calls `encryptFile`), so one document can hold mixed plaintext and ciphertext versions |

Today the literal key fallbacks are gone (`getEncryptionKey` is `getOrThrow`;
`configuration().documents.encryptionKey` no longer exists). The only committed
default left is the Joi non-production default in `src/config/configuration.ts`,
which production refuses at boot **only when `NODE_ENV=production`**. A production
host without that variable would encrypt under it.

---

## 3. Shipped, and what each one actually fixed

### 3.0 2026-08-22 — the six gap closures

All verified by `pnpm build`, `pnpm check:cjs`, `pnpm test` (38 suites / 548).

| Gap | What shipped | Where |
|---|---|---|
| Pack `workflows[]` inert | `PackWorkflowService.materialise` → real `workflows` rows; `GET /workflows/pack`, `POST /workflows/pack/materialise` (firm/platform admin, idempotent). Step `condition` strings compile to JsonLogic (`compileCondition`, no eval); `evaluateConditions` evaluates `conditions.jsonLogic` via `RuleEvaluatorService`; an uncompilable condition is `conditions.unevaluable` and **never opens**. | `src/workflow/services/pack-workflow.service.ts`, `pack-condition.ts` |
| Country pins ignored on reads | `VerticalPackService.forVertical` honours the ambient tenant's active, same-vertical pin; base pack otherwise | `src/tenant/services/vertical-pack.service.ts` |
| `rules[]` read by nobody | `PackRuleService.evaluate` → `GET /crm/entities/:id/rules`. Read-only; `skipped` = unknown, not passed | `src/rules/pack-rule.service.ts` |
| Entitlements cosmetic | `ModuleCode` (additive), `@RequiresModule`, `ModuleEntitlementGuard` → 402 `MER-TENANT-0006`. Trade + vessel routes only; pre-vocabulary grants pass ungated | `src/iam/entitlements/` |
| No tenant-domain resolution | public `GET /tenants/resolve?host=` | `tenant-provisioning.{controller,service}.ts` |
| Search never hit Elasticsearch | `SearchService` mirrors writes and queries ES when `ElasticsearchService.available`; Postgres ILIKE fallback, same shape. `ELASTICSEARCH_HOST` is **unset on Vercel**, so production is still on Postgres | `src/search/search.service.ts` |

Live at **262 paths** after the 2026-08-22 deploy. Two import cycles bit on
the first attempt (FUNCTION_INVOCATION_FAILED on every route for ~40 min):
`CrmModule → RulesModule → Tasks → Documents → Crm`, and
`SearchModule → ElasticsearchModule → IamModule → … → Search`. Both fixed
with leaf modules (`PackRuleModule`, `ElasticsearchCoreModule`). **Boot the
compiled app locally before deploying** — `SKIP_CONFIG_PACK_LOADER=true
JWT_SECRET=x node dist/src/main.js` and grep for
`Nest application successfully started`; unit tests do not build the graph.

### 3.0b 2026-08-22, second pass — contracts, messaging, inbound webhooks

| Was | Now | Where |
|---|---|---|
| `paymentPlans[].stages[].atStep` pointed at `482-tss` step ids inside a pack whose lifecycle is `wf_visa_matter`, so `arrearsBlocking` never matched — the "freeze on non-payment" gate was silently inert | Loader **rejects** a resolved pack with a fee or stage `atStep` naming no `workflows[].steps[].id` (`danglingStepReferences`, spec-guarded). AU overlay **2.4.0** re-points `staged_482` and the four stage-gated fees at `signup_payment` / `lodgement_fee` / `decision` / `document_request` | `config-pack-loader.service.ts`, `countries/au-immigration.json` |
| `GET /search` returned `{results,total}` for a blank query and a bare array otherwise | Always `{results, total}`; `SearchResponseDto` in the spec. `total` is the count returned, bounded by `limit` | `src/search/` |
| `GET /documents/checklist` declared no response schema; `outstandingRequired` was `0` with no `entityId` | `ChecklistResponseDto`; `outstandingRequired: null` when unknown. `uploaded` / `applies` nullability documented | `src/documents/dto/checklist-response.dto.ts` |
| `POST /tasks/calendar/sync/:provider` → 200 `{success:false}` | **501** `MER-SRV-0501` | `task.service.ts` |
| Sequences had no HTTP surface | `GET /messaging/sequences` (pack definitions + live enrolment counts), `GET /messaging/sequences/:key/enrolments?status=`, `POST …/enrolments/:entityId` (enrol now; first step goes out on the next fast tick), `POST …/stop`, `GET /messaging/templates`, `POST /messaging/templates/:key/preview` (renders without sending; returns `unrendered[]`). Firm roles only | `src/notifications/messaging.controller.ts` |
| No inbound webhook receiver — Stripe's was the only inbound route | `POST /webhooks/endpoints` (firm/platform admin; `secret` returned **once**) · `GET /webhooks/endpoints` · `PATCH`/`DELETE` · `GET /webhooks/events`. Public `POST /webhooks/inbound/:endpointId` verifies `hmac-sha256-hex` / `hmac-sha256-base64` / `bearer-token` over the raw body, stores the delivery under the endpoint's tenant, emits **`webhook.inbound.received`** (`InboundWebhookReceivedPayload`) for a consumer to act on, answers 401 on a bad signature (stored as `rejected`). Scheme `none` → `signatureValid: null` — **unverified, never verified**. Two new tables, RLS ENABLE+FORCE; migration `1756300000000` | `src/webhooks/` |

Nothing here is wired to a consumer yet: a signature-provider adapter or a Cal.com sync is an `@OnEvent('webhook.inbound.received')` listener that reads `body` and acts. That is the seam; the receiver does not interpret.

### 3.0c 2026-09-02 — `harden/authz-golive`: one access model, extended past CRM

`src/common/access.ts` (`Actor`, `scopeOf` → `god | tenant | own`) shipped 2026-08-22
(`75ed8ed`) for documents and storage and, before this branch, was imported by exactly those
two services. This branch is not a list of bugs; it is that access model reaching the other
places the same shape was sitting, closing a class rather than an instance.

**New: `src/crm/crm-access.service.ts`.** CRM's own private `clientScoped()` helper had
existed since `/crm/entities` list/export were narrowed, but every by-id route —
`getEntity`, `updateEntity`, `convertEntity`, comments, acceptance, relations — reached
`CrmService` / `CommentService` / `AcceptanceService` / `EntityRelationService` methods that
took no actor at all. A `client` token that knew or guessed a UUID could read, and in several
cases modify, any other applicant's case — status, assignee, `verticalAttributes`, which on
ImmiStack is where passport and visa data lives. **This is the fifth instance** of the shape
`meru/CLAUDE.md` §16 already tracks — its own "document access control was a no-op" entry
already called itself the fourth instance, after `/crm/entities` (list only), `/payments` and
`/communications/threads` — the first one found on a resource that already had the fix
half-applied.

The fix pattern, repeated across every file below:

- `actor: Actor` is a **required** parameter, never optional. An optional actor a caller could
  forget to pass is the same bug with extra steps — the point is that the compiler now finds
  every call site.
- `own` scope is **read-only** everywhere it appears. A client's actual state changes —
  approving a draft, accepting a cost agreement, advancing a stage — go through named routes
  (`/acceptance`, `/convert`, a workflow transition) that carry their own audit trail, never a
  generic PATCH.
- Unreadable → **404, not 403.** A 403 confirms the id exists, and record ids travel in
  checklists and email links.
- `CommentService.remove` keys deletion on the **comment's author**, not the parent record's
  assignee — a client may delete their own message and nothing else.

Extended to: `crm.service.ts`, `crm.controller.ts`, `comment.service.ts`,
`acceptance.service.ts`, `entity-relation.service.ts` (CRM); `task.service.ts`,
`task.controller.ts`; `queue.controller.ts`; `search.service.ts`, `search.controller.ts`,
`elasticsearch.controller.ts`; `form.controller.ts`; `workflow.service.ts`,
`workflow.controller.ts`; `audit.controller.ts`; `billing.controller.ts`;
`notifications.controller.ts`; `analytics.controller.ts`; `orchestration.controller.ts`;
`ai.service.ts`; `tenant-id.decorator.ts`.

Specifics worth keeping:

- `?includeInternal=true` on `GET /crm/entities/:id/comments` used to be read straight off the
  query string with no role check — any client could ask for, and receive, the firm's private
  file notes on any case they could reach. It is now `&&`-ed with
  `CrmAccessService.mayReadInternalNotes(actor)` inside the service, not the controller.
- `SearchService.indexEntityData` used to trust the request body's `entity.tenantId`
  outright, and the dedup lookup matched on `searchableId` alone with no `tenantId` in the
  `WHERE` — a cross-tenant overwrite primitive on `POST /search/index/entity` and
  `/search/index/bulk`. `search_index`'s RLS policy is `cmd=ALL` with both `USING` and
  `WITH CHECK`, which is why this was a contained bug and not a live cross-tenant write —
  Postgres rejected the insert. **Do not read that as licence to trust body input**: the
  controller now derives `tenantId` server-side and passes it as `overrideTenantId`; every
  internal caller (CRM, tasks, workflow, documents, forms) is unaffected because none of them
  pass it and `entity.tenantId` is already server-derived.
- `POST /search/semantic` now 503s with `unavailableReason: 'embedding_pipeline_not_configured'`
  instead of returning a fabricated HTTP 200 off a zero-vector cosine similarity.
- `TenantId` decorator's `|| request.headers['x-tenant-id']` fallback is deleted. The JWT
  claim is non-nullable today so this never actually fired in production, but a
  caller-controlled header as a tenant-identity fallback was a cross-tenant escape waiting for
  a token minted before the claim existed. Grepped first: nothing else in `src/` read the
  header back out for tenant resolution — only CORS logging in `main.ts` and Swagger's
  documentation of it as accepted; the header itself is untouched.
- `AiService.gatherCrossModuleContext` used the unscoped `findEntityById` to pull CRM context
  into an AI prompt; it now calls the tenant-scoped, actor-checked `getEntity(id, tenantId,
  SYSTEM_ACTOR)` and degrades to "no CRM context" on a cross-tenant or deleted id rather than
  aborting the rest of the gather.

**Two compensating checks, recorded as handoff, not as closed.** Both are cross-*tenant*, not
merely cross-user, and both were fixed at the controller because the owning service file was
outside this pass's scope:

1. `src/forms/form-builder.service.ts` — `getSubmission(id)` takes **no `tenantId` at all**.
   `form.controller.ts` now fetches then checks `tenantId`/`submittedBy` and 404s
   (`assertSubmissionReadable`). The correct fix is `(id, tenantId, actor)` on the
   `DocumentAccessService` model — the controller-level check is a stopgap, not the fix.
2. `src/billing/billing.service.ts` — `getCreditBalance(subscriptionId)` and
   `generateInvoice(subscriptionId, …)` take no `tenantId`. `billing.controller.ts`
   compensates by calling the tenant-scoped `getSubscription(id, tenantId)` first and
   discarding the result. Same handoff: move the `tenantId` parameter onto the two billing
   methods themselves.

**Found, and deliberately left open — do not re-discover these as new:**

- `workflow.service.ts` `listInstances` / `listWorkflows` are still tenant-scoped only — same
  bug shape `getInstance` had before this branch, not yet fixed.
- `orchestration.controller.ts` `GET search/intelligent` and `GET entity/:id/insights` read
  tenant-wide with no ownership scoping and no `@Roles` gate — `POST agents/:id/run` and
  `GET events` in the same controller got one on this branch, these two did not.
- `SearchService.indexEntityData` always writes `SearchableType.ENTITY` regardless of caller;
  non-CRM callers (tasks, workflow, documents, forms) pass a wrapper object with no `.id`, so
  `searchableId` lands `undefined` for those writes. Pre-existing, not introduced or fixed
  here.
- `src/storage/providers/supabase.provider.spec.ts` fails a plain `tsc --noEmit -p
  tsconfig.json` — five methods referenced on `SupabaseStorageProvider` that do not exist on
  the type (`initiateMultipartUpload`, `completeMultipartUpload`, `abortMultipartUpload`,
  `getPresignedUrlForPart`, `changeStorageClass`), plus two mock-shape mismatches. **Verified
  pre-existing on this branch's base** — `git status` shows `src/storage/` untouched on
  `harden/authz-golive`. It is invisible to CI because `tsconfig.build.json` excludes
  `**/*spec.ts`, so `npm run build` never runs the check that would catch it. This is a
  handoff, not something this branch introduced or fixed.

**Also confirmed, not a regression:** every billing route (`createPlan`, `getPlans`,
`createSubscription`, `getSubscription`, `recordUsage`, `addCredits`, `getCreditBalance`,
`generateInvoice`, `getMetrics`) gained `@Roles(STAFF, FIRM_ADMIN)` on this branch —
previously reachable by any authenticated tenant user, including `client`.

### 3.1 The nine pack arrays (Layer 4 → Layer 1)

| Array | Evaluator | Fixed |
|---|---|---|
| `prompts[]` | pack-before-DB resolver | `/ai/execute` returned **HTTP 500** for every tenant — `ai_prompts` was empty and unseeded |
| `rules[]` | `RuleEvaluatorService` | three condition languages that would have disagreed about `null` |
| `alertRules[]` | `AlertRuleService` sweep | 11 separately-named alert features become one loop |
| `messaging.*` | `SequenceRunnerService` | 8 email-automation rows; `notification_templates` was empty too |
| `fees[]`, `paymentPlans[]` | schedule expander + WF payment gate | EMI, gov-fee/disbursement provenance, case freeze on non-payment |
| `scoringModels[]` | `ScoringEngine` | lead scoring, visa recommendation, risk scoring — one weighted sum |
| `relationships[]` | `entity_relations` + traversal | "what blocks this?" was unanswerable; the old jsonb column read one way only |
| `navigation[]`, `dashboards[]` | `PackUiService`, `PackDashboardService` | three hardcoded sidebars; KPIs that declared a target and computed nothing |
| `importMappings[]` | `ImportService` | no way to bring a firm's existing book of clients in at all |

**All nine ship.**

Packs are at **v2.1.0** and restructured into vertical bases + country
overlays: `verticals/{grc,immigration}.json` plus `countries/{ae,sa,qa,bh}-grc`
and `countries/{au,ca,uk,nz}-immigration` — **ten packs**. GRC carries 11 entity
types (including `obligation` and `breach`, which existed in the code enum and
in no pack); immigration carries 6, where it previously declared **zero** —
the single reason that portal needed ~30 hardcoded pages. Twelve country
workflows.

### 3.2 Tenant isolation

Implemented and verified end to end: `meru_app` non-`BYPASSRLS` role,
`ENABLE`+`FORCE` RLS, connection-level tenant binding, `npm run rls:verify` passing 10/10
against Neon. See CLAUDE.md §5.1.

**Measured against the live database 2026-09-02: 63 of 64 public tables carry RLS.** The
single exception is `migrations` — TypeORM's own bookkeeping table, no `tenantId` column,
correctly excluded. The table count moves as tables are added; **measure it, do not quote
it** — this doc previously said "51 tables" and undercounted.

### 3.3 Screening

31,579 entries per database — OFAC SDN 19,199 · EU CFSP 6,234 · UK OFSI 5,135 ·
UN Consolidated 1,011. `GET /engines/screening/watchlist-status` reports the
per-list inventory and last ingest, and names any feed not re-confirmed in 14
days as stale.

Two parser traps worth remembering, both silent:

- EU marks people `<subjectType code="person" classificationCode="P"/>`.
  Matching `code="P"` matches nothing and files every designated person as an
  organization — they still screen, so nothing looks broken.
- UK publishes one row per **alias** keyed by `Group ID`. Left unfolded, one
  person is six rows and one true match looks like six hits. Its real header is
  on the second line, and gov.uk asset URLs carry an attachment id that changes
  every publication — use OFSI's blob storage.

**The defect that only real data exposed:** with `watchlist_entries` empty,
screening had never been exercised. Once 20k rows landed, *every invented name
screened as `escalated`* — a Double Metaphone match awarded a flat 0.85, exactly
the threshold. Phonetic agreement is now corroboration only, gated behind a
Levenshtein floor (not Jaro-Winkler, whose prefix bonus cannot separate
"Margarethe Vandersloot"/"MARGARITA 1" from "mohammed ali"/"muhammad ali").
0/12 invented names flag; 40/40 real designations still hit; p95 104ms.

> **The lesson generalises: a feature whose data source is empty has not been
> tested, only executed.** It was true of `watchlist_entries`, then of
> `ai_prompts` and `notification_templates`.

### 3.4 Communications

`GET /communications/threads` — the frontend's top ask for two cycles. COM was a
one-way delivery log with no key to group on, so two ImmiStack inboxes were
stubbed, one of which had shipped a fabricated mailbox. Threads are
`channel:counterparty`, case-folded, backfilled across history with the
identical derivation in SQL; replies and new messages go out through the same
dispatcher as everything else, so a send is *recorded* even with no transport
configured.

### 3.5 Integration provenance

Every adapter response now carries `provenance: { sandbox, adapterId, regulator,
requestId, latencyMs, retrievedAt }`. The flag existed on `AdapterResponse` all
along and the controller dropped it on success, so a sandbox visa status and a
live one were byte-identical over HTTP. **Every regulator connector is still
SANDBOX** — going live needs licensing, not code (§6).

### 3.6 Sessions

Revoking a session now invalidates its access token within 60 seconds (cached
check in `JwtStrategy`). Previously logout revoked the row and nothing read it,
so the token stayed good for up to an hour — which is why `POST /auth/logout-all`
was being recommended for a suspected compromise. Refresh-token rotation was
already correctly single-use via a conditional `revokedAt IS NULL` UPDATE.

---

## 4. Not built yet, in priority order

### 4.1 Core work, no external dependency

| Item | Rows unblocked | Note |
|---|---|---|

| **Storage drivers** | 2 | Google Drive, Azure Blob; the provider interface is already right |

| **CRM importers** | 3 | HubSpot / Zoho / Salesforce — three OAuth apps, one per importer |
| **Email analytics** | 3 | delivery/open/click events, A/B assignment |
| **Fraud pattern store** | 1 | cross-tenant duplicate hashing exists; no history to match against |
| **WebAuthn / passkeys** | 1 | server-side challenge store |
| **Consultation booking** | 1 | calendar events exist; no bookable-slot model |

Shipped since the last revision of this table: the import pipeline, **XLSX import** (`ImportService.parseXlsx`, same parse → map → dry-run → commit path as CSV; `importMappings[].source` now branches on format), SLA
escalation actions, TAT recording and analytics, generic comments, outbound
webhooks, retention enforcement, **document generation** (`documentTemplates[]`
→ `pdf-lib`, a tenth Layer 4 array) and **trend analysis**
(`GET /analytics/trends/:kpiKey`).

### 4.2 Pack authoring — not engineering

This is where the immigration BRD actually lives, and it needs a domain author.

Done: immigration `entityTypes` (6), GRC `obligation`/`breach`, and the AU / CA
/ UK / NZ and AE / SA / QA / BH overlays with thirteen country workflows (AU 5, CA 3, UK 3, NZ 2; the four GRC overlays define none).

Still to author, and it is domain work rather than engineering:

- ~~Per-subclass document checklists~~ — **done.** `documentTypes[]` gained
  `appliesWhen` (JsonLogic), so one pack expresses 21 requirements that resolve
  to 11 for a 482, 10 for a 500, 12 for a 485, and 4 for a 600 visitor. A minor
  on a 500 additionally needs guardian consent; a 482 with dependents needs
  relationship evidence. Verified by resolving each.
- ~~Country-specific `alertRules`~~ — **done for AU/CA/UK/NZ**, 13 rules.
  **They still need a registered practitioner's sign-off per jurisdiction**
  before a firm relies on them; each pack records that in
  `metadata.alertRulesReview`. Every rule warns earlier than the deadline it
  watches, so a wrong threshold surfaces work sooner rather than missing it.
- **Health, tax, labour and education verticals**, if those are still on the
  roadmap. Each is one base pack.

### 4.2b Answered: should the visa lifecycle be a workflow?

**Yes.** The frontend asked, having implemented 13 stages in
`verticalAttributes.matter.stage`, and it is the right question — a stage stored
as a loose attribute has no transition rules, no SLA clock and no audit of who
moved it.

`wf_visa_matter` is now authored in `au-immigration.json` with the frontend's own
stage ids, so migration is a mapping exercise rather than a rewrite:

```
intake → cost_agreement → signup_payment → portal_access → document_request
→ [health_insurance] → drafting → client_approval → [apf] → lodgement_fee
→ lodged → decision → closed, with art_review branching off a refusal
```

**Resolved 2026-08-22.** Step `condition` strings now compile to JsonLogic
(`pack-condition.ts`) and evaluate through `RuleEvaluatorService`; the pack
workflow materialises via `POST /workflows/pack/materialise` (§3.0). The
paragraph below is kept as history of why it mattered.

~~**One thing blocks a clean migration, and it is a real gap:** no pack-declared
transition condition has ever been evaluated.~~ The pack schema types
`transitions[].condition` as a *string*, while `WorkflowService.evaluateConditions`
reads a structured `{operator, rules[]}` object that no pack ever supplies. So the
two conditional branches — `health_insurance` for 500/485, `apf` for anything but
500/600 — are recorded as prose in the pack and must be chosen by the caller. A UI
must not present them as automatic.

Fixing it means accepting JsonLogic on a transition and routing it through
`RuleEvaluatorService`, which is what every other conditional in a pack already
uses. Until then the workflow is a correct skeleton with manual branching.

### 4.3 Decisions needed from the business

| # | Decision | Recommendation |
|---|---|---|
| 1 | Realtime host for chat/presence/collaboration | **Ably** — no infra to run, works alongside serverless; five rows are not worth a second deployment target |
| 2 | Scheduler | **Upstash QStash** or cron-job.org — per-minute, retries, signed requests |
| 3 | Marketing module | **Do not build one.** Newsletters are `messaging.sequences[]`; SEO and social are not regulatory plumbing |
| 4 | AWS migration (BRD §18) | **Stay on Vercel + Neon**; revisit when a contract requires residency Neon cannot give |
| 5 | OCR | **Cloud Vision** — Tesseract on serverless is a bad fit for large scans |

---

## 5. Credentials — nothing works without these

**Free, already yours, just unset.** This is the cheapest work available
anywhere on the list. Golden rule (operator decision, 2026-09-05): **Vercel ·
Neon Postgres · Neon Auth (post-pilot) · DeepSeek · Upstash Redis.**

> **Correction (Jonas, 2026-09-08): `RESEND_API_KEY` and `RESEND_FROM` are now set on
> Production**, confirmed by running `vercel env ls production --scope
> qognitionagencys-projects` myself this session — both show `1d ago`. **This was "the
> largest single blocker" as of 2026-09-05; it no longer is.** Invites can now be sent, so
> `POST /iam/users/invite` no longer dead-ends at a log-only link. The row below is corrected
> and moved out of the blocking set. **Nothing in this section's remaining rows has changed** —
> `STRIPE_SECRET_KEY`, `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY` and `OPENAI_API_KEY` are still
> genuinely unset, re-confirmed in the same `vercel env ls` run.

**Vercel Production, full 25-var list, `vercel env ls production` re-run 2026-09-08:**
`RESEND_FROM, RESEND_API_KEY, CREDENTIALS_ENCRYPTION_KEY, IMMISTACK_DB_APP_URL,
IMMISTACK_DB_URL, GOVX_DB_APP_URL, GOVX_DB_URL, CRON_SECRET, CORS_ALLOWED_ORIGINS,
DATABASE_APP_URL, RATE_LIMIT_MAX_BANKING, RATE_LIMIT_MAX_IMMIGRATION,
RATE_LIMIT_MAX_GLOBAL, RATE_LIMIT_TTL_MS, BASE_DOMAIN, MAX_FILE_SIZE,
DOCUMENT_ENCRYPTION_KEY, AWS_REGION, SKIP_CONFIG_PACK_LOADER, VERTICAL,
NODE_ENV, JWT_EXPIRATION, JWT_SECRET, DATABASE_NAME, DATABASE_URL`. Every one
of these is read somewhere in `src`; none is set-but-unread. (23 on 2026-09-05
+ the 2 Resend vars added since = 25.)

**Set, no longer a blocker:** `RESEND_API_KEY`, `RESEND_FROM` (the code reads `RESEND_FROM`;
`MAIL_FROM` does nothing and is read by nothing). `POST /iam/users/invite` can now deliver.
Whether delivery is actually succeeding end-to-end (a real inbox receiving the mail, not just
the API accepting the send) is `[UNVERIFIED: end-to-end invite delivery]` — not checked this
session, no test inbox available here.

| Variable | For | Consequence today |
|---|---|---|
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, three price IDs | BILL | `/billing/checkout` → clean 503. **Test mode first** |
| `DEEPSEEK_API_KEY` (golden rule; ADR 0003) or `AI_BASE_URL`/`AI_API_KEY`/`AI_DEFAULT_MODEL`, else `OPENAI_API_KEY` | AI, OCR, radar | every AI feature disabled. **None of `DEEPSEEK_API_KEY`, `AI_BASE_URL`, `AI_API_KEY`, `AI_DEFAULT_MODEL` is read anywhere in `src` today** — re-grepped each name individually 2026-09-08 (word-boundary, to avoid `AI_API_KEY` false-matching as a substring of `OPENAI_API_KEY`): zero hits, full stop, not even in a comment. Setting any of them has **zero effect**. The platform fallback reads only `OPENAI_API_KEY` (`ai.service.ts:131`), which is also unset. ADR 0003 is the target, not shipped wiring |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (never the anon key), `SUPABASE_STORAGE_BUCKET` (optional, defaults `meru-documents`, bucket must be **private**) | DOC | `POST /documents/upload` → clean **503** naming the missing vars. **Operator has chosen Supabase over S3** (fewer required vars: 2 vs S3's 3, defaulted bucket name); `StorageDriverRegistry` also has a real S3 driver, registered only when its own 3 vars are present. Today **neither is configured** — only `AWS_REGION` is set. The service-role key bypasses Supabase RLS — CLAUDE.md §5.1b |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (golden rule; ADR 0004) + a QStash token | rate limiting, refresh-token revocation, idempotency, the minute scheduler | none set, none exist in the Vercel var list at all today, and **`UPSTASH_*` is read by nothing in `src`** (re-grepped 2026-09-08: `grep -rn "UPSTASH" src` — zero hits, anywhere) — setting these today has zero effect until ADR 0004 ships. The queue/rate-limit code reads `REDIS_HOST` (`src/config/configuration.ts:137-138`), not an Upstash var. An interim in-memory rate limiter runs in `api/index.js` (2026-09-05) as a stopgap — fail-open, cannot share state across concurrent function instances, not a substitute for this |
| `CRON_SECRET` — **already set** (verified `vercel env ls`, re-confirmed 2026-09-08) + an external minute-scheduler URL | queue, ingestion, **sanctions screening** | The two Vercel crons are authorised and both run **daily**. Minute-level jobs (queue drain, dispatch, SLA watchdog, alert rules) still fire once a day until QStash / cron-job.org pings `/api/v1/jobs/tick?scope=fast`. Whether the ingest has *succeeded* is a separate question — check `GET /engines/screening/watchlist-status`; until `entries > 0`, `screening.engine.ts:203-216` throws `ScreeningListsUnavailableException`, HTTP **503** `listsLoaded:false` — it fails closed, it does not report a false "clean" |

### 5.1 Loading the sanctions lists — the exact commands

Screening has no URL to configure. `WatchlistIngestService` fetches the public
OFAC SDN CSV, UN Consolidated XML, EU CFSP XML and UK OFSI CSV from hardcoded
official URLs; the only things it needs are `CRON_SECRET` (so the job route
will answer) and one run. `SCREENING_LISTS_URL`, which an earlier capability
report demanded, is read by nothing — do not set it.

```bash
# 1. CRON_SECRET is already set on Production (2026-08-22). Read it with
#    `vercel env pull` is NOT enough (encrypted values pull blank) — use the
#    value from the Vercel dashboard, or rotate it with `vercel env add`.

# 2. Run the ingest once by hand. 30–90 s; returns per-list counts.
curl -X POST https://meru-core.vercel.app/api/v1/jobs/watchlist-ingest \
  -H "Authorization: Bearer $CRON_SECRET"

# 3. Confirm. `entries` must be > 0 and `lists` should name ofac, un, eu, uk_hmt.
curl https://meru-core.vercel.app/api/v1/engines/screening/watchlist-status \
  -H "Authorization: Bearer <any JWT>"

# 4. Keep it fresh: point a scheduler (cron-job.org, 1-min granularity) at
#    /api/v1/jobs/tick?scope=fast every minute and ?scope=daily once a day,
#    both with the same bearer. Until then the lists go stale after 14 days.
```

Until step 2 has run, `GET /health/capabilities` reports `screening_lists:
unconfigured` naming this section, and `POST /engines/screening` refuses with
503 `{ listsLoaded: false, unavailableReason }`. It never returns `clear` off
an empty table — the built-in sample list that used to stand in is gone.

**Paid, no negotiation** (~$20–200/mo each): Ably/Pusher · Upstash QStash ·
Twilio *or* Meta WhatsApp Cloud API (**Meta Business verification is the long
pole — start early**) · Deepgram or Whisper · Elastic Cloud · DocuSign or
Dropbox Sign · AISStream/Spire for AIS · Google Cloud OAuth · Azure storage ·
HubSpot/Zoho/Salesforce developer apps.

**Commercial contracts, cannot be coded around:** Refinitiv WorldCheck One · Dow
Jones Risk & Compliance · Finacle (needs the bank client's own environment) · an
adverse-media/PEP feed · HS-code price benchmark data.

**Government access — licensing, not code:** AU VEVO/ImmiAccount (registered
migration agent or approved integrator) · IRCC · UK Home Office right-to-work ·
NZ INZ · CBUAE Open Finance certification · SAMA · QCB.

---

> **CORS allowlist is additive (2026-08-23).** `src/common/cors-origins.ts` is the
> single list used by `src/main.ts` and `api/index.js`. `CORS_ALLOWED_ORIGINS`
> *extends* it and can no longer replace it. The Production value (set once,
> 24 days earlier) listed only the dashboard origin, so `govx-app.vercel.app`
> and `immistack-plum.vercel.app` failed preflight — "Network Error" on login.
> Add a new Vercel alias or custom domain to the file, not only to the env.

## 6. Regulator connectors — all eight are SANDBOX

| Adapter | Regulator | To go live |
|---|---|---|
| `au-home-affairs` | AU Department of Home Affairs | registered migration agent or approved integrator; VEVO is the gated part |
| `ae-cbuae` | UAE Central Bank | Open Finance certification |
| `sa-sama` | Saudi SAMA | licensing |
| `qa-qcb` | Qatar Central Bank | licensing |
| `bh-cbb` | Bahrain Central Bank | licensing |
| `ca-ircc` | Canada IRCC | licensing |
| `uk-home-office` | UK Home Office | right-to-work share-code access |
| `nz-inz` | NZ Immigration | VisaView access |

Each keeps its sandbox badge until real credentials are installed, and
`provenance.sandbox` is how the UI knows. **A UI that implies live regulator
data is the worst failure mode this product has.**

Going live for one regulator is `<ADAPTER>_SANDBOX=false` **plus** its
credentials. Either alone leaves the adapter in sandbox, deliberately: the
original rule was `NODE_ENV !== 'production' || <FLAG>`, which meant production
with no credentials declared itself **live**, aimed real requests at the
regulator, and — far worse — reported `provenance.sandbox: false` on the way
out. A missing credential can only ever mean "not licensed yet"
(`c05cadc`).

---

## 7. Things that will bite you

- **An optional `actor`/`tenantId` parameter is how this bug shape keeps recurring.** Five
  separate resources (documents, storage, `/crm/entities`, `/payments`,
  `/communications/threads`) shipped a service method that could be called with no actor and
  no tenant filter, relying on RLS or the controller to remember the check. §3.0c is the
  latest and broadest instance, and it still leaves two compensating (not root-fixed) checks
  in forms and billing, plus `workflow.service.ts` `listInstances`/`listWorkflows` and
  `orchestration.controller.ts`'s two intelligence routes with no ownership scoping at all.
  When adding a new by-id method on a tenant-scoped entity, make `tenantId` and `actor`
  required parameters from the start.
- **A change for one vertical can break another, silently.** Meru stacks —
  country modules on verticals, verticals on this core — and each layer only
  knows the one below it (`CLAUDE.md` §5.5b). The failure mode has no compile
  error and no red test: entitlements are **frozen into `tenant.settings.modules`
  at provisioning**, so a migration that rewrites module codes for GRC rewrites
  **live ImmiStack grants** as data, and the first symptom is a customer losing
  a module in production. Core changes driven by one vertical must be additive,
  must leave existing values resolving, and must be verified against a tenant of
  the vertical you were *not* working on. `@RequiresModule` in particular must
  never be retrofitted onto a route ImmiStack already calls.
- **Unit tests do not assemble the module graph.** A service can be perfectly
  tested and the app still fail to boot on a missing module import — this repo
  shipped exactly that twice. Run `npm start` and read the route table.
- **The contract sweep passes on a well-formed 503.** It checks shape and
  posture, not whether an integration returned anything real. Both adapter
  defects found so far were caught by *reading a live response*, not by a green
  suite. After any deploy, call one regulator route and look at what came back.
- **`vercel env pull` blanks encrypted values.** A pulled `.env` is not evidence
  a variable is unset in production; check `vercel env ls`.
- **`verticalAttributes` MERGES on PATCH.** Send only what changed.
- **The four engines are cross-vertical**: `/engines/screening`, `/doc-intel`,
  `/vessel/risk`, `/radar/scan`. Distinct from
  `/integrations/{country}/screening`, which calls a *regulator's* service.
- **Config packs only upgrade on a greater `version`.** Edit a pack without
  bumping it and the loader silently keeps the old one.
- **The demo tenants are `status: "trial"`**, not `"active"`, and the trial
  lapses 2026-08-22. Any UI branching on `status === 'active'` renders the wrong
  state for both, and the lapse will look like a regression.
- **Three sessions push to `meru-core-fe`.** `git pull` before every commit.
- **`~/Documents/GitHub/immistack` is not this product.** It is a separate
  35-page prototype still carrying the duplicate `/platform` console that was
  deliberately deleted. Do not develop there; the live app is
  `meru-core-fe/immistack`.
- **Vercel deploys are CLI-only.** Pushing to GitHub does nothing.
- **`POST /auth/register` was removed 2026-09-04, not repaired.** It 500'd on
  the RLS `WITH CHECK` for every caller — the write ran outside the
  `runAsSystem` bypass that wrapped its two reads, back on an unbound
  connection (`iam.service.ts`, was lines 447-471). Fixing only that scoping
  bug would have shipped a worse one: the route was `@Public()`, keyed on
  nothing but a tenant slug, and `POST /tenants/check-slug` is also public and
  anonymously confirms which slugs exist — so a "fixed" version would let
  anyone self-provision into an existing tenant they can guess the slug of,
  including another firm's or a bank's, with no invite and no role gate. No
  product app has ever called it (all three portals' `(auth)` route groups are
  login/forgot/reset only). The two supported paths — `POST /tenants/signup`
  (new workspace) and `POST /iam/users/invite` (authenticated, into your own
  tenant) — are untouched. `scripts/smoke/cross-tenant.sh`'s intra-tenant
  document-isolation block used `/auth/register` to mint cheap same-tenant test
  users and now SKIPs with a stated reason instead of failing; the scoping
  logic it exercised is still covered by
  `src/documents/document-access.service.spec.ts`. **Correction (Jonas, 2026-09-08):**
  the sentence that stood here said invites need `RESEND_API_KEY` and it is unset — that is
  now wrong. `RESEND_API_KEY` and `RESEND_FROM` are set on Production (confirmed via `vercel
  env ls` this session), so `POST /iam/users/invite` can send. There is still no admin
  "set initial password" route by design (§5, `UpdateUserDto` carries no `password` field) —
  that part of the sentence still holds. Do not resurrect `/auth/register` to paper over
  either gap.

---

## 8. Frontend contract notes

Rules the frontends hold to, which the API must keep making possible:

- Zero watchlist entries renders "lists not loaded", never "no hits".
- `riskScore: null` renders grey, never green.
- `live: false` is labelled stale on the record itself, not in a page corner.
- A missing position is listed as unplottable, never drawn at 0,0.
- No mock fallback survives in a page: `?? []`, never `?? someMock`.
- Config-pack data is rendered from the pack, never hardcoded — including
  navigation, which now comes from `GET /config-packs/me/navigation`.

Modules the frontend deliberately does **not** want to call directly: `Storage`
(`/documents` wraps it), `Elasticsearch` (`/search` is the right altitude),
`Queue` (`/jobs/status` covers the need).

### 8.1 Contract changes handed to the frontend

Dated, newest last. Each entry says whether it has deployed — a change on a
branch is not a change the portals can see (`/api-json` is the check).

1. **2026-11-17 — `POST /auth/mfa/disable` now requires `{ token }`.**
   *Not deployed* — on branch `wave0/back-online`.
   - **Body:** `{ "token": "<six-digit TOTP>" }` (`VerifyMfaSetupDto`, exactly
     6 characters). It took no body before. No/malformed body → **400**
     `MER-VAL-*`; MFA not enabled → **400**; wrong code → **401**
     `MER-AUTH-0001` (`IamService.disableMfa`).
   - **Latent consumer:** `disableMfa()` in
     `meru-core-fe/governancex/lib/api/services/auth.service.ts` — as committed,
     it posts no body and will 400 once this ships. Nothing
     calls it today (grepped all three apps 2026-11-17; immistack and
     meru-dashboard have no caller at all), so no live screen breaks. Whoever
     wires it must collect a code first.
   - **Trap for that wiring:** a wrong code is a 401, and governancex
     `lib/api/client.ts` refreshes on any 401 outside `/auth/login|refresh|logout`.
     A typo therefore spends a refresh and replays the same code once before
     the error surfaces. Add `/auth/mfa/` to `isAuthEndpoint`.
   - **Frontend status (2026-11-17, re-read):** the meru-core-fe working tree
     already has both — `disableMfa(token)` sends `{ token }` and
     `isAuthEndpoint` in `lib/api/client.ts` exempts `/auth/mfa/`. **Uncommitted
     there, not deployed.**
   - **New on every authenticated route** (`jwt.strategy.ts`): the session
     check now fails **closed**. If the session row cannot be read, the request
     answers **503** `MER-SRV-0002` "Session could not be verified" instead of
     being let through. Treat it as retry, never as logout — governancex's
     interceptor already passes a 503 through without refreshing. Separately, a
     token with no `sid` that is not an impersonation token (`imp`) is now a
     **401**, including the MFA challenge token used as a Bearer.

2. **2026-11-17 — `GET /auth/saml/initiate` and `POST /auth/saml/callback`
   answer HTTP 501.** *Not deployed* — on branch `wave0/back-online`.
   - SAML SSO is disabled unconditionally (`SamlService.assertSamlAvailable`,
     spec `src/iam/saml-disabled.spec.ts`): **501** `NotImplementedException`,
     "SAML SSO is disabled pending a library-backed implementation". There is
     no flag to turn it back on.
   - **Live consumer (Owen's FIX):** the "Continue with SSO" button's
     `onClick` in `meru-core-fe/governancex/app/[locale]/(auth)/login/page.tsx`.
     The button prompts for an organisation id and does a
     full-page navigation to `samlInitiateUrl(slug)`. After this ships, that
     lands the user on a raw 501 JSON envelope, not a login. Hide or disable
     the SSO button, or call the URL with `fetch` first and show the 501
     message, before or alongside the backend deploy.
   - **Frontend status (2026-11-17, re-read):** the meru-core-fe working tree
     renders that button only when `SAML_SSO_AVAILABLE`
     (`lib/api/services/auth.service.ts`) is true, and it is `false`.
     **Uncommitted there, not deployed.**

3. **2026-11-17 — document version payloads no longer contain
   `encryptionKey`.** *Not deployed* — on branch `wave0/back-online`.
   - Affects `GET /documents/:id` (`versions[]`), `GET /documents/:id/versions`,
     `GET /documents/:id/versions/:versionId`, the `version` in the
     `POST /documents/upload` and new-version responses, and every route that
     loads documents with their versions through `DocumentHubService` (for
     example `GET /crm/entities/:id/documents`). The property is **absent**,
     not `null`. `encryptionAlgorithm` is unchanged and remains the "this file
     is encrypted" marker.
   - **Consumers:** none. Grepped all three apps on 2026-11-17 and found no
     reader of `encryptionKey`. Nothing to change. Detail: §2.3.

4. **2026-11-17 — impersonation tokens are refused (403) on the account
   holder's own security routes.** *Not deployed* — on branch
   `wave0/back-online`.
   - `POST /auth/mfa/setup`, `POST /auth/mfa/setup/verify`,
     `POST /auth/mfa/disable`, `POST /auth/logout-all`,
     `DELETE /auth/sessions/:id` **and `GET /auth/sessions`** (it is the
     user's own device list, with IPs and user agents, and it hands out the ids
     DELETE takes). A token carrying `imp` gets **403** `MER-AUTH-0008`.
     Ordinary sessions are unaffected. Guard:
     `src/iam/guards/no-impersonation.guard.ts`. Spec:
     `src/iam/impersonation-refusal.spec.ts`.
   - **Consumers:** only `meru-dashboard` holds impersonation tokens
     (`lib/api/impersonation.ts`, sessionStorage), and it calls none of these
     routes (grepped 2026-11-17). governancex (`lib/api/services/auth.service.ts`)
     and immistack (`lib/api/services/profile.service.ts`) call them with the
     user's own session, so nothing changes for them. If any of those screens is
     ever reachable under impersonation, render the 403 as "not available while
     impersonating", not as an error. A 403 does not trigger a token refresh in
     either client.
   - **Audit:** IAM audit entries written during an impersonation session
     (invite issue, invite resend, role and status change) now carry
     `context.impersonatedBy: { operatorId, operatorTenantId }`. That is data
     only; no response shape changes.

5. **2026-11-17 — a security-posture change answers 503 when it cannot be
   audited.** *Not deployed* — on branch `wave0/back-online`.
   - `POST /auth/mfa/setup/verify`, `POST /auth/mfa/disable`, and
     `PATCH /iam/users/:id` when it changes `role` or `status`: if the
     `audit_logs` row cannot be written, the change is refused with **503**
     `MER-SRV-0002` "Audit log unavailable — change refused". It used to be an
     opaque **500** `MER-SRV-0001`. Nothing changed; treat it as retry, never
     as a validation error. (`IamService.auditStrict`.)
   - **Audit rows (data only):** each of those changes now writes a
     `*.requested` row (`AuditAction.UPDATE`) before the change, then either
     the completed fact — `mfa.enabled` / `mfa.disabled` on UPDATE,
     `ROLE_CHANGED` / `STATUS_CHANGED` — or `*.not_applied` with
     `context.reason` (`audit_unavailable` | `no_row_updated` |
     `write_failed`). `ROLE_CHANGED` / `STATUS_CHANGED` now only ever mean the
     change happened. A `*.requested` row with neither outcome after it means
     the process died mid-change; the user's current state is the answer.
     (`IamService.auditedChange`.)
   - **Only the applied row carries `beforeState`/`afterState`** (Owen's FIX).
     The `*.requested` and `*.not_applied` rows carry neither, so
     `AuditService.logEvent` stores `changes: []` for them; the field being
     changed is in `context.requested: { field, from, to }` instead. Before this
     fix both rows stored `changes: [{ field: 'role', … }]` and rendered as a
     change. Every row of one change also carries the same `context.changeId`
     (a UUID), which is how a request is matched to its outcome; a failed
     outcome write is logged with it. Spec: `src/iam/iam-audited-change.spec.ts`.
   - **Consumers (grepped all three apps 2026-11-17):** only immistack's
     `settings/audit` page reads these rows, through `AUDIT_ACTION_LABELS` in
     `lib/api/services/audit.service.ts`. Its expanded row shows `description`,
     then `changes` as "Changed fields" (falling back to raw before/after, then
     to "No before/after state recorded for this event"), and from `context`
     only `ipAddress`/`userAgent`/`apiEndpoint`. So after this fix a role change
     lists as an "Update" row reading "Role change requested for … staff →
     firm_admin" with **no** changed fields, followed by a "Role changed" row
     whose changed fields are the real ones; a not-applied row shows its
     description and no changed fields. Filtering on "Role changed" returns only
     changes that happened. No code change is needed for that to be true. The
     page does not show `context.requested` or `context.changeId`; surfacing
     them is optional frontend work. No app handles a 503 on these routes
     specifically yet.

6. **2026-11-17 — nested impersonation and impersonated sign-off are refused.**
   *Not deployed* — on branch `wave0/back-online`.
   - `POST /tenants/:id/impersonate` now answers **403** (a) when the caller
     holds an impersonation token (`NoImpersonationGuard`), and (b) when `:id`
     is the caller's own tenant. Both are refused before `runAsGod`, so no
     CRITICAL row is written for an impersonation that did not happen.
     (c) `IamService.issueImpersonationToken` never mints a token for a user
     holding `platform_admin`: it takes the earliest active user who does not
     hold it, and answers **400** "no active user that may be impersonated"
     if there is none. Before this, an operator could impersonate into the
     platform tenant, land on a `platform_admin`, impersonate again, and the
     second token's `imp` named the impersonated admin instead of the operator.
   - `PUT /tenants/:id/entitlements` refuses an impersonation token (403).
     `GET /tenants/:id/entitlements|branding|connectors` still serve the
     caller's own tenant under impersonation, but the cross-tenant (God View)
     branch now answers 403 to an impersonation session, because its
     `runAsGod` row would name the impersonated user as the actor.
   - `POST /workflows/instances/:id/transition` on a transition with
     `permissions.requiresSignOff` answers **403** to an impersonation session,
     before the credential is read. A sign-off is the practitioner's own act;
     an operator could otherwise sign off under a firm member's credential and
     `history[].signedOffBy` would name that member. Other transitions are
     unchanged. No pack ships `requiresSignOff: true` yet (ADR 0027), so
     nothing live hits this today.
   - **Consumers (grepped 2026-11-17):** `meru-dashboard`'s tenant-detail
     "Start 15-minute session" (`app/platform/tenants/[id]/page.tsx`) toasts
     the error message, so the own-tenant refusal reads as "Cannot impersonate
     a user in your own tenant". Nothing else calls these routes under
     impersonation. Specs: `src/iam/nested-impersonation.spec.ts`,
     `src/iam/operator-impersonation-guard.spec.ts`,
     `src/workflow/workflow-signoff.spec.ts`.

7. **2026-11-17 — hardening round (Anton's sweep #1–#6, #8, #14).** *Not
   deployed* — uncommitted on branch `wave0/back-online`.
   - **Saved-report and saved-widget execution is switched off.**
     `POST /analytics/reports/:id/execute`, `POST /analytics/reports/:id/export`
     and `GET /analytics/widgets/:id/execute` answer **503** `MER-SRV-0002`
     "Report builder disabled pending rewrite", before anything is read. The
     builders pasted stored configuration into raw SQL and took their tenant
     filter from the request body (Anton #2). Creating and listing reports and
     widgets is unchanged; the hourly scheduled-reports sweep now records each
     due report as a failure. Spec:
     `src/analytics/analytics-report-builder-disabled.spec.ts`.
     **Live consumer:** governancex `app/[locale]/(dashboard)/reports/page.tsx`
     (`generateReport` → execute, `exportReport` → export). Both already
     surface `error.message`, so the page reads "Report builder disabled
     pending rewrite" rather than breaking. Hide or disable the Generate and
     Export buttons alongside the deploy. immistack and meru-dashboard call
     neither route (grepped 2026-11-17).
   - **`GET /documents` and `GET /storage/files`:** `sortBy` is an allow-list
     (documents: `createdAt updatedAt name originalFileName fileSize fileType
     status reviewStatus versionNumber`; storage: `name size createdAt
     lastAccessedAt`), `sortOrder` is `ASC|DESC` either case, anything else is
     **400** (Anton #1). `includeAI` on `/documents` is now a real boolean:
     `?includeAI=false` means false (it used to switch the AI search on), and a
     non-boolean value is a 400. A `client` token's text search is now
     own-scoped on every branch, including the AI one (Anton #3). Nothing in
     the three apps sends `sortBy`, `sortOrder` or `includeAI` (grepped).
   - **5xx messages are generic.** Any error that is not a deliberate
     `HttpException` answers "An unexpected error occurred. Reference:
     <requestId>" (503: "A dependency is temporarily unavailable. Reference:
     …"). The detail is in the server log under `meta.requestId`. S3 failures
     no longer carry the SDK text (Anton #5). Display the message; do not parse it.
   - **`PUT /integrations/connectors/:code`:** setting a `credentials.baseUrl`
     needs **platform_admin** (else **403**), and any `baseUrl` that is not
     public http(s) (loopback, link-local/metadata, RFC1918, CGNAT, private
     IPv6, or a host resolving to one) is **400** (Anton #4). Firm admins still
     connect OpenAI, Anthropic and DeepSeek with a key alone.
     **Product consequence, needs an operator decision:** no customer tenant can now be given any `baseUrl` — `custom-openai-compatible` (Azure OpenAI, OpenRouter, Together, self-hosted) is unconfigurable for every customer tenant, because a platform_admin writes only its own tenant's connector and an impersonation token never carries platform_admin. Private-network endpoints are refused outright.
     **Owen's gate follow-up (w1-08), not deployed:** the guard also refuses
     IPv4-compatible `::/96`, Teredo `2001::/32`, 6to4 `2002::/16`, local-use
     NAT64 `64:ff9b:1::/48` and site-local `fec0::/10`, and the AI connector
     now dials through `http(s).request` with `guardedLookup`, so the address
     connected to is the one checked (the DNS-rebinding window is closed; no
     new dependency). A 3xx from the provider is refused, not followed.
   - **Sign-in limits (Anton #6).** `POST /auth/login`: after 10 wrong
     passwords for one account in 15 minutes, that account gets the same 401
     "Invalid email or password" even with the right password, until failures
     age out. `POST /auth/mfa/verify` and `POST /auth/mfa/disable`: after 5
     wrong codes in 15 minutes, **429** `MER-RATE-0001`; **503** if the limiter
     cannot read or record. Each failure writes an `audit_logs` row
     (`action: login`, `context.event: auth.login.failed | auth.mfa.failed`), so
     the immistack audit page will show them as "Login" rows. Render a 429 on
     MFA as "too many attempts, wait", not as a wrong code.
     **Superseded by item 8 (Owen's gate):** the per-account lock above was a
     denial of service with no undo, and the `audit_logs` storage queued
     unauthenticated writes on the tenant's chain lock. Read item 8 instead.
   - **`GET /analytics/trends/:kpiKey` (Anton #8):** a caller who is not tenant
     staff gets **404** unless a client-portal dashboard visible to them shows
     that KPI as a `kpi` widget. Staff are unchanged.
   - **`GET /analytics/dashboards` and `GET /analytics/dashboards/:key`:** a
     caller who is not tenant staff now sees **client-portal** dashboards only,
     whatever `?portal=` says. Before this, `:key` passed no portal at all, so a
     `client` token could resolve the staff `firm_home` dashboard (no roles
     declared) and read firm-wide KPIs. A staff dashboard key now answers
     **404** to a client. Callers (grepped): immistack workspace trends and
     governancex KPIs, both staff screens, so unaffected.
   - **Correction (Owen's gate, 2026-11-17): the portal restriction above did
     NOT make this path safe for clients, and the line that said so was
     wrong.** Forcing a client onto the client portal routed every client to
     the immigration pack's `client_home`, whose `my_cases` `list` widget read
     `case` rows filtered on tenant and type only — so a `client` token got
     the firm's five most recently updated cases (id, name or email, status,
     due date, assignee). The seventh instance of the within-tenant class.
     **Fixed, not deployed:** every record-reading widget (`list`, `count`,
     `chart`, `kpi`) and `GET /analytics/trends/:kpiKey` are now computed over
     the caller's own records for anyone without tenant-wide reach, using
     `CrmAccessService.applyScope` — the same assignee-or-SUBJECT rule as
     `/crm/entities/:id`. A client with no email on the token sees nothing.
     A `kpi` on a client dashboard is therefore the client's own figure, not
     the firm's. Staff and GRC staff are unchanged. Spec:
     `src/analytics/dashboard-own-scope.spec.ts`. No frontend calls
     `client_home` today (grepped all three apps 2026-11-17), so nothing
     renders differently.
   - **`platform_admin` is not tenant staff on these routes**, so a bare
     operator token is put on the client portal and own-scoped. That is
     deliberate and fails closed: `grc.json`'s `mlro_home` lists
     `platform_admin` in `roles`, and that entry is unreachable. Opening it
     would mean either firm-wide data on a bare token (the reach
     `common/access.ts` reserves for `runAsGod`) or staff KPIs computed over
     the operator's own records (zero, rendered as a firm figure). Needs a
     decision, not a role-set edit.

8. **2026-11-17 — follow-up round on Owen's FIX gate.** *Not deployed* —
   uncommitted on branch `wave0/back-online`. **Migration
   `1757500000000-AddAuthAttempts` is written and registered but NOT
   applied anywhere; apply it before this code ships** (until then the
   limiter logs errors and degrades to per-process counting, row 6 below).
   - **Sign-in attempt limits, redesigned.** Keyed on account **and source**
     (`req.ip` under `trust proxy` = 1; IPv4-mapped folded to IPv4, IPv6
     reduced to its /64). Stored in `auth_attempts` (tenant-scoped, RLS),
     **not** `audit_logs`, so no unauthenticated write takes the tenant's
     chain lock. Numbers are proposals `[NEEDS DATA: Anton/operator]`:
     login 10 per source per 15 min, account-wide backstop 50; MFA 5 per
     source, backstop 25. Past the backstop every source is held to **one**
     failure per window; the account itself is never hard-locked.

     | # | Situation | Login (`POST /auth/login`) | MFA verify/disable |
     |---|---|---|---|
     | 1 | Right password, source under its cap | signed in | handler runs |
     | 2 | Wrong password / code, source under cap | 401 "Invalid email or password", failure row written (500 ms lock bound) | 401 from handler, failure counted |
     | 3 | Source at its cap, right or wrong secret | 401 same body, secret not checked, bcrypt time spent; one `refused_locked` row per source per minute | 429 `MER-RATE-0001`; same refusal row |
     | 4 | Account past backstop, **clean** source (the holder's) | row 1 / row 2 apply — never locked by others' guesses | same |
     | 5 | Account past backstop, source with ≥1 failure | row 3 | row 3 |
     | 6 | Count unreadable (store down, migration not applied) | decided on this process's ledger only, logged at error: a clean source still signs in, a source this process saw fail 10× is refused | same, 5× |
     | 7 | Failure write fails or times out | still 401; failure kept in-process and **counted** — the guesser still reaches the cap (per process) | same |
     | 8 | Unknown email | 401 same body, bcrypt time spent, nothing written | n/a |
     | 9 | After an operator unlock | login failures at or before the `auth.login.unlocked` row stop counting, every source | MFA failures are **not** reset; they age out |

     **Superseded in part by item 9:** the MFA backstop is now 10, MFA has a
     24-hour hard cap, the unlock covers MFA too, the attempt is written
     before the secret is checked, and `auth_attempts` is pruned daily.

     Timing still differs for a known account (row 2 also runs the count and
     the write): narrowed, not closed. Residual risk, stated: an attacker
     with many addresses gets up to the backstop (50) per window, then one
     guess per further address it has not used yet; a hard lock would stop
     that and is exactly the denial of service this replaces. `[NEEDS DATA: retention — nothing prunes
     auth_attempts yet; Jonas.]` Failed sign-ins no longer appear in
     `audit_logs`, so the immistack audit page stops showing them as "Login"
     rows; no screen reads `auth_attempts` yet.
     Specs: `src/iam/services/auth-attempt-limiter.spec.ts`,
     `src/iam/strategies/local-strategy-attempts.spec.ts`,
     `src/iam/interceptors/mfa-attempt-limit.spec.ts`.
   - **New: `POST /platform/users/:id/unlock`** `{ reason }` (10–300 chars).
     `platform_admin` only, refused to an impersonation session (403),
     `runAsGod` against the **user's** tenant (CRITICAL row first), then one
     strict `auth.login.unlocked` audit row (`action: update`, severity
     critical, `entityId` = the user). 404 unknown user; 503 if the audit
     row cannot be written, and then nothing is unlocked. Answers
     `{ userId, unlocked: true }`. No screen calls it yet; meru-dashboard is
     the natural home. Spec: `src/iam/platform-unlock.spec.ts`.
   - **`POST /auth/mfa/setup/verify` with MFA already on → 400** "MFA is
     already enabled", before any code is checked or row written (it was an
     unthrottled code oracle against the live secret). Spec:
     `src/iam/mfa-disable.spec.ts`.
   - **Dashboards and trends are own-scoped for non-staff callers** — see the
     correction under item 7.
   - **`POST /workflows` and `POST /workflows/instances` are staff-and-above**
     (403 to a client), and starting an instance on an entity the caller does
     not own is 404 for anyone without tenant-wide reach. No app calls either
     route (grepped all three, 2026-11-17). Spec:
     `src/workflow/workflow-create-start-authz.spec.ts`.
   - **Webhook notifications** (`type: webhook`) are sent through the egress
     guard: a non-public `metadata.url` is never contacted, redirects are not
     followed, and `deliveryAttempts[].error` reads "webhook target refused
     by egress policy" or "webhook request failed" (or "webhook returned HTTP
     n") instead of the transport's text. Spec:
     `src/notifications/notification-webhook-egress.spec.ts`.
   - **Fixed reasons instead of upstream text** in `{ success: false, error }`
     bodies from the AI-assisted task, workflow, document-extraction and form
     helpers, and in S3 storage-class / multipart and Supabase storage
     errors. Display the message; do not parse it. Specs:
     `src/common/error-text-in-200-bodies.spec.ts`,
     `src/storage/providers/s3-error-text.spec.ts`,
     `src/storage/providers/supabase.provider.spec.ts`.

9. **2026-11-17 — second FIX round on Owen's gate (w1-18, w1-17, w1-13, and
   Anton's client-reachable routes).** *Not deployed* — uncommitted on branch
   `wave0/back-online`. Migration `1757500000000-AddAuthAttempts` is still
   not applied anywhere; nothing in this item adds a migration.
   - **Sign-in limits — what changed from item 8.**
     - The count query now actually runs on Postgres. It failed on every call
       before (`varchar = uuid`), so the cap had silently been per-process.
       The unlock boundary is read from `context.unlockedAt`, never from the
       zone-less `audit_logs."timestamp"`. Verified against a real Postgres
       built from the entities under nine Node/Postgres timezone pairs.
     - **Boundaries are on the database clock.** The unlock row's
       `context.unlockedAt` and the password-reset row's
       `context.credentialSetAt` (`action: token_redeemed`) are the database's
       `now()`, as UTC ISO with microseconds, read just before the audit row is
       written — the clock that stamps `auth_attempts."createdAt"`. Nothing
       here depends on the Node or Postgres timezone, or on Node's clock.
     - **Production refuses to boot** if the real count query cannot run
       (`AuthAttemptLimiter.onModuleInit`); elsewhere it logs. Not on
       `/health/ready`.
     - **The attempt is written before the secret is checked**, so a parallel
       burst sees itself: one source gets at most 10 password comparisons (5
       MFA) however the requests interleave. A burst that lands all at once
       may be refused whole — still the same 401 / 429.
     - **MFA hard cap:** 10 MFA failures per account in 24 h, from any source,
       → **429** "Too many failed MFA attempts — locked until your password is
       reset or an operator unlocks the account", from every source, until a
       password reset or `POST /platform/users/:id/unlock` (the same
       `auth.login.unlocked` row now clears login AND MFA). MFA backstop
       10 per 15 min (was 25). `[NEEDS DATA: both are proposals.]` Telling the
       user or the firm admin is a follow-up: mail is not deliverable.
     - **Past the account backstop, a source is its IPv4 /24 or IPv6 /48**,
       not one address.
     - **`TRUST_PROXY_HOPS`** (integer 1–3, default 1, anything else refuses
       boot) sets Express `trust proxy` in `src/main.ts`. Default behaviour is
       unchanged. `api/index.js` keeps a literal 1: it is the Vercel-only
       entrypoint and is no longer deployed.
     - **Retention:** daily job `auth-attempts-prune` deletes `auth_attempts`
       rows older than 30 days `[NEEDS DATA: proposal]`, in batches of 5,000,
       at most 20 per run (`complete: false` in the job summary if it stopped).
     Specs: `src/iam/services/auth-attempt-limiter.spec.ts`,
     `src/iam/attempt-race.spec.ts`, `src/config/trust-proxy-hops.spec.ts`,
     `src/jobs/job-dispatch-auth-attempts-prune.spec.ts`.
   - **Client-reachable routes now staff and above** (`staff`, `firm_admin`;
     **403** to a `client` token). No app calls any of them as a client
     (meru-core-fe grepped 2026-11-17):
     - `POST /notifications/templates` → **firm_admin and platform_admin**
       only (a tenant template overrides the pack template on every firm
       send); `GET /notifications/templates` → staff and above.
     - `POST /forms`, `PUT /forms/:id`, `POST /forms/:id/publish`,
       `POST /forms/:id/version`.
     - `GET /workflows/tat` (firm-wide aggregate).
     - `GET /ai/search` and `POST /ai/embeddings`.
     - `POST /integrations/{ae,sa,qa,bh}/str`, `POST|PATCH|PUT
       /integrations/trade[/:id]`, `POST|DELETE /integrations/vessel/watchlist`.
   - **Own-scoped for a non-staff caller (404 when not theirs):**
     - `POST /forms/:id/submissions` with an `entityId` the caller does not own
       (assignee or subject email — `DocumentAccessService.assertOwnsEntity`).
       A client submitting against their own record, or with no `entityId`,
       is unchanged.
     - `GET /workflows/instances/:id/tat` — only an instance the caller started
       or whose record is theirs (the eighth within-tenant read leak). The
       only caller is the staff matter workspace, so unaffected.
   - **Open product decision — GovX VIEWER reads.** GovernanceX shows
     meru-core's `client` role as its `VIEWER` user
     (`governancex/lib/api/services/users.service.ts`), so `GET
     /integrations/vessel`, `/vessel/alerts`, `/trade` and `/trade/:id` stay
     open to a `client` token. GovX is paused; decide before it resumes
     whether a VIEWER is a client at all. Pinned as-is by
     `src/integrations/integrations-client-authz.spec.ts`.
   - **Still client-reachable with no role decision, deliberately not changed
     here** (the deny-by-default redesign is separate work):
     `POST /ai/execute` (the ImmiStack client-portal assistant uses it),
     `POST /ai/analyze-entity/:id` and `GET /ai/prompts` (no app calls
     either).
   Specs: `src/notifications/notification-template-authz.spec.ts`,
   `src/forms/form-authz.spec.ts`, `src/workflow/tat-authz.spec.ts`,
   `src/ai/ai-client-authz.spec.ts`,
   `src/integrations/integrations-client-authz.spec.ts`,
   `src/workflow/workflow-ownership-rule.spec.ts` (internal: workflow
   ownership now asks `CrmAccessService.applyScope`, no contract change).

10. **2026-11-17 — `GET /payments` and `GET /payments/summary` accept a person
    entity id or a `users.id` for `?clientId=`.** *Not deployed* — uncommitted
    on branch `wave0/back-online`. No migration.
    - **The defect (Owen, pre-existing):** writes (`POST /payments`,
      `POST /payments/schedule`) store the client's resolved `users.id`, but
      the reads filtered on the raw query value. ImmiStack filters with the CRM
      person id, so every charge raised since write-side resolution shipped
      came back as `[]` with `hasNext: false`: a complete, empty ledger. The
      matter payment gate opened on a pending charge, and the client page said
      "Nothing owing".
    - **Now:** for a staff-or-above caller, `?clientId=` matches rows stored
      under the raw id **and** under the `users.id` that a person id resolves
      to (by email, within the caller's tenant). The raw id is kept, so rows
      written before resolution shipped, which are stored under the person
      id, still match. An id that names nobody, or a person with no invited
      login, returns an empty page or zero totals, **not** a 400/404 as the
      write path does. `summary` matches exactly the rows `list` returns.
    - **Unchanged:** a client-role caller is still forced to their own id and
      to `inbound` only; `?clientId=` cannot widen it. The tenant scope is
      explicit `"tenantId"` on every lookup plus RLS on the connection, so a
      person id from another tenant resolves to nothing.
      (`PaymentsService.clientIdsForRead` / `applyClientFilter`.)
    - **Consumers (immistack, grepped 2026-11-17), all of which start working
      with no frontend change:** the matter workspace
      (`components/matter/matter-workspace.tsx:97`, `matter.clientId`),
      which feeds the stage panel's payment gate
      (`components/matter/stage-panel.tsx`, via `paymentsState`), and the
      client detail page (`app/(workspace)/clients/[id]/page.tsx:154`, route
      param). Client-portal screens call with no `clientId` and are unaffected.
    - **Not covered, outside `src/billing`:** `DocumentGenerationService`
      (`src/documents/document-generation.service.ts:291-297`) loads a
      document's payments with `{ tenantId, clientId: entityId }`, so it has
      the same raw-id mismatch for rows stored under the resolved `users.id`
      when generating against a person record. Rows that also carry the matter
      `entityId` still match through the other branch. **Closed by item 14
      below (2026-11-17, uncommitted).**
    - Spec: `src/billing/payments-client-resolution.service.spec.ts`
      ("reading by clientId").

11. **2026-11-17 — ADR 0028 Release 0 (C11): the two live cross-tenant
    oracles are closed.** *Not deployed* — uncommitted on branch
    `phase2/hardening-1`. No migration.
    - **`POST /iam/users/invite` (and the God View provisioning invite):** an
      address that is already a user answers one **409** whichever tenant
      holds it: "That email address is already registered. Use a different
      address." (`INVITE_EMAIL_TAKEN`). It used to say "already exists in
      this tenant" vs "already registered on the platform", which let a
      `firm_admin` test whether someone was a user of another firm (§7 row 43).
      Login was already identical for unknown and wrong-password addresses
      (`validateUser` is a global lookup; one 401). Spec:
      `src/iam/invite-cross-tenant-oracle.spec.ts`.
    - **Document intelligence (`POST /engines/doc-intel`; nothing else calls
      `DocIntelEngine` — uploads are not wired to it):** the `duplicate_document` fraud signal ("cross-
      tenant duplicate detected", severity `high`) is **no longer raised**. It
      came from a process-wide set of every document hash, so one firm learned
      another firm held the same passport (§7 row 42). Removed rather than
      re-keyed per firm. `contentHash` is still returned; the `FraudSignal`
      type still lists `duplicate_document`, now produced by nothing.
      Consumers: none read it (grepped all three apps 2026-11-17). Spec:
      `src/ai/engines/doc-intel-cross-tenant.spec.ts`.

12. **2026-11-17 — impersonation is read-only.** *Not deployed* —
    uncommitted on branch `phase2/hardening-1`.
    - **Any request that is not GET/HEAD/OPTIONS from an impersonation token
      (`imp`) answers 403 `MER-AUTH-0017`** "Impersonation sessions are
      read-only: this request would change data. …", before any route guard
      or handler. Global (`ImpersonationReadOnlyGuard`, an `APP_GUARD` after
      `GlobalAuthGuard`); the allowlist is **empty** — there is no
      end-impersonation route (the token has no session or refresh token and
      ends by expiring), and `POST /auth/logout` is `@Public`, so the guard
      never sees an impersonated user there. Every workflow transition (not
      just sign-off) and every record edit is therefore refused, so
      `history[].triggeredBy` can no longer name a practitioner for an
      operator's action. `MER-AUTH-0017` is the number ADR 0028 reserves for
      read-only grant sessions.
    - **`req.user.roles` never contains `platform_admin` under an
      impersonation token** (`JwtStrategy.validate`). Covers PolicyGuard,
      `@Roles`, the in-handler checks in `TenantProvisioningController.getStats`
      and `ConfigPackController.forTenant`, and every `runAsGod` behind them.
    - **Consumers (meru-dashboard, grepped 2026-11-17).** Only the dashboard
      holds impersonation tokens, and its committed `lib/api/client.ts`
      (a0eba45) sends every request with the impersonation token while a grant
      is live. These calls now answer 403 `MER-AUTH-0017` if made during
      impersonation: `POST /billing/plans`, `POST /billing/subscriptions`,
      `POST /config-packs`, `PUT /config-packs/:id`,
      `POST /config-packs/:id/promote`, `POST /config-packs/:id/promote-all`,
      `PUT /config-packs/:id/deactivate`, `DELETE /config-packs/:id`,
      `POST /config-packs/pin/:tenantId`,
      `DELETE /config-packs/pin/:tenantId/:packId`,
      `POST /platform/config-packs/reload`, `PUT /feature-flags/:key`,
      `POST /tenants`, `POST /tenants/check-slug` (a read sent as POST),
      `PUT /tenants/:id/entitlements`, `POST /tenants/:id/impersonate`
      (already 403), `POST /platform/jobs/:job/run`,
      `POST /tenants/:id/admin-invite/resend`. Most were already refused by
      role. The meru-core-fe **working tree** (uncommitted) already refuses
      non-GET client-side while impersonating
      (`IMPERSONATION_READ_ONLY`), which matches. The Next session routes
      (`/api/session`, `/api/session/refresh`) use the operator's refresh
      cookie, not the impersonation token, and are unaffected.
    - Specs: `src/iam/impersonation-read-only.spec.ts` (behaviour, plus
      reflection that the guard is global, ordered after `GlobalAuthGuard`,
      and the allowlist is exactly empty).

13. **2026-11-17 — ADR 0030 server-side payment gate (D1–D6; D7 not
    built).** *Not deployed* — uncommitted on branch `phase2/hardening-1`.
    No migration. **Armed only for firms on a pack that declares it
    (`au-immigration` 2.9.0) and only after a pack reload; see the struck
    "why it is inert" bullet below (corrected 2026-12-17).**
    - **`POST /workflows/instances/:id/transition`:** leaving a gated stage
      with an outstanding charge is now **409 `MER-RES-0006`** with
      `details { gate, path, recordId, fromStage, toStage, reason
      (charges_outstanding | client_not_linked | record_unresolved),
      clientScope (linked | not_linked | not_declared), overridable: true,
      blocking[] {id, amountMinor (number), currency, status, description,
      dueDate, entityId, atStep, planKey}, totals[] per currency,
      truncated }` — **was 400** with a message summing across currencies.
      **503 `MER-SRV-0005`** when the gate cannot be evaluated (no override).
    - **`PATCH /crm/entities/:id`:** the same 409/503 when the PATCH moves
      the pack-declared `stageAttribute` off a gated stage (backwards and
      clearing included; moving into a stage and other edits never gated).
      It checked nothing before.
    - **Override:** `paymentGateOverride: { reason }` (10–500 chars) on both
      bodies. `firm_admin` only — anyone else gets **403 `MER-AUTH-0009`**
      even when the gate would not block (on PATCH, even when no stage moves).
      Waives a 409, never a 503. **Audit order, corrected 2026-12-17
      (request-row-first):** a strict `payment_gate_override_requested`
      row (WARNING, `action: update`) is written before the change, and if it
      cannot be written the change is refused (503 "Audit log unavailable —
      change refused"); the CRITICAL `payment_gate_override` row
      (`action: approve`, the "overridden" row) is written **only after the
      save has landed**; if the save fails a WARNING
      `payment_gate_override_not_applied` row is written instead. All three share
      `context.changeId`; the second and third are best-effort. The log never
      states a change that did not happen. (Earlier text here said the
      CRITICAL row was written before the change; that was the first design.)
      Never stored on the record.
    - **`TransitionDto` now validates.** It had no class-validator
      decorators, so under the global pipe (`whitelist` +
      `forbidNonWhitelisted`) **every transition call that sent a body —
      including `transitionId` — answered 400 "property transitionId should
      not exist"** (reproduced against the real `ValidationPipe` options
      2026-11-17). Only the bodiless auto-transition worked. After this ships
      ImmiStack's `setMatterStage` transition call will start succeeding
      (and running transition actions) where it used to be refused. Treat
      that as a behaviour change and test the matter workspace.
    - **STRUCK 2026-12-17: "why it is inert today".** This bullet said
      `paymentGate`, `stageAttribute` and `clientAttribute` were not in
      `pack.schema.ts` and the AU overlay did not declare them. Both are now
      false: `pack.schema.ts` and `config-pack.schema.json` carry them
      (`workflows[].stageAttribute`, `workflows[].clientAttribute`,
      `steps[].paymentGate`), and `au-immigration` **2.9.0** declares
      `stageAttribute: matter.stage`, `clientAttribute: matter.clientId` and
      `paymentGate: true` on its three payment steps (`signup payment`, `apf`,
      `department charge paid`). **What is still true:** it is armed only for a
      firm that resolves that overlay (pinned to `au-immigration`) and only after
      the packs are reloaded (`SKIP_CONFIG_PACK_LOADER`; nothing re-seeds on
      boot). `[NEEDS DATA: tenant_config_pins for every ImmiStack tenant on dev
      and prod.]` For a tenant on the base pack only the legacy
      `paymentPlans[].blockProgressOnArrears` rule applies (with the 409 shape).
      The loader refuses a pack that arms a gate without a `stageAttribute`, or
      whose workflows for one type disagree (`stageBindingProblems`, was
      `paymentGateBindingProblems`).
    - **`atOrAfterSubmission` (ADR 0030 D1a, 2026-12-17).** Optional step key
      marking steps at or after submission to the authority. Read by
      `VacService` through `src/tenant/services/pack-stage-binding.ts`
      (`stageBindingOf`) for alert-dismissal severity. A stage value that names
      no step of the binding workflows is UNKNOWN, never "before submission".
      The AU overlay flags `lodged`, `decision`, `art_review` and `closed`
      (four flags, counted in `au-immigration.json`).
    - **Stacking:** GRC packs declare no gate and no plans; a GRC transition
      and a GRC PATCH read neither the record (transition) nor `payments`
      (spec'd). The only added work on a GRC PATCH with `verticalAttributes`
      is one pack read (`VerticalPackService` does not cache: pin lookup +
      pack read).
    - Specs: `src/billing/payment-gate.service.spec.ts`,
      `src/workflow/workflow-payment-gate.spec.ts`,
      `src/crm/crm-payment-gate.spec.ts`,
      `src/tenant/services/config-pack-loader-payment-gate.spec.ts`. The
      payments query was run against a real Postgres 17 (scratch, deleted).

14. **2026-11-17 — generated documents carry the right charges (Owen's
    F-A).** *Not deployed* — uncommitted on branch `phase2/hardening-1`.
    - `POST /documents/generate/:templateKey`: the `payments` rows and
      `paymentsTotal` are **inbound only** (outbound rows are no longer
      listed or summed). On a **person** record: every charge stored under
      the person id or the `users.id` it resolves to
      (`PaymentsService.clientIdsForRead`, the ledger's own read). On any
      **other** record: its own charges plus the client's charges attached
      to no record, the client read from the pack's `clientAttribute` — so,
      until ADR 0030's schema change lands, a matter still lists only its own
      charges. A charge on another matter of the same client is not listed.
    - **New 400:** a template that prints `paymentsTotal` over charges in more
      than one currency is refused ("…charges are in AUD and NZD, and the
      template prints a single total…"). Templates that do not print it are
      unaffected.
    - `assertOwnsEntity` still runs first. Spec:
      `src/documents/document-generation-payments.spec.ts`.
    - Not changed, flagged: `paymentsTotal` still includes `paid`,
      `cancelled` and `refunded` rows.

15. **2026-11-17 — invites on the strict audit path (ADR 0023 D14) and MFA
    enrolment tenant-scoped (D15 item 5).** *Not deployed* — uncommitted on
    branch `phase2/hardening-1`. No migration.
    - `POST /iam/users/invite` (and provisioning's first-admin invite):
      checks (role ceiling, credential pair, rate limit, uniqueness) → strict
      `invite.issue.requested` row → `users` **`insert()` with a pre-assigned
      id** and the invite token in **one transaction** → `INVITE_ISSUED`
      (`context.event: invite.issued`) or `invite.issue.not_applied` →
      mail → `invite.delivery` (`context.inviteSent`). **New 503** "Audit log
      unavailable — change refused" when the request row cannot be written;
      nobody is invited. A unique-index race is the same single 409.
    - **New 429 `MER-RATE-0001`** on invite and `resend-invite`: more than
      `INVITE_RATE_LIMIT_PER_HOUR` (20, `[UNVERIFIED: Anton to set]`) invite
      tokens issued by the same actor in the same tenant in the last hour.
      503 if the count cannot be read.
    - `auditedChange` now records a `ConflictException` from the change as
      `no_row_updated` (was `write_failed`).
    - `POST /auth/mfa/setup` and `/auth/mfa/setup/verify` look the user up by
      `{ id, tenantId }`; verify switches on with
      `update({ id, tenantId, mfaEnabled: false }, { mfaEnabled: true })`, so
      a double-submit is a 404 recorded `no_row_updated`. No response change
      for a normal call.
    - Consumers: immistack's `settings/audit` page will show an "Update" row
      ("Invite requested for …") before each "Invite issued" row, and an
      "Update" delivery row after it. No app handles the new 429/503 on
      invite specifically. `resendInvite` is **not** yet on the strict path
      (D14 item 6) — only the rate limit applies to it.
    - Specs: `src/iam/invite-strict-audit.spec.ts`,
      `src/iam/mfa-setup-tenant-scope.spec.ts`; reconciler map updated
      (`invite.issue` → `invite.issued`).

16. **2026-12-17 — VAC routes (ADR 0026) and the card-data guard v2.** *Not
    deployed* — uncommitted on branch `phase2/hardening-1`. No migration.
    - **Routes** under `/crm/entities/:id/vac/`: `self-report`
      (`@Roles(CLIENT)` only), `verify`, `alerts/dismiss`, `card-authority`
      and `card-authority/revoke` (firm_admin and staff). They are the only
      writers of the VAC keys (`VacService`, `src/crm/vac.service.ts`);
      generic PATCH refuses those keys (item 17).
    - **Every write:** unlocked read and every refusal first, with no audit
      row; a strict `<event>.requested` row (503 "Audit log unavailable"
      if it cannot be written); then **one transaction** that re-reads the
      record `FOR UPDATE` (`pessimistic_write`), re-asserts access and state
      on the locked row, replaces only the one key the route owns, saves;
      then a best-effort applied row, or `not_applied` on failure, all
      sharing `context.changeId`. No other connection is taken while the lock
      is held (a pool of one would deadlock). Before this, a client
      self-report racing a staff verification wrote its stale copy back and
      erased the verification.
    - **Card authority `expiresAt` is capped**: the earlier of 30 days from
      capture and the record's lodgement date; a caller may shorten it and
      never extend it. The lodgement date is read from
      `verticalAttributes.matter.lodgedAt`, **a path core names itself**
      (`VacService.cardAuthorityExpiry`); no pack key binds it. This breaks
      the 80/20 rule and is recorded, not fixed. Absent or unparseable means
      30 days alone. **It also looks dead:** the pack declares `lodgedAt` at the
      top level of a `case` (`immigration.json:2582`), not under `matter`, and
      nothing in the three apps writes either (grepped 2026-12-17), so the
      lodgement cap probably never applies. `[UNVERIFIED: not run.]`
    - **Detector `card-data-detector@2`** (`src/common/card-data-detector.ts`):
      Luhn-valid, 13 to 19 digits, spaces and hyphens tolerated, plus (new) a
      card number followed in the same digit run by up to three groups of at
      most four digits (CVV, expiry), redacted as one run. A CVV or expiry on
      its own is not a signal. No BIN range check. **Measured false flags
      (2026-12-17, throwaway script on synthetic random digits, not kept):**
      a bare `ddd-ddd` BSB followed by an 8-digit account number, nothing
      between them, was flagged in 2,006 of 20,000 trials (about 10 per
      cent); the same pairs with "BSB" and "Account" labels between them, 0 of
      20,000. Under `mode: block` that is a 422 on a comment or message a
      firm meant to send. `[UNVERIFIED: the rate on real bank details; the
      sample is uniformly random digits.]`
    - **A caller-supplied `cardGuardScan`** in message metadata is dropped in
      every mode (`ThreadService.send`), so a forged `{ hit: false }` is never
      stored as if the guard had run. Mode, from the pack's
      `compliance.cardDataGuard.mode`: the immigration pack 2.11.0 sets
      `block`.
    - Specs: `src/crm/vac-*.spec.ts`, `src/common/card-data-detector.spec.ts`,
      `src/crm/comment-card-guard.spec.ts`,
      `src/notifications/thread-card-guard.spec.ts`,
      `src/tenant/services/card-data-guard.service.spec.ts`.

17. **2026-12-17 — route-owned pack keys on the generic write paths.** *Not
    deployed.* A pack field with `lockedWhen: true` is reserved for a
    dedicated route (immigration 2.11.0 reserves `vacStatus`,
    `vacVerification`, `vacEvidenceSubmission`, `vacCardAuthority`,
    `vacAlertDismissals` on `case`). `src/crm/pack-field-locks.ts` is the one
    reader.
    - `PATCH /crm/entities/:id`: a body carrying one is **409** ("`<label>`
      cannot be changed through this update. It is written only through its
      dedicated route."). At save time `updateEntity` re-reads the row `FOR
      UPDATE` and copies the route-owned keys from it, so a stale read cannot
      write them back; only for an entity type whose pack declares one.
    - `POST /crm/entities` and `POST /integrations/import/:key`: a new record
      may carry such a key **only at the pack's declared `default`** and gets
      the default when it omits the key; any other value is 409 (create) or a
      `skip` row with the same text (import, shown in the dry run too). An
      import row that **updates** an existing record may not carry one at all.
    - **Known gaps, not fixed:**
      1. **Import updates do not check conditional locks** (`lockedWhen: {...}`)
         and do not run the payment gate: `ImportService.commit` merges
         attributes with `entities.update`, and `import.service.ts` has no
         reference to either (grepped 2026-12-17). An import can move
         `matter.stage` off a gated stage or change a field the pack locks at a
         stage.
      2. **Keys the pack does not reserve are last-writer-wins.** The row
         lock covers only route-owned keys; two concurrent PATCHes of an
         ordinary key still overwrite each other.
      3. **`matter.lodgedAt` is named in core** (item 16).
    - Specs: `src/crm/crm-vac-keys-locked.spec.ts`, `src/crm/crm-vac-race.spec.ts`,
      `src/integrations/services/import-route-owned-keys.spec.ts`.

18. **2026-12-17 — mail links come from `APP_URL` alone.** *Not deployed.*
    **Deploy prerequisite.**
    - `MailService.appUrl` is `APP_URL` trimmed of trailing slashes, or null
      if unset or not an absolute http(s) URL. **No fallback host** (the old
      `https://app.immistack.com` default, and before it NXDOMAIN
      `app.meru.com`, sent dev invite and reset links to production; found in
      the partner-journey simulation on dev, 2026-12-17). A boot **error** line
      names the variable.
    - With it null: invites, signup invites, welcome mail and password resets
      are **not sent** (`[mail-link-unconfigured]` error log with a masked
      address). Operator responses carry `inviteUrl: null` plus
      `inviteUrlErrorCode: "INVITE_LINK_UNAVAILABLE"` and `inviteUrlError`.
      **Detail to operators only:** a `platform_admin` caller (and the
      provisioning/admin-resend routes) gets the sentence naming `APP_URL`; a
      tenant user (a firm_admin inviting staff) gets "The invite link could not
      be created. Contact support."
    - **`render.yaml` does not declare `APP_URL`**, and `.env.example:71` sets
      it to the production app origin. Set it by hand per environment and say
      so in every deploy (`docs/runbooks/render-deploy.md` section 3,
      `environments.md` section 1). `[UNVERIFIED: whether it is set on either
      live API.]`
    - **Consumers:** the three apps must treat `inviteUrl: null` as a state, not
      an error to swallow (see the 2026-12-17 entry in
      `meru-core-fe/immistack/AGENTS.md`). Spec: `src/core/mail/mail-app-url.spec.ts`.

19. **2026-12-17 — tenant routes tightened, and the operator override fixed.**
    *Not deployed.*
    - `PATCH /tenants/:id/upgrade` is **platform_admin only**, behind
      `NoImpersonationGuard`, audited with a CRITICAL row under the target
      tenant written before the change (old plan, new plan, actor). It had
      no `@Roles`, so any signed-in role could change its own firm's plan,
      unaudited. An unknown plan is a 400. It rewrites `settings.limits` and
      `settings.features`, never the frozen `settings.modules` grant.
    - `GET /tenants/:id/stats` is `@Roles(PLATFORM_ADMIN, FIRM_ADMIN, STAFF)`;
      a `client` token now gets 403. Another tenant still needs
      `platform_admin` and runs inside `runAsGod`.
    - Tenant `:id` path parameters on `tenant-provisioning`, `operator`,
      `platform` and `platform-documents` controllers are `ParseUUIDPipe`: a
      malformed id is a 400.
    - `PUT /tenants/:id/entitlements` (operator override): the plan-allowance
      read that feeds the audit context now runs inside its own `runAsGod`
      (CRITICAL row first). It ran on the operator's own tenant binding, where
      FORCE RLS on `tenants` hid the target, so every real override answered
      400 "Tenant not found".
    - Specs: `src/iam/tenant-plan-upgrade.spec.ts`,
      `src/iam/tenant-stats-roles.spec.ts`, `src/iam/tenant-id-param.spec.ts`,
      `src/iam/operator-override-god-read.spec.ts`.

20. **2026-12-17 — partner-journey simulation on dev: findings NOT yet fixed.**
    The two backend defects it found (item 18, and the override 400 in item
    19) are fixed in the tree. Still open:
    - **A provisioned firm cannot complete onboarding.** The ImmiStack wizard
      saves nothing for most of its steps and a firm admin created through
      `POST /tenants` sees "already set up" (see
      `../meru-core-fe/immistack/AGENTS.md`). The wizard is to be rebuilt
      against `docs/adr/0035-firm-setup-wizard-contract.md`.
    - **No logo upload exists.** `grep -rn -i logo src --include='*.controller.ts'`
      finds no upload route; branding takes a `logoUrl` string.
      `[UNVERIFIED: not exhaustive.]`
    - **No read-only view of a firm for a support session.** The backend refuses
      writes under an impersonation token (item 12); no screen uses a
      per-request support token yet.
    - **Billing and queue views for platform admins have no route.**
      `src/billing/billing.controller.ts` and `src/queue/queue.controller.ts`
      read only the caller's own tenant (`req.user.tenantId` / `@TenantId()`);
      neither accepts a target tenant id.

21. **2026-12-18 — firm setup wizard, backend slice 1 (ADR 0035).** *Uncommitted,
    not deployed. Migration M6 (`1757800000000-AddFirmSetup`) has run only on a
    throwaway local database: run it on a database before pushing code that
    reads its tables there (`staging` auto-deploys).* Detail: `CHANGELOG.md`,
    "Firm setup wizard, backend slice 1".
    - Routes: `GET`/`PUT /tenant/profile` (GET any member, PUT `firm_admin`);
      `GET /tenant/onboarding`, `POST .../steps/:key/skip`, `.../unskip`,
      `.../steps/modules/confirm`, `.../complete` (all `firm_admin`).
    - **Tenancy:** every new query binds the tenant from the JWT as `$1`
      (`"tenantId" = $1`, or `t."id" = $1` on `tenants`), and the four new
      tables carry ENABLE + FORCE RLS with `meru_app` limited to SELECT,
      INSERT, UPDATE. No route takes a tenant id from the request.
    - **One completion rule:** `isOnboardingComplete`
      (`src/tenant/onboarding/onboarding-policy.ts`) is read by both
      `GET /tenant/onboarding` and `BrandingService`. A firm completed by the
      old wizard reads `completed: true, completedAt: null` (no date was ever
      recorded; M6 stores `completedViaLegacyFlag` rather than inventing one).
    - *(Superseded by item 22.)* **The AU `tax_invoice` is refused for every firm** (`MER-RES-0007`): it
      requires the ABN and prints it nowhere. Waits on Kyle's ruling on how a
      registration is printed. Base, CA, UK and NZ still produce a "Tax
      invoice" with no registration required; reported, not changed.
    - Firm-fact refusals on generation are `MER-VAL-0007` with
      `details.facts[].reason`; wording to Ruth.
    - **Booted locally** against a throwaway Postgres on `localhost` with every
      variable set explicitly and no `.env` in the working directory:
      `Nest application successfully started`; route status codes in the
      CHANGELOG entry. Not run on dev or production.
    - Not built: banking and import routes (tables exist), hosting
      acknowledgement (`HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION = false`
      until Kyle's hosting step lands), every screen.

22. **2026-12-18 — tax invoice printing (ADR 0035 D4a) and invitation pins
    (ADR 0037 D1).** *Uncommitted, not deployed.* Detail and release note:
    `CHANGELOG.md`, "Tax invoice printing and invitation pins".
    - **Apply migration `1757900000000-AddSignupInvitePins` before the code**
      (two nullable invite columns; `down()` drops them). Minting and the
      preview fail without them.
    - **Unpinned, CA, UK and NZ firms now get `MER-RES-0007`
      (`no_registration_declared`) on `tax_invoice`.** AU firms with a complete
      profile and GST registered get the invoice with legal name and ABN in the
      header, no GST line.
    - **Setting `REGISTRATION_DOCUMENTS`** (`allowed` | `refused`, unset =
      `allowed`): `refused` turns off every template that requires a firm
      registration, per environment (`src/documents/template-printing.ts`).
      The operator's switch for ADR 0035 Q11. Not in `render.yaml`.
    - Packs: immigration 2.17.0, AU 2.16.0, CA/UK/NZ 2.11.0; GRC unchanged.
    - New public route `POST /tenants/invitations/preview` (token in the body;
      four-key answer; one 404 for any dead token; 10 per IP per 15 minutes).
      **Tenancy:** none by design; a `runAsSystem` lookup of one pre-tenant row
      by SHA-256 digest, plus `config_packs` (platform data).
    - Pack merge no longer collapses base elements sharing an identity; an
      ambiguous overlay element fails the load.
