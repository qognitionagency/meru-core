import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { randomUUID } from 'crypto';
import { AuditService } from '../../audit/audit.service';
import { AuditAction, AuditSeverity } from '../../audit/entities/audit-log.entity';
import { MeruErrorCode } from '../../common/types';
import type { Actor } from '../../common/access';
import {
  ONBOARDING_CONTRACT_VERSION,
  ONBOARDING_STEP_KEYS,
  ONBOARDING_STEP_READERS,
  STEP_PREREQUISITES,
  rowsOf,
  type OnboardingStatus,
  type OnboardingStepKey,
  type OnboardingStepReader,
  type OnboardingStepStatus,
  type StepFacts,
} from './onboarding-policy';

const toIso = (v: unknown): string | null => {
  if (!v) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * ADR 0035 D3, D9, D12 (A1): the firm setup wizard's resume read and its
 * step actions. `statusFor` is the one place status is computed; skip,
 * unskip and complete call it and refuse from its answer.
 *
 * Tenant scope, every query here and in the readers: `"tenantId" = $1`, $1
 * the caller's tenant from the verified JWT (the routes take no tenant id
 * from the path or body), on the request's RLS-bound connection where
 * `tenant_isolation` (USING and WITH CHECK) admits only that tenant. A
 * foreign tenant's row is invisible (zero rows), never a 403.
 *
 * Every write: a strict audit row first (503 and no change if it cannot be
 * written), then the single-statement write, then a best-effort outcome row.
 */
@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);
  private readonly ordered: OnboardingStepReader[];

  constructor(
    @Inject(ONBOARDING_STEP_READERS)
    readers: OnboardingStepReader[],
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {
    const byKey = new Map(readers.map((r) => [r.key, r]));
    const missing = ONBOARDING_STEP_KEYS.filter((k) => !byKey.has(k));
    if (missing.length) {
      throw new Error(`OnboardingService: no step reader for ${missing.join(', ')}`);
    }
    this.ordered = ONBOARDING_STEP_KEYS.map((k) => byKey.get(k)!);
  }

  /** `GET /tenant/onboarding` (D3). Derived from each step's own data on every call. */
  async statusFor(tenantId: string, manager: EntityManager = this.dataSource.manager): Promise<OnboardingStatus> {
    const facts: StepFacts[] = [];
    for (const r of this.ordered) facts.push(await r.read(tenantId, manager));

    const [state] = rowsOf<{ skips: Record<string, any> | null }>(
      await manager.query(
        `/* onboarding:state */ SELECT "skips" FROM "tenant_onboarding" WHERE "tenantId" = $1`,
        [tenantId],
      ),
    );
    const skips = (state?.skips && typeof state.skips === 'object' ? state.skips : {}) as Record<string, any>;

    const steps: OnboardingStepStatus[] = this.ordered.map((r, i) => {
      const f = facts[i];
      const stored = r.skippable ? skips[r.key] : undefined;
      const skip =
        stored && typeof stored === 'object'
          ? { reason: String(stored.reason ?? ''), by: String(stored.by ?? ''), at: String(stored.at ?? '') }
          : null;
      const status: OnboardingStepStatus['status'] = f.saved ? 'saved' : skip ? 'skipped' : f.blockedReason ? 'blocked' : 'not_started';
      return {
        key: r.key,
        required: r.required,
        skippable: r.skippable,
        status,
        blockedReason: f.saved ? null : f.blockedReason,
        savedAt: f.saved ? toIso(f.savedAt) : null,
        savedBy: f.saved ? f.savedBy : null,
        skip: f.saved ? null : skip,
        unavailable: f.unavailable ?? null,
      };
    });

    // D2: a step whose prerequisite is not saved is blocked behind it.
    for (const s of steps) {
      const pre = STEP_PREREQUISITES[s.key];
      if (!pre || s.status !== 'not_started') continue;
      if (steps.find((x) => x.key === pre)?.status !== 'saved') {
        s.status = 'blocked';
        s.blockedReason = `requires:${pre}`;
      }
    }

    const finish = steps.find((s) => s.key === 'finish');
    const nextStep =
      steps.find((s) => s.required && s.status !== 'saved')?.key ??
      steps.find((s) => s.status === 'not_started')?.key ??
      null;

    return {
      contractVersion: ONBOARDING_CONTRACT_VERSION,
      completed: finish?.status === 'saved',
      completedAt: finish?.status === 'saved' ? finish.savedAt ?? null : null,
      steps,
      nextStep,
    };
  }

  /** `POST /tenant/onboarding/steps/:key/skip` (D3). 400 MER-VAL-0001 for an unknown or unskippable step. */
  async skip(
    tenantId: string,
    key: string,
    body: { reason?: string },
    actor: Actor,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OnboardingStatus> {
    const step = await this.stepOrRefuse(tenantId, key, manager);
    if (!step.skippable) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_ERROR,
        message: `The ${step.key} step cannot be skipped.`,
        details: { step: step.key },
      });
    }
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
        message: 'reason is required to skip a step.',
        details: { field: 'reason' },
      });
    }
    const entry = { reason, by: actor.id, at: new Date().toISOString() };
    await this.auditedWrite(tenantId, actor, 'skip', { step: step.key, reason }, () =>
      manager.query(
        `/* onboarding:skip */
         INSERT INTO "tenant_onboarding" ("tenantId", "skips")
         VALUES ($1, jsonb_build_object($2::text, $3::jsonb))
         ON CONFLICT ("tenantId") DO UPDATE
           SET "skips" = "tenant_onboarding"."skips" || jsonb_build_object($2::text, $3::jsonb),
               "updatedAt" = now()`,
        [tenantId, step.key, JSON.stringify(entry)],
      ),
    );
    return this.statusFor(tenantId, manager);
  }

  /** `POST /tenant/onboarding/steps/:key/unskip` (D3). No DELETE grant: the history is in audit_logs. */
  async unskip(
    tenantId: string,
    key: string,
    actor: Actor,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OnboardingStatus> {
    const step = await this.stepOrRefuse(tenantId, key, manager);
    await this.auditedWrite(tenantId, actor, 'unskip', { step: step.key }, () =>
      manager.query(
        `/* onboarding:unskip */
         UPDATE "tenant_onboarding" SET "skips" = "skips" - $2::text, "updatedAt" = now()
          WHERE "tenantId" = $1`,
        [tenantId, step.key],
      ),
    );
    return this.statusFor(tenantId, manager);
  }

  /** `POST /tenant/onboarding/steps/modules/confirm` (D9). No body: the country is never an input here. */
  async confirmModules(
    tenantId: string,
    actor: Actor,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OnboardingStatus> {
    await this.auditedWrite(tenantId, actor, 'modules_confirm', { step: 'modules' }, () =>
      manager.query(
        `/* onboarding:modules_confirm */
         INSERT INTO "tenant_onboarding" ("tenantId", "modulesConfirmedAt", "modulesConfirmedBy")
         VALUES ($1, now(), $2)
         ON CONFLICT ("tenantId") DO UPDATE
           SET "modulesConfirmedAt" = now(), "modulesConfirmedBy" = $2, "updatedAt" = now()`,
        [tenantId, actor.id],
      ),
    );
    return this.statusFor(tenantId, manager);
  }

  /**
   * `POST /tenant/onboarding/complete` (D12). 409 MER-TENANT-0014 naming in
   * `details.steps` every required step not `saved`; which steps are required
   * is each reader's `required`, and for S2 that is the one constant
   * `HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION` (Q8). Completing twice
   * keeps the first `completedAt`.
   */
  async complete(
    tenantId: string,
    actor: Actor,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OnboardingStatus> {
    const status = await this.statusFor(tenantId, manager);
    // Complete by any route (including the legacy flag, with no date): no-op.
    if (status.completed) return status;

    const steps = status.steps
      .filter((s) => s.required && s.key !== 'finish' && s.status !== 'saved')
      .map((s) => s.key);
    if (steps.length) {
      throw new ConflictException({
        code: MeruErrorCode.TENANT_ONBOARDING_INCOMPLETE,
        message: `Setup cannot be completed yet: ${steps.join(', ')} ${steps.length === 1 ? 'is' : 'are'} not saved.`,
        details: { steps },
      });
    }

    await this.auditedWrite(tenantId, actor, 'complete', {}, () =>
      manager.query(
        `/* onboarding:complete */
         INSERT INTO "tenant_onboarding" ("tenantId", "completedAt", "completedBy")
         VALUES ($1, now(), $2)
         ON CONFLICT ("tenantId") DO UPDATE
           SET "completedBy" = CASE WHEN "tenant_onboarding"."completedAt" IS NULL THEN $2 ELSE "tenant_onboarding"."completedBy" END,
               "completedAt" = COALESCE("tenant_onboarding"."completedAt", now()),
               "updatedAt" = now()`,
        [tenantId, actor.id],
      ),
      'completed',
    );
    return this.statusFor(tenantId, manager);
  }

  private async stepOrRefuse(tenantId: string, key: string, manager: EntityManager): Promise<OnboardingStepStatus> {
    if (!(ONBOARDING_STEP_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_ERROR,
        message: 'Unknown setup step.',
        details: { field: 'key', allowed: ONBOARDING_STEP_KEYS },
      });
    }
    const status = await this.statusFor(tenantId, manager);
    return status.steps.find((s) => s.key === (key as OnboardingStepKey))!;
  }

  /** Strict request row, the write, then a best-effort outcome row (the VacService pattern). */
  private async auditedWrite(
    tenantId: string,
    actor: Actor,
    verb: string,
    requested: Record<string, unknown>,
    write: () => Promise<unknown>,
    doneEvent?: string,
  ): Promise<void> {
    const changeId = randomUUID();
    const event = `tenant.onboarding.${verb}`;
    const base = {
      tenantId,
      userId: actor.id,
      userEmail: actor.email,
      action: AuditAction.UPDATE,
      entityType: 'tenant_onboarding',
      entityId: tenantId,
    };
    try {
      await this.audit.logEvent({
        ...base,
        description: `Firm setup: ${verb} requested`,
        context: { event: `${event}.requested`, changeId, ...requested },
      });
    } catch (err) {
      this.logger.error(
        `Strict audit write failed (${event}.requested, tenant ${tenantId}); change refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException('Audit log unavailable — change refused');
    }

    try {
      await write();
    } catch (err) {
      await this.bestEffort(changeId, {
        ...base,
        severity: AuditSeverity.WARNING,
        description: `Firm setup: ${verb} not applied`,
        context: { event: `${event}.not_applied`, changeId, reason: 'write_failed', ...requested },
      });
      throw err;
    }

    await this.bestEffort(changeId, {
      ...base,
      description: `Firm setup: ${verb} applied`,
      context: { event: doneEvent ? `tenant.onboarding.${doneEvent}` : `${event}.applied`, changeId, ...requested },
    });
  }

  private async bestEffort(changeId: string, entry: Parameters<AuditService['logEvent']>[0]): Promise<void> {
    try {
      await this.audit.logEvent(entry);
    } catch (err) {
      this.logger.error(
        `Audit outcome row failed (changeId ${changeId}): ` + (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}
