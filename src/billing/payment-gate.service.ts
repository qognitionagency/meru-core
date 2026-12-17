/**
 * PAYMENT GATE — WHAT A CALLER RECEIVES (ADR 0030 D4/D5). Contract notes for
 * the frontend; this comment changes nothing. Both stage-write routes answer
 * the same way: `PATCH /crm/entities/:id` (`details.path: "patch"`) and
 * `POST /workflows/instances/:id/transition` (`details.path: "workflow"`).
 * Every body is the standard envelope `{ data: null, meta, error }`.
 *
 * 409 · `error.code` "MER-RES-0006" — refused; a firm_admin may override.
 *   error.details = {
 *     gate: "payment",
 *     path: "patch" | "workflow",
 *     recordId: string | null,            // null only for record_unresolved
 *     fromStage: string | null,           // the stage left; null/undeclared = unknown (ADR 0036 D2)
 *     passedStage: string | null,         // the gated step PASSED that refused (D2); null = the stage left refused
 *     toStage: string | null,             // null = stage attribute cleared
 *     reason: "charges_outstanding" | "charge_not_raised" | "client_not_linked" | "record_unresolved",
 *     expected: Array<{ source: "fee" | "plan", key: string, label: string }>,
 *                                         // charge_not_raised only: what the pack offers to raise
 *                                         // for the step ([] when it declares none, and for other reasons)
 *     clientScope: "linked" | "not_linked" | "not_declared",
 *     overridable: true,
 *     blocking: Array<{
 *       id: string, amountMinor: number, currency: string,
 *       status: "pending" | "failed", description: string,
 *       dueDate: string | null,           // ISO date once serialised
 *       entityId: string | null,          // null = unattached client charge
 *       atStep: string | null, planKey: string | null,
 *     }>,                                 // oldest first, at most 100
 *     totals: Array<{ currency: string, amountMinor: number }>, // per currency, never summed across
 *     truncated: boolean,                 // true: >100 matched; totals are a lower bound
 *   }
 *   `reason: "client_not_linked"` (the pack declares a client attribute and
 *   it is empty before AND after the change) and `"record_unresolved"` arrive
 *   with `blocking: []` and `totals: []`. An empty list there means "could
 *   not be checked", never "nothing owed" — render it as unknown (§5.2).
 *
 * 503 · "MER-SRV-0005" — the gate could not be evaluated (pack, client ids or
 *   payments read failed). Not overridable; retry.
 *   error.details = { gate: "payment", fromStage: string | null, overridable: false }
 *
 * Override — send `paymentGateOverride: { reason: string(10..500) }` in the
 * same body:
 *   403 · "MER-AUTH-0009" — the caller is not firm_admin, or is in an
 *         impersonation session; returned whether or not the gate would block.
 *   503 · "MER-SRV-0002", message "Audit log unavailable — change refused" —
 *         the override's request audit row could not be written; nothing changed.
 *   Success is the route's normal 200 body. The override is never stored on
 *   the record. Audit: a `payment_gate_override_requested` row before the
 *   change, then `payment_gate_override` (CRITICAL, action `approve`) once it
 *   landed, or `payment_gate_override_not_applied` if it did not. Each row
 *   also carries `context.event` (`payment_gate.waiver_requested`,
 *   `payment_gate.waived`, `payment_gate.waiver_not_applied`) and flat
 *   `context.stage`, `context.recordId` and `context.reason`.
 */
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Equal, In, IsNull, Or, Repository } from 'typeorm';
import * as crypto from 'crypto';
import {
  Payment,
  PaymentDirection,
  PaymentStatus,
} from './entities/payment.entity';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import { PaymentsService } from './payments.service';
import { FeeScheduleService } from './fee-schedule.service';
import { AuditService } from '../audit/audit.service';
import {
  AuditAction,
  AuditSeverity,
} from '../audit/entities/audit-log.entity';
import { MeruErrorCode, type UserPayload } from '../common/types';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import {
  readAttributePath,
  stageBindingOf,
  StageBindingConflictError,
} from '../tenant/services/pack-stage-binding';
import { TenantContext } from '../core/tenancy/tenant-context';
import { SYSTEM_ACTOR } from '../common/access';

/** One gate check, as both callers describe it. ADR 0030 D3. */
export interface PaymentGateCheck {
  tenantId: string;
  vertical: string | null;
  path: 'workflow' | 'patch';
  /** null only when a workflow instance has no record (or it did not load). */
  record: { id: string; type: string } | null;
  /**
   * The entity type to look the gate up by when `record` is null — the
   * workflow instance's own `entityType`. Ignored when `record` is set.
   */
  entityType?: string;
  /**
   * The stage being left. null (no stage yet) or a value the pack does not
   * declare is an UNKNOWN position: ADR 0036 D2 then checks every gated step
   * before the target.
   */
  fromStage: string | null;
  /** null = the stage attribute is being cleared. */
  toStage: string | null;
  /** Raw values of the pack's `clientAttribute` on the stored record, before the change. */
  clientRefsBefore: unknown[];
  /** …and after it. The union is used, so repointing cannot dodge the gate. */
  clientRefsAfter: unknown[];
  actor: {
    id: string;
    roles: string[];
    email?: string;
    impersonatedBy?: UserPayload['impersonatedBy'];
  };
  override?: { reason: string } | null;
}

export type PaymentGateReason =
  | 'charges_outstanding'
  /** ADR 0036 D3: a step armed by its own flag, and no live charge tagged to it. */
  | 'charge_not_raised'
  | 'client_not_linked'
  | 'record_unresolved';

/** ADR 0036 D3.3: what the pack offers to raise for a step. Labels only, never amounts. */
export interface ExpectedCharge {
  source: 'fee' | 'plan';
  key: string;
  label: string;
}

export type PaymentGateClientScope = 'linked' | 'not_linked' | 'not_declared';

export interface BlockingCharge {
  id: string;
  /** A number, as `GET /payments` items serialise it (`PaymentsService.present`). */
  amountMinor: number;
  currency: string;
  status: PaymentStatus;
  description: string;
  dueDate: Date | null;
  entityId: string | null;
  atStep: string | null;
  planKey: string | null;
}

export interface PaymentGateResult {
  /** false: this stage is not gated, and nothing was read from `payments`. */
  armed: boolean;
  blocking: BlockingCharge[];
  reason: PaymentGateReason | null;
  clientScope: PaymentGateClientScope;
  /** true: more than 100 rows matched; `blocking` and the totals are a lower bound. */
  truncated: boolean;
  /** `charge_not_raised` only: the pack's fees and plan stages for the step. Otherwise []. */
  expected: ExpectedCharge[];
}

/**
 * Returned by {@link PaymentGateService.assertMayMove} when a
 * `firm_admin` override waived a refusal. The caller makes the stage change,
 * then reports the outcome: `applied()` writes the CRITICAL "overridden" row,
 * `notApplied(err)` a WARNING row saying the waived change did not land.
 * Both are best-effort and never throw: the strict request row written before
 * the change already records that the override was asked for.
 */
export interface PaymentGateOverrideRecord {
  changeId: string;
  applied(): Promise<void>;
  notApplied(err: unknown): Promise<void>;
}

export interface PaymentGateBinding {
  stageAttribute: string;
  clientAttribute: string | null;
  /** The bound workflow's step ids, in its order (ADR 0036 D2). */
  knownSteps: string[];
}

/** The slice of a pack workflow the gate reads. Mirrors WorkflowStepSchema + ADR 0030 D1. */
interface PackWorkflow {
  id?: string;
  entityType?: string;
  stageAttribute?: string;
  clientAttribute?: string;
  steps?: Array<{ id?: string; paymentGate?: boolean }>;
}

interface PackPaymentPlan {
  key?: string;
  label?: string;
  blockProgressOnArrears?: boolean;
  stages?: Array<{ atStep?: string; label?: string }>;
}

interface PackFee {
  key?: string;
  label?: string;
  atStep?: string;
}

/** Rows read for the step gate. One more than reported, to know it was cut. */
const MAX_BLOCKING = 100;

/**
 * The server-side payment gate (ADR 0030): whether a record may leave a
 * pack-gated stage while charges are outstanding.
 *
 * **One function, two callers.** `WorkflowEngineService.transition` and
 * `CrmService.updateEntity` (the `PATCH /crm/entities/:id` stage write) both
 * call {@link assertMayMove} and nothing else, so the two write paths
 * cannot disagree about what blocks.
 *
 * **Declared by the pack, never named here (§5.5).** A stage is gated when a
 * pack workflow for the record's type marks that step `paymentGate: true`
 * (D1 A), or when a `paymentPlans[]` entry with `blockProgressOnArrears`
 * lists it (D1 B, the pre-existing rule, read through
 * `FeeScheduleService.arrearsBlocking` unchanged). A step's `type: "payment"`
 * does not turn the gate on. Where the stage and the client live on the
 * record comes from the workflow's `stageAttribute` / `clientAttribute`;
 * core never knows the word "matter".
 *
 * **Fails closed.** Any read that throws — the pack, the client ids,
 * `payments` — is 503 `MER-SRV-0005` and the change is not made. A missing
 * pack (`null`) is not a failure: it means nothing is gated.
 *
 * **Stacking (§5.5b).** A pack that declares no gate and no plans — every GRC
 * pack — is decided before any `payments` read: `armed: false`.
 *
 * Tenant scope, query by query (ADR 0030 §3): the pack read resolves the
 * ambient tenant's pin (`VerticalPackService`, pack rows are not tenant data);
 * `clientIdsForRead` filters `"tenantId"` explicitly; the `payments` read
 * names `tenantId` in every branch of its `where`; the audit row is filed
 * under `tenantId`. All of it also runs under FORCE RLS as `meru_app`, bound
 * by `TenantBindingInterceptor`. Client ids come from the stored record,
 * never from the request.
 */
@Injectable()
export class PaymentGateService {
  private readonly logger = new Logger(PaymentGateService.name);
  /**
   * `tenant|vertical|type` keys already checked for "not armed here, armed
   * in another pack", so the check (one `config_packs` read) and its signal
   * run once per process, not on every stage write. Per process: a restart,
   * or a pin added later, re-checks.
   */
  private readonly notArmedChecked = new Set<string>();

  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    private readonly packs: VerticalPackService,
    private readonly payments: PaymentsService,
    @Inject(forwardRef(() => FeeScheduleService))
    private readonly feeSchedule: FeeScheduleService,
    private readonly audit: AuditService,
  ) {}

  /** Read a dot path (`matter.stage`) out of `verticalAttributes`. */
  static readAttribute(attrs: unknown, path: string): unknown {
    return readAttributePath(attrs, path);
  }

  /**
   * Refuse an override from anyone who may not give one, before anything is
   * evaluated, so the outcome does not depend on whether the gate would
   * have blocked. Only `firm_admin`; never an impersonation session (ADR
   * 0027 precedent: an operator does not waive a firm's client debt).
   * Callers with an override in hand call this up front even when no stage
   * moves; {@link assertMayMove} calls it too.
   */
  assertOverrideAllowed(
    actor: PaymentGateCheck['actor'],
    override: PaymentGateCheck['override'],
  ): void {
    if (!override) return;
    if (actor.impersonatedBy) {
      throw new ForbiddenException({
        code: MeruErrorCode.AUTH_INSUFFICIENT_ROLE,
        message:
          'A payment-gate override cannot be given from an impersonation session.',
      });
    }
    if (!(actor.roles ?? []).includes(PlatformRole.FIRM_ADMIN)) {
      throw new ForbiddenException({
        code: MeruErrorCode.AUTH_INSUFFICIENT_ROLE,
        message: 'Only a firm admin may override the payment gate.',
      });
    }
  }

  /**
   * The pack's stage/client attribute paths for this entity type, or null
   * when no workflow for the type declares a `stageAttribute` (every GRC
   * type, and every unpinned immigration tenant today). For `CrmService`,
   * which needs to know where the stage is before it can tell a stage
   * change from any other edit. 503 if the pack cannot be read.
   */
  async bindingFor(
    vertical: string | null,
    entityType: string,
  ): Promise<PaymentGateBinding | null> {
    const { workflows, packCode, packCountry } = await this.readPack(vertical, null);
    const binding = this.bindingOf(workflows, entityType);
    // ADR 0037 D2: only a firm served a pack with no country (no country pin,
    // the "missing" state) is signalled. A firm pinned to an overlay that
    // binds no stage by design (CA, GB, NZ) is a declared state, not a fault.
    if (!binding && !packCountry) await this.noteNotArmed(vertical, entityType, packCode);
    return binding;
  }

  /**
   * Pure evaluation: what would block leaving `fromStage`. Writes nothing.
   * Throws 503 `MER-SRV-0005` on any read failure.
   */
  async evaluate(check: PaymentGateCheck): Promise<PaymentGateResult> {
    const entityType = check.record?.type ?? check.entityType ?? '';
    const { workflows, plans, fees } = await this.readPack(
      check.vertical,
      check.fromStage,
    );

    const stepGated =
      check.fromStage !== null && isStepGated(workflows, entityType, check.fromStage);
    const planGated =
      check.fromStage !== null && isPlanGated(plans, check.fromStage);

    const binding = this.bindingOf(workflows, entityType);
    const clientAttribute = binding?.clientAttribute ?? null;

    if (!stepGated && !planGated) {
      return {
        armed: false,
        blocking: [],
        reason: null,
        clientScope: clientAttribute ? 'linked' : 'not_declared',
        truncated: false,
        expected: [],
      };
    }
    // From here `fromStage` is a declared, gated step id.
    const stage = check.fromStage as string;

    if (!check.record) {
      return {
        armed: true,
        blocking: [],
        reason: 'record_unresolved',
        clientScope: clientAttribute ? 'not_linked' : 'not_declared',
        truncated: false,
        expected: [],
      };
    }

    // Client references from the stored record, before and after the change.
    const refs = Array.from(
      new Set(
        [...check.clientRefsBefore, ...check.clientRefsAfter].filter(
          (r): r is string => typeof r === 'string' && r.trim() !== '',
        ),
      ),
    );
    const clientScope: PaymentGateClientScope = !clientAttribute
      ? 'not_declared'
      : refs.length
        ? 'linked'
        : 'not_linked';

    const byId = new Map<string, Payment>();
    let truncated = false;
    let notRaised = false;

    if (stepGated) {
      const clientIds =
        clientScope === 'linked'
          ? await this.unavailableOnThrow(check, async () => {
              const sets = await Promise.all(
                refs.map((r) => this.payments.clientIdsForRead(check.tenantId, r)),
              );
              return Array.from(new Set(sets.flat()));
            })
          : [];

      // Tenant scope: `tenantId` in BOTH branches of the OR, plus RLS.
      const common = {
        tenantId: check.tenantId,
        direction: PaymentDirection.INBOUND,
        status: In([PaymentStatus.PENDING, PaymentStatus.FAILED]),
        atStep: Or(IsNull(), Equal(stage)),
      };
      const where: Array<Record<string, unknown>> = [
        { ...common, entityId: check.record.id },
      ];
      if (clientIds.length) {
        where.push({ ...common, entityId: IsNull(), clientId: In(clientIds) });
      }

      const rows = await this.unavailableOnThrow(check, () =>
        this.paymentRepo.find({
          where: where as never,
          order: { createdAt: 'ASC' },
          take: MAX_BLOCKING + 1,
        }),
      );
      truncated = rows.length > MAX_BLOCKING;
      for (const r of rows.slice(0, MAX_BLOCKING)) byId.set(r.id, r);

      // ADR 0036 D3.1: nothing outstanding — has a charge for THIS step ever
      // been raised? Inbound, `atStep = S` exactly (never `feeKey`, so an
      // expanded fee and a hand-raised charge count alike), and live:
      // pending, failed or paid. Cancelled and refunded rows do not count.
      // Same two branches as above. Skipped when the client is not linked:
      // unattached client rows cannot be read, so the answer is unknown and
      // `client_not_linked` (0030 D2) is the refusal.
      //
      // Tenant scope: `tenantId` in BOTH branches of the OR, plus RLS; the
      // client ids come from the stored record, never the request.
      if (byId.size === 0 && clientScope !== 'not_linked') {
        const live = {
          tenantId: check.tenantId,
          direction: PaymentDirection.INBOUND,
          status: In([PaymentStatus.PENDING, PaymentStatus.FAILED, PaymentStatus.PAID]),
          atStep: Equal(stage),
        };
        const raisedWhere: Array<Record<string, unknown>> = [
          { ...live, entityId: check.record.id },
        ];
        if (clientIds.length) {
          raisedWhere.push({ ...live, entityId: IsNull(), clientId: In(clientIds) });
        }
        const raised = await this.unavailableOnThrow(check, () =>
          this.paymentRepo.find({ where: raisedWhere as never, take: 1 }),
        );
        notRaised = raised.length === 0;
      }
    }

    if (planGated) {
      const arrears = await this.unavailableOnThrow(check, () =>
        this.feeSchedule.arrearsBlocking(
          check.tenantId,
          check.vertical,
          check.record!.id,
          stage,
        ),
      );
      for (const r of arrears) if (!byId.has(r.id)) byId.set(r.id, r);
    }

    const blocking = Array.from(byId.values()).map(toBlockingCharge);
    // Order (ADR 0036 D3.1 item 4): outstanding wins; then an unlinked
    // client (unknown, 0030 D2); then nothing raised. A step armed only by a
    // plan (0030 D1 B) never answers `charge_not_raised`.
    const reason: PaymentGateReason | null = blocking.length
      ? 'charges_outstanding'
      : stepGated && clientScope === 'not_linked'
        ? 'client_not_linked'
        : notRaised
          ? 'charge_not_raised'
          : null;

    return {
      armed: true,
      blocking,
      reason,
      clientScope,
      truncated,
      expected: reason === 'charge_not_raised' ? expectedFor(fees, plans, stage) : [],
    };
  }

  /**
   * The only thing either caller invokes. Returns `null` when the record may
   * leave `fromStage` with nothing to record; otherwise 409 `MER-RES-0006`,
   * or — for a `firm_admin` with an override — a strict REQUEST audit row
   * and a {@link PaymentGateOverrideRecord} the caller completes after the
   * change (Owen's FIX item 6: request → change → applied/not_applied, IAM's
   * `auditedChange` pattern). A request row that cannot be written refuses
   * the change with 503 (§5.4: if it cannot be recorded it does not happen).
   * The CRITICAL "overridden" row states a fact, so it is written only by
   * `applied()`, after the change landed; a failed save therefore leaves a
   * request row and a not_applied row, never a false "overridden" record.
   * An override never waives a 503.
   */
  async assertMayMove(
    check: PaymentGateCheck,
  ): Promise<PaymentGateOverrideRecord | null> {
    this.assertOverrideAllowed(check.actor, check.override);
    // The workflow path reaches the gate without asking `bindingFor` first.
    await this.bindingFor(check.vertical, check.record?.type ?? check.entityType ?? '');

    // ADR 0036 D2: the stage left, then every gated step the move PASSES, in
    // the bound workflow's order. Each is evaluated exactly as if the record
    // were leaving it. The first refusal is the 409; an override waives all
    // of them at once and lists each in `context.passed`.
    const passed = await this.passedSteps(check);
    const refusals: Array<{ stage: string | null; passed: boolean; result: PaymentGateResult }> = [];
    const left = await this.evaluate(check);
    if (left.reason) refusals.push({ stage: check.fromStage, passed: false, result: left });
    for (const k of passed) {
      const r = await this.evaluate({ ...check, fromStage: k });
      if (r.reason) refusals.push({ stage: k, passed: true, result: r });
    }
    if (!refusals.length) return null;

    const first = refusals[0];
    const result = first.result;
    const passedStage = first.passed ? first.stage : null;

    if (!check.override) {
      throw new ConflictException({
        code: MeruErrorCode.PAYMENT_GATE_BLOCKED,
        message: refusalMessage(check, result, passedStage),
        details: {
          gate: 'payment',
          path: check.path,
          recordId: check.record?.id ?? null,
          fromStage: check.fromStage,
          passedStage,
          toStage: check.toStage,
          reason: result.reason,
          clientScope: result.clientScope,
          overridable: true,
          blocking: result.blocking,
          totals: totalsByCurrency(result.blocking),
          truncated: result.truncated,
          expected: result.expected,
        },
      });
    }

    const override = check.override;
    const changeId = crypto.randomUUID();
    const base = {
      tenantId: check.tenantId,
      userId: check.actor.id,
      userEmail: check.actor.email,
      entityType: 'universal_entity',
      // record_unresolved has no record; the audit row still needs an id.
      entityId: check.record?.id ?? 'unresolved',
    };
    const facts = {
      changeId,
      // Flat, for the audit screen's label (dev browser run, 2026-12-17):
      // the stage whose gate was waived and the record it was waived on: the
      // step the move PASSED when that refused first, else the stage left.
      stage: passedStage ?? check.fromStage,
      recordId: check.record?.id ?? null,
      path: check.path,
      fromStage: check.fromStage,
      toStage: check.toStage,
      reason: override.reason,
      gateReason: result.reason,
      passedStage,
      // ADR 0036 D2: one reason covers the whole move; each refusing step
      // passed is listed with its own gate reason.
      passed: refusals
        .filter((r) => r.passed)
        .map((r) => ({
          stage: r.stage,
          gateReason: r.result.reason,
          blocking: r.result.blocking.map((b) => ({
            id: b.id,
            amountMinor: b.amountMinor,
            currency: b.currency,
            status: b.status,
          })),
        })),
      clientScope: result.clientScope,
      blocking: result.blocking.map((b) => ({
        id: b.id,
        amountMinor: b.amountMinor,
        currency: b.currency,
        status: b.status,
      })),
      truncated: result.truncated,
    };

    try {
      await this.audit.logEvent({
        ...base,
        action: AuditAction.UPDATE,
        severity: AuditSeverity.WARNING,
        description:
          `Payment gate override requested leaving '${check.fromStage}' ` +
          `(${result.reason}): ${override.reason}`,
        context: {
          event: 'payment_gate.waiver_requested',
          kind: 'payment_gate_override_requested',
          ...facts,
        },
      });
    } catch (err) {
      this.logger.error(
        `Payment-gate override could not be audited (tenant ${check.tenantId}, ` +
          `record ${check.record?.id ?? 'none'}); change refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException(
        'Audit log unavailable — change refused',
      );
    }

    const bestEffort = async (label: string, write: () => Promise<unknown>) => {
      try {
        await write();
      } catch (err) {
        this.logger.error(
          `Payment-gate override ${label} row failed (changeId ${changeId}): ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    };

    return {
      changeId,
      applied: () =>
        bestEffort('applied', () =>
          this.audit.logEvent({
            ...base,
            action: AuditAction.APPROVE,
            severity: AuditSeverity.CRITICAL,
            description:
              `Payment gate waived by a firm admin at stage '${passedStage ?? check.fromStage}' ` +
              `(${result.reason}): ${override.reason}`,
            context: { event: 'payment_gate.waived', kind: 'payment_gate_override', ...facts },
          }),
        ),
      notApplied: (err: unknown) =>
        bestEffort('not_applied', () =>
          this.audit.logEvent({
            ...base,
            action: AuditAction.UPDATE,
            severity: AuditSeverity.WARNING,
            description:
              `Payment gate override leaving '${check.fromStage}' not applied: ` +
              (err instanceof Error ? err.message : String(err)),
            context: {
              event: 'payment_gate.waiver_not_applied',
              kind: 'payment_gate_override_not_applied',
              ...facts,
            },
          }),
        ),
    };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * ADR 0036 D2: the gated steps a move passes, in order, excluding the stage
   * left and the target. Empty for a type with no binding (every GRC type),
   * for a target the pack does not declare or a cleared stage, and for a
   * backward move. An undeclared or absent starting stage is an unknown
   * position: every gated step before the target is returned (fails closed).
   * More than one stage-binding workflow for the type makes the order
   * ambiguous: treated the same as an unknown position.
   */
  private async passedSteps(check: PaymentGateCheck): Promise<string[]> {
    if (check.toStage === null) return [];
    const entityType = check.record?.type ?? check.entityType ?? '';
    const { workflows, plans } = await this.readPack(check.vertical, check.fromStage);
    const binding = this.bindingOf(workflows, entityType);
    if (!binding) return [];

    const known = binding.knownSteps;
    const j = known.indexOf(check.toStage);
    if (j < 0) return [];

    const bindingWorkflows = workflows.filter(
      (w) => w.entityType === entityType && typeof w.stageAttribute === 'string',
    ).length;
    const i =
      bindingWorkflows === 1 && check.fromStage !== null
        ? known.indexOf(check.fromStage)
        : -1;
    const range = i >= 0 ? (j > i ? known.slice(i + 1, j) : []) : known.slice(0, j);
    return range.filter(
      (k) =>
        k !== check.fromStage &&
        (isStepGated(workflows, entityType, k) || isPlanGated(plans, k)),
    );
  }

  /**
   * Called only for a firm served the base pack (no country pin; ADR 0037
   * D2 "missing"). The tenant's pack binds no stage for this type. Fine for GRC (no pack
   * binds one), but if ANOTHER active pack of the same vertical does — the
   * AU overlay, for a firm that is not pinned to it — the gate is silently
   * not armed for this firm. Never refused here (whether unpinned firms are
   * gated is the operator's decision, not this code's); made visible
   * instead (§7.3): an error log and a WARNING audit row on the tenant,
   * once per tenant and type per process. Best-effort: a failure here is
   * logged and never blocks the write.
   *
   * Tenant scope: the tenant is the ambient `TenantContext` (bound from the
   * JWT by `TenantBindingInterceptor`); `config_packs` rows are not tenant
   * data; the audit row is filed under that tenant.
   */
  private async noteNotArmed(
    vertical: string | null,
    entityType: string,
    resolvedPack: string | null,
  ): Promise<void> {
    const tenantId = TenantContext.getTenantId();
    if (!tenantId || !vertical || !entityType) return;
    const key = `${tenantId}|${vertical}|${entityType}`;
    if (this.notArmedChecked.has(key)) return;
    this.notArmedChecked.add(key);
    try {
      const bindingPacks = await this.packs.bindingPacksFor(vertical, entityType);
      if (!bindingPacks.length) return;
      // ADR 0037 D2: the operator's "no country pack" is a decision, not a
      // missing pin; only "missing" is signalled.
      if (await this.packs.noCountryPackByDecision(tenantId)) return;
      this.logger.error(
        `Payment gate not armed for tenant ${tenantId}: its pack ` +
          `'${resolvedPack ?? 'none'}' binds no stage for '${entityType}', but ` +
          `${bindingPacks.join(', ')} does. Stage moves on '${entityType}' ` +
          'records are NOT checked for unpaid charges until the tenant is ' +
          'pinned to one of them (POST /config-packs/pin/:tenantId).',
      );
      await this.audit.logEvent({
        tenantId,
        userId: SYSTEM_ACTOR.id,
        action: AuditAction.READ,
        severity: AuditSeverity.WARNING,
        entityType: 'tenant',
        entityId: tenantId,
        description:
          `Payment gate not armed: pack '${resolvedPack ?? 'none'}' binds no ` +
          `stage for '${entityType}'; ${bindingPacks.join(', ')} would.`,
        context: {
          event: 'payment_gate.not_armed',
          vertical,
          recordType: entityType,
          resolvedPack,
          bindingPacks,
        },
      });
    } catch (err) {
      this.logger.error(
        `Could not check whether the payment gate is armed for tenant ${tenantId}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  private async readPack(
    vertical: string | null,
    fromStage: string | null,
  ): Promise<{
    workflows: PackWorkflow[];
    plans: PackPaymentPlan[];
    fees: PackFee[];
    packCode: string | null;
    /** The served pack's `country`; null = the vertical's base pack, no country pin. */
    packCountry: string | null;
  }> {
    // failClosed: a pin that cannot be read is a 503, never the base pack,
    // which for an AU firm binds no stage and would silently allow the move.
    const pack = await this.unavailableOnThrow(
      { fromStage, tenantId: '', record: null },
      () => this.packs.forVertical(vertical, { failClosed: true }),
    );
    const schema = (pack?.schema ?? {}) as Record<string, unknown>;
    const workflows = Array.isArray(schema.workflows)
      ? (schema.workflows as PackWorkflow[])
      : [];
    const plans = Array.isArray(schema.paymentPlans)
      ? (schema.paymentPlans as PackPaymentPlan[])
      : [];
    const fees = Array.isArray(schema.fees) ? (schema.fees as PackFee[]) : [];
    const country = typeof schema.country === 'string' && schema.country ? schema.country : null;
    return { workflows, plans, fees, packCode: pack?.code ?? null, packCountry: country };
  }

  /**
   * The declared binding for a type. The loader refuses a pack whose
   * workflows for one type disagree (`ConfigPackLoaderService.
   * stageBindingProblems`); if a stored pack disagrees anyway, the gate
   * cannot know where the stage is and answers 503 rather than guess.
   */
  private bindingOf(
    workflows: PackWorkflow[],
    entityType: string,
  ): PaymentGateBinding | null {
    try {
      const binding = stageBindingOf(workflows, entityType);
      return binding
        ? {
            stageAttribute: binding.stageAttribute,
            clientAttribute: binding.clientAttribute,
            knownSteps: binding.knownSteps,
          }
        : null;
    } catch (err) {
      if (!(err instanceof StageBindingConflictError)) throw err;
      this.logger.error(err.message);
      throw unavailable(null);
    }
  }

  private async unavailableOnThrow<T>(
    check: {
      fromStage: string | null;
      tenantId: string;
      record: { id: string } | null;
    },
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (err) {
      this.logger.error(
        `Payment gate could not be evaluated (tenant ${check.tenantId || 'ambient'}, ` +
          `record ${check.record?.id ?? 'none'}, stage ${check.fromStage ?? 'n/a'}): ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw unavailable(check.fromStage);
    }
  }
}

function unavailable(fromStage: string | null): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: MeruErrorCode.PAYMENT_GATE_UNAVAILABLE,
    message:
      'The payment gate could not be evaluated, so this stage change was not made. Try again.',
    details: { gate: 'payment', fromStage, overridable: false },
  });
}

function toBlockingCharge(p: Payment): BlockingCharge {
  return {
    id: p.id,
    amountMinor: Number(p.amountMinor),
    currency: p.currency,
    status: p.status,
    description: p.description,
    dueDate: p.dueDate ?? null,
    entityId: p.entityId ?? null,
    atStep: p.atStep ?? null,
    planKey: p.planKey ?? null,
  };
}

/**
 * Per currency, never across. `amountMinor` is already a Number here
 * (`toBlockingCharge` converts the stored bigint string); it is summed as
 * BigInt so the addition itself cannot lose precision, then converted back.
 * Exact while every amount and total is within Number.MAX_SAFE_INTEGER.
 */
function totalsByCurrency(
  blocking: BlockingCharge[],
): Array<{ currency: string; amountMinor: number }> {
  const sums = new Map<string, bigint>();
  for (const b of blocking) {
    sums.set(b.currency, (sums.get(b.currency) ?? 0n) + BigInt(b.amountMinor));
  }
  return Array.from(sums.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, total]) => ({ currency, amountMinor: Number(total) }));
}

function isStepGated(workflows: PackWorkflow[], entityType: string, stage: string): boolean {
  return workflows.some(
    (w) =>
      w.entityType === entityType &&
      (w.steps ?? []).some((s) => s.id === stage && s.paymentGate === true),
  );
}

function isPlanGated(plans: PackPaymentPlan[], stage: string): boolean {
  return plans.some(
    (p) =>
      p.blockProgressOnArrears === true &&
      (p.stages ?? []).some((s) => s.atStep === stage),
  );
}

/** ADR 0036 D3.1 item 5: the pack's fees, then plan stages, that name the step. */
function expectedFor(
  fees: PackFee[],
  plans: PackPaymentPlan[],
  stage: string,
): ExpectedCharge[] {
  const out: ExpectedCharge[] = [];
  for (const f of fees) {
    if (f.atStep === stage && typeof f.key === 'string') {
      out.push({ source: 'fee', key: f.key, label: f.label ?? f.key });
    }
  }
  for (const p of plans) {
    if (typeof p.key !== 'string') continue;
    for (const st of p.stages ?? []) {
      if (st.atStep === stage) {
        out.push({ source: 'plan', key: p.key, label: st.label ?? p.label ?? p.key });
      }
    }
  }
  return out;
}

function refusalMessage(
  check: PaymentGateCheck,
  result: PaymentGateResult,
  passedStage: string | null = null,
): string {
  const from = passedStage
    ? `Cannot move past '${passedStage}'`
    : `Cannot leave '${check.fromStage}'`;
  const fix = 'Settle or cancel them, or ask a firm admin to override.';
  switch (result.reason) {
    case 'client_not_linked':
      return (
        `${from}: no client is linked to this record, so whether anything is ` +
        'owed cannot be checked. Link the client, or ask a firm admin to override.'
      );
    case 'charge_not_raised':
      return (
        `${from}: no charge has been raised for this step. Raise one, or ask ` +
        'a firm admin to waive it.'
      );
    case 'record_unresolved':
      return (
        `${from}: the record this workflow belongs to could not be found, so ` +
        'whether anything is owed cannot be checked. Ask a firm admin to override.'
      );
    default: {
      const n = result.blocking.length;
      const count = result.truncated ? `more than ${n}` : String(n);
      return (
        `${from}: ${count} charge${n === 1 ? ' is' : 's are'} outstanding on ` +
        `this record or its client. ${fix}`
      );
    }
  }
}
