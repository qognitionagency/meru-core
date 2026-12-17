import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { DataSource } from 'typeorm';
import { TenantContext } from '../../core/tenancy/tenant-context';
import { MeruErrorCode } from '../../common/types';
import {
  countryPackEnforcementOn,
  firmCountryPackState,
  verticalPackSummary,
} from '../services/country-pack';

/** Where a guarded CRM route's record type comes from. */
export const COUNTRY_PACK_RECORD_TYPE = 'meru:countryPackRecordType';
export type CountryPackRecordTypeSource = 'body' | 'entityParam';
/**
 * On a CRM write: refuse only for a record type some pack of the vertical
 * binds (`stageAttribute`); `body` reads `body.type` (create), `entityParam`
 * reads the stored record's type (`PATCH /crm/entities/:id`).
 */
export const CountryPackRecordType = (source: CountryPackRecordTypeSource) =>
  SetMetadata(COUNTRY_PACK_RECORD_TYPE, source);

/**
 * ADR 0037 D3. A firm whose country pack is `missing` (no pin and no operator
 * decision, in a vertical that has country packs) may not change records the
 * country pack governs: 409 `MER-TENANT-0016`. Reads are never guarded.
 *
 * Which writes: on the CRM routes, a record type some active pack of the
 * vertical binds (`stageAttribute`). On workflow transitions and payments,
 * which carry no record type, only in a vertical where some active pack binds
 * a stage at all. Both are derived from the packs; core names no vertical.
 * (Today that leaves an unpinned GRC firm alone: no GRC pack binds a stage.)
 *
 * Behind `COUNTRY_PACK_ENFORCEMENT` (`off` | `on`), default off. Off: every
 * request is allowed exactly as before; a would-be refusal is logged with a
 * per-process count, and a read failure is logged, never a 503. On: a read
 * failure is 503 `MER-SRV-0005`, fail closed.
 *
 * Cost (Owen's gate, 2026-12-17): never a pack row. Per write, at most two
 * narrow reads for the firm (none while a `pinned` or `none` state is
 * cached) plus, on `PATCH /crm/entities/:id` for a `missing` firm, the
 * record's type; the per-vertical pack summary is cached. Bounds:
 * `country-pack.ts` (`FIRM_STATE_TTL_MS`, `VERTICAL_SUMMARY_TTL_MS`).
 *
 * Tenant scope: guards run before `TenantBindingInterceptor` binds the
 * connection, so every read runs under `TenantContext.runAsSystem` and names
 * the token's own `tenantId` explicitly (the `ModuleEntitlementGuard`
 * pattern). The tenant id comes from the verified JWT, never the request
 * body or a header.
 */
@Injectable()
export class CountryPackGuard implements CanActivate {
  private readonly logger = new Logger(CountryPackGuard.name);
  private wouldRefuse = 0;

  constructor(
    private readonly reflector: Reflector,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const tenantId: string | undefined = request.user?.tenantId;
    if (!tenantId) return true;
    const enforce = countryPackEnforcementOn();
    const source = this.reflector.get<CountryPackRecordTypeSource | undefined>(
      COUNTRY_PACK_RECORD_TYPE,
      context.getHandler(),
    );

    let refuse: boolean;
    try {
      refuse = await TenantContext.runAsSystem(
        'country-pack guard: read the firm pin',
        () => this.shouldRefuse(tenantId, source, request),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!enforce) {
        this.logger.warn(
          `Could not read the country pack of tenant ${tenantId} (${message}); ` +
            'allowed, COUNTRY_PACK_ENFORCEMENT is off.',
        );
        return true;
      }
      this.logger.error(`Country pack read failed for tenant ${tenantId}: ${message}`);
      throw new ServiceUnavailableException({
        code: MeruErrorCode.PAYMENT_GATE_UNAVAILABLE,
        message:
          "The firm's country pack could not be read, so the change was not made. Try again shortly.",
      });
    }
    if (!refuse) return true;

    if (!enforce) {
      this.wouldRefuse += 1;
      this.logger.warn(
        `COUNTRY_PACK_ENFORCEMENT=on would refuse ${request.method ?? ''} ` +
          `${request.route?.path ?? request.url ?? ''} for tenant ${tenantId}: ` +
          `no country pack (${this.wouldRefuse} would-be refusal(s) in this process).`,
      );
      return true;
    }
    throw new ConflictException({
      code: MeruErrorCode.TENANT_COUNTRY_PACK_REQUIRED,
      message: 'This firm has no country pack. Ask the operator to set one.',
    });
  }

  private async shouldRefuse(
    tenantId: string,
    source: CountryPackRecordTypeSource | undefined,
    request: { body?: Record<string, unknown>; params?: Record<string, string> },
  ): Promise<boolean> {
    const manager = this.dataSource.manager;
    const firm = await firmCountryPackState(manager, tenantId);
    if (!firm || firm.state !== 'missing') return false;
    const { boundTypes } = await verticalPackSummary(manager, firm.vertical);
    if (!source) return boundTypes.size > 0;
    const type = await this.recordType(tenantId, source, request);
    return !!type && boundTypes.has(type);
  }

  private async recordType(
    tenantId: string,
    source: CountryPackRecordTypeSource,
    request: { body?: Record<string, unknown>; params?: Record<string, string> },
  ): Promise<string | null> {
    if (source === 'body') {
      const t = request.body?.type;
      return typeof t === 'string' ? t : null;
    }
    const id = request.params?.id;
    if (!id || !isUUID(id)) return null;
    // Tenant scope: `{ id, tenantId }`, the tenant from the token.
    const rows: Array<{ type: string }> = await this.dataSource.manager.query(
      `/* country-pack:record */
       SELECT e.type FROM universal_entities e WHERE e.id = $1 AND e."tenantId" = $2`,
      [id, tenantId],
    );
    return rows.length ? String(rows[0].type) : null;
  }
}
