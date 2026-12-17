import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { UniversalEntity } from '../crm/entities/universal-entity.entity';
import { CrmAccessService } from '../crm/crm-access.service';
import { Actor, hasTenantWideReach, SYSTEM_ACTOR } from '../common/access';
import type { UserPayload } from '../common/types';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { AuditService } from '../audit/audit.service';
import {
  AuditAction,
  AuditSeverity,
} from '../audit/entities/audit-log.entity';
import * as https from 'https';
import * as http from 'http';
import * as crypto from 'crypto';
import { assertEgressAllowed, guardedLookup } from '../common/egress-guard';
import {
  Workflow,
  WorkflowStatus,
  WorkflowTrigger,
} from './entities/workflow.entity';
import { WorkflowState, StateType } from './entities/workflow-state.entity';
import {
  WorkflowTransition,
  TransitionType,
} from './entities/workflow-transition.entity';
import {
  WorkflowInstance,
  InstanceStatus,
} from './entities/workflow-instance.entity';
import { SearchService } from '../search/search.service';
import { AiService } from '../ai/ai.service';
import { DocumentHubService } from '../documents/document-hub.service';
import { Document } from '../documents/entities/document.entity';
import {
  NotificationsService,
  SendNotificationOptions,
} from '../notifications/notifications.service';
import {
  NotificationType,
  NotificationCategory,
} from '../notifications/entities/notification.entity';
import { TaskService, CreateTaskDto } from '../tasks/task.service';
import {
  PaymentGateService,
  type PaymentGateOverrideRecord,
} from '../billing/payment-gate.service';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { User } from '../iam/entities/user.entity';

export interface TransitionRequest {
  instanceId: string;
  // Defence-in-depth: `transition` is staff-only at the controller
  // (`@Roles`), so RLS plus the role gate already confine this, but every
  // other tenant-scoped write in this file takes `tenantId` explicitly and
  // this one previously did not.
  tenantId: string;
  transitionId?: string;
  userId: string;
  /**
   * The acting user's own email, for the audit entry only — never used in
   * any authorisation decision. Optional so existing callers keep compiling;
   * absent means the audited entry simply carries no email, not a failure.
   */
  userEmail?: string;
  /**
   * The roles the caller actually holds, for `checkPermissions`.
   *
   * Optional so existing callers keep compiling, but pass it: without it a
   * transition whose `permissions.roles` names a real `PlatformRole` can never
   * be satisfied, because there is nothing to match against.
   */
  userRoles?: string[];
  /**
   * Set when this transition was triggered by a scheduled job, not a human
   * request. `by` names the job/service (e.g. 'sla-watchdog:auto_approve'),
   * not a person. When set, `userId`/`userRoles` should still be a real
   * Actor (SYSTEM_ACTOR, `common/access.ts`) for the permission check —
   * `automated` only changes how the outcome is attributed in `history[]`,
   * not who the permission gate evaluates against. ADR 0018 §4.
   */
  automated?: { by: string; reason?: string };
  /**
   * Set when the caller holds an impersonation token — the controller passes
   * `req.user.impersonatedBy`, which `JwtStrategy` sets only from the signed
   * `imp` claim, never from request input. A `requiresSignOff` transition
   * refuses it (403): a sign-off is a professional act by the credential
   * holder, and under impersonation `userId` is that holder while the person
   * acting is a platform operator.
   */
  impersonatedBy?: UserPayload['impersonatedBy'];
  /**
   * ADR 0030 D5 — a `firm_admin`'s waiver of the payment gate for this one
   * transition. Refused (403) from anyone else, whether or not the gate would
   * have blocked; audited CRITICAL before the move when it is used. Never
   * stored on the instance.
   */
  paymentGateOverride?: { reason: string } | null;
  context?: Record<string, any>;
}

export interface WorkflowDefinition {
  name: string;
  description?: string;
  entityType: string;
  states: Array<{
    name: string;
    type: StateType;
    description?: string;
    config?: Record<string, any>;
  }>;
  transitions: Array<{
    name: string;
    from: string;
    to: string;
    type: TransitionType;
    conditions?: Record<string, any>;
    actions?: Array<Record<string, any>>;
    permissions?: Record<string, any>;
  }>;
  trigger?: WorkflowTrigger;
  triggerConfig?: Record<string, any>;
  slaConfig?: Record<string, any>;
}

@Injectable()
export class WorkflowEngineService {
  private readonly logger = new Logger(WorkflowEngineService.name);

  constructor(
    @InjectRepository(Workflow)
    private workflowRepo: Repository<Workflow>,
    @InjectRepository(WorkflowState)
    private stateRepo: Repository<WorkflowState>,
    @InjectRepository(WorkflowTransition)
    private transitionRepo: Repository<WorkflowTransition>,
    @InjectRepository(WorkflowInstance)
    private instanceRepo: Repository<WorkflowInstance>,
    @InjectRepository(UniversalEntity)
    private entityRepo: Repository<UniversalEntity>,
    private dataSource: DataSource,
    private searchService: SearchService,
    @Inject(forwardRef(() => AiService))
    private aiService: AiService,
    @Inject(forwardRef(() => DocumentHubService))
    private documentHubService: DocumentHubService,
    private notificationsService: NotificationsService,
    private taskService: TaskService,
    // ADR 0030 — the payment gate. Took the slot FeeScheduleService held: the
    // gate's only use of it here was `arrearsBlocking`, which the gate now
    // calls itself as one of its two inputs.
    @Inject(forwardRef(() => PaymentGateService))
    private paymentGate: PaymentGateService,
    private readonly rules: RuleEvaluatorService,
    private readonly auditService: AuditService,
    // ADR 0027 — the sign-off gate's live `practitionerCredential` read.
    // Added last, matching this constructor's existing convention of
    // appending each new dependency at the end.
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    // The CRM ownership predicate, so `ownedEntityIds` is not a third copy
    // of it (Anton, 2026-11-17). Appended last, per the note above.
    private readonly crmAccess: CrmAccessService,
  ) {}

  // ==================== WORKFLOW DEFINITION ====================

  async createWorkflow(
    tenantId: string,
    definition: WorkflowDefinition,
    userId: string,
  ): Promise<Workflow> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Create workflow
      const workflow = queryRunner.manager.create(Workflow, {
        tenantId,
        name: definition.name,
        description: definition.description,
        entityType: definition.entityType,
        trigger: definition.trigger || WorkflowTrigger.MANUAL,
        triggerConfig: definition.triggerConfig || {},
        slaConfig: definition.slaConfig || { enabled: false },
        version: 1,
        status: WorkflowStatus.DRAFT,
      });

      const savedWorkflow = await queryRunner.manager.save(workflow);

      // Create states
      const stateMap = new Map<string, WorkflowState>();
      for (const stateDef of definition.states) {
        const state = queryRunner.manager.create(WorkflowState, {
          workflowId: savedWorkflow.id,
          name: stateDef.name,
          type: stateDef.type,
          description: stateDef.description,
          config: stateDef.config || {},
        });
        const savedState = await queryRunner.manager.save(state);
        stateMap.set(stateDef.name, savedState);
      }

      // Create transitions
      for (const transDef of definition.transitions) {
        const fromState = stateMap.get(transDef.from);
        const toState = stateMap.get(transDef.to);

        if (!fromState || !toState) {
          throw new BadRequestException(
            `Invalid transition: ${transDef.from} -> ${transDef.to}`,
          );
        }

        const transition = queryRunner.manager.create(WorkflowTransition, {
          workflowId: savedWorkflow.id,
          fromStateId: fromState.id,
          toStateId: toState.id,
          name: transDef.name,
          type: transDef.type || TransitionType.MANUAL,
          conditions: transDef.conditions || { operator: 'AND', rules: [] },
          actions: transDef.actions || [],
          permissions: transDef.permissions || { roles: [], users: [] },
        });
        await queryRunner.manager.save(transition);
      }

      await queryRunner.commitTransaction();
      this.logger.log(`Workflow created: ${savedWorkflow.id}`);

      return this.getWorkflow(savedWorkflow.id, tenantId);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  // Defence-in-depth: RLS already confines the connection to the tenant, but
  // this took no `tenantId` at all — the only thing standing between a
  // `GET /workflows/:id` from one tenant and another tenant's workflow
  // *definition* (states, transitions, actions) was RLS alone.
  async getWorkflow(id: string, tenantId: string): Promise<Workflow> {
    const workflow = await this.workflowRepo.findOne({
      where: { id, tenantId },
      relations: ['states', 'transitions'],
    });

    if (!workflow) {
      throw new NotFoundException('Workflow not found');
    }

    return workflow;
  }

  // Deliberately tenant-scoped only, same as `getWorkflow` above — a `Workflow`
  // is a process *definition* (name, states, transitions), not a case record.
  // It carries no `startedBy`/`assignedTo`-shaped ownership field for an `own`
  // scope to narrow against, so there is nothing here for
  // `assertInstanceOwnership`'s pattern to apply to. The per-caller narrowing
  // belongs on `listInstances` below, where a "matter" — with a `context` and
  // an owner — actually lives.
  async listWorkflows(
    tenantId: string,
    entityType?: string,
  ): Promise<Workflow[]> {
    const where: any = { tenantId };
    if (entityType) {
      where.entityType = entityType;
    }

    return this.workflowRepo.find({
      where,
      relations: ['states', 'transitions'],
      order: { createdAt: 'DESC' },
    });
  }

  // ==================== WORKFLOW INSTANCES ====================

  async startWorkflow(
    workflowId: string,
    entityId: string,
    entityType: string,
    tenantId: string,
    actor: Actor,
    context: Record<string, any> = {},
  ): Promise<WorkflowInstance> {
    // Owen's gate, 2026-11-17: this started an instance on whatever
    // `entityId` it was handed. A caller without tenant-wide reach may start
    // one only on a record they own (assignee or SUBJECT, `ownedEntityIds`
    // below) — 404, not 403, before anything is read or written. Tenant
    // scope: `tenantId` from the caller's JWT, RLS, and the explicit
    // predicate in `ownedEntityIds` and `getWorkflow`.
    if (!hasTenantWideReach(actor)) {
      const owned = await this.ownedEntityIds(tenantId, actor);
      if (!entityId || !owned.includes(entityId)) {
        throw new NotFoundException('Entity not found');
      }
    }
    const userId = actor.id;

    const workflow = await this.getWorkflow(workflowId, tenantId);

    if (workflow.status !== WorkflowStatus.ACTIVE) {
      throw new BadRequestException('Workflow is not active');
    }

    const startState = workflow.states.find((s) => s.type === StateType.START);

    if (!startState) {
      throw new BadRequestException('No start state defined');
    }

    // Calculate SLA deadline if enabled
    let slaDeadline: Date | null = null;
    if (workflow.slaConfig?.enabled && startState.config?.slaHours) {
      slaDeadline = new Date();
      slaDeadline.setHours(slaDeadline.getHours() + startState.config.slaHours);
    }

    const instance = this.instanceRepo.create({
      tenantId,
      workflowId,
      entityId,
      entityType,
      currentStateId: startState.id,
      status: InstanceStatus.ACTIVE,
      context,
      history: [],
      stateEnteredAt: new Date(),
      slaDeadline,
      escalationLevel: 0,
      startedBy: userId,
    });

    const saved = await this.instanceRepo.save(instance);
    this.logger.log(`Workflow instance started: ${saved.id}`);

    // Trusted internal re-fetch of the row just started — not the
    // actor-scoped `getInstance` below, on the same reasoning as
    // `TaskService.createTask`: the starter (often staff, on a client's
    // behalf) is not necessarily who `assertInstanceOwnership` would treat as
    // the owner.
    return this.findInstanceOrThrow(saved.id, tenantId);
  }

  private async findInstanceOrThrow(
    id: string,
    tenantId: string,
  ): Promise<WorkflowInstance> {
    const instance = await this.instanceRepo.findOne({
      where: { id, tenantId },
      relations: ['workflow', 'currentState'],
    });

    if (!instance) {
      throw new NotFoundException('Workflow instance not found');
    }

    return instance;
  }

  /**
   * The CRM records a caller owns, as ids. Workflow instances add their own
   * `startedBy` clause on top (see `assertInstanceOwnership`); "which records
   * are theirs" is CRM's rule and is asked of `CrmAccessService.applyScope`
   * (assignee OR subject email) rather than restated here — this used to be
   * a third hand-written copy of it (Anton, 2026-11-17).
   *
   * Called only for a caller WITHOUT tenant-wide reach: `applyScope` is a
   * no-op for staff, so a staff actor here would get every record.
   * Tenant scope: RLS plus the explicit `"tenantId"` predicate below.
   */
  private async ownedEntityIds(
    tenantId: string,
    actor: Actor,
  ): Promise<string[]> {
    const qb = this.entityRepo
      .createQueryBuilder('e')
      .select('e.id', 'id')
      .where('e."tenantId" = :tenantId', { tenantId });
    this.crmAccess.applyScope(qb, actor, 'e');

    const rows = await qb.getRawMany<{ id: string }>();
    return rows.map((r) => r.id);
  }

  /**
   * Refuses an instance that is neither this tenant's nor (for a non-staff
   * caller) this caller's own matter.
   *
   * `getInstance`, `getAvailableTransitions` took no `tenantId` at all and
   * checked no ownership — a `client` token that knew an instance id could
   * read, and (before `transition` was staff-gated) advance, any matter in
   * the tenant. `startedBy` covers a caller who began their own application;
   * `entityId` against `ownedEntityIds` covers the more common case where
   * staff started the case and the client is tracking their own matter's
   * stage — same two-source ownership `DocumentAccessService` uses for a
   * document's `uploadedById` and its `linkedEntityId`. 404, not 403, same
   * precedent.
   */
  private async assertInstanceOwnership(
    instance: WorkflowInstance,
    tenantId: string,
    actor: Actor,
  ): Promise<void> {
    if (hasTenantWideReach(actor)) return;
    if (instance.startedBy === actor.id) return;

    if (instance.entityId) {
      const owned = await this.ownedEntityIds(tenantId, actor);
      if (owned.includes(instance.entityId)) return;
    }

    throw new NotFoundException('Workflow instance not found');
  }

  async getInstance(
    id: string,
    tenantId: string,
    actor: Actor,
  ): Promise<WorkflowInstance> {
    const instance = await this.findInstanceOrThrow(id, tenantId);
    await this.assertInstanceOwnership(instance, tenantId, actor);
    return instance;
  }

  /**
   * `GET /workflows` was fixed for tenant scope but `GET /workflows/instances`
   * — this method — was the list route left behind: `assertInstanceOwnership`
   * closed the singular `getInstance`/`getAvailableTransitions` routes, but a
   * `client` token calling the list route still got `where: { tenantId }`
   * only, i.e. every matter in the tenant, `context` included.
   *
   * Same two-source ownership as `assertInstanceOwnership`, expressed as a
   * query rather than a per-row check: `startedBy = actor.id` OR `entityId`
   * one of the caller's own CRM records. A caller filtering explicitly by
   * `entityId` still only sees it if it is theirs: the requested id is
   * intersected into the ownership branch below rather than spread on top of
   * it, because `{ ...base, entityId: In(owned) }` would otherwise let the
   * `In(owned)` key silently overwrite `base.entityId` and drop the filter.
   */
  async listInstances(
    tenantId: string,
    actor: Actor,
    status?: InstanceStatus,
    entityId?: string,
  ): Promise<WorkflowInstance[]> {
    const base: any = { tenantId };
    if (status) base.status = status;
    if (entityId) base.entityId = entityId;

    if (!hasTenantWideReach(actor)) {
      const owned = await this.ownedEntityIds(tenantId, actor);
      // If the caller asked for a specific `entityId`, the ownership branch
      // may only match when that id is actually theirs — never the full
      // `owned` set, which would ignore the filter the moment it is combined
      // with `In(...)` below.
      const ownedForFilter = entityId
        ? owned.filter((ownedId) => ownedId === entityId)
        : owned;

      const where: any[] = [{ ...base, startedBy: actor.id }];
      if (ownedForFilter.length) {
        where.push({ ...base, entityId: In(ownedForFilter) });
      }

      return this.instanceRepo.find({
        where,
        relations: ['workflow', 'currentState'],
        order: { createdAt: 'DESC' },
      });
    }

    return this.instanceRepo.find({
      where: base,
      relations: ['workflow', 'currentState'],
      order: { createdAt: 'DESC' },
    });
  }

  // ==================== STATE TRANSITIONS ====================

  /** Shared by the actor-scoped public method below and `transition`'s
   * internal auto-transition lookup, which must not re-run the ownership
   * check on an instance it already loaded via `findInstanceOrThrow`. */
  private async computeAvailableTransitions(
    instance: WorkflowInstance,
  ): Promise<WorkflowTransition[]> {
    const transitions = await this.transitionRepo.find({
      where: {
        workflowId: instance.workflowId,
        fromStateId: instance.currentStateId,
        isActive: true,
      },
      relations: ['fromState', 'toState'],
    });

    // A pack condition is about the RECORD the instance works
    // (`visaSubclass in ['500','485']`), and was evaluated only against
    // `instance.context`, which is whatever the starter passed — so every
    // condition read an absent variable and the `not in` branch always opened
    // (Owen's gate, 2026-12-17). The record's facts are now the base, in the
    // same shape the checklist reads (`RuleEvaluatorService.recordContext`),
    // and `instance.context` still wins a clash, so an instance that carried
    // its own facts (GRC's `screening.riskLevel`) routes exactly as before.
    //
    // Loaded only when some candidate carries a compiled condition, so a
    // workflow without one costs no read. Tenant scope: `{ id, tenantId }`
    // from the instance (itself tenant-filtered by the caller) plus RLS.
    let context: Record<string, any> = instance.context ?? {};
    const conditional = transitions.some((t) => {
      // `jsonLogic` is written by PackWorkflowService into the jsonb column,
      // beside the entity's typed `operator`/`rules` (see evaluateConditions).
      const logic = (t.conditions as { jsonLogic?: unknown } | null)?.jsonLogic;
      return logic !== undefined && logic !== true;
    });
    if (conditional && instance.entityId) {
      const record = await this.entityRepo.findOne({
        where: { id: instance.entityId, tenantId: instance.tenantId },
      });
      if (record) {
        context = { ...RuleEvaluatorService.recordContext(record), ...context };
      }
    }

    return transitions.filter((t) => this.evaluateConditions(t.conditions, context));
  }

  async getAvailableTransitions(
    instanceId: string,
    tenantId: string,
    actor: Actor,
  ): Promise<WorkflowTransition[]> {
    const instance = await this.getInstance(instanceId, tenantId, actor);
    return this.computeAvailableTransitions(instance);
  }

  // Staff-only at the controller (`@Roles`) — a client advancing another
  // applicant's case stage was the sharpest edge of this gap. `tenantId` is
  // still required and checked here as defence-in-depth, same as every other
  // mutation in this file.
  async transition(request: TransitionRequest): Promise<WorkflowInstance> {
    const instance = await this.findInstanceOrThrow(
      request.instanceId,
      request.tenantId,
    );

    if (instance.status !== InstanceStatus.ACTIVE) {
      throw new BadRequestException('Workflow instance is not active');
    }

    let transition: WorkflowTransition | null = null;

    if (request.transitionId) {
      transition = await this.transitionRepo.findOne({
        where: {
          id: request.transitionId,
          fromStateId: instance.currentStateId,
          isActive: true,
        },
        relations: ['toState'],
      });
    } else {
      // Auto-transition: find first matching automatic transition
      const transitions = await this.computeAvailableTransitions(instance);
      const autoTransition = transitions.find(
        (t) => t.type === TransitionType.AUTOMATIC,
      );
      transition = autoTransition || null;
    }

    if (!transition) {
      throw new BadRequestException('No valid transition found');
    }

    // Check permissions
    if (
      !this.checkPermissions(
        transition.permissions,
        request.userId,
        request.userRoles ?? [],
      )
    ) {
      throw new BadRequestException('Insufficient permissions');
    }

    // ADR 0027 D3 — the sign-off gate. A live read, not a JWT claim: the
    // thing being gated (a professional registration) can be revoked, and a
    // staleness window is the wrong trade for a Code-of-Conduct check that
    // fires on only the handful of steps a pack author deliberately flags.
    // `signOffActor` is captured here and reused at the history-push site
    // below — never re-queried.
    let signOffActor: Pick<
      User,
      'id' | 'practitionerCredential' | 'practitionerCredentialType'
    > | null = null;
    if (transition.permissions.requiresSignOff) {
      // Before the credential read: an operator impersonating a credentialed
      // user would otherwise pass this gate on that user's credential, and
      // `history[].signedOffBy` would name a practitioner who did nothing.
      if (request.impersonatedBy) {
        throw new ForbiddenException(
          `Transition to '${transition.toState.name}' requires sign-off by a ` +
            `registered practitioner, and cannot be signed off from an ` +
            `impersonation session. The practitioner must do it in their own ` +
            `session.`,
        );
      }
      signOffActor = await this.usersRepo.findOne({
        where: { id: request.userId, tenantId: instance.tenantId },
        select: ['id', 'practitionerCredential', 'practitionerCredentialType'],
      });
      if (!signOffActor?.practitionerCredential) {
        throw new BadRequestException(
          `Transition to '${transition.toState.name}' requires sign-off by a ` +
            `registered practitioner. This actor has no recorded practitioner ` +
            `credential.`,
        );
      }
    }

    // The payment gate — ADR 0030. One function decides it for this path and
    // for the PATCH stage write (`CrmService.updateEntity`), so the two
    // cannot disagree. The pack declares which steps are gated (a step's
    // `paymentGate`, or a `paymentPlans[]` entry with
    // `blockProgressOnArrears` — the rule that used to be called directly
    // here). Keyed on the state being LEFT; the state's `name` is the pack
    // step id it was materialised from. 409 `MER-RES-0006` when blocked
    // (was 400), 503 `MER-SRV-0005` when it cannot be evaluated.
    //
    // Tenant scope: the binding and the gate's reads all name
    // `instance.tenantId` (see PaymentGateService), the record load below
    // filters `{ id, tenantId }`, and everything runs under RLS. The record
    // is loaded only when the pack binds this entity type — never for GRC,
    // so a GRC transition reads neither the record nor `payments`.
    let gateOverride: PaymentGateOverrideRecord | null = null;
    {
      const actor = {
        id: request.userId,
        roles: request.userRoles ?? [],
        email: request.userEmail,
        impersonatedBy: request.impersonatedBy,
      };
      this.paymentGate.assertOverrideAllowed(
        actor,
        request.paymentGateOverride ?? null,
      );
      const vertical = instance.vertical ?? null;
      const entityType = instance.entityType ?? instance.workflow?.entityType;
      const binding = await this.paymentGate.bindingFor(vertical, entityType);

      let record: { id: string; type: string } | null = instance.entityId
        ? { id: instance.entityId, type: entityType }
        : null;
      let clientRef: unknown;
      if (binding && instance.entityId) {
        const loaded = await this.entityRepo.findOne({
          where: { id: instance.entityId, tenantId: instance.tenantId },
        });
        record = loaded ? { id: loaded.id, type: loaded.type } : null;
        clientRef = binding.clientAttribute
          ? PaymentGateService.readAttribute(
              loaded?.verticalAttributes,
              binding.clientAttribute,
            )
          : undefined;
      }

      gateOverride = await this.paymentGate.assertMayMove({
        tenantId: instance.tenantId,
        vertical,
        path: 'workflow',
        record,
        entityType,
        fromStage: instance.currentState.name,
        toStage: transition.toState.name,
        clientRefsBefore: [clientRef],
        clientRefsAfter: [clientRef],
        actor,
        override: request.paymentGateOverride ?? null,
      });
    }

    // ADR 0018 §4, Anton's secops review — an automated transition has no
    // human decision-maker behind it, so the audit trail is the only record
    // of why the case moved. Written and confirmed BEFORE the state change
    // executes (nothing below has opened a transaction yet), the same
    // fail-closed discipline `TenancyService.runAsGod` uses for god-mode
    // access (tenancy.service.ts:44-72): if this write fails, the exception
    // propagates and the transition does not happen either. An unlogged
    // automated approval is exactly what that discipline forbids for a
    // human-triggered cross-tenant read; the same reasoning applies to a
    // machine-triggered state change no human reviewed.
    if (request.automated) {
      await this.auditService
        .logEvent({
          tenantId: instance.tenantId,
          userId: request.userId,
          action: AuditAction.WORKFLOW_TRANSITION,
          entityType: 'workflow_instance',
          entityId: instance.id,
          description:
            `Automated transition (${request.automated.by}) from ` +
            `'${instance.currentState.name}' to '${transition.toState.name}'` +
            (request.automated.reason ? `: ${request.automated.reason}` : ''),
          // The enum has no literal HIGH; CRITICAL is the closest available
          // severity and matches the convention `TenancyService.runAsGod`
          // already uses for an action nobody with a human login reviewed.
          severity: AuditSeverity.CRITICAL,
          context: {
            automated: request.automated,
            transitionId: transition.id,
          },
        })
        .catch((error) => {
          this.logger.error(
            `Failed to write audit entry for automated transition on ` +
              `instance ${instance.id}: ` +
              (error instanceof Error ? error.message : String(error)),
          );
          throw error;
        });
    }

    // Captured before the transactional queryRunner opens — pure reads, no
    // side effects — so both the history push below and the human-triggered
    // audit write after commit can use them without re-deriving anything.
    const oldState = instance.currentState;
    const newState = transition.toState;

    // Execute transition
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let updatedInstance!: WorkflowInstance;
    // ADR 0030 D5 / Owen's FIX item 6: whether the state change landed, for
    // the override's outcome row below. `committed` rather than "no error",
    // because `executeActions` runs after the commit and can still throw.
    let committed = false;
    let failure: unknown = null;

    try {
      // Update context
      const newContext = {
        ...instance.context,
        ...request.context,
      };

      // Add to history. `automated`/`automatedBy` are only present at all
      // when this was a scheduled-job transition — genuinely absent, not
      // `false`/`undefined`, so a pre-ADR-0018 history entry and an ordinary
      // human transition after it stay indistinguishable (ADR 0018 §4.2).
      instance.history.push({
        timestamp: new Date(),
        fromState: oldState.name,
        toState: newState.name,
        transitionId: transition.id,
        triggeredBy: request.automated ? SYSTEM_ACTOR.id : request.userId,
        ...(request.automated
          ? { automated: true, automatedBy: request.automated.by }
          : {}),
        // ADR 0027 D4 — present, and only present, when this transition's
        // requiresSignOff gate was satisfied. `signOffActor` is the row the
        // gate above already loaded; never re-queried.
        ...(transition.permissions.requiresSignOff && signOffActor
          ? {
              signedOffBy: request.userId,
              signedOffCredential: {
                type: signOffActor.practitionerCredentialType!,
                number: signOffActor.practitionerCredential!,
              },
            }
          : {}),
        context: newContext,
      });

      // Calculate new SLA deadline
      let slaDeadline: Date | null = null;
      if (instance.workflow.slaConfig?.enabled && newState.config?.slaHours) {
        slaDeadline = new Date();
        slaDeadline.setHours(slaDeadline.getHours() + newState.config.slaHours);
      }

      // Check if this is an end state
      const newStatus =
        newState.type === StateType.END
          ? InstanceStatus.COMPLETED
          : InstanceStatus.ACTIVE;

      await queryRunner.manager.update(WorkflowInstance, instance.id, {
        currentStateId: newState.id,
        status: newStatus,
        context: newContext,
        history: instance.history,
        stateEnteredAt: new Date(),
        slaDeadline,
        escalationLevel: 0,
        completedAt: newStatus === InstanceStatus.COMPLETED ? new Date() : null,
      });

      await queryRunner.commitTransaction();
      committed = true;

      // Execute actions
      await this.executeActions(transition.actions, instance);

      this.logger.log(
        `Transition executed: ${instance.id} (${oldState.name} -> ${newState.name})`,
      );

      updatedInstance = await this.findInstanceOrThrow(
        instance.id,
        request.tenantId,
      );
    } catch (error) {
      if (!committed) await queryRunner.rollbackTransaction();
      failure = error;
    } finally {
      await queryRunner.release();
    }

    // Written after `release()` for the same pool-of-one reason as the
    // human-transition audit row below. Best-effort: the strict request row
    // was written before the transaction.
    if (gateOverride) {
      if (committed) await gateOverride.applied();
      else await gateOverride.notApplied(failure);
    }
    if (failure) throw failure;

    // A human-triggered transition writes its own audit entry — the
    // automated path above already wrote one, before the transaction, and
    // that write is deliberately NOT duplicated here.
    //
    // Deliberately written AFTER `queryRunner.release()`, not before the
    // transaction the way the automated write is: `AuditService.logEvent`
    // goes through its own repository, i.e. its own connection acquisition,
    // and the runtime pool is `{ max: 1 }` (CLAUDE.md §10) — acquiring a
    // second connection while this method's own queryRunner still held the
    // only one would either block for the full connectionTimeoutMillis or
    // deadlock outright. Writing here means the audit connection is
    // requested only once the transactional one is back in the pool.
    //
    // The trade this makes, and it is a deliberate one: unlike the
    // automated path's audit-before-transition (fail-closed, because that
    // action has no human decision-maker and the audit IS the only record
    // it happened at all — ADR 0018 §4), a human transition has already
    // committed by the time this runs. Failing closed here would tell the
    // caller the transition failed when it did not, which is a worse lie
    // than an unaudited row. So this is fail-OPEN: caught and logged, never
    // rethrown, matching the "audit after the save, not the gate to it"
    // convention this codebase already uses for other human-triggered
    // writes (`DocumentsService.decideReview`, ADR 0025 §12).
    if (!request.automated) {
      await this.auditService
        .logEvent({
          tenantId: instance.tenantId,
          userId: request.userId,
          userEmail: request.userEmail,
          action: AuditAction.WORKFLOW_TRANSITION,
          entityType: 'workflow_instance',
          entityId: instance.id,
          description: `Transitioned from '${oldState.name}' to '${newState.name}'`,
          beforeState: { state: oldState.name },
          afterState: { state: newState.name },
          context: {
            transitionId: transition.id,
            // The record this instance is actually about — a matter, a
            // case — distinct from `entityId` above, which is the
            // `workflow_instance` row's own id.
            recordEntityId: instance.entityId,
            recordEntityType: instance.entityType,
            // ADR 0027 D4/§6 — present only when this transition's
            // requiresSignOff gate was satisfied, mirroring the history
            // entry. The full credential number is public-register data
            // (a firm's own MARN/OISC/RCIC registration), not a secret, so
            // it is stored here the same way it already is in
            // `WorkflowInstance.history[]` — see ADR 0027 D5.
            ...(transition.permissions.requiresSignOff && signOffActor
              ? {
                  signedOffBy: request.userId,
                  signedOffCredential: {
                    type: signOffActor.practitionerCredentialType,
                    number: signOffActor.practitionerCredential,
                  },
                }
              : {}),
          },
        })
        .catch((error) => {
          // Fail-open, by design (see the comment above): the transition
          // already committed. This is the one place in this method an
          // audit-write failure does NOT propagate.
          this.logger.error(
            `Failed to write audit entry for transition on instance ` +
              `${instance.id} (${oldState.name} -> ${newState.name}): ` +
              (error instanceof Error ? error.message : String(error)),
          );
        });
    }

    return updatedInstance;
  }

  // ==================== PRIVATE HELPERS ====================
  //
  // ADR 0018 §2c point 5 (Anton's secops review) — `checkSLAViolations()`
  // used to stand here: a second, dead implementation of the same sweep
  // `SlaWatchdogService.checkSLAViolations` (services/sla-watchdog.service.ts)
  // actually runs. Confirmed zero callers before deletion —
  // `grep -rn checkSLAViolations src` finds only this file's own (now
  // deleted) definition and `SlaWatchdogService`'s; every dispatcher
  // (`agent-registry.service.ts`, `job-dispatch.service.ts`) and their specs
  // call the latter. It queried `slaDeadline: now` — an exact-equality match
  // against the current timestamp, which cannot ever match a row — so beyond
  // being unreachable, it could not have found a violation even if called.

  private evaluateConditions(
    conditions: {
      operator: string;
      rules: any[];
      jsonLogic?: unknown;
      unevaluable?: string;
    },
    context: Record<string, any>,
  ): boolean {
    // A pack transition whose condition did not compile is never available.
    // Opening it by default would be a silent wrong answer; closing it is a
    // visible authoring error with the reason stored beside it.
    if (conditions?.unevaluable) return false;

    // Pack-declared conditions are JsonLogic, compiled by `compileCondition`
    // and evaluated by the same whitelisted evaluator alert rules use. This is
    // the first time a pack-declared transition condition has been evaluated
    // at all — the legacy `rules[]` shape below is one no pack can express.
    if (conditions?.jsonLogic !== undefined && conditions.jsonLogic !== true) {
      if (!this.rules.matches(conditions.jsonLogic, context)) return false;
    }

    if (!conditions?.rules || conditions.rules.length === 0) {
      return true;
    }

    const results = conditions.rules.map((rule) => {
      const value = context[rule.field];
      switch (rule.operator) {
        case 'equals':
          return value === rule.value;
        case 'not_equals':
          return value !== rule.value;
        case 'greater_than':
          return value > rule.value;
        case 'less_than':
          return value < rule.value;
        case 'contains':
          return value?.includes(rule.value);
        case 'in':
          return rule.value?.includes(value);
        default:
          return true;
      }
    });

    return conditions.operator === 'AND'
      ? results.every((r) => r)
      : results.some((r) => r);
  }

  /**
   * May this actor take this transition?
   *
   * **This function used to deny everyone, and materialising a pack armed it.**
   * It read only `permissions.users`, so any transition carrying
   * `permissions.roles` with an empty `users` list fell through to
   * `return false` — for every caller, including `firm_admin` and
   * `platform_admin`. `PackWorkflowService` writes exactly that shape
   * (`{ roles: [step.assignedRole] }`, never `users`), and the AU immigration
   * pack sets `assignedRole` on all 14 steps of `wf_visa_matter`. So one click
   * of "Materialise all" in Settings → Workflows would have frozen every matter
   * in that tenant at its current stage, permanently, with no error to read.
   *
   * The rules now, in order:
   *
   * 1. No constraint at all → allow. Unchanged.
   * 2. The actor is named in `users` → allow. Unchanged.
   * 3. The actor holds one of the required roles → allow. **This is the branch
   *    that never existed**, and it is why the comment here used to say
   *    "in production, check user roles".
   * 4. The requirement names no role this system can evaluate → **allow, and
   *    warn**. The pack's practice-role vocabulary (`migration_agent`,
   *    `case_coordinator`, `client_portal`) has no carrier on `User` yet —
   *    `User.roles` holds `PlatformRole` values only — so a pack role can
   *    never match, and denying on it is denying on a rule we have not
   *    implemented rather than one the actor failed.
   *
   * Rule 4 is the deliberate part. Every route reaching here is already
   * `@Roles(STAFF, FIRM_ADMIN)` at the controller, so "allow" means "any staff
   * member", which is exactly the behaviour of a tenant that has not
   * materialised a pack. It loosens nothing relative to today; it only stops
   * materialisation from silently removing access.
   *
   * It is also the opposite call from `compileCondition`, which stores an
   * uncompilable *condition* as `conditions.unevaluable` so the transition
   * never opens. That asymmetry is intended: a condition is business logic and
   * failing closed is safe, whereas a permission failing closed locks the
   * product. **When the practice-role model lands, rule 4 must be deleted** —
   * at that point an unmatched role is a real denial, and leaving this branch
   * in would silently grant what the pack meant to restrict.
   */
  private checkPermissions(
    permissions: { roles?: string[]; users?: string[] },
    userId: string,
    userRoles: string[] = [],
  ): boolean {
    if (!permissions.roles?.length && !permissions.users?.length) {
      return true;
    }
    if (permissions.users?.includes(userId)) {
      return true;
    }

    const required = permissions.roles ?? [];
    if (required.length) {
      if (required.some((r) => userRoles.includes(r))) {
        return true;
      }

      const platformRoles = Object.values(PlatformRole) as string[];
      const evaluable = required.some((r) => platformRoles.includes(r));
      if (!evaluable) {
        this.logger.warn(
          `Transition requires role(s) [${required.join(', ')}], which are not ` +
            `PlatformRole values and cannot be evaluated against this user. ` +
            `Deferring to the controller's role guard. This is an authoring ` +
            `gap, not a grant — see checkPermissions().`,
        );
        return true;
      }
    }

    return false;
  }

  private async executeActions(
    actions: Array<{ type: string; config: Record<string, any> }>,
    instance: WorkflowInstance,
  ): Promise<void> {
    for (const action of actions) {
      try {
        switch (action.type) {
          case 'notification':
            await this.executeNotificationAction(action.config, instance);
            break;
          case 'webhook':
            await this.executeWebhookAction(action.config, instance);
            break;
          case 'task':
            await this.executeTaskAction(action.config, instance);
            break;
          default:
            this.logger.warn(`Unknown workflow action type: ${action.type}`);
        }
      } catch (error) {
        this.logger.error(
          `Failed to execute action '${action.type}': ${error}`,
        );
      }
    }
  }

  private async executeNotificationAction(
    config: Record<string, any>,
    instance: WorkflowInstance,
  ): Promise<void> {
    const recipientId = config.recipientId ?? instance.startedBy;
    if (!recipientId) return;

    const options: SendNotificationOptions = {
      tenantId: instance.tenantId,
      type: (config.channel as NotificationType) ?? NotificationType.IN_APP,
      recipientId,
      subject: config.subject ?? 'Workflow Update',
      content: this.interpolateTemplate(
        config.message ?? config.content ?? 'Your workflow has been updated.',
        instance.context,
      ),
      category:
        (config.category as NotificationCategory) ??
        NotificationCategory.WORKFLOW,
      metadata: {
        workflowInstanceId: instance.id,
        workflowId: instance.workflowId,
        entityId: instance.entityId,
        entityType: instance.entityType,
      },
    };

    await this.notificationsService.sendNotification(options);
    this.logger.log(
      `Workflow notification sent to ${recipientId} for instance ${instance.id}`,
    );
  }

  private async executeWebhookAction(
    config: Record<string, any>,
    instance: WorkflowInstance,
  ): Promise<void> {
    const { url, method = 'POST', headers = {}, secretHeader } = config;
    if (!url) {
      this.logger.warn(
        `Webhook action missing url for instance ${instance.id}`,
      );
      return;
    }

    // The payload carries the instance's full `context`. Refuse any URL that
    // is not public http(s) before anything is built or sent, and dial
    // through `guardedLookup` below so the address connected to is the one
    // checked (Anton, 2026-11-17, #14).
    await assertEgressAllowed(String(url));

    const payload = JSON.stringify({
      event: 'workflow.action',
      instanceId: instance.id,
      workflowId: instance.workflowId,
      tenantId: instance.tenantId,
      entityId: instance.entityId,
      entityType: instance.entityType,
      currentState: instance.currentState?.name,
      context: instance.context,
      timestamp: new Date().toISOString(),
    });

    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
      'X-Meru-Source': 'workflow-engine',
      ...headers,
    };

    if (secretHeader) {
      const hmac = crypto
        .createHmac('sha256', secretHeader)
        .update(payload)
        .digest('hex');
      requestHeaders['X-Meru-Signature'] = `sha256=${hmac}`;
    }

    await this.fireWebhook(url, method, requestHeaders, payload);
    this.logger.log(
      `Webhook fired: ${method} ${url} for instance ${instance.id}`,
    );
  }

  private fireWebhook(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const lib = parsed.protocol === 'https:' ? https : http;

      const req = lib.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          method: method.toUpperCase(),
          headers,
          timeout: 10_000,
          lookup: guardedLookup,
        },
        (res) => {
          res.resume(); // drain response
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`Webhook returned HTTP ${res.statusCode}`));
          } else {
            resolve();
          }
        },
      );

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Webhook request timed out after 10s'));
      });
      req.on('error', reject);

      req.write(body);
      req.end();
    });
  }

  private async executeTaskAction(
    config: Record<string, any>,
    instance: WorkflowInstance,
  ): Promise<void> {
    if (!config.title) {
      this.logger.warn(`Task action missing title for instance ${instance.id}`);
      return;
    }

    const taskDto: CreateTaskDto = {
      title: this.interpolateTemplate(config.title, instance.context),
      description: config.description
        ? this.interpolateTemplate(config.description, instance.context)
        : undefined,
      assignedTo: config.assignedTo ?? instance.startedBy,
      assignedBy: 'system',
      entityId: instance.entityId,
      entityType: instance.entityType,
      workflowInstanceId: instance.id,
      dueDate: config.dueDays
        ? new Date(Date.now() + config.dueDays * 86_400_000)
        : undefined,
    };

    await this.taskService.createTask(instance.tenantId, taskDto);
    this.logger.log(
      `Task created via workflow action for instance ${instance.id}`,
    );
  }

  // Simple {{key}} template interpolation from workflow context
  private interpolateTemplate(
    template: string,
    context: Record<string, any>,
  ): string {
    return template.replace(/\{\{(\w+)\}\}/g, (_, key) =>
      context?.[key] !== undefined ? String(context[key]) : `{{${key}}}`,
    );
  }

  // ==================== SEARCH & AI INTEGRATION ====================

  async indexWorkflowInstance(instance: WorkflowInstance): Promise<void> {
    try {
      const searchableData = {
        tenantId: instance.tenantId,
        searchableType: 'workflow_instance',
        searchableId: instance.id,
        title: `Workflow: ${instance.workflow?.name || 'Unknown'}`,
        content: `Entity ${instance.entityType} ${instance.entityId} - Status: ${instance.status} - Current State: ${instance.currentState?.name || 'Unknown'}`,
        metadata: {
          workflowId: instance.workflowId,
          entityId: instance.entityId,
          entityType: instance.entityType,
          status: instance.status,
          currentState: instance.currentState?.name,
          context: instance.context,
        },
      };

      await this.searchService.indexEntityData(searchableData);
      this.logger.debug(`Workflow instance indexed: ${instance.id}`);
    } catch (error) {
      this.logger.error(
        `Failed to index workflow instance: ${instance.id}`,
        error,
      );
    }
  }

  async searchWorkflowInstances(
    tenantId: string,
    query: string,
    limit: number = 20,
  ): Promise<any[]> {
    return this.searchService.search(tenantId, query, limit);
  }

  async getWorkflowRecommendations(
    tenantId: string,
    entityType: string,
    context: Record<string, any>,
  ): Promise<any> {
    try {
      const workflows = await this.listWorkflows(tenantId, entityType);

      const recommendation = await this.aiService.execute({
        category: 'workflow_decision' as any,
        key: 'workflow_recommendation',
        input: JSON.stringify({
          entityType,
          context,
          availableWorkflows: workflows.map((w) => ({
            id: w.id,
            name: w.name,
            description: w.description,
          })),
        }),
        // Top-level, not just `context.tenantId` — `AiService.execute` reads
        // `request.tenantId` for `clientFor` routing (residency); `context`
        // only ever reached prompt templating. `[UNVERIFIED: no caller of
        // getWorkflowRecommendations exists anywhere in src today — grepped —
        // so this fix has no live tenant-binding path to verify against yet.
        // Correct regardless, for whenever a route reaches it.]`
        tenantId,
        context: { tenantId },
      });

      return {
        success: true,
        recommendation: JSON.parse(recommendation.result),
      };
    } catch (error) {
      this.logger.error(
        `Failed to get workflow recommendations: ${error.message}`,
      );
      // Fixed reason; the provider's text (hosts, model ids) stays in the log.
      return {
        success: false,
        recommendation: null,
        error: 'Workflow recommendation unavailable',
      };
    }
  }

  async analyzeWorkflowPerformance(
    workflowId: string,
    tenantId: string,
  ): Promise<any> {
    try {
      const instances = await this.instanceRepo.find({
        where: { workflowId, tenantId },
      });

      const analysis = await this.aiService.execute({
        category: 'data_extraction' as any,
        key: 'workflow_analysis',
        input: JSON.stringify({
          totalInstances: instances.length,
          completedInstances: instances.filter(
            (i) => i.status === InstanceStatus.COMPLETED,
          ).length,
          averageCompletionTime: this.calculateAverageCompletionTime(instances),
          slaViolations: instances.reduce(
            (sum, i) => sum + (i.slaViolations?.length || 0),
            0,
          ),
        }),
        // Top-level — see `getWorkflowRecommendations`'s comment above.
        // `[UNVERIFIED: no caller of analyzeWorkflowPerformance exists
        // anywhere in src today — grepped — so this fix has no live
        // tenant-binding path to verify against yet.]`
        tenantId,
        context: { tenantId },
      });

      return JSON.parse(analysis.result);
    } catch (error) {
      this.logger.error(
        `Failed to analyze workflow performance: ${error.message}`,
      );
      return null;
    }
  }

  private calculateAverageCompletionTime(
    instances: WorkflowInstance[],
  ): number {
    const completedInstances = instances.filter(
      (i) =>
        i.status === InstanceStatus.COMPLETED && i.completedAt && i.createdAt,
    );

    if (completedInstances.length === 0) return 0;

    const totalTime = completedInstances.reduce((sum, instance) => {
      const completionTime =
        new Date(instance.completedAt!).getTime() -
        new Date(instance.createdAt).getTime();
      return sum + completionTime;
    }, 0);

    return Math.round(totalTime / completedInstances.length / (1000 * 60 * 60)); // Return hours
  }

  // ==================== DOCUMENT INTEGRATION ====================

  async getWorkflowDocuments(
    tenantId: string,
    workflowInstanceId: string,
  ): Promise<Document[]> {
    return this.documentHubService.getWorkflowDocuments(
      tenantId,
      workflowInstanceId,
    );
  }

  async attachDocumentToWorkflow(
    tenantId: string,
    workflowInstanceId: string,
    documentId: string,
    userId: string,
  ): Promise<Document> {
    // `findInstanceOrThrow` filters by tenantId directly — no unreachable
    // route currently calls this method, but the manual post-fetch
    // `instance.tenantId !== tenantId` check it replaces was the same shape
    // as the `getInstance()` gap elsewhere in this file: reachable without a
    // tenant filter at the query itself.
    await this.findInstanceOrThrow(workflowInstanceId, tenantId);

    return this.documentHubService.attachDocumentToEntity(
      documentId,
      'workflow_instance',
      workflowInstanceId,
      userId,
    );
  }

  async processDocumentsWithAI(
    tenantId: string,
    workflowInstanceId: string,
    documentIds: string[],
    extractionSchema: Record<string, any>,
  ): Promise<any> {
    const instance = await this.findInstanceOrThrow(
      workflowInstanceId,
      tenantId,
    );

    const results = await Promise.all(
      documentIds.map(async (docId) => {
        try {
          return await this.documentHubService.extractDocumentData(
            docId,
            extractionSchema,
          );
        } catch (error) {
          // Fixed reason: this result is returned AND stored in the
          // instance context. The detail stays in the log.
          this.logger.error(
            `Failed to process document ${docId}: ${error?.message}`,
          );
          return {
            documentId: docId,
            success: false,
            error: 'Document processing failed',
          };
        }
      }),
    );

    // Update workflow context with extracted data
    const extractedData = results
      .filter((r) => r.success)
      .reduce((acc, r) => ({ ...acc, ...r.extractedData }), {});

    instance.context = {
      ...instance.context,
      extractedDocuments: results,
      extractedData,
    };

    await this.instanceRepo.save(instance);

    return {
      workflowInstanceId,
      processedDocuments: results.length,
      successful: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      extractedData,
    };
  }

  async searchWorkflowDocuments(
    tenantId: string,
    workflowInstanceId: string,
    query: string,
  ): Promise<any[]> {
    return this.documentHubService.searchDocuments(tenantId, query, {
      entityType: 'workflow_instance',
      entityId: workflowInstanceId,
    });
  }
}
