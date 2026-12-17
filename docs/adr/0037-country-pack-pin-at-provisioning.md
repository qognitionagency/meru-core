# 0037 — A firm's country pack is chosen at provisioning, pinned in the same transaction, and is the one source of truth for its country

**Status:** Partly accepted — 2026-12-17. Not merged. Author Kyle (architect).
**Accepted by the operator on 2026-12-17** (answers given directly to MARS, recorded by Kyle):
- **D1**: a country is required at creation, and the pin is created in the same transaction.
- **D3**: unpinned firms are refused changes and allowed reads. This is switched on **only** under the condition in D3.
- **D2, as applied**: the dev demo firm is pinned to AU (dev only). Production gets the read-only preview first, and
  the operator supplies each firm's country after seeing it.

**Still Proposed, with recommendations:** the no-overlay country exception (D1; **built and gated, not accepted**),
the partner's allowed countries (D1, now specified in 0028 D13.1), and `pinnedVersion` as a label (D4).

**Amended 2026-12-17 (Kyle), after Owen's gate of ADR 0028:** partner countries live on `tenants."allowedCountries"`,
not a "partners row" (there is none), and "not in your agreement" has its own code, `MER-TENANT-0017` (D1 below,
0028 D13.1); the pinned / none / missing states apply to `kind = 'firm'` tenants only (D2 below, 0028 D13.8); the
preview route is recorded as built (D2). The accepted decisions' implementation still passes Owen. Implementation Luke (`backend-dev`),
dashboard and ImmiStack changes Mira (`frontend-dev`). **Gates: Owen (`quality`) mandatory; Anton (`secops`)
recommended:** D2's backfill pins other tenants under `runAsGod`. Operator decisions are in §7. The recommended answer
is given for each.

**Decision, in one sentence:** every firm whose vertical has country overlays is created with exactly one country pack
pin, chosen and validated at provisioning and written in the same transaction as the tenant. A firm with neither a
pin nor an operator's recorded "no country pack" decision is an invalid state, and the API refuses to write its records.

**Why now.** On dev the payment gate never ran. The seeded demo firm has no `tenant_config_pins` row, so
`VerticalPackService.forVertical` (`vertical-pack.service.ts:115-140`) served the base `immigration` pack, which
binds no stage. The gate (ADR 0030) and the documents' client lookup were skipped, and nothing said so. Nothing in the
code creates a pin except an operator calling `POST /config-packs/pin/:tenantId` by hand.

---

## 1. Context, read from the code on 2026-12-17

| Fact | Where |
|---|---|
| Pin resolution: newest pin whose pack is active and of the same vertical; otherwise the base pack. A pin-table read failure degrades to the base pack unless the caller asks `failClosed` (Luke has made the gate ask) | `vertical-pack.service.ts:71-104`, `:115-140` |
| `tenant_config_pins`: `tenantId`, `configPackId`, `pinnedVersion`, `overrides`, `pinnedAt`, `pinnedBy`. Indexed on `tenantId` only, **not unique**: several pins per tenant are possible, and the newest wins | `iam/entities/tenant-config-pin.entity.ts:15-50` |
| The only writer is `ConfigPackService.pinToTenant` via `POST /config-packs/pin/:tenantId`: `platform_admin`, run through `runAsGod`, which writes a CRITICAL row on the target tenant | `config-pack.service.ts:169-199`; `config-pack.controller.ts:74-110`, `:267-285` |
| Neither creation path takes a country or pins: `POST /tenants/signup` (one transaction, `tenant-provisioning.service.ts:256-428`) and `POST /tenants` → `provisionTenant` (**no transaction**: tenant save then connector saves, `:661-745`) | as cited |
| Country today is only a `country:XX` entry in `tenant.settings.modules`. It is exempt from the plan ceiling, a **firm admin can change it** through `updateOwnEntitlements`, and **pack resolution never reads it** | `tenant-provisioning.service.ts:53`, `:926-958`; `operator.controller.ts:191` |
| `config_packs` rows carry `country` (loader `:685`). Overlays on disk: AU (binds a stage), CA, GB, NZ (bind none), AE, SA, QA, BH (GRC, bind none) | `config-pack-loader.service.ts:685`; `packages/config-packs/countries/*.json` |
| A pack upgrade **overwrites the row in place**; there is no stored copy of an older version | `config-pack-loader.service.ts:700-705` |
| `promoteToAllTenants` rewrites every pin's `pinnedVersion`; nothing compares `pinnedVersion` to the served row | `config-pack.service.ts:259-285`; `vertical-pack.service.ts` (no read of `pinnedVersion`) |
| Luke's `payment_gate.not_armed` WARNING fires when the firm's resolved pack binds no stage and **any** other active pack in the vertical does. So it also fires for a firm correctly pinned to CA, GB or NZ | `payment-gate.service.ts:670-725` |

## 2. Decisions

### D1. Provisioning takes a country and pins it in the same transaction (ACCEPTED 2026-12-17; the "no country pack" exception and partner countries still Proposed)

**Input.** `CreateTenantDto` (signup), `ProvisionTenantDto` (`POST /tenants`) and, when built, 0028's
`POST /partner/firms` gain `country` (ISO 3166-1 alpha-2, upper case). For a vertical with **at least one active
overlay**, `country` is required. For a vertical with none (`labour`), it is refused if sent.

**Validation, in the transaction, before any insert:**

1. Find the active `config_packs` row with `vertical = dto.vertical` and `country = dto.country`.
2. **Exactly one** row → pin it. **None** → refuse with **400 `MER-VAL-0006`**, naming the countries that exist for
   the vertical. Only D1's operator exception below bypasses this.
3. **More than one** → 500 with an error log. The loader prevents it (§4, step 1).

**Write.**
- Insert the tenant, its settings and its pin `{ configPackId, pinnedVersion: pack.version, pinnedBy: actor or null }`
  in **one transaction**. `provisionTenant` moves into a `queryRunner` transaction like signup's. Connector rows join
  it.
- A failure anywhere rolls back the tenant: no tenant exists without its pin.

**The operator exception: "no country pack".** Only `POST /tenants` (`platform_admin`) may send
`countryPack: "none"` with `countryPackReason` (10–500 characters) instead of `country`. The firm is created on the
base pack, and the decision is stored in
`tenant.settings.countryPack = { state: "none", reason, decidedBy, decidedAt }`. A CRITICAL audit row on the new
tenant records it. This is for the demo firm and for a country Meru has no pack for yet. **Signup and the partner
route cannot use it.** A partner selling into a country with no pack is a commercial conversation, not a provisioning
default.

**One source of truth: the pin.**
- The firm's country is the pinned pack's `country`. `country:XX` in `settings.modules` becomes **derived**: written
  from the pin at provisioning and at every re-pin, and kept only so existing readers see it.
- `updateOwnEntitlements` and the operator entitlements route **refuse** a change to any `country:` entry (400:
  "country is set by the country pack, not by entitlements").
- A firm admin cannot change the firm's country. Changing country is an operator re-pin (D2 route), because it changes
  workflows, fees and gates.
- `GET /tenant/entitlements` keeps returning the derived entry.

**One pin per vertical.**
- `pinToTenant` refuses a second pin to a different pack of the same vertical (409 `MER-RES-0002`). Re-pinning is
  explicit: replace in one transaction, with an audit row naming old and new.
- **Migration M-0037a** adds `UNIQUE ("tenantId", "configPackId")`, after a dev check that no duplicates exist
  (expected none; the service already upserts on that pair, `config-pack.service.ts:175-186`). Rollback: drop the
  index.

**Partner tier (0028; corrected 2026-12-17, specified in 0028 D13.1).**
- A partner is a `tenants` row (0028 D1), so the list is the column `tenants."allowedCountries" text[] NOT NULL
  DEFAULT '{}'`, partner rows only, written by a Meru admin only (`POST /platform/partners`,
  `PATCH /platform/partners/:id/countries`) and enforced by 0028 D1 rule 7. Empty means the partner may create no
  firm. House partners get the active overlays of their vertical when 0028's M1 runs.
- `POST /partner/firms` requires `country`, which must be in that list **and** have an active overlay.
  - Otherwise **403 `MER-TENANT-0017`** ("This country is not in your agreement"; proposed, next free after 0016) or
    400 `MER-VAL-0006` ("no country pack"). Not `MER-AUTH-0009`: the role is fine, the agreement refuses.
  - G2's `createFirm` writes the firm and its pin in one transaction.
  - The partner sees the intersection as its picker (`GET /partner/countries`, `partner_superadmin` and
    `partner_admin`).
- Signup invites (`POST /tenants/invitations`) gain `allowedCountry`, like `allowedVertical` today. Specified below
  (2026-12-18).

**Signup invitations: the country pin and a preview the invited firm can read (2026-12-18).** The direct-signup
form (operator-minted invite, `POST /tenants/signup`) cannot learn what its invitation pins today: no route reads an
invitation before signup, and none lists a vertical's countries.

*The pins.* `tenant_signup_invites` gains two nullable columns in one additive migration (next free timestamp above
`1757800000000`): **`allowedCountry` `varchar(2)`** and **`firmName` `varchar(120)`**. `MintTenantSignupInviteDto`
gains both, optional:
- `allowedCountry` (two upper-case letters) requires `allowedVertical`, and must name an active overlay of that
  vertical when minted. Otherwise 400 `MER-VAL-0006`, listing the countries that have one. From ADR 0028 B2 it must
  also be in the invite's partner's `allowedCountries`, else 403 `MER-TENANT-0017`.
- `firmName` pins the firm's display name.
- At redemption (`signup`, beside the existing `allowedVertical`/`allowedPlan` comparison,
  `tenant-provisioning.service.ts:344-364`): a body `country` or `name` that disagrees with a pin is refused with
  the existing **`MER-TENANT-0009`** (one code for every invite refusal, by design). An absent body value takes the
  pin. D1's overlay check then runs as for any signup.
- Rollback: the migration's `down()` drops both columns. Unused invites then lose their pins and accept any country
  or name. So before rolling back, revoke unused invites that carry either pin, or accept that.

*The preview.* **`POST /tenants/invitations/preview`**, `@Public`.
- Body `{ "token": "<the invite token>" }`. The token goes in the body, never the query string, so it stays out of
  access logs and `Referer`.
- Looked up by the token's SHA-256 digest, as signup does. Read-only: it never marks the invite used and writes no
  audit row (a log line with the outcome only, never the token or email).
- 200 body, and nothing else:

```jsonc
{ "vertical": "immigration" | null,           // the pin, else null
  "country": "AU" | null,                      // the pin, else null
  "countries": [ { "country": "AU", "name": "<the overlay pack's name>" } ],
      // when country is pinned: just that one. When only the vertical is pinned: that vertical's active overlays.
      // When neither is pinned: every vertical's active overlays, each entry carrying "vertical" too.
  "firmName": "Acme Migration" | null }        // the pin, else null
```

- Never returns the email, slug, plan, expiry, issuer or any id.
- **Unknown, used, expired and malformed tokens get one identical answer:** 404 `MER-TENANT-0009`, the same body
  signup gives. So the route is no oracle for which invites are live.
- **Rate limit:** 10 requests per source IP per 15 minutes, then 429 `MER-RATE-0001`. Same keying (`req.ip` with
  `TRUST_PROXY_HOPS`) and mechanism as the existing `express-rate-limit` setup in `src/main.ts:85-110`, scoped to
  this path. Not per token: a guesser rotates tokens.
- Tenant scope: none. It runs as a named `runAsSystem('preview signup invitation')` lookup of one row by digest, and
  `config_packs` rows are not tenant data. **The fixed projection is the control.** A spec asserts the exact
  response keys.
- The form uses it to show the vertical and country as fixed when pinned, a picker of `countries` otherwise, and
  the firm name prefilled. Signup still enforces every pin itself; the preview is for display only.

**New error code (proposed):** `MER-TENANT-0016` `TENANT_COUNTRY_PACK_REQUIRED` (D3). 0010 to 0015 are claimed by ADRs
0017, 0028 and 0035.

**Mira.**
- The operator dashboard's provision form gets a country picker, filled from `GET /config-packs?vertical=` country
  rows, and a "No country pack" option with a reason field (operator only).
- ImmiStack's onboarding (signup) sends `country`. Australia is the only option offered while AU is the only binding
  overlay. *(2026-12-18)* The firm setup wizard (ADR 0035 S6, A1) shows the pinned country **read-only**; it never
  asks for one, because the wizard runs after the firm exists.

**Tenant scope.**
- Provisioning runs in `runAsSystem` (signup `:245`, provisioning `:706`), and the pin row is written with the new
  tenant's id inside that transaction.
- `config_packs` rows are not tenant data.
- `allowedCountries` is a column of the partner's own `tenants` row. Only a bypass session (a Meru admin under
  `runAsGod`) may change it (0028 D1 rule 7); the partner login reads that one column of its own row (0028 M2's column
  grant and C27's restrictive policy).

**Rollback.** Code revert. `country` becomes optional again and pins are no longer created. Pins already created stay
valid and are what the firm wants. M-0037a has its `down`.

### D2. Existing firms: a one-off, reversible, audited backfill (dev demo → AU and production preview-first ACCEPTED 2026-12-17)

**Who runs it.** The operator, as `platform_admin`, one firm at a time, through the existing audited
`POST /config-packs/pin/:tenantId` (`runAsGod`, CRITICAL row on the firm). Luke adds a **read-only preview first**:
`GET /platform/tenants/:id/country-pack-preview?country=AU`, also `runAsGod`. It returns:

- the pack that would be pinned;
- counts of records whose stage value is not a step in the overlay's bound workflow;
- counts of records sitting at a gated step with no raised charge (0036 D3);
- **charges whose `atStep` names a base-pack step** (`lodgement`, `document_collection`, `intake`, `dha_processing`).
  These no longer count toward any overlay step.

There is no batch job. With four production tenants, a batch would only save minutes and adds a step that cannot be
rolled back.

**Rehearsal.**
1. On dev: preview, then pin the seeded `demo` firm to AU.
2. Re-run the payment-gate specs against it and walk one matter through `signup_payment` (raise, settle, move;
   then waive).
3. Unpin and confirm the base pack is served again.
4. Only then repeat preview and pin on production, firm by firm, with the operator reading each preview.

**What changes for the firm on the pin:**
- Navigation, fees, document types, workflows, templates and alert rules switch to the overlay on the next read.
- **The payment gate and the no-skipping rule arm at once.** Matters at a gated step with no charge cannot move on
  until a charge is raised or a firm admin waives it (0036 D3).
- Charges raised under base step names are not counted toward overlay steps. They are not rewritten, because a
  ledger row's step is history.
- Materialised workflows (`POST /workflows/pack/materialise`) stay as they were until the operator re-materialises
  them, and existing instances keep their definitions.
- **Tell the firm before pinning.** The preview counts are what to tell them.

**Firms only (2026-12-17, 0028 D13.8).** The states `pinned`, `none` and `missing` are defined for `kind = 'firm'`
tenants only. Partner and platform tenants (0028 Release A) carry `countryPack: null`, are not listed by the
preview, are not counted by `/health/capabilities`, and are never refused by `CountryPackGuard`. Before 0028's M1
there is no `kind` and every tenant is a firm, as built; Release A adds the filter with M1.

**As built:** the preview is a list, `GET /platform/country-packs/preview` (`platform.controller.ts:72`,
`platform_admin`, `runAsGod` under the operator's own tenant, writes nothing): every firm in state `missing`, the
countries it could be pinned to, the count per state and whether enforcement is on. The per-firm preview with
record counts described above is **not built** (grep for `country-pack-preview` and `countryPackPreview` in `src`,
2026-12-17: only the list route). Until it is, the operator reads the list, then pins firm by firm.

**How the operator sees unpinned firms.**
- The operator's tenant list and stats (`tenant-provisioning.service.ts:1099-1170`) return
  `countryPack: { state: "pinned" | "none" | "missing", code, country, pinnedVersion, servedVersion }`.
- `meru-dashboard` shows a **red "No country pack"** badge for `missing` (invalid, D3) and an amber "Base pack by
  decision" badge for `none`, with the reason.
- `GET /health/capabilities` (`platform_admin`) adds a count of `missing` firms.

**Narrow Luke's `payment_gate.not_armed`.** It fires only for a firm in state `missing`, which is a real fault. It
does not fire for a firm pinned to an overlay that binds no stage (CA, GB, NZ), or for `none`. Those are declared
states shown on the dashboard. Firing on them would train operators to ignore the row.

**Tenant scope.** Preview and pin each run under `runAsGod` for exactly one target tenant, with a CRITICAL row on that
tenant before the read or write. The preview returns counts only, never record contents.

**Rollback.** `DELETE /config-packs/pin/:tenantId/:configPackId` (`platform_admin`, `runAsGod`, audited) restores
the base pack on the next read. Charges, waivers and audit rows created while pinned stay, because they are history.
The firm is then `missing` again, so D3 applies.

### D3. A firm with no country pack and no decision is invalid: refuse record writes (ACCEPTED 2026-12-17)

**Accepted by the operator, 2026-12-17.** It is switched on per environment by an explicit operator switch, and only
when the switch-on condition below holds.

**Rule:** for a vertical with at least one active overlay, a firm in state `missing` is refused writes with
**409 `MER-TENANT-0016`** ("This firm has no country pack. Ask the operator to set one."). This covers:

- `POST`/`PATCH /crm/entities` for types any pack of the vertical binds (immigration `case` today);
- `POST /workflows/instances/:id/transition`;
- `POST /payments` and `POST /payments/schedule`.

**Reads keep working**, so the firm can see its data and the operator can repair it. A firm in state `none` (operator
decision) or pinned to a non-binding overlay works normally, and the UI says what is off: "No payment gates in this
country pack".

**Why not allow the base pack silently.** The base pack is the vertical's vocabulary, not a working product for any
country. Serving it to a firm that should be on AU switched off a money control and nobody noticed, which is the
§7.3 failure in the plainest form. **Why not refuse reads too:** a refusal that hides a firm's own records is worse
than the gap it reports.

**The demo firm and non-AU firms.** The demo firm is pinned to AU (D2 rehearsal), or explicitly `none` if it should
demonstrate the base pack. CA, GB and NZ firms are pinned to their overlays, which bind no stage, so they have no
payment gate. That is a declared limitation of those packs, shown on the dashboard, and not a fault.

**Where it goes.** One guard, `CountryPackGuard`, applied to the routes above. It reads the pin via `forVertical`'s
pin lookup with `failClosed`, plus `settings.countryPack`. If the lookup fails, it refuses with 503 `MER-SRV-0005`.

**Tenant scope.** The ambient `TenantContext` tenant, from the JWT. The pin lookup filters `tenantId` under RLS.

**The switch.**
- The env var `COUNTRY_PACK_ENFORCEMENT` (`off` | `on`), default **`off`**, read at boot. No platform-settings table
  exists to hold it (grep, 2026-12-17).
- With `off`, the guard only logs and counts would-be refusals, which shows what switching on would refuse.
- Set per Render service by Jonas, on the operator's written instruction.

**Switch-on condition, per environment:**
1. The operator dashboard shows **0 firms in state `missing`** for every vertical with overlays.
2. Jonas cross-checks that count against `GET /health/capabilities` and against a read-only count of tenants with no
   pin and no `settings.countryPack`, on that environment's database.
3. **The operator confirms** in writing, and Jonas records the confirmation in the deploy log before setting `on`.

Dev may switch on as soon as the demo firm is pinned. Production switches on only after every production firm is
pinned or marked `none`.

**Rollback.** Set `COUNTRY_PACK_ENFORCEMENT=off` and restart: writes resume. Then, if needed, remove the guard in
code. Nothing is stored by the guard.

### D4. `pinnedVersion` is a label, not a lock: intended, and recorded as such

`forVertical` serves the pinned pack's **current row**. The loader upgrades that row in place, and no older version
is kept anywhere (§1), so a lock could not be honoured even if it were read. **Intended for now:** firms follow their
country overlay's current version, and pack versions only move forward.

- `pinnedVersion` means "the version when this pin was last set". The dashboard shows it beside `servedVersion`.
- `promoteToAllTenants` keeps rewriting it.
- The pin DTO and Swagger text that say "version-pins a tenant so pack updates do not silently change its config"
  (`config-pack.controller.ts:272`) are wrong and are corrected to say this.

**Trigger to revisit:** a firm or partner needs to stay on an older version (a regulatory freeze, or a partner
approving pack changes before its firms get them). That needs immutable versioned pack rows and belongs to ADR 0034.

**Rollback.** None needed. This records existing behaviour and corrects the misleading wording.

## 3. Options considered and rejected

- **Derive the pin from `country:XX` at read time.** Rejected: the entitlement is editable by a firm admin, so a firm
  could change its own workflows and gates by ticking a box.
- **Default unpinned immigration firms to AU.** Rejected: it silently gives a CA firm Australian fees, and it repeats
  the failure this ADR exists for, this time in the other direction.
- **Refuse reads as well as writes for `missing` firms.** Rejected (D3).
- **A batch backfill job.** Rejected (D2): too few firms to justify a bulk write that cannot be reviewed firm by firm.

## 4. Implementation order (Luke unless noted), each with its rollback

Three stages, in this order. Each ships and is verified on dev before the next starts.

**Stage 1. Provisioning transaction and country field (D1).**
- Luke:
  - the loader refuses two active overlays with the same `(vertical, country)`;
  - M-0037a unique pin index, after the dev duplicate check;
  - `provisionTenant` and signup create tenant and pin in one transaction;
  - `country` required where the vertical has overlays;
  - `country:` entitlement edits refused;
  - the D4 wording fix.
- Mira: the operator dashboard's country picker and ImmiStack onboarding's `country`. **Frontend first**, because the
  backend then requires the field (workspace §9).
- Rollback: revert both, and `down` the index. Pins already created stay valid.

**Stage 2. Dashboard pinned / none / missing signal (D2).**
- Luke:
  - `countryPack` state on the operator tenant list and stats;
  - the `missing` count in `GET /health/capabilities`;
  - the read-only preview route;
  - `not_armed` narrowed to `missing`.
- Mira: red and amber badges in `meru-dashboard`.
- Then the dev demo firm is pinned to AU (operator-approved), then the production previews, then operator-supplied
  pins, firm by firm.
- Rollback: revert. Unpin through the audited route if a pin was wrong.

**Stage 3. Write refusal, last, behind the operator switch (D3).**
- Luke: `CountryPackGuard` on the D3 routes, reading `COUNTRY_PACK_ENFORCEMENT`, shipped `off`.
- Mira: ImmiStack renders `MER-TENANT-0016` as "This firm has no country pack. Ask the operator to set one." Records
  stay readable.
- Switch on per D3's condition.
- Rollback: switch `off` (no code deploy needed), then revert if needed.

**Later, with 0028:** the `allowedCountries` column and its rule with Release A (M1), and the `kind = 'firm'`
filter on the states in the same release; `country` on `POST /partner/firms`, `GET /partner/countries` and the
countries route with Release B2. Rollback with each release.

## 5. Consequences

- The first pin of a real firm changes its screens and arms money controls in one step. The preview exists so
  nobody is surprised.
- `provisionTenant` gains a transaction it should always have had.
- Non-AU immigration firms get a working country pack without payment gates until their overlays bind a stage.

## 6. Triggers to revisit

- A second binding overlay (CA, GB, NZ) is authored: drop the "declared limitation" copy for it.
- A firm needs two countries: one pin per vertical stops being enough.
- Version locking is needed (D4).

## 7. Operator decisions

Decided 2026-12-17:
- country required at creation, pinned in the same transaction (D1);
- unpinned firms refused changes and allowed reads, behind the switch and condition in D3;
- the dev demo firm pinned to AU;
- production: read-only preview first, and the operator supplies each firm's country after seeing it
  `[NEEDS DATA: the operator's country per firm, after the preview]`.

Still open (recommendation first):
1. **The operator-only "no country pack" exception (D1). Built and gated, still Proposed.** Recommended: **accept it
   as built.** Only `POST /tenants` (`platform_admin`) may send `countryPack: "none"` with a 10–500 character reason;
   the decision is stored and audited CRITICAL; signup and the partner route cannot use it. The alternatives are
   refusing every firm in a country with no pack (which blocks the demo firm and any pilot ahead of its pack) or
   provisioning on the base pack silently (the fault this ADR exists to end).
2. **Partner countries:** recommended **accept 0028 D13.1** (a column on the partner's `tenants` row, Meru admin
   only, empty means none). `[NEEDS DATA: the first partner's countries; expected AU only]`.
3. **`pinnedVersion`:** recommended **accept "label, not lock" for now**. Locking waits for ADR 0034.
