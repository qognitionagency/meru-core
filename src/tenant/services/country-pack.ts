/**
 * A firm's country pack (ADR 0037). Pure functions over an `EntityManager`,
 * so provisioning can call them inside its own transaction and the operator
 * reads can call them inside `runAsGod`, with no new injected dependency.
 *
 * The country is whatever pack the firm is PINNED to (`tenant_config_pins`):
 * the pinned pack's `schema.country`. `country:XX` in `settings.modules` is
 * derived from the pin and never read here. Core names no country and no
 * vertical: overlays are found by `config_packs.schema.country`.
 *
 * Tenant scope: `config_packs` rows are not tenant data. Pin reads always
 * name `tenantId` explicitly; callers supply the bypass (`runAsSystem` for
 * provisioning and the guard, `runAsGod` for operator reads).
 */
import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ConfigPack } from '../entities/config-pack.entity';
import { TenantConfigPin } from '../../iam/entities/tenant-config-pin.entity';
import { MeruErrorCode } from '../../common/types';

const logger = new Logger('CountryPack');

/** ADR 0037 D2: what the operator sees per firm. */
export interface CountryPackState {
  /**
   * pinned  — pinned to an active pack of its vertical;
   * none    — on the base pack by decision: the operator's recorded
   *           "no country pack", or a vertical with no country packs at all;
   * missing — no pin and no decision, in a vertical that HAS country packs
   *           (invalid; refused writes once `COUNTRY_PACK_ENFORCEMENT=on`).
   */
  state: 'pinned' | 'none' | 'missing';
  code: string | null;
  country: string | null;
  /** The version when the pin was last set. A label, not a lock (ADR 0037 D4). */
  pinnedVersion: string | null;
  /** The version of the pack row actually served today. */
  servedVersion: string | null;
  /** state `none` only: the operator's reason, or why no pack applies. */
  reason?: string | null;
}

/** `settings.countryPack`, written only by the operator's "no country pack" decision. */
export interface CountryPackDecision {
  state: 'none';
  reason: string;
  decidedBy: string;
  decidedAt: string;
}

export const NO_COUNTRY_PACKS_REASON = 'This vertical has no country packs.';

/** `COUNTRY_PACK_ENFORCEMENT` (`off` | `on`), default off. ADR 0037 D3. */
export function countryPackEnforcementOn(): boolean {
  return (process.env.COUNTRY_PACK_ENFORCEMENT ?? '').trim().toLowerCase() === 'on';
}

function countryOf(pack: { schema?: unknown } | null | undefined): string | null {
  const c = (pack?.schema as { country?: unknown } | undefined)?.country;
  return typeof c === 'string' && c ? c : null;
}

/** Active country overlays for a vertical (rows whose schema names a country). */
export async function activeOverlays(
  manager: EntityManager,
  vertical: string,
): Promise<ConfigPack[]> {
  const rows = await manager.find(ConfigPack, { where: { vertical, isActive: true } });
  return rows.filter((p) => countryOf(p) !== null);
}

/**
 * ADR 0037 D1 validation: the one active overlay for (vertical, country).
 * None → 400 MER-VAL-0006 naming the countries that exist. More than one →
 * 500 with an error log (the loader refuses that state).
 */
export async function packForCountry(
  manager: EntityManager,
  vertical: string,
  country: string,
): Promise<ConfigPack> {
  const overlays = await activeOverlays(manager, vertical);
  const hits = overlays.filter((p) => countryOf(p) === country);
  if (hits.length > 1) {
    logger.error(
      `Two or more active country packs for (${vertical}, ${country}): ` +
        `${hits.map((p) => p.code).join(', ')}. Refusing to choose.`,
    );
    throw new InternalServerErrorException(
      `More than one country pack is active for ${country}; the operator must deactivate one.`,
    );
  }
  if (!hits.length) {
    const allowed = Array.from(new Set(overlays.map((p) => countryOf(p)!))).sort();
    throw new BadRequestException({
      code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE,
      message: allowed.length
        ? `No country pack exists for ${country} in this vertical. Available: ${allowed.join(', ')}.`
        : 'This vertical has no country packs, so no country can be set.',
      details: { field: 'country', value: country, allowed },
    });
  }
  return hits[0];
}

/** `modules` with every `country:` entry replaced by the one derived from the pin. */
export function withDerivedCountry(modules: string[], country: string | null): string[] {
  const rest = modules.filter((m) => !m.startsWith('country:'));
  return Array.from(new Set(country ? [...rest, `country:${country}`] : rest));
}

export function stateOfPinned(pack: ConfigPack, pinnedVersion: string | null): CountryPackState {
  return {
    state: 'pinned',
    code: pack.code,
    country: countryOf(pack),
    pinnedVersion,
    servedVersion: pack.version,
  };
}

/**
 * The state of each tenant. Two reads whatever the number of tenants: the
 * tenants' pins (`"tenantId" IN (...)`) and the active packs of their
 * verticals. A pin counts only when its pack is active and of the tenant's
 * vertical, the same rule `VerticalPackService.pinnedFor` serves by; the
 * newest such pin wins.
 */
export async function countryPackStates(
  manager: EntityManager,
  tenants: Array<{ id: string; vertical: string; settings?: unknown }>,
): Promise<Map<string, CountryPackState>> {
  const out = new Map<string, CountryPackState>();
  if (!tenants.length) return out;

  const pins = await manager.find(TenantConfigPin, {
    where: { tenantId: In(tenants.map((t) => t.id)) },
    relations: ['configPack'],
    order: { pinnedAt: 'DESC' },
  });
  const verticals = Array.from(new Set(tenants.map((t) => t.vertical)));
  const overlayCount = new Map<string, number>();
  for (const v of verticals) overlayCount.set(v, (await activeOverlays(manager, v)).length);

  for (const t of tenants) {
    const pin = pins.find(
      (p) =>
        p.tenantId === t.id &&
        p.configPack?.isActive === true &&
        p.configPack.vertical === t.vertical,
    );
    if (pin) {
      out.set(t.id, stateOfPinned(pin.configPack, pin.pinnedVersion ?? null));
      continue;
    }
    const decision = (t.settings as { countryPack?: Partial<CountryPackDecision> } | null)
      ?.countryPack;
    const empty = { code: null, country: null, pinnedVersion: null, servedVersion: null };
    if (decision?.state === 'none') {
      out.set(t.id, { state: 'none', ...empty, reason: decision.reason ?? null });
    } else if (!overlayCount.get(t.vertical)) {
      out.set(t.id, { state: 'none', ...empty, reason: NO_COUNTRY_PACKS_REASON });
    } else {
      out.set(t.id, { state: 'missing', ...empty });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The guard's lean read path (Owen's gate, 2026-12-17). `CountryPackGuard`
// runs on every guarded write, so it never loads a pack row: one SQL
// statement per vertical computes the pack ids, countries and bound record
// types in Postgres and returns only those, and the result is cached.
//
// Bounds, stated once:
// - Vertical summaries: cleared in this process on every pack load or
//   reload and every ConfigPackService pack write; at most
//   VERTICAL_SUMMARY_TTL_MS old in any other process.
// - A firm's state: `missing` is never cached, so a firm pinned anywhere is
//   allowed on its next write. `pinned` and `none` are cached for
//   FIRM_STATE_TTL_MS, cleared in this process on pin and unpin, so a stale
//   "pinned" outlives an unpin made in another process by at most
//   FIRM_STATE_TTL_MS, and in this process not at all.
// ---------------------------------------------------------------------------

export const FIRM_STATE_TTL_MS = 30_000;
export const VERTICAL_SUMMARY_TTL_MS = 60_000;

export interface VerticalPackSummary {
  /** Active packs of the vertical: base and overlays. */
  packs: Array<{ id: string; code: string; version: string; country: string | null }>;
  /** Countries of the active overlays. Empty: the vertical has no country packs. */
  countries: string[];
  /** Record types whose stage some active pack of the vertical binds. */
  boundTypes: Set<string>;
}

export interface FirmCountryPack {
  state: CountryPackState['state'];
  vertical: string;
  /** The pinned pack's country; null unless `pinned` to an overlay. */
  country: string | null;
}

const verticalSummaries = new Map<string, { summary: VerticalPackSummary; expires: number }>();
const firmStates = new Map<string, { firm: FirmCountryPack; expires: number }>();

export function forgetFirmCountryPack(tenantId: string): void {
  firmStates.delete(tenantId);
}

export function forgetVerticalPackSummaries(): void {
  verticalSummaries.clear();
}

export function forgetAllCountryPackCaches(): void {
  firmStates.clear();
  verticalSummaries.clear();
}

/**
 * Tenant scope: `config_packs` rows are platform data, not tenant data. The
 * pack's jsonb is read only under jsonb operators inside Postgres.
 */
export async function verticalPackSummary(
  manager: EntityManager,
  vertical: string,
): Promise<VerticalPackSummary> {
  const hit = verticalSummaries.get(vertical);
  if (hit && hit.expires > Date.now()) return hit.summary;

  const rows: Array<{
    id: string;
    code: string;
    version: string;
    country: string | null;
    boundTypes: unknown;
  }> = await manager.query(
    `/* country-pack:packs */
     SELECT p.id, p.code, p.version,
            p.schema->>'country' AS country,
            COALESCE((
              SELECT jsonb_agg(DISTINCT w->>'entityType')
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(p.schema->'workflows') = 'array'
                     THEN p.schema->'workflows' ELSE '[]'::jsonb END
              ) AS w
              WHERE jsonb_typeof(w->'stageAttribute') = 'string'
                AND jsonb_typeof(w->'entityType') = 'string'
            ), '[]'::jsonb) AS "boundTypes"
     FROM config_packs p
     WHERE p.vertical = $1 AND p."isActive" = true`,
    [vertical],
  );

  const boundTypes = new Set<string>();
  for (const r of rows) {
    for (const t of Array.isArray(r.boundTypes) ? r.boundTypes : []) {
      if (typeof t === 'string') boundTypes.add(t);
    }
  }
  const summary: VerticalPackSummary = {
    packs: rows.map((r) => ({
      id: r.id,
      code: r.code,
      version: r.version,
      country: typeof r.country === 'string' && r.country ? r.country : null,
    })),
    countries: Array.from(
      new Set(rows.map((r) => r.country).filter((c): c is string => !!c)),
    ).sort(),
    boundTypes,
  };
  verticalSummaries.set(vertical, { summary, expires: Date.now() + VERTICAL_SUMMARY_TTL_MS });
  return summary;
}

/**
 * The firm's state for the guard: two narrow reads (the tenant's vertical and
 * its "none" decision; its pins' pack ids) plus the cached vertical summary.
 * Same rule as `countryPackStates`: a pin counts only when its pack is an
 * active pack of the firm's vertical. `null` when the tenant row is absent.
 *
 * Tenant scope: both reads name `tenantId` (from the caller's verified token)
 * explicitly; the caller supplies the bypass (`runAsSystem` in the guard).
 */
export async function firmCountryPackState(
  manager: EntityManager,
  tenantId: string,
): Promise<FirmCountryPack | null> {
  const hit = firmStates.get(tenantId);
  if (hit && hit.expires > Date.now()) return hit.firm;

  const tenants: Array<{ vertical: string; decision: string | null }> = await manager.query(
    `/* country-pack:tenant */
     SELECT t.vertical, t.settings->'countryPack'->>'state' AS decision
     FROM tenants t WHERE t.id = $1`,
    [tenantId],
  );
  if (!tenants.length) return null;
  const { vertical, decision } = tenants[0];

  const pins: Array<{ configPackId: string }> = await manager.query(
    `/* country-pack:pins */
     SELECT "configPackId" FROM tenant_config_pins WHERE "tenantId" = $1`,
    [tenantId],
  );
  const summary = await verticalPackSummary(manager, vertical);

  const pinnedPack = summary.packs.find((p) =>
    pins.some((pin) => pin.configPackId === p.id),
  );
  const state: FirmCountryPack['state'] = pinnedPack
    ? 'pinned'
    : decision === 'none' || !summary.countries.length
      ? 'none'
      : 'missing';
  const firm = { state, vertical, country: pinnedPack?.country ?? null };
  if (state !== 'missing') {
    firmStates.set(tenantId, { firm, expires: Date.now() + FIRM_STATE_TTL_MS });
  }
  return firm;
}
