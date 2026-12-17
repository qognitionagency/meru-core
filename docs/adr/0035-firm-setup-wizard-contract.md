# 0035 — Firm setup wizard: nine steps, each saved by its own route, status derived from data, resumed from the server

**Status:** Proposed — 2026-12-17. Not merged, untracked. Author Kyle (architect). Implementation Luke
(`backend-dev`) for the tables, routes and import changes; Mira (`frontend-dev`) for the wizard; Elena for the brand
step's preview; pack authoring (import mappings, templates, `firmSetup`) Luke in separate commits. **Gates: Owen
(`quality`) mandatory; Anton (`secops`) mandatory** — this ADR adds a store of bank details that every client invoice
prints, and a bulk write path for real client data. Neither approval is implied here.

**Plan items:** 2.11 (this contract), 2.12 (profile, practitioners, invites), 2.13 (brand step), 2.14 (import step),
2.15 (banking), and 2.16's removals, in `~/.claude/plans/reflective-sprouting-storm-of-22a83e6e-4b3b-44d3-abce-bf6173b99a2d.md`.

**Amended 2026-12-18 (Kyle, A1), after Owen's gate: FIX, not BLOCK.** His eleven items and the `it.todo` questions
in `src/tenant/onboarding-wizard-contract.spec.ts`, `onboarding-bank-accounts.spec.ts` and
`onboarding-import-gate.spec.ts` are answered in place, each marked *(A1)*; §11 maps them. In short: bank details
follow Anton's 2026-12-17 rulings (typed BSB and account-number fields, no guard exemption, no reveal until a
step-up exists); S6 confirms modules and shows the pinned country read-only; M6 no longer waits for ADR 0028; S2 is
proposed as the gate for **import only**; `MER-TENANT-0014` and `0015` are taken. Status stays **Proposed**.

**Depends on** *(A1: narrowed)*: nothing in ADR 0028 for M6 and every step except S4's D12 form, which needs Release
A2 (D7); [ADR 0028](0028-partner-tier-and-tenancy-hierarchy.md) Release A (a firm has a partner) and D12 /
Release A2 (brand bounds, assets, hosts) are consumed when they ship; [ADR 0029](0029-hosting-region-and-data-residency.md) D2/D4 (`GET
/tenant/hosting` and the acknowledgement it governs). **Takes no position on** card payments (ADR 0021, Proposed) or
AI (ADR 0033, reserved; the operator ships without AI first).

**Decision, in one sentence:** the wizard runs after a firm's first admin has accepted the partner's invitation,
creates nothing at tenant level, and is nine steps, each saved by its own existing or new route as soon as it is
submitted; `GET /tenant/onboarding` reports each step's status **derived from the data the step writes** (never
from a flag the browser set), so a firm can stop and resume on any device and can never be told a step saved
when it did not.

Line numbers were read on 2026-12-17 on branch `phase2/hardening-1` (84 uncommitted paths). Re-grep before relying
on one.

---

## 0. In plain words

- A firm's administrator gets an email from their partner's platform, sets a password, and lands in a setup
  checklist. Each screen saves the moment they press "Save". They can leave and come back; the checklist remembers
  what is really saved, because it looks at the saved data itself.
- The nine screens: firm details; the hosting notice (where data is stored) to acknowledge; team and registered
  practitioners; look and feel within what the partner allows; bank details; which modules and countries;
  bringing in contacts from HubSpot or a spreadsheet; an optional website enquiry form; review and finish.
- **Bank details are stored encrypted, shown on screen only as their last digits (a correction is a re-entry),
  printed on invoices and cost agreements, and every change emails every firm admin.** A changed account waits 24 hours before it is printed,
  because "change the bank account on the invoice" is the commonest invoice fraud there is (operator decides, Q2).
- **Importing is always "preview, then confirm".** The preview says how many records will be created or updated
  and which rows are broken. Nothing is written until the admin confirms that exact preview. Real client data can
  only be imported after the hosting notice has been acknowledged.
- Two screens in today's wizard go away: "storage" (it is platform infrastructure, never a firm setting) and
  "payments" (card payments are a separate, later decision). Today four of nine screens save nothing at all.

---

## 1. Context — what the code does today

### 1.1 The wizard

| Fact | Evidence |
|---|---|
| Nine steps: firm profile, countries, invite staff, practitioners, migration, payments, storage, branding, modules | `meru-core-fe/immistack/app/(auth)/onboarding/page.tsx:28-43` |
| **Four save nothing**, named in code: practitioners, data migration, payments, storage | `page.tsx:56-61`, and the "Not saved" toast at `:324-356` |
| **All state lives in React memory until the last step.** No resume; a reload loses everything | `page.tsx:119-131` |
| It is a **signup** flow: unauthenticated, it calls `POST /tenants/signup` with an operator-minted invite token and a password typed in the wizard, then logs in, then writes branding | `page.tsx:141-245` |
| Hard-coded `vertical: "immigration"`. An "IS" mark and "ask your Meru contact" were in the file when this ADR was started and **are being removed by a concurrent, uncommitted edit** (re-grep: no match by the end of the day) | `page.tsx:188` |
| The wizard drops the practitioner number "because `InviteUserDto` has no field for it". **That is stale:** the DTO has had `practitionerCredential` and `practitionerCredentialType` since FR-1.2 | `page.tsx:284-290`; `src/iam/dto/invite-user.dto.ts:64-89` |
| Invites are sent one by one, best effort; failures are counted in a toast after the fact | `page.tsx:291-310` |

### 1.2 Routes that exist and the wizard will reuse

| Route | Roles | Evidence |
|---|---|---|
| `POST /auth/reset-password` (accepts an invite token, sets the password, activates the user) | public | `src/iam/iam.controller.ts:172` |
| `GET /tenant/branding`, `PUT /tenant/branding` | read any member; write `platform_admin`, `firm_admin` | `src/tenant/controllers/branding.controller.ts:36-48` (amended by ADR 0028 D12) |
| `GET /tenants/me/entitlements`, `PUT /tenants/me/entitlements` (complete desired state; plan is the ceiling) | write `platform_admin`, `firm_admin` | `src/iam/tenant-provisioning.controller.ts:101-143` |
| `GET /iam/users`, `POST /iam/users/invite` (with `practitionerCredential` + `practitionerCredentialType`, both or neither), `POST /iam/users/:id/resend-invite`, `PATCH /iam/users/:id` | invite: `platform_admin`, `firm_admin` | `src/iam/users.controller.ts:46, 98-99, 134, 168` |
| `GET /integrations/import/mappings`; `POST /integrations/import/:mappingKey?commit=` (CSV text or base64 XLSX; dry run unless `commit=true`) | mappings: staff and above; import: `platform_admin`, `firm_admin` | `src/integrations/integrations.controller.ts:144-205` |
| `POST /intake/keys`, `GET /intake/keys`, `PATCH /intake/keys/:id`; public `POST /intake/leads` | keys: `platform_admin`, `firm_admin` | `src/crm/intake/lead-intake.controller.ts:52-53, 129-176` |

**There is no firm-profile route.** `POST /tenant/settings` writes a vertical field schema (`VerticalConfigDto`:
`vertical`, `entityName`, `fields[]`), not a profile (`src/tenant/tenant.controller.ts:26-79`,
`src/tenant/dto/vertical-config.dto.ts:57-78`). **There is no bank-details field anywhere** (grep of `src` and both
immigration packs for `bank`, `bsb`, `iban`, 2026-12-17: none). `GET /tenant/hosting` (ADR 0029) **is not built**
(grep: no match in `src`).

### 1.3 The import engine

| Fact | Evidence |
|---|---|
| Pipeline: parse (CSV or first XLSX sheet) → map by the pack's `importMappings[]` → per-row plan (create/update/skip with errors) → commit only if `commit=true`. 5,000-row cap | `src/integrations/services/import.service.ts:69-177`, cap `:87` |
| **The dry run is not stored.** A commit re-parses whatever file the second request sends; "the committed run acts on exactly the plan a reviewer approved" holds only if the same bytes are sent twice | `import.service.ts:106-177`; controller description `integrations.controller.ts:173-177` |
| **Commit writes `universal_entities` directly**, bypassing `CrmService.createEntity`/`updateEntity`. So imported rows get **no `subjectEmail`** (createEntity derives it for a `person` from `email`, `crm.service.ts:348-351`), **no default status** (`:356-358`), **no search-index entry** (`:411`), and skip every rule an update path runs (field immutability, ADR 0030's gate) | `import.service.ts:256-342` (`update` at `:279`, `save` at `:318`) |
| **No audit entry** for an import of up to 5,000 records; a log line only | `import.service.ts:337-341`; no `audit` reference in the file (grep) |
| Raw database error text is copied into the per-row errors returned to the browser, and could carry values | `import.service.ts:327-331` |
| Mapping schema: `source` (`csv`, `xlsx`, `hubspot`, `zoho`, `salesforce` — a label; the parser does not branch on it), `targetEntityType`, `fields[{from, to, required, transform}]`, `dedupeOn[]` (all listed keys that have a value must match). Transforms: `trim`, `lowercase`, `uppercase`, `date_iso`, `phone_e164`, `country_iso2` | `packages/config-packs/_schema/pack.schema.ts:702-728`; `import.service.ts:12-31, 226-254, 365-405` |
| The immigration base pack (2.11.0 in the working tree) declares two mappings, `leads_csv` (→ `lead`) and `clients_csv` (→ `person`), both `dedupeOn: ['email']`; the AU overlay declares none | `packages/config-packs/verticals/immigration.json:2781` |
| ADR 0011 D3: the loader rejects a mapping to `person`/`organization`/`lead` that maps none of `firstName`, `lastName`, `email` | `meru-core/CLAUDE.md` §11 |

### 1.4 Documents that would print banking and firm details

`documentTemplates[]` `tax_invoice` and `cost_agreement` in `immigration.json` (`:3012`, `:2876`) print
`{{tenant.name}}` and client and payment data. The generation context exposes `tenant.name` and `tenant.slug` only
(`src/documents/document-generation.service.ts:326-332`). `requires[]` makes generation **refuse** rather than
print a blank (`:190`). Generation itself writes a log line, not an audit entry (`:209-213`); filing the PDF goes
through `DocumentsService.upload` and its audit (`:226-245`). **The tax invoice carries no supplier business
number** `[NEEDS DATA: counsel or the firm's accountant on what an Australian tax invoice from a migration agent
must show]`.

### 1.5 Encryption available today

`src/core/crypto/credential-cipher.ts`: AES-256-GCM, random 12-byte IV, key = SHA-256 of
`CREDENTIALS_ENCRYPTION_KEY` (≥ 32 characters, required at production boot, `src/config/configuration.ts:94-100`).
**No key id in the envelope and no associated data**, so an envelope copied from one row to another decrypts
cleanly. Plan item 1.8 (document encryption with a key id, no fixed salt) is undecided.

---

## 2. Decisions

### D1 — The wizard starts after the firm exists. It creates no tenant and no first admin.

Under ADR 0028 D6 the partner creates the firm (`POST /partner/firms`, gateway G2) or a Meru admin does (`POST
/tenants`), and the first firm admin receives an emailed invitation. The admin accepts it through the existing
`POST /auth/reset-password` (invite token → password → `active`). The product app then routes a signed-in
`firm_admin` whose firm has `completedAt = null` (D3) to the wizard. **The wizard never calls `POST
/tenants/signup`.** That route stays for operator-minted direct signups (DEF-1) and is not part of a partner's flow.

Consequences for the frontend (Mira): the password field, the slug derivation, the hard-coded vertical, the "IS"
mark and "ask your Meru contact" are removed (plan 2.16); the vertical comes from the session; every word a firm
reads goes through Ruth.

### D2 — Nine steps. Each saves through its own route, the moment it is submitted.

| # | Key | Required | What it saves | Route (✱ = new in this ADR) | Status is `saved` when |
|---|---|---|---|---|---|
| S1 | `profile` | yes | legal and trading name, business registrations, address, contact email and phone, website, timezone | ✱ `GET`/`PUT /tenant/profile` | a `tenant_profiles` row has `legalName`, an address, a contact email, and every registration the pack marks required (D4) |
| S2 | `hosting` | *(A1, proposed, Q8)* **no, and not skippable**: it gates S7's commit, not completion | the firm's acknowledgement of the hosting disclosure | `GET /tenant/hosting` (ADR 0029, **not built**); ✱ `POST /tenant/hosting/acknowledgements` | an acknowledgement exists for the disclosure version currently served (D5) |
| S3 | `team` | no (skip: "I work alone") | invitations, and practitioner credentials for invitees and for the admin | `POST /iam/users/invite`; `PATCH /iam/users/:id`; `GET /iam/users` | at least one invite beyond the first admin, or the admin's own credential set, or skipped (D6) |
| S4 | `brand` | no (skip: "use the partner's brand") | the firm's overrides within its partner's bounds, logo assets | `GET`/`PUT /tenant/branding`; `POST /tenant/brand/assets` (both per ADR 0028 D12; before Release A2, today's `PUT /tenant/branding` only, D7) | a `tenant_brands` row for the firm with any override (before A2: any brand field in `settings.branding`), or skipped (D7) |
| S5 | `banking` | no (skip, with the consequence shown) | one or more receiving bank accounts | ✱ `/tenant/bank-accounts` family (D8) | an `active` account exists, or skipped |
| S6 | `modules` | yes | enabled modules; *(A1)* the country is shown **read-only**, pinned at creation (ADR 0037) | `GET`/`PUT /tenants/me/entitlements` (modules only; a `country:` entry is refused, ADR 0037 D1); ✱ `POST /tenant/onboarding/steps/modules/confirm` | `tenant_onboarding.modulesConfirmedAt` is set (D9) |
| S7 | `import` | no (skip: "start empty") | contacts and pipeline from HubSpot or a spreadsheet | `GET /integrations/import/mappings`; `POST /integrations/import/:mappingKey` (amended); ✱ `GET /integrations/import/runs`, `/runs/:id`, `/runs/:id/errors.csv` | an `import_runs` row reached `committed`, or skipped (D10). **Blocked** until S2 is saved |
| S8 | `capture` | no | a website enquiry form key and its embed snippet | `POST`/`GET /intake/keys` | an active intake key exists, or skipped (D11) |
| S9 | `finish` | — | completion | ✱ `POST /tenant/onboarding/complete` | `completedAt` set (D12) |

**Removed:** today's `storage` step (buckets are per-tenant prefixes on the platform's own store, `meru-core/CLAUDE.md`
§5.1b; never a firm setting) and `payments` step (card collection is ADR 0021, Proposed; settlement is recorded by
staff by hand). *(A1)* Today's `countries` step is removed, not folded in: the country is chosen and pinned when
the firm is created (ADR 0037 D1) and a firm admin cannot change it; S6 displays it.

**Order.** The UI presents S1→S9 but any step may be opened in any order, except S7's commit, which is blocked until S2 is
saved (*A1:* its dry run is not). All writes are `firm_admin` only. *(A1)* A `platform_admin` may act for a firm through exactly two routes,
each `@Roles(PLATFORM_ADMIN)`, `NoImpersonationGuard`, `runAsGod(actor, tenantId, reason)` with its CRITICAL row on
the firm before the work: **`GET /platform/tenants/:id/onboarding`** (status, same body as D3) and **`PUT
/platform/tenants/:id/profile`** (S1, same body and `version` rule as D4). Never by impersonation. An operator does
not acknowledge hosting, enter bank details, commit an import, skip a step or complete setup for a firm: each of
those is the firm's own statement.

### D3 — Resume and completion: one read, status derived from data, skips stored with a reason.

**`GET /tenant/onboarding`** (`firm_admin`) returns:

```jsonc
{ "contractVersion": 1,
  "completedAt": null,                  // or ISO time
  "steps": [
    { "key": "profile", "required": true,
      "status": "not_started" | "saved" | "skipped" | "blocked",
      "blockedReason": null,            // e.g. "hosting_disclosure_incomplete", "requires:hosting"
      "savedAt": null, "savedBy": null, // from the step's own data where it has them
      "skip": null }                    // { reason, by, at } when skipped
  ],
  "nextStep": "profile" }               // first required step not saved, else first not_started, else null
```

- *(A1)* **The seam.** `OnboardingService.statusFor(tenantId: string, manager: EntityManager): Promise<OnboardingStatus>`
  computes the body above. It holds one **step reader** per key, each an injectable class implementing
  `OnboardingStepReader { key; required; skippable; read(tenantId, manager): Promise<StepFacts> }`, where
  `StepFacts = { saved: boolean; savedAt: Date | null; savedBy: string | null; blockedReason: string | null }`. Each
  reader runs **one query** on the request's bound manager (binding row 9, `tenant_isolation` applies). `statusFor`
  adds the skips from `tenant_onboarding` and computes `nextStep`. Owen's unit cases stub the readers; the e2e on
  `meru-dev` proves the real ones. `skip`, `unskip` and `complete` call `statusFor` and refuse from its answer.
- *(A1)* **Where `savedAt` and `savedBy` come from**, per reader, and `null` when the source has no such column
  (rendered as "saved", with no time or name, never invented):

| Key | Reads | `savedAt` / `savedBy` |
|---|---|---|
| `profile` | `tenant_profiles` row | `updatedAt` / `updatedBy` |
| `hosting` | `HostingAcknowledgementService.isCurrentAcknowledged` (D5) and the matching `tenant_onboarding.hostingAcknowledgements` entry | its `at` / `userId` |
| `team` | `users` of the firm other than the first admin, and the admin's own credential | newest invitee's `createdAt` / `null` (no inviter column) |
| `brand` | `tenant_brands` (after A2) or `tenants.settings.branding` (before) | `updatedAt` / `updatedBy`; before A2 `null` / `null` |
| `banking` | `tenant_bank_accounts`, `status = 'active'` | `activatedAt` / `createdBy` |
| `modules` | `tenant_onboarding` | `modulesConfirmedAt` / `modulesConfirmedBy` |
| `import` | newest `import_runs` row with status `committed` or `committed_with_errors` | its commit time / `createdBy` |
| `capture` | an active `lead_intake_keys` row | `createdAt` / `createdBy` |
| `finish` | `tenant_onboarding` | `completedAt` / `completedBy` |

- **Status is computed from the step's own tables** on every read (D2's last column), never from a flag the
  browser sends. This is the §7.3 rule applied to onboarding: the old wizard announced "branding saved" or "invites
  recorded" from client-side counters. A step that has no data to read (S6's confirmation) stores only that fact.
- **`tenant_onboarding`** (one row per firm) stores what data cannot show: `contractVersion`, per-step `skips`
  (`{reason, by, at}`), S6's `modulesConfirmedAt`/`By`, S2's acknowledgements (D5), `completedAt`, `completedBy`.
- **`POST /tenant/onboarding/steps/:key/skip`** `{reason}`: only for steps D2 marks skippable; 400 `MER-VAL-0001`
  otherwise (*A1:* `profile`, `modules` and `hosting` are not skippable).
  `DELETE` of a skip is a `POST …/unskip` (no `DELETE` grant; the row keeps history in `audit_logs`).
- **No draft state is stored**, on the server or in the browser. A step half-typed and not submitted is lost on
  reload; **bank details and import files are never written to `localStorage`, `sessionStorage` or a URL.**
- **Concurrency:** two admins may run the wizard. Profile and brand writes carry `version` and answer 409
  `MER-RES-0005` on a stale write (`src/common/types.ts:126`); bank accounts are insert-only versions (D8);
  imports are separate runs.
- **Contract versions.** If a later release adds a required step, `contractVersion` rises and the new step
  reports `not_started` for firms already complete; `completedAt` is not cleared, and the app shows "one new setup
  item" rather than re-opening the wizard.
- **Compatibility (stacking rule).** `BrandingService.get().onboardingComplete` (`branding.service.ts:42`), which
  GovX also reads, returns `completedAt IS NOT NULL OR completedViaLegacyFlag OR settings.branding.onboardingComplete
  = true`. *(A2, as built in M6 `1757800000000-AddFirmSetup`.)* M6 marks every existing firm whose legacy flag is true
  with **`completedViaLegacyFlag = true` and `completedAt`, `completedBy` left `null`**: complete, with date and person
  not recorded, because the old wizard recorded neither and the migration time would be an invented date.
  `GET /tenant/onboarding` returns `completedAt: null, completedViaLegacyFlag: true` for such a firm, and the app
  treats it as complete. No live firm is sent back into the wizard.

### D4 — S1 Firm profile: a new table, no vertical vocabulary, registrations by scheme code.

**`tenant_profiles`** (PK `"tenantId"`): `legalName` (`varchar(200)`, required to save), `tradingName`,
`registrations` (`jsonb`, `[{scheme, value}]`), `address` (`jsonb`: `lines[]`, `locality`, `region`, `postcode`,
`country` ISO-2), `contactEmail` (also the `Reply-To` of client mail, ADR 0028 D12.7), `contactPhone` (E.164),
`website` (`https://`), `timezone` (IANA; moves here from `settings.branding.timezone`, which keeps being read as a
fallback), `version`, `updatedAt`, `updatedBy`.

**Registrations.** Core holds a small registry of identifier **formats** keyed by scheme code (for example
`AU-ABN` with its checksum, `AU-ACN`), beside the existing format transforms (`phone_e164`, `country_iso2`,
`import.service.ts:365-405`). **Which schemes a firm is asked for, their labels and whether they are required come
from the pack** (D14: `firmSetup.registrationSchemes`, declared by the AU overlay). Core never shows the word
"ABN"; the pack does. An unknown scheme code in a pack fails the pack load.

`tenants.name` stays the display name; `legalName` is what documents print as the supplier.

*(A1)* **Tax status and the numbers documents print.** The tax invoice prints neither a business number nor a GST
statement today. Counsel's question (Q4) stays open; the contract makes sure the fields exist and that no document
claims what is not recorded:
- `tenant_profiles` gains **`gstRegistered boolean NULL`**: `null` is "not recorded", never "no".
- The firm's business number is a registration (`registrations[]`, scheme from the pack, for AU the overlay's
  business-number scheme). The generation context exposes it as `tenant.profile.registration.<scheme>`.
- Templates gain an optional key **`requiresTrue: string[]`** (one three-part pack-schema change, in the `firmSetup`
  commit): generation refuses unless each named path is exactly `true`, naming the field, like `requires[]`. The
  AU `tax_invoice` declares `requires: ["tenant.profile.registration.<the AU business-number scheme>"]` and
  `requiresTrue: ["tenant.profile.gstRegistered"]`. A firm that is not registered, or has not said, gets a refusal,
  never a document titled "tax invoice". Whether such a firm needs a plain invoice template, and what GST wording a
  registered firm's invoice needs, are `[NEEDS DATA: counsel or the firm's accountant, Q4]`.
- **The registered-agent number on the cost agreement is per agent, not per firm.** The number already lives on the
  user (`users.practitionerCredential` and `practitionerCredentialType`, FR-1.2). The context gains `practitioner.*`,
  read from the user named by the record's promoted `assignedTo`; `cost_agreement` declares
  `requires: ["practitioner.credential"]`, so a matter with no assigned agent, or an agent with no recorded number,
  is refused. The document prints the number as recorded; nothing in it may say "verified" (the platform does not
  check it against the register). `[NEEDS DATA: counsel, Q9: whether the agreement must name the responsible agent,
  and whether the assigned user is that agent]`

Routes: `GET /tenant/profile` (any member: it is printed on documents they generate); `PUT /tenant/profile`
(`firm_admin`), strict audit entry with before/after values (no secrets in this table).

### D4a (A2) — How a firm's registration gets onto a document, and which documents may call themselves a tax invoice

Read 2026-12-18 on Luke's local commits (`103854b`, `397c804`, `3defa1d`): `unprintedRequirements` in
`src/documents/document-generation.service.ts` refuses, with 409 `MER-RES-0007`, a template that requires a
`tenant.profile.registration.*` it does not print as a `{{placeholder}}` anywhere in the template (blocks, header,
footer, file name). The AU overlay 2.15.0 requires `tenant.profile.registration.AU-ABN` and prints it nowhere, so
**every Australian firm's tax invoice is refused today.** The overlay cannot add a block: `blocks` merge by
identity, and a block's identity is its `type` (`identityOf` checks `key`, `type`, `id`, `code`), so an overlay
`keyValue` block would merge into the base's first `keyValue` block rather than add one.

**Ruling 1: the overlay prints the registration in the template's `header`.** `header` and `footer` are plain
strings on the template object, which merges key by key with the overlay winning. No merge-algorithm change, no
schema change, and Luke's check passes unchanged because the placeholder is in the template. The country words
belong in the overlay, which is the country layer.

The AU overlay's `tax_invoice` becomes:

```jsonc
{ "key": "tax_invoice",
  "header": "{{tenant.profile.legalName}}  ·  ABN {{tenant.profile.registration.AU-ABN}}  ·  Tax invoice",
  "requires": ["client.fullName", "paymentsTotal",
               "tenant.profile.legalName", "tenant.profile.registration.AU-ABN"],
  "requiresTrue": ["tenant.profile.gstRegistered"] }      // no "blocks" key at all
```

- **No `blocks` key in the overlay, never `"blocks": []` and never a block.** AU 2.15.0 already omits it; keep it
  so. Measured 2026-12-18 against the compiled loader: `mergeArrays(base.blocks, [])` (`config-pack-loader.service.ts:567-600`)
  runs its identity path, and keyed by `type` it maps every base block sharing a type to the **last** one of that
  type. The base `tax_invoice` then prints its "Total" `keyValue` twice and loses the "Issued to / Email / Invoice
  date / Matter reference" block. An overlay block `{type: "heading"}` collapses the same way. Owen's spec: the
  resolved AU `tax_invoice.blocks` deep-equals the base's.
- **Merge defect, for Luke as its own change:** `mergeArrays` must never collapse base elements that share an
  identity. An empty overlay array returns the base unchanged. If an overlay element names an identity the base holds
  more than once, the pack load fails ("ambiguous identity"). Ten packs' `blocks` arrays depend on this, `cost_agreement`
  included.

- The header repeats on every page, so the number is on every page.
- `requires` restates the base's two entries because an array of strings has no identity and replaces the base's
  array (workspace `CLAUDE.md` §6). `tenant.profile.legalName` is added because the header prints it.
- The value prints as stored, the normalised digits from `registration-formats.ts`. Grouping it for display
  ("12 345 678 901") would need a per-scheme display function in core and is not needed for correctness.
- **Rejected:** an identity key on blocks, so overlays can add one. That changes the merge for every array of
  blocks in ten packs, and a base block with no key would still collapse. It is worth doing only when overlays need
  to add body content, not a line a header already carries. **Also rejected:** a core-composed
  `registrationLine`. It needs a new context path and a change to the printed-placeholder check, and it saves the
  overlay one string.

**When the firm is registered for GST, the document prints:** the title "Tax invoice" (base heading and the
overlay's header), the firm's legal name, and its ABN, then the base body as today. **No GST line and no GST
amount are printed now.** Whether the firm's fees include GST, and how an amount must be shown, stays with counsel
(Q4) `[NEEDS DATA]`. Until then the document states only facts the firm recorded. Whether to let firms issue it
before counsel answers is an operator decision (Q11; recommended: yes, because nothing on it is false, and it is
named in §4 as incomplete).

**Ruling 2: no tax invoice without a declared and printed registration, in any country.**
- The **base** `tax_invoice` gains `"requiresTrue": ["tenant.profile.gstRegistered"]`.
- Core adds one rule to `unprintedRequirements`: a template whose `requiresTrue` names
  `tenant.profile.gstRegistered` must also require **and** print at least one `tenant.profile.registration.*`.
  Otherwise 409 `MER-RES-0007` with `details.reason: "no_registration_declared"`. This is a check at generation, not at
  pack load, because the base pack is legitimately incomplete until an overlay declares its scheme.
- So base, CA, UK and NZ firms get `MER-RES-0007` on `tax_invoice` until their overlay declares a scheme, adds it to
  `firmSetup.registrationSchemes`, and prints it in its header, as AU does. Core knows `AU-ABN` and `AU-ACN` only
  (`registration-formats.ts:39-40`). Each other country needs a format added in core and a scheme declared in its
  overlay: `[NEEDS DATA: counsel per country on which number a tax invoice must show]`.
- Whether CA, UK and NZ firms need a plain invoice that claims no tax status is an operator decision (Q12;
  recommended: not now. No firm is pinned to those overlays `[UNVERIFIED: re-check the operator's country-pack list
  before relying on this]`, and a neutral template is a two-line pack change when one is).
- Loader check, added: a template that requires a `tenant.profile.registration.*` and prints it nowhere fails the
  pack load. That is the case AU 2.15.0 is in today, and it is always an authoring error. The generation-time check
  stays as the backstop.

**Version bumps:** base `immigration` 2.16.0 → 2.17.0 (`requiresTrue` on `tax_invoice`). Every overlay is bumped as
well, because an overlay row stores the resolved base and upgrades only on its own version
(`config-pack-loader-overlay-upgrade.spec.ts`): AU 2.15.0 → 2.16.0 (the header and `requires` above), CA, UK and NZ
2.10.0 → 2.11.0 (no content change). **Schema impact: none.** `requiresTrue`, `header` and `firmSetup` already exist
(`397c804`).

**Ruling 3: the two error codes are accepted as built.**
- `MER-VAL-0007` `DOCUMENT_FIRM_FACTS_MISSING`, HTTP 400: a fact about the firm the firm has not given.
  `details.facts[]` holds one entry per fact, each with a neutral `reason`: `registration_not_saved` (with `scheme`,
  `label`), `firm_detail_not_saved` (with `field`), `gst_registration_not_answered`, `not_gst_registered` or
  `firm_fact_not_confirmed`. The firm fixes these in setup, not on the record.
- `MER-RES-0007` `DOCUMENT_TEMPLATE_NOT_PRINTED`, HTTP 409: an authoring fault in the pack, which the firm cannot
  fix. `details` carries `templateKey`, `notPrinted[]` and, from Ruling 2, `reason`: `registration_not_printed` or
  `no_registration_declared`.
- Neither number is claimed by any ADR (grep of `docs/adr`, 2026-12-18).

### D5 — S2 Hosting acknowledgement: collected only when the disclosure is complete, and the gate for importing real data *(A1: proposed as not required for completion, Q8)*.

ADR 0029 D4 requires the firm's onboarding screen to collect an acknowledgement of the hosting disclosure,
"recorded the way assent is recorded, with `isSignature: false`", and **only when `GET /tenant/hosting` reports
`complete: true`**. This ADR supplies the write:

- **`POST /tenant/hosting/acknowledgements`** (`firm_admin`) with `{disclosureVersion, sha256}` of exactly the text
  shown. The server refuses (409) unless `disclosureVersion` and `sha256` match what `GET /tenant/hosting` serves now
  and `complete` is true. Stored on `tenant_onboarding.hostingAcknowledgements` (`[{disclosureVersion, sha256,
  userId, email, at, ip, userAgent}]`), with a strict audit entry; the response carries **`isSignature: false`**
  (workspace `CLAUDE.md` §7.4).
- While `GET /tenant/hosting` does not exist or answers `complete: false`, S2 reports `blocked`
  (`hosting_disclosure_incomplete`), the wizard says "the hosting notice is not ready", **and S7 stays blocked**.
- **The import commit refuses** (409 **`MER-TENANT-0015`** `TENANT_HOSTING_NOT_ACKNOWLEDGED`, *A1: taken*) for a
  firm with no acknowledgement of the current disclosure version. **Dry runs are allowed before it** (they write
  only an `import_runs` plan with codes and column names, no record).
- *(A1)* **The check, named.** `HostingAcknowledgementService.isCurrentAcknowledged(tenantId): Promise<{ acknowledged:
  boolean; reason: 'disclosure_not_served' | 'disclosure_incomplete' | 'not_acknowledged' | null }>`. `ImportService`
  calls it once per commit request, before `import.commit_started`; the 409's `details.reason` carries `reason`.
  While `GET /tenant/hosting` is not built it answers `{acknowledged: false, reason: 'disclosure_not_served'}`, so
  **every commit is refused everywhere until ADR 0029 ships**, dev and the demo firm included.
- *(A1)* **The one switch.** `IMPORT_HOSTING_GATE` (`on` | `off`), default `on`, read at boot. Set to `off` **only on
  the dev service** (`meru-core-api-dev`, a structure-only database with no real client data) by Jonas on the
  operator's written instruction, so the HubSpot rehearsal can run. With `off`, every commit's response and its
  `import.commit_started` entry carry `hostingGate: "off"`, boot logs a warning, and `/health/capabilities` reports
  it. Never `off` on a service whose database holds real client data; Owen's spec asserts the default.
- *(A1)* **Completion (proposed, operator decision Q8):** S2 is **not** required for `POST /tenant/onboarding/complete`
  and cannot be skipped. A firm can finish setup and use the product with records it types by hand; it cannot bulk
  import until it has acknowledged. Recommended because otherwise no firm can finish setup until ADR 0029 ships. This is the only place in this ADR where the operator's "real data only once the legal
  blockers are closed" becomes code; the rest (agreement signed, restore tested, readiness runbook) is operational
  and is not checked here.

### D6 — S3 Team and practitioners: the existing routes, failures shown per row.

- Each invitee is one `POST /iam/users/invite`, sent when the admin presses "Invite" on that row, not batched at the
  end. The row shows the server's answer: `inviteSent: true`, `inviteSent: false` ("recorded, email not
  delivered"), or the error. Nothing is counted client-side.
- A practitioner credential travels on the invite (`practitionerCredential`, `practitionerCredentialType`, both or
  neither, `invite-user.dto.ts:64-89`). The admin's own credential is set with `PATCH /iam/users/:id`. **Recorded,
  not verified** (`invite-user.dto.ts:66-71`): the UI never shows it as confirmed. The list of credential types and
  their labels comes from the pack (D14), not from core.
- Invitation links go by email only; the wizard never shows one (ADR 0028 C3 applies to firm admins' invites too
  once the partner tier is live).

### D7 — S4 Brand: exactly what ADR 0028 D12 allows, nothing more.

`GET /tenant/branding` returns `{effective, partnerDefaults, firmOverrides, allowedOverrides, version}`; the step
renders controls **only** for `allowedOverrides` and shows the rest as "set by <partner product name>". Saving is
`PUT /tenant/branding` with `version`; logo files go first through `POST /tenant/brand/assets` (PNG, JPEG, WebP or
ICO by magic bytes, ≤ 1 MiB, no SVG) and the brand row names the asset id. The database refuses anything outside
the partner's bounds (`app.enforce_brand_bounds()`, 0028 D12.8), so the UI hiding a control is convenience, not
control. The preview is client-side (Elena). **No brand field can hide or reword the hosting notice or any honesty
label** (0028 D12.1).

*(A1)* **Before ADR 0028 Release A2** there is no `tenant_brands`, no bounds and no asset route. S4 then saves through
today's `PUT /tenant/branding` (`settings.branding`, which A2's M5 copies forward) and the step does not wait.

*(A1)* **When no storage driver is configured** (dev today: `StorageDriverRegistry.available()` is empty, and an
upload answers 503 with `unavailableReason: 'storage_not_configured'`, `storage.service.ts:139-144`), S4 is **not**
`blocked`: names and colours still save. `GET /tenant/onboarding` returns, on the `brand` step,
`unavailable: [{ part: "logo", reason: "storage_not_configured" }]`, computed from `available()` on every read; the
UI disables the logo control and says "Logo upload is not available yet", never a spinner or a silent failure. The
step's status follows D3 regardless. The same field is how any step reports a part it cannot offer.

### D8 — S5 Banking details: a versioned, encrypted table; last digits only on screen (A1); printed on the documents that need them; every change announced.

**Table `tenant_bank_accounts`**, insert-only per version:

| Column | Rule |
|---|---|
| `id`, `"tenantId"` | |
| `purpose` | `operating` or `client_money`, generic regulated-practice terms; the pack labels them and says which templates print which (D14) |
| `label`, `accountName`, `bankName`, `country` (ISO-2), `currency` (ISO 4217) | clear text: shown on lists |
| `scheme` | a core format code (`AU-BSB`, `IBAN`, `SWIFT-BIC`, …), the same registry pattern as D4; the pack says which are offered |
| `displayHint` | clear text, **masked** (for example `062-*** ****1234`): what every list shows |
| `detailsCiphertext` | the full scheme fields (for example BSB and account number), encrypted as below. Never returned by a list or a `GET` |
| `keyId` | which key encrypted it |
| `status` | `pending` → `active` → `superseded` \| `deactivated`; `pending` → `cancelled` |
| `supersedesId` | the version this replaces |
| `effectiveAt` | when a `pending` version becomes printable (D8 "Change rules") |
| `createdBy`, `createdAt`, `createdIp`; `activatedAt`; `cancelledBy`, `cancelledAt`; *(A2)* **`deactivatedBy`, `deactivatedAt`, `deactivateReason`** (10–500 characters, required by the route), and **`supersededAt`** | each set by the one operation that moves the status there; the no-`UPDATE` trigger allows only `status` and these columns to change |

Constraint: at most one `active` and one `pending` row per `("tenantId", purpose)` (partial unique indexes).
No `UPDATE` of `detailsCiphertext`, `scheme`, `accountName` or `purpose` after insert (trigger); a change is a new row.
*(A2)* M6 as built (`1757800000000`) has no deactivation or supersession columns. If M6 has not run on any shared
database, Luke adds them to M6 in place; if it has, an additive migration adds them, and its `down()` drops them
(losing only deactivation reasons recorded since) `[UNVERIFIED: whether M6 has run on dev; Luke checks
`migrations` on meru-dev first]`.

**Encryption.** AES-256-GCM through `credential-cipher.ts`, **extended additively** with a `keyId` in the envelope
and **associated data** `"bank-account:" + tenantId + ":" + id`, so an envelope moved to another row or another
tenant fails authentication instead of decrypting. Key: `CREDENTIALS_ENCRYPTION_KEY` (already required at
production boot), key id `1`; existing connector envelopes (no `keyId`) keep decrypting as key `0`
`[UNVERIFIED: whether plan item 1.8 will choose a key ring that should own this instead; if it does, bank details
adopt it and re-encrypt in one job]`. **What this protects against:** a database dump or backup leaving the
building (the full production dump in `_backups/` is the live example, plan 0.5). **What it does not:** anyone
running code in the API process, which decrypts for every invoice. Say so in the security page, not "bank-grade".

**Who may do what.**

| Actor | Can |
|---|---|
| `firm_admin` | list (masked); add; replace (new version); deactivate; cancel a pending version. *(A1)* **No reveal** until step-up exists (below): the screen shows the last digits only, and a correction is a replacement (a new, versioned row) |
| `staff` | list (masked); generate documents that print the active account |
| `client` | sees the details only on a document generated for a record they own (`DocumentAccessService.assertOwnsEntity`, `document-generation.service.ts:305-307`). That is intended: the client is being asked to pay into it |
| partner (`meru_partner`) | **nothing**: no privilege on the table |
| grant viewer (`meru_grant_reader`) | **nothing**: no privilege on the table (like `tenant_merchant_accounts`, ADR 0028 W3); the banking screen says "not available during supervised access" |
| Meru admin | nothing in-app except under `runAsGod` for support, CRITICAL audit, masked; **no in-app reveal** |

**Change rules (invoice-redirection fraud).**
1. Every add, replace, deactivate, cancel and reveal writes a strict audit entry **before** the change, and fails if
   it cannot.
2. Every add, replace, deactivate and cancel queues, **in the same transaction**, an email to every active
   `firm_admin` of the firm, naming who, when, from which IP, and the masked old and new hints.
3. **The first account for a purpose is `active` at once** (nothing to redirect from). **A replacement is
   `pending` until `effectiveAt = now() + 24 hours`**; until then documents print the previous active version, and
   any firm admin may cancel it. A sweep activates due rows (it needs the job tick, plan 0.4). The 24-hour wait is
   the operator's to confirm (Q2); with 0 hours rules 1 and 2 still hold.
4. Routes: `GET /tenant/bank-accounts`; `POST /tenant/bank-accounts`; `POST /tenant/bank-accounts/:id/replace`;
   `POST /tenant/bank-accounts/:id/deactivate`; `POST /tenant/bank-accounts/:id/cancel`. All ✱ new. *(A1)* **No
   reveal route is mapped** in this release (a request is the router's 404).
5. *(A1)* **"First account" means the firm has never had a row for that purpose in any state but `cancelled`.**
   Deactivating and adding again is a replacement, pending 24 hours, so it cannot be used to skip the wait.

*(A1)* **What the request carries: Anton's rulings of 2026-12-17.** One named DTO per scheme, typed fields, never a
combined string. This release offers one scheme:

```jsonc
// POST /tenant/bank-accounts   and   POST /tenant/bank-accounts/:id/replace
// CreateBankAccountDto { purpose, label, accountName, bankName?, currency, scheme, auBsb }
{ "purpose": "operating", "label": "Main account", "accountName": "Acme Migration Pty Ltd",
  "bankName": "…", "currency": "AUD", "scheme": "AU-BSB",
  "auBsb": { "bsb": "062000", "accountNumber": "12345678" } }   // AuBsbAccountDto
```

- `bsb`: a JSON **string** of **exactly 6 digits**. `accountNumber`: a JSON string of **5 to 10 digits**. No spaces,
  hyphens or other characters (the UI strips them before sending). A JSON number is refused, because a leading zero
  would be lost. `scheme` must be one the tenant's pack offers (`firmSetup.bankSchemes`) and one core has a typed DTO
  for; today only `AU-BSB`.
- **A combined value is refused:** any field holding more digits than its rule allows fails its own rule, and any
  extra key (`details`, `account`, `bsbAccount`) fails `forbidNonWhitelisted`. 400 (the validation code the exception filter assigns, `MER-VAL-0001` today,
  `http-exception.filter.ts:23`) with a fixed message naming the field ("bsb must be exactly 6 digits"), never the value.
- **No card-data-guard exemption.** The bank-account routes call the guard (`CardDataGuardService`, ADR 0026 §4) on
  **each field on its own**, like every other write. A 6-digit or 5-to-10-digit field can never match the detector's
  13-to-19-digit Luhn rule (`src/common/card-data-detector.ts:65`), so the measured ~9.9% false flag, which came from
  a BSB and account number **joined** into one run, cannot occur. Typed fields fix it; an exemption is not needed.
  The earlier "exempt plus label" proposal is withdrawn. Free text everywhere else stays scanned as today.
- **The masked hint** stored in `displayHint` and shown on every list, email and audit entry: the last 3 digits of the
  BSB and the last 4 of the account number (`BSB ***-000, account ****5678`).

*(A1)* **Where the digits must never reach.** Each is a spec:

| Surface | Rule |
|---|---|
| Audit context | bank-account id, purpose, `displayHint`, actor, IP. Never `bsb`, `accountNumber` or ciphertext. The guard's own audit context records `detector` only |
| Logs | no logger call receives the DTO, the decrypted details or the ciphertext; a grep spec over `TenantBankAccountService` and `DocumentGenerationService`. No request body is logged anywhere today (grep 2026-12-18); that stays true |
| Validation errors | fixed messages naming the field; no `$value` placeholder in any bank DTO message; the exception filter never echoes the request body |
| Decryption errors | a code (`bank_details_unreadable`) and the row id, never envelope bytes |
| Search index | `tenant_bank_accounts` is never indexed. **A filed invoice PDF is not text-indexed:** filing goes through `DocumentsService.upload`, which does not call `DocumentHubService.indexDocumentForSearch`, and that method indexes name, file type, metadata and an AI summary of those three, never file bytes; no text extraction exists (`document-hub.service.ts:200-230, 321`, grep 2026-12-18). Rule: generation puts no `tenant.bank.*` value into a filed document's `name` or `metadata`, and sets `metadata.printsBankDetails: true` |
| AI | a document with `metadata.printsBankDetails: true` is never sent to an AI provider: `POST /documents/:id/analyze` and the search summary skip it `[UNVERIFIED: which analyze path reads file bytes; Luke greps and gates each]` |
| Exports | `GET /crm/entities/export`, `GET /payments/export`, `POST /audit/logs/export`, `POST /analytics/reports/:id/export` read no bank table; a spec asserts only `TenantBankAccountService` and `DocumentGenerationService` inject the `TenantBankAccount` repository. The only place the full digits leave the API is a generated document, by design, under its existing access rules |
| Email | change notices carry `displayHint` only |
| Browser storage and URLs | never (D3) |

*(A1)* **Reveal, specified for later, not built now.** It ships only with a step-up that proves a **fresh** second
factor, never a session property:
- `POST /tenant/bank-accounts/:id/reveal` with body `{ "code": "123456" }` (`firm_admin`, the caller's own TOTP).
- Wrong code **or** a code whose time step this user has already used for any purpose: 401 `MER-AUTH-0005` (one code
  for both, so the answer is not an oracle). No MFA enrolled: 403 `MER-AUTH-0004`. Under a grant or impersonation:
  403 `MER-AUTH-0017`.
- Replay needs a per-user record of the last accepted time step, written atomically (`UPDATE … WHERE "lastMfaStep" <
  :step`), which does not exist today (grep 2026-12-18: no replay record).
- Rate limits: the route joins `MfaAttemptLimitInterceptor`'s set (wrong codes, per account and source), and at most
  10 successful reveals per user per 24 hours, then 429 `MER-RATE-0001`.
- Strict audit entry before the details are returned; every firm admin emailed.
- It needs its own amendment and Anton's review before it is built.

**On documents.** `DocumentGenerationService.buildContext` gains `tenant.profile.*` (D4) and, **only when the
template's JSON references `tenant.bank.`** (the same test it already applies to `paymentsTotal`, `:179`),
`tenant.bank.<purpose>.*` decrypted from the `active` row. Templates that print bank details list them in
`requires[]`, so a firm with no account gets a refusal naming the missing field, never an invoice with a blank
account number (`meru-core/CLAUDE.md` §5.2). Every generation that decrypted bank details writes an audit entry
naming the template, the record and the bank-account row id printed. Which templates print which purpose is pack
data (D14): proposed, `tax_invoice` and `cost_agreement` print `operating`; client deposits and the client-money
account are a counsel question (Q3).

*(A1)* The card-data guard question that stood here is closed by Anton's ruling above: typed fields, each scanned,
no exemption.

**Card payments stay out.** No checkout, no stored card, no payment link here. ADR 0021 decides those later.

### D9 — S6 Modules: the existing route; the country is shown, not chosen *(A1)*.

- **Modules** are saved with `PUT /tenants/me/entitlements`, modules only. A `country:` entry is refused (ADR 0037
  D1); the derived entry the `GET` returns is sent back unchanged or not at all `[UNVERIFIED: whether the PUT's
  complete-state semantics require the derived entry to be echoed; Luke checks and the UI follows]`. A module the plan
  does not cover returns the server's 400 naming it, shown as is.
- **The country** is displayed read-only from the firm's pin, with "set when your firm was created; ask your
  provider to change it". It is never an input.
- **The confirmation:** `POST /tenant/onboarding/steps/modules/confirm` (`firm_admin`, no body) sets
  `tenant_onboarding.modulesConfirmedAt` and `modulesConfirmedBy`, with an audit entry. S6 is `saved` once it is set.
  Changing modules later does not clear it.
- AI modules are shown as "not connected" (the operator ships without AI first; ADR 0029 D5).

### D10 — S7 Import: the pack's mappings, a stored and audited plan, commit through the record service.

**The contract, end to end.**
1. `GET /integrations/import/mappings` lists what the pack offers (D14 adds HubSpot mappings).
2. **Dry run:** `POST /integrations/import/:mappingKey` (no `commit`) now also creates an **`import_runs`** row:
   `id`, `"tenantId"`, `mappingKey`, `packCode`, `packVersion`, `fileSha256`, `fileName`, `rowCount`, `creates`,
   `updates`, `skips`, `unmappedColumns`, `missingColumns`, `errors` (`[{row, code, column}]`, **codes and column
   names only, never cell values**), `status: planned`, `createdBy`, `createdAt`, `expiresAt` (24 h). The response
   is today's plan plus `importRunId`. **The file is not stored**; it stays on the firm's machine. *(A1)* A dry run
   is allowed before S2 is acknowledged.
3. **Commit:** `POST /integrations/import/:mappingKey?commit=true&importRunId=<id>` with the **same file**. The
   server refuses with 409 unless the run is the caller tenant's, `planned` or `committing`, unexpired, and the
   file's SHA-256, the mapping key and the pack version all match the run. So what commits is the plan that was
   reviewed, which today's code only claims. Without `importRunId` the old one-call behaviour continues for one
   release (the existing settings import screen), still writing a run row and audit entries, and logs a
   deprecation warning.
4. **Writes go through the record service**, not around it: each create calls `CrmService.createEntity`, each
   update `CrmService.updateEntity`, with the importing admin as the `Actor`. Imported people get `subjectEmail`,
   workable records get their default status, every record is indexed for search, record numbers are claimed as
   today, and updates obey every rule a `PATCH` obeys (pack `lockedWhen`, ADR 0030's gate). An import must not be a
   way around those.
5. **Progress and resume.** Rows are committed in chunks of 200; after each chunk the run records
   `committedThroughRow`, `created`, `updated`, `failed`. A dropped request leaves `committing` with honest
   counts; re-sending the same commit continues after `committedThroughRow`. Final status `committed`, or
   `committed_with_errors`. `[UNVERIFIED: Render's request timeout for a 5,000-row commit; chunking makes the
   answer non-critical]`
6. **Audit:** one strict entry before the commit starts (`import.commit_started`: run id, mapping, file hash, row
   count, actor) and one after (`import.committed`: counts). Not one per row.
7. **Errors:** row errors carry a code and the column, never the value; database errors are mapped to codes (a
   unique violation becomes `duplicate`), never passed through. *(A1)* **Still violated at
   `import.service.ts:436`** (`row.errors.push(err instanceof Error ? err.message : String(err))`): a Postgres
   unique violation's message names the key **and its value**. **Fix for Luke:** a function `importErrorCode(err)`
   mapping `QueryFailedError` by SQLSTATE (`23505` → `duplicate`, `23502` → `missing_value`, `22001` →
   `value_too_long`, `22P02`/`22007`/`22008` → `invalid_value`, `23514` → `rejected_by_rule`), the record service's
   own refusals by class (the payment gate → `payment_gate`, a `lockedWhen` refusal → `field_locked`, a 403 →
   `forbidden`), anything else → `write_failed`; push `{row, code, column}` (column from the constraint or the
   exception where known, else `null`); log the run id, row number and SQLSTATE only, never `err.message` or
   `err.detail`. A spec feeds a duplicate email and asserts no `@` anywhere in the response, the run row or the log. `GET
   /integrations/import/runs/:id/errors.csv` returns row number, column and code, so the admin fixes their own file.
8. **Gates:** S2 acknowledged for a commit (D5); `firm_admin` only (as today, `integrations.controller.ts:170`);
   5,000 rows per file (a bigger export is split; the UI says so).
9. *(A1)* **Roles on the run routes:** `GET /integrations/import/runs`, `GET /integrations/import/runs/:id` and
   `GET /integrations/import/runs/:id/errors.csv` are **`firm_admin` only**, the same as the import itself, under
   `PolicyGuard`. A run of another tenant is 404 by RLS. `platform_admin` has no route here.

**Mapping language extensions** (one three-part pack-schema change, `meru-core/CLAUDE.md` §4.2: Zod,
`packs:schema`, the loader's key list; additive, existing mappings unchanged):

| Extension | Why | Rule |
|---|---|---|
| `fields[].aliases: string[]` | HubSpot export headers are property **labels**, which a portal can rename and which follow the exporting user's language | first header present wins; the plan reports which alias matched |
| `fields[].valueMap: {source: target}` | lifecycle stage, lead status and deal stage values must become the pack's status vocabulary | **an unmapped value is a row error, never a default** (workspace `CLAUDE.md` §16 lesson: a plausible default is a claim) |
| transform `user_by_email` | "Contact owner" must become `assignedTo`, a user id | looked up in the caller's own tenant only (RLS); an unknown owner leaves `assignedTo` empty with a row **warning**, because a wrong owner is worse than none |
| mapping `rowFilter` (JsonLogic over the mapped row) | one HubSpot contacts file holds both leads and customers | evaluated by `RuleEvaluatorService`, no `eval`; a filtered row is `skip` with code `filtered`, not an error |
| mapping `dedupeMode: 'all' \| 'first'` (default `'all'`, today's behaviour) | match on email when present, else on the source record id | `'first'`: the first `dedupeOn` key with a value decides |

**Day-one HubSpot mappings** (pack authoring, separate commit, version bump; every column name
`[UNVERIFIED: against a real export from the first firm — NEEDS DATA: a sample HubSpot contacts and deals export]`):
- `hubspot_contacts_leads` → `lead`, `rowFilter` lifecycle stage is not customer: First Name, Last Name, Email
  (lowercase), Phone Number (`phone_e164`), Lead Status → `status` (`valueMap`), Contact owner → `assignedTo`
  (`user_by_email`), Record ID → `verticalAttributes.importSourceId`, Original Source, Create Date (`date_iso`),
  Lifecycle Stage; `dedupeOn: ['email','importSourceId']`, `dedupeMode: 'first'`.
- `hubspot_contacts_clients` → `person`, `rowFilter` lifecycle stage is customer; same fields, no `status`.
- `hubspot_deals` → `lead`: deal name, stage (`valueMap`), amount, owner, and the associated contact's email
  `[UNVERIFIED: that a deals export carries it]`; without an email the row is an error (ADR 0011: never a nameless
  record).
- `leads_csv` and `clients_csv` stay as they are, as the spreadsheet route.

**Not day one, said plainly to the partner:** notes, emails, calls, meetings, tasks and companies from HubSpot
(plan 2B: companies and notes are L); ongoing sync; HubSpot's API. Each needs its own decision.

### D11 — S8 Website form: the existing intake keys.

The step creates a key through `POST /intake/keys` (`firm_admin`) and shows the embed snippet for `POST
/intake/leads`; leads land as `lead` records with their channel and campaign. Nothing new in core. The partner's
host (ADR 0028 D12) is the snippet's origin. The form's consent text is the firm's (ADR 0017) and goes through Ruth.

### D12 — S9 Finish.

`POST /tenant/onboarding/complete` (`firm_admin`) refuses with 409 **`MER-TENANT-0014`**
`TENANT_ONBOARDING_INCOMPLETE` (*A1: taken*; 0015 is D5's, 0016 is ADR 0037's, 0017 is ADR 0028 D13.1's), listing
in `details.steps` the required steps not `saved` (from `OnboardingService.statusFor`); otherwise sets `completedAt`/`completedBy` and writes an audit entry. Skipped steps stay
listed on the firm's settings page as "not set up", with what each costs (no banking: invoices and cost agreements
cannot be generated).

### D13 — Tenancy, per new table and per query (rule 5).

Every new table has `"tenantId"`, `ENABLE` + `FORCE` row-level security, an explicit `tenant_isolation` policy, and
an explicit grant statement for each runtime role (ADR 0028 §6 "Explicit grants"):

| Table | `meru_app` | `meru_partner` | `meru_grant_reader` |
|---|---|---|---|
| `tenant_profiles` | `SELECT, INSERT, UPDATE` | none | `SELECT` + W6 (the firm's app shows it under a grant) |
| `tenant_onboarding` | `SELECT, INSERT, UPDATE` | none | `SELECT` + W6 |
| `tenant_bank_accounts` | `SELECT, INSERT, UPDATE` (the trigger blocks updates to the encrypted and identifying columns) | **none** | **none** |
| `import_runs` | `SELECT, INSERT, UPDATE` | none | `SELECT` + W6 (no cell values are stored) |

If ADR 0028 B1/B2 have not shipped when M6 runs, the restricted roles do not exist yet; M6 grants `meru_app` only,
and M2/M3 add the restricted grants above (the same rule 0028 §6A row 4 uses).

| Query | Binding row (0028 D2) | Pool | What decides in the database | App check on top |
|---|---|---|---|---|
| Firm admin reads or writes onboarding, profile, bank accounts, import runs | 9 | app | `tenant_isolation` (`USING` and `WITH CHECK`); the bank-account trigger | `firm_admin` (staff: masked list and profile read); strict audit on every write and reveal |
| Import commit | 9 | app | `tenant_isolation` on `universal_entities`, `import_runs`, `tenant_record_counters` | run belongs to the caller's tenant; file hash; S2 acknowledged |
| `user_by_email` lookup | 9 | app | `tenant_isolation` on `users`: only the firm's own users can match | — |
| Document generation printing bank details | 9 | app | `tenant_isolation` on `tenant_bank_accounts` | `assertOwnsEntity` for a `client` caller (as today); audit naming the row printed |
| Pending-account activation sweep | `runTenantBoundSweep` per firm (row 9) | app | `tenant_isolation` | `kind = 'firm'`; one audit entry and admin email per activation |
| Partner reads anything here | — | partner | **no privilege** on any of the four tables | partner console shows only `firm_usage_snapshots` (0028 D4) |
| Read under an access grant | 4 | grant | W6 on the verified context; **no privilege on `tenant_bank_accounts`** | read-only; reveal is a `POST` and is refused |
| Meru admin support | 8 under `runAsGod` | app, bypass | bypass, CRITICAL audit first | masked only; no reveal route for `platform_admin` |

### D14 — What is pack data and what is core (workspace `CLAUDE.md` §7.1)

**Core knows:** a firm profile with registrations by scheme code; a bank account with a generic purpose
(`operating`, `client_money`) and a scheme code; format validators for those codes (like `phone_e164`); an import
engine; nine step keys.

**The pack says** (new optional top-level key **`firmSetup`**, a three-part schema change, combined with D10's
mapping extensions in one commit):
`registrationSchemes[]` (`{scheme, label, required}`; the AU overlay declares its business number scheme),
`bankSchemes[]` (`{scheme, label}`), `accountPurposes[]` (`{purpose, label, printedBy: [templateKey]}`),
`practitionerCredentialTypes[]` (`{type, label}`; where the UI gets `marn` today is `[UNVERIFIED]`), and
`stepCopy` (labels and help text per step key). Plus the HubSpot `importMappings[]`, and the `tax_invoice` and
`cost_agreement` blocks that print `tenant.profile.*` and `tenant.bank.*`. **No visa, subclass, register or
regulator name appears in `src/`.**

---

## 3. Options rejected

| Option | Why not |
|---|---|
| **Keep the wizard as the signup flow** (creates the tenant and its admin) | Conflicts with ADR 0028 G2: the partner creates the firm and the first admin arrives by emailed invitation; a wizard that mints tenants is a second provisioning path |
| **Hold all wizard state in the browser and save at the end** (today) | Lost on reload; one failure loses the rest; it is how four steps came to "save" nothing while the screen said they had |
| **One `PUT /tenant/onboarding` with the whole wizard** | Mixes data with different owners and risks into one write; one invalid field loses everything; `POST /tenants/onboard` once existed only in the frontend's imagination (`page.tsx:158-164`) |
| **A stored `done` flag per step, set by the client** | It can say "saved" when nothing was; status must come from the data |
| **Bank details in `tenants.settings`** | Read on every tenant load, next to secrets the partner login is denied (0028 W3); no versioning, so no answer to "which account did that invoice print"; no column-level grant |
| **Bank details in clear text** | A dump or backup copy carries every firm's account numbers |
| **Envelope without associated data** (today's cipher as is) | A ciphertext copied to another row or tenant decrypts cleanly |
| **Apply a bank-details change immediately** | Leaves no window for the real admins to see an email and stop a fraudulent change before the next invoice |
| **Store the import file for resume** | A second copy of up to 5,000 people's personal data, with its own retention problem; the hash binds the commit to the plan instead |
| **A firm-defined column mapper** (the firm maps any column to any field) | Firms would write arbitrary `verticalAttributes` keys that no pack declares and no screen renders; whether firms get custom fields is an open operator decision (plan, Decision 5). Until then: pack mappings plus the unmapped-columns report |
| **HubSpot API sync for day one** | An OAuth connector and ongoing sync are a product of their own; a one-time export covers "replace HubSpot" on day one |
| **Pack-authored validation regexes for registration and bank numbers** | Cannot express checksums; a pack regex is a denial-of-service vector; a typo would silently accept garbage that prints on invoices |
| **Keep the payments and storage steps** | One is a platform concern, the other an undecided product (ADR 0021) |

---

## 4. Consequences

**Good.** A firm can set up over several sittings and devices; every screen tells the truth about what is saved;
imported records behave like records created by hand (searchable, owned, numbered, rule-checked); an import is
audited and commits exactly what was previewed; bank details are encrypted, versioned, announced and never visible
to a partner; real client data cannot be imported before the hosting notice is acknowledged.

**Unpleasant, stated plainly:**
- **S2 blocks every import commit until ADR 0029's `GET /tenant/hosting` ships with `complete: true`** (A1: and, if
  the operator accepts Q8, only imports; firms can finish setup and type records by hand). This is deliberate; it is
  on the critical path for the first firm's HubSpot move.
- **Imports get slower**: each row now goes through the record service (one transaction, a search-index write).
- **A bank-account change takes 24 hours to reach invoices** (if Q2 is accepted), and every change emails every
  firm admin.
- **Bank-details encryption protects copies of the database, not the running API.**
- **HubSpot column names are unverified until a real export is read**; the first firm's import may need a pack
  patch release.
- **Notes, activity history and companies are not imported on day one.** The partner must be told before a firm
  switches off HubSpot.
- **Tax invoices still lack whatever Australian law requires beyond what this ADR prints** until counsel or an
  accountant says what that is (Q4).
- The existing settings import screen keeps working without `importRunId` for one release, so its commits are bound
  to the plan only once it adopts the run id.

---

## 5. What would make this wrong later

| Trigger | What reopens |
|---|---|
| Firms need fields the pack does not declare (custom fields decided "yes") | D10's "pack mappings only"; a firm-defined mapper becomes possible |
| Card payments ship (ADR 0021) | D8's "no checkout"; a payments step returns |
| Plan item 1.8 picks a key ring for documents | D8's key; bank details move to it with a re-encryption job |
| Imports routinely exceed 5,000 rows or time out despite chunking | D10: imports become queued jobs with the file held briefly, encrypted, with its own retention |
| Fraud attempts on bank changes, or firms object to the wait | D8 change rules: second-admin approval, or a different wait |
| A second country | D14: its overlay declares its schemes; core gains only format validators, never labels |
| ADR 0029's disclosure becomes a contract-only acknowledgement | D5: S2 changes from required to informational, and the import gate moves with it |
| HubSpot API access is demanded | a connector ADR; D10 stays the file path |

---

## 6. Implementation order, for Luke

Each row: migration → entity registration → services → routes → specs → Owen. Rollback is the reverse.

| # | What | Depends on | Rollback |
|---|---|---|---|
| 1 | **M6 `1757800000000-AddFirmSetup`** *(A2: the timestamp is kept; ADR 0028's M1 takes the next free one)*: `tenant_profiles`, `tenant_onboarding`, `tenant_bank_accounts` (with its trigger and partial unique indexes), `import_runs`; ENABLE + FORCE, `tenant_isolation`, grants to `meru_app` only; `completedAt` set for firms whose legacy `onboardingComplete` is true; `timezone` copied from `settings.branding.timezone`. Register in `ALL_MIGRATIONS`, `ALL_ENTITIES` (`TenantProfile`, `TenantOnboarding`, `TenantBankAccount`, `ImportRun`) and `MigrateService.rlsMigrations` (these are tenant tables; confirm the dynamic loop covers them, else list them) | *(A1)* **nothing in ADR 0028**: M6 references no `kind`, `partnerId` or D12 table; timestamp taken at build time, the next free above the newest file in `src/migrations/` | M6 `down()` (§7) |
| 2 | `credential-cipher.ts`: `keyId` and associated data, additive; connector envelopes without `keyId` still decrypt | — | revert; no stored data uses the new form yet |
| 3 | Pack schema: `firmSetup` and the D10 mapping extensions (Zod, `npm run packs:schema`, loader key list, `config-pack-loader.service.spec.ts`) | — | revert the commit; packs omitting the keys still load |
| 4 | `ImportService`: run rows, hash binding, chunked commit through `CrmService`, coded errors (the `:436` fix), audit, **the S2 gate in the same release** (`isCurrentAcknowledged`, refusing every commit until ADR 0029 ships, and the `IMPORT_HOSTING_GATE` switch), the new transforms | rows 1, 3; the gate's service stub from row 5 | revert; `import_runs` rows stay as history |
| 5 | Services and routes: `TenantProfileService` (`/tenant/profile`), `HostingAcknowledgementService` (`/tenant/hosting/acknowledgements`, needs ADR 0029's register), `TenantBankAccountService` (`/tenant/bank-accounts/*`, the activation sweep in the daily tick), `OnboardingService` (`/tenant/onboarding`, `/skip`, `/unskip`, `/complete`); `BrandingService.get().onboardingComplete` compatibility | rows 1, 2 | revert routes; data stays |
| 6 | `DocumentGenerationService.buildContext`: `tenant.profile.*`, `tenant.bank.*` only when referenced; the audit entry | rows 2, 5 | revert; templates that require bank fields then refuse, which is safe |
| 7 | Pack authoring (separate commits, version bumps): AU overlay `firmSetup`; HubSpot mappings; `tax_invoice`/`cost_agreement` blocks | rows 3, 6; a sample HubSpot export | a further version restoring the previous content (packs never go back a version) |
| 8 | Mira: the wizard against `GET /tenant/onboarding`; removals (plan 2.16) | rows 5–7 | redeploy the previous frontend |

*(A1)* **Release order, confirming Owen's with three corrections.** Each ships alone with the rollback above.
1. M6 (decoupled) and the profile step (`TenantProfileService`, `/tenant/profile`, the two operator routes in D2).
2. Team, modules (with `POST …/steps/modules/confirm`) and website-form steps, on existing routes.
3. `GET /tenant/onboarding`, skip and unskip, complete (`OnboardingService.statusFor` and its readers).
4. Import through the record service with the CSV mappings, the run routes and the `:436` fix. **Correction 1:** the
   S2 commit gate ships in this release, not later, because it is the operator's "no real data before the legal
   blockers close"; until ADR 0029 it refuses every commit, and dry runs work.
5. Then, as inputs arrive: banking (**correction 2:** the cipher change, row 2, goes first, and the Anton DTO with
   it); the hosting acknowledgement route (when ADR 0029 serves `GET /tenant/hosting`); HubSpot mappings (when a
   sample export arrives, Q5); brand (**correction 3:** brand does not wait for ADR 0028 A2; it ships on today's route
   first and moves to D12 with A2).

---

## 7. Migration and rollback

**M6 forward** creates four tables and backfills two things (`completedAt` from the legacy flag; `timezone`). It
modifies no existing column; `settings.branding` is read, never written.

**M6 `down()`** drops the four tables. It **loses every firm profile (`tenant_profiles`: legal name, registrations,
address, GST answer), every bank account, every import-run record and every onboarding state**, including the
`completedViaLegacyFlag` marks (the legacy `settings.branding.onboardingComplete` flag still holds afterwards), written since M6. Records imported through the importer stay (they are
`universal_entities` rows). Pre-M6 data in `settings.branding` is intact, so the legacy completion flag still holds.
**Before running `down()` on any environment where a real firm has entered bank details, export them for that firm
admin or do not roll back: forward-fix only once a real firm has completed S5.**

**Pack rollback** is a higher version restoring the previous content (`meru-core/CLAUDE.md` §4.2 rule 4).

**Cipher change rollback** is safe until the first bank account is stored; after that, rolling back the cipher code
makes those rows unreadable, so the cipher change is forward-fix only from then on.

---

## 8. Tests Owen writes, failing first

| # | Assertion | Expected |
|---|---|---|
| 1 | `GET /tenant/onboarding` on a new firm; after `PUT /tenant/profile`; after a failed `PUT` | `profile: not_started`; `saved`; still `not_started` |
| 2 | Wizard writes as `staff`, `client`, and a partner principal | 403 each; **DB:** partner login has no privilege on the four tables |
| 3 | Skip a required step | 400 |
| 4 | Two admins `PUT /tenant/profile` with the same `version` | one 200, one 409 `MER-RES-0005` |
| 5 | S2 when `GET /tenant/hosting` is missing or `complete: false`; acknowledgement with a stale `sha256` | `blocked`; 409 |
| 6 | Import commit before S2; after S2 with a different file than the dry run; with another tenant's `importRunId`; after `expiresAt` | 409; 409; 404; 409 |
| 7 | Import a `person` row, then invite a client with that email | the client sees their record (`subjectEmail` set); the record is found by search; its status is the default |
| 8 | Import an update that changes a field the pack locks after lodgement | refused for that row, like a `PATCH` |
| 9 | Import with an unmapped lead-status value; with an unknown owner email; with a row the filter excludes | row error; row warning, `assignedTo` empty; `skip` code `filtered` |
| 10 | A commit interrupted after 400 rows, then re-sent | counts honest at `committing`; resumes at row 401; no duplicates |
| 11 | Row errors and `errors.csv` for a file containing a duplicate email | codes and columns only; no cell value anywhere in the response or the run row |
| 12 | Audit after an import | one `import.commit_started` and one `import.committed`, in the firm's log |
| 13 | `GET /tenant/bank-accounts` as `firm_admin` and `staff` | masked only; no `detailsCiphertext` in any response |
| 14 | *(A1: replaced by row 25 in this release.)* When the step-up reveal ships: `reveal` with a fresh code, a wrong code, a reused code, as `staff`, under a grant | 200 with audit first; 401 `MER-AUTH-0005`; 401 `MER-AUTH-0005`; 403; 403 `MER-AUTH-0017` |
| 15 | Replace an active account | new row `pending`, old still printed; every firm admin emailed; after `effectiveAt` the new one prints; cancel before then restores nothing to change |
| 16 | **DB:** copy one row's `detailsCiphertext` onto another row or another tenant's row (as owner, on `meru-dev`), then generate an invoice | decryption fails; generation refuses; nothing printed |
| 17 | **DB:** `UPDATE tenant_bank_accounts SET "detailsCiphertext" = …` as `meru_app` | trigger refuses |
| 18 | Generate `tax_invoice` with no active account; with one; as a `client` for their own record and for another's | refusal naming the field; account printed and audit names the row; printed; 404 |
| 19 | `tenant_bank_accounts` as `meru_grant_reader` and `meru_partner` | permission denied |
| 20 | Brand step with an override outside the partner's bounds | 400; **DB:** refused (0028 row 82) |
| 21 | Existing firm with legacy `onboardingComplete: true` after M6 | `completedAt` set; not routed to the wizard; GovX tenant's branding read unchanged |
| 22 | `cross-tenant.sh` after M6 | 10/10 |
| 23 | *(A1)* `POST /tenant/bank-accounts` with `bsb` 5 or 7 digits, `"062-000"`, a JSON number, `accountNumber` 4 or 11 digits, an extra `details` key, and a combined `"06200012345678"` in either field | 400 `MER-VAL-0001` each, message naming the field, no digits in the body |
| 24 | *(A1)* A corpus of valid BSB and account-number pairs through the bank-account routes with the card guard in `block` mode; a real test PAN in the same corpus's free-text fields | never blocked; the PAN is caught |
| 25 | *(A1)* `POST /tenant/bank-accounts/:id/reveal` | 404 (not mapped) |
| 26 | *(A1)* Deactivate the only account, then add another | the new row is `pending` for 24 hours |
| 27 | *(A1)* `OnboardingService.statusFor` with stubbed readers; `complete` with `modules` unsaved; skip `profile`, `modules`, `hosting` | correct body and `nextStep`; 409 `MER-TENANT-0014` with `details.steps: ["modules"]`; 400 each |
| 28 | *(A1)* `ImportService` commit with `isCurrentAcknowledged` stubbed false; true with a different file; another tenant's run; expired run; dry run with it false | 409 `MER-TENANT-0015`; 409; 404; 409; 200 |
| 29 | *(A1)* `IMPORT_HOSTING_GATE` unset | `on` |
| 30 | *(A1)* `GET /integrations/import/runs*` as `staff`, `client`, another tenant's `firm_admin` | 403, 403, 404 |
| 31 | *(A1)* `GET /tenant/onboarding` with no storage driver | `brand.unavailable: [{part: "logo", reason: "storage_not_configured"}]`; status not `blocked` |
| 32 | *(A1)* Generate `tax_invoice` with `gstRegistered` null, false, true without the business number, true with it; `cost_agreement` with no `assignedTo`, an agent with no credential | refused naming `gstRegistered` twice, then the registration, then printed; refused naming `practitioner.credential` twice |
| 33 | *(A1)* `GET /platform/tenants/:id/onboarding` and `PUT /platform/tenants/:id/profile` as `platform_admin`, as a firm admin, under impersonation | 200 with a CRITICAL row on the firm first; 403; 403 |
| 37 | *(A2)* Resolve AU's `tax_invoice`; merge a base with two same-type blocks against an empty overlay array, and against an overlay naming that type | blocks deep-equal the base's; base unchanged; the load fails "ambiguous identity" |
| 35 | *(A2)* `tax_invoice` for an AU firm with ABN and `gstRegistered: true`; base, CA, UK and NZ firms | header prints legal name and ABN on every page; 409 `MER-RES-0007` `no_registration_declared` |
| 36 | *(A2)* Load a pack whose template requires a registration it never prints | the load fails naming the template |
| 34 | *(A1)* Generate an invoice that prints bank details, then search for its account number; read the filed document's `metadata` and audit entry | no hit; `printsBankDetails: true`, no digits |


---

## 9. Open questions (operator decisions marked)

| # | Question | Owner |
|---|---|---|
| Q1 | Must banking be **required** before a firm completes setup, or skippable with invoices refusing (this ADR's default)? | **operator** |
| Q2 | The 24-hour wait before a changed bank account prints: accept, shorten, or replace with a second admin's approval | **operator**, Anton |
| Q3 | Which account (operating or client money) each document prints, and whether deposits in advance must go to a client account | counsel, a registered migration agent `[NEEDS DATA]` |
| Q4 | What an Australian tax invoice from the firm must show (business number, GST wording) | counsel or the firm's accountant `[NEEDS DATA]` |
| Q5 | A sample HubSpot contacts and deals export from the first firm, to verify column names and value lists | partner, first firm `[NEEDS DATA]` |
| Q6 | Notes, activity history and companies from HubSpot: when, and whether the partner tells firms before they switch HubSpot off | **operator**, Rafael |
| Q7 | Who writes the hosting notice's text and when ADR 0029's register is complete, since S2 and every import wait on it | Jonas, Theo, counsel |
| Q8 | *(A1)* Is the hosting acknowledgement required to **complete** setup, or only to **import**? Recommended: import only, dry runs allowed before it (D5) | **operator** |
| Q9 | *(A1)* Must the cost agreement name the responsible registered agent and their number, and is the record's assigned user that agent? | counsel `[NEEDS DATA]` |
| Q11 | *(A2)* May firms issue the AU tax invoice (title, legal name, ABN; no GST line) before counsel answers Q4? Recommended: yes, and say it is incomplete | **operator** |
| Q12 | *(A2)* Do CA, UK and NZ firms need a plain invoice with no tax claim before their tax numbers are declared? Recommended: not now | **operator** |
| Q10 | *(A1)* May `IMPORT_HOSTING_GATE` be set `off` on the dev service for the HubSpot rehearsal? Recommended: yes, dev only, in writing (D5) | **operator**, Jonas |

---

## 10. Handed to others

- **ADR 0028 D12** owns brand bounds, assets and hosts; this ADR only consumes them.
- **ADR 0029** owns the disclosure content, `GET /tenant/hosting` and the register; S2 is blocked until they exist.
- **Mira:** the wizard, the removals in plan 2.16, no PII in browser storage. **Elena:** brand preview. **Ruth:**
  every word in the wizard, the consent text in S8, and the security-page wording on encryption (D8).
- **Imogen:** the bank-change and onboarding emails (sent from the partner's sending domain, ADR 0028 D12.7).
- **Felix:** the firm onboarding guide (plan 2.24), including what is not imported from HubSpot.
- **Jonas:** the daily tick must run (plan 0.4) or pending bank accounts never activate; the bank-change emails need
  a verified sending domain (plan 0.8).

## 11. First amendment (A1) — Kyle, 2026-12-18, after Owen's gate (FIX). Not yet re-gated.

| # | Owen's item | Answer |
|---|---|---|
| 1 | D8 must follow Anton: typed fields, no exemption, where digits never reach, invoice PDF indexing | `CreateBankAccountDto` with `AuBsbAccountDto` (6 digits; 5 to 10); combined refused; each field scanned, no exemption; the "never reach" table; a filed invoice is not text-indexed (D8) |
| 2 | Reveal needs a fresh code | not offered in this release; last digits only; correction is a replacement; the later reveal's body, codes and limits specified (D8) |
| 3 | S6 country | read-only from the pin; `POST /tenant/onboarding/steps/modules/confirm` (D2, D9) |
| 4 | Operator route | `GET /platform/tenants/:id/onboarding`, `PUT /platform/tenants/:id/profile`, `runAsGod` (D2) |
| 5 | M6 coupled to 0028 | decoupled; brand uses today's route before A2 (§6, D7) |
| 6 | Status method | `OnboardingService.statusFor` with one reader per step; the `savedAt`/`savedBy` table (D3) |
| 7 | GST, ABN, agent number | `gstRegistered`, registration in context, `requiresTrue`; per-agent number from `assignedTo` (D4) |
| 8 | Hosting step blocks completion | proposed: import only (Q8); `HostingAcknowledgementService.isCurrentAcknowledged`; dev switch (D5) |
| 9 | Run route roles; `:436` | `firm_admin` only; `importErrorCode` by SQLSTATE and class (D10) |
| 10 | Brand without storage | `unavailable: [{part: "logo", reason: "storage_not_configured"}]`, not blocked (D7) |
| 11 | Error codes | `MER-TENANT-0014` and `0015` taken (D5, D12) |

**`it.todo` answers:** the operator route (D2); run-route roles (D10 item 9); the four-table DB rows stay
`rls:verify` and `cross-tenant.sh` on `meru-dev` (D13 unchanged); resume and skip and complete through `statusFor`
(D3, §8 row 27); the reveal body (D8, not built now, §8 row 25); exports and PDF indexing (D8 table, §8 row 34);
the import gate's method (D5, §8 row 28); dev and the demo firm (refused until ADR 0029, unless the dev switch is set,
D5, Q10).

**Withdrawn:** the reveal route in this release; the card-guard exemption; the "countries" input in S6; M6's
dependency on ADR 0028.

## 12. Second amendment (A2) — Kyle, 2026-12-18, rulings on the first build slice. Not yet re-gated.

| # | Ruling | Where |
|---|---|---|
| 1 | A country's registration prints in the overlay's template `header` (a string, merged by key): no merge or schema change; AU 2.16.0's header and `requires` given exactly, with **no `blocks` key** (an empty or same-type `blocks` array in an overlay corrupts the base through a merge defect, measured and specified); no GST line or amount until counsel (Q4, Q11) | D4a |
| 2 | No tax invoice anywhere without a declared and printed registration: base `requiresTrue` on GST registration, a generation rule (`no_registration_declared`) and a load-time check; base 2.17.0, AU 2.16.0, CA, UK and NZ 2.11.0 | D4a |
| 3 | `MER-VAL-0007` and `MER-RES-0007` accepted as built | D4a |
| 4 | Bank-account deactivation and supersession columns; §7 names the profile loss; M6 keeps `1757800000000`; `completedViaLegacyFlag` with `completedAt: null` | D3, D8, §6, §7 |
| 5 | The invitation preview and `allowedCountry` | ADR 0037 D1 (invitations) |

