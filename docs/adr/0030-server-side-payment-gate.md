# 0030 — Server-side payment gate: one function, both stage-write paths, declared by the pack

**Status:** **Accepted — 2026-12-17, by the operator** (answer given directly to MARS, recorded by Kyle). Proposed
2026-11-17. Not yet merged to `main`. Author Kyle (architect). Implementation Luke
(`backend-dev`), pack data Luke, UI follow-up Mira (`frontend-dev`), gate Owen (`quality`).
`secops` (Anton) recommended: this adds an audited override of a money control.

**Amended 2026-12-17 (Kyle), then accepted the same day.** D1a added, recording the `atOrAfterSubmission` step
key with two changes for Luke (both since landed). D5's audit sequence was rewritten to match the code: a strict request
row, then "overridden" only after the save. **What the operator accepted:** the server refuses to move a matter past an
unpaid charge. Only a firm admin may override, with a written reason, recorded before the move and confirmed after it.

**Decided with it, on 2026-12-17, and specified in [ADR 0036](0036-record-stage-and-field-contract.md):**
- **D2, no skipping:** a move may not pass a gated step whose gate would refuse.
- **D3, nothing raised is not paid:** leaving a gated step needs a raised charge for it, or a firm admin's waiver.
- **D3a, cancelling:** only a firm admin may cancel a charge, with a recorded reason.

Acceptance covers the decisions. The code still passes Owen's gate before `main`.

**Decision, in one sentence:** a stage is payment-gated when the pack says so on the workflow step
(`paymentGate: true`). Leaving a gated stage is refused with **409 `MER-RES-0006`** while any inbound
`pending`/`failed` charge on the record, or on the record's client with no record attached, is
outstanding. The check is **one function, `PaymentGateService.assertMayLeaveStage`**, called from
both `WorkflowService.transition` and `CrmService.updateEntity`. It fails closed with **503
`MER-SRV-0005`**. A `firm_admin` override writes a strict request row before the change (no row, no
change) and a CRITICAL "overridden" row only once the change has landed (D5, amended 2026-12-17).

**Supersedes nothing.** The pack's `paymentPlans[].blockProgressOnArrears` behaviour
(`FeeScheduleService.arrearsBlocking`) is kept exactly as it is and becomes one input to the new function.

---

## 1. Context: what the code does today (verified 2026-11-17)

| Path | What runs | Effect for an ImmiStack matter |
|---|---|---|
| `POST /workflows/instances/:id/transition` → `WorkflowService.transition` (`src/workflow/workflow.service.ts:610-623`) | `FeeScheduleService.arrearsBlocking` (`src/billing/fee-schedule.service.ts:345-372`), which counts only rows with a `planKey` from a plan with `blockProgressOnArrears` **and** `atStep` equal to the state being left. Throws **400**. | Inert. `POST /payments` writes neither `planKey` nor `atStep`, and ImmiStack never calls `/payments/schedule`. |
| `PATCH /crm/entities/:id` → `CrmService.updateEntity` (`src/crm/crm.service.ts:660-764`) | No payment check. | Inert. ImmiStack's `setMatterStage` falls back to this path whenever there is no workflow instance or transition (`immistack/lib/api/services/matters.service.ts`, `degrade`). It also uses it to sync `matter.stage` after every successful transition. |
| Browser: `immistack/components/matter/stage-panel.tsx:292` | Blocks leaving a `paymentGate` stage while any charge for `matter.clientId` is `pending`, or while the ledger is not fully loaded. | **The only gate that actually runs.** |

Facts the design depends on:

- The AU overlay `countries/au-immigration.json` v2.8.3 declares `wf_visa_matter` (`entityType: "case"`).
  Its steps `signup_payment`, `apf` and `lodgement_fee` are `type: "payment"`, and they are the same
  three keys the frontend marks `paymentGate: true` (`immistack/lib/workflow/visa-lifecycle.ts`).
- ImmiStack stores the stage at `verticalAttributes.matter.stage` and the client link at
  `verticalAttributes.matter.clientId`, which holds a CRM `person` id (`matters.service.ts` `adapt`,
  `patchStage`). Core does not know that path. It must not learn it from code (§7.1); it has to come from the pack.
- `payments.clientId` is a `users.id`, **except** for rows written by `FeeScheduleService.expand`,
  which stores the id unresolved (a known defect, see `payment.entity.ts`).
  `PaymentsService.clientIdsForRead` (`src/billing/payments.service.ts:236`) already maps a person id
  to `[personId, userId]` for exactly this reason.
- `VerticalPackService.forVertical` serves the **AU overlay only to a tenant pinned to it** in
  `tenant_config_pins`. Otherwise it serves the base `immigration` pack, which has no `wf_visa_matter`.
  Provisioning never creates a pin; pins are written only by `config-pack.service.ts:181`.
- Both routes are staff-and-above. `transition` has `@Roles(STAFF, FIRM_ADMIN)`, and a `client`
  never passes `CrmAccessService`'s write check on PATCH. Neither route can be reached by the payer.
- `AuditAction` is a Postgres enum (`audit-log.entity.ts:40`), so a new value would need a
  migration that cannot be cleanly reversed. This ADR avoids adding one.

## 2. Decision

### D1. What makes a stage payment-gated: data in the pack

Three optional keys are added to the pack schema (`packages/config-packs/_schema/pack.schema.ts`):

```ts
// WorkflowStepSchema
paymentGate: z.boolean().default(false),

// the workflows[] element
stageAttribute:  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/).optional(),
clientAttribute: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/).optional(),
```

- `stageAttribute` / `clientAttribute` are dot paths into `verticalAttributes`, so core never names `matter`.
- **Stage S of entity type T is gated** when either:
  - **(A)** some pack workflow with `entityType === T` has a step `id === S` with `paymentGate: true`; or
  - **(B, legacy, unchanged)** a `paymentPlans[]` entry with `blockProgressOnArrears: true` has
    `stages[].atStep === S`.
- A `type: "payment"` step is **not** gated by its type alone. The step type is presentation. The
  gate is policy, and a pack author opts into it.
- **Loader validation** goes in `config-pack-loader.service.ts`, next to the existing `atStep`
  check at `:154-190`. The loader refuses the resolved pack when:
  1. any workflow for type T has a `paymentGate` step but no workflow for T declares `stageAttribute`; or
  2. two workflows for the same T declare different `stageAttribute` or `clientAttribute` values.

  An unreadable declaration fails at load. It does not fail silently at runtime.
- These keys sit inside `workflows[]`, not at top level, so the loader's top-level key list needs no
  change. Zod would strip them if they were undeclared, which is why the schema edit is required.
  After the edit, run `npm run packs:schema`.
- **Pack data:** `countries/au-immigration.json` goes from **2.8.3 → 2.9.0**. On `wf_visa_matter`, set
  `"stageAttribute": "matter.stage"`, `"clientAttribute": "matter.clientId"`, and
  `"paymentGate": true` on `signup_payment`, `apf` and `lodgement_fee`. The base `immigration.json`
  is **not touched**.

### D1a. `atOrAfterSubmission`: which stages come after the record was submitted (added 2026-12-17)

This ADR owns the stage binding (`stageAttribute`, `clientAttribute`), so it also owns the one other
fact core reads through it. The key was added in the working tree by Luke without an ADR. This section
records it after the fact, with two changes for Luke.

**What exists (read 2026-12-17, working tree on `phase2/hardening-1`):**

- Schema: `atOrAfterSubmission: z.boolean().optional()` on `WorkflowStepSchema`
  (`packages/config-packs/_schema/pack.schema.ts:74`), present in `config-pack.schema.json:404`. No
  default, so an unmarked step stores no value.
- Pack data: set `true` on `lodged`, `decision`, `art_review` and `closed` of `wf_visa_matter` in
  `countries/au-immigration.json` (2.9.0). **Declared by no other pack**: not `immigration.json`, not
  `grc.json` or any GRC overlay, not ca/uk/nz. Grepped `packages/config-packs/` for the key: four hits,
  all in that one workflow.
- Reader: `stageBindingOf` (`src/tenant/services/pack-stage-binding.ts`) returns the flagged step ids
  as `atOrAfterSubmission: string[]`. Its **only consumer is `VacService.dismissAlert`**
  (`src/crm/vac.service.ts:476-500`, binding read at `:930-950`), which uses it to set the audit
  severity of a VAC reconciliation-alert dismissal. **`PaymentGateService` calls `stageBindingOf`
  (`payment-gate.service.ts:552-556`) but reads only `stageAttribute` and `clientAttribute`; it does
  not read this key.** The gate's behaviour does not depend on it.
- Optional, additive, inside `workflows[].steps[]`. No top-level key, so the loader's persisted-key
  list is untouched. A pack that omits it loads and behaves exactly as before.

**Decision: keep the name and the per-step boolean.** "Submission" is vertical-neutral (lodged,
filed, returned, notified), which is what §7.1 needs; the alternative names I considered are below. The
key states a fact about a stage, and policy stays in core.

**What a value means.** For entity type T whose pack binds a stage (some workflow for T declares
`stageAttribute`), and a record whose value at that path is S:

| Case | Answer | How VAC records it |
|---|---|---|
| S is a step id flagged `true` | **at or after submission** | WARNING |
| S is a step id in a stage-binding workflow for T that flags at least one step, and S is not flagged | **before submission** | INFO |
| T binds no stage, or no step for T is flagged | **unknown** | WARNING, `stageKnown: false` |
| S is missing, not a string, **or names no step** in a stage-binding workflow for T | **unknown** | WARNING, `stageKnown: false` |

A missing value on a step means "before submission" **only** inside a workflow that marks at least one
step. Everywhere else it means "cannot say", and unknown is never recorded as clear (`meru-core/CLAUDE.md`
§5.2).

**Two changes for Luke** (the current code does not match the last row, and nothing checks the data):

1. **`VacService.dismissAlert`: a stage value that names no step is unknown, not "before".** Today
   `stageKnown` is `submitted.size > 0 && typeof stage === 'string'` (`vac.service.ts:484-486`), so a
   typo, a legacy value, or a step id from a workflow that does not bind the stage reads as "before
   submission" and is logged at INFO. Fix: `stageBindingOf` also returns `knownSteps: string[]`, every
   step id of the workflows for T that declare `stageAttribute`; `stageKnown` additionally requires
   `knownSteps.includes(stage)`. Spec: a dismissal on a record whose stage is `"not_a_step"` is
   WARNING with `stageKnown: false`.
2. **`stageBindingOf`: collect flags only from workflows that declare `stageAttribute`, and have the
   loader refuse ambiguity.** Today the flags are unioned across every workflow for T (`forType`,
   `pack-stage-binding.ts:58-63`), including the four AU subclass workflows that bind no stage. Today
   that is harmless because none of them flags a step. But a later pack flagging `decision` in one of
   them would mark `decision` as submitted for every record of T. Add to
   `ConfigPackLoaderService.paymentGateBindingProblems` (rename it `stageBindingProblems`, since it now
   guards both keys), refusing the pack when:
   - a step with `atOrAfterSubmission` sits in a workflow for T and no workflow for T declares
     `stageAttribute` (the same rule as `paymentGate`, rule 1 in D1); or
   - one step id appears in two stage-binding workflows for T, flagged in one and not in the other.

   Spec: both cases fail to load, and AU 2.9.0 still loads.

**The direction of error that remains, accepted.** A per-step flag cannot see history. Stages can be
written in any order on the PATCH path (D3: ordering is out of scope), so a matter withdrawn before
lodgement and PATCHed to `closed` reads as "after submission". The dismissal is then logged at WARNING
when INFO was right. That over-records, which is the safe direction for an audit severity. **Do not
reuse this key for anything that refuses or allows an action** until the trigger in §7 is resolved.

**Rejected:**
- *A workflow-level `submissionStep: "lodged"` with "after" worked out from the transition graph.*
  Rejected because the PATCH path ignores transitions, so reachability says nothing about a PATCHed
  record. And a terminal step that a pack later makes reachable from before lodgement (a withdrawal
  that goes to `closed`) would quietly change the answer for every stage downstream. The graph would
  give a confident answer that the data cannot back. In AU 2.9.0, `closed` is reached only from
  `decision` and `art_review`.
- *A list of stage names in core* (the shape VAC had before Owen's FIX 5b). This is §7.1's forbidden case.
- *Renaming to `submitted`.* Too easy to read as "this record has been submitted", a fact about the
  record, when the key is about the step.

**Rollback:** ship `au-immigration` 2.9.1 without the four flags and reload. VAC dismissals then log
at WARNING with `stageKnown: false`, the safe direction. On code revert, Zod strips the key from
packs that still carry it.

### D2. Which charges block

The gate applies when a record leaves gated stage S. The blocking set is **A(S) ∪ B(S)**.

**A(S)** applies when S is gated under D1(A). It is every `payments` row with all of:

- `"tenantId" = :tenantId`
- `direction = 'inbound'`
- `status IN ('pending','failed')`
- `("entityId" = :recordId OR ("entityId" IS NULL AND "clientId" IN (:...clientIds)))`
- `("atStep" IS NULL OR "atStep" = :S)`

Read with `ORDER BY "createdAt"`, `LIMIT 101`.

**B(S)** applies when S is gated under D1(B). It is exactly today's `arrearsBlocking` result, unchanged.

The rules behind that set:

- **Inbound only.** Outbound rows are the firm's own spending and never hold up a client's matter (§7.8).
- **`failed` blocks.** A failed charge is unpaid. Staff clear it by settling it as `cancelled` or `paid`.
- **The record and the unattached client ledger both count.** A charge attached to a *different*
  record of the same client does not block this one; that record has its own gate. A client charge
  attached to no record does block, because nobody can say which matter it belongs to.
- **Hand-raised and scheduled charges are treated alike.** A charge with `atStep` set is due at that
  step only. A charge with no `atStep` (every hand-raised charge today) blocks at every gated stage
  until it is settled. That matches the browser's rule.
- **The client ids** are `clientIdsForRead(tenantId, x)` for each non-empty value of
  `clientAttribute` **both before and after** the change, unioned. Repointing `matter.clientId` in the
  same PATCH therefore cannot route around the gate. `clientIdsForRead` becomes public on
  `PaymentsService`. It is the same read `GET /payments?clientId=` uses, so the gate and the ledger
  the UI shows cannot disagree.
- **Client not linked.** This applies when `clientAttribute` is declared but empty both before and
  after the change. The record-scoped rows still count, and the gate refuses with
  `reason: "client_not_linked"` even if there are none. "No client linked" is *unknown*, not "nothing
  owed" (§7.3), and the browser already blocks this case. A `firm_admin` can override it (D5).
  If the pack declares no `clientAttribute`, only record-scoped rows count, and the response says
  `clientScope: "not_declared"`.

### D3. Where it is enforced: one function, two callers

The new service is `src/billing/payment-gate.service.ts`. `BillingModule` provides and exports it.
`CrmModule` imports `BillingModule`. `BillingModule` imports no CRM module today, so this should not
create a cycle. `[UNVERIFIED: boot — grep for "Nest application successfully started", not the route table]`

```ts
export interface PaymentGateCheck {
  tenantId: string;
  vertical: string | null;
  path: 'workflow' | 'patch';
  record: { id: string; type: string } | null;     // null only if a workflow instance has no entityId
  fromStage: string;
  toStage: string | null;                          // null = the stage attribute is being deleted
  clientRefsBefore: string[];                      // raw clientAttribute values, 0..1 each
  clientRefsAfter: string[];
  actor: { id: string; roles: string[]; impersonatedBy?: unknown };
  override?: { reason: string } | null;
}

export interface PaymentGateResult {
  armed: boolean;                                   // false: S is not gated; nothing was read from payments
  blocking: BlockingCharge[];
  reason: 'charges_outstanding' | 'client_not_linked' | 'record_unresolved' | null;
  clientScope: 'linked' | 'not_linked' | 'not_declared';
  truncated: boolean;
}

class PaymentGateService {
  /** Pure evaluation. Throws ServiceUnavailable (MER-SRV-0005) on any read failure. */
  evaluate(check: PaymentGateCheck): Promise<PaymentGateResult>;
  /** evaluate(), then 409 / override-and-audit / return. The only thing either caller invokes. */
  assertMayLeaveStage(check: PaymentGateCheck): Promise<PaymentGateOverrideRecord | null>; // D5: was void
  /** For CrmService: the pack's stageAttribute/clientAttribute for this entity type, or null. */
  bindingFor(vertical: string | null, entityType: string): Promise<{ stageAttribute: string; clientAttribute: string | null } | null>;
}
```

**Workflow path** (`workflow.service.ts:610-623`): replace the `arrearsBlocking` call and its
`BadRequestException` with `assertMayLeaveStage`. Use `path: 'workflow'`,
`fromStage = instance.currentState.name` and `toStage = transition.toState.name`. Load the record
with `entityRepo.findOne({ where: { id: instance.entityId, tenantId: instance.tenantId } })`.
`clientRefsBefore = clientRefsAfter` is the value read at `bindingFor(...).clientAttribute`. The call
stays where it is now: after the sign-off gate, and before the automated-transition audit and the
transaction.

**PATCH path** (`crm.service.ts` `updateEntity`):

1. After `assertProfileSetsValid`, compute `merged = deepMerge(entity.verticalAttributes ?? {}, updates.verticalAttributes)`
   **before** assigning it.
2. If `bindingFor(vertical, entity.type)` returns a binding, read `from` and `to` at `stageAttribute`
   from the old and merged attributes.
3. If `from` is a non-empty string and `to !== from`, call `assertMayLeaveStage` with `path: 'patch'`.
4. Only then assign `merged` and `save`.

Moving *into* a stage and editing other fields are never gated. Clearing the stage attribute is a
departure, and it is gated.

Both paths gate **any** departure from S, backwards included. Ordering is out of scope (§5). Today's
workflow-path gate already behaves this way.

### D4. The response

**409 Conflict.** It is a business-state refusal, in the same family as `lockedWhen`'s 409. It is
not 402, which ImmiStack already reads as an entitlement miss (`MER-TENANT-0006`). It replaces
today's 400 on the workflow path.

```jsonc
{
  "data": null,
  "meta": { "requestId": "…", "timestamp": "…", "version": "v1" },
  "error": {
    "code": "MER-RES-0006",
    "message": "Cannot leave 'signup_payment': 2 charges are outstanding on this matter or its client. Settle or cancel them, or ask a firm admin to override.",
    "details": {
      "gate": "payment",
      "path": "workflow",                 // or "patch"
      "recordId": "uuid",
      "fromStage": "signup_payment",
      "toStage": "portal_access",         // null when the attribute is being cleared
      "reason": "charges_outstanding",    // | "client_not_linked" | "record_unresolved"
      "clientScope": "linked",            // | "not_linked" | "not_declared"
      "overridable": true,
      "blocking": [
        {
          "id": "uuid",
          "amountMinor": 33000,           // same JSON type GET /payments items use [UNVERIFIED: number vs bigint string]
          "currency": "AUD",
          "status": "pending",            // | "failed"
          "description": "Engagement fee",
          "dueDate": null,
          "entityId": "uuid",             // null = an unattached client charge
          "atStep": null,
          "planKey": null
        }
      ],
      "totals": [ { "currency": "AUD", "amountMinor": 33000 } ],   // per currency, never summed across
      "truncated": false                  // true means 100 rows were returned and totals are a lower bound
    },
    "helpUrl": "…"
  }
}
```

**503 Service Unavailable, `MER-SRV-0005`.** This covers any failure reading the pack section,
the record, the client ids or `payments`:

```jsonc
"error": { "code": "MER-SRV-0005",
           "message": "The payment gate could not be evaluated, so this stage change was not made. Reference: <requestId>",
           "details": { "gate": "payment", "fromStage": "signup_payment", "overridable": false } }
```

There is no fallback to allowing the change. An override never waives a 503.

- Register both codes in `MeruErrorCode` (`src/common/types.ts`):
  `PAYMENT_GATE_BLOCKED = 'MER-RES-0006'` and `PAYMENT_GATE_UNAVAILABLE = 'MER-SRV-0005'`. The
  exception filter honours an explicit `code` only if it is in that enum
  (`http-exception.filter.ts:162-173`). It passes `details` through when the body carries it.
- A pack section that returns `null`, meaning no pack for this vertical, is **not** a failure. It
  means "not gated". The 503 is only for a read that threw.
- `record_unresolved` covers a workflow instance with no `entityId`, or one whose record does not
  load, on a gated step. It is overridable.

### D5. Override

- **Field:** `paymentGateOverride: { reason: string }` (`@IsString @Length(10, 500)`, nested
  `@ValidateNested`). It is added to `TransitionDto` and `UpdateEntityDto`, and stripped in the
  service so it is never merged or persisted onto the record.
- **Who may use it:** only an actor whose `roles` include `firm_admin`. A `staff`, `client` or bare
  `platform_admin` caller who sends the field gets **403 `MER-AUTH-0009`**, whether or not the gate
  would have blocked, so the outcome is deterministic. An impersonation session
  (`impersonatedBy` set) gets **403** always. This is the ADR 0027 precedent: an operator does not
  waive a firm's client debt on the firm's behalf.
- **What it waives:** a 409 for `charges_outstanding`, `client_not_linked` or `record_unresolved`.
  It never waives a 503. If the gate does not block, the field is ignored and no audit row is written.
- **Audit: three rows, one `changeId`.** *(Amended 2026-12-17 to match the code. The text this replaced
  said one CRITICAL row was written before the change. That over-recorded: when the save failed, the log
  said "overridden" about a change that never happened. Owen's FIX item 6 changed the code, and this
  records what it does.)* Source: `PaymentGateService.assertMayLeaveStage`
  (`src/billing/payment-gate.service.ts:405-520`), with the outcome reported by
  `CrmService.updateEntity` (`src/crm/crm.service.ts:838-846`) and `WorkflowService.transition`
  (`src/workflow/workflow.service.ts:815-818`).

  | # | When | Row | Strictness |
  |---|---|---|---|
  | 1 | **before** the change, after the gate decided it would block and the actor passed the D5 role check | `action: update`, `severity: WARNING`, `context.kind: "payment_gate_override_requested"` | **Strict.** If the write fails, the change is refused with **503** (`"Audit log unavailable — change refused"`, `MER-SRV-0002` per the service's contract comment, `:41-42`) and nothing is saved. If it cannot be recorded, it does not happen. |
  | 2a | **after** the save committed (PATCH: after `entityRepo.save` returns; workflow: after the transaction committed and the connection was released) | `action: approve`, `severity: CRITICAL`, `context.kind: "payment_gate_override"` | Best effort: logged on failure, never thrown. The change has already landed, and failing the request would tell the caller it had not. |
  | 2b | **instead of 2a** when the save or transaction failed | `action: update`, `severity: WARNING`, `context.kind: "payment_gate_override_not_applied"`, the error message in the description | Best effort. The original error is rethrown to the caller. |

  All three rows carry `entityType: 'universal_entity'`, the record's id (or `"unresolved"` for
  `record_unresolved`), the actor's id and email, and the same `context` facts:

  ```json
  { "changeId": "…", "kind": "payment_gate_override", "path": "patch", "fromStage": "…", "toStage": "…",
    "reason": "…", "clientScope": "…", "gateReason": "charges_outstanding",
    "blocking": [ { "id": "…", "amountMinor": 33000, "currency": "AUD", "status": "pending" } ],
    "truncated": false }
  ```

  It uses existing enum values, so **no migration** is needed. **The CRITICAL row states a fact: the
  override was applied.** Compliance queries for applied overrides filter on
  `action = 'approve' AND context->>'kind' = 'payment_gate_override'`. Attempts are
  `…_requested` rows. Group by `context->>'changeId'` to pair a request with its outcome.

  **The direction of error, stated.** No row ever claims an override that did not land. The remaining
  gap: if row 2a fails after a successful save, a `…_requested` row has no outcome row, but the change
  did happen. **A request row without an outcome means "outcome unknown". Read the record's stage
  history (`FR-5.10`, `recordStageChange`) before concluding either way.** Caveat: until ADR 0036 D1 ships,
  `recordStageChange` reads the flat `stage` ImmiStack never writes, so a PATCH-path move leaves no history.
  Reconcile from the record's current stage and the workflow instance history only. A rate of those above zero is
  an alert condition for Jonas's observability work.

  The service now returns the override record (`Promise<PaymentGateOverrideRecord | null>`, with
  `applied()` and `notApplied(err)`), not `Promise<void>` as D3's sketch says. The caller owns the
  outcome because only the caller knows whether the save landed.

  **What the operator accepts by accepting this ADR:** a `firm_admin` can move a matter past an
  unpaid charge, with a stated reason, and every such move is recorded before it is attempted and
  confirmed after it lands.

### D6. Stacking: GRC and every pack that does not opt in

- `grc.json` and its four overlays declare no `paymentGate` and no `paymentPlans`. `evaluate`
  returns `armed: false` **before any `payments` read**, and both callers proceed exactly as they do
  today. The only added work on a GRC PATCH is `bindingFor`'s pack-section read. `updateEntity`
  already reads the pack on every PATCH (`assertNoLockedFieldChanged`), so this adds no new failure mode.
- Immigration tenants **not pinned** to `au-immigration` resolve to the base pack. For them only
  D1(B) applies, which is today's behaviour exactly. See §4, consequence 1.
- **Owen's required spec:** a GRC tenant's `obligation` PATCH that changes a stage-like attribute,
  and a GRC workflow transition, each issue **zero** queries against `payments` and return as before.
  Then re-run the frontend sweep against both baselines (§7.2).

### D7. Read-only preview (build second; D1–D6 ship without it)

`GET /crm/entities/:id/payment-gate?toStage=` is staff and `firm_admin` only (`@Roles`) and goes
through `CrmService.getEntity`, so access is asserted. It returns `PaymentGateResult` plus
`{ stageAttribute, currentStage }`, using the same `evaluate()` call. It writes nothing and audits
nothing. The UI needs it to say *before* the click whether the server gate is armed and what blocks.
That is the only honest replacement for today's `EnforcementNotice` "the gate did not run" text.

## 3. Tenancy, query by query

The runtime role is `meru_app` (no `BYPASSRLS`). Every table read here is under `FORCE` RLS bound to
`app.current_tenant_id` by `TenantBindingInterceptor`. Each query **also** filters `tenantId`
explicitly:

| Query | Tenant scope | Within-tenant scope |
|---|---|---|
| Pack sections (`workflows`, `paymentPlans`) via `VerticalPackService` | Pin lookup uses the ambient `TenantContext` tenant. Pack rows are not tenant data. | n/a |
| Record load, workflow path: `findOne({ id: instance.entityId, tenantId: instance.tenantId })` | explicit + RLS | Callers are `@Roles(STAFF, FIRM_ADMIN)`. Nothing from the record is returned to the caller. |
| Record, PATCH path: already loaded by `updateEntity` with `{ id, tenantId }` and `access.assert(…,'write')` | explicit + RLS | unchanged |
| `clientIdsForRead`: `users {id, tenantId}`, `universal_entities {id, tenantId, type: person}`, `users` by email `WHERE "tenantId" = :tenantId` | explicit + RLS | Client ids come from the **stored record**, both before and after the change, never from a request parameter. |
| `payments` (D2) | `"tenantId" = :tenantId` + RLS | Both routes are staff-and-above. `details.blocking` goes only to a caller who can already list the firm's ledger. |
| Audit write | the record's `tenantId` | append-only, hash-chained |

No cache key, storage prefix, job or cookie is added. The PATCH path's client ids come from the
record, so the "does it call `assertOwnsEntity`" test (§8) does not arise: no caller-supplied id is trusted.

## 4. Consequences, including the unpleasant ones

1. **The server gate is armed only for firms pinned to `au-immigration`.** Provisioning creates no
   pin. For an unpinned ImmiStack firm the browser remains the only gate, exactly as today, and the
   PATCH fallback still bypasses it. Mira must not remove the browser check or soften
   `EnforcementNotice` on the strength of this ADR alone. Use D7's `armed` flag.
   `[NEEDS DATA: tenant_config_pins rows for every ImmiStack tenant on dev and prod]`
2. **The pack must be reloaded to arm anything.** `render.yaml:139` sets
   `SKIP_CONFIG_PACK_LOADER=true`. Until `POST /api/v1/jobs/packs/reload` runs on each environment,
   `au-immigration` stays at its loaded version and D1(A) is inert. This is an operator action, made
   deliberately; it is not a side effect of the deploy.
3. **The workflow path changes 400 → 409**, with a structured body. ImmiStack's `setMatterStage`
   rethrows any 4xx verbatim, so the frontend keeps working, but specs asserting 400 on arrears must change.
4. **Stricter than the browser in two places.** `failed` charges block. A charge on another matter of
   the same client does *not* block; the browser counts the whole client ledger. Both are deliberate.
   The second is the more precise rule, now that `entityId` is consulted.
5. **Hand-raised charges block at every gated stage until settled.** A government fee raised early
   blocks leaving `signup_payment`. Staff have to raise charges when they fall due, or a `firm_admin`
   overrides. Tagging a hand-raised charge to a stage is deferred (§5).
6. **Backward moves out of a gated stage are blocked too.** Moving a matter back to `cost_agreement`
   to fix the agreement needs the charge settled or an override.
7. **No per-firm opt-out.** The step flag is pack-level, so every firm on the AU pack is gated. Today
   the browser already gates them all. Pin `overrides` are not merged on the read path, so a per-firm
   switch is not available cheaply.
8. **A transition followed by a sync PATCH can diverge.** If a charge is raised between ImmiStack's
   transition call and its `matter.stage` sync PATCH, the PATCH is refused and the instance is ahead
   of the display field. The UI shows the 409. Re-running the sync after settling repairs it.
9. **One more pack read per PATCH**, `workflows` via `bindingFor`. `[UNVERIFIED: whether
   VerticalPackService.section caches; if not, this is one extra config_packs read per PATCH]`
10. **Coordination risk.** `pack.schema.ts` and `config-pack.schema.json` already carry another
    owner's uncommitted hunks (`cardDataGuard`, ADR 0026). Luke's hunks are in different regions
    (`WorkflowStepSchema` ~:37-69, the `workflows` element ~:838). The orchestrator must stage by
    hunk. Regenerating the JSON schema will contain both owners' changes.

## 5. Deferred: explicitly not in this round

- `atStep` on `POST /payments`, so staff can tag a hand-raised charge to a gate. This is what would
  let the frontend's `paidGates` stop being "always none".
- Stage ordering. "A portion due at an earlier, overridden step re-blocks at later gates" and
  "only forward moves are gated" both need the order of the pack workflow. Not built.
- A dedicated `AuditAction.PAYMENT_GATE_OVERRIDDEN`. It needs an irreversible `ALTER TYPE … ADD VALUE`.
- A per-firm switch (tenant-pin `overrides` on the read path).
- A time-limited or pre-authorised waiver. Each override is one-shot, per change.
- Fixing `CrmService.recordStageChange` (`crm.service.ts:236-266`), which reads the top-level
  `verticalAttributes.stage` that ImmiStack never writes. ImmiStack's `stageHistory`
  (FR-5.10, "days in stage") is therefore never recorded. `stageAttribute` is the natural fix, but it
  is a separate change with its own spec.
- Gating the subclass workflows (`wf_student_500` etc., step `payment`). The data change is one flag
  each, once ImmiStack drives those stage keys.

**Update 2026-12-17:** ADR 0036 takes up stage ordering (its D2), `atStep` on `POST /payments` (D3) and
`recordStageChange` (D1). Gating the subclass workflows stays deferred here.

## 6. Options considered and rejected

- **Vocabulary in core** (a hard-coded `['signup_payment','apf','lodgement_fee']` list or the
  `matter.stage` path). Rejected under the 80/20 rule. It would gate GRC on any coincidental key, and
  a pack edit would not reach it.
- **Arm the gate from the step's `type: "payment"`.** This needs no new key, but it silently arms
  every existing and future payment step in every pack, including the four subclass workflows whose
  stage keys the UI never writes. Policy should be opted into, not inferred from presentation.
- **Declare the gate on `entityTypes[]`** instead of the workflow. It would need an edit to base
  `immigration.json`, which another owner is changing. It would also be a second place to declare
  something the workflow step already describes.
- **Forbid stage writes on PATCH and force everything through the workflow engine.** This is the
  right end state, but it breaks every ImmiStack matter without an instance, and today that is most
  of them. Not days of work.
- **Only `planKey`/`atStep`-tagged rows block (extending `arrearsBlocking`).** Nothing writes those
  for ImmiStack, so the gate would stay inert. That is the defect we are fixing.
- **Fail open on a read error ("payments unavailable, allow").** Rejected under §7.3. An unknown
  ledger is not a clean one.

## 7. What would make this decision wrong later: the triggers to revisit

- **Most matters run on workflow instances.** Then the PATCH gate should become a PATCH *refusal*
  of stage writes, and D3's second caller goes away.
- **Firms ask to disable the gate**, or partners need per-firm policy (ADR 0028). Then move the flag
  to a tenant-overridable setting.
- **A second vertical adopts payment-gated stages with a different scope rule** (for example, charges
  on a parent record). Then `scope` becomes a pack field rather than D2's fixed rule.
- **Overrides become frequent.** If `context->>'kind' = 'payment_gate_override'` exceeds roughly 5% of
  gated departures `[NEEDS DATA: baseline once live]`, the rule is wrong for how firms actually bill
  (likely consequence 5), and `atStep` on `POST /payments` moves up.
- **Card or Stripe Connect settlement lands (ADR 0021).** Then `pending` may mean "in flight", and
  blocking on it should be re-examined.
- **Anything starts refusing or allowing an action on `atOrAfterSubmission` (D1a).** Today it only
  sets an audit severity, where over-recording is safe. A gate needs the record's history, not a
  per-step flag, so redesign before reusing it.
- **`…_requested` rows without an outcome row appear (D5).** Then the best-effort outcome write is
  failing after saves land, and the outcome row should move inside the save's transaction.

## 8. Rollback

There is no migration and no schema change to any table.

1. **Data rollback, seconds, no deploy.** Set `au-immigration` back to a version without the
   `paymentGate` flags. Bump it, because the loader only moves forward: ship 2.9.1 with the three
   flags removed, then `POST /api/v1/jobs/packs/reload`. D1(A) is disarmed; D1(B) behaves as before.
2. **Code rollback.** Revert the commit. `WorkflowService.transition` returns to `arrearsBlocking`
   with a 400, and `updateEntity` loses the hook. Packs carrying the new keys still load on the old
   code, because Zod strips the unknown keys. The two `MeruErrorCode` values become unused.
3. **Override audit rows** are append-only and stay. They are history, not state.
4. **`atOrAfterSubmission` (D1a).** Ship `au-immigration` 2.9.1 without the four flags and reload.
   VAC dismissals then log at WARNING with `stageKnown: false`. Reverting the code is safe because Zod
   strips the key from stored packs.
