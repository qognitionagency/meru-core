import { isDeepStrictEqual } from 'node:util';

/**
 * Route-owned fields: the keys a pack reserves for a dedicated route.
 *
 * A pack declares one by giving an `entityTypes[].fields[]` entry
 * `lockedWhen: true` — the unconditional form of the platform's field lock
 * (`CrmService.assertNoLockedFieldChanged`). On the immigration `case` those
 * are the VAC keys (ADR 0026), but core never names them: it reads the
 * declaration, so a GRC type, or a pack that declares no such field, has
 * none and nothing here changes its behaviour (§7.1, §7.2).
 *
 * Every generic write path refuses them in the same words — PATCH, create
 * and import — and `CrmService.updateEntity` preserves them from the locked
 * row at save time, so a stale read cannot write them back either.
 *
 * Conditional locks (`lockedWhen: { … }`) are NOT route-owned: the value is
 * an ordinary field until its condition holds, and only the PATCH path
 * evaluates it.
 */
export interface PackEntityFieldDeclaration {
  key: string;
  label?: string;
  lockedWhen?: unknown;
  /** The value a new record starts with (pack schema `fields[].default`). */
  default?: unknown;
}

/** A route-owned field, with the pack's declared starting value if any. */
export interface RouteOwnedField {
  key: string;
  label: string;
  hasDefault: boolean;
  default?: unknown;
}

export interface PackEntityTypeFields {
  type: string;
  fields?: PackEntityFieldDeclaration[];
}

/** The fields of `entityType` the pack reserves for a dedicated route. */
export function routeOwnedFields(
  entityTypes: PackEntityTypeFields[] | null | undefined,
  entityType: string,
): RouteOwnedField[] {
  const declaration = (entityTypes ?? []).find((e) => e?.type === entityType);
  return (declaration?.fields ?? [])
    .filter((f) => f && f.lockedWhen === true && typeof f.key === 'string')
    .map((f) => ({
      key: f.key,
      label: f.label ?? f.key,
      hasDefault: f.default !== undefined,
      ...(f.default !== undefined ? { default: f.default } : {}),
    }));
}

/** The one refusal every generic write path gives for a route-owned key. */
export function routeOwnedRefusal(label: string): string {
  return (
    `${label} cannot be changed through this update. ` +
    `It is written only through its dedicated route.`
  );
}

/**
 * On a NEW record (create, an import row that creates): the first
 * route-owned field `incoming` sets to anything other than the pack's
 * declared `default` — or null when every carried key is its default.
 *
 * A record may be born in the state the pack says every record starts in
 * (FR-6.4: a matter starts `unpaid`), and in no other: a different value is
 * a claim only the dedicated route may make. A field with no declared
 * default accepts nothing. "Carried" means present with any value other than
 * `undefined` — `null` included, which equals a default only if the pack
 * declares `null`. NOT for updates: on an existing record even the default
 * would overwrite what the route wrote (`withRouteOwnedFrom`, PATCH refusal).
 */
export function routeOwnedViolationOnCreate(
  owned: RouteOwnedField[],
  incoming: Record<string, unknown> | null | undefined,
): RouteOwnedField | null {
  if (!incoming) return null;
  return (
    owned.find(
      (f) =>
        f.key in incoming &&
        incoming[f.key] !== undefined &&
        !(f.hasDefault && isDeepStrictEqual(incoming[f.key], f.default)),
    ) ?? null
  );
}

/**
 * The first route-owned field `incoming` carries at all, or null — for a
 * write to an EXISTING record, where no value is acceptable.
 */
export function firstRouteOwnedIn(
  owned: RouteOwnedField[],
  incoming: Record<string, unknown> | null | undefined,
): RouteOwnedField | null {
  if (!incoming) return null;
  return owned.find((f) => f.key in incoming && incoming[f.key] !== undefined) ?? null;
}

/**
 * `attrs` for a NEW record, with each route-owned field the caller left out
 * set to the pack's declared `default` (a copy, never the pack's own object).
 * Fields with no declared default stay absent.
 */
export function withRouteOwnedDefaults(
  owned: RouteOwnedField[],
  attrs: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(attrs ?? {}) };
  for (const f of owned) {
    if (f.hasDefault && out[f.key] === undefined) {
      out[f.key] = structuredClone(f.default);
    }
  }
  return out;
}

/**
 * `next` with every route-owned key set exactly as `current` holds it —
 * present with its value, or absent. Used at save time against the locked
 * row, so a write that started from a stale read cannot change them.
 */
export function withRouteOwnedFrom(
  owned: Array<Pick<RouteOwnedField, 'key'>>,
  next: Record<string, unknown>,
  current: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out = { ...next };
  const now = current ?? {};
  for (const { key } of owned) {
    if (key in now) out[key] = now[key];
    else delete out[key];
  }
  return out;
}
