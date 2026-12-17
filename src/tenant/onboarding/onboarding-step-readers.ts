import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { VerticalPackService } from '../services/vertical-pack.service';
import { profileMissing, registrationSchemesFor } from '../services/tenant-profile.service';
import { PlatformRole } from '../../iam/enums/platform-role.enum';
import {
  HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION,
  isOnboardingComplete,
  rowsOf,
  type OnboardingStepKey,
  type OnboardingStepReader,
  type StepFacts,
} from './onboarding-policy';

/**
 * ADR 0035 D3 (A1): one reader per step key. Each runs ONE query on the
 * manager it is handed (the request's RLS-bound connection, binding row 9),
 * and derives `saved` from the step's own data, never from a flag the
 * browser sent.
 *
 * Tenant scope, every reader: `"tenantId" = $1` (`tenants."id" = $1` for the
 * tenant row), $1 being the caller's tenant from the verified JWT, AND RLS
 * `tenant_isolation` on the bound connection. Both, deliberately.
 */

const NOT_SAVED: StepFacts = { saved: false, savedAt: null, savedBy: null, blockedReason: null };

/** One "newest row" read: `at`/`by` columns, saved when `at` is set. */
async function newest(manager: EntityManager, sql: string, tenantId: string): Promise<StepFacts> {
  const [r] = rowsOf<{ at: Date | null; by: string | null }>(await manager.query(sql, [tenantId]));
  if (!r?.at) return NOT_SAVED;
  return { saved: true, savedAt: r.at, savedBy: r.by ?? null, blockedReason: null };
}

/** S1 (D4): legal name, address, contact email and every registration the pack marks required. */
@Injectable()
export class ProfileStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'profile';
  readonly required = true;
  readonly skippable = false;

  constructor(private readonly packs: VerticalPackService) {}

  async read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    const [r] = rowsOf<Record<string, any>>(
      await manager.query(
        `/* onboarding:profile */
         SELECT t."vertical" AS "vertical", (p."tenantId" IS NOT NULL) AS "hasProfile",
                p."legalName", p."address", p."contactEmail", p."registrations",
                p."updatedAt", p."updatedBy"
           FROM "tenants" t
           LEFT JOIN "tenant_profiles" p ON p."tenantId" = t."id"
          WHERE t."id" = $1`,
        [tenantId],
      ),
    );
    if (!r?.hasProfile) return NOT_SAVED;
    const schemes = await registrationSchemesFor(this.packs, r.vertical ?? null);
    if (profileMissing(r, schemes).length) return NOT_SAVED;
    return { saved: true, savedAt: r.updatedAt ?? null, savedBy: r.updatedBy ?? null, blockedReason: null };
  }
}

/**
 * S2 (D5). `GET /tenant/hosting` (ADR 0029) is not built, so no disclosure is
 * served and there is nothing to acknowledge: `blocked`, without a query.
 * When ADR 0029 ships this reads `HostingAcknowledgementService
 * .isCurrentAcknowledged` and the matching `hostingAcknowledgements` entry.
 * Never skippable; required only if the operator decides so (Q8).
 */
@Injectable()
export class HostingStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'hosting';
  readonly required = HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION;
  readonly skippable = false;

  async read(_tenantId: string, _manager: EntityManager): Promise<StepFacts> {
    return { ...NOT_SAVED, blockedReason: 'hosting_disclosure_incomplete' };
  }
}

/**
 * S3 (D6): a user of the firm beyond the first admin (invited or active), or
 * the first admin's own practitioner credential. `savedAt` is the newest
 * such user's creation; `savedBy` is null (there is no inviter column).
 */
@Injectable()
export class TeamStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'team';
  readonly required = false;
  readonly skippable = true;

  async read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    const [r] = rowsOf<{ newestInvitee: Date | null; adminCredential: boolean | null }>(
      await manager.query(
        `/* onboarding:team */
         WITH firm AS (
           SELECT "id", "createdAt", "roles", "practitionerCredential"
             FROM "users"
            WHERE "tenantId" = $1 AND "deletedAt" IS NULL
         ), first_admin AS (
           SELECT "id", "practitionerCredential"
             FROM firm
            WHERE (',' || coalesce("roles", '') || ',') LIKE ('%,' || $2 || ',%')
            ORDER BY "createdAt" ASC, "id" ASC
            LIMIT 1
         )
         SELECT (SELECT max(f."createdAt") FROM firm f WHERE f."id" NOT IN (SELECT "id" FROM first_admin)) AS "newestInvitee",
                coalesce((SELECT "practitionerCredential" IS NOT NULL FROM first_admin), false) AS "adminCredential"`,
        [tenantId, PlatformRole.FIRM_ADMIN],
      ),
    );
    if (r?.newestInvitee) return { saved: true, savedAt: r.newestInvitee, savedBy: null, blockedReason: null };
    if (r?.adminCredential === true) return { saved: true, savedAt: null, savedBy: null, blockedReason: null };
    return NOT_SAVED;
  }
}

/**
 * S4 (D7), before ADR 0028 A2: any brand field in `tenants.settings.branding`
 * (today's `PUT /tenant/branding`). That source has no time or author, so
 * both are null. `unavailable` is not assessed here (the logo upload is the
 * brand slice's), so it is left absent and rendered `null`.
 */
@Injectable()
export class BrandStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'brand';
  readonly required = false;
  readonly skippable = true;

  async read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    const [r] = rowsOf<{ branding: Record<string, any> | null }>(
      await manager.query(
        `/* onboarding:brand */ SELECT "settings" -> 'branding' AS "branding" FROM "tenants" WHERE "id" = $1`,
        [tenantId],
      ),
    );
    const b = r?.branding ?? {};
    const set = (v: unknown) => typeof v === 'string' && v.trim() !== '';
    const any = set(b.logo) || set(b.faviconUrl) || set(b.displayName) || set(b.colors?.primary) || set(b.colors?.secondary);
    return any ? { saved: true, savedAt: null, savedBy: null, blockedReason: null } : NOT_SAVED;
  }
}

/** S5 (D8): an `active` bank account. No route writes one yet, so this reads not saved for every firm, truthfully. */
@Injectable()
export class BankingStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'banking';
  readonly required = false;
  readonly skippable = true;

  read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    return newest(
      manager,
      `/* onboarding:banking */
       SELECT "activatedAt" AS "at", "createdBy" AS "by"
         FROM "tenant_bank_accounts"
        WHERE "tenantId" = $1 AND "status" = 'active'
        ORDER BY "activatedAt" DESC NULLS LAST
        LIMIT 1`,
      tenantId,
    );
  }
}

/** S6 (D9): `tenant_onboarding.modulesConfirmedAt`. */
@Injectable()
export class ModulesStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'modules';
  readonly required = true;
  readonly skippable = false;

  read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    return newest(
      manager,
      `/* onboarding:modules */
       SELECT "modulesConfirmedAt" AS "at", "modulesConfirmedBy" AS "by"
         FROM "tenant_onboarding" WHERE "tenantId" = $1`,
      tenantId,
    );
  }
}

/** S7 (D10): the newest committed import run. Nothing writes runs yet. */
@Injectable()
export class ImportStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'import';
  readonly required = false;
  readonly skippable = true;

  read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    return newest(
      manager,
      `/* onboarding:import */
       SELECT "committedAt" AS "at", "createdBy" AS "by"
         FROM "import_runs"
        WHERE "tenantId" = $1 AND "status" IN ('committed', 'committed_with_errors')
        ORDER BY "committedAt" DESC NULLS LAST
        LIMIT 1`,
      tenantId,
    );
  }
}

/** S8 (D11): an active website intake key. */
@Injectable()
export class CaptureStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'capture';
  readonly required = false;
  readonly skippable = true;

  read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    return newest(
      manager,
      `/* onboarding:capture */
       SELECT "createdAt" AS "at", "createdBy" AS "by"
         FROM "lead_intake_keys"
        WHERE "tenantId" = $1 AND "active" = true
        ORDER BY "createdAt" DESC
        LIMIT 1`,
      tenantId,
    );
  }
}

/**
 * S9 (D12), by `isOnboardingComplete`: `completedAt`, M6's
 * `completedViaLegacyFlag`, or the live legacy `onboardingComplete` flag (the
 * old wizard still writes it). A legacy completion is `saved` with
 * `savedAt`/`savedBy` null: complete, date not recorded.
 */
@Injectable()
export class FinishStepReader implements OnboardingStepReader {
  readonly key: OnboardingStepKey = 'finish';
  readonly required = false;
  readonly skippable = false;

  async read(tenantId: string, manager: EntityManager): Promise<StepFacts> {
    const [r] = rowsOf<{ at: Date | null; by: string | null; viaLegacyMarker: boolean | null; legacyFlag: boolean | null }>(
      await manager.query(
        `/* onboarding:finish */
         SELECT o."completedAt" AS "at", o."completedBy" AS "by",
                o."completedViaLegacyFlag" AS "viaLegacyMarker",
                ((t."settings" -> 'branding' ->> 'onboardingComplete') = 'true') AS "legacyFlag"
           FROM "tenants" t
           LEFT JOIN "tenant_onboarding" o ON o."tenantId" = t."id"
          WHERE t."id" = $1`,
        [tenantId],
      ),
    );
    if (!isOnboardingComplete({ completedAt: r?.at, completedViaLegacyFlag: r?.viaLegacyMarker }, r?.legacyFlag)) {
      return NOT_SAVED;
    }
    return { saved: true, savedAt: r?.at ?? null, savedBy: r?.at ? r?.by ?? null : null, blockedReason: null };
  }
}

export const ONBOARDING_STEP_READER_CLASSES = [
  ProfileStepReader,
  HostingStepReader,
  TeamStepReader,
  BrandStepReader,
  BankingStepReader,
  ModulesStepReader,
  ImportStepReader,
  CaptureStepReader,
  FinishStepReader,
];
