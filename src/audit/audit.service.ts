import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between } from 'typeorm';
import {
  AuditLog,
  AuditAction,
  AuditSeverity,
  ComplianceStandard,
} from './entities/audit-log.entity';
import { toCsv } from '../common/csv';
import * as crypto from 'crypto';
import { TenantContext } from '../core/tenancy/tenant-context';

/**
 * The `pg_advisory_xact_lock(bigint)` key for a tenant's audit chain: the
 * first 8 bytes of SHA-256(`audit_chain:` + tenantId), read as a signed 64-bit
 * integer and returned as a decimal string (bound as `$1::bigint`; a JS number
 * cannot hold 64 bits).
 *
 * The `audit_chain:` prefix keeps this key space apart from any other advisory
 * lock a future caller derives from a tenant id. A collision between two
 * tenants' keys only makes their audit writes wait on each other; it cannot
 * link one tenant's row into the other's chain, because the tip read filters
 * on `tenantId`.
 */
export function auditChainLockKey(tenantId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`audit_chain:${tenantId}`)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

export interface LogAuditEventDto {
  tenantId: string;
  userId: string;
  userEmail?: string;
  userRole?: string;
  action: AuditAction;
  entityType: string;
  entityId: string;
  description?: string;
  severity?: AuditSeverity;
  beforeState?: Record<string, any>;
  afterState?: Record<string, any>;
  context?: Record<string, any>;
  complianceStandard?: ComplianceStandard;
  complianceMetadata?: Record<string, any>;
}

export interface AuditQueryDto {
  tenantId: string;
  startDate?: Date;
  endDate?: Date;
  userId?: string;
  action?: AuditAction;
  entityType?: string;
  entityId?: string;
  severity?: AuditSeverity;
  complianceStandard?: ComplianceStandard;
  limit?: number;
  offset?: number;
}

/** Transaction-local bounds on an audit write. See `logEvent`. */
const AUDIT_LOCK_TIMEOUT = '5s';
const AUDIT_STATEMENT_TIMEOUT = '15s';

/**
 * A lock wait or statement that hit its bound is a busy dependency, not a bad
 * request: 503, which strict callers already treat as "refused, retry".
 * 55P03 lock_not_available, 57014 query_canceled. Anything else propagates.
 */
function rethrowAuditTimeout(err: unknown): never {
  const code = (err as { code?: string } | null)?.code;
  if (code === '55P03' || code === '57014') {
    throw new ServiceUnavailableException(
      'Audit log busy — write refused, retry',
    );
  }
  throw err;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    @InjectRepository(AuditLog)
    private auditRepo: Repository<AuditLog>,
  ) {}

  // ==================== WORM LOGGING ====================

  /**
   * Append one row to the tenant's hash chain.
   *
   * **The chain cannot fork (ADR 0023 D15 item 3, Anton AC.C3).** The tip read
   * and the insert run in ONE transaction that first takes
   * `pg_advisory_xact_lock` on a per-tenant key, so two writes in one tenant
   * serialise on the tip. Before this, the tip was a plain `findOne` and the
   * insert a separate `save`: two concurrent writers could both read the same
   * tip, both link to it, and `verifyChain` would then report legitimate data
   * as tampered. The lock is released by Postgres at commit or rollback; there
   * is no unlock call to forget. Writes in different tenants take different
   * keys and do not wait on each other.
   *
   * The timestamp is taken AFTER the lock is held, and forced strictly past the
   * tip's. `verifyChain` walks rows in `timestamp` order, so a writer that
   * stamped itself before waiting on the lock (or a clock behind the tip) would
   * otherwise sort before the row it links to and read as a break.
   *
   * **Tenancy.** Every statement here carries the row's own `tenantId`
   * explicitly — the lock key, the tip read's `where`, the insert — and runs on
   * one connection that `applyRlsToDataSource` bound when the transaction
   * checked it out (`obtainMasterConnection` is the choke point every
   * transaction passes through, so the binding and the lock share a session).
   * Under a request that is the caller's tenant, and FORCE RLS's `WITH CHECK`
   * refuses an insert for any other. Under `runAsSystem` / `runAsGod` (the
   * god-mode entry, jobs) RLS is bypassed and the explicit `tenantId` predicate
   * is what keeps the tip read inside the right chain.
   *
   * Fails closed: if the lock, the read or the insert fails, the transaction
   * rolls back and the error reaches the caller. Strict callers
   * (`IamService.auditStrict`, `runAsGod`) depend on that.
   */
  async logEvent(dto: LogAuditEventDto): Promise<AuditLog> {
    const changes = this.calculateChanges(dto.beforeState, dto.afterState);

    const saved = await this.auditRepo.manager.transaction(async (em) => {
      // Bound the wait (Owen's gate): a stalled lock holder must make audit
      // writes in its tenant fail, not hang. SET LOCAL ends with this
      // transaction, so nothing leaks to the connection's next user.
      // [NEEDS DATA: 5s/15s are proposals, not measured p99s — Anton/Jonas.]
      await em.query(`SET LOCAL lock_timeout = '${AUDIT_LOCK_TIMEOUT}'`);
      await em.query(`SET LOCAL statement_timeout = '${AUDIT_STATEMENT_TIMEOUT}'`);
      await em.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        auditChainLockKey(dto.tenantId),
      ]);

      const repo = em.getRepository(AuditLog);
      const tip = await this.getChainTip(repo, dto.tenantId);
      const now = this.nextTimestamp(tip?.timestamp);

      // Per-event payload checksum (individual row integrity)
      const checksum = this.generateChecksum({
        tenantId: dto.tenantId,
        timestamp: now,
        userId: dto.userId,
        action: dto.action,
        entityId: dto.entityId,
        beforeState: dto.beforeState,
        afterState: dto.afterState,
      });

      // Hash chain: previous chain hash → this log's chain position
      const previousChainHash =
        tip?.chainHash ?? this.genesisHash(dto.tenantId);
      const chainHash = this.computeChainHash(
        previousChainHash,
        dto.tenantId,
        now,
        dto.action,
        dto.entityId,
        dto.userId,
        checksum,
      );

      const auditLog = repo.create({
        tenantId: dto.tenantId,
        vertical: dto.context?.['vertical'],
        environment: dto.context?.['environment'],
        timestamp: now,
        userId: dto.userId,
        userEmail: dto.userEmail,
        userRole: dto.userRole,
        action: dto.action,
        entityType: dto.entityType,
        entityId: dto.entityId,
        description: dto.description,
        severity: dto.severity || AuditSeverity.INFO,
        beforeState: dto.beforeState || null,
        afterState: dto.afterState || null,
        changes,
        context: withImpersonation(dto.context),
        complianceStandard: dto.complianceStandard,
        complianceMetadata: dto.complianceMetadata || {},
        checksum,
        previousChainHash,
        chainHash,
        archived: false,
      });

      return repo.save(auditLog);
    }).catch(rethrowAuditTimeout);

    this.logger.debug(
      `Audit log created: ${saved.id} chain: ${saved.chainHash.slice(0, 8)}…`,
    );

    return saved;
  }

  async logCreate(
    tenantId: string,
    userId: string,
    entityType: string,
    entityId: string,
    afterState: Record<string, any>,
    context?: Record<string, any>,
  ): Promise<AuditLog> {
    return this.logEvent({
      tenantId,
      userId,
      action: AuditAction.CREATE,
      entityType,
      entityId,
      description: `Created ${entityType}`,
      afterState,
      context,
    });
  }

  async logUpdate(
    tenantId: string,
    userId: string,
    entityType: string,
    entityId: string,
    beforeState: Record<string, any>,
    afterState: Record<string, any>,
    context?: Record<string, any>,
  ): Promise<AuditLog> {
    return this.logEvent({
      tenantId,
      userId,
      action: AuditAction.UPDATE,
      entityType,
      entityId,
      description: `Updated ${entityType}`,
      beforeState,
      afterState,
      context,
    });
  }

  async logDelete(
    tenantId: string,
    userId: string,
    entityType: string,
    entityId: string,
    beforeState: Record<string, any>,
    context?: Record<string, any>,
  ): Promise<AuditLog> {
    return this.logEvent({
      tenantId,
      userId,
      action: AuditAction.DELETE,
      entityType,
      entityId,
      description: `Deleted ${entityType}`,
      beforeState,
      context,
    });
  }

  async logWorkflowTransition(
    tenantId: string,
    userId: string,
    workflowInstanceId: string,
    fromState: string,
    toState: string,
    context?: Record<string, any>,
  ): Promise<AuditLog> {
    return this.logEvent({
      tenantId,
      userId,
      action: AuditAction.WORKFLOW_TRANSITION,
      entityType: 'workflow_instance',
      entityId: workflowInstanceId,
      description: `Workflow transitioned from ${fromState} to ${toState}`,
      beforeState: { state: fromState },
      afterState: { state: toState },
      context,
    });
  }

  async logDocumentAccess(
    tenantId: string,
    userId: string,
    documentId: string,
    action: AuditAction.READ | AuditAction.DOWNLOAD | AuditAction.SHARE,
    context?: Record<string, any>,
  ): Promise<AuditLog> {
    return this.logEvent({
      tenantId,
      userId,
      action,
      entityType: 'document',
      entityId: documentId,
      description: `Document ${action}`,
      context,
    });
  }

  // ==================== QUERY & SEARCH ====================

  async queryLogs(
    query: AuditQueryDto,
  ): Promise<{ logs: AuditLog[]; total: number }> {
    const where: any = { tenantId: query.tenantId };

    if (query.startDate && query.endDate) {
      where.timestamp = Between(query.startDate, query.endDate);
    }

    if (query.userId) {
      where.userId = query.userId;
    }

    if (query.action) {
      where.action = query.action;
    }

    if (query.entityType) {
      where.entityType = query.entityType;
    }

    if (query.entityId) {
      where.entityId = query.entityId;
    }

    if (query.severity) {
      where.severity = query.severity;
    }

    if (query.complianceStandard) {
      where.complianceStandard = query.complianceStandard;
    }

    const [logs, total] = await this.auditRepo.findAndCount({
      where,
      order: { timestamp: 'DESC' },
      take: query.limit || 100,
      skip: query.offset || 0,
    });

    return { logs, total };
  }

  async getEntityHistory(
    tenantId: string,
    entityType: string,
    entityId: string,
  ): Promise<AuditLog[]> {
    return this.auditRepo.find({
      where: { tenantId, entityType, entityId },
      order: { timestamp: 'ASC' },
    });
  }

  async getUserActivity(
    tenantId: string,
    userId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<AuditLog[]> {
    return this.auditRepo.find({
      where: {
        tenantId,
        userId,
        timestamp: Between(startDate, endDate),
      },
      order: { timestamp: 'DESC' },
    });
  }

  // ==================== INTEGRITY VERIFICATION ====================

  async verifyLogIntegrity(logId: string): Promise<boolean> {
    const log = await this.auditRepo.findOne({ where: { id: logId } });
    if (!log) throw new NotFoundException('Audit log not found');

    const expectedChecksum = this.generateChecksum({
      tenantId: log.tenantId,
      timestamp: log.timestamp,
      userId: log.userId,
      action: log.action,
      entityId: log.entityId,
      beforeState: log.beforeState,
      afterState: log.afterState,
    });

    return log.checksum === expectedChecksum;
  }

  // Walk the full hash chain for a tenant chronologically.
  // Returns valid=true only if every link is intact (no gaps, no tampered rows).
  async verifyChain(tenantId: string): Promise<{
    status: 'valid' | 'tampered';
    total: number;
    valid: number;
    firstBrokenAt?: string; // id of first log where chain breaks
    details: string;
  }> {
    const logs = await this.auditRepo.find({
      where: { tenantId },
      order: { timestamp: 'ASC', createdAt: 'ASC' },
    });

    if (logs.length === 0) {
      return { status: 'valid', total: 0, valid: 0, details: 'No logs' };
    }

    const genesis = this.genesisHash(tenantId);
    let runningHash = genesis;
    let valid = 0;

    for (const log of logs) {
      const expected = this.computeChainHash(
        runningHash,
        log.tenantId,
        log.timestamp,
        log.action,
        log.entityId,
        log.userId,
        log.checksum,
      );

      if (log.chainHash !== expected || log.previousChainHash !== runningHash) {
        return {
          status: 'tampered',
          total: logs.length,
          valid,
          firstBrokenAt: log.id,
          details: `Chain breaks at log ${log.id} (timestamp ${log.timestamp.toISOString()})`,
        };
      }

      runningHash = log.chainHash;
      valid++;
    }

    return {
      status: 'valid',
      total: logs.length,
      valid,
      details: `Chain intact (${valid} logs verified)`,
    };
  }

  async verifyTenantLogs(tenantId: string): Promise<{
    total: number;
    valid: number;
    invalid: number;
    invalidLogIds: string[];
  }> {
    const logs = await this.auditRepo.find({ where: { tenantId } });

    let valid = 0;
    let invalid = 0;
    const invalidLogIds: string[] = [];

    for (const log of logs) {
      const isValid = await this.verifyLogIntegrity(log.id);
      if (isValid) valid++;
      else {
        invalid++;
        invalidLogIds.push(log.id);
      }
    }

    return { total: logs.length, valid, invalid, invalidLogIds };
  }

  // ==================== EXPORT ====================

  async exportLogs(
    tenantId: string,
    startDate: Date,
    endDate: Date,
    format: 'json' | 'csv' | 'xml',
  ): Promise<{ data: string; filename: string }> {
    const { logs } = await this.queryLogs({
      tenantId,
      startDate,
      endDate,
      limit: 10000,
    });

    let data: string;
    let filename: string;
    const timestamp = new Date().toISOString().split('T')[0];

    switch (format) {
      case 'json':
        data = JSON.stringify(logs, null, 2);
        filename = `audit_logs_${tenantId}_${timestamp}.json`;
        break;
      case 'csv':
        data = this.convertToCSV(logs);
        filename = `audit_logs_${tenantId}_${timestamp}.csv`;
        break;
      case 'xml':
        data = this.convertToXML(logs);
        filename = `audit_logs_${tenantId}_${timestamp}.xml`;
        break;
      default:
        throw new Error('Unsupported export format');
    }

    return { data, filename };
  }

  // ==================== RETENTION & ARCHIVAL ====================
  //
  // Retention lives in `RetentionService.sweep()`, and only there.
  //
  // What stood here was `archiveOldLogs()`, an `@Cron(EVERY_DAY_AT_2AM)` that
  // hardcoded `retentionDays = 365` and queried `audit_logs` with **no
  // `tenantId` filter at all**. Both of its possible fates were findings:
  //
  //  · On Vercel it was inert. `@nestjs/schedule` is gated off under the
  //    serverless entrypoint (CLAUDE.md §10), and the sweep ran outside any
  //    request, so the connection carried no `app.current_tenant_id` and FORCE
  //    RLS matched nothing. A retention policy that silently archives zero
  //    rows is not a retention policy.
  //  · On any long-running deployment — this repo ships `Dockerfile`,
  //    `fly.toml`, `render.yaml` and `k8s/`, and `ScheduleModule.forRoot()` is
  //    registered in `app.module.ts` — it fired unbound and applied one year
  //    to every tenant, including packs declaring seven (`retentionYears: 7`,
  //    `dataRetentionDays: 2555`). Archiving a bank's audit trail six years
  //    early, from a constant nobody configured, is the more expensive of the
  //    two.
  //
  // `RetentionService` answers the same question correctly: per tenant, from
  // the vertical pack's `compliance.retentionYears`, wrapped in
  // `TenantContext.runAsSystem`, dispatched from `/jobs/tick?scope=daily`, and
  // it refuses to guess when the pack declares nothing rather than defaulting.
  // Two schedulers with two different retention periods on one table is worse
  // than either alone, so this one is gone rather than corrected.

  // ==================== COMPLIANCE ====================

  async getComplianceReport(
    tenantId: string,
    standard: ComplianceStandard,
    startDate: Date,
    endDate: Date,
  ): Promise<any> {
    const logs = await this.auditRepo.find({
      where: {
        tenantId,
        complianceStandard: standard,
        timestamp: Between(startDate, endDate),
      },
    });

    // Group by action
    const byAction = logs.reduce((acc, log) => {
      acc[log.action] = (acc[log.action] || 0) + 1;
      return acc;
    }, {});

    // Group by severity
    const bySeverity = logs.reduce((acc, log) => {
      acc[log.severity] = (acc[log.severity] || 0) + 1;
      return acc;
    }, {});

    // Data access statistics
    const dataAccess = logs.filter(
      (log) =>
        log.action === AuditAction.READ || log.action === AuditAction.DOWNLOAD,
    );

    return {
      standard,
      period: { start: startDate, end: endDate },
      totalEvents: logs.length,
      byAction,
      bySeverity,
      dataAccess: {
        count: dataAccess.length,
        uniqueUsers: [...new Set(dataAccess.map((l) => l.userId))].length,
        uniqueEntities: [...new Set(dataAccess.map((l) => l.entityId))].length,
      },
      integrityStatus: await this.verifyTenantLogs(tenantId),
    };
  }

  // ==================== PRIVATE HELPERS ====================

  private calculateChanges(
    before: Record<string, any> | null | undefined,
    after: Record<string, any> | null | undefined,
  ): Array<{ field: string; oldValue: any; newValue: any }> {
    const changes: Array<{ field: string; oldValue: any; newValue: any }> = [];

    if (!before || !after) {
      return changes;
    }

    const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);

    for (const key of allKeys) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
        changes.push({
          field: key,
          oldValue: before[key],
          newValue: after[key],
        });
      }
    }

    return changes;
  }

  // The last row in the tenant's chain, or null if the tenant has none yet
  // (the caller then links to the genesis hash). Must be called on the
  // transaction's repository, with the chain lock already held.
  private getChainTip(
    repo: Repository<AuditLog>,
    tenantId: string,
  ): Promise<Pick<AuditLog, 'chainHash' | 'timestamp'> | null> {
    return repo.findOne({
      where: { tenantId },
      order: { timestamp: 'DESC', createdAt: 'DESC' },
      select: ['chainHash', 'timestamp'],
    });
  }

  // Now, or 1 ms past the tip if the tip is not already behind us — so a new
  // row always sorts after the row it links to.
  private nextTimestamp(tipTimestamp?: Date | null): Date {
    const now = new Date();
    if (tipTimestamp && now.getTime() <= tipTimestamp.getTime()) {
      return new Date(tipTimestamp.getTime() + 1);
    }
    return now;
  }

  // Deterministic genesis anchor per tenant — not stored, re-derivable.
  private genesisHash(tenantId: string): string {
    return crypto
      .createHash('sha256')
      .update(`GENESIS:meru:${tenantId}`)
      .digest('hex');
  }

  private computeChainHash(
    previousChainHash: string,
    tenantId: string,
    timestamp: Date,
    action: string,
    entityId: string,
    userId: string,
    checksum: string,
  ): string {
    const payload = [
      previousChainHash,
      tenantId,
      timestamp.toISOString(),
      action,
      entityId,
      userId,
      checksum,
    ].join(':');
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  private generateChecksum(data: unknown): string {
    const str = JSON.stringify(data);
    return crypto.createHash('sha256').update(str).digest('hex');
  }

  private convertToCSV(logs: AuditLog[]): string {
    if (logs.length === 0) return '';

    // The four context columns are appended, never interleaved: a spreadsheet
    // someone already reconciles against keeps its columns where they were.
    const headers = [
      'timestamp',
      'userId',
      'action',
      'entityType',
      'entityId',
      'severity',
      'description',
      ...EXPORTED_CONTEXT_FIELDS,
    ];
    const rows = logs.map((log) => [
      log.timestamp,
      log.userId,
      log.action,
      log.entityType,
      log.entityId,
      log.severity,
      log.description || '',
      ...EXPORTED_CONTEXT_FIELDS.map((f) => contextField(log, f)),
    ]);

    // `r.join(',')` was wrong for any description containing a comma, a quote or
    // a newline: the row silently gained a column and every field after it
    // shifted. In an export someone reconciles against, a shifted column is
    // worse than a failed export because nothing announces it.
    return toCsv(headers, rows);
  }

  // Every value is escaped. `reason` and `description`-like context are free
  // text, and an unescaped `</reason><impersonatedBy>…` would forge an element
  // in a file whose whole purpose is to be believed.
  private convertToXML(logs: AuditLog[]): string {
    const entries = logs
      .map((log) => {
        const contextElements = EXPORTED_CONTEXT_FIELDS.map(
          (f) => `      <${f}>${xmlEscape(contextField(log, f))}</${f}>`,
        ).join('\n');
        return `
    <entry>
      <timestamp>${xmlEscape(log.timestamp.toISOString())}</timestamp>
      <userId>${xmlEscape(log.userId)}</userId>
      <action>${xmlEscape(log.action)}</action>
      <entityType>${xmlEscape(log.entityType)}</entityType>
      <entityId>${xmlEscape(log.entityId)}</entityId>
      <severity>${xmlEscape(log.severity)}</severity>
${contextElements}
    </entry>
    `;
      })
      .join('');

    return `<?xml version="1.0" encoding="UTF-8"?>
<auditLog>
  ${entries}
</auditLog>`;
  }
}

/**
 * The `context` keys an export must carry (ADR 0023 D13, D15): `changeId`
 * ties a request row to its outcome, `event` names the phase, `reason` says
 * why a change did not take effect, `impersonatedBy` names the operator behind
 * an impersonated action. Without them an exported strict-change trail cannot
 * say whether a change happened or who made it. JSON exports carry the whole
 * row and need no list.
 */
const EXPORTED_CONTEXT_FIELDS = [
  'changeId',
  'event',
  'reason',
  'impersonatedBy',
] as const;

/** A context value as export text: '' when absent, JSON when structured. */
function contextField(
  log: AuditLog,
  field: (typeof EXPORTED_CONTEXT_FIELDS)[number],
): string {
  const value = (log.context as Record<string, unknown> | null)?.[field];
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function xmlEscape(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Every row written during an impersonated request names the operator behind
 * it (Anton, staging review 2026-12-17). Only the IAM rows used to; a CRM
 * export or a record edit under impersonation was recorded as the account
 * holder alone. Read from the request's ALS store, set from the signed token;
 * a caller that already wrote `impersonatedBy` keeps its own value. Outside
 * the checksum and the chain hash (neither covers `context`), so chain
 * verification is unaffected.
 */
function withImpersonation(
  context: Record<string, any> | undefined,
): Record<string, any> {
  const base = context || {};
  const imp = TenantContext.get()?.impersonatedBy;
  if (!imp || base.impersonatedBy !== undefined) return base;
  return { ...base, impersonatedBy: { ...imp } };
}
