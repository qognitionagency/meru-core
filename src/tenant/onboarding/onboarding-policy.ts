import type { EntityManager } from 'typeorm';

/**
 * ADR 0035 D2/D3 (A1): the firm setup wizard's step keys, the contract
 * version, and the one open operator decision that changes what completion
 * requires.
 */

/** D3: rises when a later release adds a required step. */
export const ONBOARDING_CONTRACT_VERSION = 1;

/** D2, in the order the UI presents them. Core knows these nine keys and nothing about what a firm does. */
export const ONBOARDING_STEP_KEYS = [
  'profile',
  'hosting',
  'team',
  'brand',
  'banking',
  'modules',
  'import',
  'capture',
  'finish',
] as const;
export type OnboardingStepKey = (typeof ONBOARDING_STEP_KEYS)[number];

/**
 * ADR 0035 Q8, **an operator decision not yet given**: is the hosting
 * acknowledgement (S2) required to COMPLETE setup, or only to import?
 *
 * `false` is the ADR's current default (D5, A1, proposed): S2 gates the
 * import commit only, so a firm can finish setup before ADR 0029 serves a
 * disclosure. `true` makes S2 a required step: it appears as `required` in
 * `GET /tenant/onboarding`, and `complete` refuses with it in
 * `details.steps` until it is saved. Either way S2 cannot be skipped.
 *
 * Changing the decision is this one line. Both values are covered by
 * `onboarding.service.spec.ts`.
 */
export const HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION: boolean = false;

/** D2: a step that stays `blocked` until another is `saved` (S7's commit waits for S2). */
export const STEP_PREREQUISITES: Readonly<Partial<Record<OnboardingStepKey, OnboardingStepKey>>> = {
  import: 'hosting',
};

/** DI token for the reader list (`OnboardingStepReader[]`). */
export const ONBOARDING_STEP_READERS = 'ONBOARDING_STEP_READERS';

/** D7 (A1): a part of a step the platform cannot offer right now, and why. */
export interface StepUnavailablePart {
  part: string;
  reason: string;
}

/**
 * D3 `StepFacts`, plus `unavailable`, which D3 does not list but D7 needs
 * (the logo part of S4 when no storage driver is configured). Optional:
 * absent means the reader does not assess it, rendered as `null`
 * ("not assessed"), never as `[]` ("everything available").
 */
export interface StepFacts {
  saved: boolean;
  savedAt: Date | null;
  savedBy: string | null;
  blockedReason: string | null;
  unavailable?: StepUnavailablePart[];
}

/** D3 (A1): one per step key; each runs one query on the request's bound manager. */
export interface OnboardingStepReader {
  readonly key: OnboardingStepKey;
  readonly required: boolean;
  readonly skippable: boolean;
  read(tenantId: string, manager: EntityManager): Promise<StepFacts>;
}

export type OnboardingStepState = 'not_started' | 'saved' | 'skipped' | 'blocked';

export interface OnboardingStepStatus {
  key: OnboardingStepKey;
  required: boolean;
  skippable: boolean;
  status: OnboardingStepState;
  blockedReason: string | null;
  /** ISO time, or null when the step's source has no such column (rendered as "saved" with no time). */
  savedAt: string | null;
  savedBy: string | null;
  skip: { reason: string; by: string; at: string } | null;
  unavailable: StepUnavailablePart[] | null;
}

export interface OnboardingStatus {
  contractVersion: number;
  /** True when setup is complete by any route (D12, or the legacy flag); see `isOnboardingComplete`. */
  completed: boolean;
  /** When it was completed, or null when not complete OR completed with no recorded date (legacy). */
  completedAt: string | null;
  steps: OnboardingStepStatus[];
  nextStep: OnboardingStepKey | null;
}

/**
 * ADR 0035 D3 compatibility, the ONE rule (Owen 2026-12-18 items 3, 4): a
 * firm's setup is complete when `POST /tenant/onboarding/complete` recorded
 * it (`completedAt`), when M6 found the legacy flag set
 * (`completedViaLegacyFlag`, no date: the old wizard recorded none), or when
 * the legacy `settings.branding.onboardingComplete` is true now (the old
 * wizard still writes it). Read by the finish step reader and by
 * `BrandingService.get().onboardingComplete`, so the two cannot disagree.
 */
export function isOnboardingComplete(
  row: { completedAt?: unknown; completedViaLegacyFlag?: unknown } | null | undefined,
  legacyFlag: unknown,
): boolean {
  return Boolean(row?.completedAt) || row?.completedViaLegacyFlag === true || legacyFlag === true;
}

/** TypeORM's `query()` answers `[rows, count]` for UPDATE/DELETE on Postgres; rows otherwise. */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}
