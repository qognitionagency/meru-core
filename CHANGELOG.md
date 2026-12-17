# Changelog

All notable changes to `meru-core`, in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form.

Seeded on 2026-12-17 from `git log` in this repo. There are **no version tags** (`git tag` is empty),
so entries are grouped by date, not by version number, and none is invented. Hashes are short commit
ids; `git show <hash>` gives the detail. Only the summary of 2026-11-17 onward is itemised; earlier
history is grouped by day and is in `git log`.

Releases reach production by hand (branch `staging` -> `main`, then a manual Render deploy;
`docs/runbooks/environments.md`). A commit being on `main` does not mean it is what production runs:
`[UNVERIFIED: which commit production runs; the runbook records both environments at 1630214 on
2026-11-17.]`

## [Unreleased]

> **Update, 2026-12-17 (later the same day): the tree described below is now committed.** `phase2/hardening-1`
> is at `ba5225d`, which is `b7af28a` plus 4 commits (listed under "Gate, pin and cancel round" below). The
> request that asked for this update says `staging` is at the same commit. [UNVERIFIED: there is no local
> staging ref in this clone and I did not fetch, so I did not read it.] The paragraph that follows was
> written before the commit and is kept as the record of what was counted then: "uncommitted" and "126
> changed paths" are **no longer true**. `git status --short` in this clone printed nothing at the time of
> this edit. Whether production runs any of it is not known from here
> ([UNVERIFIED]; production was not touched).
>
> **Test and build, reported by the coordinator, not run by me:** `npm test` **214 suites / 2,382 tests
> passing**, `npm run build` and `npm run check:cjs` exit 0 (re-run, do not quote). **Dev's route count was
> 296 paths / 351 operations before this push; the count after it is [NEEDS DATA: re-measure
> GET /api-json on dev once the deploy is live].** Do not quote a new figure until then.
>
> **Later still, 2026-12-17 (dev, measured):** `staging` was reported at `19e7d9e` and Render dev redeployed it.
> `GET /api-json` on dev then read **297 paths / 352 operations** (was 296 / 351 before the push), including
> `GET /api/v1/platform/country-packs/preview` (not read in code by me; [UNVERIFIED: its behaviour and roles]).
> `GET /api/v1/health` 200 with `"database":"up"`, `GET /api/v1/health/ready` 200. **A migration was added:**
> `1757600000000-AddTenantConfigPinUnique` (ADR 0037 M-0037a), so "Migrations: none added" and "ends at
> `1757500000000`" in the paragraph below are no longer true. It was run on **dev only**
> (`docs/runbooks/environments.md` section 5); production stays at 52 and must run it before the code that
> relies on it ships there.
>
> **2026-12-17 (dev, measured): `1757700000000-ExpandLeadIntakeReferredBy`** (ADR 0028 D8a, release C1) was rehearsed
> forward, back, forward on dev only, before its code was pushed; detail in `docs/runbooks/environments.md` section 5.
> It adds `lead_intake_keys."defaultReferredBy"` and `lead_intake_submissions."referredBy"` beside the old columns
> with a trigger per table keeping each pair equal; dev now has 54 migrations applied, production stays at 52.
> **API response fields renamed:** an intake key is now returned with `defaultReferredBy` (was `defaultPartner`) and a
> submission with `referredBy` (was `partner`), because the entities name the new properties and map them onto the old
> columns (`src/crm/intake/entities/lead-intake-key.entity.ts:73`, `lead-intake-submission.entity.ts:92`, read at
> `0938c6a`). The request aliases `defaultPartner` on key creation and `partner` on `POST /intake/leads` are still
> accepted. A consumer reading the old response field names gets `undefined`: grep of `immistack`, `meru-dashboard` and
> `governancex` finds neither name (exit 1), so no frontend in this repo is affected; `[UNVERIFIED: any external
> capture form or integration reading them]`. Not run against production.

Sat uncommitted on branch `phase2/hardening-1` when first written: **126 changed paths** by `git status --short | wc -l`
on 2026-12-17 (it was 84 at the first count that day; untracked folders count once). This tree passed the code gate (Owen) on 2026-12-17 per the
request that asked for this update; `[UNVERIFIED: I did not read the verdict, only that it was reported]`.
`npm test` in this working tree, run 2026-12-17: **200 suites / 2,223 tests, all passing** (re-run, do not
quote). Earlier the same day it read 188 / 2,088; 19 of those had failed in two VAC suites until stale spec
mocks were fixed. Migrations: none added in this tree (`ls src/migrations` ends at `1757500000000`, 52
files, already on `main`).

**The app was not booted locally on this tree.** The local `.env` points at the production database
(`docs/runbooks/environments.md` section 1). Do not boot it there to check. Verification is unit specs
only; nothing was run against dev at the time of that count.

**Deploy prerequisite: set `APP_URL` on each API before this ships.** See "Changed, mail links" below. It is
not declared in `render.yaml`. **Reported 2026-12-17: `APP_URL` is unset on `meru-core-api-dev`**
`[UNVERIFIED: I did not read Render's environment values]`, so dev sends no invite or reset mail and returns
`inviteUrl: null`. See `docs/runbooks/first-customer-readiness.md` row 41.

### Tax invoice printing and invitation pins (ADR 0035 D4a, ADR 0037 D1), 2026-12-18 (uncommitted)

**Release note (Owen's gate). Read before shipping.**
- **Every unpinned, CA, UK or NZ immigration firm now gets 409 `MER-RES-0007` on `tax_invoice`**
  (`details.reason: "no_registration_declared"`). Before this they produced a "Tax invoice" with no registration
  on it. They stay refused until their country pack declares a registration scheme and prints it (ADR 0035 D4a;
  needs counsel per country, `[NEEDS DATA]`).
- **Migration `1757900000000-AddSignupInvitePins` must be applied before this code.** The invite entity now
  reads `allowedCountry` and `firmName`, so minting (`POST /tenants/invitations`) and the preview fail on a database
  without them (signup reads its row raw and would only miss the pins). It
  adds two nullable columns to `tenant_signup_invites`; `down()` drops both (unused invites then lose those pins).
  Reported being applied on dev 2026-12-18 `[UNVERIFIED: not read by me]`; production not touched.
- **New setting `REGISTRATION_DOCUMENTS`** (`allowed` | `refused`), read per environment on every generation.
  **Unset means `allowed`**, the current behaviour, so no environment changes until it is set. `refused`, or any
  value not recognised, refuses every document template that requires a firm registration
  (`tenant.profile.registration.*`) with `MER-RES-0007` reason `registration_documents_off` ("not switched on for
  this environment"). Keyed on that declaration, not on a template name. It is the operator's switch for ADR
  0035 Q11 (may AU firms issue the invoice with legal name and ABN but no GST line before counsel answers). Not in
  `render.yaml`; set it by hand where wanted.
- **Pack versions:** `immigration` 2.17.0, `au-immigration` 2.16.0, `ca-`, `uk-`, `nz-immigration` 2.11.0. GRC
  packs unchanged at 2.1.0 (their resolved content is byte-identical before and after, measured).

**Changed**
- AU `tax_invoice` prints `{{tenant.profile.legalName}}  ·  ABN {{tenant.profile.registration.AU-ABN}}  ·  Tax
  invoice` in its header (every page) and requires the legal name. No GST line or amount. A complete,
  GST-registered AU firm now gets the document (checked by reading the PDF text in a spec).
- The base `tax_invoice` requires `gstRegistered: true`. Generation refuses a template that asks that without
  requiring and printing a registration (`no_registration_declared`), and the pack load now fails a template that
  requires a registration and prints it nowhere. Only `header`, `footer` and `blocks` count as printed; a
  registration only in `fileName` or `label` does not.
- **Pack merge:** an overlay array no longer collapses base elements that share an identity. An empty overlay
  array returns the base unchanged; an overlay element naming an identity the base holds twice fails the pack
  load ("ambiguous identity"). No shipped pack resolves differently because of this.
- **Invitations:** `POST /tenants/invitations` accepts `allowedCountry` (needs `allowedVertical`; must name an
  active country pack of it, else 400 `MER-VAL-0006`) and `firmName`. Signup refuses a body `country` or `name`
  that disagrees with a pin (`MER-TENANT-0009`), takes the pin when the body omits it, and pins the country in
  the same transaction. `CreateTenantDto.name` is now optional, required only when the invite pins no name.
- **Plan and slug pins now work the same way (Owen, frontend gate).** Before, signup compared `allowedPlan` and
  `allowedSlug` exactly against the body and defaulted a missing plan to `free`, so an invite pinning either could
  be redeemed only if the form happened to send the same value (the ImmiStack form sends no plan and derives the
  slug from the name). Now an omitted `plan` or `slug` takes the pin, a disagreeing one is refused
  (`MER-TENANT-0009`), and with no pin the defaults are as before (plan `free`; slug required, 400
  `MER-VAL-0002` naming `slug` if absent). `CreateTenantDto.slug` is therefore optional. **A pinned slug taken
  since minting** answers 409 `MER-RES-0002` with `details: {field: "slug", setByInvitation: true}` ("ask whoever
  invited you for a new invitation"); an unpinned taken slug keeps its 400. A slug taken between the check and the
  insert (unique violation) gets the same 409, not a 500. **Every refused redemption rolls back, so the invite is
  not spent and stays usable**; an invite whose pinned slug is taken can therefore never succeed and the issuer
  must mint a new one (there is no revoke route; it expires after 7 days).
  **Open, for Kyle and Mira:** the preview returns neither the slug nor the plan (ADR 0037), so the form cannot
  tell whether either is pinned. Omitting `plan` is always safe. Omitting `slug` fails when nothing is pinned
  (400), and sending a derived slug fails when one is pinned (`MER-TENANT-0009`). One of the two needs a ruling,
  for example a `slugSet: boolean` in the preview.
- **New public route `POST /tenants/invitations/preview`**, body `{ "token": "..." }`. Answers 200
  `{vertical, country, countries: [{country, name}], firmName}` (`countries` entries carry `vertical` too when
  nothing is pinned) and nothing else; 404 `MER-TENANT-0009` for any unknown, used, expired or malformed token;
  10 requests per IP per 15 minutes, then 429 `MER-RATE-0001` (measured on a local boot: the 11th request).
  Read-only; it never uses the invite.

**Known open**
- The partner-country check on minting (ADR 0028 B2, 403 `MER-TENANT-0017`) is not built: there is no partner
  tier yet.

### Firm setup wizard, backend slice 1 (ADR 0035), 2026-12-18 (uncommitted; Owen: SHIP to staging after the boot proof)

**Not committed, not deployed.** Migration `1757800000000-AddFirmSetup` (M6) has run only on a throwaway local
Postgres; neither dev nor production has it. It must run on a database before code that reads its tables is
pushed there, and `staging` auto-deploys.

**Added**
- `GET /tenant/profile` (any member of the firm) and `PUT /tenant/profile` (`firm_admin`): the firm's legal
  name, address, contact, website, timezone, GST answer (`gstRegistered`: `true`, `false` or `null` for "not
  answered") and registrations. Optimistic concurrency: `version` in the body, 409 `MER-RES-0005` with
  `details.currentVersion` on a stale write. Registration schemes come from the pack (`firmSetup.registrationSchemes`,
  new pack key; AU 2.15.0 declares `AU-ABN`), and the number is checked by format and check digit
  (`MER-VAL-0003`). Strict audit: the request row is written first, or the change is refused with a 503.
- `GET /tenant/onboarding`, `POST /tenant/onboarding/steps/:key/skip` (with a reason), `.../unskip`,
  `.../steps/modules/confirm`, `POST /tenant/onboarding/complete`: all `firm_admin`. Each step's state is read
  from the data it describes (nine readers, one query each, scoped `"tenantId" = $1` from the token, plus RLS).
  `complete` refuses with 409 `MER-TENANT-0014` and `details.steps` while a required step is not saved.
- The response carries `completed` (boolean) as well as `completedAt`. **`completedAt` is null when a firm is
  complete with no recorded date**: one completed by the old wizard. Before this, `GET /tenant/onboarding`
  read `completedAt: null` for such a firm while `GET /tenant/branding` said `onboardingComplete: true`; both
  now use one rule (`isOnboardingComplete`: a recorded completion, M6's marker, or the live legacy flag), and
  `complete` on such a firm is a no-op.
- M6 creates `tenant_profiles`, `tenant_onboarding`, `tenant_bank_accounts` (identity columns refuse UPDATE by
  trigger) and `import_runs`, each ENABLE and FORCE RLS, `meru_app` granted SELECT, INSERT, UPDATE only (no
  DELETE). Firms whose legacy `settings.branding.onboardingComplete` is true get a `tenant_onboarding` row with
  `completedViaLegacyFlag = true` and **`completedAt` null**: the old wizard recorded no date, and the
  migration time would be an invented one. `down()` drops the four tables, the trigger and its function;
  nothing it drops existed before.
- Document templates may declare `requiresTrue` (paths that must be exactly `true`). The AU `tax_invoice`
  requires the ABN and `gstRegistered: true`.
- Error codes: `MER-TENANT-0014` (setup incomplete), `MER-VAL-0007` (a template needs a fact about the firm
  that the firm has not given; `details.facts[].reason` is `registration_not_saved`,
  `gst_registration_not_answered`, `not_gst_registered`, `firm_detail_not_saved` or `firm_fact_not_confirmed`),
  `MER-RES-0007` (a template requires a registration it does not print). For a firm that answered no to GST,
  the message says the document cannot be issued by a firm that is not registered for GST and offers nothing
  to change. Wording is to be reviewed (Ruth).

**Fixed**
- **A placeholder with a hyphen was never filled.** `{{tenant.profile.registration.AU-ABN}}` matched nothing in
  the placeholder grammar and would have been printed as literal braces. `-` is now allowed in a path.

**Known open**
- *(Superseded 2026-12-18 by "Tax invoice printing and invitation pins" above: AU 2.16.0 prints the ABN.)*
  **The AU tax invoice cannot be produced at all.** Its template requires the ABN but its blocks (inherited
  from the base pack) never print it, so generation refuses it with `MER-RES-0007` for every AU firm until
  Kyle rules how a registration is printed. Deliberate: the alternative was a document titled "Tax invoice"
  with no ABN on it.
- *(Superseded 2026-12-18: these are now refused with `no_registration_declared`.)* **The base, CA, UK and NZ
  immigration packs are unchanged and still produce a "Tax invoice"** with no
  registration and no GST answer required (`verticals/immigration.json` `tax_invoice` requires only
  `client.fullName` and `paymentsTotal`; the three overlays declare no `tax_invoice`). Reported, not changed.
- Template `blocks` merge by `type`, so an overlay cannot add one block without collapsing the base's blocks of
  the same type. For Kyle.
- **Booted locally (2026-12-18), not on dev.** The built app was started with every connection variable set
  explicitly against a throwaway Postgres 17 on `localhost` (not the `.env`), schema built by `MigrateService`'s
  empty-database bootstrap, packs loaded, two firms seeded by SQL. Log: `Nest application successfully
  started`. Status codes as a firm admin: GET onboarding 200, GET profile 200, PUT profile 200 (bad ABN 400,
  stale version 409), complete before modules 409, skip 200, unskip 200, modules confirm 200, complete 200 (and
  200 again, same `completedAt`). As staff: PUT profile, skip and GET onboarding 403. A firm with only the
  legacy flag read `completed: true, completedAt: null`.

### Gate, pin and cancel round, 2026-12-17 (4 commits, `b7af28a`..`ba5225d`)

**Root cause found on dev.** No firm was ever pinned to a country pack. Nothing in the code creates a pin
except an operator calling `POST /config-packs/pin/:tenantId` by hand, and neither creation path takes a
country (ADR 0037 section 1). So an immigration firm was served the base `immigration` pack, which binds no
stage, and the payment gate (ADR 0030), the VAC rule and the AU workflows applied to **nobody**. Nothing said
so. A passing spec was not a running gate: the specs handed the gate a pack; no spec went through a firm.

**Fixed and committed (ADR 0030, ADR 0036):**
- **The gate fails closed on an unreadable pin** (`1731ad7`). `VerticalPackService.forVertical` takes
  `{ failClosed }`; the payment gate asks for it and answers **503 `MER-SRV-0005`** when the pin table cannot
  be read, instead of silently serving the base pack. Every other reader keeps the fallback to the base pack.
  `bindingPacksFor` lists the packs that bind a stage for a record type. `GET /config-packs/:id` with an id
  that is not a UUID is now 404, not 500.
- **A firm with no country pin is no longer silent** (`6a8d436`). When an immigration firm resolves a pack
  that binds no stage and another active pack in the vertical does, the gate writes an error log and a
  **WARNING audit row `payment_gate.not_armed`**, once per process. ADR 0037 D2 says to narrow it so it fires
  only for a firm with no pin and no recorded "no country pack" decision, not for a firm correctly pinned to
  CA, GB or NZ; that narrowing is not built (see "Not shipped" below), so today it can fire for those too
  `[UNVERIFIED: not run against a CA, GB or NZ firm]`.
- **ADR 0036 D2: no passing a gated step** (`6a8d436`). `assertMayMove` (was `assertMayLeaveStage`) runs on
  `PATCH /crm/entities/:id` and on the workflow paths and refuses a move that would pass a gated step the gate
  would refuse. A target stage the pack does not declare is **400 `MER-VAL-0006`** (PATCH only).
- **ADR 0036 D3: `charge_not_raised`** (`6a8d436`). A step-gated stage with no live charge for it is refused
  with `details.reason: "charge_not_raised"` (409 `MER-RES-0006`) until a charge is raised for it or a firm
  admin waives it with a recorded reason through the existing `paymentGateOverride`. Fees are raised by an
  explicit staff action, never automatically. The loader now warns about a gated step that no fee and no plan
  stage declares.
- **ADR 0036 D3.1: `POST /payments` accepts optional `atStep`** (`7a7e142`), validated against the pack's
  declared steps for the caller's own record type (an undeclared value is 400 `MER-VAL-0006`).
- **ADR 0036 D3a: only a firm admin may cancel a charge, with a reason** (`7a7e142`).
  `PATCH /payments/:id/settle` with `status: "cancelled"` answers **403 `MER-AUTH-0009`** unless the actor is
  `firm_admin` (an impersonation session is refused too; a bare `platform_admin` is refused by ADR 0036 D3a, and `payments.service.ts:692` checks `firm_admin` in the actor's roles), and needs `reason`, 10
  to 500 characters, stored in `payments.metadata.cancelReason` with `cancelledBy` and `cancelledAt`. Audit
  in the ADR 0030 D5 pattern: a strict `payment.cancel_requested` row before the change (503 and no change if
  it cannot be written), then `payment.cancelled` (CRITICAL when the charge has `atStep` or the record sits at
  a gated step), or `payment.cancel_not_applied` on a save failure. Settle, refund and cancel are now
  **conditional updates** (`UPDATE payments ... WHERE id AND "tenantId" AND status = <status read>`,
  `payments.service.ts` near line 652): the call that loses a race gets **409 `MER-RES-0005`**
  (`RESOURCE_VERSION_CONFLICT`). Refunds are unchanged for staff; under D3 a refunded charge counts as not
  raised, so a refund at a gated step re-arms the gate.
- Specs added: `payment-gate-pass-and-raised`, `payment-gate-pin-resolution`, `payments-cancel-and-atstep`,
  `crm-stage-move`, `config-pack-loader-uncharged-gates` (`git diff --stat b7af28a..ba5225d`).

**Not shipped, being built now: ADR 0037 (country pack at provisioning).** `ba5225d` adds **only the ADR**
(`docs/adr/0037-country-pack-pin-at-provisioning.md`, "Partly accepted"). Accepted by the operator on
2026-12-17: **D1** a country is required at creation and the pin is written in the same transaction as the
tenant; **D3** an unpinned immigration firm is refused writes and allowed reads (`409 MER-TENANT-0016`),
behind the env var `COUNTRY_PACK_ENFORCEMENT` (`off` | `on`, default `off`), switched on per environment only
when the operator dashboard shows 0 unpinned firms, Jonas cross-checks the count, and the operator confirms in
writing; **D2** as applied: the dev demo firm is pinned to AU and production gets a read-only preview first,
with the operator supplying each firm's country. Still Proposed: the "no country pack" exception, the
partner's allowed countries, and `pinnedVersion` as a label (D4). As read on 2026-12-17, none of this is in
`src/`: `grep -rn "COUNTRY_PACK_ENFORCEMENT\|MER-TENANT-0016\|country-pack-preview" src` finds nothing, and
`POST /tenants` and `POST /tenants/signup` still take no country. Luke is building it in the working tree.
Until it ships, **pinning is a manual platform-admin act**
(`docs/runbooks/pin-a-firm-to-a-country-pack.md`) and a new firm is created unpinned.

**Pack versions, measured 2026-12-17:** on disk at `ba5225d` (node one-liner over `packages/config-packs`) and stored on
dev (read-only `SELECT code, version FROM config_packs`): `immigration` **2.13.0**, `au-immigration` **2.11.0**, `ca-`,
`uk-` and `nz-immigration` **2.7.0**, `grc` and its four overlays **2.1.0**. The "Pack versions on disk" bullet under
"Added" below gave 2.11.0 / 2.9.0 / 2.5.0, which was wrong against the files (the pack file at `b7af28a` already read AU
2.11.0); it is now marked superseded in place. `[UNVERIFIED: what production holds; it was not read.]`

**Known open, found in this round:**
- **Fee data is missing for two of the three AU gated steps.** The AU overlay gates `signup_payment`, `apf`
  and `lodgement_fee` (`wf_visa_matter`). No fee in `au-immigration.json` names `signup_payment` or `apf`; the
  plan `staged_482` names `signup_payment` as a stage; the only fees with an `atStep` are `gov_482_primary`
  and `gov_482_dependent` (`lodgement_fee`) and two disbursements (`document_request`). So the lodgement fees
  exist for the 482 only, and a case at `signup_payment` or `apf` is refused `charge_not_raised` until staff
  raise a charge by hand with that `atStep`, or a firm admin waives it. This is the intended fail-safe (ADR
  0036 D3.6), and it is also a pack-data gap: which fee `signup_payment` collects is an open operator question
  (ADR 0036 section 2, D3 table).
- **Charges raised under base step names do not count against overlay steps.** The base pack's fees carry
  base step names (`lodgement`, `document_collection`); the AU overlay's are `lodgement_fee`,
  `document_request`. Pinning a firm that already has charges leaves those rows as history and they will not
  satisfy an overlay step (ADR 0037 D2).
- **The pin routes do not check what they pin.** `ConfigPackService.pinToTenant` calls `findById` and nothing
  else: it does not check that the pack is active, that its vertical is the firm's, or that `pinnedVersion`
  equals the pack's version. `VerticalPackService` then ignores a pin whose pack is inactive or of another
  vertical and serves the base pack, so a wrong pin looks accepted and changes nothing. Read back with
  `GET /config-packs/effective/<tenantId>/<code>` or the firm's navigation, not the 201.
- The Swagger text on `POST /config-packs/pin/:tenantId` still says "Version-pins a tenant so pack updates do
  not silently change its behaviour". It is wrong: `forVertical` serves the pinned pack's current row and a
  pack upgrade overwrites it in place (ADR 0037 D4, "label, not a lock"). Not corrected in code.

### Security
- Document intelligence no longer raises the `duplicate_document` fraud signal. It came from a
  process-wide set of every document hash, so one firm could learn another held the same passport.
  Removed, not re-keyed per firm; `contentHash` is still returned. `src/ai/engines/doc-intel.engine.ts`,
  spec `src/ai/engines/doc-intel-cross-tenant.spec.ts`. (`HEAD` still contains `seenHashes` at line 187.)
- `POST /iam/users/invite` and the platform provisioning invite answer one identical 409 whether the
  address is registered in this firm or another, closing a cross-tenant "is this person a user" oracle.
  Spec `src/iam/invite-cross-tenant-oracle.spec.ts`.
- Impersonation sessions are read-only: any non-GET/HEAD/OPTIONS request carrying an impersonation token
  answers 403 `MER-AUTH-0017`. A global `ImpersonationReadOnlyGuard` (untracked,
  `src/iam/guards/impersonation-read-only.guard.ts`); `platform_admin` is removed from `req.user.roles`
  under an impersonation token (`src/iam/strategies/jwt.strategy.ts`).
- `PATCH /tenants/:id/upgrade` is `platform_admin` only and audited. It had no `@Roles`, so any signed-in
  member of a firm could change their own firm's plan, unaudited. It now runs through `runAsGod`: a CRITICAL
  row under the target tenant naming old plan, new plan and actor, written before the change
  (`src/iam/tenant-provisioning.controller.ts`, spec `src/iam/tenant-plan-upgrade.spec.ts`).
- `GET /tenants/:id/stats` needs staff or above (`@Roles(PLATFORM_ADMIN, FIRM_ADMIN, STAFF)`). With no
  `@Roles` a `client` token could read its firm's staff, record and document counts. Another tenant still
  needs `platform_admin` and goes through `runAsGod` (spec `src/iam/tenant-stats-roles.spec.ts`).
- Tenant id path parameters are validated as UUIDs (`ParseUUIDPipe`) on the tenant provisioning routes and
  on the operator routes: a malformed id is a 400, not a database error (spec `src/iam/tenant-id-param.spec.ts`).
- Operator module override: the plan-allowance read now runs inside its own `runAsGod`. It ran on the
  operator's own tenant binding, where FORCE RLS on `tenants` hides every other firm, so every real
  `PUT /tenants/:id/entitlements` answered 400 "Tenant not found" (found in the partner-journey simulation
  on dev, 2026-12-17; spec `src/iam/operator-override-god-read.spec.ts`).
- Card-data guard: a card-number detector (`src/common/card-data-detector.ts`, version
  `card-data-detector@2`) and a per-tenant mode service (`src/tenant/services/card-data-guard.service.ts`)
  scan comments, messages and document analysis; the immigration pack sets `cardDataGuard.mode` to `block`
  (ADR 0026). v2 also flags a Luhn-valid card number followed in the same run of digits by a CVV and/or
  expiry (`4111 1111 1111 1111 123 12 27`) and redacts the whole run; a CVV or expiry on its own is still
  not a signal. A caller-supplied `cardGuardScan` in message metadata is dropped in every mode, so a
  forged `{ hit: false }` is never stored as if the guard had run (`src/notifications/thread.service.ts`).
- Payment-gate override audit order fixed (ADR 0030 D5): see Added.

### Added
- Server-side payment gate (ADR 0030): leaving a gated stage with an outstanding charge answers 409
  `MER-RES-0006`, on workflow transition and on the generic record `PATCH /crm/entities/:id`
  (`src/billing/payment-gate.service.ts`, `src/crm/crm.service.ts` `updateEntity`). The pack names where the
  stage lives, so core holds no stage vocabulary: workflow key `stageAttribute` (dot path, `matter.stage` on
  the AU visa matter), workflow key `clientAttribute` (dot path to the client reference, optional), step key
  `paymentGate: true` (opt-in; `type: "payment"` does not arm it). The PATCH path gates a departure from a
  gated stage only, backwards and clearing included, never a move into one. The loader refuses a pack that
  arms a gate without a `stageAttribute`, or whose workflows for one entity type disagree
  (`stageBindingProblems`). A firm_admin may override with `paymentGateOverride: { reason }` (10 to 500
  characters). Audit order, request-row-first: a strict `payment_gate_override_requested` row before the
  change (if it cannot be written, 503 and nothing changes), then the CRITICAL `payment_gate_override`
  ("overridden") row only after the save has landed, or a WARNING `payment_gate_override_not_applied` row if
  the save failed. The log never states a change that did not happen.
- Optional pack step key `atOrAfterSubmission` (ADR 0030 D1a): marks steps at or after the point a record
  was submitted to its authority, so core can ask "has this been submitted" without naming any stage. Read by
  `VacService` (`src/crm/vac.service.ts`) for the severity of a reconciliation-alert dismissal; a stage
  value that names no known step is UNKNOWN, never "before submission". Allowed only in a workflow whose
  entity type declares `stageAttribute`; one step id must be flagged identically in every such workflow.
- VAC card authority, self-report and verification (ADR 0026): `src/crm/vac.service.ts` and five DTOs, five
  routes under `/crm/entities/:id/vac/` (`self-report` client only; `verify`, `alerts/dismiss`,
  `card-authority`, `card-authority/revoke` firm_admin and staff). Each write: request audit row (strict),
  then one transaction that re-reads the record `FOR UPDATE`, changes only its own key, saves; then an
  applied or not_applied row sharing one `changeId`. The card authority's `expiresAt` is capped at the
  earlier of 30 days from capture and the recorded lodgement date; a caller may shorten it, never extend it.
- Route-owned keys. A pack field with `lockedWhen: true` is reserved for a dedicated route. Generic
  `PATCH`, `POST /crm/entities` and record import all refuse a write to it (409, same wording), except that a
  new record may carry the pack's declared `default` and gets it when it leaves the key out. `updateEntity`
  also re-reads the locked row at save and keeps those keys from it, so a stale read cannot write them back
  (`src/crm/pack-field-locks.ts`). The immigration pack 2.11.0 reserves `vacStatus`, `vacVerification`,
  `vacEvidenceSubmission`, `vacCardAuthority` and `vacAlertDismissals` on `case`.
- **[Superseded 2026-12-17: the files and dev read immigration 2.13.0, au 2.11.0, ca/uk/nz 2.7.0; see "Gate, pin and cancel round". The figures in this bullet are kept as first written.]** Pack versions on disk, read from `packages/config-packs` on 2026-12-17: `immigration` **2.11.0** (was
  2.10.0), `au-immigration` **2.9.0** (was 2.8.3), `ca-`, `nz-` and `uk-immigration` **2.5.0** (were 2.4.2),
  `grc` and its four overlays still **2.1.0**. Matching pack-schema change in
  `packages/config-packs/_schema/pack.schema.ts` and `config-pack.schema.json`. The AU overlay now sets
  `stageAttribute: matter.stage`, `clientAttribute: matter.clientId`, `paymentGate: true` on three payment
  steps, and `atOrAfterSubmission: true` on its post-lodgement steps. **The gate is armed only for a firm
  pinned to `au-immigration` and only after the packs are reloaded** (`SKIP_CONFIG_PACK_LOADER`, ADR 0030).
  `[UNVERIFIED: which pack versions dev and production hold; not read from either database today.]`
- Untracked docs: ADRs `0028` (partner tier and tenancy hierarchy), `0029` (hosting region and data
  residency), `0030` (payment gate), `0035` (firm setup wizard contract), and
  `docs/runbooks/environments.md`.

### Changed
- `PATCH /crm/entities/:id` and `POST /workflows/instances/:id/transition` now return the structured gate
  response above instead of a 400 that summed amounts across currencies.
- **Mail links.** `APP_URL` is the only source of any emailed link (`src/core/mail/mail.service.ts`). The
  fallback to `https://app.immistack.com` is gone, with no replacement: on dev it had sent invite and reset
  links to production. If `APP_URL` is unset, or is not an absolute http(s) URL, no link is built and **no
  email carrying one is sent** (invites, signup invites, welcome mail, password resets); the API logs an
  error at boot naming the variable. Operator-facing responses return `inviteUrl: null` with
  `inviteUrlErrorCode: "INVITE_LINK_UNAVAILABLE"` and `inviteUrlError`. Only a `platform_admin` caller gets
  the detail naming `APP_URL`; a tenant user gets "The invite link could not be created. Contact support."
  Log lines carry a masked address. **`APP_URL` is not declared in `render.yaml`, so a blueprint deploy
  leaves it unset: set it by hand on each API (dev: the dev app's origin; production: the production app's).**
- Document generation: `payments` and `paymentsTotal` on a generated document are inbound only, and a
  template that prints a single total over more than one currency is refused 400
  (`src/documents/document-generation.service.ts`).
- `POST /workflows/instances/:id/transition` now validates its body (`TransitionDto` had no decorators, so
  any call that sent a body answered 400 under the global pipe).

### Known open (verified in the working tree 2026-12-17)
- `POST /billing/usage` and `POST /billing/credits` are still `@Roles(STAFF, FIRM_ADMIN)`.
- `dataResidency: "AU"` remains in `packages/config-packs/verticals/immigration.json:763`.
- **Import updates do not check conditional locks.** `ImportService` refuses route-owned keys
  (`lockedWhen: true`) but a row that updates an existing record merges its attributes with no
  `lockedWhen` condition check and no payment gate (`grep -n -i "gate\|lockedWhen" src/integrations/services/import.service.ts`
  finds only the route-owned comment). An import can therefore move `matter.stage` or change a field the pack
  locks at a stage.
- **Keys the pack does not reserve are last-writer-wins.** The row lock protects only route-owned keys; two
  generic PATCHes of an ordinary key still overwrite each other.
- **`matter.lodgedAt` is named in core** (`src/crm/vac.service.ts`, `cardAuthorityExpiry`). No pack key binds
  a lodgement-date path, so this breaks the 80/20 rule (CLAUDE.md 5.5) until one does. **It also looks dead:**
  the immigration pack declares `lodgedAt` at the top level of a `case` (`immigration.json:2582`), not under
  `matter`, and nothing in the three apps writes either (`grep -rn lodgedAt` over `immistack`, `governancex`,
  `meru-dashboard`: no hits). So the lodgement cap on a card authority's `expiresAt` probably never applies and
  the 30-day cap is the only one. `[UNVERIFIED: not run against a database; an import or a direct API call could set it.]`
- **Card detector false flags.** Luhn alone passes about one in ten digit strings of card length. Measured
  2026-12-17 with a throwaway script on synthetic random digits: a bare BSB (`ddd-ddd`) followed by an 8-digit
  account number, with no label between them, was flagged in 2,006 of 20,000 trials; the same pairs with
  "BSB" and "Account" labels in the text, 0 of 20,000. Under `mode: block` a firm typing bare bank details into
  a comment gets a 422 about 10 per cent of the time. Not fixed; ADR 0026 names a BIN-range check as the
  lever. The script was not kept.
- **No cross-firm billing or queue route for platform admins.** `src/billing/billing.controller.ts` and
  `src/queue/queue.controller.ts` read only the caller's own tenant; neither takes a target tenant id. The
  dashboard Billing and queue views for operators have nothing to call.
- The DTO text for `paymentGateOverride` (`src/billing/dto/payment-gate-override.dto.ts`) still says the
  CRITICAL entry is recorded "before the change". The code writes it after (see Added). Swagger shows the
  wrong order until the DTO is edited.

### Partner-journey simulation on dev, 2026-12-17: found and not yet fixed
Run by the operator's team against dev (`meru-core-api-dev`). Fixed in this tree: the operator override
400, and the dev invite links pointing at production (both above). **Not fixed:**
- **A provisioned firm cannot complete onboarding.** The firm setup wizard saves nothing for most steps and
  a provisioned admin lands on "already set up" (see `../meru-core-fe/CHANGELOG.md`). The wizard is to be
  rebuilt against `docs/adr/0035-firm-setup-wizard-contract.md`. **Backend slice 1 (profile, status, skip,
  modules, complete) is in the working tree, 2026-12-18, uncommitted; see "Firm setup wizard, backend slice 1"
  above. Banking, import and the screens are not built.**
- **No logo upload exists.** `grep -rn -i logo src --include='*.controller.ts'` finds no upload route, only the public tenant-resolve text; branding takes a `logoUrl` string. `[UNVERIFIED: not exhaustive; I did not read every branding handler.]`
- **No read-only view of a firm for a support session.** A support session needs a per-request support
  token; the backend guard exists for impersonation, the screens do not use it yet.
- **Billing and queue views for platform admins have no route** (see above).

## 2026-11-17: Wave 0 and Wave 1 (29 commits, `8e8ff76`..`1630214`, on `main`, `staging`, `wave0/back-online`)

### Added
- `GET /health/ready` answers 503 when the database cannot answer `SELECT 1` (`4ef0f1b`).
- Render blueprint, pnpm `Dockerfile`, `.dockerignore` that excludes env files (`b9f9a64`); Render deploy
  runbook (`4abae6f`).
- CI on every push and PR: build, ESM check, load check, tests, and the secret-gated isolation checks;
  Node 22 across CI, Render and Docker (`6f4e1d4`).
- Audit: CSV/XML exports carry `changeId`, `event`, `reason`, `impersonatedBy` (`e56558b`); daily
  reconciler closes strict-change requests left without an outcome (`93c4e41`).
- ADRs 0023 (Neon Better Auth federation rollout and control centre) and 0024 (platform groundwork),
  both Proposed (`8b74436`, `46a681b`).

### Changed
- Sign-in attempt limits are keyed on account and source in `auth_attempts`, written before the secret is
  checked; MFA hard cap; audited operator unlock; daily prune; `TRUST_PROXY_HOPS` (`a02dceb`).
  Migration `1757500000000-AddAuthAttempts`.
- Audit hash-chain writes are serialised per tenant under a bounded advisory lock (`e9d38ed`).
- `GET /payments` and `/payments/summary` resolve a person id in `?clientId=` to the `users.id` that
  writes store; one filter for list and summary (`1630214`).
- Documented in CLAUDE.md/AGENTS.md: seventeen scheduled jobs (`a8ce844`).

### Fixed
- Analytics: non-staff callers held to client-portal dashboards; every widget and trend own-scoped (`cafb26d`).
- Client tokens refused on notification templates, form authoring, the TAT aggregate, AI search and
  embeddings, and STR/trade/vessel writes (`19a145b`); `POST /workflows` and `/workflows/instances`
  staff-only (`4e4586f`).
- Documents and storage: allow-listed `sortBy`/`sortOrder` and own-scoped text search (`3b30a6b`);
  the document encryption key is never stored or returned (`000559e`).
- IAM: MFA-challenge and session-less tokens refused, default JWT secret dropped (`9c20d5e`); MFA disable
  needs a current code (`e2333ee`); no nested impersonation, no platform-admin target (`616f0be`);
  audit rows carry no before/after on request and not-applied rows (`7a58b8b`).
- Error bodies: fixed reasons instead of upstream text; S3 errors stop echoing SDK text (`81bbe86`,
  `b33846c`).

### Security
- One egress guard for tenant-chosen URLs, dial pinned to the checked address, five more IPv6 ranges
  refused, webhook notifications go through it (`552b5c6`, `f59fc67`, `42eb9df`).
- Saved-report and saved-widget execution refused: it ran raw SQL from stored config (`878149d`).
- SAML switched off; every `/auth/saml/*` route answers 501 (`17f1fc1`).
- Production refuses to boot without the encryption keys; the in-process scheduler is gated (`8e8ff76`).

## 2026-09-17: ImmiStack E-run backend (11 commits, `4348b73`..`11c264e`)

### Added
- Tenant-bound job sweeps and job-scope evidence (ADR 0018) (`4348b73`, `2250271`).
- Document review state machine (ADR 0025, E19), migration `1757300000000` (`1693bf7`).
- Workflow sign-off enforcement (ADR 0027, E23), opt-in and inert: no pack sets `requiresSignOff` (`e96feb8`).
- Platform-admin resend of a lost firm-admin invite (`769b549`); tenant-scoped AI-provider residency
  (`cc5688a`); refuse-before-send templates (`61d786a`); ADRs 0019 to 0022 and 0025 to 0027 (`08652dc`).

### Fixed
- IAM audit coverage for invite, password reset, session revocation, role and status change (`7cc788f`).
- Human workflow transitions are audited (`11c264e`); explicit `details` pass through the envelope (`bc8fdf3`).

## 2026-09-10: R0 and R2 backend (10 commits)

### Security
- Closed a live data leak on `POST /documents/generate/:templateKey`, gated tenant signup behind a
  single-use invite (DEF-1), and made a database buildable (`2b4bdbb`).
- Authorisation defaults became allow-list (`09f39d4`); invite and reset links no longer written to logs
  (`d7381ea`); a transaction-pooled database host is refused at boot because it silently disabled RLS
  (`f31e837`); `trust proxy` set so the rate limit is not one global bucket (`e8b935c`).

### Added
- Website lead capture, deep client profile, case aging, ADRs 0014 to 0017 (`934dfc4`).

### Fixed
- Invite link returned to the operator when mail fails (`30bfeab`, `2209e01`); invitation mail linked to a
  route that was never built (`c2729d7`).

## 2026-09-02 to 2026-09-09

Authorisation and tenancy hardening (`e912a03`, `23c4a96`, `0a78e56`), operator console and tenant
lifecycle (ADR 0009, `041c914`), APP 1.8 automated-decision disclosure in the AU pack (`bc57366`),
`GET /alerts` and the capability-report guard (`1d24e6d`, `4657c95`), migrations unblocked (`9ad6077`),
lockfile regenerated after every deploy since `e1289de` had failed (`79d3097`).

## 2026-02-21 to 2026-08-23 (before the above)

Initial build, one commit `e5d8400` ("phase 0") on 2026-02-21, then the platform itself: the 14 modules,
four engines, config packs and pack loader, Stripe subscriptions (`97ff30e`), sanctions ingest from OFAC
and UN lists (`141f9c6`), payments (`dd6ea14`), record import with dry run (`7fcc0d5`), citation
enforcement (`7d305b8`), document access and storage fixes (2026-08-22). 184 commits (counted 2026-12-17 from `git log --format=%ad`); read
`git log --reverse` rather than this summary.
