import { Column, Entity, PrimaryColumn } from 'typeorm';

export interface OnboardingSkip {
  reason: string;
  /** User id. */
  by: string;
  /** ISO time. */
  at: string;
}

/**
 * ADR 0035 D3: the facts about a firm's setup that its data cannot show. One
 * row per firm. Every other step's status is derived from the step's own
 * tables on each read (`OnboardingService.statusFor`), never stored here.
 *
 * Tenancy: ENABLE + FORCE row-level security, policy `tenant_isolation`
 * (USING and WITH CHECK on `"tenantId"`), migration 1757800000000.
 */
@Entity('tenant_onboarding')
export class TenantOnboarding {
  @PrimaryColumn({ type: 'uuid' })
  tenantId: string;

  /** Rises when a later release adds a required step (D3). */
  @Column({ type: 'integer', default: 1 })
  contractVersion: number;

  /** Keyed by step key. */
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  skips: Record<string, OnboardingSkip>;

  /** S6 (D9): the only fact the modules step stores. */
  @Column({ type: 'timestamptz', nullable: true })
  modulesConfirmedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  modulesConfirmedBy: string | null;

  /** S2 (D5). Written by the hosting acknowledgement route, not built yet. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  hostingAcknowledgements: Array<Record<string, unknown>>;

  /** Set by `POST /tenant/onboarding/complete` only. Never invented: a legacy completion has no date. */
  @Column({ type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  /** Null on a row M6 backfilled from the legacy flag: nobody is recorded as completing it. */
  @Column({ type: 'uuid', nullable: true })
  completedBy: string | null;

  /**
   * M6 found `settings.branding.onboardingComplete = true`: complete, date not
   * recorded (`completedAt` stays null rather than holding the migration
   * time). See `isOnboardingComplete`.
   */
  @Column({ type: 'boolean', default: false })
  completedViaLegacyFlag: boolean;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
