# 0036 — Record stage and field contract: one stage location, moves that pass a gated step, charges never raised, where client facts live, the submission date, and the platform's cross-firm metrics read

**Status:** Mixed, recorded 2026-12-17. Not merged, untracked. Author Kyle (architect).
- **Accepted by the operator on 2026-12-17** (answers given directly to MARS), together with ADR 0030:
  - **D2**, no passing a gated step whose gate would refuse;
  - **D3 option A**, nothing raised is not paid;
  - **D3a**, cancelling a charge is firm-admin only, with a reason.
- **D1, D4, D5 and D6 remain Proposed**, pending Owen's gate and Anton's review.
- The accepted decisions' implementation detail also passes Owen, and Anton for D3, D3a and D6.

Implementation Luke (`backend-dev`), ImmiStack changes Mira (`frontend-dev`), pack data Luke in separate commits once
the data in D3.1 is supplied.

**Takes up four items ADR 0030 §5 deferred:** stage ordering, `recordStageChange` reading the wrong path, `atStep` on
`POST /payments`, and gating the subclass workflows (left deferred; see §6). It amends 0030 D1a (the binding gains the
step order). It does not change 0030 D2's charge query or D5's audit rows. It reuses both.

**Decisions, one sentence each:**

- **D1.** A record's stage lives in exactly one place, the workflow's `stageAttribute`. Every core reader of
  "stage" goes through the binding, and the base pack stops declaring a second, flat `stage` on `case`.
- **D2.** A stage move may not pass a payment-gated step whose gate would refuse. The order is the pack's step order,
  and a stage value the pack does not declare is refused. Any other order is not enforced.
- **D3 (decided).** A gated step with **no live charge for it** refuses departure with `charge_not_raised`, and a
  firm admin may waive it with a reason. Fees are raised by an explicit staff action, never automatically.
- **D3a (decided).** Only a firm admin may cancel a charge, with a recorded reason.
- **D4.** Facts about a client live flat in `verticalAttributes` under the key the pack declares. `required` is not
  enforced on create or import. Completeness is reported, never invented.
- **D5.** The submission date is two facts: a server stamp written on the first move into a step marked
  `atOrAfterSubmission`, and an optional staff-entered date at a pack-declared path. Core uses the earlier of the two
  and never names `matter.lodgedAt`.
- Tenant scope for every query: §3.
- **D6.** The platform's cross-firm billing and queue read runs per firm under `runAsGod`, with one CRITICAL row per
  firm read, `platform_admin` only. User counts split staff from clients before any partner screen shows them.

---

## 1. Context, read from the code on 2026-12-17 (working tree `phase2/hardening-1`)

| Fact | Where |
|---|---|
| The AU workflow binds the stage at `matter.stage` and the client at `matter.clientId` | `countries/au-immigration.json:30-33` |
| The PATCH gate runs only when the stored stage is a non-empty string and changes, and checks **only the stage being left** | `crm.service.ts:893-920` (`if (typeof from === 'string' && from !== '' && to !== from)` at `:903`) |
| `evaluate` decides "gated" from `fromStage` alone, by step flag or by a `blockProgressOnArrears` plan stage | `payment-gate.service.ts:283-292` |
| The charge query blocks only `pending`/`failed` inbound rows on the record, or unattached client rows, with `atStep` null or equal to the stage left | `payment-gate.service.ts:345-366`, `:350` |
| Staff (not only firm admins) can move a pending or failed charge to `cancelled` | `payments.controller.ts:315-320` (`@Roles(PLATFORM_ADMIN, FIRM_ADMIN, STAFF)`), `payments.service.ts:531-544` |
| A cancelled charge no longer blocks. **So any staff member can clear the gate by cancelling the charge, bypassing the firm-admin-only override (0030 D5).** | the two rows above together |
| `POST /payments/schedule` expands pack fees into rows and is idempotent per (record, fee) by a read-then-insert, **with no unique index** | `fee-schedule.service.ts:161-183`; `payment.entity.ts:45-48` (indexes) |
| Expansion refuses (400) when the client person has no invited user yet | `fee-schedule.service.ts:202-208` (`resolveClientUserId`) |
| Expanded rows are always inbound `pending`, including government fees, whoever pays the Department | `fee-schedule.service.ts:215-235` |
| AU `fees[].atStep`: `gov_482_primary`, `gov_482_dependent` → `lodgement_fee`; `disb_health_examination`, `disb_police_check` → `document_request`. **No fee names `signup_payment` or `apf`.** The plan `staged_482` names `signup_payment`, `lodgement_fee` and `decision` as portions of whatever fees it splits | `au-immigration.json:809-840` |
| Pack fees have **no applicability condition**: `gov_482_*` would be raised on a 500, 189, 485 or 600 matter as readily as on a 482 | `pack.schema.ts` `FeeSchema` (no `appliesWhen`) |
| `lodgement_fee`'s own description says the Department charge is **outbound** (firm pays). The gate counts **inbound** rows only, and expansion raises the same fee as an inbound client charge | `au-immigration.json` step `lodgement_fee`; `payment-gate.service.ts:347` |
| `recordStageChange` reads flat `verticalAttributes.stage`, which ImmiStack never writes, so no ImmiStack stage move is recorded in `metadata.stageHistory` | `crm.service.ts:294-321`, called at `:946` |
| Base `entityTypes.case` declares a flat `stage` with a **different vocabulary** (`lead … submitted … refused`) and a flat `lodgedAt` | `verticals/immigration.json:2667`, `:2582` |
| `vacSettlementMode.lockedWhen` tests flat `stage` against that vocabulary, which nothing writes, **so the lock never fires** | `verticals/immigration.json:2612-2630` |
| VAC's card-authority expiry reads `matter.lodgedAt`, a vertical path hard-coded in core (§7.1). No app writes a lodgement date | `vac.service.ts:758-776`; grep of `meru-core-fe/immistack` for `lodgedAt`/`lodged_at`: no hits |
| Pack `person` declares flat `nationality` and `dateOfBirth` with `required: true` | `verticals/immigration.json:2228-2240` |
| The pack's import mapping `clients_csv` writes flat `nationality` and `dateOfBirth` | `verticals/immigration.json:2859` |
| ImmiStack writes nationality to `verticalAttributes.client.nationality`, and date of birth to `verticalAttributes.clientProfile.identity.dateOfBirth` | `immistack/lib/api/services/clients.service.ts:166-170`; `client-profile.service.ts:336-344` |
| Create enforces the **tenant settings** `fields[].required` for subject types. It does not enforce the **pack's** `entityTypes[].fields[].required` | `crm.service.ts:396-404` |
| Pack rules see `verticalAttributes` promoted to the top level, so `{"var":"nationality"}` reads the flat key | `rules/pack-rule.service.ts:79-84` |
| `BillingService.getPlans(tenantId)` and `getBillingMetrics(tenantId, from, to)` are single-tenant. `QueueService.getMetrics(tenantId?)` without a tenant counts every row the connection can see | `billing.service.ts:89`, `:661`; `queue.service.ts:439-441` |
| `runAsGod(actorId, targetTenantId, reason, fn)` writes one CRITICAL `read` row **on the target tenant** before `fn` and rethrows if it cannot | `core/tenancy/tenancy.service.ts:44-75` |
| `GET /iam/users` returns every user, clients included. The operator's tenant list and stats count all users, clients included | `iam/users.controller.ts:46-58`, `iam.service.ts:1100`; `tenant-provisioning.service.ts:1117`, `:1151` |

---

## 2. Decisions

### D1. One stage location: the workflow's `stageAttribute`

**Rule.** For an entity type whose pack declares `stageAttribute`, that path is the record's stage, and it is the only
one. Every core reader that means "the stage" calls `stageBindingOf` (`pack-stage-binding.ts`); none reads a literal
path. Types with no binding (every GRC type today) have no stage in core's sense, and nothing changes for them.

**The binding grows (amends 0030 D1a).** Luke has already landed D1a's two changes: `stageBindingOf` returns
`knownSteps` from stage-binding workflows only, and the loader check is now `stageBindingProblems`
(`pack-stage-binding.ts:20-31`; `config-pack-loader.service.ts:218`). This ADR adds:

- **`knownSteps` is guaranteed in the bound workflow's array order.** That holds only with one binding workflow,
  per the rule below. This is the order D2 uses.
- `submittedAtAttribute: string | null`: D5.

**Loader rule (added to `stageBindingProblems`).** If any step for T is
`paymentGate` or `atOrAfterSubmission`, **exactly one** workflow for T may declare `stageAttribute`. Two would make
the order ambiguous, so the pack is refused. AU today has one (`wf_visa_matter`). The four subclass workflows declare
none and are unaffected.

**Stage facts for rules.** `PackRuleService` and the `lockedWhen` evaluator (`pack-field-locks.ts`) gain one computed,
read-only variable, `stageFacts.submission`, set only for bound types:

| Value | When |
|---|---|
| `"after"` | stage is a step flagged `atOrAfterSubmission` |
| `"before"` | stage is a known step of the bound workflow, not flagged, and the workflow flags at least one step |
| `"unknown"` | the type is bound but the stage is missing, not a string, or not a known step |
| absent | the type has no binding |

`stageFacts` is a reserved key. A record's own `verticalAttributes.stageFacts` is ignored, and the loader rejects a pack
declaring a field with that key. This lets the **base** pack say "at or after submission" without naming the AU
overlay's step ids.

**Fixes that follow (core, Luke):**

1. `recordStageChange` (`crm.service.ts:294`) reads and writes through the binding: before and after are read at
   `stageAttribute`. It still writes to server-owned `metadata.stageHistory`. On the workflow path,
   `WorkflowService.transition` already keeps `WorkflowInstance.history`. ImmiStack syncs `matter.stage` by PATCH
   after each transition, so the PATCH path records the move once. Do not add a second writer.
2. **0030 D5's reconciliation sentence now carries this caveat (added 2026-12-17).** Until fix 1 ships, a PATCH-path move leaves no stage history, so an
   orphaned `…_requested` row is reconciled from the record's current stage and the workflow instance history only.

**Pack changes (Luke, separate commit, versions taken at build time; packs move only forward):**

- Base `immigration.json`: remove `stage` and `lodgedAt` from `entityTypes.case`. Their meanings move to the binding
  and D5.
- Base `immigration.json`: `vacSettlementMode.lockedWhen` becomes
  `{"in":[{"var":"stageFacts.submission"},["after","unknown"]]}`. A bound type whose stage cannot be placed locks,
  because unknown is not clear. An unbound type never locks, which is today's actual behaviour, because the flat
  `stage` was never written.
  A conditional `lockedWhen` is checked on PATCH only; import updates do not evaluate it (`meru-core/CLAUDE.md`
  §4.2 rule 7). 0035 D10's import path through `CrmService` must close that before import can move a VAC field.
- Base `immigration.json`: rule `vac_unverified_at_or_beyond_lodgement` replaces its literal step list with
  `stageFacts.submission == "after"`. Its description, which still talks about the kanban `stage`, is rewritten.

`[UNVERIFIED: whether any ImmiStack screen renders case fields from the pack's entityTypes.case and would lose a
"Stage" or "Lodged" column. Mira greps before the pack commit.]`

**Rollback.** The pack: ship the next version with the two fields and the old `lockedWhen` restored, then reload.
Code: revert. `metadata.stageHistory` entries written meanwhile are history, not state, and stay. No migration.

### D2. A move may not pass a gated step the gate would refuse (ACCEPTED by the operator, 2026-12-17)

**Rule.** On either path, for a bound type, let `steps` be the binding's `knownSteps` (D1, in order), `i` the index of `from` and `j`
the index of `to`.

- `to` is not a declared step: refuse **400 `MER-VAL-0006`** ("stage `x` is not declared by the pack"), on PATCH only.
  The workflow path can only reach declared states. Clearing the stage (`null`) stays allowed and gated as in 0030 D3.
- `from` is gated: as today (0030 D3).
- **Forward (`j > i`): each gated step `k` with `i < k < j` is evaluated as if the record were leaving `k`**, with the
  same `evaluate()` and the same charge query, `atStep` `null` or `= k`. The first refusal returns the 0030 D4 409
  with `details.passedStage: k` and `details.fromStage: from`.
- `from` is not a declared step (legacy or imported value), forward position unknown: **every gated step before `j`**
  is evaluated. Unknown position fails closed.
- Backward (`j < i`): only the `from` gate, as today. Moving back passes no money point.

**Override.** One `paymentGateOverride.reason` covers the whole move. 0030 D5's three rows are written once, and `context`
gains `passed: [{ stage, gateReason, blocking }]`. No new audit kind.

**Order is otherwise not enforced.** Jumps, skips and backward moves stay legal on PATCH. Firms correct mistakes,
imported records arrive mid-flow, and the workflow path already follows declared transitions.

**Where it goes.** Inside `PaymentGateService.assertMayLeaveStage` (rename `assertMayMove`, with both stages passed
in), so both callers get it from one function. `CrmService` adds only the undeclared-value 400, before the gate.

**Mira.** `stage-panel.tsx` (its browser gate at `:292` checks only the stage being left) shows "This move passes
*Signup payment*, which has 2 outstanding charges", from `details.passedStage`, and stops pre-blocking on its own
rule. The server is now the authority.

**Rollback.** Code revert. No data, no migration.

### D3. A gated step whose fee was never raised: refused until raised or waived (DECIDED)

**Decided by the operator, 2026-12-17: option A.** A record cannot leave or pass (D2) a payment-gated step until a
charge for that step has been raised, or a firm admin waives it with a recorded reason. Option B (raise
automatically on entry) was offered and **not chosen**. Its analysis is kept at the end of this section as the record
of why.

**The defect it closes.** The gate blocked only on a `pending`/`failed` charge that exists
(`payment-gate.service.ts:345-366`), so nothing raised meant nothing checked. And because a cancelled charge does
not block, any staff member could clear a gate by cancelling (§1). D3a closes that second route.

#### D3.1 What "the step's charge has been raised" means

For a bound type T and a step `S` with `paymentGate: true` (0030 D1 A):

1. **A charge is "for `S`"** when it is a `payments` row with `direction = 'inbound'`, `atStep = S`, and either
   - `entityId` = the record, or
   - `entityId IS NULL` and `clientId` in the record's client ids (`clientIdsForRead`, as in 0030 D2), when T
     declares `clientAttribute`.

   The test is on `atStep`, never on `feeKey`, so a fee expanded from the pack and a charge raised by hand count the
   same way.
2. **"Raised" means at least one such row in `pending`, `failed` or `paid`.** `cancelled` and `refunded` rows do
   not count. A step whose only charges were cancelled is "not raised" again.
3. **One live row is enough.** The gate does not check that every fee the pack lists for `S` was raised. With no
   applicability condition on fees (§1), it cannot tell that a dependent's charge does not apply to a single
   applicant. Per-fee completeness is a trigger (§6), not this decision.
4. **Evaluation order.** When `S` is armed by its step flag:
   - **pending or failed charges for `S`** → `charges_outstanding` (0030 D2, unchanged; this wins);
   - **else no charge for `S`** → **`charge_not_raised`**;
   - **else** (a `paid` row exists) → not blocked.

   A step armed only by a plan (0030 D1 B) keeps today's arrears behaviour and never returns `charge_not_raised`.
5. **Which pack data points at `S`:**
   - `fees[]` entries with `atStep === S` (expanded rows carry `atStep = fee.atStep`, `fee-schedule.service.ts:281`,
     `:299`);
   - `paymentPlans[].stages[]` with `atStep === S` (portion rows carry the stage's `atStep`, `:229`, `:333`).

   These are what the refusal offers to raise (D3.3). They do not change the test in item 2.
6. **A gated step with no fee and no plan stage declaring it** is still refused with `charge_not_raised` until a charge
   is raised by hand with `atStep = S`, or a waiver is given. An armed gate with nothing declared is not a free pass.
   The loader **logs a warning naming such steps** at load; it does not refuse the pack. Refusing would stop the AU
   pack loading today.
7. **`POST /payments` gains optional `atStep`** (`CreatePaymentDto` has none today; grep). It is validated against
   the caller's binding `knownSteps` (D1). An undeclared value gets **400 `MER-VAL-0006`**. Only for a record
   (`entityId`) or a client of a bound type; otherwise 400. Staff-and-above, as the route is now.

**AU pack data today, and what is missing** (`au-immigration.json`):

| Gated step | `fees[]` with this `atStep` | Plan stages with this `atStep` | Effect under D3 |
|---|---|---|---|
| `signup_payment` | **none** | `staged_482` (30% of whatever the plan splits) | refused until a charge is raised by hand, expanded under `staged_482`, or waived |
| `apf` | **none** | **none** | refused until raised by hand or waived, on every matter |
| `lodgement_fee` | `gov_482_primary`, `gov_482_dependent` | `staged_482` (50%) | the 482 charges are offered **on every subclass**, because fees carry no subclass condition; staff must not raise them on a non-482 matter |

**Missing data, and who must supply it** (pack authoring by Luke once supplied; version bump; reload):

1. **`signup_payment`:** which fee it collects. Today `firm_professional_482` has no `atStep` and is 482-only. The
   **partner** (from its firms' engagement practice) supplies the fee keys and labels. Amounts are firm-specific and
   are set per firm through the existing `PUT /payments/fee-overrides` (`firm_admin`), not in the pack.
2. **`apf`:** what the step means and which charges it collects. The step is labelled "Additional applicant / APF
   charges" with no description. `[NEEDS DATA: the operator or partner defines APF.]` If it is the Department's
   additional-applicant charge, `gov_482_dependent` moves from `lodgement_fee` to `apf`.
3. **Government charges for 500, 189, 485 and 600, with citations.** The **operator**, checked against the
   Department's published schedule. Until then those matters need a hand-raised charge or a waiver at
   `lodgement_fee`.
4. **Whether `lodgement_fee` should gate a matter whose client pays the Department directly**
   (`vacSettlementMode = client_pays_direct`). Today every such matter needs a waiver at `lodgement_fee`, because the
   firm raises no inbound charge. **Operator or partner answer needed.** If "no", the generic fix is an optional step
   key `paymentGateNotRequiredWhen` (JsonLogic; an absent variable means required, never "not required").
   - AU would set it to `{"==":[{"var":"vacSettlementMode"},"client_pays_direct"]}`.
   - The gate result records `notRequired: true` and the rule.
   - Not specified further until answered.
5. The `lodgement_fee` step's description says the Department charge is **outbound**, while its fees expand as
   inbound client charges. The pack author makes the description match whichever answer item 4 gets.

#### D3.2 The waiver

- **Route:** the existing `paymentGateOverride: { reason }` on `PATCH /crm/entities/:id` and
  `POST /workflows/instances/:id/transition` (`update-entity.dto.ts:116`, `transition.dto.ts:47`). There is no new
  route.
- **Who:** `firm_admin` only. Staff and bare `platform_admin` get 403 `MER-AUTH-0009`; impersonation gets 403
  (0030 D5).
- **Audit:** 0030 D5's three rows, unchanged in shape, with `context.gateReason: "charge_not_raised"`:
  - `payment_gate_override_requested`: strict, before the change;
  - `payment_gate_override`: CRITICAL, after it lands;
  - `payment_gate_override_not_applied`: on failure.

  When the move passes several steps (D2), `context.passed[]` lists each step with its own `gateReason`.
- **Reason text:** 10–500 characters (0030 D5). The UI asks "why no fee applies at this stage" (for example "pro
  bono", "client pays the Department directly").

#### D3.3 The frontend contract (Mira)

**409 `MER-RES-0006`, `details.reason: "charge_not_raised"`.** The other `details` are as 0030 D4, plus:

```jsonc
{ "gate": "payment", "reason": "charge_not_raised", "fromStage": "drafting", "passedStage": "apf" /* or null */,
  "toStage": "lodged", "overridable": true, "blocking": [],
  "expected": [ { "source": "fee", "key": "gov_482_primary", "label": "…" },
                { "source": "plan", "key": "staged_482", "label": "On lodgement" } ] /* [] when the pack declares none */ }
```

- Stage panel copy: "No charge has been raised for *{step label}*." Never "paid", never "nothing owed".
- Two actions:
  - **"Raise charges for this step"** (staff and above). Calls `POST /payments/schedule` with the `expected` fee keys
    and the plan the user picks, or opens the request-payment dialog with `atStep` pre-filled. When `expected` is
    empty, only the dialog.
  - **"Waive: no fee at this step"** (firm admin only, hidden for others). A reason dialog that resubmits the move
    with `paymentGateOverride`.
- `charges_outstanding` keeps its existing copy. `charge_not_raised` is a different sentence, because "no charge" and
  "unpaid charge" are different facts.
- The request-payment dialog (`components/payments/request-payment-dialog.tsx`) gains a step picker that sends
  `atStep`, listing the binding's steps.

#### D3a. Cancelling a charge: firm admin only, with a recorded reason (DECIDED)

**Decided by the operator, 2026-12-17.** It applies to every charge in every firm, not only charges a gate depends
on. A gate-aware rule would mean staff could cancel a charge on one matter and not on another, with nothing visible
to tell them why.

- **Route:** `PATCH /payments/:id/settle` (`payments.controller.ts`, the `settle` handler) keeps
  `@Roles(PLATFORM_ADMIN, FIRM_ADMIN, STAFF)`, because staff still record `paid`, `failed` and `pending`.
- **The check goes in the service:** `PaymentsService.settle` (`payments.service.ts`, the `allowed` table at
  `:531-544`), before the transition check:
  - `dto.status === 'cancelled'` and the actor's roles do not include `firm_admin` → **403 `MER-AUTH-0009`**,
    "Only a firm admin may cancel a charge." The refusal is deterministic, whatever the charge's current status.
  - Impersonation session → 403.
  - Bare `platform_admin` → 403. An operator does not cancel a firm's client debt for it, which is the 0030 D5
    precedent.
- **DTO:** `SettlePaymentDto` gains `reason?: string` with `@ValidateIf(o => o.status === 'cancelled')`,
  `@IsString`, `@Length(10, 500)`. Missing or short on a cancel → 400 `MER-VAL-0002`. It is ignored for other
  statuses. The reason is stored in `payments.metadata.cancelReason` with `cancelledBy` and `cancelledAt`.
- **Audit**, in the 0030 D5 pattern, because the existing `auditWrite` is best-effort and after the save
  (`payments.service.ts:86-96`):
  1. `payment.cancel_requested`: **strict, before the save**. Action `update`, severity WARNING, with payment id,
     record id, client id, amount, currency, `atStep`, status before and reason. If it cannot be written, 503 and
     nothing changes.
  2. `payment.cancelled`: CRITICAL **when the charge had `atStep` set or the record is at a gated step**, otherwise
     WARNING. Best-effort, after the save.
  3. `payment.cancel_not_applied`: WARNING, best-effort, on save failure. The error is rethrown.

  All three share one `changeId`. The existing INFO `payment.settled` row is not written for a cancel.
- **Refunds are unchanged** (staff may still record `paid → refunded`). Under D3 a refunded charge counts as not
  raised, so a refund at a gated step re-arms the gate. `[Operator may want refunds firm-admin only too; not asked.]`
- **Frontend (Mira):**
  - `immistack/lib/api/services/payments.service.ts:147-151` (`ALLOWED_TRANSITIONS`) becomes role-aware: `cancelled`
    is offered only to a firm admin.
  - Every cancel entry point (`app/(workspace)/payments/page.tsx`, `components/matter/matter-workspace.tsx`,
    `app/(workspace)/clients/[id]/page.tsx`, all through `useSettlePayment`) opens a reason dialog and sends
    `reason`.
  - A 403 `MER-AUTH-0009` is shown verbatim. Staff see "Ask a firm admin to cancel this charge" instead of a button.

**Tenant scope (D3, D3a).**
- The "any live row for `S`" query is 0030 D2's query with `status IN (pending, failed, paid)` and `atStep = S`.
  It names `"tenantId" = :tenantId` in both OR branches, plus RLS. Client ids come from the stored record, never the
  body.
- `settle` loads `{ tenantId, id }` (`payments.service.ts`, first line of `settle`) under RLS, and the role check reads
  the JWT's roles.
- Audit rows are written under the payment's own `tenantId`.
- `atStep` on `POST /payments` is validated against the caller's own pack binding.

**Rollback.** Code revert for both. Cancel reasons already stored in `metadata` stay. `atStep` values on payments
stay and are harmless. Pack data rollback is a version without the new fee bindings, then reload. No migration:
`payments.atStep` already exists (`payment.entity.ts:171-172`).

#### Option B, not chosen: raise the step's fees automatically on entry

Kept as the record. B would have raised every pack fee with `atStep = S` as an inbound pending charge when a record
entered `S`. It was not chosen because:
- two of the three AU gated steps declare no fee;
- fees carry no subclass condition, so the 482 charge would be billed on every subclass;
- a client who pays the Department directly would be billed the same charge;
- expansion refuses when the client has no invited user (`fee-schedule.service.ts:202-208`).

The first three errors would be invoices sent to clients. If it is ever revisited, it needs `FeeSchema.appliesWhen`,
the missing fee data above, and A underneath it so a failed raise is not a silent pass. The **advisory-lock fix to
`expand`** (`pg_advisory_xact_lock` on tenant and record before its read-then-insert, `fee-schedule.service.ts:161-183`)
is still wanted under A, because staff can double-click "Raise charges".

### D4. Where a client's facts live, and what `required` means

**Location: flat in `verticalAttributes`, under the key the pack's `entityTypes[].fields[].key` declares.** Three
places already agree on flat: the pack declaration, the pack's own import mapping and the rule promotion (§1).
ImmiStack's `client.*` and `clientProfile.identity.*` are the outliers. Repeating sets (`addresses`, `travelHistory`
…) keep the shapes 0035 and `profile-section.service.ts` already validate, at their declared keys.

**Pack change.** Declare on `person` the identity facts ImmiStack already collects that the pack lacks:
`passportCountry`, `passportIssuedOn`, `countryOfBirth`, `otherLanguages`. That gives every client fact one declared
home. `current_country`, `total_paid` and `total_due` are **not** client facts. The two totals are derived from
`payments` and must not be stored (`payments` summary is the source). Mira stops writing them.

**`required` is not enforced on create, on import or on conversion.** It means "the record is incomplete without
this":

- Enforcing it would break the day-one HubSpot replacement: public lead intake, HubSpot contacts without a birth date,
  and lead-to-client conversion (`convertEntity`) would all refuse.
- Existing records were never held to it.
- **Completeness is reported.** `GET /crm/entities/:id/rules` gains `incomplete: [{ key, label }]`, the declared
  required fields that are absent.
  - A missing value renders as **"missing"**, a known gap, never as a default.
  - A field the pack does not declare renders as "not asked".
- **A pack may opt into a hard gate later:** a step key `requiresComplete: true` that refuses leaving the step while
  the record, or its bound client, is incomplete. **Not built in this ADR.** Revisit when a firm asks for it (§7, item 3).

**Migration `M-0036a BackfillFlatClientFacts`** (copy, never move):

- **Up.** For `type = 'person'` rows only, set `nationality` from `client.nationality`, and `dateOfBirth` and the
  four new keys from `clientProfile.identity.*`, **only where the flat key is absent**. Each copied
  `(entityId, key)` is recorded in `_backfill_0036a`. Values are not stored there.
- **Down.** Delete exactly the recorded flat keys from those rows, then drop `_backfill_0036a`. The old keys were
  never removed, so down restores the prior state.
- **Tenant scope.** Runs as the owner role (`DATABASE_URL`, `BYPASSRLS`, migrations only). Each statement updates a
  row from its own columns, so no value crosses a row, let alone a tenant. `"tenantId"` is never written.
- **Rehearse on dev first**, with a count before and after per key.
- **Removing the old keys** is a later migration, after Mira's change has run in production for one release. Not
  in this ADR.

**Mira.**

- `clients.service.ts:166-170` writes `nationality` flat, and stops writing `current_country`, `total_paid` and
  `total_due`.
- `client-profile.service.ts` reads and writes the declared identity keys flat, and keeps `clientProfile` only for
  what the pack does not declare (expected: nothing).
- Reads fall back to the old keys until the backfill has run, then the fallback is deleted.
- Render "missing" for `incomplete`.

**Rollback.** The migration's `down`. The pack: next version without the four fields. Frontend: revert. The old keys
are still present.

### D5. The submission date: a server stamp and a staff-entered date

**Two facts, because they differ.** The moment staff move the record into a submission step is not the moment it was
lodged. A late recording gives a **later** date, and for the card authority that is the harmful direction: the
authority would run past the real lodgement, which is what the client was promised it would not do.

1. **`metadata.firstSubmittedAt`: server stamp.**
   - Written once, by core, when a bound record first enters a step flagged `atOrAfterSubmission`, on either path, in
     the same save.
   - Never cleared by moving back.
   - `metadata` is server-owned, so a DTO cannot forge it (`crm.service.ts:280-285` comment).
   - This is Luke's proposal, kept as the floor.
2. **`submittedAtAttribute`: staff-entered date of actual submission.**
   - A new optional workflow-level key, a dot path, sibling of `stageAttribute`. AU sets
     `"submittedAtAttribute": "matter.lodgedAt"`.
   - Written by ordinary PATCH, validated as an ISO date not in the future.
   - Locked once `stageFacts.submission` is `"after"` and the date is set, so changing it needs a reason through the
     existing route-owned field mechanism (`pack-field-locks.ts`).
   - `[UNVERIFIED: that the route-owned mechanism can carry a reason for this key without a new route. If not, it is
     an ordinary lock and a correction is a firm-admin PATCH with an audit row.]`

**Core use.** `VacService.cardAuthorityExpiry` (`vac.service.ts:758-776`) takes the binding's `submittedAtAttribute`
and caps at the **earliest** of 30 days, the staff-entered date, and `firstSubmittedAt`. The literal
`'matter.lodgedAt'` leaves core.

**Mira.** The stage panel asks for the lodgement date when moving into the first submission step, and shows both
dates where they differ.

**Pack and schema.** `submittedAtAttribute` on the workflow element (Zod, `packs:schema`, loader nested check: the
path must not equal `stageAttribute` or `clientAttribute`). AU overlay sets it.

**Rollback.** Pack version without the key: VAC falls back to `firstSubmittedAt`, then to 30 days. Code revert:
`firstSubmittedAt` stays in `metadata`, unread. No migration. Existing records have no stamp until they next enter a
submission step, and that absence is rendered "not recorded".

### D6. Platform-admin cross-firm billing and queue read

**New routes:**

- `GET /platform/metrics/billing?from&to`, and `GET /platform/metrics/queue`.
- `@Roles(PLATFORM_ADMIN)` under `PolicyGuard`. Refused from an impersonation session.
- Each takes an optional `tenantIds[]`; without it, every active firm, capped at 200 per call, with a `truncated`
  flag. The response is per firm. Nothing is summed across currencies.
- For each firm the service calls `tenancy.runAsGod(actor.id, firmId, 'platform metrics: billing' | 'platform metrics:
  queue', fn)` and inside it the existing `getPlans(firmId)`, `getBillingMetrics(firmId, from, to)` or
  `getMetrics(firmId)`.
- **`getMetrics` is always called with a tenant id here.** Its no-tenant form is not exposed.

**Audit: one CRITICAL row per firm read**, which is what `runAsGod` already writes on the target tenant. Reasons:

- The firm's own log, and later the partner's view of it, shows that Meru read its billing.
- One platform-level row would leave no trace in the firm's log.
- If any firm's row cannot be written, that firm is reported `unavailable` and the others proceed.

**Cost.** N audit rows per call. So the routes run only on an explicit operator action, are never polled by a
dashboard, and the response may be cached for 5 minutes per operator, in memory only.

**Staff versus client counts.**

- **Before any partner or operator screen shows "users",** `GET /iam/users` gains `?kind=staff|client` and returns a
  `kind` per user.
  - `client` means holding only the client role.
  - `staff` means holding any of `staff`, `firm_admin`, or the practice roles.
- `tenant-provisioning.service.ts:1117` and `:1151` return `{ staff, clients }` instead of one total.
- **One shape everywhere: `{ staff, clients }`**, counted over users with status `active` or `invited`. ADR 0028
  D4's `userCounts`, the partner's firm detail and this operator list all use it (0028 D13.4, 2026-12-17). A user
  holding neither kind of role is in neither count. Showing one total would count a firm's applicants as its seats.

**Rollback.** Remove the routes and revert the count shape. The audit rows stay.

---

## 3. Tenant scope, query by query

| Query | Tenant scope | Within-tenant scope |
|---|---|---|
| Pack sections and the binding | pack rows are not tenant data; pin resolved from the ambient `TenantContext` | n/a |
| D2 pass-through charge reads | the 0030 D2 query unchanged: `"tenantId" = :tenantId` in both OR branches, plus RLS | client ids from the stored record before and after the change, never the body |
| D3 "any live row for `S`" | same query with `status IN (pending, failed, paid)`, `tenantId` explicit, plus RLS | staff-and-above routes only |
| D3 `POST /payments` `atStep` | the row's `tenantId` from the JWT, plus RLS `WITH CHECK` | the step is validated against the caller's own pack binding |
| D1 `recordStageChange`, D5 stamp | the record loaded by `{ id, tenantId }` and `access.assert(…,'write')` | unchanged |
| D4 `incomplete` | `GET /crm/entities/:id/rules`, already scoped `{ id, tenantId }` with `access.assert(…,'read')` | a client reads only their own record (`CrmAccessService`) |
| D4 migration | owner role, row-local updates, `tenantId` untouched | n/a |
| D6 per-firm reads | `runAsGod` per target tenant: a CRITICAL row on that tenant **before** the read, rethrown on failure; each inner call names `firmId` | `platform_admin` only; impersonation refused |
| D6 `GET /iam/users?kind=` | caller's own tenant, as today | `firm_admin`+, as today |

No new cache key that crosses tenants. The D6 cache is keyed by operator id plus the sorted `tenantIds`, in process
memory, and never shared with a non-platform caller.

## 4. Options considered and rejected

- **Enforce the declared transitions on PATCH.** Rejected: it breaks correcting a mistake and importing mid-flow, and
  0030 §7 already names "make stage writes workflow-only" as the trigger if most matters run on instances.
- **Pass-through by graph reachability** rather than array order. Rejected for the reason in 0030 D1a: PATCH ignores
  transitions.
- **Enforce `required` on create, from a cut-over date.** Rejected: lead intake and HubSpot import produce records
  that are legitimately incomplete. A date cut-over still blocks conversion of every lead captured before it.
- **Keep `client.*` and teach the pack a `path` per field.** Rejected: it gives three vocabularies (pack, import,
  app) a fourth, and the import mapping and the rules already write and read flat.
- **Stamp-only submission date (Luke).** Kept as the floor. Rejected as the sole source because a late recording
  extends a card authority past the real lodgement.
- **One platform-level audit row for D6.** Rejected: the firm's log would not show the read.

## 5. Consequences, including the unpleasant ones

- D2 and D3 will refuse moves firms make today. On the first day a firm admin will see overrides.
  `[NEEDS DATA: the share of live matters at or past a gated step with no charge row; Luke counts on dev with a
  read-only query before release]`.
- D3 refuses leaving `signup_payment`, `apf` and `lodgement_fee` on every matter until a fee is raised or waived.
  That is the point, and it is a behaviour change the partner's firms must be told about.
- D1's `lockedWhen` change makes `vacSettlementMode` **actually lock** for the first time. A firm that changes the
  settlement mode after lodgement now gets a 409.
- D4 leaves duplicate keys on existing records for one release.
- D6 writes N CRITICAL rows per operator click.

## 6. Triggers to revisit

- Firms raise one charge at a step and miss another that applied (for example the dependant's charge): D3.1 item 3's
  "one live row is enough" must become per-fee, which needs `FeeSchema.appliesWhen` first.
- Waivers with `gateReason: "charge_not_raised"` cluster on one step: that step's pack data is wrong or the step
  should not be gated (D3.1 item 4).
- More than ~5% of gated departures overridden with `charge_not_raised` `[NEEDS DATA: baseline]`: the fee data is
  wrong, not the firms.
- A second stage-binding workflow is needed for one type (the subclass workflows): D1's "exactly one" rule must
  become per-workflow binding, and D2's order with it.
- Any action starts to depend on `firstSubmittedAt` other than shortening an authority: it then needs its own
  correction route.
- The audit-row volume from D6 becomes noise in firms' logs: move to a firm-visible daily digest row.

## 7. Operator decisions

Decided 2026-12-17: **D2** (no passing a refusing gated step), **D3 option A** and **D3a** (cancel is
firm-admin only, with a reason).

Still open:
1. **Pack data for D3** (D3.1 items 1–4):
   - the fee for `signup_payment` (partner);
   - what `apf` collects (operator or partner);
   - government charges for 500, 189, 485 and 600 (operator, from the Department's schedule);
   - whether `lodgement_fee` gates a matter whose client pays the Department directly (operator or partner).
2. **Refunds:** whether recording `paid → refunded` should also be firm-admin only (not asked; today staff may).
3. **Whether a pack may later hard-require client fields at a step** (`requiresComplete`, D4). Not needed for day one.

## 8. Implementation order (Luke unless noted), each with its rollback

1. Binding grows (`steps`, `submittedAtAttribute`); loader rule; `stageFacts`; `recordStageChange` via binding.
   Rollback: revert.
2. D2 pass-through and the undeclared-stage 400; Mira's stage-panel change ships **first** (frontend before backend,
   workspace §9). Rollback: revert both.
3. D3 and D3a: `charge_not_raised`, `atStep` on `POST /payments`, the loader warning, the `expand` lock, the cancel
   role check, reason and strict audit. Mira's stage-panel and cancel-dialog changes ship first. Rollback: revert.
   Then the AU pack data, once D3.1's missing data is supplied.
4. D5 stamp and VAC cap; then the AU pack `submittedAtAttribute`. Rollback: pack version, then revert.
5. Pack commit: base `entityTypes.case` cleanup, `lockedWhen`, VAC rule, `person` fields. Rollback: next version
   restoring them.
6. M-0036a on dev, counts, then production; Mira's D4 change. Rollback: `down`, revert.
7. D6 routes and the staff/client split. Rollback: revert.

Owen gates each; Anton reviews 3 and 7.
