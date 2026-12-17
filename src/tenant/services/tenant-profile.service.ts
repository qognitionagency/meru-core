import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { TenantProfile, type TenantAddress, type TenantRegistration } from '../entities/tenant-profile.entity';
import { VerticalPackService } from './vertical-pack.service';
import { AuditService } from '../../audit/audit.service';
import { AuditAction, AuditSeverity } from '../../audit/entities/audit-log.entity';
import { MeruErrorCode } from '../../common/types';
import type { Actor } from '../../common/access';
import type { UpdateTenantProfileDto } from '../dto/tenant-profile.dto';
import {
  REGISTRATION_FORMATS,
  isKnownRegistrationScheme,
  type RegistrationScheme,
} from './registration-formats';
import { rowsOf } from '../onboarding/onboarding-policy';
import { FIRM_SETUP_SECTION } from './config-pack-loader.service';

/** `GET /tenant/profile` and the body `PUT /tenant/profile` answers with (ADR 0035 D4). */
export interface TenantProfileView {
  legalName: string | null;
  tradingName: string | null;
  registrations: TenantRegistration[];
  address: TenantAddress | null;
  contactEmail: string | null;
  contactPhone: string | null;
  website: string | null;
  /** The profile's own, else the legacy `settings.branding.timezone`, else null. */
  timezone: string | null;
  /** null = not recorded. */
  gstRegistered: boolean | null;
  /** 0 while no profile row exists: the first PUT sends 0. */
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  /** What the firm's pack asks for (`firmSetup.registrationSchemes`); [] when it asks for none. */
  registrationSchemes: RegistrationScheme[];
  /** Setup step 1 is `saved` exactly when this is true (D2). */
  complete: boolean;
  /** What is still needed for `complete`: `legalName`, `address`, `contactEmail`, `registration:<scheme>`. */
  missing: string[];
}

/** The profile columns the "saved" rule reads. */
export type ProfileFacts = Partial<Pick<TenantProfile, 'legalName' | 'address' | 'contactEmail' | 'registrations'>>;

/**
 * ADR 0035 D2 S1: a profile is `saved` when it has a legal name, an address
 * (a first line and a country), a contact email, and every registration the
 * pack marks required. One rule, read by this service and by the profile
 * step reader, so the screen and the wizard status cannot disagree.
 */
export function profileMissing(p: ProfileFacts | null | undefined, schemes: RegistrationScheme[]): string[] {
  const missing: string[] = [];
  if (!p?.legalName || !p.legalName.trim()) missing.push('legalName');
  const a = p?.address;
  const hasLine = Array.isArray(a?.lines) && a!.lines.some((l) => typeof l === 'string' && l.trim() !== '');
  if (!a || !hasLine || !a.country) missing.push('address');
  if (!p?.contactEmail) missing.push('contactEmail');
  const regs = Array.isArray(p?.registrations) ? p!.registrations : [];
  for (const s of schemes) {
    if (s.required && !regs.some((r) => r?.scheme === s.scheme && typeof r.value === 'string' && r.value !== '')) {
      missing.push(`registration:${s.scheme}`);
    }
  }
  return missing;
}

/** The pack's schemes for a vertical, filtered to codes core can check (the loader already refuses others). */
export async function registrationSchemesFor(
  packs: Pick<VerticalPackService, 'section'>,
  vertical: string | null,
): Promise<RegistrationScheme[]> {
  const firmSetup = await packs.section<{ registrationSchemes?: RegistrationScheme[] }>(vertical, FIRM_SETUP_SECTION);
  const list = Array.isArray(firmSetup?.registrationSchemes) ? firmSetup!.registrationSchemes : [];
  return list
    .filter((s) => s && isKnownRegistrationScheme(s.scheme))
    .map((s) => ({ scheme: s.scheme, label: s.label, required: s.required === true }));
}

interface LoadedProfile {
  vertical: string | null;
  hasProfile: boolean;
  row: Partial<TenantProfile>;
  brandingTimezone: string | null;
  schemes: RegistrationScheme[];
}

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

/**
 * ADR 0035 D4: setup step 1, the firm profile.
 *
 * Tenant scope, every query: `"tenantId"` (or `tenants."id"`) = $1, where $1
 * is the caller's tenant from the verified JWT (never the request body or
 * path), on the request's RLS-bound connection, where `tenant_isolation`
 * (USING and WITH CHECK) admits only that tenant's rows. Writes are
 * `firm_admin` only (the controller).
 */
@Injectable()
export class TenantProfileService {
  private readonly logger = new Logger(TenantProfileService.name);

  constructor(
    @InjectRepository(TenantProfile)
    private readonly repo: Repository<TenantProfile>,
    private readonly packs: VerticalPackService,
    private readonly audit: AuditService,
  ) {}

  async get(tenantId: string): Promise<TenantProfileView> {
    return this.view(await this.load(tenantId));
  }

  async put(tenantId: string, dto: UpdateTenantProfileDto, actor: Actor): Promise<TenantProfileView> {
    const current = await this.load(tenantId);
    const registrations = this.checkRegistrations(dto.registrations ?? [], current.schemes);

    const next = {
      legalName: dto.legalName.trim(),
      tradingName: dto.tradingName?.trim() || null,
      registrations,
      address: dto.address
        ? {
            lines: dto.address.lines.map((l) => l.trim()).filter(Boolean),
            locality: dto.address.locality?.trim() || null,
            region: dto.address.region?.trim() || null,
            postcode: dto.address.postcode?.trim() || null,
            country: dto.address.country.toUpperCase(),
          }
        : null,
      contactEmail: dto.contactEmail?.trim() || null,
      contactPhone: dto.contactPhone ?? null,
      website: dto.website ?? null,
      timezone: dto.timezone ?? null,
      // PUT replaces: left out is "not recorded", never "no".
      gstRegistered: typeof dto.gstRegistered === 'boolean' ? dto.gstRegistered : null,
    };

    const currentVersion = current.hasProfile ? Number(current.row.version ?? 1) : 0;
    if (dto.version !== currentVersion) throw this.stale(currentVersion);

    const changeId = randomUUID();
    const base = {
      tenantId,
      userId: actor.id,
      userEmail: actor.email,
      action: AuditAction.UPDATE,
      entityType: 'tenant_profile',
      entityId: tenantId,
    };
    try {
      await this.audit.logEvent({
        ...base,
        description: 'Firm profile update requested',
        context: { event: 'tenant.profile.update.requested', changeId, requested: next },
      });
    } catch (err) {
      this.logger.error(
        `Strict audit write failed (tenant.profile.update.requested, tenant ${tenantId}); change refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException('Audit log unavailable — change refused');
    }

    try {
      const params = [
        next.legalName,
        next.tradingName,
        JSON.stringify(next.registrations),
        next.address ? JSON.stringify(next.address) : null,
        next.contactEmail,
        next.contactPhone,
        next.website,
        next.timezone,
        next.gstRegistered,
        actor.id,
      ];
      const written = current.hasProfile
        ? rowsOf(
            await this.repo.query(
              `/* tenant_profile:update */
               UPDATE "tenant_profiles"
                  SET "legalName" = $3, "tradingName" = $4, "registrations" = $5::jsonb,
                      "address" = $6::jsonb, "contactEmail" = $7, "contactPhone" = $8,
                      "website" = $9, "timezone" = $10, "gstRegistered" = $11,
                      "version" = "version" + 1, "updatedAt" = now(), "updatedBy" = $12
                WHERE "tenantId" = $1 AND "version" = $2
            RETURNING "version"`,
              [tenantId, dto.version, ...params],
            ),
          )
        : rowsOf(
            await this.repo.query(
              `/* tenant_profile:insert */
               INSERT INTO "tenant_profiles"
                 ("tenantId", "legalName", "tradingName", "registrations", "address", "contactEmail",
                  "contactPhone", "website", "timezone", "gstRegistered", "version", "updatedAt", "updatedBy")
               VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, 1, now(), $11)
               ON CONFLICT ("tenantId") DO NOTHING
               RETURNING "version"`,
              [tenantId, ...params],
            ),
          );
      if (written.length === 0) throw this.stale(null);
    } catch (err) {
      await this.bestEffort(changeId, {
        ...base,
        severity: AuditSeverity.WARNING,
        description: 'Firm profile update not applied',
        context: {
          event: 'tenant.profile.update.not_applied',
          changeId,
          reason: err instanceof ConflictException ? 'version_conflict' : 'write_failed',
        },
      });
      throw err;
    }

    await this.bestEffort(changeId, {
      ...base,
      description: 'Firm profile updated',
      beforeState: current.hasProfile ? this.auditable(current.row) : {},
      afterState: next,
      context: { event: 'tenant.profile.updated', changeId },
    });

    return this.get(tenantId);
  }

  /** One statement: the tenant's vertical and legacy timezone, and its profile row if any. */
  private async load(tenantId: string): Promise<LoadedProfile> {
    const [r] = rowsOf<Record<string, any>>(
      await this.repo.query(
        `/* tenant_profile:read */
         SELECT t."vertical" AS "vertical",
                t."settings" -> 'branding' ->> 'timezone' AS "brandingTimezone",
                (p."tenantId" IS NOT NULL) AS "hasProfile",
                p."legalName", p."tradingName", p."registrations", p."address", p."contactEmail",
                p."contactPhone", p."website", p."timezone", p."gstRegistered", p."version",
                p."updatedAt", p."updatedBy"
           FROM "tenants" t
           LEFT JOIN "tenant_profiles" p ON p."tenantId" = t."id"
          WHERE t."id" = $1`,
        [tenantId],
      ),
    );
    if (!r) throw new NotFoundException('Tenant not found');
    const vertical = (r.vertical as string | null) ?? null;
    return {
      vertical,
      hasProfile: r.hasProfile === true,
      row: r as Partial<TenantProfile>,
      brandingTimezone: (r.brandingTimezone as string | null) ?? null,
      schemes: await registrationSchemesFor(this.packs, vertical),
    };
  }

  private view(l: LoadedProfile): TenantProfileView {
    const p = l.hasProfile ? l.row : {};
    const missing = profileMissing(p, l.schemes);
    return {
      legalName: p.legalName ?? null,
      tradingName: p.tradingName ?? null,
      registrations: Array.isArray(p.registrations) ? p.registrations : [],
      address: p.address ?? null,
      contactEmail: p.contactEmail ?? null,
      contactPhone: p.contactPhone ?? null,
      website: p.website ?? null,
      timezone: p.timezone ?? l.brandingTimezone ?? null,
      gstRegistered: typeof p.gstRegistered === 'boolean' ? p.gstRegistered : null,
      version: l.hasProfile ? Number(p.version ?? 1) : 0,
      updatedAt: iso(p.updatedAt),
      updatedBy: p.updatedBy ?? null,
      registrationSchemes: l.schemes,
      complete: missing.length === 0,
      missing,
    };
  }

  /** Each scheme offered by the pack, at most once, and well formed for its format. Stored normalised. */
  private checkRegistrations(input: Array<{ scheme: string; value: string }>, schemes: RegistrationScheme[]): TenantRegistration[] {
    const seen = new Set<string>();
    return input.map((r, i) => {
      const offered = schemes.find((s) => s.scheme === r.scheme);
      if (!offered) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_ERROR,
          message: `registrations[${i}].scheme is not one this firm is asked for. GET /tenant/profile lists registrationSchemes.`,
          details: { field: `registrations[${i}].scheme`, scheme: r.scheme },
        });
      }
      if (seen.has(r.scheme)) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_DUPLICATE,
          message: `registrations names ${offered.label} more than once.`,
          details: { field: `registrations[${i}].scheme`, scheme: r.scheme },
        });
      }
      seen.add(r.scheme);
      const format = REGISTRATION_FORMATS[r.scheme];
      const value = format.normalise(r.value);
      if (!format.isValid(value)) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_INVALID_FORMAT,
          message: `registrations[${i}].value is not a valid ${offered.label}.`,
          details: { field: `registrations[${i}].value`, scheme: r.scheme },
        });
      }
      return { scheme: r.scheme, value };
    });
  }

  private stale(currentVersion: number | null): ConflictException {
    return new ConflictException({
      code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
      message: 'The firm profile was changed since it was read. Reload it and apply the change again.',
      details: currentVersion === null ? {} : { currentVersion },
    });
  }

  private auditable(row: Partial<TenantProfile>): Record<string, unknown> {
    return {
      legalName: row.legalName ?? null,
      tradingName: row.tradingName ?? null,
      registrations: row.registrations ?? [],
      address: row.address ?? null,
      contactEmail: row.contactEmail ?? null,
      contactPhone: row.contactPhone ?? null,
      website: row.website ?? null,
      timezone: row.timezone ?? null,
      gstRegistered: typeof row.gstRegistered === 'boolean' ? row.gstRegistered : null,
    };
  }

  /** An outcome audit row: logged and swallowed, never turns a landed write into an error. */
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
