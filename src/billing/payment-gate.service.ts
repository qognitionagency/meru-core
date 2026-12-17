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
 *     fromStage: string,                  // the pack step id being left
 *     toStage: string | null,             // null = stage attribute cleared
 *     reason: "charges_outstanding" | "client_not_linked" | "record_unresolved",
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
 *   landed, or `payment_gate_override_not_applied` if it did not.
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
  fromStage: string;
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
  | 'client_not_linked'
  | 'record_unresolved';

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
}

/**
 * Returned by {@link PaymentGateService.assertMayLeaveStage} when a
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
  blockProgressOnArrears?: boolean;
  stages?: Array<{ atStep?: string }>;
}

/** Rows read for the step gate. One more than reported, to know it was cut. */
const MAX_BLOCKING = 100;

/**
 * The server-side payment gate (ADR 0030): whether a record may leave a
 * pack-gated stage while charges are outstanding.
 *
 * **One function, two callers.** `WorkflowEngineService.transition` and
 * `CrmService.updateEntity` (the `PATCH /crm/entities/:id` stage write) both
 * call {@link assertMayLeaveStage} and nothing else, so the two write paths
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
   * moves; {@link assertMayLeaveStage} calls it too.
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
    const { workflows } = await this.readPack(vertical, null);
    return this.bindingOf(workflows, entityType);
  }

  /**
   * Pure evaluation: what would block leaving `fromStage`. Writes nothing.
   * Throws 503 `MER-SRV-0005` on any read failure.
   */
  async evaluate(check: PaymentGateCheck): Promise<PaymentGateResult> {
    const entityType = check.record?.type ?? check.entityType ?? '';
    const { workflows, plans } = await this.readPack(
      check.vertical,
      check.fromStage,
    );

    const typeWorkflows = workflows.filter((w) => w.entityType === entityType);
    const stepGated = typeWorkflows.some((w) =>
      (w.steps ?? []).some(
        (s) => s.id === check.fromStage && s.paymentGate === true,
      ),
    );
    const planGated = plans.some(
      (p) =>
        p.blockProgressOnArrears === true &&
        (p.stages ?? []).some((s) => s.atStep === check.fromStage),
    );

    const binding = this.bindingOf(workflows, entityType);
    const clientAttribute = binding?.clientAttribute ?? null;

    if (!stepGated && !planGated) {
      return {
        armed: false,
        blocking: [],
        reason: null,
        clientScope: clientAttribute ? 'linked' : 'not_declared',
        truncated: false,
      };
    }

    if (!check.record) {
      return {
        armed: true,
        blocking: [],
        reason: 'record_unresolved',
        clientScope: clientAttribute ? 'not_linked' : 'not_declared',
        truncated: false,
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
        atStep: Or(IsNull(), Equal(check.fromStage)),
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
    }

    if (planGated) {
      const arrears = await this.unavailableOnThrow(check, () =>
        this.feeSchedule.arrearsBlocking(
          check.tenantId,
          check.vertical,
          check.record!.id,
          check.fromStage,
        ),
      );
      for (const r of arrears) if (!byId.has(r.id)) byId.set(r.id, r);
    }

    const blocking = Array.from(byId.values()).map(toBlockingCharge);
    const reason: PaymentGateReason | null = blocking.length
      ? 'charges_outstanding'
      : stepGated && clientScope === 'not_linked'
        ? 'client_not_linked'
        : null;

    return { armed: true, blocking, reason, clientScope, truncated };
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
  async assertMayLeaveStage(
    check: PaymentGateCheck,
  ): Promise<PaymentGateOverrideRecord | null> {
    this.assertOverrideAllowed(check.actor, check.override);

    const result = await this.evaluate(check);
    if (!result.reason) return null;

    if (!check.override) {
      throw new ConflictException({
        code: MeruErrorCode.PAYMENT_GATE_BLOCKED,
        message: refusalMessage(check, result),
        details: {
          gate: 'payment',
          path: check.path,
          recordId: check.record?.id ?? null,
          fromStage: check.fromStage,
          toStage: check.toStage,
          reason: result.reason,
          clientScope: result.clientScope,
          overridable: true,
          blocking: result.blocking,
          totals: totalsByCurrency(result.blocking),
          truncated: result.truncated,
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
      path: check.path,
      fromStage: check.fromStage,
      toStage: check.toStage,
      reason: override.reason,
      gateReason: result.reason,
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
        context: { kind: 'payment_gate_override_requested', ...facts },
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
              `Payment gate overridden leaving '${check.fromStage}' ` +
              `(${result.reason}): ${override.reason}`,
            context: { kind: 'payment_gate_override', ...facts },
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
            context: { kind: 'payment_gate_override_not_applied', ...facts },
          }),
        ),
    };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async readPack(
    vertical: string | null,
    fromStage: string | null,
  ): Promise<{ workflows: PackWorkflow[]; plans: PackPaymentPlan[] }> {
    const pack = await this.unavailableOnThrow(
      { fromStage, tenantId: '', record: null },
      () => this.packs.forVertical(vertical),
    );
    const schema = (pack?.schema ?? {}) as Record<string, unknown>;
    const workflows = Array.isArray(schema.workflows)
      ? (schema.workflows as PackWorkflow[])
      : [];
    const plans = Array.isArray(schema.paymentPlans)
      ? (schema.paymentPlans as PackPaymentPlan[])
      : [];
    return { workflows, plans };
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

function refusalMessage(
  check: PaymentGateCheck,
  result: PaymentGateResult,
): string {
  const from = `Cannot leave '${check.fromStage}'`;
  const fix = 'Settle or cancel them, or ask a firm admin to override.';
  switch (result.reason) {
    case 'client_not_linked':
      return (
        `${from}: no client is linked to this record, so whether anything is ` +
        'owed cannot be checked. Link the client, or ask a firm admin to override.'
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
