import { Column, Entity, PrimaryColumn } from 'typeorm';

export interface TenantRegistration {
  /** A format code core knows (`registration-formats.ts`), offered by the pack. */
  scheme: string;
  /** Normalised (`RegistrationFormat.normalise`). */
  value: string;
}

export interface TenantAddress {
  lines: string[];
  locality?: string | null;
  region?: string | null;
  postcode?: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string;
}

/**
 * ADR 0035 D4: the firm's profile, setup step 1. One row per firm, keyed by
 * `"tenantId"`. No vertical vocabulary: business registrations are stored by
 * scheme code, and which schemes a firm is asked for comes from the pack.
 *
 * `tenants.name` stays the display name; `legalName` is what documents print
 * as the supplier. `legalName` is nullable in the table only because M6 copies
 * a legacy timezone into a row before anyone has entered a name; the route
 * refuses a write without one.
 *
 * Tenancy: ENABLE + FORCE row-level security, policy `tenant_isolation`
 * (USING and WITH CHECK on `"tenantId"`), migration 1757800000000.
 */
@Entity('tenant_profiles')
export class TenantProfile {
  @PrimaryColumn({ type: 'uuid' })
  tenantId: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  legalName: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  tradingName: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  registrations: TenantRegistration[];

  @Column({ type: 'jsonb', nullable: true })
  address: TenantAddress | null;

  /** Also the Reply-To of client mail (ADR 0028 D12.7), once that ships. */
  @Column({ type: 'varchar', length: 320, nullable: true })
  contactEmail: string | null;

  /** E.164. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  contactPhone: string | null;

  /** https only. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  website: string | null;

  /** IANA zone. `settings.branding.timezone` is still read as the fallback. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  timezone: string | null;

  /**
   * ADR 0035 D4 (A1). `null` is "not recorded", never "no". No default: a
   * firm that has not answered must not read as having answered.
   */
  @Column({ type: 'boolean', nullable: true })
  gstRegistered: boolean | null;

  /** Optimistic concurrency (D3): a write names the version it read. */
  @Column({ type: 'integer', default: 1 })
  version: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;

  @Column({ type: 'uuid', nullable: true })
  updatedBy: string | null;
}
