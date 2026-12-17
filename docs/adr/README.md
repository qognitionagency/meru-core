# Architecture Decision Records

There was no ADR directory in this repo before 2026-09-03. This proposes the convention.

## Naming

`NNNN-kebab-case-title.md`, zero-padded to four digits, allocated in order. Never renumber
a merged ADR — a stale link to `0007` must not resolve to a different decision.

> **0008 is the one exception, and the reason for this rule.** `0008-vac-payment-integrity.md`
> was drafted as `0001` on a since-superseded branch (`fix/crm-entity-actor-scoping`) that never
> reached `main`, in parallel with an unrelated `0001-practice-role-tags.md` that did. It was
> rescued and renumbered to `0008` on merge into `main` rather than left to collide — see its
> own rescue note. It was never published under `0001` anywhere a link could have formed, which
> is why this was safe to do once and must not be repeated.

## Required sections

1. **Status** — Proposed | Accepted | Implemented | Superseded by NNNN. Dated.
2. **Context** — what forced the decision, with `file:line` or an `/api-json` path for
   every load-bearing claim. Anything unverified is marked `[UNVERIFIED: <thing>]` inline.
3. **Decision** — one sentence per decision, then the detail.
4. **Options rejected** — and why. The rejected option is the part future readers need.
5. **Consequences** — including the unpleasant ones.
6. **What would make this wrong later** — the trigger to revisit. Without this it is a
   record, not a decision.
7. **Rollback** — in this document, not a separate one.

## Standing rule: expand, switch, contract (2026-12-18)

**No migration renames or drops a column, table or enum value that the running code reads.** `staging` deploys on
push, the older production backend deploys on a push to `main`, and migrations are run by hand, so code and schema
reach a database in either order, and sometimes two code versions share one database. Every such change is three
releases, each shipped alone with its own rollback:

1. **Expand:** add the new shape beside the old and keep both in step (backfill, plus a trigger or dual writes).
   Code still reads the old shape. Safe in either order.
2. **Switch:** code reads and writes the new shape. Precondition: the expand migration is applied on every database
   any backend running the new code uses.
3. **Contract:** drop the old shape. Precondition: no running backend reads it, and the two shapes are proven equal.
   Its `down()` restores the old shape from the new one.

An ADR that proposes an in-place rename or drop of a read column is sent back. Worked example: ADR 0028 D8a (the
lead-intake `referredBy` columns). Origin: the 2026-09-07 outage (workspace `CLAUDE.md` §9), where code went live
before its migration.

## Scope

An ADR belongs here when the decision is expensive to reverse: schema, tenancy, auth,
anything on a public API, anything touching the pack contract. Decisions that span
`meru-core`, `packages/config-packs` and a frontend app live here because the pack and the
core both live in this repo; the frontend app docs link to the ADR rather than restating it.

## Index

Verified against `docs/adr/` on disk, 2026-12-17 (Kyle): every file `0001`–`0030` has a row, plus `0035`
written the same day, plus the reserved numbers `0031`–`0034`, which have no file yet. **`0028`, `0029`,
`0030` and `0035` are untracked in git on branch `phase2/hardening-1`** (`git status --short docs/adr`); none
is merged and none has an Owen gate.

| # | Title | Status | Owner |
|---|---|---|---|
| [0001](0001-practice-role-tags.md) | Practice roles as additive vertical tags on `User` | **Accepted** — executable contract | Kyle (architect); implementation Luke; gate Owen |
| [0002](0002-neon-auth-federation.md) | Neon Auth federation (post-pilot) | Proposed — 2026-09-05, not merged | Requires `secops` (Anton) + `quality` (Owen) review |
| [0003](0003-ai-provider-abstraction.md) | Platform AI provider abstraction, and three agentic features | Proposed — 2026-09-05, not merged | Requires `quality` (Owen), and `secops` (Anton) for the audit/citation write path |
| [0004](0004-upstash-redis-qstash.md) | Upstash Redis (REST) for rate limiting, revocation and idempotency; QStash as the minute scheduler | Proposed — 2026-09-05, not merged | Requires `quality` (Owen); `secops` (Anton) for revocation/idempotency |
| [0005](0005-communications-thread-scoping.md) | Communications thread scoping: ratify what shipped, close what did not | Proposed — 2026-09-05, not merged | Requires `quality` (Owen) + `secops` (Anton) |
| [0006](0006-operator-invite-link.md) | Operator invite-link retrieval and regeneration | Proposed — 2026-09-05, not merged | Requires `quality` (Owen) + `secops` (Anton) |
| [0007](0007-operator-console-and-record-lifecycle-contracts.md) | Operator console and record-lifecycle contracts | Proposed — 2026-09-05, not merged | Requires `quality` (Owen) + `secops` (Anton) |
| [0008](0008-vac-payment-integrity.md) | VAC and payment integrity (ImmiStack Tier 1.1–1.4) | **Implemented** (core) — `vacStatus`, `vacSettlementMode`, field-level immutability, first `rules[]` entry and the `BackfillVacStatus` migration are on `main` and applied to production. Card-authority/PAN redaction (§4.3) and the duty floor (§4.5) not found in `src`/`packages` as of 2026-09-08 — still open | Rescued from a superseded branch; not formally re-gated by Owen against this document |
| [0009](0009-operator-console-and-tenant-lifecycle.md) | Operator console, tenant lifecycle, and fee-schedule contracts | Proposed — 2026-09-08, not merged | Adopts 0007 D2 (tenant deletion) and D7 (documents/job-run) rather than re-deciding them; adds operator entitlements and runtime fee overrides. Requires `quality` (Owen) + `secops` (Anton) |
| [0010](0010-client-and-case-numbering.md) | Client and case numbering (FR-4.10, FR-5.4) | **Backend implemented, uncommitted** — 2026-09-10. Not merged, not deployed | `recordNumber` + `tenant_record_counters` + the atomic claim, with a concurrency spec. **One extension beyond the ADR text:** `ImportService.commit` numbers its rows too (a third producer the ADR does not name) — Kyle to confirm. `generateInvoiceNumber`'s race untouched, per §1.2. Frontend read sites (§7 item 6) are Mira's, not done. Requires `quality` (Owen) + `secops` (Anton) |
| [0011](0011-record-identity-and-unnamed-client-contract.md) | Record-identity contract: producers, guarantees, and the "unnamed client" renderer (FR-4.9) | **Server half implemented, uncommitted** — 2026-09-10. Frontend half NOT started | D3 (pack-load rejection) and D4's search-index title chain are in. **D1's `leads.service.ts` lift and D4's ten render sites are Mira's and are the half that actually stops new unnamed records.** D5 produces no code by design. Requires `quality` (Owen) + `secops` (Anton) for the pack-loader rejection path |
| [0012](0012-better-auth-adoption.md) | Better Auth: decline replacement, defer partial adoption behind the ADR 0002 seam | Proposed — 2026-09-10, not merged | Corrects two of 0002's `[UNVERIFIED]` items; freezes the `scopeOf` contract as a written invariant. Requires `secops` (Anton) + `quality` (Owen) |
| [0013](0013-immistack-vertical-database.md) | ImmiStack's own database: what stays on the control plane, and what has to be true before `forVertical()` is activated | Proposed — 2026-09-10, not merged | Blocks activation on a Neon repoint; `audit_logs` never splits. Requires `secops` (Anton) + `quality` (Owen) |
| [0014](0014-task-board-ordering.md) | Task board ordering: fractional positions, server-resolved moves, compare-and-set | Proposed — 2026-09-10, not merged | Relates to 0007 D3. Requires `quality` (Owen). The plan's HubSpot table lists "task board ordering: build or hide" against it |
| [0015](0015-appointments-and-calendar-integration.md) | Appointments: Meru owns the booking record; a provider owns only the mirror | Proposed — 2026-09-10, not merged | 0022 adopts its `appointments` schema verbatim. Requires `secops` (Anton) |
| [0016](0016-partner-referral-portal-and-commission.md) | Referral portal and commission (titled "Partner/referral portal" on disk) | Proposed — 2026-09-10, not merged | **Its role is renamed `referrer` by 0028 D8**, because "partner" now means the reseller tier. The text edit to 0016 follows 0028's gate. Requires `secops` (Anton), blocking |
| [0017](0017-consent-retention-and-automated-decision-disclosure.md) | Consent, retention, and the automated-decision disclosure | Proposed — 2026-09-10, not merged | The plan's task 2.17 (disclosure in force since 2026-12-10) depends on it. Requires `secops` (Anton), blocking |
| [0018](0018-scheduled-job-tenant-context-and-scope-evidence.md) | Scheduled jobs: system-context tenancy (`runTenantBoundSweep`), scope evidence in `job_runs`, automated-actor attribution | Proposed — 2026-09-16, not merged | Seven of the eight jobs named in `NEXT-SESSION.md` §2c actually need the fix — `regulatory-radar` touches no tenant data. Requires `quality` (Owen) + `secops` (Anton) |
| [0019](0019-firm-editable-document-templates.md) | Firm-editable document templates (FR-6.15–6.18, FR-6.22): tenant overrides on top of pack templates, `firmEditable`/`locked` pack fields protecting statutory content, never a replacement of the pack | Proposed — 2026-09-17, not merged | Two new RLS tables (`tenant_document_templates`, `tenant_document_template_versions`); no loader key-list change (`documentTemplates` already declared). Requires `quality` (Owen) + `secops` (Anton) |
| [0020](0020-document-send-for-assent.md) | Document send-for-assent (FR-6.19–6.21, E13/E14): `draft → sent → viewed → accepted \| declined \| cancelled` wrapped around the existing `AcceptanceService`/`isSignature: false` record, per operator decision PD-3 | Proposed — 2026-09-17, not merged | New RLS table `document_send_requests`; reuses `PaymentsService.resolveClientUserId` across module boundary — confirm no `BillingModule`↔`DocumentsModule` cycle before wiring. The own-scope check on `/view`/`/accept`/`/decline` is this set's highest-risk item (sixth instance of the recurring client-isolation defect class if missed). Requires `quality` (Owen) + `secops` (Anton) |
| [0021](0021-client-payments-stripe-connect.md) | Client payments via Stripe Connect Standard (FR-7.1–7.16, E4/E20/E21): direct charges into the firm's own connected account, zero platform fee pending BRD D-2, BECS listed first for AU tenants, `government`-`feeKind` payments always refused a checkout link | Proposed — 2026-09-17, not merged | New RLS table `tenant_merchant_accounts`; new `MER-BILL-*` error family (first use — none existed before this ADR); second Stripe webhook endpoint (`/billing/webhook/connect`, separate signing secret from the existing subscription webhook). Builds against unset `STRIPE_*` keys, fails closed with a 503 exactly as `/billing/checkout` already does. Requires `quality` (Owen) + `secops` (Anton) — mandatory, first ADR in this repo that triggers real money movement rather than recording it |
| [0022](0022-minimal-appointments-and-auto-case-on-convert.md) | Minimal appointments on the record timeline (E10) + auto-case-provisioning on lead conversion (E12, FR-4.6) | Proposed — 2026-09-17, not merged | **Adopts ADR 0015 §2.2–2.3's `appointments` schema verbatim** rather than redesigning it — if ADR 0015 merges first, this ADR's own migration is a no-op and should be dropped, not run twice (see its own §2.1 collision note). Case auto-creation runs in a **second, sequential** transaction after `convertEntity` commits — nesting it would deadlock the `max: 1` connection pool. Requires `quality` (Owen) + `secops` (Anton) |
| [0023](0023-neon-better-auth-federation-rollout-and-control-centre.md) | Neon-managed Better Auth by federation: rollout (`AUTH_NEON_MODE` `off`/`link`/`enforce`), linking by `users.authSubject` via a Meru-minted single-use token (never by email alone), single-use Neon JWT exchange, and the Control Centre operator routes (`GET /platform/users`, operator invite, unlink) | Proposed — 2026-11-17, amended the same day after review, not merged. **Owen: FIX** (D10 SAML text vs code) — applied. **Anton: APPROVE WITH CONDITIONS** (eleven) — applied as decisions; most still outstanding in code, see its §11. **Owen final gate: FIX** (stale against code) — applied in a second amendment, which adds **D13** (impersonation attribution on every audit entry via the tenancy context; Anton reviews), **D14** (invites move to the strict audit path) and **D8.4** (operator MFA reset, proposed, with an interim procedure). **Third amendment 2026-11-17:** **Owen: FIX** (consistency with code: fact-named rows written before the change in D14/D8.4, D8.4's 409 classified as `write_failed`, stale "this round" markers) — applied. **Anton: APPROVE WITH CONDITIONS** on D13, D14, D8.4 and the gate-zero scope (D13.C1–C7, D14.C1–C4, D8.4.C1–C7, G0.C1, AC.C1–C3), **REJECT** of best-effort outcome rows as an end state — applied; adds **D15** (request → change → outcome with `changeId`, a reconciler, a per-tenant chain lock, and the `verifyMfaSetup` tenant ruling). D13.C1 (nested impersonation), D13.C7 (sign-off under impersonation) and D15 item 1 (request/`not_applied` rows without before/after, per-call `changeId`) are in code on branch `wave0/back-online`, not deployed; the `ConflictException` classifier is outstanding. **D8.4 stays proposed — operator's decision** | Supersedes **0002 D6 only**. **Which Neon project hosts auth is an open operator decision** (D12): Outcome A (live control plane) vs Outcome B (fresh auth-only project; recommended, §12). **Gate zero: no code until the Neon account owning `ep-small-darkness-aeyx0p5j`, and who can access it, is named.** `cool-rice-41190255` is the old Singapore project, not the live one. SAML is an unconditional 501 with no flag. Reserves 0024. Re-review by Owen + Anton required |
| [0024](0024-platform-groundwork-apps-snap-on.md) | Platform groundwork — making "apps snap on" true: D1 a `verticals` registry table replaces `vertical_type_enum` (`tenants.vertical` → `varchar` + FK, seeded `immigration`/`grc`/`labour`, every hardcoded per-vertical map becomes a registry column); D2 vertical modules under `src/verticals/<code>/` (VAC moves, route paths unchanged, core may never import them); D3 one generic pack-rendered app `meru-apps` + a new `GET /config-packs/me/manifest`, proven by a third example app "Compliance Register" (`register`, no adapter, no new `EntityType`); D4 scoped deny-by-default API keys (`API_KEY_AUTH` kill switch) and one `OutboundUrlPolicy` for every tenant-influenced outbound URL; D5 deferrals with triggers; D6 GovX task board — operator's choice, recommends frontend-only redesign now, ADR 0014 later | Proposed — 2026-11-17, not merged | **Takes up 0023 D9's reservation:** decides the registry, defers `app_builder` and the partner tier (0023 D3 untouched). D1/D3 pack-schema and `src/config` edits wait for the Wave 0 commit. Flags a `staff`-reachable outbound webhook (§1.9) and `POST /workflows` with no `@Roles` to Anton. Requires `quality` (Owen) + `secops` (Anton) — mandatory on D1, D3, D4 |
| [0025](0025-document-review-state-machine.md) | Document review state machine (E19): `uploaded → under_review → approved \| rejected`, reviewer + reason, tied to the three-valued checklist | Proposed — 2026-09-17, not merged | New `documents` columns + `CHECK` constraints, two new staff-only routes, pack `compliance.documentReview.rejectionReasons[]`. **Numbered 0025, not the next free slot after 0018** — 0019–0021 were claimed by concurrent ADR work in the same session; see the numbering note below. Requires `quality` (Owen) + `secops` (Anton) |
| [0026](0026-vac-card-authority-and-self-report.md) | VAC card authority, PAN redaction guard, and the client self-report route (E22) | Proposed — 2026-09-17, not merged | **Extends ADR 0008, does not replace it** — implements 0008's D3/D4 (still unbuilt) and closes 0008's two open implementer items by replacing generic-PATCH/comment writes with five dedicated, audited `/crm/entities/:id/vac/*` routes. No migration required. Requires `quality` (Owen) + `secops` (Anton) — mandatory, first generic card-data detector and a new client-writable route on a money-integrity record |
| [0027](0027-workflow-signoff-enforcement.md) | Workflow sign-off enforcement (E23), gated on the practitioner-credential column | Proposed — 2026-09-17, not merged | **Narrows ADR 0001 §7** — adopts its pack schema / gate placement / `signedOffBy` history field, but gates on `practitionerCredential IS NOT NULL` (already shipped) via a live DB read, not on matching a pack `signOffRole` against the still-unbuilt `User.verticalRoles`. No migration required — `permissions`/`history` are already jsonb. Requires `quality` (Owen); `secops` (Anton) recommended, not mandatory |
| [0028](0028-partner-tier-and-tenancy-hierarchy.md) | Partner tier and tenancy hierarchy: a partner is a tenant with `kind = 'partner'`, read-only signed database logins are the wall, single-use audited gateways are the door, firm-granted time-limited read-only access replaces impersonation | Proposed — 2026-11-17; three security reviews (Anton, C1–C33, APPROVE WITH CONDITIONS); **fourth amendment 2026-12-17** (Kyle) against the operator's 2026-12-17 decisions: AI not a gate, **D12 brand and domains** (brand table with partner-bounded firm overrides, `tenant_domains` with a unique index and DNS ownership proof, per-partner app host and sending domain), the D8 lead-intake rename target corrected to `referredBy`, and §6A implementation order. **Owen's first gate 2026-12-17: FIX, not BLOCK; fifth amendment (A5) the same day** answers his ten items and his specs' `it.todo` questions in **D13** (partner countries as `tenants."allowedCountries"`; a partner on a firm route and a dead grant are 404; grant source per phase; counts `{staff, clients}`; partner's name on a Qognition sender address; one partner domain, no firm hosts, `lower(email)` unique; `POST /tenants` defaults to the house partner; M1 renumbered; B0's MFA-verified session). Not merged | **A6 (2026-12-18): M4 is expand-and-contract (D8a), Releases C1–C3.** **Owen re-gates A5 and A6.** Anton reviews D12, D13.6 and D13.10. Supersedes nothing; decides what 0024 D5 deferred; amends 0016 (D8) |
| [0029](0029-hosting-region-and-data-residency.md) | Hosting region and data residency: United States, disclosed country by country, kept movable | Proposed — 2026-11-17, amended after Anton's review. Untracked, not merged | `GET /tenant/hosting` (D2) is **not built** (grep, 2026-12-17). 0035 S2 collects the D4 acknowledgement through it. Requires Owen |
| [0030](0030-server-side-payment-gate.md) | Server-side payment gate: one function on both stage-write paths, declared by the pack | **Accepted — 2026-12-17 (operator)**; proposed 2026-11-17. Not yet on `main`. Implemented in the working tree on `phase2/hardening-1` (`src/billing/payment-gate.service.ts` and specs, untracked) | This is the on-disk 0030. The roadmap's "ADR 0030, partner and firm overrides" is **0034** — see the number map below. Requires Owen; Anton recommended |
| 0031 | *Reserved.* Partner brand presentation and delivery: token vocabulary, mail layout, PDF letterhead, TLS automation, bounce and complaint handling | Unwritten | Bound by 0028 D12, which already decides where brand lives, the cascade, domain ownership and the sending-domain rule. Cited as "ADR 0031" by 0028 §9 and 0029 D4 |
| 0032 | *Reserved.* Plans, metering, partner billing | Unwritten; **off Stage 1 by decision** (first invoice by hand) | Cited by the roadmap Phase 5, the 2026-12-17 plan, 0028 D4/D6/§9 |
| 0033 | *Reserved.* AI: provider registry, checked citations, evaluation | Unwritten; **off the critical path since 2026-12-17 ("ship without AI first")** | Cited by the roadmap Phase 6, the plan, 0029 D5. 0029 D5's provider gate still governs switching any AI on |
| 0034 | *Reserved.* Partner and firm overrides of pack settings, within what the pack allows | Unwritten | **The roadmap (Phase 5) calls this "ADR 0030"**; that number was taken on disk first. Must adopt or explicitly supersede 0028 D12's override mechanism |
| [0035](0035-firm-setup-wizard-contract.md) | Firm setup wizard contract: nine steps, each saved by its own route, status derived from data, resume from the server; firm profile, banking details (encrypted, versioned, change-notified), HubSpot/CSV import through the pack's `importMappings[]` with an audited, stored plan | Proposed — 2026-12-17. **Owen's gate 2026-12-18: FIX, not BLOCK; amendment A1 the same day** (Anton's bank-detail rulings: typed BSB and account-number fields, no card-guard exemption, no reveal until a fresh-code step-up; S6 country read-only and `POST /tenant/onboarding/steps/modules/confirm`; operator routes named; `OnboardingService.statusFor`; GST flag, registration and per-agent number on documents; `MER-TENANT-0014`/`0015` taken; S2 proposed as an import-only gate, Q8). Not merged | Plan items 2.11–2.15. **M6 no longer depends on 0028**; only S4's D12 form needs A2. **A2 (2026-12-18):** a registration prints in the overlay's template header; no tax invoice without a declared, printed registration in any country; `MER-VAL-0007`/`MER-RES-0007` accepted; a measured `mergeArrays` defect (same-type blocks collapse) specified for Luke; M6 keeps `1757800000000`. Owen re-gates A1 and A2; **Anton mandatory** (banking, import write path) |
| [0036](0036-record-stage-and-field-contract.md) | Record stage and field contract: one stage location (the pack's `stageAttribute`); a move may not pass a payment-gated step the gate would refuse; a gated step with no charge raised (operator decision: refuse until raised or waived, or raise automatically); client facts flat at the pack's declared keys, `required` reported not enforced; submission date as server stamp plus staff-entered date; platform-admin cross-firm billing and queue read under `runAsGod`, and staff versus client counts | **D2, D3 (option A) and D3a accepted by the operator 2026-12-17**; D1, D4–D6 Proposed (Owen, Anton). Untracked, not merged | Amends 0030 D1a (step order), takes up four items 0030 §5 deferred. One migration (`M-0036a`, copy-only backfill with `down`). Requires Owen; Anton for D3 and D6 |
| [0037](0037-country-pack-pin-at-provisioning.md) | Country pack chosen at provisioning and pinned in the same transaction; the pin is the one source of truth for a firm's country (`country:XX` becomes derived); operator-only "no country pack" state; audited per-firm backfill with a preview; a firm with no pin and no decision has record writes refused (`MER-TENANT-0016`, proposed); `pinnedVersion` recorded as a label, not a lock | **D1, D3 and the D2 rollout (dev demo → AU; production preview first) accepted by the operator 2026-12-17**; no-overlay exception, partner countries and `pinnedVersion` still Proposed (the no-overlay exception is built and gated; recommended accept). Amended 2026-12-17 after Owen's 0028 gate: partner countries on `tenants."allowedCountries"` with `MER-TENANT-0017`; states for `kind = 'firm'` only; the list preview recorded as built. **2026-12-18:** signup invites gain `allowedCountry` and `firmName`, and a public, token-bound `POST /tenants/invitations/preview` (fixed projection, one answer for any bad token, rate-limited). Not merged | Root cause of the dev finding that the payment gate never ran (no pin, base pack served). One migration (unique pin index). Requires Owen; Anton recommended |

> **Numbering note, 2026-09-17, updated.** Two ADR-writing passes ran concurrently in this
> session: one on templates/payments/appointments/case-conversion
> (`0019-firm-editable-document-templates.md`, `0020-document-send-for-assent.md`,
> `0021-client-payments-stripe-connect.md`, `0022-minimal-appointments-and-auto-case-on-convert.md`
> — this pass, now complete), and a second, on document review / VAC card authority / sign-off
> enforcement. The second pass discovered the collision after already drafting under `0019`–`0021`
> and renumbered to `0025`–`0027` before merge, per this file's own rule to never renumber a
> **merged** ADR — neither pass's ADRs were merged at the time, so renumbering once was safe.
> **`0019`–`0022` are now fully claimed by this pass, as listed above.** *(Updated 2026-11-17.)*
> **`0023` is claimed** by `0023-neon-better-auth-federation-rollout-and-control-centre.md`.
> **`0024` is written** (2026-11-17) as `0024-platform-groundwork-apps-snap-on.md`, taking up the
> reservation 0023 D9 made: it decides the verticals registry and defers the `app_builder` role and
> the partner tier with explicit triggers. **As of 2026-12-17 the next free number is `0038`** (`0031`–`0034`
> are reserved, see the number map below; `0035`–`0037` are written). Check this directory immediately before taking
> any number, the same discipline that produced this note in the first place.
>
> *The 2026-11-17 "index gap" note (0014–0017 had no row) is closed: rows added 2026-12-17.*

## Number map: what the roadmap's ADR numbers mean (2026-12-17)

Two documents numbered ADRs before they were written, and they disagreed with each other and with the disk:
the roadmap (`~/.claude/plans/read-render-com-agents-md-and-set-enchanted-robin.md`) and ADRs 0028/0029.
**Rule applied: a number on disk keeps its meaning; a number already cited by a written ADR keeps the meaning
that ADR gave it; only a citation that collides with the disk moves.** Exactly one citation moved.

| Number | Means | Written? | Cited with this meaning by | Reads differently in |
|---|---|---|---|---|
| 0028 | Partner tier and tenancy hierarchy | yes | roadmap Phase 2; plan 1.1, 1.4; 0029 | — |
| 0029 | Hosting region and data residency | yes | roadmap Phase 2; 0028 §9 | — |
| 0030 | Server-side payment gate | yes (2026-11-17) | 0028 §10 (unnumbered there); plan 0.1 | **roadmap Phase 5, line 139** ("ADR 0030, partner and firm overrides"): read that as **0034** |
| 0031 | Partner brand presentation and delivery: token vocabulary, mail layout, PDF letterhead, TLS automation, bounce and complaint handling | no, reserved | 0028 §9 ("partner brand and custom domains"); 0029 D4 ("a rebrand must not remove the disclosure") | The storage, cascade, domain-ownership and sending-domain decisions 0028 §9 handed to 0031 were **pulled forward into 0028 D12** on 2026-12-17, because the partner tier cannot ship safely without them. 0031 keeps the presentation half and is bound by D12. 0029 D4's constraint is written into D12 |
| 0032 | Plans, metering, partner billing | no, reserved | roadmap Phase 5; plan Stage 1 note; 0028 D4, D6, D11, §9 | — |
| 0033 | AI | no, reserved | roadmap Phase 6; plan; 0029 D5 | — (off the critical path since 2026-12-17) |
| 0034 | Partner and firm overrides of pack settings, within what the pack allows | no, reserved | — | roadmap Phase 5 calls it 0030 |
| 0035 | Firm setup wizard contract | yes (2026-12-17) | plan 2.11–2.15 (unnumbered there) | — |
| 0036 | Record stage and field contract; platform cross-firm metrics read | yes (2026-12-17) | — | — |
| 0037 | Country pack pin at provisioning | yes (2026-12-17) | — | — |

Whoever next edits the roadmap should change its line 139 from "ADR 0030" to "ADR 0034", then delete the
"Reads differently" entry on the 0030 row.

## Reading notes

**0028 and 0035 are one change seen from two ends.** 0028 creates the firm (partner gateway G2, first admin
by emailed invitation) and decides where brand, domains and the partner's override bounds live (D12). 0035
starts after the first firm admin has accepted that invitation: it creates no tenant, and its brand step writes
only what D12 lets the partner's firms override. Read 0028 D6 and D12 first.

**Reading `main`'s money model:** the ADR to cite for `vacStatus`, `vacSettlementMode`,
card-authority/PAN redaction and the duty floor is **0008**, not 0001. `0001` is the practice-role
tagging decision and has nothing to do with payments.

**0009 depends on 0007.** Both are Proposed, not merged. 0009's Contracts 1 and 3 restate 0007's
D2 and D7 with current line numbers and one correction (the job-dispatch extraction 0007 did not
specify); implement 0007 and 0009 together, not 0009 alone against a codebase where D2/D7 never
landed.

**0012 does not supersede 0002.** 0002 decided the *shape* of federation (Neon Auth authenticates,
Meru issues the session); 0012 answers the separate question of adopting Better Auth **directly**,
declines replacement, and corrects 0002 §1.1's two `[UNVERIFIED]` capability gaps — custom claims
and SAML are properties of Neon's *managed* wrapper, not of Better Auth itself. Read 0002 first;
0012 assumes it.

**0012 and 0013 are independent decisions sharing one constraint:** identity and the tenant's
vertical must be resolvable before anything else runs. That is why 0012 D3 freezes the token's
claim set and why 0013 D1 keeps `tenants`, `users` and `sessions` on the control plane
permanently — the same mechanical fact stated from two directions.

**0026 does not supersede 0008.** 0008 decided `vacStatus`/`vacSettlementMode`/the reconciliation
alert (all shipped) and specified, but did not build, the card authority and PAN guard (D3/D4).
0026 builds D3/D4 as specified and additionally replaces 0008's proposed generic-PATCH/comment
write path with five dedicated routes, after establishing that the generic path was either
unreachable (a `client` token cannot write via `PATCH /crm/entities/:id` at all, per
`crm-access.service.ts`'s `own`-scope-is-read-only rule) or unaudited (`CommentService` writes no
`audit_logs` entry). Read 0008 first for the money model; read 0026 for how a client or staff
member actually writes to it.

**0027 narrows 0001 §7, the same relationship 0012 has to 0002.** 0001 is the accepted, general
practice-role-tagging design (`User.verticalRoles`, pack `roles[]`, a grant route, a staged
census-gated rollout) and its own §7 specifies a `signOffRole`-matching sign-off gate built on top
of that carrier. 0027 ships sign-off enforcement now, gated on the already-shipped
`practitionerCredential` column instead of the still-unbuilt `verticalRoles` carrier — narrower,
but sufficient for ImmiStack's one sign-off-capable role today, with no JWT change and no rollout
gate needed. 0027 does not touch 0001 §§1-6,8-15 (practice-role tagging itself remains 0001's
design, unbuilt, and un-superseded).
