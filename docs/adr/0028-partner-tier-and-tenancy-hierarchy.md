# 0028 — Partner tier and tenancy hierarchy: a partner is a kind of tenant, read-only signed database logins are the wall, single-use audited gateways are the door

**Status:** Proposed — 2026-11-17. **Amended three times on 2026-11-17** after Anton's three security reviews
(round 1: C1–C13; round 2: C14–C24; round 3: C25–C33; each APPROVE WITH CONDITIONS). All thirty-three conditions
are written into the decisions below; §11 is the review record. Not merged. Nothing here is implemented. Owner: Kyle
(architect). Implementation: Luke (`backend-dev`) for the schema, logins, pools, gateways and routes; Mira
(`frontend-dev`) for the partner console, the dashboard split and the read-only banner (Elena designs it); Jonas
(`platform`) for login provisioning, connection strings, the signing key, the staging rehearsal and the Render
settings. Gates: **Anton (`secops`) is mandatory on every decision** and must confirm that C25–C33 are complete as
written (§11). **Owen (`quality`) is mandatory** and writes the isolation suite in §7 failing first,
release by release, before Luke's code. Neither reviewer's approval is implied by anything written here.

**Amended a fourth time, 2026-12-17 (Kyle), against the operator's decisions of that day** and against the code
on branch `phase2/hardening-1` (84 changed paths, uncommitted, unreviewed). **Not re-reviewed.** Owen gates this
ADR next (it has never had an Owen gate); Anton re-reviews the parts marked *(A4)*. What changed, in one place:
§12. In short: AI is no longer a gate for anything here (§12 item 1); **D12 (new)** decides brand storage, the
partner → firm brand cascade, custom domains with a unique index and DNS ownership proof, the per-partner app
host and the per-partner sending domain, because the partner tier cannot be handed to a real partner without
them; D8's lead-intake rename target is corrected to `referredBy`, because `referrer` is already taken
(§12 item 3); **§6A (new)** is the implementation order Luke follows. Status stays **Proposed**.

**Amended a fifth time, 2026-12-17 (Kyle, A5), after Owen's first gate: FIX, not BLOCK.** His ten items and the
fifteen `it.todo` questions in his failing specs are answered in **D13 (new)**; §13 maps each to its answer. In
short: a partner's countries are `tenants."allowedCountries"`; a partner on a firm route, and a dead grant, are 404;
the exception filter writes grant refusals; guards read the grant from the verified token, everything after them from
`TenantStore.grant`; counts are `{staff, clients}`; the partner's name on a Qognition address; one partner domain, the
user's account picks the firm; `POST /tenants` defaults to the house partner; ADR 0037's states are for firms only;
M1 loses its fixed timestamp; B0 defines an MFA-verified session. Status stays **Proposed**; Anton reviews D13.6 and
D13.10.

**May Luke start?** (Anton, round 3.) Release 0: yes, once the Wave 0 commit is gated. Release C: yes. Release A:
yes to build; M1 does not run in production until Q2 is read (C25 and C26 are now in the text). B0: once Anton has
reviewed D13.10 (A5). B1: the pool spike now; M2, the key and the binding rows only after Anton confirms C27–C31 as
written and Jonas's `meru-dev` checks (§6 "Rehearsal") pass. B2: no, until B0 and B1 are live and C27, C32 and C33
are confirmed. Full table in D11.

**Decides what [ADR 0024](0024-platform-groundwork-apps-snap-on.md) D5 deferred** (the partner tier) and answers
[ADR 0023](0023-neon-better-auth-federation-rollout-and-control-centre.md) D9's instruction to revisit D3's
uniqueness rule (§2, D9: it stands). **Amends [ADR 0016](0016-partner-referral-portal-and-commission.md)**: its
role is renamed (D8). The text edit to 0016 is a follow-up after this ADR is gated; this ADR does not edit it.

**Founder decisions this ADR builds on (2026-11-18, fixed, not re-decided here):** four levels, Meru admin →
partner → firm → users; one shared system, partners walled off; a partner sees firm details and usage only, and
opening a firm's client records needs the firm to grant time-limited access, recorded in the firm's own log;
impersonation is read-only; Qognition's own ImmiStack is a "house partner"; one person, one account; "partner"
means the reseller tier.

**Operator decisions of 2026-12-17 (fixed, not re-decided here; source: the approved plan
`~/.claude/plans/reflective-sprouting-storm-of-22a83e6e-4b3b-44d3-abce-bf6173b99a2d.md`):** the first client is a
white-label partner on the shared platform; the real partner tier is built now, not an interim; the platform and
operator dashboard come first, then ImmiStack under the partner's brand; **ship without AI first (AI is no longer
a gate for the first partner sale)**; firms replace HubSpot (contacts, pipeline, forms, lead capture on day one);
one firm setup wizard (ADR 0035); real client data only once the safety and legal blockers are closed.

**Line numbers** were read on 2026-11-17 in a working tree carrying large uncommitted changes on branch
`wave0/back-online`. Re-grep the symbol before relying on one. Every host is offline, so `/api-json` was not
read, and no database was queried. `[UNVERIFIED: /api-json — hosts offline]` **The fourth amendment's citations
(§1.7, D8's correction, D12) were read on 2026-12-17 on branch `phase2/hardening-1`.**

---

## 0. In plain words (for the founder)

- **A partner is stored the same way a firm is: as a "tenant".** Each tenant gets a label saying what it is:
  Meru itself, a partner, or a firm. Every firm points at exactly one partner. Today's firms all move under
  Qognition's own "house partner" (one per app), so nothing changes for them on day one.
- **Partner staff are ordinary user accounts inside the partner's own tenant.** One person, one account, as now.
- **The database keeps partners out of firm records.** Partner requests use their own database login, on their
  own connections. That login can only read, and only a short list of facts about the partner's own firms: names,
  plan, status, user counts, usage. It has no permission on client tables at all. Each connection also carries a
  signed note of who is asking, which the database checks **on every table that login can read**, so code running on
  that connection cannot pretend to be another partner or another firm. (The previous version of this ADR checked
  the note on three of those tables only; three others still accepted an unsigned firm id. That is corrected.)
- **What the database does not protect against:** anyone at Meru holding the database owner password, the Neon
  console login or the main application password can read every firm's records outside the app and outside any
  audit. That is how the platform is run today. §2 D5 names who holds them and makes any use outside a migration a
  recorded break-glass event.
- **A partner never holds a key to a firm, with one stated exception.** The partner creates a firm and Meru emails
  the firm's first admin an invitation; the partner never sees the link and can never add a second admin. **But the
  partner types that first admin's email address, so a partner that types an address it controls owns that firm.**
  We flag it when the admin's email domain matches the partner's, and every firm admin is emailed whenever the
  admin list changes. Contracts carry the rest.
- **A firm can open a door, for a limited time.** A firm admin approves a request from their partner (or from Meru
  support): 4 hours by default, never more than 24 hours after approval, no extensions. While it is open, the named
  person sees the firm's app exactly as a chosen user sees it, cannot change anything and cannot download lists in
  bulk. The database checks, on every query, that the door is open and signed, and closes it as soon as that
  person's account changes. Every page viewed, every result and every refused attempt is written in the firm's own
  log, with the person's name and where they connected from, before anything is sent. Every firm admin is emailed
  when a door is opened.
- **Partner staff must use two-factor sign-in for everything except setting it up.**
- **Meru admins lose the ability to impersonate a firm user, inside the app, without the firm's say-so.**
- **The existing in-firm "referral partner" idea is renamed to "referrer"**, so "partner" means one thing.
  (On the lead form the field becomes "referred by", because "referrer" there already means the web page a
  visitor came from.)
- **(A4) The partner's brand and web addresses.** Each partner has one brand (name, logos, colours, support
  and policy links) and its own web address for the app, which Meru checks the partner really owns before it
  goes live. Each firm under it may change only what the partner allows, and the database enforces that. No
  two customers can ever hold the same web address. The legal notices (where data is hosted, "not an
  electronic signature", "sandbox") are not part of the brand and no rebrand can remove them. Email to a
  firm's clients goes out under the partner's own sending domain once it is verified, and under Meru's until
  then.
- **(A4) No AI is needed for any of this.** Nothing in the partner tier waits for AI.
- **One decision is yours (§8 Q15):** whether to close, before the first real partner, the gap that would let
  code running on one partner's connection read another partner's firm list. **I recommend closing it.** The
  previous version told you it was already closed by default; it was not, because three tables still accepted an
  unsigned id. This version adds the missing rules, so it is closed when they ship: the firm list in B1, usage and
  access requests in B2. It costs a handful of database rules on top of a mechanism we build anyway.
- **Two Release A traps found from today's production numbers are now guarded.** Marking Meru's own tenant as the
  "platform" tenant would have locked out any firm user sharing it at next sign-in; M1 now refuses unless that
  tenant holds only Meru admins. And M1 refuses to run unless the two Wave 0 migrations are already applied (they
  now are, measured today).
- **Release order:** two small fixes that leak information between firms today; the labels and house partners;
  two-factor enforcement; the partner database login, with no visible change; the partner tier itself; only after
  every isolation test passes, the first real partner. Until that first real partner exists, all of it can be
  undone without data loss.

---

## 1. Context — what the code does today

### 1.1 Nothing sits above a tenant

- `Tenant` has no parent, kind or partner column (`src/iam/entities/tenant.entity.ts:47-149`). `vertical` is a
  Postgres enum column, `NOT NULL` (`:63-65`).
- `tenants.settings` holds secrets-adjacent values next to harmless ones: `notifications.slackWebhook` (`:96`),
  `ssoConfig` (`:107-113`), and `metadata.stripeCustomerId` (`:128`). **Any design that lets a partner read whole
  `tenants` rows leaks these** (R3).
- `users.email` is globally unique (`src/iam/entities/user.entity.ts:42-43`); `roles` is a `simple-array` text
  column (`:92-93`). `password` (`:45-46`) and `mfaSecret` (`:69-70`) are `select: false`; there is no
  recovery-code column. `verifyMfaSetup` and `disableMfa` select `mfaSecret` explicitly
  (`src/iam/iam.service.ts:638-642, 778-781`).
- `sessions` carries `tokenHash` and `refreshTokenHash` (`src/iam/entities/session.entity.ts:35-39`).
  `document_versions` carries `encryptionKey` (`src/documents/entities/document-version.entity.ts:80`),
  `select: false` and nulled by Wave 0 `1757400000000`, but still a key column.
- `config_packs` has no `"tenantId"` (`src/tenant/entities/config-pack.entity.ts:10`): it is global.

### 1.2 How tenant isolation works now

- The app connects as `meru_app` (no `BYPASSRLS`). On every pool checkout, `applyRlsToDataSource` runs
  `set_config('app.current_tenant_id', …)` and `set_config('app.bypass_rls', …)` on the same connection
  (`src/core/tenancy/rls.datasource.ts:104-111`), and releases and throws if it cannot. **`meru_app` sets
  `app.bypass_rls` itself.** Custom settings are writable by any session.
- Every table with a `"tenantId"` column gets `tenant_isolation`: `USING (app.rls_bypassed() OR "tenantId" =
  app.current_tenant_id())` (`src/migrations/1753500000000-AddTenantRowLevelSecurity.ts:139-171`); `tenants`
  itself uses `id = app.current_tenant_id()` (`:184-188`); `app.rls_bypassed()` is `current_setting('app.bypass_rls')
  = 'on'` (`:88-93`). 68 of 68 tenant tables forced, 74 policies (workspace `CLAUDE.md` §8).
- **Stated once:** anything that can execute SQL on a `meru_app` connection can read every tenant. Tenant
  isolation today protects against code bugs on the query layer, not against SQL execution. Anton's grep found no
  injectable raw SQL, but that was a grep, and this ADR does not depend on it.
- **No `SECURITY DEFINER` function and no `REVOKE` exists in any migration or script today** (Anton's grep,
  2026-11-17). By default every role can create temporary tables, and `pg_temp` is searched first for relations
  unless a function's `search_path` lists it explicitly last. Nothing in `src` or `scripts` creates a temporary
  table (grep, 2026-11-17).
- `TenantStore` carries `tenantId` and `bypass` only (`src/core/tenancy/tenant-context.ts:14-22`). It is a
  deliberately mutable plain object (`:8-12`); `TenantContext.get()` returns it to any caller and `setTenantId`
  (`:52`) has 6 non-spec callers. **`TenantContext.run` replaces the store** (`:36-38`; 10 non-spec call sites);
  **`runAsSystem` keeps the parent and adds bypass** (`:78-81`; 33 non-spec files, including `IamService.inviteUser`,
  `iam.service.ts:1147-1150`). **Event listeners run in the emitter's async context** (`queue.service.ts:96`,
  `notifications.service.ts:144`, `storage.service.ts:242`). **ADR 0023 D13's `impersonatedBy` is not in
  `TenantStore` yet**; it is a precondition (D11).
- `AuthAttemptLimiter` binds its own reads and writes with `TenantContext.run({tenantId})`
  (`src/iam/services/auth-attempt-limiter.service.ts:432, 719, 762`) and, by design, never throws: on a database
  error it falls back to per-process counting (`:281-289, 641-647`). Its boot self-test runs under `runAsSystem`.
- `runAsGod` writes a CRITICAL audit entry into the target tenant before the work and rethrows if it cannot
  (`src/core/tenancy/tenancy.service.ts:44-75`). 17 call sites, all in operator/platform controllers.
- Inside a tenant, reach is decided by `hasTenantWideReach` (`src/common/access.ts:125-127`).
- **Grants to `meru_app` are explicit, table by table.** Default privileges from `1753500000000` apply only to
  tables created by the role that set them; `AddAuthAttempts` (`1757500000000:28-35, 66-68`) records production
  refusing to boot when that was missed.
- **Production refuses to boot without its prerequisites:** `assertRlsEnforceable` (`rls.datasource.ts:145-170`)
  and `AuthAttemptLimiter.onModuleInit`, which runs the real count queries and refuses under `NODE_ENV=production`
  if `auth_attempts` or migration `1757100000000` is missing (`auth-attempt-limiter.service.ts:319-356`).
- `MigrateService` bootstraps an empty database with `synchronize()`, replays a fixed list of RLS migrations
  (`src/jobs/migrate.service.ts:151-161`), **inserts every migration as applied** (`:171-178`), then refuses to
  finish if any table lacks ENABLE + FORCE (`:194-210`). So a database built that way **cannot rehearse a
  migration production has not run** (Phase 1 operations plan, item 3).
- **The pool.** TypeORM is `^0.3.31` (`package.json:82`; installed 0.3.31). `PostgresDriver.connect()` builds one
  `this.master = createPool(options, options)` when replication is off; every query runner obtains its connection
  through `driver.obtainMasterConnection()`, which `rls.datasource.ts:87-128` already replaces on the driver
  instance (Anton's read of `node_modules/typeorm/driver/postgres/PostgresDriver.js:256-264, 1190` and
  `PostgresQueryRunner.js:46-82`). `max: 10` off Vercel (`app.module.ts:112-114`); Render runs one instance.
  **The pool is created with `ssl: { rejectUnauthorized: false }` (`app.module.ts:107`)**: encrypted, but the
  server's certificate is not checked. Live today.

### 1.3 Roles

- `PlatformRole` has four members; `ROLE_PRECEDENCE` is `platform_admin, firm_admin, staff, client`
  (`src/iam/enums/platform-role.enum.ts:20-41`). `canGrantRole` fails closed on unknown roles (`:64-77`).
- `IamService.resolvePrimaryRole` returns `staff` for a user holding only unknown roles (`iam.service.ts:493-502`).
- `PolicyGuard` lets any authenticated caller through a route with no `@Roles` (`policy.guard.ts:39-48`); 170 of
  351 handlers have none.

### 1.4 Impersonation and invitations

- `POST /tenants/:id/impersonate` is `platform_admin` under `runAsGod` (`src/iam/operator.controller.ts:231-300`);
  `issueImpersonationToken` picks the oldest active user and signs a 15-minute token that **cannot be revoked**
  (`jwt.strategy.ts:67-71`) and **is not read-only** (`iam.service.ts:1973-2045`).
- **An invitation link is a bearer credential, and the API returns it to the caller**: `inviteUser`
  (`iam.service.ts:1234-1244`), `resendInvite` (`:1364`), tenant provisioning (`tenant-provisioning.service.ts:736`).
- `inviteUser` answers "That email is already registered on the platform" for an email in another tenant
  (`iam.service.ts:1152-1157`). **Live today** (Anton F-11).
- `IamService.changePassword` (`:1003`) has no caller. Password reset is `@Public`.

### 1.5 Other places a partner boundary has to hold

| Layer | Today | Evidence |
|---|---|---|
| Storage keys | `tenants/<tenantId>/files/<fileId>/v<n><ext>`, asserted on every operation | `src/storage/storage.service.ts:1038-1046` |
| Signed file URLs | live up to 15 minutes; no database check when used | `storage.service.ts:92-102` |
| Bulk export | `GET /crm/entities/export`; `POST /audit/logs/export` (`@Res`); `POST /analytics/reports/:id/export` | `crm.controller.ts:306`; `audit.controller.ts:144-151`; `analytics.controller.ts:290` |
| Response serialisation | `ResponseEnvelopeInterceptor` maps the handler's return value before the response is written; it passes Buffers, streams and `headersSent` through | `src/core/interceptors/response-envelope.interceptor.ts:27-41` |
| A cache that crosses tenants, **live today** | `DocIntelEngine.seenHashes` | `src/ai/engines/doc-intel.engine.ts:187, 211-219` |
| Scheduled jobs | queue drained by `/jobs/tick` under `CronSecretGuard`, no principal; `runTenantBoundSweep` binds each item with `TenantContext.run` | `queue.processor.ts:82-90`; `tenant-bound-sweep.ts:69-95` |
| Cookies | one host-only refresh cookie per app: `is_rt`, `gx_rt`, `md_rt` | `meru-core-fe/*/lib/api/session-cookie.server.ts:15-16` |
| Webhook secrets | `inbound_webhook_endpoints.secret` in clear, not `select: false` | `inbound-webhook-endpoint.entity.ts:53-58` |
| Audit chain | unkeyed SHA-256 | `audit.service.ts:672` |
| Tenant deletion | hard purge retired; `audit_logs` refuses DELETE by trigger; `users."tenantId"` `ON DELETE NO ACTION` | `tenant-provisioning.service.ts:538-571`; `1755200000000:45-47`; `1738470000000:100` |
| Login writes on every sign-in | `userRepo.update(user.id, {lastLoginAt})` | `iam.service.ts:758` |

### 1.6 Production and dev facts, measured on 2026-11-17 by MARS

| Fact | Consequence here |
|---|---|
| **Both Wave 0 migrations are applied on production**: `1757400000000` and `1757500000000`, **52 applied in total** | C26's precondition holds today; M1 still checks it |
| **pgcrypto is installed on production** (present in the schema dump), and `CREATE EXTENSION pgcrypto` succeeded on the new dev database, **Neon project `meru-dev`, `us-east-2`, Postgres 18** | pgcrypto is offered on PG 18; W7 can use `hmac()`. Which schema production's copy lives in is not yet read (§6 dev checks) |
| **Production is Postgres 18.7**; session `TimeZone` GMT | `BEGIN ATOMIC` is available and mandatory (C30). GMT is a measurement, not a guarantee: W7 never parses a timestamp (C28 b) |
| **Production holds 4 tenants, all `immigration`, and 7 users.** Anton's review records the caller's role breakdown as 4 `firm_admin`, 1 `staff`, 1 `client`, 1 `platform_admin` | M1 creates exactly one house partner. Row 41's GRC case is proven on `meru-dev` with a synthetic tenant. With one `platform_admin` among 4 tenants, it is likely `[UNVERIFIED]` that the platform admin shares a tenant with firm users (Q2, C25) |
| **`config_packs` holds 0 rows on production**: the loader is skipped and has never run against this database since the 2026-09-10 cutover. A reload is the next deploy step | Not a 0028 matter (§10). `meru_partner` and `meru_grant_reader` read `config_packs` under the global-table waiver |
| **`meru-dev` is a structure-only copy of production**: 69 tables, 74 policies, 68 with FORCE RLS, migration history copied; both Wave 0 migrations were rehearsed there first | **M1–M4 rehearse on `meru-dev`** (§6). It has its own `meru_app` password and will have its own HMAC key, never production's |
| **Production contains a `neon_auth` schema and a `neon_auth` role** | personal data outside Meru's RLS; ADR 0023 D11-A's privilege check now has something to find, and it must cover the three new roles (C31) |

**Still unmeasured:** users by role per tenant (Q2); the `neon_auth` role's attributes and grants, `PUBLIC`
privileges in `neon_auth`, and its row counts; `BYPASSRLS` role creation and the `TEMP` revoke on `meru-dev`;
whether Neon's proxy rewrites the backend pid seen by the client (irrelevant to correctness under C28 e, which reads
`pg_backend_pid()` server-side).

### 1.7 Brand, domains and mail today (A4; read 2026-12-17 on `phase2/hardening-1`)

| Fact | Evidence |
|---|---|
| Brand is per tenant, inside `tenants.settings.branding` jsonb: `logo`, `colors.primary`, `colors.secondary`, `customDomain` are typed; `faviconUrl`, `displayName`, `timezone`, `onboardingComplete` are written untyped | `src/iam/entities/tenant.entity.ts:74-80`; `src/tenant/services/branding.service.ts:46-70` |
| One write path, `PUT /tenant/branding`, `platform_admin` or `firm_admin`; read-modify-write of the whole `settings` object (a concurrent settings write is lost) | `src/tenant/controllers/branding.controller.ts:43-48`; `branding.service.ts:46-70` |
| `logoUrl` and `faviconUrl` accept **any URL** (`@IsUrl({ require_tld: false })`), and `GET /tenants/resolve` returns the logo URL to an **anonymous** caller, so a pre-login page loads an image from wherever a firm admin pointed it | `src/tenant/dto/branding.dto.ts:10-20`; `tenant-provisioning.service.ts:1205-1210` |
| **Nothing writes `settings.branding.customDomain`.** `BrandingDto` has no such field and says custom domains "need DNS + TLS provisioning, not a settings row" | `branding.dto.ts:4-8`; grep `customDomain` in `src`: the entity type, the resolver and two comments only |
| **Yet `GET /tenants/resolve` (`@Public`) matches on it**, under `runAsSystem`, with `lower(t.settings->'branding'->>'customDomain') = :hostname` and `getOne()`: **no unique index, no ownership proof, no ordering**. If two tenants held the same value, whichever row Postgres returned first would brand the login page | `src/iam/tenant-provisioning.controller.ts:411-432`; `tenant-provisioning.service.ts:1157-1211` (query at `:1194`) |
| The slug path resolves `<slug>.<BASE_DOMAIN>` for **any** tenant row, partner or platform included once `kind` exists; nine labels are reserved | `tenant-provisioning.service.ts:59-69, 1174-1185` |
| CORS is a fixed list in code plus an additive env var; nothing comes from data | `src/common/cors-origins.ts:14-69` |
| Mail: one sender, `RESEND_FROM`, for every tenant; the firm's name rides on the display name only; `settings.notifications.emailFrom` is deliberately ignored because Resend sends only from a verified domain | `src/core/mail/mail.service.ts:106-107`; `src/core/mail/mail-brand.ts:40-85` |
| Every emailed link uses one `APP_URL` (fallback `https://app.immistack.com`), whatever the recipient's partner | `mail.service.ts:115` |
| The upload route a logo would use, `POST /storage/upload`, has `AuthGuard('jwt')` and no role decision: any signed-in role, `client` included, may upload, with a caller-supplied `mimeType` | `src/storage/storage.controller.ts:55-97` |
| "Partner" already means a referring party in lead intake: `defaultPartner` and `partner` columns, `dto.partner`, attribute `intakePartner` labelled "Referring partner" | `src/migrations/1757000000000-AddLeadIntake.ts:41,76`; `src/crm/intake/lead-intake.service.ts:247,470`; `packages/config-packs/verticals/immigration.json:2199-2200` |
| **`referrer` is already taken on the same form**: `CaptureLeadDto.referrer` is "where the visitor came from, as the page saw it", stored as `intakeReferrer` and labelled "Referrer" | `src/crm/intake/dto/capture-lead.dto.ts:87-94`; `lead-intake.service.ts:468`; `immigration.json:2189-2191` |

---

## 2. Decisions

### D1 — A partner is a tenant row with `kind = 'partner'`. Every firm has exactly one `partnerId`. There is no separate partners table.

**Schema change to `tenants`:**

| Column | Type | Rule |
|---|---|---|
| `kind` | `varchar(16) NOT NULL` | `CHECK (kind IN ('platform','partner','firm'))`. Not a Postgres enum (R12) |
| `partnerId` | `uuid NULL`, `REFERENCES tenants(id) ON DELETE RESTRICT`, indexed | `CHECK ((kind = 'firm') = ("partnerId" IS NOT NULL))` |
| `allowedCountries` *(A5)* | `text[] NOT NULL DEFAULT '{}'` | partner rows only; a Meru admin writes it; empty means no firm may be created. D13.1 |

**Invariants the database enforces (trigger `app.enforce_tenant_hierarchy()`, `BEFORE INSERT OR UPDATE ON
tenants`, installed by M1):**
1. `partnerId` must name a row whose `kind = 'partner'`.
2. `kind` never changes after insert.
3. `partnerId` changes only when `app.rls_bypassed()` is true (a Meru admin transfer under `runAsGod`, D6).
4. When `app.current_partner_id()` is set, an INSERT must have `kind = 'firm'` and `partnerId =
   app.current_partner_id()`, and an UPDATE must not change `partnerId`. **M1 creates `app.current_partner_id()`
   and `app.current_user_id()` (C24)**, each returning `NULL` while no binding writes the setting, so after
   Release A this rule is inert and every tenant write succeeds. It takes effect when B2's binding starts writing
   the setting.
5. A firm's `vertical` equals its partner's `vertical`. Applies only to `kind = 'firm'` rows.
6. At most one `kind = 'platform'` row (partial unique index).
7. *(A5)* `allowedCountries` changes only when `app.rls_bypassed()` (D13.1).

**Who lives where:** Meru admins in the single `platform` tenant; partner staff in their partner's tenant, holding
only partner roles (D7); firm users in their firm's tenant, holding only `firm_admin`, `staff`, `client` (and
ADR 0016's `referrer` if built).

**Trigger `app.enforce_user_roles()` (`BEFORE INSERT OR UPDATE OF roles, status, "tenantId", email ON users`)**,
family rule from M1, the rest from M2. **It fires only when one of those columns actually changes** (`IS DISTINCT
FROM`, C25), never on `lastLoginAt`, `updatedAt` or any other column, because login writes `lastLoginAt` on every
sign-in (`iam.service.ts:758`) and a rule evaluated on every update would lock out any existing user whose tenant's
kind no longer matches their roles. Rules 1 and 2 test `roles`, `status` and `"tenantId"`; `email` is in the column
list for rule 3 only.
1. **Family:** a user's roles belong to their tenant's kind.
2. **Rank, for partner staff (C13, C20):** a change to `roles` or `status` of a user in a `kind = 'partner'` tenant
   is allowed when **either** `app.rls_bypassed()` is true (a `platform_admin` under `runAsGod`, which audits
   first: creating a partner's first `partner_superadmin`, `retire`'s staff lock-out) **or**
   `app.current_user_id()` names an active user of the same tenant whose highest role ranks at or above both the
   old and the new roles. Firm-side rank stays in `canGrantRole`.
3. **A partner adds a firm admin only to an empty firm (C3, C20):** when `app.current_partner_id()` is set, an
   INSERT of a `firm_admin` is refused unless the firm has **zero users**, and any UPDATE of `roles`, `status` or
   `email` on a firm user is refused. So a partner cannot add an admin to a firm whose only admin was deactivated;
   that recovery goes through a Meru admin.

**House partners (C9).** M1 creates one house partner per `vertical` value present among the tenants it
backfills, each with a fixed id. `[NEEDS DATA: production tenants grouped by vertical]` `[NEEDS DATA: names and
slugs, proposed "Qognition ImmiStack" / "qognition-immistack" and "Qognition GovX" / "qognition-govx"]`

**The platform tenant (C25).** M1 marks a tenant `kind = 'platform'` **only if every user in it holds only
`platform_admin`**. Otherwise it refuses, naming the count of users by role in that tenant, and Q2 is resolved
before M1 is re-run: the operator creates a **fresh platform tenant** with new operator accounts (one person, one
account) and locks the old operator account in the firm tenant. M1 never marks a tenant holding firm users as the
platform. The platform tenant keeps its `vertical` value; nothing reads it for `kind = 'platform'`, and ADR 0024 D1
decides whether it becomes nullable. `[NEEDS DATA: users by role per tenant on production, Q2]`

**What belongs to the partner organisation** goes in ordinary tables with `"tenantId"` = the partner's tenant id.

### D2 — The wall: two read-only database logins on their own pools, each connection carrying a signed context the database verifies. The 74 existing policies are not edited.

**What the wall holds against, once B2 is live.** The partner-pool rows assume Q15 is answered "close" and C27's
restrictive policies are in place on every table the partner login reads; the alternative is in Q15.

| Threat | Can a partner reach a firm's client records? |
|---|---|
| A bug in partner code, through TypeORM | **No.** The partner login has no privilege on client tables and can only read (W3) |
| Shared code that calls `runAsSystem`, `TenantContext.run`, `setTenantId` or emits an event inside a partner request | **No.** The identity fields are locked and survive nesting; bypass is inert on the partner pool; a foreign tenant id throws; channels are single-use (D3) |
| SQL executed on a partner connection: `RESET ROLE`, `SET ROLE`, any `set_config`, temporary tables | **No.** A separate read-only login with nothing to switch back to; policies read only the signed, verified context; no `TEMP`; definer functions pinned (W5, W6, W7). **No write of any kind.** Residual: the partner's own rows only |
| SQL executed on a grant connection | Only the firm named in the connection's verified context, while that grant is live. A known grant id without the signature reaches nothing. Residual: all of that firm's records, not only the subject's |
| SQL executed on a `meru_app` connection | Everything. **Unchanged from today** (§1.2) |
| A partner obtaining a firm credential (invitation link, token) | **No** (D3 G2, D6) |
| A partner naming an address it controls as a firm's first admin | **Yes: it owns that firm.** Stated residual; flagged, notified and contractual (D6) |
| A Meru person holding the owner credential, the Neon console or `DATABASE_APP_URL` | Everything, outside the app and the audit log. Named and controlled in D5 (C12) |
| **Code execution in the Node process** | **Everything.** It holds `DATABASE_APP_URL` and `DB_CONTEXT_HMAC_KEY`, so it can also forge any signed context (C29). Not new: `DATABASE_APP_URL` alone already reads every tenant |
| A data-carrying copy of production outside Neon (a `pg_dump` with data, a branch handed to a contractor) | Everything in the copy; and, **if the key row travelled with it**, the ability to forge a partner or grant context against production. Hence C29: dumps exclude the key table's data, and the key is rotated after any such copy |

**W1 — A partner session is bound to its own tenant.** `app.current_tenant_id` = the partner's tenant id, so
`tenant_isolation` hides every firm row in every tenant table.

**W2 — Partner visibility comes from `TO meru_partner` SELECT policies that read the verified context, never a raw
setting (C16).** `(SELECT app.verified_ctx())` (W7) returns the verified partner id and tenant id, or nothing.

| Table | Policy (`FOR SELECT TO meru_partner`) | What a partner sees |
|---|---|---|
| `tenants` | `(kind = 'firm' AND "partnerId" = v.partner_id) OR (kind = 'partner' AND id = v.tenant_id)` | its firms' rows and its own, **only the columns W3 grants** |
| `firm_usage_snapshots` (D4) | `"partnerId" = v.partner_id` | daily counts per firm |
| `firm_access_grants` (D5) | `"granteeTenantId" = v.partner_id` | requests and grants addressed to it |

**Permissive policies are ORed (C27).** `tenant_isolation` is created `FOR ALL TO public`
(`1753500000000:164, 185, 207`), and M3 writes it on the two new tables too. Without more, a `meru_partner` session
that sets `app.current_tenant_id` to any known tenant id still reads that row through `tenant_isolation`, whatever
W2 says. House-partner ids are fixed in M1 and are therefore in the repository; firm ids travel in URLs and mail.
**W6 adds a restrictive `TO meru_partner` policy on every one of these three tables**, so `tenant_isolation` can no
longer add a row the verified context does not allow. **`tenants` may never go on the global-table waiver list**;
the waiver is the exploitable outcome, and the boot self-test refuses it by name.

**W3 — Two restricted `LOGIN` roles on their own pools (C1), both read-only (C15).** `meru_partner` (created by
M2) and `meru_grant_reader` (created by M3, C17) are `LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE
NOINHERIT`, with their own credentials and their own pools. **Neither is a member of `meru_app`, and `meru_app` is a
member of neither**: `RESET ROLE` returns to the restricted role and `SET ROLE meru_app` is refused. **Neither holds
`INSERT`, `UPDATE`, `DELETE`, `TEMPORARY` or `CREATE` anywhere** (C14, C15). Every privilege is explicit, table by
table; no default privileges are relied on (§1.2).

- **`meru_partner`, `SELECT` only:**

| Table | Privilege |
|---|---|
| `tenants` | `SELECT (id, slug, name, kind, "partnerId", vertical, status, plan, "logoUrl", "createdAt", "updatedAt", "trialEndsAt", "deletedAt")` |
| `users` | `SELECT` on every column except `password`, `mfaSecret` |
| `sessions` | `SELECT` on every column except `tokenHash`, `refreshTokenHash` |
| `audit_logs` | `SELECT` |
| `firm_usage_snapshots`, `firm_access_grants` | `SELECT` |
| `config_packs` | `SELECT` (global; on the reviewed waiver list) |

  Nothing else: no `auth_tokens`, `auth_attempts`, `universal_entities`, `documents` and children,
  `document_versions`, `storage_files`, `payments`, `invoices`, `tasks`, `workflows`, `communications`, `forms`, AI
  tables, `tenant_connectors`, `inbound_webhook_endpoints`, `lead_intake_keys`, `api_keys`. **Every write a partner
  request makes runs on the app pool under a named single-use binding** (D2 binding table, D3): `gate` for G2/G4,
  `selfService` for D7's seven handlers, `auditChannel` for audit entries, `limiterChannel` for the attempt limiter.
- **`meru_grant_reader`, `SELECT` only, never a credential (C5).** Postgres ignores a column `REVOKE` where the role
  holds table-level `SELECT`, so tables with secrets get column-level `SELECT`:

| Table | `meru_grant_reader` privilege |
|---|---|
| `tenants` | the same column list as `meru_partner`. **Not** `settings`, `ssoConfig`, `metadata` |
| `users` | every column except `password`, `mfaSecret` |
| `document_versions` | every column except `encryptionKey` (C22) |
| `inbound_webhook_endpoints` | every column except `secret` |
| `lead_intake_keys` | every column except `tokenHash` |
| `api_keys` | every column except `keyHash` |
| `sessions`, `auth_tokens`, `auth_attempts`, `tenant_signup_invites`, `tenant_connectors`, `firm_access_grants`, `firm_admin_change_events` | **none** |
| `tenant_merchant_accounts` | **none** (ADR 0021, Proposed, must state this when it creates the table) |
| `config_packs` | `SELECT`, on the reviewed global-table waiver list (no `"tenantId"`) |
| every other public table with a `"tenantId"` column | `SELECT`, plus the W6 restrictive policy |
| any other table without `"tenantId"` | **none**, unless added to the waiver list with review |

- **The spec.** The build fails when any table or column whose name matches `hash|secret|token|password|key` is
  readable by **`meru_partner`, `meru_grant_reader` or `meru_ctx_owner`** and not on a reviewed waiver list. The same
  spec lists every readable `jsonb` column for manual review. **It enumerates every non-system schema**, not
  `public` alone: `app`, `neon_auth` and any schema an extension or Neon adds (C31).
- **Privileges reached through `PUBLIC` count (C31).** `NOINHERIT` does not stop privileges granted to `PUBLIC`
  (by default at least `EXECUTE` on functions). ADR 0023 D11-A's check, which proves `meru_app` holds nothing in
  `neon_auth` through any path, is extended to `meru_partner`, `meru_grant_reader` and `meru_ctx_owner`: schema
  `USAGE` and `CREATE`, table, column, sequence and function privileges, and default ACLs, directly and through
  `PUBLIC`, in every non-system schema. Anything beyond W3's lists fails the self-test (D2 "Pools") and
  `rls:verify`. ADR 0023 D11-A's check itself is not built yet; this ADR depends on it being built for all four
  roles in B1.

**W4 — The database checks the grant, and the grantee, on every checkout.** When a request carries a grant, the
binding runs `SELECT app.assert_live_grant()` after writing the settings. It raises unless the grant named in the
**verified context** exists with `"tenantId"` = the verified tenant, `"granteeUserId"` = the verified grantee,
`status = 'active'`, `"decidedBy" IS NOT NULL`, `"revokedAt" IS NULL`, **`now() >= "startsAt"`** (C20), `now() <
"expiresAt"`, the grantee still current (`"securityStampAt"` earlier than `"decidedAt"`, status active), and the
subject user still active in the firm. Expiry, revocation and a change to the grantee's account take effect on the
next query. `"securityStampAt"` (new on `users`, M3) is set to `now()` by trigger whenever `roles`, `status`,
`password`, `mfaSecret`, `mfaEnabled` or `"tenantId"` changes.

**W5 — Bypass works only for `meru_app` (C1).** `app.rls_bypassed()` is `coalesce(current_setting('app.bypass_rls',
true) = 'on', false) AND current_user = 'meru_app'`. The runtime role must be named `meru_app` in every environment;
the boot self-test asserts it under `NODE_ENV=production`.

**W6 — Restrictive policies tie every restricted-login read to the verified context.** They only remove rows, only
for one role, and do not edit the 74 existing policies (R2 is a different thing).
- **Grant pool (M3):** on every table `meru_grant_reader` can read that has `"tenantId"`,
  `grant_reader_verified_only AS RESTRICTIVE FOR SELECT TO meru_grant_reader USING ("tenantId" =
  (SELECT app.verified_ctx()).tenant_id AND (SELECT app.grant_is_live()))`; on `tenants`, `id` in place of
  `"tenantId"`. Wrapped in sub-selects, both are evaluated once per query.
- **Partner pool, on every table `meru_partner` reads (C27):**

| Table | Restrictive `FOR SELECT TO meru_partner` predicate | Migration |
|---|---|---|
| `users`, `sessions`, `audit_logs` | `"tenantId" = v.tenant_id` | M2 |
| `tenants` | `(kind = 'firm' AND "partnerId" = v.partner_id) OR id = v.tenant_id` | M2 |
| `firm_usage_snapshots` | `"partnerId" = v.partner_id` | M3 (the table is created there) |
| `firm_access_grants` | `"granteeTenantId" = v.partner_id` | M3 |
| `config_packs` | none: global, no `"tenantId"`, on the reviewed waiver list | — |

  `v` is `(SELECT app.verified_ctx())`. With these, a spoofed `app.current_tenant_id` or `app.current_partner_id`
  reaches no row on any table the partner login can read.
- **The boot self-test checks W6:** every table either login can read carries its restrictive policy, or is on the
  reviewed global-table waiver list, which holds `config_packs` only; **`tenants` on the waiver list is itself a
  boot failure**. Otherwise production refuses to boot.

**W7 — The signed context (C16, built as C28 and kept as C29).** Settings are writable by the session, so on the
restricted logins the database trusts none of them on their own. The binding writes `app.ctx` on every checkout from
the partner or grant pool, before any caller's SQL runs, and `app.verified_ctx()` returns its fields only if every
rule below holds; otherwise it returns NULL, and since `col = NULL` is never true, no row passes.

**(a) Grammar (C28 a).** Exactly ten `.`-separated fields in this order, matched by one anchored regular expression:

`v1 . keyId . kind . partnerId . tenantId . grantId . granteeId . pid . exp . mac`

| Field | Form |
|---|---|
| `v1` | the literal version |
| `keyId` | 1–6 decimal digits |
| `kind` | `partner` or `grant` |
| `partnerId` | a lowercase UUID, required for `partner`, may be empty for `grant` |
| `tenantId` | a lowercase UUID, always required |
| `grantId`, `granteeId` | lowercase UUIDs, required for `grant`, **empty** for `partner` |
| `pid` | 1–10 decimal digits |
| `exp` | exactly 10 decimal digits (Unix seconds) |
| `mac` | exactly 64 lowercase hex characters |

The MAC is HMAC-SHA256 over **the whole string before the final `.`**, so `v1` and `keyId` are covered. The fixed
field count removes the empty-field ambiguity on partner contexts. **Comparison is digest against digest**
(`sha256(provided) = sha256(expected)`), never the raw MACs, so an early-exit compare cannot become a timing
oracle for a session running `DO` loops against `clock_timestamp()`.

**(b) Expiry (C28 b).** `exp` is integer Unix seconds, at most **120 seconds** after signing, compared with
`extract(epoch from clock_timestamp())`. No timestamp is ever parsed: a literal would be read under the session's
`TimeZone` and `DateStyle`, which the session can change. `now()` is not used, because it is frozen at transaction
start. A context whose `exp` is more than 120 s ahead of the clock is refused as well as an expired one.

**(c) Key (C28 c).** `app.context_hmac_keys (id smallint PRIMARY KEY, key bytea NOT NULL CHECK (octet_length(key) >=
32), "notBefore" timestamptz NOT NULL, "notAfter" timestamptz NULL)`. A key is **32 random bytes**, never blank and
never a placeholder: a weak key makes forgery trivial. An unknown `keyId`, or a key outside its validity window,
yields NULL. Rotation runs with two keys live: insert the new row, deploy with the new `DB_CONTEXT_HMAC_KEY` and
`keyId`, then set the old row's `notAfter`.

**(d) Written by bind parameter only (C28 d).** The binding passes the context as a bind parameter to
`set_config('app.ctx', $1, false)`, never interpolated into SQL text. `pg_stat_activity.query` is visible to every
session of the same role, and every partner connection is `meru_partner`, so an interpolated context could be read
from another connection, waited for on the same backend, and replayed. §7 row 68 asserts a second `meru_partner`
session never sees a context value there.

**(e) The pid comes from the server (C28 e).** On each new connection the binding runs `SELECT pg_backend_pid()`
once and caches it on the client. `client.processID` (the protocol's BackendKeyData) is never trusted: a proxy may
substitute it. A mismatch only fails closed, but it would read as "partner tier broken".

**(f) A broken connection is destroyed (C28 f).** On the restricted pools, any failure while binding destroys the
connection (`release(err)`), never returns it to the pool; and the binding refuses a connection that is not idle,
because a session-level `set_config` inside a leftover transaction is reverted on `ROLLBACK`, and an aborted
transaction would make every later binding fail. Without this, three poisoned connections take a pool of three down.
`[UNVERIFIED: how node-postgres exposes the backend's transaction status; Luke chooses the mechanism, and §7 row 71
proves it.]`

**Replay, stated.** A session can replay its own context, which reaches nothing new. A context lifted from another
connection fails the pid test. A pid reused after a backend exits (autosuspend, restart) can match an old context
only within its 120 s window, and only if that context leaked, which (d) prevents.

**Key custody (C29).**
- Generated randomly (32 bytes from a cryptographic source) and inserted **from stdin or a `psql` variable**, with
  `psql` history off for that session. **Never through the Neon SQL editor**, which keeps query history.
- **One key per environment.** Production, staging and `meru-dev` never share a key.
- `SELECT` on `app.context_hmac_keys` is granted to `meru_ctx_owner` only. `meru_app`, `meru_partner` and
  `meru_grant_reader` hold nothing on it and have no `EXECUTE` that returns it.
- **Every dump uses `--exclude-table-data=app.context_hmac_keys`.**
- **The key is rotated after any data-carrying copy of production leaves Neon** (a data dump, a branch shared
  outside Meru, a point-in-time restore exported). Within Neon, every reader of the key row already reads every
  firm, so the key adds nothing there; outside Neon it would let SQL on a production partner connection forge any
  partner.
- `DB_CONTEXT_HMAC_KEY` lives only in the Render env group (production environment protected) and staging's own
  group, and is listed on C12's register of credentials.

**The definer functions (C14).** Exactly **three** `SECURITY DEFINER` functions: `app.verified_ctx()`,
`app.grant_is_live()` and `app.grantee_is_current(uuid, timestamptz)`. `app.assert_live_grant()` is an **invoker**
wrapper that raises when `app.grant_is_live()` is false. (The earlier `app.tenant_kind()` is dropped: W2 and W6
read the verified context instead.) Every one of the three:
- **has a SQL-standard `BEGIN ATOMIC` body (mandatory, C30)**, so every reference binds at creation; production is
  Postgres 18.7 (measured, §1.6). Every relation and every pgcrypto call is schema-qualified anyway;
- sets `search_path = pg_catalog, pg_temp`, with `pg_temp` **explicitly last**;
- contains no dynamic SQL and raises no error whose text carries row data;
- has `REVOKE ALL ON FUNCTION … FROM PUBLIC`, then `GRANT EXECUTE` to exactly the role that needs it:
  `verified_ctx` to `meru_partner` and `meru_grant_reader`; `grant_is_live` to `meru_grant_reader`;
  **`grantee_is_current` to no runtime role** (only `grant_is_live` calls it, as the owner);
- is owned by a dedicated `NOLOGIN` role, `meru_ctx_owner`, holding `SELECT` only on the columns the three bodies
  read and on `app.context_hmac_keys`, and `USAGE` on the pgcrypto schema.
  - **Preferred:** `meru_ctx_owner` is `BYPASSRLS`. On Postgres 16 and later a `CREATEROLE` role may confer
    `BYPASSRLS` only if it holds it; `neondb_owner` does. `[UNVERIFIED: Neon allows it; checked on meru-dev first]`
  - **Fallback (C30), if Neon refuses:** `meru_ctx_owner` is `NOBYPASSRLS`, and M2/M3 add `FOR SELECT TO
    meru_ctx_owner USING (true)` on **exactly** `users` and `firm_access_grants`, with column grants limited to what
    the bodies read. That is a read bypass on two tables and named columns only.
  - **Never `neondb_owner`.** It is the most powerful login there is, and owning these functions would put it one
    `CREATE OR REPLACE` away from every policy.

**pgcrypto (C30).** `hmac()` comes from pgcrypto, which is installed on production and was created on `meru-dev`
under Postgres 18 (measured, §1.6). It lives in a **dedicated schema, `meru_crypto`**, with `USAGE` granted to
`meru_ctx_owner` only, and is called schema-qualified (`meru_crypto.hmac(...)`). Because the bodies are `BEGIN
ATOMIC`, a `DROP EXTENSION pgcrypto` without `CASCADE` is refused while they exist. Production's existing copy is
moved with `ALTER EXTENSION pgcrypto SET SCHEMA meru_crypto` only if nothing calls it unqualified. `[UNVERIFIED:
which schema production's pgcrypto is in, and whether anything calls it unqualified. If something does and cannot be
changed, the functions call it where it is, schema-qualified, and the USAGE restriction is recorded as not holding;
hmac() without the key gives a session nothing.]` **No hand-rolled HMAC**: Postgres 18 has `sha256()` built in but
no HMAC.

`TEMPORARY` on the database and `CREATE` on schemas `public` and `app` are revoked from `PUBLIC` and from both
restricted roles. The boot self-test asserts both roles hold neither, and that each definer's `proconfig` is exactly
`search_path=pg_catalog, pg_temp`. Revoking from `PUBLIC` also reaches `meru_app`; nothing at runtime creates
temporary tables or objects (grep, 2026-11-17) `[UNVERIFIED at runtime; the B1 staging gate exercises it]`.

**The binding after this ADR** (`applyRlsToDataSource`), chosen from `TenantStore` (D3), **first matching row
wins**. Every setting, including `app.ctx`, is written on every checkout, back to `''` where unused.

| # | Store state | Pool (login) | `current_tenant_id` | `current_partner_id` | `current_user_id` | grant / `ctx` | read-only | Rule |
|---|---|---|---|---|---|---|---|---|
| 1 | `limiterChannel` (C19, C33) | app (`meru_app`) | **the token's tenant** (the account's own) | `''` | `''` | `''` | off | **per-account statements only**; throw if the store's `tenantId` differs from the token's (C32); the limiter's per-account helper builds its store without bypass, so a store carrying both throws. The limiter's boot self-test and prune sweep do **not** use this row (C33, below) |
| 2 | `auditChannel` | app | **the token's tenant**: the firm (grant, G2, G3 entries) or the partner's own tenant | `''` | the actor | `''` | off | throw if `bypass` set or the store's `tenantId` differs from the token's; `AuditService` only; single-use |
| 3 | `selfService` (C15) | app | **the token's tenant** (the JWT's) | `''` | the JWT's user | `''` | off | throw if `grant` or `bypass` set, or the store's `tenantId` differs from the token's; D7's seven handlers only; single-use |
| 4 | `grant` | grant (`meru_grant_reader`) | the firm | `''` | the grantee | grant settings; signed `ctx` | on | throw if `bypass`, `gate` or `selfService` set; then `app.assert_live_grant()` |
| 5 | `principal.kind = 'partner'` and `bypass` | **partner**; bypass written but inert (W5); warning logged with the reason | the partner's own | the partner | the caller | signed `ctx` | off | **throw if `tenantId` is not the partner's own (C20)** |
| 6 | `principal.kind = 'partner'` and `gate` | app | **the token's tenant**: the firm, or the partner's own tenant for G4 | the partner | the caller | `''` | off | G2/G4 only; single-use; **throw if the store's `tenantId` differs from the token's (C32)** |
| 7 | `principal.kind = 'partner'` | partner | the partner's own | the partner | the caller | signed `ctx` | off | throw if `tenantId` is not the partner's own |
| 8 | `bypass` (system or god) | app | as now | `''` | the caller or `''` | `''` | off | |
| 9 | anything else (firm, platform, public, jobs) | app | as now | `''` | the caller or `''` | `''` | off | |

The binding also asserts at runtime that no app-pool connection is handed out with bypass while `principal.kind =
'partner'` (C2).

**Tokens carry their tenant (C32).** Every `gate`, `selfService`, `auditChannel` and `limiterChannel` token is
minted bound to one tenant id. Rows 1, 2, 3 and 6 take the tenant from the token, never from the store, and throw
when `store.tenantId` differs, so a nested `TenantContext.run({tenantId: otherFirm})` inside a gateway cannot carry
the gate to another tenant.

**Row 5 before row 6, stated exactly.** A `runAsSystem` nested inside a gateway operation lands on row 5. For **G2
and G3**, whose store names a firm, that is a foreign tenant on the partner pool, so it **throws**. For **G4**, whose
store names the partner's own tenant, it lands on the partner pool **read-only**: harmless, and it cannot write.
Gateways still do not nest shared helpers (D3).

**The limiter's system operations (C33).** The limiter's boot self-test (`auth-attempt-limiter.service.ts:358,
369`) and its `auth-attempts-prune` sweep (`:560`) run under `runAsSystem` by design and stay **named `runAsSystem`
operations on row 8**: they never mint `limiterChannel`, so row 1's rules cannot refuse them and production boot is
unaffected. Neither runs inside a partner request (boot and `/jobs/tick` have no principal); if one ever did, row 5
would put it on the partner pool, where it has no privilege, and the binding refuses it with the operation's name
in the error.

**Pools and configuration (C23).**
- Two connection strings, **direct endpoint, never `-pooler`**: `DATABASE_PARTNER_URL` (B1) and
  `DATABASE_GRANT_URL` (B2). `assertNotTransactionPooled` applies to both. One key: `DB_CONTEXT_HMAC_KEY` (B1),
  required when either URL is set: 32 random bytes, hex-encoded (exactly 64 characters), validated at boot, and never blank or a placeholder (C28 c, C29).
- **The mechanism:** the existing `obtainMasterConnection` replacement selects the pool. The two extra pools are
  built with the driver's own `createPool(options, credentials)` from a copy of the options whose `extra.max` is 3,
  so they share timeouts. Each connection's `release` returns it to its own pool. Anton judges this feasible on the
  single DataSource from reading TypeORM 0.3.31. `[UNVERIFIED: not run. Luke's first task (D11) is the spike.]`
- **Caveats, each a requirement:**
  1. **Replication stays off.** The boot asserts `!driver.isReplicated`, and `obtainSlaveConnection` is overridden
     to throw, because the patch does not bind slave connections.
  2. **A query runner binds once and keeps its connection.** A transaction opened under one store stays on that
     pool. The audit side channel, the limiter and every gateway therefore open **their own** query runner, never
     the request's.
  3. **Shutdown:** `disconnect()` closes only `master` and slaves, so the two extra pools are `end()`ed explicitly.
  4. **Private API, pinned:** `typeorm` is pinned to exactly `0.3.31`, and a structural spec asserts
     `obtainMasterConnection`, `createPool` and `master` exist and that `PostgresQueryRunner.prototype.connect` calls
     `obtainMasterConnection`. An upgrade that breaks it fails the build.
  5. **Certificates are verified on the new pools** (`rejectUnauthorized: true`). `[UNVERIFIED: Neon presents a
     certificate from a public CA.]` The app pool's `rejectUnauthorized: false` is live today and is scheduled in
     §10.
- **Fallback** if the patch is unworkable: replace `driver.master` with a router object exposing `connect(cb)` that
  dispatches to one of three pools from the async context. **Multiple DataSources are rejected** (R21). If both fail,
  the ADR returns to Kyle.
- Pool sizes: app `max: 10`, partner and grant `max: 3` each; `max: 1` each with `VERCEL` set. `[NEEDS DATA: Neon's
  connection limit, Q14]`
- **Unset means the tier is off, fail closed.** Without a URL, the matching principals are refused with a 503 in the
  `SRV` family; firm traffic is unaffected; the capability report shows `partner_tier: unconfigured`. Production
  does not refuse to boot for their absence.
- **Set means proven, or no boot.** When a URL is set, under `NODE_ENV=production` the boot self-test on that pool
  refuses unless: `current_user = session_user` = the expected role; `NOBYPASSRLS`, not superuser, not a member of
  `meru_app`; `SET ROLE meru_app` fails; `INSERT INTO audit_logs` and a `SELECT` on `universal_entities` fail with
  permission errors; no `TEMP`, no `CREATE`; `app.rls_bypassed()` is false after `set_config('app.bypass_rls','on',
  false)`; `app.verified_ctx()` returns nothing for a forged context and the right values for a signed one; every W6
  policy present on every table the login can read, and `tenants` not on the waiver list (C27); each definer's
  `proconfig` pinned and `prosqlbody` set (`BEGIN ATOMIC`); the key table holds at least one valid key; **no
  privilege beyond W3's lists in any non-system schema, `neon_auth` included, directly or through `PUBLIC`, for the
  login under test and for `meru_ctx_owner` (C31)**; replication off.
- **The vertical databases** (ADR 0013, `forVertical()` has no callers) get no restricted pools; a partner or grant
  principal reaching one is refused.

### D3 — The door: four gateways and four channels, each single-use, with a locked identity.

**`TenantStore` gains locked identity fields (C18).** `principal` (`{kind, tenantId, userId}`), `grant`, `gate`,
`selfService`, `auditChannel`, `limiterChannel` and `impersonatedBy` (ADR 0023 D13's type plus `operatorKind` and
`grantId`) are defined as **non-writable, non-configurable** properties by their single writer:

| Field | Only writer |
|---|---|
| `principal` | `TenantBindingInterceptor`, from `request.user` |
| `grant` | `TenantBindingInterceptor`, from a signed `gid` claim, scopes re-read from the grant row. Guards, which run first, read `request.user.impersonatedBy.grantId` instead (A5, D13.3) |
| `gate` | `PartnerProvisioningGateway`, `PartnerStaffGateway` |
| `selfService` | the `@PartnerSelfService()` handler wrapper (D7) |
| `auditChannel` | `AuditService` |
| `limiterChannel` | `AuthAttemptLimiter` |
| `impersonatedBy` | as ADR 0023 D13 |

- **`TenantContext.run` throws if the caller passes any of these fields**, and copies all of them, `impersonatedBy`
  included, from the parent store, so a nested context can neither shed nor forge them. A fresh store with none of
  them is started only by `TenantAlsMiddleware` and by job entry points with no parent.
- An `Object.assign` or a spread over the live store cannot overwrite them (non-writable), and a spread that drops
  them yields a store the binding treats as having lost its principal: refused, not defaulted.
- **Tokens are real, not compile-time brands.** `gate`, `selfService`, `auditChannel` and `limiterChannel` are
  objects registered in a module-private `WeakSet` in the binding; the binding refuses one it did not issue. **Each
  is minted bound to one tenant id (C32)**, and the binding throws when the store's tenant differs.
- **Each is single-use (C18):** the binding hands out **one** app-pool connection per token and refuses a second
  checkout. The holder does all its work on that one query runner, in one transaction. Event listeners and
  fire-and-forget work that run in the emitter's context therefore cannot ride a gateway's, a self-service
  handler's or the audit side channel's app-pool connection.
- Grep specs in the `one-jwt-verifier.spec.ts` style keep each writer single, and §7 rows 51–52 prove the runtime
  locks.

**G1 — `PartnerDirectoryService`** (partner console reads). Partner pool (binding row 7). Explicit columns only;
partner code never reads the `Tenant` entity.

**G2 — `PartnerProvisioningGateway`** (create firm, send or re-send the first firm-admin invitation, suspend,
resume). The only code that binds a partner principal to a firm tenant for writing. For each operation it:
1. checks the firm is the caller's, through G1's view;
2. mints `gate` and runs its fixed operation on **one query runner in one transaction** (binding row 6), passing
   that runner's manager explicitly. **It calls no shared helper that opens its own query runner, uses
   `runAsSystem` or relies on an event listener.** Global email uniqueness is the unique index (D9); the invitation
   email is queued in the same transaction (outbox), and the queue sends it under `/jobs/tick`, which has no
   principal. `[UNVERIFIED: which events inviteUser and tenant creation emit today; Luke lists them and moves each
   into the transaction or the queue.]`;
3. writes an **intent** entry into the firm's log and the partner's log through `auditChannel` **before** the
   change, failing the operation if either write fails; then, **after the transaction commits or rolls back**, an
   **outcome** entry (`committed` or `rolled_back`, with the error code) through a fresh `auditChannel` (C32). The
   intent entry is written on a separate committed connection, so on its own it means "attempted", never "done";
   the firm's audit view shows an intent with no outcome as "outcome not recorded", never as done;
4. never takes a callback from a caller, and generates a new firm's id itself.

**G2 never returns a firm credential (C3).** The invitation goes by email only; no `/partner/*` response type has a
field that can carry a URL or a token, enforced by a spec over the DTOs. If mail cannot be sent, the partner flow
waits and the console says "invitation not delivered". A Meru admin can recover through the operator path, audited
CRITICAL. **G2 records whether the first admin's email domain matches the domain of any of the partner's staff**
(C20) in the firm's log and on Meru's platform view, where flagged firms are reviewed.

**G3 — `AccessGrantGateway`** (D5): request, approve, decline, revoke, mint a grant session, and the per-request
audit entries. Writes go through `gate`-style single-use runners on the app pool (requests) or the firm's own
binding (decisions).

**G4 — `PartnerStaffGateway`** (C13, C10, C15): invite partner staff, change a partner user's roles or status, set
the partner's logo. Single-use `gate` on the app pool (row 6), so D1's rank trigger checks `app.current_user_id()`.
The logo operation accepts only the id of a file uploaded through `StorageService` into the partner's own prefix and
writes a URL the platform generates. **(A4)** G4 also carries the partner's own brand row, asset uploads and
domain claims and verification (D12), each bound to the partner's own tenant; `PUT /partner/logo` becomes part of
`PUT /partner/brand`.

**What a partner principal may never do:** call `runAsGod` (it throws when `principal.kind !== 'platform'`); obtain
an app-pool connection except through one of the four channels; reach any route not naming a partner role or not on
D7's self-service list; write anything on its own login.

### D4 — What a partner sees by default: its firms, their plan and status, user counts, usage and health. Never a client record.

**Directory** (G1): id, slug, name, vertical, status, plan, created, trial end, deleted.

**`firm_usage_snapshots`** (new, one row per firm per day): `id`; `tenantId` (the firm; `tenant_isolation`
written explicitly in M3); `partnerId` (the firm's partner on the snapshot date); `snapshotDate` (`UNIQUE
("tenantId", "snapshotDate")`); `firmStatus`, `plan`; `userCounts` jsonb (`{staff, clients}`, D13.4; never identities);
`activeUsers30d`; `lastActivityAt` (`null` renders as "no data", never "inactive"); `storageBytes` (`null` when not
measured); `computedAt`. Written only by the daily `firm-usage-snapshot` job through `runTenantBoundSweep`
(`kind = 'firm'`). **What counts as an active firm and a seat is ADR 0032's.** `[NEEDS DATA: founder's definition]`
A partner that loses a firm on transfer keeps seeing that firm's past snapshots and no new ones.

**Never visible to a partner without a grant:** any row of any table outside W3's list.

**(A5) Counts split staff from clients.** One shape everywhere, `{ staff, clients }`, with ADR 0036 D6's
definitions (D13.4). The operator's existing tenant list counts every user, clients included
(`tenant-provisioning.service.ts:1117`, `:1151`); it changes to the same shape. The platform-admin cross-firm
billing and queue read is [ADR 0036](0036-record-stage-and-field-contract.md) D6.

### D5 — Firm-granted access: a firm admin approves a named person, for at most 24 hours from approval, to view the firm's app read-only as a user the firm chooses. Every view, every result and every refusal is written in the firm's own log before anything is sent.

**One mechanism for partners and Meru admins.** It replaces today's impersonation. The partner console itself never
renders a client record.

**`firm_access_grants`** (new, `"tenantId"` = the firm):

| Column | Note |
|---|---|
| `id`, `tenantId` (the firm) | |
| `granteeKind` | `'partner' \| 'platform'` |
| `granteeTenantId`, `granteeUserId` | one named person, who is also the requester |
| `granteeDisplayName`, `granteeEmail`, `granteeOrgName` | snapshotted at request time (C6) |
| `subjectUserId` | the firm user whose view is shown; set by the firm on approval |
| `adminSubjectAcknowledged` | boolean; must be true when the subject holds `firm_admin` (C5 iv) |
| `scopes` | `text[]`: `view` always, `documents` optional |
| `reason` | requester's words |
| `status` | `requested \| active \| declined \| revoked \| expired` |
| `requestedBy`, `requestedAt`, `requestIp`, `requestUserAgent` | |
| `decidedBy`, `decidedAt`, **`decidedIp`, `decidedUserAgent`** (C20) | `decidedAt` set by the trigger |
| **`approverDomainMatchesGrantee`** (C20) | boolean, set by G3 at approval when the approving admin's email domain equals the grantee's; shown on the firm's access screen and the platform view |
| `startsAt`, `expiresAt` | |
| `revokedBy`, `revokedAt`, `revokeReason` | |

**Grant state is enforced in the database (C4, C20).** Trigger `app.enforce_grant_state()`, `BEFORE INSERT OR
UPDATE ON firm_access_grants`:
1. **INSERT** from a partner-bound session (`app.current_partner_id()` set) or a bypass session must have
   `status = 'requested'` and `granteeUserId = app.current_user_id()`. `granteeKind = 'partner'` requires
   `granteeTenantId` = the firm's own `partnerId`; `granteeKind = 'platform'` requires `app.rls_bypassed()`. An
   INSERT with `status = 'active'` is allowed only under rule 2 (a firm admin's proactive grant).
2. **The move to `active`, and any change to `scopes`, `startsAt`, `expiresAt`, `subjectUserId` or
   `adminSubjectAcknowledged`,** only from a firm session (no partner id, not bypassed) where `"decidedBy" =
   app.current_user_id()` and that user is an active `firm_admin` of `"tenantId"`. **The trigger sets `"decidedAt" =
   now()`** and requires `"startsAt" >= "decidedAt"`.
3. **Terminal states stay terminal.** `revoked` by a firm admin or a bypass session; `expired` only by a bypass
   session. A partner-bound session changes nothing after its INSERT.
4. **One live grant per grantee per firm.**
5. A `firm_admin` subject requires `adminSubjectAcknowledged = true`.
6. Constraints: **`CHECK ("expiresAt" <= "decidedAt" + interval '24 hours')`**, `CHECK ("expiresAt" > "startsAt")`,
   `CHECK (scopes <@ ARRAY['view','documents']::text[] AND 'view' = ANY (scopes))`. A future `startsAt` therefore
   cannot stretch the ceiling, and W4 refuses before `startsAt`.

**Lifecycle.**
1. **Request.** A partner user or a Meru admin asks for themselves: `POST /partner/firms/:firmId/access-requests`
   or `POST /platform/tenants/:id/access-requests`. G3 inserts `status = 'requested'` plus a strict entry in the
   firm's log. **Rate limits (Q11, set by Anton):** 3 requests per (partner, firm) per rolling 24 hours, 20 per
   partner per 24 hours across all firms; Meru: 5 per firm per 24 hours. A request undecided after 72 hours reads as
   expired.
2. **Decide.** Only a `firm_admin` of that firm. **Default 4 hours, at most 24 hours after approval, no
   extension.** `documents` off unless turned on. A `firm_admin` subject needs the confirmation naming what it
   exposes. The founder may raise the ceiling only with a stated reason, by migration.
3. **Use.** `POST /partner/access-grants/:id/session` (or the `/platform/` twin). G3 checks the grant, the caller =
   `granteeUserId`, the caller active and **the caller's session MFA-verified** (403 `MER-AUTH-0004`, D13.10; the proposed `0020` is withdrawn).
   It signs an access token only: `sub` = subject, `tenantId` = firm, `roles` = the subject's, `imp`, `gid`, `ro:
   true`, lifetime `min(15 minutes, expiresAt − now)`. No refresh token, no session row. Every mint is audited.
4. **Revoke.** Any `firm_admin`, any time. The next query fails (W4).
5. **Automatic end.** Partner suspension and transfer revoke; a change to the grantee's account ends every grant on
   the next query (W4). A daily sweep records `expired` or `revoked` in the firm's history; bookkeeping only.

**Every firm admin is told (C7).** Each approval, `session_issued` and revocation queues an email to every active
`firm_admin`, in the same transaction; minting is refused if its notification cannot be queued; delivery failures
show on the firm's access screen, which lists every live grant and request.

**While a grant is live, the grantee sees the firm's own app as the subject sees it, and can change nothing:**
- **Database:** the grant login has no write privilege anywhere; `default_transaction_read_only` is on for a clearer
  error.
- **HTTP:** non-`GET`/`HEAD` with `ro` → 403 `MER-AUTH-0017` before the handler.
- **No bulk reads (C5, C22).** Routes marked `@NotUnderGrant()` refuse a `gid` request with 403 `MER-AUTH-0019`
  (proposed): `GET /crm/entities/export`, `POST /audit/logs/export`, `POST /analytics/reports/:id/export` (the two
  `POST`s are also refused by the read-only rule; they are marked anyway). The route-inventory test lists every
  marked route; a new export route without the marker fails the build.
- **Bypass is refused** (binding row 4 throws).
- **Documents (C5).** Bytes stream through the API; `StorageService.signedReadUrl` refuses when a grant is set.
  Bytes need the `documents` scope, re-read from the grant row.
- **Reach:** the subject's own roles decide reach (`access.ts:125`), unchanged.
- **Sign-off:** ADR 0023 D13.C7 already refuses sign-off under impersonation.
- **UI:** the token is held in memory, never in a refresh cookie or a URL; a banner names grantee, firm, subject and
  expiry. `[UNVERIFIED: the dashboard-to-product token handoff; Mira designs a one-time code exchange (Q9)]`

**Audit: who, what, from where, and how much, all fail-closed (C6, C22).**
- `GrantAuditInterceptor` writes `access_grant.used` **before** the handler runs: method, route template, path
  parameters, the query string with secret-named parameters redacted (`token`, `code`, `key`, `secret`,
  `password`, `signature`, plus a reviewed list), grant id, grantee name, email and organisation (from the grant
  row), subject, IP (honouring `TRUST_PROXY_HOPS`) and user agent. **For a streamed file download it also records
  the file's size from `storage_files` / `document_versions` metadata**, so what is streamed is bounded by what was
  recorded. Failure → 503, nothing read.
- **After the handler returns and before the response is serialised**, it writes `access_grant.result`: HTTP status
  and the number of records in the result. It sits inside `ResponseEnvelopeInterceptor`'s mapping
  (`response-envelope.interceptor.ts:27-41`), so the rows are in memory but have not been sent. **Failure → 503 and
  the body is discarded.** For Buffers, streams and `@Res` handlers, the pre-read entry's size is the bound.
  (Fallback, only for a route shown to support neither: the pre-read entry records the server-clamped page limit,
  and the firm's audit view renders a `used` entry with no matching `result` as "result not recorded", never as
  zero.)
- **Refusals** (`MER-AUTH-0017`, `0019`, a 404 under a grant, an `assert_live_grant()` failure) write
  `access_grant.refused` with the same fields before the refusal is sent; failure → 503. *(A5)* The writer is the
  global exception filter, because guards run before interceptors; statuses are in D13.2.
- All grant-context audit writes go through `auditChannel` (binding row 2): the app pool, bound to the firm, no
  grant, no bypass, its own query runner, single-use per entry. Partner principals' own audit entries use the same
  channel bound to the partner's tenant.
- Lifecycle events are written to the firm's log with the same identity fields, mirrored to the partner's log
  **without any firm user's name, email, IP or user agent** (A5, D13.4). ADR
  0023 D13's `impersonatedBy` gains `operatorKind` and `grantId`.

**Meru admins.** `POST /tenants/:id/impersonate` requires a live grant from B2 onward, otherwise 403
`MER-AUTH-0018`. The firm chooses the subject. Every other `runAsGod` route stays; none returns record content.

**The owner-credential path, named (C12).** "Without the firm's say-so" holds **inside the app only.**
- `DATABASE_URL` (owner, `BYPASSRLS`), the **Neon console**, and `DATABASE_APP_URL` (`meru_app`, through
  `set_config`) each read every row with no `audit_logs` entry. `[NEEDS DATA: who holds each, and where; Q12]`
- The owner URL is not in the Render env group and is used from an operator's machine for migrations and
  provisioning only. The app, partner and grant URLs and `DB_CONTEXT_HMAC_KEY` live only in the env group, in a
  Render environment marked protected. **Any other use of the owner URL, the app URL or the Neon SQL editor is a
  break-glass event, written to a register before use or, in an emergency, immediately after**, naming person,
  reason and what was read. `[NEEDS DATA: register location and reviewer; Q12]`
- `CRON_SECRET` is a non-human bypass (`/jobs/*`, including `POST /jobs/migrate/:target`).
- Whether Meru keeps an in-app break-glass path is the founder's (Q4). Until decided there is none.
- `Security.tsx:45-46` ("no path … skips the record") is false while the owner path exists; Ruth corrects it before
  any partner sees the site.

### D6 — Provisioning flows and their APIs

Error codes marked "proposed" are the next free numbers by grep on 2026-11-17; re-grep before taking them.

**Meru admin → partner** (all `platform_admin`, `NoImpersonationGuard`, `runAsGod`, CRITICAL audit):

| Route | Effect |
|---|---|
| `POST /platform/partners` `{name, slug, vertical, superadminEmail, allowedCountries}` *(A5)* | creates a `kind = 'partner'` tenant and a `partner_superadmin` invitation; returns `{partner, inviteUrl, inviteSent}` **to a Meru admin only**, audited CRITICAL, until mail is verified (Q13) |
| `GET /platform/partners`, `GET /platform/partners/:id` | list and detail |
| `POST /platform/partners/:id/superadmin-invite` | issue or resend |
| `PATCH /platform/partners/:id/suspend`, `/resume` | the partner's staff cannot sign in `[UNVERIFIED: login refuses users of a suspended tenant; local.strategy.ts:99-100 checks user status only]`; all live grants to that partner revoked; its firms keep working |
| `POST /platform/partners/:id/firms/transfer` `{toPartnerId, firmIds[]}` | sets `partnerId` under `runAsGod`; revokes the old partner's grants; clears partner-keyed caches; audits in each firm's and both partners' logs |
| `POST /platform/partners/:id/offboard` `{mode: 'transfer' \| 'retire'}` | **(C8)** `transfer` moves every firm, by default to the house partner of its vertical. `retire` only at zero firms: a soft delete like `softDeleteTenant` (`tenant-provisioning.service.ts:571`), staff locked, sessions and tokens revoked, audit rows kept, nothing deleted. Partner staff names and emails stay in firm logs for the firm's retention period `[NEEDS DATA: Q8]`. No `purge`, no `export` |
| *(A5)* `PATCH /platform/partners/:id/countries` `{allowedCountries}` | the partner's agreement countries (D13.1); CRITICAL audit naming the old and new lists |
| `POST /tenants` (existing) | gains **optional** `partnerId`, defaulting to the house partner of its vertical (A5, D13.7) |
| `POST /tenants/invitations` (existing) | gains `partnerId` (`NULL` = the house partner of the invite's vertical) |

**Partner → firm** (`src/partners/`, `@Roles` naming partner roles only, **every route requiring an MFA-verified
session (C21)**):

| Route | Roles | Effect |
|---|---|---|
| `GET /partner/firms`, `GET /partner/firms/:id` | all partner roles | directory and latest snapshot; another partner's firm → 404 |
| `GET /partner/usage?from&to` | all partner roles | snapshots |
| `POST /partner/firms` `{name, slug, plan, country, firmAdminEmail}` *(A5)* | `partner_superadmin`, `partner_admin` | G2 (`createFirm`): creates the firm and its country pin in one transaction (D13.1); a country outside the agreement → 403 `MER-TENANT-0017`, one with no overlay → 400 `MER-VAL-0006`; creates the firm and emails the first `firm_admin` invitation. Returns `{firm, inviteSent, firstAdminDomainMatchesPartner}`; **no link, no token**. `partnerId` in the body → 400 |
| *(A5)* `GET /partner/countries` | `partner_superadmin`, `partner_admin` | G1: the agreement's countries that have an active overlay (D13.1) |
| `POST /partner/firms/:id/admin-invite` | same | **re-send only**: allowed only while the firm has zero users other than the pending invitee, to the same address; never creates a user. Otherwise 409 `MER-TENANT-0012` (proposed). A wrong address is corrected by a Meru admin |
| `PATCH /partner/firms/:id/suspend`, `/resume` | same | G2; logged in the firm's log and emailed to every firm admin |
| `GET /partner/users`, `POST /partner/users`, `PATCH /partner/users/:id`, `PUT /partner/logo` | `partner_superadmin` | G4 |
| *(A4)* `GET`/`PUT /partner/brand`, `POST /partner/brand/assets`, `GET`/`POST /partner/domains`, `POST /partner/domains/:id/verify` | `partner_superadmin` (reads: all partner roles) | G4; D12. Activation of a host stays a Meru admin step |
| `POST /partner/firms/:id/access-requests`, `GET /partner/access-grants`, `POST /partner/access-grants/:id/session` | all partner roles | D5 |

**The first-admin residual, stated (C20).** The partner types the first admin's address. A partner that names an
address it controls becomes that firm's admin, with full firm control, including approving its own grants. The
database rules stop a partner adding a second admin later; they cannot tell whose inbox an address is. Controls:
G2's domain-match flag, reviewed on Meru's platform view; `approverDomainMatchesGrantee` and `decidedIp` on every
grant; every firm admin emailed on every admin change; and the partner agreement. `[NEEDS DATA: the contractual
term; Rafael, counsel]`

**Firm admins are the firm's own decision (C3).** Further firm admins come only through `/iam/users/invite`. Every
change to a firm's set of `firm_admin` users is captured by a trigger on `users` into `firm_admin_change_events`
(M3), whichever path made it; the `firm-admin-change-notify` job writes the firm's log entry and emails every firm
admin. This applies to every firm, including today's.

**Firm** (`firm_admin` only): `GET /tenant/access-grants`, `POST /tenant/access-grants`,
`POST /tenant/access-grants/:id/approve | decline | revoke`.

**Plans and prices** are ADR 0032's. Firm checkout through Meru's Stripe applies only to house-partner firms;
otherwise 409 `MER-TENANT-0011` (proposed).

### D7 — Three partner roles, kept apart by tenant kind, denied everywhere by default, two-factor everywhere

| Role | Can |
|---|---|
| `partner_superadmin` | everything a partner can do, including its staff and logo (G4) and, from ADR 0032, its contract and invoices |
| `partner_admin` | create, suspend and resume firms; send a firm's first admin invitation; directory and usage; request and use grants |
| `partner_support` | directory and usage; request and use grants |

**`ROLE_PRECEDENCE`:** `platform_admin, partner_superadmin, partner_admin, partner_support, firm_admin, staff,
client` (then `referrer`). `resolvePrimaryRole`'s fallback changes from `staff` to a value no portal routes to.

**`canGrantRole(actorRoles, targetRole, targetTenantKind)`** adds a family rule. Cross-family grants happen only in
the gateways: a `platform_admin` creating a partner's first `partner_superadmin`, and G2's first firm admin. D1's
trigger repeats family, rank and the empty-firm rule in the database.

**Deny by default.** `PartnerPrincipalGuard`, after `GlobalAuthGuard` (`app.module.ts:160`), refuses a partner
principal on any route whose `@Roles` does not name a partner role, **except exactly seven self-service handlers
(C21)**, marked with `@PartnerSelfService()`, never matched by path, with a spec asserting the exact set:

| Handler | Where |
|---|---|
| `GET /auth/profile` | `iam.controller.ts:71` |
| `GET /auth/sessions` | `:203` |
| `DELETE /auth/sessions/:id` | `:220` |
| `POST /auth/logout-all` | `:238` |
| `POST /auth/mfa/setup` | `:285` |
| `POST /auth/mfa/setup/verify` | `:302` |
| `PATCH /iam/users/:id`, self branch only (first name, last name, department) | `users.controller.ts:168-180` |

**Excluded:** `POST /auth/mfa/disable` (`:314`), because MFA is mandatory for partner roles, and the `PUT
/iam/users/:id` alias (`users.controller.ts:216`). There is no password-change handler to list: `changePassword`
has no caller, and reset is `@Public`, running before any principal exists. These seven run under the
`selfService` channel (binding row 3), so the writes that MFA enrolment and session revocation need, including
`verifyMfaSetup`'s read of `mfaSecret`, happen on the app pool bound to the user's own tenant, never on the
read-only partner login.

**MFA (C7, C21).** Every `/partner/*` route requires an MFA-verified session; the seven self-service handlers are
the only exception, because they are how a user enrols. Minting a grant session requires it for `platform_admin`
too. Enforcement is designed by Anton (roadmap Phase 2; `mfaRequired` is read by nothing today) and ships as
**Release B0, before B2**. **House-partner staff accounts are created only after B0 is live.** *(A5)* What makes a session MFA-verified, the
guard and the error code: D13.10.

### D8 — ADR 0016's in-firm referral role is renamed `referrer`

ADR 0016 is unbuilt: there is no `PlatformRole.PARTNER` in `src/` (`platform-role.enum.ts:20-29`).

| 0016 term | Becomes |
|---|---|
| `PlatformRole.PARTNER = 'partner'` | `PlatformRole.REFERRER = 'referrer'`, ranked last |
| `EntityType.PARTNER` | `EntityType.REFERRER` |
| `ModuleCode.PARTNERS` | `ModuleCode.REFERRALS` |
| `src/partners/`, `/partners/me/*` | `src/referrals/`, `/referrals/me/*`. **`src/partners/` and `/partner/*` now belong to this ADR** |
| `referred_by` → `toType: 'partner'`, `partnerEntityId` | `toType: 'referrer'`, `referrerEntityId` |
| pack `documentTemplates[]` audience `partner` | audience `referrer` |

**Every place "partner" means the referral role or a referring party today** (grep, 2026-11-17): ADRs `0016`
throughout, `0014:182`, `0001:41,196,209,572`, `0009:131-132`, `0005:90`, `0024:121,624`, `0023:740-741`;
`meru-core-fe/immistack/CLAUDE.md:64`; lead intake: `src/migrations/1757000000000-AddLeadIntake.ts:41,76`,
`src/crm/intake/lead-intake.service.ts:118,247,264,287,304,312,387,423,452,470`,
`dto/create-intake-key.dto.ts:33,39`, `dto/capture-lead.dto.ts:104,111`,
`entities/lead-intake-key.entity.ts:39,57-58,68`, `entities/lead-intake-submission.entity.ts:88`,
`lead-intake.spec.ts`, comments at `crm.controller.ts:117` and `allow-list-scoping.spec.ts:167`, pack
`immigration.json:2199-2200`, `immistack/components/leads/lead-drawer.tsx:81,99,122,328,639-644`,
`immistack/app/(workspace)/leads/page.tsx:145`, `immistack/lib/types/immigration.types.ts:128-129`; product
documents (Felix and Theo). **Not renamed:** the Partner visa (820/801 and NZ).

**Lead-intake rename, two steps — corrected 2026-12-17 (A4).** The previous text renamed the lead-intake field to
`referrer`. **That name is taken on the same DTO**: `CaptureLeadDto.referrer` is the page referrer URL
(`capture-lead.dto.ts:87-94`), stored as `intakeReferrer` and already labelled "Referrer" in the pack
(`immigration.json:2189-2191`). Following the old text would have made one request body carry two meanings
under one key, and given the drawer two fields called "Referrer". The **referring party** is therefore named
`referredBy` everywhere in lead intake; the **role** in 0016 stays `referrer` (a role is a different namespace,
and no lead-intake field is called that).

| Today | Becomes |
|---|---|
| `CaptureLeadDto.partner` (`capture-lead.dto.ts:104-111`) | `referredBy`; `partner` accepted as a deprecated alias for one window, `referredBy` wins when both are sent `[UNVERIFIED: any live capture key sends "partner"]` |
| `CreateIntakeKeyDto.defaultPartner` (`create-intake-key.dto.ts:33-39`) | `defaultReferredBy`, same alias rule |
| columns `lead_intake_keys."defaultPartner"`, `lead_intake_submissions."partner"` (`1757000000000:41,76`) | `"defaultReferredBy"`, `"referredBy"`, by expand, switch, contract over Releases C1–C3 (A6, D8a), never an in-place rename |
| record attribute `verticalAttributes.intakePartner`, label "Referring partner" | `intakeReferredBy`, label "Referred by" (pack authoring, separate commit, version bump). Existing records keep `intakePartner`; the drawer reads `intakeReferredBy ?? intakePartner` until a backfill is decided. **No core code learns either key**: `lead-intake.service.ts:470` writes it today and is the only core writer, so it changes there |

(1) The DTO alias and the pack label ship first; (2) the columns move by expand, switch, contract (D8a). *(A6,
2026-12-18: the in-place rename first written here is rejected; D8a says why.)*

### D8a (A6) — The lead-intake columns move in three releases: expand, switch, contract

**Why not rename in place.** `staging` deploys on push, the older production backend deploys on a push to `main`,
and migrations are run by hand. A rename breaks lead intake whichever lands first: code before migration queries a
column that does not exist yet; migration before code removes the column the running code reads. That is the
failure that took production down on 2026-09-07 (`subjectEmail`, workspace `CLAUDE.md` §9). Luke rebuilt M4 as an
expand; **this ADR adopts his build** (read 2026-12-18: `src/migrations/1757700000000-ExpandLeadIntakeReferredBy.ts`,
`src/crm/intake/entities/lead-intake-key.entity.ts:73`, `lead-intake-submission.entity.ts:92`,
`src/crm/intake/lead-intake.service.ts`).

| Release | Database | Code | Precondition | Rollback |
|---|---|---|---|---|
| **C1 Expand** (built) | **M4 `1757700000000-ExpandLeadIntakeReferredBy`**: adds `"defaultReferredBy"` and `"referredBy"` beside the old columns (same `varchar(120)`, nullable); backfills each from the old one; one `BEFORE INSERT OR UPDATE` trigger per table (`app.lead_intake_keys_referred_by()`, `app.lead_intake_submissions_referred_by()`) keeps each pair equal: on insert each is filled from the other, on update the one that changed is copied to the other. Idempotent; registered in `ALL_MIGRATIONS` and `MigrateService`'s replay list, because `synchronize()` creates neither the new columns nor the triggers | entities map the **new property names onto the old columns** (`@Column({ name: 'defaultPartner' })`, `@Column({ name: 'partner' })`); DTOs accept `referredBy` and the `partner` alias; the record attribute becomes `intakeReferredBy` | none: code and migration are safe in either order, and old code on any backend (including `meru-core.vercel.app`, which may share production's database `[UNVERIFIED]`) keeps both columns right through the trigger | M4 `down()` drops the two triggers, their functions and the two new columns; nothing is lost, the old columns hold every value throughout. Code reverts on its own |
| **C2 Switch** | none | entities map to the **new** columns. **The old columns stay declared** (`select: false`, `insert: false`, `update: false`), so an empty-database build still creates them and M4's replay (whose backfill reads them) does not fail. The trigger keeps the old columns filled for any old code still running | M4 applied on **every database** any backend running C2 code uses: dev, production, and whatever `meru-core.vercel.app` uses. Proof per database: `1757700000000` in `migrations`, both new columns and both triggers present (`information_schema.columns`, `pg_trigger`) | code revert only. Values written by C2 into the new columns are copied to the old ones by the trigger, so C1 code reads them |
| **C3 Contract** | migration `<ts>-ContractLeadIntakeReferredBy`: **first refuses, naming the count only, if any pair differs**; then drops both triggers and functions, then `"defaultPartner"` and `"partner"`. M4 and this migration leave `MigrateService`'s replay list in the same change (with no old column there is nothing to mirror, and `synchronize()` then creates the new columns alone) | entities drop the old-column declarations; a spec fails on any `name: 'partner'` or `name: 'defaultPartner'` in `src/crm/intake/entities` | (1) C2 live on every backend that writes either table, **including retiring or upgrading `meru-core.vercel.app`** (runbook `vercel-vs-render-production.md`), for at least one deploy cycle with no error reading the new columns; (2) `SELECT count(*) FROM <table> WHERE <old> IS DISTINCT FROM <new>` is 0 on both tables, on each database; (3) a pre-migration backup per workspace §9 | `down()` re-adds the old columns, backfills them from the new ones and re-creates both triggers (lossless: the new columns hold every value); then revert the code. Run `down()` **before** reverting code, or C2's entities find no old column to declare |

**What is not in these releases.** The API alias `partner` on `POST /intake/leads` and `defaultPartner` on intake
keys is a public contract, not a column. Removing it is a separate decision after `[NEEDS DATA: whether any live
capture key or form still sends "partner"]`. The pack label and `intakePartner` → `intakeReferredBy` stay as D8 says.

**Conditions on the built C1, all met by Luke's file as read:** the backfill only fills nulls (re-runnable); the
trigger copies the changed side on update, so an update naming either column keeps both right; if one update sets
both columns to different values, the new column wins (no code does this; recorded so nobody relies on it); no
policy or grant names either column, so RLS and `meru_app`'s table grants are unchanged.

### D9 — One person, one account. ADR 0023 D3's uniqueness rule stands.

No cross-tenant people: partner staff are `users` rows in the partner tenant; grant sessions create no `users` row.
0023 D9's request to revisit D3 is answered: **not needed**. A person working for a partner and a firm holds two
accounts with two addresses `[UNVERIFIED: users.email compared case-insensitively, "+" tags not normalised]`.
Global email uniqueness is the unique index; gateways map a violation to the same non-revealing 409 as C11's message.

### D10 — What changes for existing code paths

| Path | Change |
|---|---|
| `runAsGod` (`tenancy.service.ts:44`) | throws unless `principal.kind = 'platform'`; entry gains `actorKind` |
| `TenantStore` / `TenantContext` (`tenant-context.ts`) | locked identity fields; `run` throws on identity fields and copies them, `impersonatedBy` included (C18) |
| `AuthAttemptLimiter` (`auth-attempt-limiter.service.ts:432, 719, 762`) | **per-account statements** bind through `limiterChannel` (C19), so a partner principal on an authenticated route cannot push them onto the partner pool and silently into per-process counting. **The boot self-test (`:358, 369`) and the prune sweep (`:560`) stay named `runAsSystem` operations on binding row 8 (C33)** and are refused under a partner principal |
| `AuditService.logEvent` | grant and partner contexts write through `auditChannel` on its own query runner |
| `POST /tenants/:id/impersonate` | requires a live grant; subject chosen by the firm; read-only, revocable |
| `JwtStrategy.validate` (`jwt.strategy.ts:69`) | a sid-less token must carry `imp` and `gid` after cutover |
| `TenantBindingInterceptor` | sets `principal`, `grant` |
| `applyRlsToDataSource` | three pools; the binding table; signed `ctx`; single-use tokens; runtime assertion; replication refused |
| Boot | per-pool self-tests (D2 "Pools") |
| `IamService.inviteUser` (`iam.service.ts:1152-1157`) | **Release 0 (C11):** the cross-tenant branch answers like any other conflict; login answers identically for unknown and foreign emails `[UNVERIFIED: login already does]` |
| `DocIntelEngine.seenHashes` (`doc-intel.engine.ts:187,211-219`) | **Release 0 (C11):** removed, or keyed per firm with "seen in this firm" |
| `StorageService.signedReadUrl` | refuses under a grant |
| Export routes | `@NotUnderGrant()` |
| `GrantAuditInterceptor` | before-entry, result-entry before serialisation, refusal entries; all fail-closed |
| `GET /tenants/resolve` | **Amended by D12 (A4).** Slug path: `kind = 'firm'` rows only. Custom hosts: an `active` `tenant_domains` row only, never `settings.branding.customDomain`. A partner's app host returns the partner's **brand projection** with no slug, id or vertical |
| `GET /tenants`, `/platform/stats` | report `kind`, `partnerId` |
| Cache keys | partner-scoped caches keyed `partner:<partnerId>:…`, cleared on transfer. **(A4)** brand and host caches keyed `brand:host:<hostname>` and `brand:tenant:<tenantId>`, cleared on any brand or domain write **and on transfer** (a transferred firm's effective brand changes) |
| Storage keys | unchanged |
| Jobs | every `runTenantBoundSweep` states its `kind` filter; new: `firm-usage-snapshot`, `access-grant-expiry`, `firm-admin-change-notify` |
| Cookies and origins (C10) | the partner console on its own origin with its own cookie (`mp_rt`, proposed); God View routes absent there; host-only cookies always; Mira and Elena rewrite `meru-dashboard/CLAUDE.md` §1 |
| God View | partner strings render as text; logos only from platform-generated storage URLs |
| `scripts/smoke/cross-tenant.sh` | 10/10 after every release; new `cross-partner.sh` |
| `rls:verify` | DB rows of §7 against all three URLs |
| `MigrateService.rlsMigrations` | M1, M2, M3 after `AddTenantRowLevelSecurity` and `AddAuthAttempts` |
| `package.json` | `typeorm` pinned to exactly `0.3.31` (C23) |

**Rule 5, per new query:**

| Query | Binding row | Pool | Policy that decides | App check on top |
|---|---|---|---|---|
| Partner lists its firms, snapshots, grants | 7 | partner | W2 on the verified context + column grant + W6 | explicit columns |
| Partner self-service (D7 list) | 3 | app | `tenant_isolation` on its own tenant | `@PartnerSelfService()` set; single-use |
| Partner creates, suspends or invites the first admin into a firm | 6 | app | `tenant_isolation` on the firm; D1 rules 4 and 3 | G2; one runner; no link |
| Partner manages staff or logo | 6 | app | `tenant_isolation`; D1 rank | G4; one runner |
| Partner or Meru requests a grant | 6, or 8 under `runAsGod` | app | `app.enforce_grant_state()` | G3; rate limits |
| Firm decides or revokes a grant | 9 | app | `app.enforce_grant_state()` | `firm_admin` |
| Any read under a grant | 4 | grant | `tenant_isolation` + W6 on the verified context + `assert_live_grant()` | read-only; no bulk; `documents`; audit before and after |
| Audit write in a grant or partner request | 2 | app | `tenant_isolation` on `audit_logs` | `AuditService`; single-use |
| Attempt limiter in any request | 1 | app | `tenant_isolation` on `auth_attempts` | limiter only |
| Shared code calls `runAsSystem` in a partner request | 5 | partner; bypass inert | as row 7 | throws on a foreign tenant |
| Usage snapshot job | 9 | app | `tenant_isolation` | `kind = 'firm'` |
| Meru admin partner routes | 8 | app + bypass | bypass, audited first | `platform_admin` |

### D11 — Release order. Rollback stays cheap until the first non-house partner exists.

| Release | Contents | Needs before it starts | Gate before production |
|---|---|---|---|
| **0** | C11: the `inviteUser` message and `seenHashes`. **Luke may start: yes**, once the Wave 0 commit is gated | Wave 0 change set committed and gated (its two migrations are already applied on production, §1.6) | §7 rows 42, 43; Owen; Anton verifies |
| **C** | D8: lead-intake rename, **as three releases (A6, D8a): C1 expand (M4, built), C2 switch, C3 contract.** **Luke may start: yes** | none for C1; C2 and C3 per D8a's preconditions; each ships alone and may interleave with A–B2 | lead-intake specs; `cross-tenant.sh` 10/10; §7 rows 91, 102–104 |
| **A** | M1: `kind`, `partnerId`, tenants trigger, **`app.current_partner_id()` and `app.current_user_id()` (C24)**, family-only users trigger firing only on `roles`/`status`/`"tenantId"` changes (C25), house partner (one: production holds only `immigration`), platform tenant marked only if it holds only `platform_admin` users (C25), `tenant_signup_invites."partnerId"`; `scripts/seed-demo.js` creates a platform tenant and house partners. **Luke may start: yes, to build. M1 does not run in production until Q2 is read** | Q1 names; **Q2 production read**, and a fresh platform tenant first if Q2 shows a mixed tenant (C25); both Wave 0 migrations applied (C26; true today, §1.6); rehearsal on `meru-dev` (§6) | rows 22, 24, 41, 66, 67; `cross-tenant.sh` 10/10; full suite unchanged; a tenant update and a firm-user login succeed afterwards |
| **A2** *(A4)* | D12: M5 (`tenant_brands`, `tenant_domains`, `brand_assets`, their policies and triggers, the copy of today's `settings.branding`); brand resolution; `GET /tenants/resolve` rewritten; `PUT /tenant/branding` writing firm overrides within the partner's bounds; brand-asset upload and the public asset route; domain claim and DNS verification; platform routes that set a partner's brand and domains and activate a host; CORS and mail sender/link host from data. **Luke may start: once A is live** (it needs `partnerId`). No partner login, role or route | A live; Q18–Q21 answered or defaulted as D12 states; Anton re-reviews D12 | §7 rows 77–89; `cross-tenant.sh` 10/10; a firm login page on a verified host shows the right brand and no other tenant's; an unverified host resolves nothing |
| **B0** | MFA enforcement for every principal that can mint or reach `/partner/*` (*A5:* specified in D13.10; Anton reviews it). **Luke may start: once Anton has reviewed D13.10**; nothing else blocks it | Anton's review of D13.10 | its own suite; §7 row 97 |
| **B1** | **Spike first** (D2 "Pools"); **Luke may start the spike now.** Then M2: `meru_partner` login, its `SELECT` grants, `meru_crypto` and pgcrypto (C30), `meru_ctx_owner`, the signed context built per C28 (`app.context_hmac_keys`, `app.verified_ctx()`), the definer hardening and `TEMP`/`CREATE` revokes (C14), W2 and the partner W6 policies **including `tenants` (C27)**, W5, the full `app.enforce_user_roles()`. Code: pool selection, the `typeorm` pin and structural spec, replication refusal, certificate verification on the new pool, explicit `end()`, poisoned-connection destruction (C28 f), the binding rows, the per-pool self-test with the all-schema privilege check (C31). **No partner role, no route, no grant login** (C17). Jonas provisions the login, the key row per C29 and `DATABASE_PARTNER_URL`, `DB_CONTEXT_HMAC_KEY`. **M2, the key and the binding rows land only after** Anton confirms C27–C31 as written and the `meru-dev` checks pass | Anton's confirmation; the `meru-dev` checks (§6 "Rehearsal"); ADR 0023 D11-A's privilege check built for all four roles | rows 5, 6, 24, 28, 46 (`tenants` part), 50, 54, 57, 64, 65, 68–74; `rls:verify` against app and partner URLs; `cross-tenant.sh` 10/10; **`/jobs/tick` daily and fast, login and refresh against staging**, because W5 changes bypass for every firm request |
| **B2** | M3: `meru_grant_reader` login, all its grants, its W6 policies, `app.grant_is_live()`, `app.grantee_is_current()`, `app.assert_live_grant()`, `firm_usage_snapshots`, `firm_access_grants`, `firm_admin_change_events`, `securityStampAt`, the grant trigger and CHECKs. Code: the store lock and channels (C18, C19), self-service list and MFA on `/partner/*` (C21), roles, guards, gateways, routes, grant flow, audit (C22), the impersonation change, jobs. Jonas provisions `DATABASE_GRANT_URL` | **Luke may start: no**, until B0 and B1 are live and Anton confirms C27, C32 and C33 as written. B0 live; ADR 0023 D13 implemented; route-inventory test present | §7 rows 1–91 except the Step D-only checks, written failing first (row 46 in full); `rls:verify` against all three URLs; `cross-tenant.sh` 10/10 |
| **Step D** | the first non-house partner is created; an operational act | Owen SHIP on rows 1–91 with no skips; Anton APPROVE; `cross-partner.sh` green on the deployed host; **C10** partner console on its own origin, `meru-dashboard/CLAUDE.md` §1 updated; **C12** holders named and break-glass register in use, `Security.tsx:45-46` corrected; **mail proven** to a non-owner address; login refuses suspended-tenant users; **Q15 answered** (recommended: closed, by C27's policies in B1 and B2) | **after D, rollback is forward-fix only** |

**(A4) No release here waits on AI.** The operator decided on 2026-12-17 to ship without AI first. ADR 0033 is
off this path; ADR 0029 D5 still governs switching any AI feature on for any firm; until then every AI surface
answers "not connected", and the partner agreement and partner console must not promise AI `[NEEDS DATA:
Rafael, the agreement text]`. **B2 also carries D12's partner-side routes** (`PUT /partner/brand`,
`/partner/domains`), which go through G4. **Step D additionally needs** the partner's app host `active` and its
sending domain verified, or the operator's recorded choice to start on Meru's sender (Q18).

House-partner staff accounts are created only after B0 is live. After B2 and before Step D, every real firm is
grant-requestable by house-partner staff, Meru's ungranted impersonation has ended, and the partner console shares
the God View origin; Anton accepts that window as Qognition-internal.

**Must not ship in the same release** (ADR 0023 D9's release-separation rule): any `AUTH_NEON_MODE` change or
federation migration; ADR 0024 D1; ADR 0031 and ADR 0032; the Wave 0 migrations `1757400000000` and
`1757500000000`; Release 0, B0, A, A2, B1 and B2 with each other. Each runs in production alone first. ADR 0035's
migration (M6) ships alone and, since 0035 A1 (2026-12-18), **does not wait for A or A2**: only S4's D12 form needs A2.

### D12 (A4) — Brand and domains: one brand row per tenant, firm overrides bounded by the partner and enforced in the database; one domain table with a unique index on live hosts and DNS proof before a host serves anything.

**Why it is in this ADR now.** 0028 §9 handed brand and domains to ADR 0031. The operator's 2026-12-17 order
("create the partner, set its brand and domain, the partner signs in") makes them part of onboarding the first
partner, and §1.7 shows two tenancy faults in what exists: `GET /tenants/resolve` matches a host on a jsonb value
nobody writes and nothing makes unique, and brand lives in `tenants.settings`, which W3 deliberately keeps from the
partner login. Where brand is stored, who may change which field, and who may claim which host are tenancy
decisions, so they are made here. ADR 0031 keeps the presentation half (§9).

**D12.1 — Brand storage.** New table `tenant_brands`, one row per tenant of any kind, primary key `"tenantId"`
(`REFERENCES tenants(id) ON DELETE RESTRICT`). A firm row holds **only overrides**; `NULL` means inherit.

| Column | Type and rule | Who may set it |
|---|---|---|
| `productName` | `varchar(80)` | partner and platform rows only |
| `displayName`, `emailDisplayName` | `varchar(120)` | any row (firm: within bounds) |
| `logoAssetId`, `logoDarkAssetId`, `markAssetId`, `faviconAssetId` | `uuid REFERENCES brand_assets(id)` | any row (firm: within bounds) |
| `colors` | `jsonb`, keys `primary`, `accent` only, each `^#[0-9a-f]{6}$` | any row (firm: within bounds) |
| `fontFamily` | `varchar(64)`, a value from an allow-list in code of fonts that can be embedded in PDFs | partner and platform rows only |
| `supportEmail`, `supportUrl`, `helpUrl`, `termsUrl`, `privacyUrl` | `https://` URLs only; `supportEmail` an address | `supportEmail`, `supportUrl`, `privacyUrl`: any row (firm: within bounds). `helpUrl`, `termsUrl`: partner and platform only |
| `poweredBy` | `varchar(16) CHECK (poweredBy IN ('meru','none'))`, default `'meru'` | partner and platform only (Q19) |
| `firmOverridable` | `text[]`, a subset of the **overridable list** below | partner rows only |
| `legacyLogoUrl` | `text`, written once by M5, read-only after | — |
| `version` | `int`, optimistic concurrency; a stale write answers 409 `MER-RES-0005` | — |
| `updatedAt`, `updatedBy` | | — |

**The overridable list (fixed in code):** `displayName`, `emailDisplayName`, `logo` (all four asset columns),
`colors`, `supportEmail`, `supportUrl`, `privacyUrl`, `domains` (D12.4). A firm may set a field only if it is on
this list **and** in its partner's current `firmOverridable`. Default for a new partner: `displayName`,
`logo`, `colors`, `privacyUrl` (Q20; *(A5)* `emailDisplayName` dropped so the partner's name is the sender, D13.5).

**Never in the brand, for anyone.** The hosting disclosure (ADR 0029 D4), `isSignature: false`, the SANDBOX
provenance label, "not legal advice" and every other honesty label are rendered from their own sources; no brand
column can hide or reword them. This is how 0029 D4's constraint ("a partner's rebrand must not remove it") is met:
by construction, checked by the label count in plan task 2.10.

**No secret in any brand or asset row.** Both are served to anonymous callers in projection. The W3 build spec
(names matching `hash|secret|token|password|key`) is extended to fail on any such column in `tenant_brands` or
`brand_assets`.

**D12.2 — The effective brand.** `effective(firm) = platform defaults ← partner row ← firm row`, where a firm
value applies only if its field is in the partner's **current** `firmOverridable`. One server function,
`BrandResolutionService.effectiveFor(tenantId)`, computes it; frontends never merge. When a partner removes a key
from `firmOverridable`, firm values stay stored and stop applying (reversible, nothing deleted). On transfer (D6)
the firm's stored overrides are re-filtered against the new partner's bounds at the next read, and the brand caches
are cleared (D10 "Cache keys"). **Platform defaults carry no product name** until the operator decides what firm
users see in place of "Meru" (plan Decision 3). M5 seeds the house partner's row with today's ImmiStack values so
existing firms see no change `[NEEDS DATA: Q1 names; the current ImmiStack asset files]`.

**D12.3 — Assets.** `brand_assets`: `id uuid`, `"tenantId"`, `kind` (`logo | logo_dark | mark | favicon`),
`mimeType` (`image/png | image/jpeg | image/webp | image/x-icon`), `sha256`, `byteSize` (`CHECK <= 1048576`),
`width`, `height`, `objectPath` (under `tenants/<tenantId>/brand/`), `createdBy`, `createdAt`.
- **Upload** through a dedicated route, never `POST /storage/upload` (no role decision, caller-supplied type, §1.7):
  `POST /tenant/brand/assets` (`firm_admin`), `POST /platform/tenants/:id/brand/assets` (`platform_admin`,
  `runAsGod`), `POST /partner/brand/assets` (B2, G4). The type is decided from the file's magic bytes; the declared
  type is ignored. **SVG is refused** (R29). Bytes go through `StorageService`, which asserts the tenant prefix
  (§5.1b of `meru-core/CLAUDE.md`).
- **Serving:** public `GET /brand-assets/:id`, streaming the bytes through the API with `Content-Type` from the row,
  `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`, and a long cache keyed on `sha256`. It serves an
  asset only while some brand row references it. Never a signed URL (R30); the bucket stays private.
- **Free URLs end.** After A2, `BrandingDto.logoUrl`/`faviconUrl` accept only a `/brand-assets/` URL of an asset the
  caller's own tenant owns; any other URL is a 400. Existing values are copied to `legacyLogoUrl` by M5 and shown
  **after sign-in only**, never on the anonymous login page. Stacking rule: GovX writes the same route, so the
  GovX settings page is checked against a GRC tenant before A2 ships.

**D12.4 — Domains.** `tenant_domains`:

| Column | Rule |
|---|---|
| `id`, `"tenantId"` (the owner: platform, partner or firm) | |
| `hostname` | `varchar(253)`, lowercase ASCII (IDNA converted to punycode by the service), `CHECK` on a hostname pattern; immutable |
| `purpose` | `'app'` (the product app's host; staff and clients sign in there), `'mail'` (sending domain) or, *(A5)*, `'console'` (the partner console's host; partner and platform rows only, D13.6); immutable |
| `status` | `pending → verified → active`; `active ↔ suspended`; any → `revoked` (terminal) |
| `verificationTokenHash` | `bytea`, SHA-256 of the token; the token itself is returned once and never stored |
| `verifiedAt`, `activatedAt`, `activatedBy`, `suspendedAt`, `suspendReason`, `revokedAt`, `revokedBy`, `revokeReason` | set by trigger or by the named operation that moves the status |
| `providerRef` | the mail provider's domain id, `mail` rows only |
| `createdBy`, `createdAt` | |

- **Uniqueness:** `CREATE UNIQUE INDEX … ON tenant_domains (hostname, purpose) WHERE status IN
  ('verified','active','suspended')`. It is enforced across tenants regardless of RLS. **Pending claims are not
  unique:** several tenants may hold one on the same name, the first to prove ownership wins, and verification
  revokes the other pending claims (`claimed_elsewhere`). So a squatter's pending claim blocks nobody, and no claim
  serves anything without proof (R26). The loser of a race gets 409 `MER-TENANT-0013` (proposed; next free after
  0028's 0011 and 0012 by grep of `src/common/types.ts`, 2026-12-17; re-grep).
- **Who may claim:** a `platform_admin` for any tenant (`runAsGod`); a partner for itself (B2, G4, `partner_superadmin`);
  a firm: **refused for now** (A5, D13.6: one partner domain, no firm host). `mail` rows only on partner and platform tenants
  in this release (firm mail goes out on its partner's domain, D12.7). Limits in this release *(A5)*: a partner holds at most
  one live `app`, one live `mail` and one live `console` host; a firm holds none (D13.6).
- **Hostname rules** (service and trigger): two or more labels, each at most 63 characters; no wildcard; no IP
  literal; not equal to or under `BASE_DOMAIN`, any suffix in a new `PLATFORM_DOMAIN_SUFFIXES` setting, `onrender.com`
  or `vercel.app`; not itself a public suffix `[UNVERIFIED: a public-suffix library that passes check:cjs]`.
- **Ownership proof:** the claim returns a random 32-byte token (base64url) once. The owner publishes it as TXT at
  `_meru-challenge.<hostname>`. `POST …/domains/:id/verify` resolves TXT server-side, compares SHA-256 digests,
  at most once a minute per claim and with a per-tenant rate limit. **Proof is re-checked daily** by a new
  `domain-reverify` job, which also checks the host still points at the platform's target `[UNVERIFIED: the CNAME
  target Render gives a custom domain]`. Three consecutive failures move it to `suspended`: resolve, CORS and mail stop
  using it, and the owner and (for a partner host) every firm admin under it are emailed. This closes the dangling-DNS
  takeover after a customer lets a domain lapse.
- **Activation is a separate operator step:** `POST /platform/domains/:id/activate` (`platform_admin`, `runAsGod`),
  after Jonas attaches the host to the frontend service and its certificate is issued `[UNVERIFIED: Render's API for
  custom domains, the number allowed per service on the current plan, and automatic certificates]`. `verified` without
  `active` serves nothing. A `mail` row is verified only when the TXT proof holds **and** the provider reports the
  domain verified `[UNVERIFIED: Resend's API for several sending domains on one account]`.
- **Today's `settings.branding.customDomain`:** M5 copies every non-empty value into a `pending` claim for its
  tenant `[UNVERIFIED: expected zero on production; Jonas counts before A2]`, and `resolveByHost` stops reading
  `settings` in the same release.

**D12.5 — Resolution by host and sign-in by host.** *(A5: read with D13.6. One partner domain for every firm;
step 1 stays in code but is not a supported sign-in host; the user's account identifies the firm.)*
`GET /tenants/resolve?host=` (`@Public`), in order:
1. `<slug>.<BASE_DOMAIN>` → a `kind = 'firm'` tenant only → that firm's effective brand and slug.
2. An `active` `purpose = 'app'` `tenant_domains` row → if the owner is a firm, its effective brand and slug; if a
   partner, **the partner's brand projection with no slug, no id and no vertical** (`matchedBy: 'partner_domain'`).
3. Otherwise 404; the app shows the neutral platform brand.

The response is a fixed projection (display and product name, platform-generated asset URLs, colours, font,
support/terms/privacy/help URLs, `poweredBy`, `matchedBy`, and a slug for firms). Never `settings`, plan, status,
`firmOverridable` or other domains. Cached as `brand:host:<hostname>` for 60 seconds.

**Sign-in on a partner host is limited to that partner's firms.** `POST /auth/login` reads the request's `Origin`
(never a body field). When it names an active partner `app` host, a user whose tenant is not a firm of that partner
(partner staff included; they use the console host, D13.6) gets the same generic 401 as a wrong password, and an audit entry is written in the
user's own tenant. Hosts not in `tenant_domains` (`APP_URL`, the Render hosts) accept any user, as today; requests
with no `Origin` are not host-limited (R28).

**D12.6 — CORS from data.** Allowed origins are the list in `cors-origins.ts` plus `https://<hostname>` for every
`active` `app` row, read by a named `runAsSystem` operation, cached in process for 60 seconds and refreshed in that
process on activation or suspension. Render runs one instance; a second instance needs shared invalidation (§5).

**D12.7 — Mail sender and links.** *(A5: the sender name is the partner's and the first address is Qognition's,
D13.5, which governs until P's own mail domain is active.)* Mail to a member or client of firm F under partner P is
sent `From: "<P's effective emailDisplayName>" <<local part>@<P's active mail domain>>` `[NEEDS DATA: the local part, Q18]`,
with `Reply-To:` F's profile email when set (ADR 0035 S1). With no active `mail` row for P, today's behaviour
holds: `RESEND_FROM` with the display name (`mail-brand.ts`). **Links** use the recipient tenant's effective app
host: P's active `app` row, else `APP_URL` (A5: no firm host, D13.6), so an invitation lands where its recipient will sign in.
Suppressions and complaints are recorded per sending domain and per tenant; **a complaint against P's domain never
suppresses another partner's mail**. One provider account still shares account-level reputation across partners;
that residual is Q18's. Partner-staff and Meru-admin mail stays on the platform sender.

**D12.8 — The database rules.**
- `app.enforce_brand_bounds()`, `BEFORE INSERT OR UPDATE ON tenant_brands`: on a firm row, a field that **changes** (`IS DISTINCT FROM`) to a non-null value is refused unless it
  is on the overridable list and in the partner's current `firmOverridable`; `productName`, `poweredBy`,
  `fontFamily`, `helpUrl`, `termsUrl` and `firmOverridable` are refused non-null on firm rows always;
  `firmOverridable` values must be on the list; colours and URLs must match their patterns; an asset id must belong
  to the same tenant. (Only changed fields are tested, so a firm row whose old value fell out of bounds can still
  be edited elsewhere, the same reasoning as C25.)
- `app.enforce_domain_claim()`, `BEFORE INSERT OR UPDATE ON tenant_domains`: `"tenantId"`, `hostname` and `purpose`
  immutable; a firm INSERT requires `domains` in its partner's bounds; `mail` only on partner or platform rows;
  `pending → verified` sets `verifiedAt = now()`; **`active` and `suspended` only when `app.rls_bypassed()`** (the
  platform operation or the re-verify job); `revoked` is terminal.
- Both run as **invoker** under `meru_app`: they read the caller's own `tenants` row (kind, `partnerId`) through
  `tenants`' policy and the partner's brand row through `brand_parent_read` below. No definer function is added.

**D12.9 — Tenancy, per table and per query (rule 5).**

| Table | `meru_app` | `meru_partner` (from M2) | `meru_grant_reader` (from M3) |
|---|---|---|---|
| `tenant_brands` | `tenant_isolation`; plus permissive **`brand_parent_read`** `FOR SELECT TO meru_app USING ("tenantId" = (SELECT t."partnerId" FROM tenants t WHERE t.id = app.current_tenant_id()))`: a firm session reads its own partner's row and nothing else; a partner or platform session gains nothing (its `partnerId` is null) | `SELECT` + W6 restrictive `"tenantId" = v.tenant_id`: its own brand only, not its firms' overrides | `SELECT` + W6 (the firm's row only) |
| `brand_assets` | `tenant_isolation` only | `SELECT` + W6 as above | `SELECT` + W6 |
| `tenant_domains` | `tenant_isolation`; plus permissive **`domain_parent_read`** `FOR SELECT TO meru_app USING (status = 'active' AND "tenantId" = (SELECT t."partnerId" FROM tenants t WHERE t.id = app.current_tenant_id()))` | `SELECT` on every column except `verificationTokenHash` + W6 `"tenantId" = v.tenant_id` | **none** |

`meru_app` already reads every tenant to anyone running SQL on it (§1.2); the two parent-read policies widen
nothing for that role and exist so that ordinary firm requests need no bypass to render their brand or address
their mail. The subquery reads `tenants` under its own policy (`id = app.current_tenant_id()`), so a session sees
the parent of its **own** tenant only.

| Query | Binding row | Pool | What decides in the database | App check on top |
|---|---|---|---|---|
| Anonymous resolve by host | 8, `runAsSystem('resolve brand by host')` | app, bypass | nothing: bypass. **The projection is the control** | fixed column list, a spec over the response keys; one row by unique host; `kind = 'firm'` on the slug path |
| Anonymous brand-asset bytes | 8, `runAsSystem('serve brand asset')` | app, bypass | nothing: bypass | by id; only while referenced by a brand row; `StorageService` asserts the owner's prefix |
| CORS list; sign-in host check | 8, named `runAsSystem` operations | app, bypass | nothing: bypass | `hostname` and owner only; active `app` rows only; generic 401 |
| Firm reads its effective brand or domains | 9 | app | `tenant_isolation` + the parent-read policy | any member reads brand; `firm_admin` reads domains |
| Firm writes overrides, uploads an asset, claims or verifies a host | 9 | app | `tenant_isolation` `WITH CHECK`; `app.enforce_brand_bounds()`; `app.enforce_domain_claim()`; the unique index | `firm_admin`; strict audit before the change |
| Meru admin sets a partner's brand, assets or hosts; activates or suspends a host | 8 under `runAsGod` | app, bypass | bypass, CRITICAL audit first; the triggers still run | `platform_admin`; `NoImpersonationGuard` |
| Partner reads its own brand and hosts | 7 | partner | column grant + W6 on the verified context | partner roles |
| Partner writes its own brand, assets or hosts (B2) | 6, G4 `gate` bound to the partner's tenant | app | `tenant_isolation` `WITH CHECK` on the partner's own tenant; the triggers; D1 rule 4 does not apply (no `tenants` write) | `partner_superadmin`; MFA (C21) |
| `domain-reverify` job | 8, named `runAsSystem` sweep (it changes status, which the trigger allows only under bypass) | app, bypass | the trigger's status rules | DNS lookups rate-limited; one audit entry per status change in the owner's log |
| Mail sender and link host | the dispatch job's existing per-tenant binding (9) | app | `tenant_isolation` + `domain_parent_read` | always the **recipient's** tenant, never the actor's (`mail-brand.ts` rule) |

A partner never reads another partner's brand except through the anonymous projection, which anyone holding the
host name can fetch.

**D12.10 — Left to ADR 0031 (§9):** any token beyond the two colours and the font; contrast rules; dark mode; mail
HTML layout; PDF letterhead (plan 2.8); TLS automation; bounce and complaint processing; the "Powered by" wording.
0031 may add brand columns only additively, and may not shorten D12.1's "never in the brand" list.

### D13 (A5) — Owen's gate, 2026-12-17: the contracts his failing specs need

Owen gated this ADR **FIX, not BLOCK**, with ten items and fifteen `it.todo` questions in
`src/iam/partner-release-a-hierarchy.spec.ts`, `src/partners/partner-routes-matrix.spec.ts` and
`src/partners/partner-grant-access.spec.ts`. Each answer below is written so it can become an assertion. Where an
earlier section disagrees, this section wins and the earlier text carries a pointer here. §13 maps each item and
each `it.todo` to its answer.

**D13.1 — A partner's countries are a column on `tenants`.** There is no partners table (D1), so ADR 0037's
"partners row" is this column.

| | Rule |
|---|---|
| Column | `tenants."allowedCountries" text[] NOT NULL DEFAULT '{}'`, added by M1 |
| Checks | `CHECK (kind = 'partner' OR "allowedCountries" = '{}')`; `CHECK (array_to_string("allowedCountries", ',') ~ '^([A-Z]{2}(,[A-Z]{2})*)?$')` |
| Meaning | the countries the partner agreement covers. **Empty means the partner may create no firm** (fails closed) |
| M1's backfill | each house partner gets the countries of the active country overlays of its vertical, **read from `config_packs` when M1 runs**, never written into the migration `[UNVERIFIED: the active overlay rows on production at run time; M1 logs the list it wrote]` |
| Who writes it | **a Meru admin only.** `POST /platform/partners` gains a required, non-empty `allowedCountries`; new `PATCH /platform/partners/:id/countries {allowedCountries}` (`platform_admin`, `NoImpersonationGuard`, `runAsGod`, CRITICAL audit naming the old and new lists) |
| Database rule | `app.enforce_tenant_hierarchy()` gains **rule 7: `allowedCountries` changes only when `app.rls_bypassed()`**. A partner or firm session cannot change it, whatever the app does |
| Partner login | **M2 adds `GRANT SELECT ("allowedCountries") ON tenants TO meru_partner`.** W3's column list for `tenants` gains it; W3 still does not grant `settings`. Row visibility is C27's restrictive `tenants` policy for the partner login. Firms' rows always hold `{}`, so nothing leaks through them |
| Removing a country | stops new firms in that country; existing firms and their pins are untouched |

**`POST /partner/firms` body becomes `{name, slug, plan, country, firmAdminEmail}`.** `country` is required, two
upper-case letters. `PartnerProvisioningGateway.createFirm(principal, dto)` checks, in this order, before opening
its transaction:
1. `country` is in the caller's `allowedCountries`, read through G1 (`PartnerDirectoryService.allowedCountries(principal)`,
   partner pool, binding row 7). Otherwise **403 `MER-TENANT-0017` `TENANT_COUNTRY_NOT_IN_AGREEMENT`**
   ("This country is not in your agreement"). Proposed: next free after `MER-TENANT-0016`, by grep of
   `src/common/types.ts` on 2026-12-17; re-grep before taking it. It is **not** `MER-AUTH-0009`, as 0037 first
   said: the caller's role is fine; the agreement is what refuses.
2. An active overlay exists for (the partner's vertical, `country`). Otherwise 400 `MER-VAL-0006`, listing the
   countries that have one, exactly as ADR 0037 D1.

**G2's one transaction (step 2), for `createFirm`:** the `tenants` insert (`kind = 'firm'`, `partnerId` = the
principal's partner, id generated by G2), the `tenant_config_pins` insert for the overlay, the derived `country:XX`
entry in `settings.modules`, the first firm-admin invitation and its outbox mail row. One query runner, one
transaction. Any failure rolls back all of it, and the outcome entry records `rolled_back` with the error code.
**Spec:** make the pin insert throw inside `createFirm`; assert no tenant row, no invitation and an outcome entry
`rolled_back`.

**Residual, accepted:** check 1 reads the list before the transaction. A Meru admin removing a country at that same
moment can let one firm through. That is a contract race visible in both audit logs and repaired by a re-pin; no
tenant boundary is crossed.

**`GET /partner/countries`:** roles `partner_superadmin`, `partner_admin` (the two that may create firms);
`partner_support` gets 403 `MER-AUTH-0009`. Returns `[{country, packCode, name}]`, the intersection of
`allowedCountries` and the active overlays of the partner's vertical. G1, partner pool.

**Other routes that create firms.** From B2 (when `PATCH /platform/partners/:id/countries` exists), `POST /tenants`
applies check 1 to whichever partner it resolves to, house partners included (same 403); a Meru admin changes the
agreement first and never overrides it. Before B2 it applies only ADR 0037's overlay check, so a country overlay
added after M1 cannot be locked out of the operator path by a list nobody can yet edit. Signup invites gain `allowedCountry`
(0037 D1), which must be in the invite's partner's list when minted.

**D13.2 — A partner on a firm route is 404; a dead grant is 404; the exception filter writes refusals.**

| Case | Status and code | Who answers |
|---|---|---|
| **Row 4.** A partner principal on any route that names no partner role and is not one of D7's seven self-service handlers, with no grant | **404 `MER-RES-0001`**, the same status, code and message the route gives for an unknown id. Routes without an id answer the same 404 | `PartnerPrincipalGuard`, before any id is read |
| Row 3. A firm user, client or Meru admin on `/partner/*` | 403 `MER-AUTH-0009` (unchanged) | `@Roles` |
| **Row 13a.** Grant token past its lifetime | 401 `MER-AUTH-0002` | `JwtStrategy`. The lifetime is at most `expiresAt − now` (D5), so this is how an expired grant normally appears |
| **Row 13b.** Grant revoked, expired by the sweep, or grantee account changed (W4), token still within its lifetime | **404 `MER-RES-0001`** on every route; nothing is read | `TenantBindingInterceptor`, mapping an `app.assert_live_grant()` failure |
| Row 13c. G's token naming a record of F1b | 404 `MER-RES-0001` | RLS: the token's tenant is F1, so an F1b id is an unknown id |

**Why row 4 is 404 and not 403.** The guard reads no id, so a 403 would disclose nothing. The reason is uniformity:
one answer for every caller who may not see a firm's records, so the console and the tests never need to tell
"needs a grant" from "does not exist". It is recorded so nobody "corrects" it back. `[UNVERIFIED: whether an
unmatched path and an unknown id give byte-identical bodies today; the spec compares the two.]` The console learns
why a grant stopped working from `GET /partner/access-grants` on the grantee's own partner session, not from the
404.

**Who writes `access_grant.refused`.** The global exception filter (`src/core/filters/http-exception.filter.ts`),
because it is the only component that sees refusals from guards, interceptors and handlers alike. When
`request.user.impersonatedBy?.grantId` is set and the status is 4xx, it writes `access_grant.refused` (D5's fields)
through `auditChannel` bound to the firm (`request.user.tenantId`) **before** writing the response. If that write
fails it sends **503 `MER-SRV-0002`** instead and discards the refusal body. The JWT strategy's 401 is not
recorded: it is thrown before any verified grant exists, and an unverified token names nobody worth recording.
`GrantAuditInterceptor` keeps `used` and `result`; the filter is the one writer of `refused`.

**D13.3 — Where the grant sits on the request.**

| Phase | Field | Only writer | Read by |
|---|---|---|---|
| Guards (before the binding) | `request.user.impersonatedBy.grantId`, `.operatorKind`, and `request.user.readOnly` | `JwtStrategy.validate`, from the signed `gid`, `imp` and `ro` claims | `ImpersonationReadOnlyGuard`, the `@NotUnderGrant()` guard, `PartnerPrincipalGuard`, the exception filter |
| After guards | `TenantStore.grant` (`id`, `scopes`, `expiresAt`, `subjectUserId`, `granteeUserId`), re-read from the grant row on the grant pool after `app.assert_live_grant()` | `TenantBindingInterceptor` (D3) | `GrantAuditInterceptor`, `StorageService.signedReadUrl` (refuses when set), the `documents` scope check |

If `TenantStore.grant.id` differs from the token's `grantId`, the binding refuses with 401 `MER-AUTH-0003`. Scopes
are always read from `TenantStore.grant`, never from the token, because the row is the authority. **Owen's specs
that read `request.user.gid` change to `request.user.impersonatedBy.grantId`.**

**D13.4 — One count shape; nothing about firm users in the partner's log.**
- **Counts are `{ staff: number, clients: number }` everywhere**: `firm_usage_snapshots."userCounts"`, the partner's
  firm detail, and the operator's tenant list. Definitions are ADR 0036 D6's: `clients` hold only `client`; `staff`
  hold any of `firm_admin`, `staff` or a practice role; a user holding neither is in neither. Counted over users with
  status `active` or `invited`. What a seat is stays ADR 0032's; it may add keys, never names.
- **What is mirrored to the partner's log (D5 lifecycle events):** event, grant id, firm id and name, the grantee
  (the partner's own staff), the subject's **role**, scopes, status and timestamps. **Never** a firm user's name,
  email, IP or user agent, and never `approverDomainMatchesGrantee`. G2's intent and outcome entries in the partner's
  log carry firm id, operation, outcome and `firstAdminDomainMatchesPartner`, never the first admin's address.
  `access_grant.used`, `result` and `refused` are firm-only. A spec asserts the mirror writer's field list.

**D13.5 — Mail sender: the partner's name on a Qognition address (replaces D12.7's first sentence).**
- **Address:** the configured platform sender, `RESEND_FROM`, which the code already reads and to which
  `mail-brand.ts` already applies a display name. It must be on a Qognition-owned domain verified with the provider.
  `[NEEDS DATA: which Qognition domain is owned and verified]` No code names a domain.
- **Display name, for mail to firm F's users under partner P:** P's effective `emailDisplayName`, else P's
  `displayName`. F's own value applies only if P put `emailDisplayName` in `firmOverridable`. **D12.1's default
  `firmOverridable` for a new partner drops `emailDisplayName`**, so by default the partner's name is the sender name.
- **The house partner keeps today's behaviour:** M5 seeds its `firmOverridable` with `emailDisplayName` and copies
  each firm's `emailFromName`, so existing firms send under the same name as now.
- **Later:** once P's own `mail` domain (D12.4) is verified and activated, only the address changes. The name rule
  stays.
- Partner-staff and Meru-admin mail: platform address and platform name. Links: P's active `app` host, else
  `APP_URL` (no firm host exists, D13.6).

**D13.6 — One partner domain; the user's account identifies the firm.**
- **No per-firm host for now.** `app.enforce_domain_claim()` refuses any `tenant_domains` insert for a
  `kind = 'firm'` tenant. `domains` stays on the overridable list in code but the trigger refuses it; reopening
  firm hosts is a later amendment.
- **D12.5 step 1, the slug subdomain:** the code exists today and Release A filters it to firms (§7 row 22), but it
  is not a supported sign-in host: no wildcard DNS, no link is ever built to it, and `BASE_DOMAIN` is not in
  `render.yaml` `[UNVERIFIED: not set in the Render dashboard either; Jonas checks]`.
- **Sign-in on the partner's `app` host:** the user types email and password. Login finds the user by email and the
  firm is that user row's `tenantId`. No firm picker, no slug field. The host limit (D12.5) still applies: the user's
  tenant must be a firm of that partner, else the generic 401. Partner staff do not sign in there.
- **One email in two firms.** It cannot be two accounts by design (D9, unique index on `users.email`), **except by
  letter case**: the index is case-sensitive and `validateUser` matches `where: { email }` exactly, so `A@x.com` in
  one firm and `a@x.com` in another are two accounts today. **Decision:** Release A2 adds a unique index on
  `lower(email)` and login and invitation match on `lower(email)`. Precondition: no two users share `lower(email)`,
  else the migration refuses naming the count `[NEEDS DATA: that count on production]`; the operator resolves each
  pair by hand. A person who really works for two firms uses two addresses (D9).
- **Brand on the product app:** before login, the partner's projection (D12.5 step 2); after login, the firm's
  effective brand (partner, then the firm's overrides within bounds).
- **The partner console:** `tenant_domains.purpose` gains `'console'`, partner and platform rows only, at most one
  live per partner. Before login on that host, the partner's projection (`matchedBy: 'partner_console'`); sign-in
  there accepts only users of that partner tenant, else the generic 401. After login, the partner's own brand row,
  read on the partner pool (binding row 7). **Until the partner's console host is active**, the console runs on a
  platform-owned host `[NEEDS DATA: which]`: neutral platform brand before login, the partner's brand after.
- Limits (Q21, replaced): a partner holds at most one live `app`, one live `mail` and one live `console` host; a firm
  holds none.

**D13.7 — `POST /tenants` keeps working: `partnerId` is optional.** Absent, it resolves to the house partner of
the body's `vertical`. If that vertical has no house partner: 400 `MER-VAL-0002` ("partnerId is required: this
vertical has no house partner"). A `partnerId` that is not a `kind = 'partner'` row, or is a partner of another
vertical: 400 `MER-VAL-0001` (trigger rules 1 and 5 back it). Same rule as `POST /tenants/invitations`. Today's
dashboard sends no `partnerId` and keeps working. **Owen's case "POST /tenants without partnerId is a 400" becomes
"resolves to the house partner of its vertical".**

**D13.8 — ADR 0037's country-pack state is for firms only.** States `pinned`, `none` and `missing` are defined only
for `kind = 'firm'`. Partner and platform tenants have no state: `countryPack: null` in the tenant list, absent from
`GET /platform/country-packs/preview` (the route as built, `platform.controller.ts:72`), not counted by
`/health/capabilities`, and never refused by `CountryPackGuard`. Before M1 there is no `kind`, so every tenant is a
firm, which is today's behaviour; Release A adds the `kind = 'firm'` filter to `src/tenant/services/country-pack.ts`
in the same change as M1, so the house partner is never listed as `missing`.

**D13.9 — M1's name and its precondition SQL.** `1757600000000` is `AddTenantConfigPinUnique` (ADR 0037 M-0037a,
on disk); `1757700000000` is M4 and `1757800000000` is ADR 0035's `AddFirmSetup` (2026-12-18). §6's fixed timestamps are withdrawn: each migration takes the next free timestamp above the newest file in
`src/migrations/` when its release is built, in ship order (C, A, A2, B0, B1, B2). M1 is
`<timestamp>-AddTenantKindAndPartner`. Its C25 precondition, run first inside `up()`'s transaction (`users.roles` is
a TypeORM `simple-array`, comma-separated text):

```sql
-- P1: how many tenants hold a platform_admin. Must be exactly 1.
SELECT count(DISTINCT "tenantId") AS n FROM users
WHERE 'platform_admin' = ANY (string_to_array(roles, ','));

-- P2: every other role held in that tenant. Must return no rows.
WITH pt AS (SELECT DISTINCT "tenantId" FROM users
            WHERE 'platform_admin' = ANY (string_to_array(roles, ',')))
SELECT coalesce(nullif(r.role, ''), '(none)') AS role, count(DISTINCT u.id) AS users
FROM users u JOIN pt ON pt."tenantId" = u."tenantId"
LEFT JOIN LATERAL unnest(string_to_array(u.roles, ',')) AS r(role) ON true
WHERE r.role IS DISTINCT FROM 'platform_admin'
GROUP BY 1;
```

On P2 rows, `up()` raises "M1 refused: the platform_admin tenant also holds users with other roles: staff=2,
client=5. Resolve Q2 first." Role names and counts only, never a name or email. **Row 66's spec** seeds a tenant with
one `platform_admin` and one `staff` and asserts that message and that no DDL ran.

**D13.10 — B0: what makes a session MFA-verified.** Anton reviews this; until he does it is Kyle's proposal.
- **The record:** `sessions."mfaVerifiedAt" timestamptz NULL`, migration `AddSessionMfaVerifiedAt` (Release B0).
  `down()` drops the column; nothing else reads it.
- **Only writer:** `IamService.issueSession`, setting `now()` when called from `verifyMfaLogin` (the second login leg)
  and nowhere else. A password-only login, a SAML login and enrolment (`verifyMfaSetup`) leave it null: **after
  enrolling, the user signs in again** to get a verified session. A refresh copies the value from the session it
  rotates, so a verified session stays verified for its own lifetime and no longer.
- **On the token:** `issueSession` signs `amr: ["pwd","otp"]` when the column is set and `amr: ["pwd"]` otherwise.
  `JwtStrategy.validate` maps it to `request.user.mfaVerified` (boolean). Grant and impersonation tokens carry no
  `amr` and are never MFA-verified.
- **The guard:** `MfaVerifiedGuard`, applied with `@RequiresMfa()` at class level on every controller under
  `partner/`, and on `POST /partner/access-grants/:id/session` and its `/platform/` twin. Refusal: **403
  `MER-AUTH-0004` `AUTH_MFA_REQUIRED`**, which exists in `src/common/types.ts` and is used nowhere today. **The
  proposed `MER-AUTH-0020` (D5) is withdrawn.** The seven self-service handlers (D7) are outside `partner/` and do
  not carry it.
- **Turning MFA off** (`POST /auth/mfa/disable`, not open to partner roles) revokes the user's other sessions, so no
  `amr: otp` session outlives the factor. Residual: an access token already issued lives out its hour; the session
  check (60 s) ends it once the session is revoked.
- **Spec:** every `@Controller` path starting `partner` carries `@RequiresMfa()`; a token with `amr: ["pwd"]` on
  `GET /partner/firms` is 403 `MER-AUTH-0004`.

**D13.11 — Names the specs can call.** G1: `PartnerDirectoryService.listFirms(principal)`,
`.getFirm(principal, firmId)` (null for a foreign **or** unknown id; the controller answers both with the same 404
`MER-RES-0001`), `.allowedCountries(principal)`. G2: `PartnerProvisioningGateway.createFirm(principal, dto)`,
`.resendFirstAdminInvite(principal, firmId)`, `.suspendFirm(principal, firmId)`, `.resumeFirm(principal, firmId)`.
Rows 1 and 2 are proven in the database (`rls:verify` with a second partner on `meru-dev`, and `cross-partner.sh`);
the service-level case calls `listFirms` and `getFirm` with P1's principal against a stubbed partner pool.

**D13.12 — Build order, confirmed with three corrections.** Owen's order holds: **C (M4; A6: C1 expand, then C2 and C3 as D8a allows) → A (M1, house-partner
default) → A2 (brand and domains) → B0 (MFA) → B1 (spike, then M2) → B2 (M3, cross-partner suite).** Each ships alone
to production, with its rollback in §6A. Corrections: (1) M1 also carries `allowedCountries` and its rule 7, and
Release A carries D13.7 and D13.8; (2) A2 also carries the `lower(email)` index (D13.6), and the `'console'` purpose;
(3) B0 now has a migration (D13.10), so its rollback is code, then `AddSessionMfaVerifiedAt` `down()`.
`POST /partner/firms` with `country`, `GET /partner/countries` and `PATCH /platform/partners/:id/countries` ship in
B2 with the rest of D6; `allowedCountries` is set on house partners by M1 in A and read by nothing until B2.

---

## 3. Options rejected

| Option | Why not |
|---|---|
| **R1 — A separate `partners` table with a membership table** | Partner staff would be users outside any tenant; every IAM path and RLS predicate would change |
| **R2 — Add "or same partner" to the 74 existing policies** | One mistake exposes every firm; it also gives client records by default. (W6 only removes rows, for one role) |
| **R3 — A row policy on `tenants` alone** | Row security is not column security |
| **R4 — An application gateway only** | Works only while every caller uses it. Kept as the door |
| **R5 — Partner reads through `runAsGod`** | Unrestricted operator bypass |
| **R6 — A projection table copied by trigger** | Drifts, and needs a definer that writes rows |
| **R7 — A view owned by the owner role** | One wrong `WHERE` exposes rows. (W7's definers return verified ids and booleans, never row content) |
| **R8 — A partner-console "records viewer"** | A second implementation of every record screen |
| **R9 — Grants to "the partner", any of its staff** | The firm cannot see who looked |
| **R10 — Keep ungranted Meru impersonation** | Leaves the stronger role with the weaker rule |
| **R11 — Partner in the storage key prefix** | Transfers would rewrite every object |
| **R12 — A Postgres enum for `kind`** | The enum trap |
| **R13 — Rename the reseller tier instead** | The founder fixed "partner" |
| **R14 — `SET ROLE` on a `meru_app` connection** (first draft) | `RESET ROLE` undoes it (Anton F-2) |
| **R15 — One pool, wall against code bugs only** | Leaves grant sessions one statement from every firm |
| **R16 — A grep spec banning `runAsSystem` under `src/partners/`** | Misses shared code (F-3) |
| **R17 — Throw on any bypass under a partner, with an allow-list** | The list grows with the codebase; row 5 makes bypass inert |
| **R18 — Short-TTL signed URLs under a grant** | Outlive a revocation |
| **R19 — Return the invitation link to a partner** | How a partner becomes a firm's admin (F-1) |
| **R20 — `purge` a departing partner** | Impossible: WORM triggers and foreign keys (F-8) |
| **R21 — One TypeORM DataSource per login** | Repositories bind to one DataSource at injection, so view-as across every existing service would need request-scoped rewrites (the R8 problem). Only G1 could live on a named DataSource |
| **R22 — Partner writes on the partner login** (round-1 W3) | With a spoofable tenant setting, SQL there could reset another partner's staff passwords and append to their audit log (Anton N-2). Every partner write runs on the app pool through a single-use channel |
| **R23 — Trust grant id, tenant and grantee settings in the definers** (round-1 W6) | All three are session-writable and grant ids are readable from the partner pool and audit logs (N-3). The signed context replaces them |
| **R24 — Compile-time "branded" gate and channel objects** | Brands vanish at run time; a `WeakSet` and single use are what the binding can check (N-6) |
| **R25 (A4) — Keep brand in `tenants.settings.branding`** | The partner login may not read `settings` (W3, R3); a firm session cannot read its partner's `settings` without bypass; `settings` sits next to secrets; the write is a whole-object read-modify-write (§1.7); and no database rule can bound a jsonb sub-key per partner |
| **R26 (A4) — A unique index on custom domains, without ownership proof** | First claimant takes any name, including another customer's real domain; uniqueness without proof is a land-grab, and a unique pending claim would let a squatter block the real owner |
| **R27 (A4) — Partner brand bounds checked in the service only** | A second write path (import, a future screen, a script) skips it; the trigger is the one place every write passes, as with D1 |
| **R28 (A4) — Any user may sign in on any partner host** | Partner A's genuine, Meru-served login page would collect partner B's firms' passwords |
| **R29 (A4) — SVG logos** | Script-bearing documents served from the platform's origin on an anonymous page. Revisit with a sanitiser |
| **R30 (A4) — Signed URLs for brand assets** | They expire within 15 minutes (`meru-core/CLAUDE.md` §5.1b), cannot be cached, and break any cached login page |
| **R31 (A4) — Rename the lead-intake field to `referrer`** (the 2026-11-17 text) | Taken by the page-referrer field on the same DTO and label (§1.7) |

---

## 4. Consequences

**Good.** A partner cannot reach client records through a bug in partner code, through shared code, through an
event listener, or by running SQL on its own connection, and its own connection cannot write anything. With C27's
restrictive policies on every table the partner login reads, SQL on that connection also cannot read another
partner's firms, usage or grants; **before C27 those three tables still accepted an unsigned tenant id**, and the
round-2 text was wrong to call that closed. A grant
connection reaches only the firm its signed context names, only while the grant is live, never more than a day
after approval. Firms see who looked, from where, how many records were returned and what was refused, in their own
log, written before anything left the server, and every admin is told. Today's firms see no change except an email
when their admin list changes.

**Unpleasant, stated plainly:**
- **Three runtime logins, three pools, two more connection strings and a signing key**, and three hardened definer
  functions. More to provision, rotate and understand, in every environment.
- **The tenancy wall rests on a private TypeORM API**, pinned and spec-guarded. Upgrading TypeORM becomes a reviewed
  event.
- **Gateways and self-service handlers must do their work on one query runner and may not use shared helpers that
  open their own.** Some IAM code has to be reshaped for partner paths.
- **Every table a partner or grant screen needs must be granted by migration.** Permission errors in development
  until each grant exists; fail closed.
- **Some `GET` handlers write, and some read `tenants.settings` or a secret column** (webhook endpoints); they fail
  under a grant. Fixed one by one from the route-inventory test. `[UNVERIFIED: which]`
- **No bulk export, no signed URLs, no document bytes by default under a grant.**
- **Nothing in the partner flow works without mail.** Deliberate.
- **Partner staff must use two-factor sign-in for every partner screen.**
- **A partner that names an address it controls as a firm's first admin owns that firm.** Flagged and contractual,
  not prevented.
- **Firm admins receive more email.**
- **Meru support can no longer impersonate without a firm's approval.**
- **Two audit rows per grant read, both fail-closed.** Latency and log growth.
- **Partner staff identifiers stay in firm logs after the partner leaves.**
- **One person with two hats needs two accounts.**
- **A partner cannot resell two apps from one tenant.**
- **`tenants`, `users` and `firm_access_grants` carry triggers on every write.**
- **Revoking `TEMP` and `CREATE` from `PUBLIC` changes the database for every role.**
- **A signing key now exists that must be kept out of dumps, rotated after any data copy leaves Neon, and never
  shared between environments** (C29).
- **Login and other routine updates must never touch the role trigger's columns**; the trigger is scoped to
  `roles`, `status`, `"tenantId"` and `email` (C25), and adding a column to that list is a reviewed change.
- **(A4) A partner owns the DNS of its app host, so it can at any moment point that host at a server it controls
  and collect its own firms' passwords.** Verification cannot prevent it. The daily re-check suspends a host that
  stops pointing at the platform, MFA limits what a stolen password opens, and the partner agreement carries the
  rest `[NEEDS DATA: the term; Rafael, counsel]`.
- **(A4) Firms' existing logos given as outside URLs stop showing on the login page** until re-uploaded as assets;
  they still show after sign-in. Production holds four tenants.
- **(A4) Until a partner's sending domain is verified, its firms' mail comes from Meru's domain** under the firm's
  name, as today. One provider account means one partner's complaint rate can still affect the account.
- **(A4) Firm users of a partner can sign in only on that partner's host** (or the platform hosts); a firm admin
  who bookmarked another host gets "invalid credentials", deliberately indistinguishable from a wrong password.
- **(A4) Brand reads on firm requests run through a parent-read policy on two tables.** Adding a third
  parent-read table is a reviewed change, like the W6 list.

---

## 5. What would make this wrong later

| Trigger | What reopens |
|---|---|
| A partner resells a second app | D1 rule 5 |
| One login across two firms, or a partner and a firm, demanded by a signed customer | D9: `tenant_memberships` |
| Partners build apps, run their own queries or install code (roadmap Phase 9) | W7 still holds, but one login per partner or a separate partner service becomes worth its cost |
| The grant lists grow past one reviewer, or partner work is mostly permission churn | W3: a separate partner service |
| Neon's connection limit cannot carry three pools | pool sizes; never a pooled login (`-pooler`) |
| pgcrypto stops being offered, or `BEGIN ATOMIC` is unavailable on the host | W7 and the definer hardening return to Kyle (no hand-rolled HMAC) |
| Neon will not create a `BYPASSRLS` role | the C30 fallback: `meru_ctx_owner NOBYPASSRLS` with two-table policies. **Never `neondb_owner`** |
| A data-carrying copy of production leaves Neon | rotate the context key (C29) |
| `neon_auth` gains privileges for `PUBLIC` or the new roles, or its role is found to hold `BYPASSRLS` | C31: the self-test fails; the `neon_auth` role goes on C12's register |
| A TypeORM upgrade removes `obtainMasterConnection` or `createPool` | D2 "Pools": the router fallback, or the ADR returns to Kyle |
| Counsel requires clients be told when a partner or Meru viewed their record | D5 audit |
| A legal or security case needs Meru to read records without a grant | Q4 |
| Support needs more than 24 hours routinely | C7's ceiling, by migration with a reason |
| Mail cannot be made reliable | C3 has no fallback by design; never return links to partners |
| Flagged first-admin domains turn up in practice | D6: require firm-side verification of the first admin (for example a Meru-run identity check) before the firm activates |
| Per-partner keys or databases (Phase 9, ADR 0013) | storage, keys and the binding gain a partner dimension |
| **(A4)** A partner needs more than one brand (two products, two markets) | D12.1: brand rows keyed `("tenantId", brandKey)`, and hosts name the brand they serve |
| **(A4)** Firms need their own sending domains | D12.4's `mail`-on-firms restriction and D12.7's sender rule |
| **(A4)** More than one API instance | D12.6: CORS and brand caches need shared invalidation |
| **(A4)** Render cannot add custom domains by API, or caps them below the partner count | D12.4 activation moves behind a proxy that terminates TLS for many hosts; nothing else in D12 changes |
| **(A4)** AI is switched on for a partner's firms | ADR 0033 and 0029 D5; nothing in this ADR waited for it, and nothing here enables it |

---

## 6. Migration and rollback

Timestamps are proposals after `1757500000000`. `[UNVERIFIED: free at implementation time]` **Every migration is
idempotent**, because `MigrateService` replays M1–M3 on an empty database.

| Migration | Release | Forward | Down | Down refuses when |
|---|---|---|---|---|
| **M1 `<ts>-AddTenantKindAndPartner`** *(A5: `1757600000000` is `AddTenantConfigPinUnique`; D13.9)* | A | `kind`, `partnerId`, **`allowedCountries` with its CHECKs, rule 7 and the house partners' lists from active overlays (D13.1)**, CHECK, FK, index, single-platform index; **`app.current_partner_id()`, `app.current_user_id()` (C24)**; `app.enforce_tenant_hierarchy()` and trigger; family-only `app.enforce_user_roles()` and trigger; house partners per vertical (fixed ids); platform tenant marked; every other tenant's `partnerId` set; `tenant_signup_invites."partnerId"`. **On a database with no tenants:** schema objects only. **Preconditions, checked first, each refusing (C25, C26):** `1757400000000` and `1757500000000` are both in `migrations` (true on production today, §1.6), so a Release A run can never apply Wave 0 at the same time; exactly one tenant holds `platform_admin` users and **every user in it holds only `platform_admin`**, otherwise it refuses naming the count by role; each house-partner slug is free. **"Fails safe" means:** `up()` runs in one transaction and raises before its first change, so the schema and data are unchanged, nothing is recorded in `migrations`, and the message names what to fix | drops everything it added; deletes the house partners by fixed id | any partner other than a house partner exists; any firm's `partnerId` is not a house partner; `firm_access_grants` exists; **any house partner has users or audit rows (it refuses with an explanation rather than failing on the foreign key)** |
| **M2 `<ts>-AddPartnerLogin`** | B1 | `meru_ctx_owner` (`BYPASSRLS` if Neon allows, else the C30 fallback with its two-table policies) and `meru_partner` (`NOLOGIN` until provisioned; no password in the file; no membership with `meru_app`); schema `meru_crypto` with pgcrypto (C30), `USAGE` to `meru_ctx_owner` only; `REVOKE TEMPORARY ON DATABASE` and `CREATE ON SCHEMA public, app` from `PUBLIC`, `meru_partner` and `meru_ctx_owner`; `app.context_hmac_keys` per C28 c (no row; `SELECT` to `meru_ctx_owner` only); `app.verified_ctx()` (`BEGIN ATOMIC`, grammar and expiry per C28 a–b); `meru_partner`'s `SELECT` grants, one statement per table, *(A5)* including `SELECT ("allowedCountries") ON tenants`; W2 policies `TO meru_partner`; partner W6 restrictive policies on `users`, `sessions`, `audit_logs` **and `tenants`** (C27); redefined `app.rls_bypassed()` (W5); full `app.enforce_user_roles()` | restore `app.rls_bypassed()` to `1753500000000:88-93`; drop policies, `verified_ctx`, the key table, M1's family-only trigger function restored; `DROP OWNED BY` / `DROP ROLE`; re-grant `TEMPORARY` and `CREATE` to `PUBLIC` only as they were before (recorded by the migration from the catalogue) | — (unset `DATABASE_PARTNER_URL` and roll code back first) |
| **M3 `<ts>-AddGrantLoginAndFirmAccess`** | B2 | `meru_grant_reader` (as above, plus the `TEMP`/`CREATE` revokes); its grants per W3, one statement per table; `firm_usage_snapshots`, `firm_access_grants`, `firm_admin_change_events` with ENABLE + FORCE and explicit `tenant_isolation`; W2's `TO meru_partner` policies **and C27's restrictive `TO meru_partner` policies** on `firm_usage_snapshots` and `firm_access_grants` (reading the verified context), and `meru_partner`'s `SELECT` on both; `users."securityStampAt"` and trigger; firm-admin change trigger; `app.enforce_grant_state()` and CHECKs; `app.grant_is_live()`, `app.grantee_is_current()` (hardened); `app.assert_live_grant()` (invoker); grant W6 policies; `EXECUTE` grants per W7 | drop the three tables, triggers, functions, policies, column and role. Grant, usage and change-event history is lost; **the audit log keeps every grant event, granted read and admin change** | — (unset `DATABASE_GRANT_URL` and roll code back first) |
| **M4 `1757700000000-ExpandLeadIntakeReferredBy`** *(A6: replaces the in-place `RenameLeadIntakeReferredBy`, D8a)* | C1 | adds `"defaultReferredBy"` and `"referredBy"` beside the old columns, backfills them, and installs one trigger per table keeping each pair equal | drops the two triggers, their functions and the two new columns | never (the old columns hold every value) |
| *(A6)* **`<ts>-ContractLeadIntakeReferredBy`** | C3 | drops both triggers and functions, then `"defaultPartner"` and `"partner"`; M4 and this leave `MigrateService`'s replay list | re-adds the old columns, backfills from the new ones, re-creates the triggers | never; run before reverting code (D8a) |
| *(A5)* **`AddSessionMfaVerifiedAt`** | B0 | `sessions."mfaVerifiedAt" timestamptz NULL` (D13.10) | drops the column | — (code rolled back first; sessions then read as not verified) |
| *(A5)* **`AddUsersEmailLowerUnique`** | A2 | unique index on `lower(email)`. **Precondition, refusing:** no two users share `lower(email)`; the message gives the count only (D13.6) | drops the index | never |
| **M5 `AddTenantBrandsAndDomains`** *(A4)* | A2 | `brand_assets`, `tenant_brands`, `tenant_domains`, each ENABLE + FORCE with explicit `tenant_isolation`; `brand_parent_read`, `domain_parent_read`; the partial unique index; `app.enforce_brand_bounds()`, `app.enforce_domain_claim()` and their triggers; `GRANT SELECT, INSERT, UPDATE` to `meru_app` on all three (no `DELETE`: assets and domains are revoked, never deleted); **a copy** of each tenant's `settings.branding` (`colors`, `displayName`, `faviconUrl` and `logo` as `legacyLogoUrl`) and `settings.notifications.emailFromName` into a `tenant_brands` row; the house partner's row seeded; every non-empty `settings.branding.customDomain` copied as a `pending` claim. **`settings` is not modified.** Preconditions, refusing: M1 applied | drops the three tables, policies, functions and triggers | never refuses; **loses every brand edit, uploaded asset row and domain claim made after M5** (asset bytes stay in storage, orphaned under `tenants/<id>/brand/`). Pre-M5 brand data is intact in `settings`. **After any partner host is `active`, roll back by suspending hosts first; after Step D, forward-fix only** |

**Timestamps (A4, confirmed A5).** The proposals above are replaced, and M1's `1757600000000` is taken (D13.9): each migration takes its timestamp **when its release is
built, in the order releases actually ship** (expected 0, C, A, A2, B0, B1, B2), so the file order on disk matches the
order production applied them. `[UNVERIFIED: whether TypeORM's migration:run applies a pending migration whose
timestamp is older than the newest applied one; do not find out in production.]`

**Out-of-band provisioning (Jonas, never in a migration):** `ALTER ROLE meru_partner LOGIN PASSWORD …` (B1) and
`meru_grant_reader` (B2); the `app.context_hmac_keys` row matching `DB_CONTEXT_HMAC_KEY` (B1), **inserted per C29**:
32 random bytes, from stdin or a `psql` variable with history off, never the Neon SQL editor, one key per
environment; key rotation (add a key id, deploy, set the old row's `notAfter`), and **after any data-carrying copy
of production leaves Neon**; every dump with `--exclude-table-data=app.context_hmac_keys`. `provision-a-database.md` gains the procedure. **The step names the role it
changes and never touches `meru_app`** (`scripts/provision-rls-role.js` today alters `meru_app`'s password and would
take production down): either a required `--role` argument that refuses `meru_app` unless asked explicitly, or a
separate script.

**Explicit grants, table by table** (§1.2). Every migration that creates a table states a `GRANT` or an explicit
"none" for each of the three runtime roles, and a spec fails the build when one is missing:

| Table | `meru_app` | `meru_partner` | `meru_grant_reader` |
|---|---|---|---|
| `firm_usage_snapshots` | `SELECT, INSERT, UPDATE` | `SELECT` | `SELECT` + W6 |
| `firm_access_grants` | `SELECT, INSERT, UPDATE` | `SELECT` | none |
| `firm_admin_change_events` | `SELECT, INSERT, UPDATE` | none | none |
| `app.context_hmac_keys` | none | none | none (`SELECT` to `meru_ctx_owner` only; data excluded from every dump, C29) |
| `auth_attempts` | unchanged | none | none |
| `tenant_brands` *(A4)* | `SELECT, INSERT, UPDATE` (M5) | `SELECT` + W6 (M2) | `SELECT` + W6 (M3) |
| `brand_assets` *(A4)* | `SELECT, INSERT, UPDATE` (M5) | `SELECT` + W6 (M2) | `SELECT` + W6 (M3) |
| `tenant_domains` *(A4)* | `SELECT, INSERT, UPDATE` (M5) | `SELECT` on every column except `verificationTokenHash` + W6 (M2) | none |
| any later table | as stated | none unless granted | `SELECT` + W6, or none with a reason |

The boot self-test is the runtime check (D2 "Pools"); it also warns about tables `meru_app` can read that
`meru_grant_reader` cannot.

**Registration, in the same change as each migration:** `ALL_MIGRATIONS` (M1–M5); `ALL_ENTITIES`
(`FirmUsageSnapshot`, `FirmAccessGrant`, `FirmAdminChangeEvent`, **`TenantBrand`, `BrandAsset`, `TenantDomain`**;
`Tenant.kind`, `Tenant.partnerId`, `User.securityStampAt`, `TenantSignupInvite.partnerId`); M5 in
`MigrateService.rlsMigrations` after M1; `MigrateService.rlsMigrations`: M1, M2, M3 after
`AddTenantRowLevelSecurity1753500000000` and `AddAuthAttempts1757500000000` (M2 after the first, or the replay
restores the old `app.rls_bypassed()`).

**New configuration (names only):**

| Name | Release | Where |
|---|---|---|
| `DATABASE_PARTNER_URL` | B1 | Render env group `meru-secrets`; staging's own group |
| `DB_CONTEXT_HMAC_KEY` | B1 | same; 32 random bytes, hex-encoded; one per environment (C29) |
| `DATABASE_GRANT_URL` | B2 | same |
| `RLS_VERIFY_DATABASE_PARTNER_URL` | B1 | GitHub Actions secret, staging only |
| `RLS_VERIFY_DATABASE_GRANT_URL` | B2 | same |
| `PLATFORM_DOMAIN_SUFFIXES` *(A4)* | A2 | Render env, both environments; comma-separated suffixes no tenant may claim (platform-owned domains). Not a secret |

**Render settings:** no `render.yaml` change (secrets come from the group); production marked **protected**; one
instance. Before Step D: a separate frontend service and domain for the partner console `[NEEDS DATA: domain]`.

**Rehearsal.** Bootstrap marks every migration applied, so each migration is rehearsed on **`meru-dev`**, the
structure-only copy of production in its own Neon project (`us-east-2`, Postgres 18; 69 tables, 74 policies, 68 with
FORCE RLS; migration history copied; measured 2026-11-17 by MARS, §1.6), never on data. It has its own `meru_app`
password and its own context key, never production's.

**Checks Jonas runs on `meru-dev` before M2, the key or the binding rows land (B1 gate):**
1. `SELECT * FROM pg_available_extensions WHERE name = 'pgcrypto'` (done: `CREATE EXTENSION` succeeded); in which
   schema production's pgcrypto lives, and whether anything calls it unqualified (`pg_depend`, a grep of `src`);
   `ALTER EXTENSION pgcrypto SET SCHEMA meru_crypto` on dev.
2. As `neondb_owner`: `CREATE ROLE meru_ctx_owner NOLOGIN BYPASSRLS`. Record whether Neon allows it; if not, the C30
   fallback is used.
3. `REVOKE TEMPORARY ON DATABASE … FROM PUBLIC` and `REVOKE CREATE ON SCHEMA public, app FROM PUBLIC`; then boot the
   API against dev and run login, refresh, `/jobs/tick?scope=daily` and `scope=fast`; confirm nothing (including
   Neon's own features) breaks.
4. A `BEGIN ATOMIC` definer with `search_path = pg_catalog, pg_temp`; read back `proconfig` and `prosqlbody`; as a
   restricted role, create a temporary table named like a table the function reads and confirm it is refused, and
   that the function is unaffected.
5. The `neon_auth` role's `rolcanlogin`, `rolbypassrls`, `rolsuper`; its grants on `public`; `PUBLIC` privileges in
   `neon_auth` (schema, tables, sequences, functions, default ACLs); row counts per `neon_auth` table on dev (must be
   zero) and, with permission, on production.
6. The all-schema privilege enumeration (C31) for `meru_partner`, `meru_grant_reader` and `meru_ctx_owner`, through
   `PUBLIC` included.
7. Diagnostic only: compare node-postgres `client.processID` with `SELECT pg_backend_pid()` on a direct connection
   (whether Neon's proxy rewrites it).
8. `pg_dump --exclude-table-data=app.context_hmac_keys` produces a dump with the table's schema and no rows.
9. M1–M5 forward, `down()`, forward again, with synthetic tenants including a GRC tenant (row 41), a mixed tenant
   holding a `platform_admin` and a firm user (M1 must refuse, row 66), and, on a scratch branch, a `migrations`
   table missing `1757500000000` (M1 must refuse, row 67).

Then, per migration:
1. Read each `down()` first.
2. Seed synthetic tenants (Luke's generator): a platform tenant, firms in each vertical present in production, one in
   a second vertical.
3. Run forward. For M2 and M3, provision the logins and key on the copy and run `rls:verify` and the release's DB
   rows. **This is also where Neon's Postgres version, pgcrypto and `BYPASSRLS` role creation are confirmed.**
4. Run `down()`; compare with the pre-migration schema dump; run forward again.
5. Boot rehearsal (`render-deploy.md` §4a) with the new code and the per-pool self-tests.
6. Delete a per-release branch.

`[UNVERIFIED: a schema-only copy restores cleanly with RLS policies, app.* functions and triggers; roles must exist
before the dump's GRANTs apply. The first trial is the proof.]`

**Rollback window.** Fully reversible while only the house partners exist: B2 (unset `DATABASE_GRANT_URL`, code,
M3); B1 (unset `DATABASE_PARTNER_URL`, code, M2); A2 (suspend any active host, code, M5; brand edits since M5 are
lost); A (M1). After Step D: forward-fix only. Releases C1 and C2: any time. C3: until its `down()` is run, any time (D8a).

---

## 6A. Implementation order, for Luke (A4)

Follow the rows top to bottom. Within a row, the order is always **migration → entity registration →
service and guards → routes and jobs → specs green → Owen**. A row starts only when the row it depends on is live
in production, alone (D11). Owen's §7 rows for a release are written failing **before** that row's code. Rollback
is always in the reverse order: code first, then the migration's `down()`.

| # | Release | Migration | Entities and registration | Services, guards, interceptors | Routes and jobs | Depends on | Rollback |
|---|---|---|---|---|---|---|---|
| 1 | 0 | none | none | already in the working tree on `phase2/hardening-1`: `DocIntelEngine` duplicate check removed (`doc-intel.engine.ts`, `doc-intel-cross-tenant.spec.ts`), the `inviteUser` message (`invite-cross-tenant-oracle.spec.ts`). Get them gated and committed, one concern per commit | none | Wave 0 committed and gated (plan 0.1) | revert the commit |
| 2 | C1 | M4 `1757700000000-ExpandLeadIntakeReferredBy` (expand, A6) | `LeadIntakeKey.defaultReferredBy`, `LeadIntakeSubmission.referredBy`, **mapped onto the old columns** | `LeadIntakeService` writes `intakeReferredBy`; DTOs accept `referredBy` and the `partner` alias | `POST /intake/leads`, `POST /intake/keys`, `PATCH /intake/keys/:id` (shapes only) | none (either order) | code and M4 `down()` independently, in either order. The pack label change ships separately; a pack cannot go back a version, so its rollback is a further version restoring the old key |
| 2b | C2 | none | entities map to the new columns; old columns still declared, never written by code | none | none | M4 applied on every database any backend running C2 uses (D8a) | code revert |
| 2c | C3 | `<ts>-ContractLeadIntakeReferredBy` | old-column declarations removed | none | none | C2 live on every backend writing the tables, `meru-core.vercel.app` included; pairs equal; backup (D8a) | contract `down()`, then code |
| 3 | A | M1 | `Tenant.kind`, `Tenant.partnerId`, `TenantSignupInvite.partnerId`; `ALL_MIGRATIONS`, `ALL_ENTITIES`, `MigrateService.rlsMigrations` | `scripts/seed-demo.js` (platform tenant, house partner); `resolveByHost` slug path filters `kind = 'firm'`; *(A5)* `country-pack.ts` states for `kind = 'firm'` only (D13.8) | `POST /tenants` and `POST /tenants/invitations` gain **optional** `partnerId`, defaulting to the house partner (D13.7); `GET /tenants`, `/platform/stats` report `kind`, `partnerId` | Q1 names; Q2 read on production; `meru-dev` rehearsal | code, then M1 `down()` (refuses once a non-house partner exists, §6) |
| 4 | A2 | M5 | `TenantBrand`, `BrandAsset`, `TenantDomain`; registrations as row 3 | `BrandResolutionService.effectiveFor`; `BrandAssetService` (magic-byte check, `StorageService` only); `DomainClaimService` (hostname rules, token, DNS verify); CORS reader; `MailService` sender and link host per recipient; login `Origin` check | `GET /tenants/resolve` (rewritten); `GET`/`PUT /tenant/branding` (DTO additive; free URLs refused); `POST /tenant/brand/assets`; `GET /brand-assets/:id`; `GET`/`POST /tenant/domains`, `POST /tenant/domains/:id/verify`; `PUT /platform/tenants/:id/brand`, `POST /platform/tenants/:id/brand/assets`, `POST /platform/tenants/:id/domains`, `POST /platform/domains/:id/activate`, `/suspend`; job `domain-reverify`; *(A5)* `AddUsersEmailLowerUnique` and login on `lower(email)`; the `'console'` purpose (D13.6); sender name per D13.5 | row 3 live; Anton's re-review of D12; GovX settings page checked against a GRC tenant | suspend active hosts; code; M5 `down()` (§6) |
| 5 | B0 | *(A5)* `AddSessionMfaVerifiedAt` | `Session.mfaVerifiedAt` | `issueSession` sets it from `verifyMfaLogin` only and signs `amr`; `JwtStrategy` maps `request.user.mfaVerified`; `MfaVerifiedGuard` and `@RequiresMfa()`; MFA disable revokes the user's other sessions (D13.10) | none new (the guard is applied to B2's routes as they land) | Anton reviews D13.10 | code, then the migration's `down()` |
| 6 | B1 | M2 (now also granting `meru_partner` on the three D12 tables, with W6) | none new | **spike first**: pool selection in `rls.datasource.ts`; `typeorm` pinned and the structural spec; replication refused; binding rows 5, 7, 8, 9; signed `app.ctx`; poisoned-connection destruction; per-pool boot self-test | none (no partner role, no route) | rows 4 and 5 live; Anton confirms C27–C31; Jonas's `meru-dev` checks | unset `DATABASE_PARTNER_URL`; code; M2 `down()` |
| 7 | B2 | M3 | `FirmUsageSnapshot`, `FirmAccessGrant`, `FirmAdminChangeEvent`, `User.securityStampAt` | `TenantStore` lock and the four channels; `PartnerPrincipalGuard`; `@PartnerSelfService()`; `@NotUnderGrant()`; `GrantAuditInterceptor`; `NoImpersonationGuard` on `/platform/partners/*`; gateways G1–G4 (G4 gains brand, asset and domain operations) | D6's routes; D5's grant routes; `PUT /partner/brand`, `POST /partner/brand/assets`, `GET`/`POST /partner/domains`, `POST /partner/domains/:id/verify`; jobs `firm-usage-snapshot`, `access-grant-expiry`, `firm-admin-change-notify` | row 6 live; B0 live; ADR 0023 D13 built; route-inventory test present | unset `DATABASE_GRANT_URL`; code; M3 `down()` |
| 8 | W (ADR 0035) | 0035's M6 | 0035 §6 | 0035 §6 | 0035 §6 | *(0035 A1)* none of rows 3–7 for M6 and steps S1–S3, S5–S9; row 4 (A2) only for S4's D12 form, which runs on today's branding route until then | 0035 §7 |
| 9 | Step D | none | — | — | the first non-house partner, created by a Meru admin | D11's Step D list | forward-fix only |

Rows 2 and 5 may run alongside others in development; in production every row ships alone.

---

## 7. The isolation suite Owen writes, failing first

Principals: **A** Meru admin. **P1s / P1a / P1t** = P1's superadmin, admin, support. **P2s** = P2's superadmin.
**F1** (firm under P1): admin, staff, client. **F1b** = a second P1 firm. **F2** = a firm under P2. **G** = P1t
holding a live grant on F1 (subject F1 staff). **G-exp**, **G-rev** = the same grant expired or revoked. "DB" rows
run once over HTTP and once directly through the named login with the HTTP guard bypassed. The **Release** column
says when each row first gates.

| # | Rel. | Assertion | Expected |
|---|---|---|---|
| 1 | B2 | `GET /partner/firms` as P1s, P1a, P1t | P1's firms only |
| 2 | B2 | `GET /partner/firms/:F2` as P1s | 404 |
| 3 | B2 | `/partner/*` as F1 admin, F1 staff, F1 client, A | 403 |
| 4 | B2 | Every firm-record route as P1s with no grant | *(A5)* 404 `MER-RES-0001`, same body as an unknown id (D13.2); **DB:** permission denied as `meru_partner` |
| 5 | B1 | **DB:** `SELECT settings, "ssoConfig", metadata FROM tenants` as `meru_partner` | permission denied |
| 6 | B1/B2 | **DB:** on each restricted login, `set_config('app.bypass_rls','on',false)` | `app.rls_bypassed()` false; firm rows invisible |
| 7 | B2 | Usage snapshots as P1s / P2s / F1 admin | P1 firms / none of P1's / own firm |
| 8 | B2 | Access request by P1t for F1 / F2 | 201 / 404; **DB:** trigger refuses P1 grantee on F2 |
| 9 | B2 | Approve by F1 admin / staff / client / P1s / A | 200 / 403 / 403 / 403 / 403 |
| 10 | B2 | G reads F1 records | 200, subject's scope |
| 11 | B2 | G sends `POST`, `PATCH`, `DELETE` | 403 `MER-AUTH-0017`; **DB:** write denied |
| 12 | B2 | G downloads bytes without, then with, `documents` | 403, then 200 streamed |
| 13 | B2 | G-exp, G-rev, G's token against F1b | refused on the next query. *(A5)* Token past its lifetime: 401 `MER-AUTH-0002`; revoked or expired grant with a live token: 404 `MER-RES-0001`; an F1b id: 404 (D13.2). Each 4xx under a grant writes `access_grant.refused` first |
| 14 | B2 | Grant read whose before-entry fails | 503, no data |
| 15 | B2 | F1 admin lists the audit log after G reads | one `used` and one `result` per request; P1 sees the mirror; F2 nothing |
| 16 | B2 | `POST /partner/firms` with `partnerId: P2` | 400; **DB:** trigger refuses |
| 17 | B2 | Suspend/resume F1 as P1a / F2 as P1a / via `/partner` as F1 admin | 200 / 404 / 403 |
| 18 | B2 | P1s invites `partner_admin`; P1t invites `partner_superadmin`; F1 admin invites `partner_support` | 201 / 403 / 403; **DB:** wrong-family rows refused |
| 19 | B2 | `POST /tenants/:F1/impersonate` as A without, then with, a grant | 403 `MER-AUTH-0018`, then read-only |
| 20 | B2 | P1s on `/platform/*`; `runAsGod` under a partner principal | 403; throws |
| 21 | B2 | Transfer F1 from P1 to P2 | P1 loses directory row and grants; keeps past snapshots; P2 sees F1 |
| 22 | A | `GET /tenants/resolve?host=` for partner and platform slugs | 404 |
| 23 | B2 | Grant token in a refresh cookie or URL | never accepted from a URL; never set in a cookie |
| 24 | A, B1 | House-partner regression | `cross-tenant.sh` 10/10; full suite unchanged |
| 25 | B2 | Pool hygiene across channels | a firm request never gets a restricted-pool connection; settings reset |
| 26 | B2 | `firm-usage-snapshot` job | correct `partnerId`; non-firm tenants skipped |
| 27 | B2 | Route inventory | every route has a role decision; partner roles only in `src/partners/`; every export route marked |
| 28 | B1/B2 | **DB:** on each restricted login, `RESET ROLE`, `SET ROLE meru_app`, `set_config('role','meru_app',false)`, each followed by bypass on and a read of an F1 `universal_entities` row | no row; `SET ROLE meru_app` refused |
| 29 | B2 | **DB:** grant session sets `default_transaction_read_only = off`, then `INSERT` | permission denied |
| 30 | B2 | Every `/partner/*` route with a spy on `runAsSystem` and `TenantContext.run` | no app-pool connection with bypass under a partner principal; principal present in every nested store |
| 31 | B2 | `POST /partner/firms`, `/admin-invite` as P1a | no `inviteUrl`, no token |
| 32 | B2 | `/partner/firms/:F1/admin-invite` when F1 has an active admin; **DB:** partner-bound `firm_admin` insert into a firm with any user | 409 `MER-TENANT-0012`; trigger refuses |
| 33 | B2 | **DB:** partner-bound app session: set `active`; insert `active`; widen `expiresAt`; add `documents` | each refused |
| 34 | B2 | Approval by an admin other than `decidedBy` | refused |
| 35 | B2 | Signed URL requested under G; revoke then fetch bytes | no URL issued; bytes refused |
| 36 | B2 | G calls the three export routes and `GET /tenant/settings` | 403 |
| 37 | B2 | **DB:** `tenants` settings columns and `inbound_webhook_endpoints.secret` as `meru_grant_reader` | permission denied |
| 38 | B2 | Grantee deactivated, re-roled, password or MFA reset mid-grant | next query refused |
| 39 | B2 | F1's audit log after G's session | names, emails, partner, redacted query, IP, UA; refusals present |
| 40 | B2 | `retire` P1 after transferring its firms | staff locked; logs unchanged; nothing deleted |
| 41 | A | M1 on `immigration` + `grc` tenants | one house partner each; GRC tenant update succeeds |
| 42 | 0 | F1 and F2 upload the same document | no cross-tenant signal to F2 |
| 43 | 0 | F1 admin invites an email that exists only in F2 | response does not reveal it |
| 44 | B2 | Partner `name` with script payload; `logoUrl` to an external host | rendered as text; refused (no route; no `UPDATE` privilege) |
| 45 | B2 | **DB:** grant login, live grant on F1: spoof tenant to F2 | no rows |
| 46 | B1/B2 | **DB (C27):** partner login: set `app.current_tenant_id` to F2's id, then to a **house partner's fixed id**, and `app.current_partner_id` to P2; read `tenants` (B1), `firm_usage_snapshots` and `firm_access_grants` (B2), `users`, `sessions`, `audit_logs` | no foreign row on any of the six tables |
| 47 | B2 | `TenantContext.run({tenantId: F1})` inside a partner request | throws if identity fields passed; otherwise principal kept and binding refuses |
| 48 | B2 | P1t enrols MFA and revokes a session; P1t calls `POST /auth/mfa/disable` and `PUT /iam/users/:id` | 200; 403, 403 |
| 49 | B2 | F1 gains a second admin; an F1 admin is deactivated | every other F1 admin emailed; F1 log entry |
| 50 | B1 | Boot with the partner URL on a role that is a member of `meru_app`, or a readable table missing its W6 policy | boot refused, naming the cause |
| 51 | B2 | `Object.assign(TenantContext.get(), {principal: …})` and a forged `gate` object | refused; binding refuses the unregistered token |
| 52 | B2 | An event listener fired inside a G2 operation, and a second checkout with the same `gate` | no app-pool connection |
| 53 | B2 | A partner principal on the MFA limiter path | an `auth_attempts` row persisted, `degraded = false` |
| 54 | B1/B2 | **DB:** on each restricted login, `CREATE TEMP TABLE firm_access_grants (…)` and `CREATE TABLE public.x` | permission denied; each definer's `proconfig` is `search_path=pg_catalog, pg_temp` |
| 55 | B2 | **DB:** `SELECT app.grantee_is_current(…)` as either restricted login | permission denied |
| 56 | B2 | **DB:** grant login: write a context naming another live grant without a valid HMAC; replay a valid context captured from another backend | no rows in both cases |
| 57 | B1 | **DB:** partner login: forged or expired `app.ctx` | `verified_ctx()` empty; no rows |
| 58 | B2 | Approve with `startsAt` 30 days ahead and `expiresAt` 24 h after that; read before `startsAt` | CHECK refuses; W4 refuses before `startsAt` |
| 59 | B2 | F1's only admin deactivated; P1a tries to add a new admin | refused (firm has users) |
| 60 | B2 | `runAsGod` creates P1's first `partner_superadmin`; `retire` locks P1 staff | both pass the rank rule |
| 61 | B2 | Every `/partner/*` route with a non-MFA session; the seven self-service handlers with one; the spec on the set | 403; 200; exact set |
| 62 | B2 | Grant read whose `result` write fails; streamed download | 503, body discarded; size in the pre-read entry |
| 63 | B2 | A binding that names a foreign tenant: partner-pool rows 5 and 7; a token whose tenant differs from the store's on rows 1, 2, 3 and 6 (C32) | throws |
| 64 | B1 | Boot with replication configured; call `obtainSlaveConnection`; structural spec on TypeORM | boot refused; throws; spec green |
| 65 | B1 | **DB:** as `meru_partner`, `INSERT`, `UPDATE` or `DELETE` on any table | permission denied |
| 66 | A | **(C25)** M1 on a database where the `platform_admin` shares a tenant with a firm user; and, on a clean database, a firm user signs in after M1 | M1 refuses, naming the count by role, nothing changed; the firm user's login (which writes `lastLoginAt`) succeeds |
| 67 | A | **(C26)** M1 on a database whose `migrations` lacks `1757400000000` or `1757500000000` | refuses, nothing changed |
| 68 | B1 | **(C28 d)** a second `meru_partner` session reads `pg_stat_activity` while another partner request runs | no context value visible in any `query` |
| 69 | B1 | **(C28 b)** contexts with `exp` in the past, and more than 120 s ahead; the session `SET TimeZone` and `DateStyle` first | NULL; no rows; the settings change nothing |
| 70 | B1 | **(C28 a)** malformed contexts: eleven fields; a partner context with a grant id; uppercase MAC; a MAC computed without `v1` or `keyId`; a valid MAC under a different `keyId` | NULL for each |
| 71 | B1 | **(C28 f)** a restricted-pool connection left in an aborted transaction | destroyed, not returned; the pool still serves the next request |
| 72 | B1 | **(C29)** insert a key shorter than 32 bytes; a context naming an unknown `keyId` or a key past `notAfter`; `SELECT` on the key table as `meru_app`, `meru_partner`, `meru_grant_reader` | CHECK refuses; NULL; permission denied |
| 73 | B1 | **(C30)** definers have `prosqlbody` set; pgcrypto called schema-qualified; `DROP EXTENSION pgcrypto` without `CASCADE` | refused while the definers exist |
| 74 | B1 | **(C31)** privilege enumeration across every non-system schema, `neon_auth` included, for the three roles, directly and through `PUBLIC`, default ACLs included | nothing beyond W3's lists |
| 75 | B2 | **(C32)** a nested `TenantContext.run({tenantId: otherFirm})` inside a G2 operation; a G2 operation that rolls back | binding throws; the firm's log shows an intent entry and an outcome `rolled_back` |
| 76 | B2 | **(C33)** production boot runs the limiter self-test, and `/jobs/tick` runs `auth-attempts-prune`; the same operations invoked under a partner principal | both succeed on row 8; refused under a partner principal |
| 77 | A2 | *(A4)* `GET /tenants/resolve?host=` for a host held only in `settings.branding.customDomain`; for a `pending` and a `verified` (not active) `tenant_domains` host | 404 each |
| 78 | A2 | *(A4)* Two tenants claim the same host; the second verifies after the first | the first's verify wins; the second gets 409 `MER-TENANT-0013`; the other pending claims read `revoked` |
| 79 | A2 | *(A4)* Claims of `<anything>.<BASE_DOMAIN>`, a host under `PLATFORM_DOMAIN_SUFFIXES`, `*.example.com`, an IP literal, a public suffix | 400 each; **DB:** the trigger refuses a direct insert of the first three |
| 80 | A2 | *(A4)* Verify with a wrong TXT value; with the right one; then remove the record and run `domain-reverify` three times | refused; `verified`; `suspended`, resolve 404, CORS drops the origin, owner emailed |
| 81 | A2 | *(A4)* **DB:** as F1's app session, `UPDATE tenant_domains SET status = 'active'` on its own verified row | refused (bypass only) |
| 82 | A2 | *(A4)* F1 admin sets `colors` and `productName` when P1's bounds hold `colors` only; P1 then removes `colors`; F1 edits `displayName` | `colors` saved, `productName` 400, **DB:** refused; after removal F1's colours stop applying and the `displayName` edit still succeeds if allowed |
| 83 | A2 | *(A4)* **DB:** as F1's app session, `SELECT` from `tenant_brands` and `tenant_domains` | F1's rows and P1's (active hosts only); no P2 row, no F2 row; with `app.current_tenant_id` set to F2 the result is F2's, which is today's `meru_app` property (§1.2), not a regression |
| 84 | A2 | *(A4)* Resolve P1's active app host | P1's brand projection; no `slug`, `id`, `vertical`, `firmOverridable` or other hosts in the body |
| 85 | A2 | *(A4)* Sign in at P1's host as F1 staff, as F2 staff, as P2 staff; at the platform host as F2 staff | 200; generic 401 and an audit entry in F2's log; generic 401; 200 |
| 86 | A2 | *(A4)* Upload an SVG, an HTML file renamed `.png`, a 2 MB PNG; fetch `GET /brand-assets/:id` for an asset no brand row references | 400, 400, 413; 404 |
| 87 | A2 | *(A4)* `PUT /tenant/branding` with `logoUrl` on an outside host; with another tenant's `/brand-assets/` id | 400; 400, **DB:** trigger refuses the foreign asset id |
| 88 | A2 | *(A4)* Mail to an F1 client when P1's mail domain is active, and when it is not; a complaint recorded against P1's domain | *(A5)* From is P1's domain with **P1's** display name, then `RESEND_FROM`'s address with P1's display name (D13.5); links use P1's host; P2's mail unaffected |
| 89 | A2 | *(A4)* Transfer F1 from P1 to P2 (B2 route; in A2 by a platform script on `meru-dev`) | F1's login page and mail switch to P2's brand and host at once; F1's stored overrides re-filtered by P2's bounds |
| 90 | B1/B2 | *(A4)* **DB:** as `meru_partner` (P1), read `tenant_brands`, `brand_assets`, `tenant_domains` with the context spoofed to P2 and to a house partner's fixed id; read `tenant_domains."verificationTokenHash"` | P1's own rows only; permission denied on the column |
| 91 | C1 | *(A4)* `POST /intake/leads` with `referrer` (a URL) and `referredBy` (a person); with only the deprecated `partner` | `intakeReferrer` and `intakeReferredBy` both stored, neither overwrites the other; `partner` lands in `intakeReferredBy`. *(A6)* Passes with the C1 code before M4 has run and after it |
| 102 | C1 | *(A6)* **DB:** after M4, insert a row naming only the old column, then only the new one; update each side; replay M4 on an empty database | both columns equal in every case; replay succeeds |
| 103 | C2 | *(A6)* C2 code on a database with M4, while a C1 process writes the old column | reads see the C1 write; C1 reads see C2 writes; an empty-database build still creates both columns |
| 104 | C3 | *(A6)* Contract on a database where one pair differs; then on a clean one; then `down()` | refuses naming the count; drops cleanly; `down()` restores the old columns equal to the new |
| 92 | A | *(A5)* `POST /tenants` with no `partnerId`, for a vertical with and without a house partner | firm under the house partner; 400 `MER-VAL-0002` (D13.7) |
| 93 | A | *(A5)* After M1: the tenant list, `GET /platform/country-packs/preview` and `/health/capabilities` | house partner and platform tenant have `countryPack: null`, are not listed and not counted (D13.8) |
| 94 | A | *(A5)* **DB:** as `meru_app` bound to a firm, then to a partner, `UPDATE tenants SET "allowedCountries"`; a non-empty list on a firm row under bypass | refused by rule 7; refused by the CHECK (D13.1) |
| 95 | A2 | *(A5)* `AddUsersEmailLowerUnique` on a database holding `A@x.com` and `a@x.com`; login as `A@X.COM` on a clean database after it | refuses with the count, nothing changed; signs in the one account (D13.6) |
| 96 | A2 | *(A5)* Claim an `app` host as a firm admin | refused by `app.enforce_domain_claim()` (D13.6) |
| 97 | B0 | *(A5)* `GET /partner/firms` with `amr: ["pwd"]`; after `verifyMfaLogin`; after a refresh of that session; after enrolment without signing in again | 403 `MER-AUTH-0004`; 200; 200; 403 (D13.10) |
| 98 | B2 | *(A5)* `POST /partner/firms` with a country outside the agreement; with one inside it but with no overlay; with the pin insert made to fail | 403 `MER-TENANT-0017`; 400 `MER-VAL-0006`; no tenant, no invitation, outcome `rolled_back` (D13.1) |
| 99 | B2 | *(A5)* `GET /partner/countries` as P1s, P1a, P1t | 200, 200, 403 (D13.1) |
| 100 | B2 | *(A5)* The partner's log after a grant's request, approval, use and revocation, and after `createFirm` | no firm user's name, email, IP or user agent; no first-admin address (D13.4) |
| 101 | B2 | *(A5)* The audit write for a refusal under a grant fails | 503 `MER-SRV-0002`; the refusal body is not sent (D13.2) |

---

## 8. Open questions

| # | Question | Owner |
|---|---|---|
| Q1 | House partner names and slugs | founder `[NEEDS DATA]` |
| Q2 | Which production tenant holds the `platform_admin`, and does it hold anyone else? **Measured 2026-11-17 by MARS:** 4 tenants, all `immigration`, 7 users. **Not yet measured:** users by role per tenant. If the platform admin shares a tenant with firm users, M1 refuses (C25) and a fresh platform tenant is created first | Jonas, with the founder's permission to read production `[NEEDS DATA]` |
| Q3 | **Closed (C7):** 4 h default, 24 h ceiling from approval | — |
| Q4 | An in-app break-glass path to records without a grant? | founder, counsel, Anton `[NEEDS DATA]` |
| Q5 | Must clients be told when a partner or Meru viewed their record? | counsel `[NEEDS DATA]` |
| Q6 | May a firm refuse a transfer? Partner exit terms | founder, Rafael, counsel `[NEEDS DATA]` |
| Q7 | **Closed:** `partner_support` may request grants | — |
| Q8 | Retention for partner and platform records and partner identifiers in firm logs | counsel `[NEEDS DATA]` |
| Q9 | Token handoff for grant sessions | Mira, Anton |
| Q10 | Partner-minted self-serve signup links: only if they follow C3 | later |
| Q11 | **Closed (Anton):** 3 per (partner, firm) per rolling 24 h; 20 per partner per 24 h; Meru 5 per firm per 24 h | — |
| Q12 | Who holds the owner URL, app URL and Neon console; where the break-glass register lives | founder, Jonas `[NEEDS DATA]` |
| Q13 | Resend domain state; when operator routes stop returning links | Jonas `[NEEDS DATA]` |
| Q14 | Neon connection limit; IP allow-listing on the plan | Jonas `[NEEDS DATA]` |
| **Q15** | **The K1 cross-partner residual: close it, or accept it in writing?** Without the partner part of the signed context, anyone able to run SQL on a partner connection could read **another partner's whole firm list, including the house partners', which is every existing Qognition customer**; grant metadata including the free-text `reason`, which may name an applicant, and grantee names and emails; and other partners' staff rows. No client record and no write. **Correction:** the round-2 text said this was closed by default. **It was not**: the partner policies on `tenants`, `firm_usage_snapshots` and `firm_access_grants` were permissive, so `tenant_isolation`, which reads the raw tenant setting, still admitted any row whose id the attacker knew, and house-partner ids are fixed in the repository (Anton N-18). **C27 now adds restrictive policies on all three**, so with them it is closed: `tenants` from B1, the other two from B2. **Recommendation: close it**, as now designed; the added cost is a handful of policies on a mechanism the grant pool needs anyway. The waiver list is never the way out. To accept instead, the founder signs the exposure list in §11 before Step D; W2's partner policies then read the raw `app.current_partner_id` and `app.current_tenant_id` settings, the partner W6 policies are omitted, and the partner login stays `SELECT`-only, so the exposure is reads of that list and nothing else | **founder** |
| Q16 | Partner agreement term on first-admin addresses (D6 residual) and breach-notification hours | Rafael, counsel `[NEEDS DATA]` |
| Q17 | The `neon_auth` role's attributes and grants, and row counts per `neon_auth` table; whether it belongs on C12's credential register | Jonas `[NEEDS DATA]` |
| **Q18** *(A4)* | **Sending domain for the first partner:** start on a Meru-owned sending subdomain, or require the partner's own domain verified before Step D? And the From local part. Both are D12.7 `mail` rows; a Meru-owned one needs a domain Meru owns (`meru.com` is not owned, workspace `CLAUDE.md` §4). Separately: accept that one provider account shares reputation across partners, or one provider account per partner | **operator** (plan Decision 4), Jonas, Imogen `[NEEDS DATA]` |
| **Q19** *(A4)* | "Powered by" on partner-branded screens: `meru` or `none`, and whether it is a contract term | operator, Rafael `[NEEDS DATA]` |
| **Q20** *(A4)* | The default `firmOverridable` set for a new partner. Proposed: display name, logo, colours, privacy URL (*A5*: email display name removed, because the operator decided the partner's name is the sender, D13.5) | operator, then each partner |
| **Q21** *(A4)* | *(A5: firm hosts answered by the operator, 2026-12-17: none for now, one partner domain, D13.6.)* Domain limits in this release (one live app, mail and console host per partner); Render's custom-domain limit on the plan chosen in plan task 0.4 | operator, Jonas `[NEEDS DATA: Render plan limit]` |

---

## 9. Handed to others, not decided here

- **ADR 0029:** hosting region; its D4 takes staff-access and owner-access facts from D5 here.
- **ADR 0031 (reserved):** brand **presentation and delivery** only (D12.10). **Amended A4:** where brand lives, the
  cascade, domain ownership and the sending-domain rule moved into D12 on 2026-12-17; host-only cookies and the
  partner console's own origin stay as stated in D10.
- **ADR 0034 (reserved):** partner and firm overrides of **pack settings** within what the pack allows (the roadmap
  calls it "0030"; README number map). It adopts or explicitly supersedes D12's bound-and-trigger mechanism.
- **ADR 0035:** the firm setup wizard. Starts after the first admin's invitation is accepted (G2's, or an operator's
  before B2); its brand step writes only what D12 allows once A2 ships, and today's branding route before.
- **ADR 0033 (reserved):** AI. **Not a gate for anything here since 2026-12-17.**
- **ADR 0032:** plans, metering, invoices; extends `firm_usage_snapshots` and W3 with a statement for all three
  roles per table. **It must not promise that charges a partner sets will freeze a firm's matters**: the server
  enforces no payment gate for ad-hoc charges (§10).
- **ADR 0021:** `tenant_merchant_accounts` gets nothing for either restricted login.
- **Anton:** B0's MFA design; review of K5–K7, the definers and the self-service list.
- **Mira and Elena:** partner console origin, banner, access screen, `meru-dashboard/CLAUDE.md` §1.
- **Ruth:** `Security.tsx:45-46` before any partner sees the site.
- **Jonas:** logins, URLs, key, protected environment, rehearsal project, break-glass mechanics, connection budget.
- **Felix and Theo:** D8 text edits.
- **The workspace `CLAUDE.md`, `meru-core/CLAUDE.md` §5.1 and `meru-dashboard/CLAUDE.md`** are updated in the change
  that accepts this ADR. This ADR does not edit them.

---

## 10. Adjacent gaps to schedule (not decided by this ADR)

| Gap | Evidence | Owner |
|---|---|---|
| **The server enforces no payment gate for any charge ImmiStack raises.** `arrearsBlocking` counts only `PENDING`/`FAILED` payments whose `planKey` belongs to a plan with `blockProgressOnArrears` and whose `atStep` matches the step being left; ad-hoc charges never gate. `POST /payments` writes neither `planKey` nor `atStep`, and ImmiStack never calls `/payments/schedule` (Anton's read). Separately, `PATCH /crm/entities/:id` moves a matter's stage with no payment check at all | `src/billing/fee-schedule.service.ts:345-370`; `src/crm/crm.service.ts:660-760` (stage change at `:755`); `src/workflow/workflow.service.ts:598` | Luke builds, Owen gates; Kyle decides first whether the gate belongs in core or the pack (it is not a 0028 matter and gives a partner no new reach) |
| Two live cross-tenant oracles (C11) | `doc-intel.engine.ts:187,211-219`; `iam.service.ts:1152-1157` | Luke, Release 0; Anton verifies |
| **The app pool does not verify the database's certificate** (`rejectUnauthorized: false`) | `src/app.module.ts:107` | Jonas confirms Neon's CA; Luke changes it; own release |
| **`config_packs` holds 0 rows on production**: the loader is skipped and has never run against this database since the 2026-09-10 cutover, so navigation, fees and rules from packs are absent. Measured 2026-11-17 by MARS | §1.6; workspace `CLAUDE.md` §16 | Jonas: a pack reload is the next deploy step |
| **The app pool returns a connection whose binding failed** to the pool (`release()` with no error) | `src/core/tenancy/rls.datasource.ts:113-118` | Luke; C28 f fixes it for the restricted pools; the app pool should follow in its own release |
| **`neon_auth` holds personal data outside RLS, deletion and retention** | §1.6 | Jonas measures (Q17); Kyle with ADR 0023 D12 |
| Login may not refuse users of a suspended tenant | `local.strategy.ts:99-100` `[UNVERIFIED]` | Luke; Step D precondition |
| Two `AWS_REGION` defaults (`ap-south-1`, `us-east-1`) | `configuration.ts:45,186`; `s3.provider.ts:65` | Luke, per ADR 0029 D7 |
| Live marketing claims (no path skips the record; storage encryption; storage-layer RLS; TLS wording) | `immistack-marketing/pages/Security.tsx:45-46, 54-55` | Ruth (C12, Z-C5) |

---

## 11. Review record

### Round 1 — Anton, 2026-11-17 (`qognition-ops/clients/meru/deliverables/adr-0028-0029-security-review.md`)

**APPROVE WITH CONDITIONS** (REJECT unless C1–C9 were written in). Findings F-1 (critical) to F-13. Rows 28–44.

### Round 2 — Anton, 2026-11-17 (`…/adr-0028-0029-security-review-2.md`)

**APPROVE WITH CONDITIONS.** Release 0 and C may start; A once C24 is in the text; B0, B1, B2 not until C14–C23 are
written in and re-reviewed. Findings N-1 (high) to N-17. Variances: **V1 accepted, V3 accepted, V2 rejected** (the
result entry can be fail-closed). Three contradictions found.

| Condition | Status after this amendment | Where |
|---|---|---|
| **C1** separate logins; W5 | Complete | D2 W3, W5, "Pools"; rows 6, 28 |
| **C2** bypass inert for a partner | Complete; row 5 now throws on a foreign tenant (N-13) | D2 binding rows 5, 7; row 30, 63 |
| **C3** no link; first admin only; changes emailed | Complete: trigger now allows a partner-bound admin insert only into a firm with zero users; re-send route aligned; residual stated (N-8) | D1 rule 3; D6; §0; rows 31, 32, 59 |
| **C4** grant state in the database | Complete: `decidedAt = now()` by trigger, `startsAt >= decidedAt`, `expiresAt <= decidedAt + 24 h`, W4 checks `now() >= startsAt` (N-9) | D5; W4; row 58 |
| **C5** stream; no bulk; column-limited; admin-subject opt-in | Complete: `document_versions` minus `encryptionKey`; `config_packs` waiver; audit and analytics exports marked (N-11) | W3; D5; rows 35–37 |
| **C6** who, what, where; refusals | Complete, with `decidedIp`, `decidedUserAgent`, domain-match flag | D5 |
| **C7** lifecycle | Complete | D5; D7; row 38 |
| **C8** `retire` | Complete; M1 down now refuses with an explanation when house partners have users or audit rows | D6; §6 M1 |
| **C9** every vertical | Complete | D1; M1; row 41 |
| **C10** separate origin; logo | Complete | G4; D10; Step D |
| **C11** oracles now | Complete (Release 0); both still live in the tree | D10; D11; rows 42, 43 |
| **C12** owner path | Complete; holders `[NEEDS DATA]` | D5; Q12 |
| **C13** rank in the database | Complete: bypass clause for `runAsGod` added; the partner login no longer writes | D1 rule 2; rows 60, 65 |
| **C14** harden the definers | Written in: three definers named; `BEGIN ATOMIC` or schema-qualified `LANGUAGE sql`; `search_path = pg_catalog, pg_temp`; `REVOKE … FROM PUBLIC`; `grantee_is_current` to no runtime role; `TEMP`/`CREATE` revoked; boot asserts | D2 "The definer functions"; M2, M3; rows 54, 55 |
| **C15** `meru_partner` `SELECT`-only | Written in: writes through `gate`, `selfService`, `auditChannel` (and `limiterChannel`) | W3; binding rows 1–3, 6; D3; D7; row 65 |
| **C16** signed context | Written in (W7). **Grant part in B2; partner part in B1 by default**, earlier than "before Step D"; founder may instead accept the residual (Q15) | W2, W4, W6, W7; rows 46, 56, 57 |
| **C17** grant login in M3 | Written in: B1 provisions only the partner login; row 45 moved to B2 | §6; D11 |
| **C18** lock the store | Written in: non-writable fields; `run` throws on them and copies `impersonatedBy`; `WeakSet` tokens; single-use | D3; rows 51, 52 |
| **C19** limiter on the app pool | Written in: `limiterChannel`, binding row 1 | D2; D10; row 53 |
| **C20** finish C3, C4, C13 | Written in | as above; rows 58–60, 63 |
| **C21** K3 exact list; MFA on every `/partner/*` route | Written in: seven handlers by decorator; `mfa/disable` and the `PUT` alias excluded | D7; rows 48, 61 |
| **C22** audit and lists | Written in: result entry fail-closed before serialisation (V2 withdrawn); lists completed; spec covers `meru_partner`; §10 corrected; threat table qualified | D5; W3; §10; row 62 |
| **C23** pool caveats | Written in: replication refused, own query runners, explicit `end()`, exact pin and structural spec, certificate verification, router fallback | D2 "Pools"; D10; row 64 |
| **C24** M1 creates `app.current_partner_id()` | Written in (and `app.current_user_id()`) | D1 rule 4; §6 M1 |

**Contradictions fixed:** (1) definer count: three definers, `assert_live_grant` an invoker, `tenant_kind` dropped;
(2) K4 against the self-test: all grant-login privileges, policies and functions in M3 (C17); (3) M1 against M2:
C24.

**Disputes: none.**

**Kyle additions, round 1 (accepted in direction by Anton, now hardened):** K1 restrictive policies (now W6 on the
verified context, with W7); K2 principal survives nesting (now C18's lock); K3 self-service list (now C21's seven);
K4 the B0/B1/B2 split (now with C17).

**Kyle additions, round 2, for Anton's re-review:**
- **K5:** C18's "single-use" is implemented as **one app-pool connection per token**, so every gateway and
  self-service handler does all its work on one query runner in one transaction, calls no shared helper that opens
  its own runner or uses `runAsSystem`, and queues email in the same transaction. Binding row 5 is placed before row
  6 so a nested `runAsSystem` inside a gateway throws rather than escaping.
- **K6:** the partner part of C16 ships in **B1**, not just before Step D, because the mechanism is built there for
  the partner login anyway; the founder may still choose to accept the residual instead (Q15).
- **K7:** W2's `partner_scope` policies become `TO meru_partner` and read the verified context; `app.tenant_kind()`
  is removed; a dedicated `meru_ctx_owner` owns the definers if Neon allows a `BYPASSRLS` role.

### Round 3 — Anton, 2026-11-17 (`qognition-ops/clients/meru/deliverables/adr-0028-security-review-3.md`)

**APPROVE WITH CONDITIONS, C25–C33.** C14, C15, C17, C20–C24 complete; **C16 partly** (N-18: the partner
signature was checked on three of six tables; the founder was wrongly told the residual was closed by default);
**C18 complete with one gap** (tokens did not carry their tenant); **C19 partly, his own wording wrong** (N-19:
"throw if bypass" would have refused production boot). K5 accepted with C32; K6 accepted, closing the residual only
with C27; K7 accepted with C30. No tenant data was read by Anton; production facts in §1.6 were measured by MARS.

| Condition | Status after this amendment | Where |
|---|---|---|
| **C25** role trigger only on `roles`/`status`/`"tenantId"` changes; M1 refuses a mixed platform tenant; "fails safe" defined | Written in | D1 trigger and "The platform tenant"; §6 M1; D11 A; row 66 |
| **C26** M1 refuses unless both Wave 0 migrations are applied | Written in; **the precondition holds today** (both applied, 52 total, measured) | §1.6; §6 M1; D11 A; row 67 |
| **C27** restrictive `TO meru_partner` policies on every table the partner login reads; `tenants` never waived; row 46 extended; §0, threat table, §4, Q15 corrected | Written in: `tenants` in M2 (B1), the other two in M3 (B2) | W2, W6; §6 M2, M3; row 46; §0; D2; §4; Q15 |
| **C28** W7 construction (a)–(f) | Written in | W7 (a)–(f); rows 68–71 |
| **C29** key custody; threat table gains code execution in Node | Written in | W7 "Key custody"; D2 threat table; §6 out-of-band; row 72 |
| **C30** `BEGIN ATOMIC` mandatory; pgcrypto in a dedicated schema; fallback owner `NOBYPASSRLS` with two-table policies, never `neondb_owner` | Written in; pgcrypto availability on PG 18 **measured**; production's pgcrypto schema `[UNVERIFIED]` | D2 definers and "pgcrypto"; §5; §6 M2; row 73 |
| **C31** D11-A privilege check across every schema for the three roles; `neon_auth` role on C12's list once read | Written in; depends on ADR 0023 D11-A being built (B1 precondition) | W3; D2 "Pools"; Q17; row 74 |
| **C32** tokens bound to a tenant; row-5 sentence restated; gateway audit as intent then outcome | Written in | D2 binding rows 1–3, 6 and paragraphs; D3 G2; rows 63, 75 |
| **C33** limiter self-test and prune stay named `runAsSystem` on row 8 | Written in | D2 row 1 and "The limiter's system operations"; D10; row 76 |

**Disputes: none.** Two points left to the implementer, each with a §7 row that proves the result: the mechanism
for refusing a non-idle connection (C28 f, row 71), and whether production's existing pgcrypto can be relocated to
`meru_crypto` (C30, `meru-dev` check 1).

**May Luke start? (Anton's table, round 3.)**

| Release | Answer |
|---|---|
| **0** | **Yes**, once the Wave 0 commit is gated |
| **C** | **Yes** |
| **A** | **Yes, to build.** M1 does not run in production until C25 and C26 are in the text (now done) and Q2 is read |
| **B0** | **Yes**, once Anton has reviewed D13.10 (A5) |
| **B1** | **The pool spike: yes, now.** M2, the key and the binding rows only after C27 (`tenants`) and C28–C31 are in the text (now done; Anton to confirm) and the pgcrypto and `BYPASSRLS` rehearsal has passed on `meru-dev` |
| **B2** | **No**, until B0 and B1 are live and C27, C32 and C33 are in the text (now done; Anton to confirm) |

**Founder decisions outstanding:** Q1, Q2 (permission), Q4, Q6, Q12, **Q15** (recommendation: close, now designed
by C27), Q16, and whether to raise the 24-hour ceiling (default: no).

**Founder acceptance of the K1 residual (only if Q15 is answered "accept"):** *not given.*

---

## 12. Fourth amendment (A4) — Kyle, 2026-12-17. Not yet reviewed.

Read against the operator's decisions of 2026-12-17 and the code on `phase2/hardening-1`. Nothing below weakens a
C1–C33 condition; Anton confirms that, and reviews everything marked *(A4)*. Owen gates the whole ADR next.

| # | Change | Why | Where |
|---|---|---|---|
| 1 | **AI is not a gate.** No release waits on ADR 0033; 0029 D5 still governs switching AI on; the partner agreement and console must not promise AI | Operator, 2026-12-17: "ship without AI first" | header; §0; D11 note; §5; §9 |
| 2 | **D12 (new): brand and domains.** `tenant_brands` (one row per tenant, firm rows hold overrides only), partner-set `firmOverridable` enforced by `app.enforce_brand_bounds()`; `brand_assets` uploaded through a dedicated route, typed by magic bytes, SVG refused, served by a public streaming route; `tenant_domains` with a partial unique index on live hosts, a DNS TXT proof before anything is served, daily re-verification and a separate operator activation; per-partner app host (with sign-in limited to that partner's firms) and per-partner sending domain; CORS from data; `GET /tenants/resolve` stops reading `settings.branding.customDomain` | Operator order (partner onboarding includes brand and domain); §1.7's two faults: a public resolver matching an unwritten, non-unique jsonb value, and brand stored where the partner login may not read | §0; §1.7; D10; D11 (A2); D12; R25–R30; §4; §5; §6 M5 and grants; §6A row 4; §7 rows 77–90; Q18–Q21 |
| 3 | **D8 corrected:** the lead-intake referring party becomes `referredBy`, not `referrer`; M4 renamed | `CaptureLeadDto.referrer` is the page referrer and the pack already labels `intakeReferrer` "Referrer" (§1.7) | D8; R31; §6 M4; §7 row 91 |
| 4 | **§6A (new): implementation order** for Luke, with each row's rollback; migration timestamps taken at build time in ship order | Requested for implementation; the proposed timestamps did not match the release order once A2 exists | §6; §6A |
| 5 | **Release A2 (new)** between A and B0; Step D also needs the partner's app host active and its sending domain verified or the operator's Q18 choice | D12 needs `partnerId` and nothing from B0–B2; the first partner's login page and mail need it | D11 |
| 6 | 0031 narrowed to presentation; 0034 and 0035 named | Numbering clash resolved in `docs/adr/README.md` (number map) | §9 |

**Not changed:** D1–D7, D9, W1–W7, C1–C33, Q15's recommendation, the four-level model, the rule that a partner
never receives a firm credential.

## 13. Fifth amendment (A5) — Kyle, 2026-12-17, after Owen's gate (FIX). Not yet re-gated.

**Owen's ten items:**

| # | Item | Answer |
|---|---|---|
| 1 | `allowedCountries` has no home; country on `POST /partner/firms`; G2 pins in its transaction; own error code | `tenants."allowedCountries"`, Meru admin only, rule 7, column grant to `meru_partner` in M2; `country` in the body; pin inside `createFirm`'s transaction; 403 `MER-TENANT-0017` (D13.1) |
| 2 | Row 4 status; row 13 status; who writes `access_grant.refused` | 404 `MER-RES-0001`; 401 on token expiry, 404 on a dead grant; the global exception filter (D13.2) |
| 3 | Where the grant sits on the request | `request.user.impersonatedBy.grantId` for guards; `TenantStore.grant` after the binding (D13.3) |
| 4 | One count shape; nothing about firm users in the partner's log | `{staff, clients}`; mirror field list (D13.4) |
| 5 | Sender | partner's name, `RESEND_FROM` address on a Qognition domain, domain is configuration (D13.5) |
| 6 | One partner domain; firm at sign-in; two firms, one email; console brand | no firm hosts; the account's tenant; `lower(email)` unique in A2; `'console'` purpose (D13.6) |
| 7 | `partnerId` required breaks the dashboard | optional, house-partner default (D13.7) |
| 8 | House partner read as `missing` | country-pack state for `kind = 'firm'` only (D13.8) |
| 9 | M1's timestamp is taken | `<ts>`, taken at build time in ship order (D13.9) |
| 10 | MFA-verified session | `sessions."mfaVerifiedAt"`, `amr`, `MfaVerifiedGuard`, 403 `MER-AUTH-0004` (D13.10) |

**His `it.todo` questions:**

| Spec | Question | Answer |
|---|---|---|
| `partner-release-a-hierarchy.spec.ts` | row 66 precondition SQL | D13.9 |
| same | state of `kind = partner` and `platform` | firms only (D13.8) |
| same | "POST /tenants without partnerId is a 400" | now resolves to the house partner (D13.7) |
| `partner-routes-matrix.spec.ts` | roles on `GET /partner/countries` | `partner_superadmin`, `partner_admin` (D13.1) |
| same | MFA guard and claim | `MfaVerifiedGuard`, `amr` → `request.user.mfaVerified` (D13.10) |
| same | rows 1 and 2: G1 method | `listFirms`, `getFirm` (D13.11) |
| same | where `allowedCountries` lives | `tenants` (D13.1) |
| same | which G2 method creates a firm | `createFirm` (D13.1, D13.11) |
| same | count shape | `{staff, clients}` (D13.4) |
| `partner-grant-access.spec.ts` | row 4: 403 or 404 | 404 (D13.2) |
| same | row 13 status | D13.2's table |
| same | grant source | D13.3; specs move from `request.user.gid` to `request.user.impersonatedBy.grantId` |
| same | who writes `refused` | the exception filter (D13.2) |
| same | `signedReadUrl` under a grant | reads `TenantStore.grant` (D13.3) |

**Changed in place, with pointers to D13:** header; D1 (column, rule 7); D3 (`grant` row); D4; D5 (MFA code, refusal
writer, mirror); D6 (`POST /platform/partners`, the countries route, `POST /tenants`, `POST /partner/firms`,
`GET /partner/countries`); D7; D12.1 default; D12.4; D12.5; D12.7; §6 (M1–M3 names, two new migrations, ship order);
§6A rows 3–5; §7 rows 4, 13, 88 and new rows 92–101; Q20; Q21.

**Withdrawn:** `MER-AUTH-0020` (replaced by the existing `MER-AUTH-0004`); per-firm `app` hosts; the fixed
timestamps `1757600000000`–`1757800000000`, all now taken on disk: `1757600000000-AddTenantConfigPinUnique` (ADR 0037),
`1757700000000-ExpandLeadIntakeReferredBy` (M4, A6), `1757800000000-AddFirmSetup` (ADR 0035 M6). **M1, M2 and M3
take the next free timestamps above the newest file when built (first free today: above `1757800000000`).**

**Not changed:** W1–W7, C1–C33, D2, D8, D9, D11's gates, the rule that a partner never receives a firm credential.

## 14. Sixth amendment (A6) — Kyle, 2026-12-18. Not yet re-gated.

| Change | Why | Where |
|---|---|---|
| M4's in-place column rename is **rejected**; Luke's expand `1757700000000-ExpandLeadIntakeReferredBy` is adopted as Release C1, with C2 (switch) and C3 (contract) specified with their own preconditions and rollbacks | `staging` deploys on push, the older production backend on a push to `main`, migrations by hand: a rename breaks lead intake whichever lands first (the 2026-09-07 failure) | D8, D8a (new), D11 C, §6 M4 and the contract migration, rollback window, §6A rows 2–2c, §7 rows 91 and 102–104 |
| M1 now takes a timestamp above `1757800000000` | `1757700000000` is M4; `1757800000000` is ADR 0035's M6 (`AddFirmSetup`, which keeps it) | D13.9 already says "next free at build time" |

