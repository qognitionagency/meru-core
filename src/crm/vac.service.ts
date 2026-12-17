import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';
import { UniversalEntity } from './entities/universal-entity.entity';
import { Document } from '../documents/entities/document.entity';
import { User, UserStatus } from '../iam/entities/user.entity';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { TaskService, CreateTaskDto } from '../tasks/task.service';
import { TaskPriority, TaskType } from '../tasks/entities/task.entity';
import { AuditService } from '../audit/audit.service';
import { AuditAction, AuditSeverity } from '../audit/entities/audit-log.entity';
import { Actor } from '../common/access';
import { MeruErrorCode } from '../common/types';
import { CardDataScanResult, scanForCardData } from '../common/card-data-detector';
import {
  CardDataGuardMode,
  CardDataGuardService,
} from '../tenant/services/card-data-guard.service';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import {
  readAttributePath,
  stageBindingOf,
} from '../tenant/services/pack-stage-binding';
import { SelfReportVacDto } from './dto/self-report-vac.dto';
import { VerifyVacDto } from './dto/verify-vac.dto';
import { DismissVacAlertDto } from './dto/dismiss-vac-alert.dto';
import { RecordCardAuthorityDto } from './dto/record-card-authority.dto';
import { RevokeCardAuthorityDto } from './dto/revoke-card-authority.dto';

/**
 * The longest a card authority may run from capture. Stated by the pack's
 * `vac_card_authority` template text ("expires on the earlier of the date the
 * matter is lodged or 30 days from when it is captured"), which is prose: the
 * pack carries no machine-readable value for it, so the number lives here and
 * must change with the template.
 */
const CARD_AUTHORITY_MAX_MS = 30 * 24 * 60 * 60 * 1000;

interface CardGuardScanContext {
  version: string;
  ranAt: string;
  hit: boolean;
}

type Attrs = Record<string, unknown>;

/**
 * ADR 0026 — the three dedicated `/crm/entities/:id/vac/*` write paths that
 * replace generic-PATCH for this data (§2), plus the card-authority record
 * and the PAN guard's two attachment points on this ADR's own free-text
 * fields (§3, §4).
 *
 * **Deliberately bypasses `CrmService.updateEntity` entirely** (§9), and
 * `updateEntity` refuses these keys in turn (the pack locks them with
 * `lockedWhen: true`), so these routes are the only writers. A generic PATCH
 * cannot enforce `verify`'s either/or, cannot restrict `self-report` to a
 * client who owns the record while writing only one status value, and a
 * `client` actor cannot reach `CrmService.update` at all.
 *
 * **Every write has the same shape (Owen's FIX, 2026-12-17):**
 *
 * 1. Read `{ id, tenantId }` unlocked, assert access, validate, scan. Every
 *    refusal that does not depend on a race happens here, before any audit
 *    row — a rejected write never reaches `AuditService` (§4).
 * 2. A strict *request* audit row. If it cannot be written: 503, nothing
 *    changes. IAM's `auditedChange` pattern, so a write that cannot be
 *    audited does not happen.
 * 3. One transaction: re-read the record with `pessimistic_write`
 *    (`SELECT … FOR UPDATE`), re-assert access and the state preconditions
 *    on the locked row, change exactly the key(s) this route owns, save.
 *    Before this, each route saved the whole `verticalAttributes` it had read
 *    earlier, so a client self-report racing a staff verification wrote its
 *    stale copy back and erased the verification.
 * 4. After commit: the *applied* row (best-effort — the change has happened,
 *    and the request row already records it was asked for), or on failure a
 *    best-effort *not_applied* row and the original error. All three rows
 *    share `context.changeId`.
 *
 * No other connection is taken while the row lock is held: `AuditService`,
 * `TaskService` and the pack read each use their own, and on a pool of one
 * (`max: 1`, serverless) a nested acquisition would deadlock.
 *
 * Tenant scope, every query here: each `UniversalEntity` read (unlocked and
 * locked) filters `{ id, tenantId }`; document and user reads filter
 * `tenantId`; the locked read and save run on a transaction connection that
 * `applyRlsToDataSource` binds to the request's tenant, under FORCE RLS as
 * `meru_app`; audit rows are filed under `tenantId`. `tenantId` comes from the
 * caller's token via the controller, never the request body.
 *
 * `vacVerification`, `vacCardAuthority` and `vacEvidenceSubmission` are each
 * written as a full REPLACE of that one key, not a `deepMerge`: `deepMerge`
 * treats an explicit `null` as "delete the key" (these objects carry
 * contractual `| null` fields), and these are attestation snapshots, where a
 * stale field from an earlier write must not survive a correction. Every
 * sibling key is preserved by the outer spread over the LOCKED row.
 */
@Injectable()
export class VacService {
  private readonly logger = new Logger(VacService.name);

  constructor(
    @InjectRepository(UniversalEntity)
    private readonly entities: Repository<UniversalEntity>,
    @InjectRepository(Document)
    private readonly documents: Repository<Document>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly access: CrmAccessService,
    private readonly documentAccess: DocumentAccessService,
    private readonly tasks: TaskService,
    private readonly audit: AuditService,
    private readonly cardDataGuard: CardDataGuardService,
    // Owen's FIX 5b — the stage path and the at-or-after-submission steps come
    // from the pack. Appended last so existing positional spec args keep their
    // meaning.
    private readonly packs: VerticalPackService,
  ) {}

  // ── D1 — client self-report ─────────────────────────────────────────────

  /**
   * `POST /crm/entities/:id/vac/self-report`. `@Roles(PlatformRole.CLIENT)`
   * is enforced at the controller — a `firm_admin`/`staff` token 403s before
   * this method is ever reached (ADR 0026 §2 D1's MARS decision: a staff
   * attestation must never be recorded as a client one). This method's own
   * ownership check is the second, different layer: it narrows a CLIENT
   * token to their own record.
   */
  async selfReport(
    tenantId: string,
    entityId: string,
    actor: Actor,
    dto: SelfReportVacDto,
    vertical: string | null,
  ): Promise<{
    id: string;
    vacStatus: string;
    vacEvidenceSubmission: Record<string, unknown>;
    staffNotified: boolean;
  }> {
    const entity = await this.loadForWrite(tenantId, entityId, actor, 'read');

    // D1a — a client-supplied evidence document must be validated, not
    // merely stored. Three checks, each answering the same 404 so a client
    // probing an id cannot tell "does not exist" from "exists but is not
    // yours" from "exists, is yours, but is on a different case".
    if (dto.evidenceDocumentId) {
      const document = await this.documents.findOne({
        where: { id: dto.evidenceDocumentId, tenantId },
      });
      if (!document) {
        throw new NotFoundException('Evidence document not found');
      }
      await this.documentAccess.assert(document, actor, 'read');
      if (document.linkedEntityId !== entityId) {
        throw new NotFoundException('Evidence document not found');
      }
    }

    // `note` is client-typed free text. Scanned BEFORE anything is written or
    // audited: `mode: 'block'` throws 422 here and nothing below runs.
    // `mode: 'warn'` stores the REDACTED note everywhere it appears — the
    // submission, the task description and the audit rows.
    const noteScan = dto.note
      ? await this.scanAndRedact(
          tenantId,
          vertical,
          dto.note,
          'A card-number-like sequence was detected in the note and must be ' +
            'removed before this can be saved.',
        )
      : null;
    const storedNote = noteScan?.stored ?? null;

    const vacEvidenceSubmission: Record<string, unknown> = {
      submittedBy: actor.id,
      submittedAt: new Date().toISOString(),
      evidenceDocumentId: dto.evidenceDocumentId ?? null,
      note: storedNote,
    };

    const { result, changeId } = await this.auditedWrite(
      {
        tenantId,
        actor,
        entity,
        event: 'vac.self_report',
        requested: { vacEvidenceSubmission, vacStatusUnlessVerified: 'evidence_pending' },
      },
      () =>
        this.lockedUpdate(tenantId, entityId, actor, 'read', (locked, attrs) => {
          // Never downgrade a staff-verified charge back to pending on a
          // client's say-so. Decided on the LOCKED row, so a verification
          // that landed after this request was read is respected.
          const before = {
            vacStatus: attrs.vacStatus ?? null,
            vacEvidenceSubmission: attrs.vacEvidenceSubmission ?? null,
          };
          const vacStatus =
            attrs.vacStatus === 'verified' ? 'verified' : 'evidence_pending';
          return {
            attrs: { ...attrs, vacStatus, vacEvidenceSubmission },
            value: { before, vacStatus, locked },
          };
        }),
    );

    // D1a / Owen 5f — the task follows the save. A write that did not land
    // opens no task; a task that cannot be opened does not undo a write that
    // did (a missing task must never block the client's submission), and the
    // response says so through `staffNotified`.
    const { taskCreated, taskAssignee } = await this.openSelfReportTask(
      tenantId,
      result.locked,
      actor,
      storedNote,
    );

    await this.bestEffort(changeId, () =>
      this.audit.logUpdate(
        tenantId,
        actor.id,
        result.locked.type,
        entityId,
        result.before,
        { vacStatus: result.vacStatus, vacEvidenceSubmission },
        {
          event: 'vac.self_report.recorded',
          changeId,
          taskCreated,
          taskAssignee,
          ...(noteScan?.scan ? { cardGuardScan: noteScan.scan } : {}),
        },
      ),
    );

    this.logger.log(
      `VAC self-report recorded on ${entityId} by ${actor.id} ` +
        `(taskCreated=${taskCreated}, taskAssignee=${taskAssignee ?? 'null'})`,
    );

    return {
      id: entityId,
      vacStatus: result.vacStatus,
      vacEvidenceSubmission,
      staffNotified: taskCreated,
    };
  }

  /**
   * Two rules, tried in order (ADR 0026 §2 D1a): the case's own assignee,
   * else the tenant's oldest-active `firm_admin`. Neither found, or the task
   * cannot be created → no task, logged at `warn`.
   *
   * Filtered in application code against the already-parsed `.roles` array,
   * deliberately not a SQL array-containment query — ADR 0001 §11 flags
   * `users.roles` as having been migrated between `text` and `text[]`.
   * Tenant scope: `users` filtered by `tenantId` (+ RLS); the task is created
   * in the case's own `tenantId`.
   */
  private async openSelfReportTask(
    tenantId: string,
    entity: UniversalEntity,
    actor: Actor,
    storedNote: string | null,
  ): Promise<{
    taskCreated: boolean;
    taskAssignee: 'case_assignee' | 'firm_admin_fallback' | null;
  }> {
    try {
      let assigneeId: string | null = entity.assignedTo ?? null;
      let taskAssignee: 'case_assignee' | 'firm_admin_fallback' | null =
        assigneeId ? 'case_assignee' : null;

      if (!assigneeId) {
        const admins = await this.users.find({
          where: { tenantId, status: UserStatus.ACTIVE },
          order: { createdAt: 'ASC' },
        });
        const fallback = admins.find((u) =>
          (u.roles ?? []).includes(PlatformRole.FIRM_ADMIN),
        );
        if (fallback) {
          assigneeId = fallback.id;
          taskAssignee = 'firm_admin_fallback';
        }
      }

      if (!assigneeId) {
        this.logger.warn(
          `VAC self-report on ${entity.id}: no case assignee and no active ` +
            `firm_admin in tenant ${tenantId} — no task created`,
        );
        return { taskCreated: false, taskAssignee: null };
      }

      const taskDto: CreateTaskDto = {
        title: `Verify VAC self-report — ${entity.recordNumber ?? entity.id}`,
        description:
          'The applicant reported paying the Visa Application Charge. ' +
          'Verify the evidence and record it via POST /crm/entities/:id/vac/verify.' +
          (storedNote ? ` Client note: ${storedNote}` : ''),
        type: TaskType.REVIEW,
        priority: TaskPriority.HIGH,
        assignedTo: assigneeId,
        assignedBy: actor.id,
        entityId: entity.id,
        entityType: entity.type,
      };

      await this.tasks.createTask(tenantId, taskDto);
      return { taskCreated: true, taskAssignee };
    } catch (err) {
      this.logger.warn(
        `VAC self-report on ${entity.id}: the review task could not be created — ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return { taskCreated: false, taskAssignee: null };
    }
  }

  // ── D2 — staff verify ────────────────────────────────────────────────────

  /** `POST /crm/entities/:id/vac/verify` — staff-only (enforced at the controller). */
  async verify(
    tenantId: string,
    entityId: string,
    actor: Actor,
    dto: VerifyVacDto,
    vertical: string | null,
  ): Promise<{ id: string; vacStatus: string; vacVerification: Record<string, unknown> }> {
    const entity = await this.loadForWrite(tenantId, entityId, actor, 'write');

    // Service-layer only, deliberately not a DTO cross-field decorator (ADR
    // 0026 §2 D2).
    if (!dto.evidenceDocumentId && !dto.trn) {
      throw new BadRequestException(
        'A verification needs either evidenceDocumentId or trn — neither was supplied.',
      );
    }

    // Existence-in-tenant only — staff already have tenant-wide document reach.
    if (dto.evidenceDocumentId) {
      const document = await this.documents.findOne({
        where: { id: dto.evidenceDocumentId, tenantId },
      });
      if (!document) {
        throw new NotFoundException('Evidence document not found');
      }
    }

    const trnScan = dto.trn
      ? await this.scanAndRedact(
          tenantId,
          vertical,
          dto.trn,
          'A card-number-like sequence was detected in the TRN and must be ' +
            'removed before this verification can be recorded.',
        )
      : null;

    // Re-verifying is a legitimate correction, so this overwrites. The full
    // REPLACE means a stale `trn` does not survive a pass that only supplies
    // `evidenceDocumentId`.
    const vacVerification: Record<string, unknown> = {
      verifiedBy: actor.id,
      verifiedAt: new Date().toISOString(),
      evidenceKind: dto.evidenceKind,
      evidenceDocumentId: dto.evidenceDocumentId ?? null,
      trn: trnScan?.stored ?? null,
    };

    const { result, changeId } = await this.auditedWrite(
      {
        tenantId,
        actor,
        entity,
        event: 'vac.status.verify',
        requested: { vacStatus: 'verified', vacVerification },
      },
      () =>
        this.lockedUpdate(tenantId, entityId, actor, 'write', (locked, attrs) => ({
          attrs: { ...attrs, vacStatus: 'verified', vacVerification },
          value: {
            locked,
            before: {
              vacStatus: attrs.vacStatus ?? null,
              vacVerification: attrs.vacVerification ?? null,
            },
          },
        })),
    );

    await this.bestEffort(changeId, () =>
      this.audit.logUpdate(
        tenantId,
        actor.id,
        result.locked.type,
        entityId,
        result.before,
        { vacStatus: 'verified', vacVerification },
        {
          event: 'vac.status.verified',
          changeId,
          ...(trnScan?.scan ? { cardGuardScan: trnScan.scan } : {}),
        },
      ),
    );

    return { id: entityId, vacStatus: 'verified', vacVerification };
  }

  // ── D3 — reconciliation-alert dismissal ─────────────────────────────────

  /** `POST /crm/entities/:id/vac/alerts/dismiss` — staff-only. */
  async dismissAlert(
    tenantId: string,
    entityId: string,
    actor: Actor,
    dto: DismissVacAlertDto,
    vertical: string | null,
  ): Promise<{ id: string; vacAlertDismissals: unknown[] }> {
    const entity = await this.loadForWrite(tenantId, entityId, actor, 'write');

    // `@MinLength(20)` was checked on the RAW text before this scan, so a
    // redaction that shortens it cannot retroactively fail a passed rule.
    const reasonScan = await this.scanAndRedact(
      tenantId,
      vertical,
      dto.reason,
      'A card-number-like sequence was detected in the dismissal reason and ' +
        'must be removed before this can be saved.',
    );

    // Owen 5b — where the stage is, and which stages are at or after
    // submission, come from the pack. Read before the lock (own connection).
    const stageFacts = await this.stageFactsFor(vertical, entity.type);

    const dismissal = {
      by: actor.id,
      at: new Date().toISOString(),
      reason: reasonScan.stored,
    };

    const { result, changeId } = await this.auditedWrite(
      {
        tenantId,
        actor,
        entity,
        event: 'vac.alert.dismiss',
        requested: { appendDismissal: dismissal },
      },
      () =>
        this.lockedUpdate(tenantId, entityId, actor, 'write', (locked, attrs) => {
          const existing = Array.isArray(attrs.vacAlertDismissals)
            ? (attrs.vacAlertDismissals as unknown[])
            : [];
          const vacAlertDismissals = [...existing, dismissal];
          return {
            attrs: { ...attrs, vacAlertDismissals },
            value: { locked, attrs, existing, vacAlertDismissals },
          };
        }),
    );

    // ADR 0008 §4.4 calls a dismissed-but-still-unpaid matter at or beyond
    // lodgement the most damaging state in the product; the severity says
    // so. A stage nobody can place — no binding in the pack, no step
    // flagged, or a value that names no step of a stage-binding workflow
    // (ADR 0030 D1a: a typo or legacy value) — is unknown, and unknown is
    // never recorded as clear (§5.2).
    const stage = stageFacts
      ? readAttributePath(result.attrs, stageFacts.stageAttribute)
      : undefined;
    const stageKnown =
      !!stageFacts &&
      stageFacts.submitted.size > 0 &&
      typeof stage === 'string' &&
      stageFacts.known.has(stage);
    const atOrAfterSubmission = stageKnown && stageFacts!.submitted.has(stage as string);
    const warn = !stageKnown || atOrAfterSubmission;

    await this.bestEffort(changeId, () =>
      this.audit.logEvent({
        tenantId,
        userId: actor.id,
        action: AuditAction.UPDATE,
        entityType: result.locked.type,
        entityId,
        severity: warn ? AuditSeverity.WARNING : AuditSeverity.INFO,
        description: !stageKnown
          ? 'VAC reconciliation alert dismissed; whether the case is at or beyond lodgement could not be determined'
          : atOrAfterSubmission
            ? 'VAC reconciliation alert dismissed while the case is still at or beyond lodgement'
            : 'VAC reconciliation alert dismissed',
        beforeState: { vacAlertDismissals: result.existing },
        afterState: { vacAlertDismissals: result.vacAlertDismissals },
        context: {
          event: 'vac.alert.dismissed',
          changeId,
          stage: typeof stage === 'string' ? stage : null,
          stageKnown,
          vacStatus: result.attrs.vacStatus ?? null,
          ...(reasonScan.scan ? { cardGuardScan: reasonScan.scan } : {}),
        },
      }),
    );

    return { id: entityId, vacAlertDismissals: result.vacAlertDismissals };
  }

  // ── D3 (ADR §3) — card authority ────────────────────────────────────────

  /** `POST /crm/entities/:id/vac/card-authority` — staff-only. */
  async recordCardAuthority(
    tenantId: string,
    entityId: string,
    actor: Actor,
    dto: RecordCardAuthorityDto,
    vertical: string | null,
  ): Promise<{ id: string; vacCardAuthority: Record<string, unknown> }> {
    const entity = await this.loadForWrite(tenantId, entityId, actor, 'write');

    // §4 attachment point 4 — scan BEFORE the precondition, the save and any
    // audit row. A rejected write must never reach `AuditService`.
    const scan = await this.scanCardGuardField(tenantId, vertical, dto.purpose);
    if (scan?.hit && scan.mode === 'block') {
      throw new UnprocessableEntityException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message:
          'A card-number-like sequence was detected in the purpose field and ' +
          'must be removed before this authority can be recorded.',
      });
    }

    // Checked here so an ordinary refusal leaves no audit row, and again on
    // the locked row below so a concurrent write cannot slip past it.
    this.assertCardAuthorityRecordable(this.attrsOf(entity), dto);

    // Anton pass — `authorisedUserId` must name an active user in this tenant.
    const authorisedUser = await this.users.findOne({
      where: { id: dto.authorisedUserId, tenantId, status: UserStatus.ACTIVE },
    });
    if (!authorisedUser) {
      throw new NotFoundException(
        'authorisedUserId does not name an active user in this tenant',
      );
    }

    const capturedAt = new Date();

    const { result, changeId } = await this.auditedWrite(
      {
        tenantId,
        actor,
        entity,
        event: 'vac.card_authority.record',
        requested: {
          brand: dto.brand,
          last4: dto.last4,
          maxAmountMinor: dto.maxAmountMinor,
          currency: dto.currency,
          acceptanceSha256: dto.acceptanceSha256,
          expiresAtRequested: dto.expiresAt ?? null,
        },
      },
      () =>
        this.lockedUpdate(tenantId, entityId, actor, 'write', (locked, attrs) => {
          this.assertCardAuthorityRecordable(attrs, dto);
          const vacCardAuthority: Record<string, unknown> = {
            brand: dto.brand,
            last4: dto.last4,
            maxAmountMinor: dto.maxAmountMinor,
            currency: dto.currency,
            purpose: dto.purpose,
            authorisedUserId: dto.authorisedUserId,
            acceptanceSha256: dto.acceptanceSha256,
            expiresAt: this.cardAuthorityExpiry(capturedAt, attrs, dto.expiresAt),
            revokedAt: null,
            revokedBy: null,
            revocationReason: null,
          };
          return {
            attrs: { ...attrs, vacCardAuthority },
            value: {
              locked,
              vacCardAuthority,
              before: { vacCardAuthority: attrs.vacCardAuthority ?? null },
            },
          };
        }),
    );

    await this.bestEffort(changeId, () =>
      this.audit.logUpdate(
        tenantId,
        actor.id,
        result.locked.type,
        entityId,
        result.before,
        { vacCardAuthority: result.vacCardAuthority },
        {
          event: 'vac.card_authority.recorded',
          changeId,
          ...(scan ? { cardGuardScan: this.auditScanContext(scan) } : {}),
        },
      ),
    );

    return { id: entityId, vacCardAuthority: result.vacCardAuthority };
  }

  /** `POST /crm/entities/:id/vac/card-authority/revoke` — staff-only. */
  async revokeCardAuthority(
    tenantId: string,
    entityId: string,
    actor: Actor,
    dto: RevokeCardAuthorityDto,
    vertical: string | null,
  ): Promise<{ id: string; vacCardAuthority: Record<string, unknown> }> {
    const entity = await this.loadForWrite(tenantId, entityId, actor, 'write');

    // §4 attachment point 5 — same ordering as `recordCardAuthority`.
    const scan = await this.scanCardGuardField(tenantId, vertical, dto.reason);
    if (scan?.hit && scan.mode === 'block') {
      throw new UnprocessableEntityException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message:
          'A card-number-like sequence was detected in the revocation reason ' +
          'and must be removed before this revocation can be recorded.',
      });
    }

    this.activeCardAuthority(this.attrsOf(entity));

    const revokedAt = new Date().toISOString();

    const { result, changeId } = await this.auditedWrite(
      {
        tenantId,
        actor,
        entity,
        event: 'vac.card_authority.revoke',
        requested: { revokedAt, revokedBy: actor.id },
      },
      () =>
        this.lockedUpdate(tenantId, entityId, actor, 'write', (locked, attrs) => {
          const existing = this.activeCardAuthority(attrs);
          const vacCardAuthority: Record<string, unknown> = {
            ...existing,
            revokedAt,
            revokedBy: actor.id,
            revocationReason: dto.reason,
          };
          return {
            attrs: { ...attrs, vacCardAuthority },
            value: { locked, vacCardAuthority, before: { vacCardAuthority: existing } },
          };
        }),
    );

    await this.bestEffort(changeId, () =>
      this.audit.logUpdate(
        tenantId,
        actor.id,
        result.locked.type,
        entityId,
        result.before,
        { vacCardAuthority: result.vacCardAuthority },
        {
          event: 'vac.card_authority.revoked',
          changeId,
          ...(scan ? { cardGuardScan: this.auditScanContext(scan) } : {}),
        },
      ),
    );

    return { id: entityId, vacCardAuthority: result.vacCardAuthority };
  }

  // ── preconditions ────────────────────────────────────────────────────────

  /**
   * §3 — an acceptance with subject `vac_card_authority` and this SHA-256
   * must be on the record (read, never written, here), and no ACTIVE
   * authority may already be (Owen: revoking first makes the change of
   * authority its own audited event rather than an implicit overwrite).
   */
  private assertCardAuthorityRecordable(
    attrs: Attrs,
    dto: RecordCardAuthorityDto,
  ): void {
    const acceptances = Array.isArray(attrs.acceptances)
      ? (attrs.acceptances as Array<Record<string, unknown>>)
      : [];
    const matched = acceptances.some(
      (a) =>
        a.subject === 'vac_card_authority' &&
        a.documentSha256 === dto.acceptanceSha256,
    );
    if (!matched) {
      throw new ConflictException({
        code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
        message:
          'No accepted vac_card_authority terms match this acceptanceSha256. ' +
          "Record the client's acceptance (POST /crm/entities/:id/acceptance, " +
          "subject: 'vac_card_authority') before recording a card authority.",
      });
    }

    const existing = attrs.vacCardAuthority as Attrs | undefined;
    if (existing && !existing.revokedAt) {
      throw new ConflictException({
        code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
        message:
          'An active card authority is already recorded on this record. ' +
          'Revoke the current authority first (POST .../vac/card-authority/revoke).',
      });
    }
  }

  /** The authority a revocation acts on, or 409 if there is none or it is already revoked. */
  private activeCardAuthority(attrs: Attrs): Attrs {
    const existing = attrs.vacCardAuthority as Attrs | undefined;
    if (!existing) {
      throw new ConflictException({
        code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
        message: 'No card authority is recorded on this record to revoke.',
      });
    }
    if (existing.revokedAt) {
      throw new ConflictException({
        code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
        message: 'This card authority was already revoked.',
      });
    }
    return existing;
  }

  /**
   * The authority's expiry: the earlier of the recorded lodgement date and
   * 30 days from capture (the template's promise — `CARD_AUTHORITY_MAX_MS`),
   * and the caller's `expiresAt` only if it is earlier still. A caller can
   * shorten an authority; it cannot extend one past what the client agreed
   * to (Owen 5d).
   *
   * `lodgedAt` is read from `verticalAttributes.matter.lodgedAt`, the
   * frontend's lifecycle field. `[UNVERIFIED: no pack key binds a lodgement
   * date path; this path is still named in core — see the report.]`
   * Absent or unparseable → 30 days alone.
   */
  private cardAuthorityExpiry(
    capturedAt: Date,
    attrs: Attrs,
    requested: string | undefined,
  ): string {
    let cap = capturedAt.getTime() + CARD_AUTHORITY_MAX_MS;
    let capIso = new Date(cap).toISOString();

    const lodgedAtRaw = readAttributePath(attrs, 'matter.lodgedAt');
    const lodgedAt =
      typeof lodgedAtRaw === 'string' ? Date.parse(lodgedAtRaw) : Number.NaN;
    if (!Number.isNaN(lodgedAt) && lodgedAt < cap) {
      cap = lodgedAt;
      capIso = lodgedAtRaw as string;
    }

    if (requested !== undefined) {
      const wanted = Date.parse(requested);
      if (!Number.isNaN(wanted) && wanted < cap) return requested;
    }
    return capIso;
  }

  // ── shared write machinery ──────────────────────────────────────────────

  private attrsOf(entity: UniversalEntity): Attrs {
    return (entity.verticalAttributes as Attrs | undefined) ?? {};
  }

  /**
   * Unlocked read for validation. `{ id, tenantId }` + RLS; 404 on a missing
   * or foreign id, then `CrmAccessService.assert` (404 when unreadable, 403
   * when readable but not writable).
   */
  private async loadForWrite(
    tenantId: string,
    entityId: string,
    actor: Actor,
    action: 'read' | 'write',
  ): Promise<UniversalEntity> {
    const entity = await this.entities.findOne({
      where: { id: entityId, tenantId },
    });
    if (!entity) throw new NotFoundException('Record not found');
    this.access.assert(entity, actor, action);
    return entity;
  }

  /**
   * Owen 5a — one transaction, `SELECT … FOR UPDATE` on `{ id, tenantId }`,
   * access re-asserted on the locked row, `mutate` computes the new
   * `verticalAttributes` from the LOCKED row, save. Concurrent VAC writes on
   * one record therefore serialise, and none can write back a stale copy.
   * `mutate` must not touch another connection (see the class comment).
   */
  private async lockedUpdate<V>(
    tenantId: string,
    entityId: string,
    actor: Actor,
    action: 'read' | 'write',
    mutate: (
      locked: UniversalEntity,
      attrs: Attrs,
    ) => { attrs: Attrs; value: V },
  ): Promise<V & { attrs: Attrs }> {
    return this.entities.manager.transaction(async (em) => {
      const repo = em.getRepository(UniversalEntity);
      const locked = await repo.findOne({
        where: { id: entityId, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('Record not found');
      this.access.assert(locked, actor, action);

      const { attrs, value } = mutate(locked, this.attrsOf(locked));
      locked.verticalAttributes = attrs;
      await repo.save(locked);
      return { ...value, attrs };
    });
  }

  /**
   * Owen 5c — IAM's request → change → outcome pattern
   * (`IamService.auditedChange`), for one record write.
   *
   * 1. `<event>.requested`, strict: if it cannot be written, 503 and the
   *    change is not attempted. States the target in `context.requested`,
   *    never as `beforeState`/`afterState`, so no audit view shows a change
   *    that has not happened.
   * 2. `change()`.
   * 3. On failure, `<event>.not_applied` (best-effort, WARNING) and the
   *    original error rethrown. On success the caller writes the applied row,
   *    with the same `changeId`, after anything else it has to record in it.
   */
  private async auditedWrite<T>(
    req: {
      tenantId: string;
      actor: Actor;
      entity: UniversalEntity;
      event: string;
      requested: Record<string, unknown>;
    },
    change: () => Promise<T>,
  ): Promise<{ result: T; changeId: string }> {
    const changeId = crypto.randomUUID();
    const base = {
      tenantId: req.tenantId,
      userId: req.actor.id,
      userEmail: req.actor.email,
      action: AuditAction.UPDATE,
      entityType: req.entity.type,
      entityId: req.entity.id,
    };

    try {
      await this.audit.logEvent({
        ...base,
        description: `${req.event} requested`,
        context: { event: `${req.event}.requested`, changeId, requested: req.requested },
      });
    } catch (err) {
      this.logger.error(
        `Strict audit write failed (${req.event}.requested on ${req.entity.id}); ` +
          'change refused: ' +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException('Audit log unavailable — change refused');
    }

    try {
      return { result: await change(), changeId };
    } catch (err) {
      const reason =
        err instanceof NotFoundException || err instanceof ConflictException
          ? 'no_row_updated'
          : 'write_failed';
      await this.bestEffort(changeId, () =>
        this.audit.logEvent({
          ...base,
          severity: AuditSeverity.WARNING,
          description: `${req.event} not applied (${reason})`,
          context: {
            event: `${req.event}.not_applied`,
            changeId,
            reason,
            requested: req.requested,
          },
        }),
      );
      throw err;
    }
  }

  /** An outcome audit row: logged and swallowed, never turns a landed write into an error. */
  private async bestEffort(changeId: string, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (err) {
      this.logger.error(
        `Audit outcome row failed (changeId ${changeId}): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /**
   * Owen 5b — the stage path and the steps at or after submission, from the
   * pack's workflows for this entity type. null when the pack binds no stage
   * for the type. A pack that cannot be read, or binds it ambiguously, is
   * also treated as "cannot tell" — this only sets an audit severity, and
   * unknown is recorded as unknown, at WARNING.
   */
  private async stageFactsFor(
    vertical: string | null,
    entityType: string,
  ): Promise<{
    stageAttribute: string;
    submitted: Set<string>;
    known: Set<string>;
  } | null> {
    try {
      const workflows = await this.packs.section<unknown[]>(vertical, 'workflows');
      const binding = stageBindingOf(workflows, entityType);
      return binding
        ? {
            stageAttribute: binding.stageAttribute,
            submitted: new Set(binding.atOrAfterSubmission),
            known: new Set(binding.knownSteps),
          }
        : null;
    } catch (err) {
      this.logger.warn(
        `VAC: stage binding for '${entityType}' could not be read — treating the stage as unknown: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return null;
    }
  }

  // ── card-data guard ──────────────────────────────────────────────────────

  /**
   * Runs the D4 scan on `recordCardAuthority.purpose` /
   * `revokeCardAuthority.reason` — ADR 0026's own two original attachment
   * points (4, 5). **Stores the RAW value under `warn`** (save, flag — never
   * redacted), matching the ADR's attachment-point table. Contrast
   * {@link scanAndRedact}.
   *
   * `mode: 'off'` returns `null` without calling {@link scanForCardData}.
   */
  private async scanCardGuardField(
    tenantId: string,
    vertical: string | null,
    value: string,
  ): Promise<(CardDataScanResult & { mode: CardDataGuardMode }) | null> {
    const { mode } = await this.cardDataGuard.resolve(tenantId, vertical);
    if (mode === 'off') return null;

    const scan = scanForCardData(value);
    // Never the matched text or the redacted string — length only.
    this.logger.debug(
      `card-data-guard scan: hit=${scan.hit} detector=${scan.detectorVersion} length=${value.length}`,
    );
    return { ...scan, mode };
  }

  private auditScanContext(
    scan: CardDataScanResult & { mode: CardDataGuardMode },
  ): CardGuardScanContext {
    return {
      version: scan.detectorVersion,
      ranAt: new Date().toISOString(),
      // A `true` hit under `block` never reaches an audit call; here `hit` is
      // `false` (any mode) or `true` under `warn` only.
      hit: scan.hit,
    };
  }

  /**
   * The self-report `note`, verify `trn` and dismiss-alert `reason`. **Under
   * `warn` the value STORED is the redacted one, everywhere it lands.**
   * `block` throws 422 before anything downstream runs. `off` returns the
   * value unchanged and skips the scanner.
   */
  private async scanAndRedact(
    tenantId: string,
    vertical: string | null,
    value: string,
    onBlockMessage: string,
  ): Promise<{ stored: string; scan: CardGuardScanContext | null }> {
    const { mode } = await this.cardDataGuard.resolve(tenantId, vertical);
    if (mode === 'off') return { stored: value, scan: null };

    const result = scanForCardData(value);
    this.logger.debug(
      `card-data-guard scan: hit=${result.hit} detector=${result.detectorVersion} length=${value.length}`,
    );

    if (result.hit && mode === 'block') {
      throw new UnprocessableEntityException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message: onBlockMessage,
      });
    }

    return {
      stored: result.hit ? result.redacted : value,
      scan: {
        version: result.detectorVersion,
        ranAt: new Date().toISOString(),
        hit: result.hit,
      },
    };
  }
}
