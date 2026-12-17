import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import {
  safeValidateConfigPack,
  type ConfigPackDefinition,
} from '../../../packages/config-packs/_schema/pack.schema';
import { ConfigPack } from '../entities/config-pack.entity';
import { forgetVerticalPackSummaries } from './country-pack';
import { compileCondition } from '../../workflow/services/pack-condition';
import { TenantContext } from '../../core/tenancy/tenant-context';
import { isKnownRegistrationScheme } from './registration-formats';
import { unprintedRequirements } from '../../documents/template-printing';

/**
 * ADR 0035 D14: the pack section the firm setup wizard reads. Persisted by
 * `upsertPack` below and read through `VerticalPackService.section` by
 * `TenantProfileService` and the profile step reader, under this one name.
 */
export const FIRM_SETUP_SECTION = 'firmSetup';

/** What one load pass did, per pack and in aggregate. */
export interface ConfigPackLoadReport {
  /** Resolved directory, reported because "not found" is a real outcome here. */
  packsDir: string;
  packsDirExists: boolean;
  filesFound: number;
  inserted: number;
  upgraded: number;
  upToDate: number;
  packs: Array<{
    code: string;
    fileVersion: string;
    /** Version actually in the database after the write, read back. */
    storedVersion: string | null;
    outcome: 'inserted' | 'up-to-date' | 'upgraded';
    /** False means the write did not take — see `reload`'s note on RLS. */
    verified: boolean;
    sections: string[];
  }>;
  errors: string[];
}

// Reads all JSON files from packages/config-packs/**/*.json at startup,
// validates them with the Zod schema, and upserts into config_packs table.
// This bridges the file-based authoring workflow (GitOps) with the runtime DB.
//
// On conflict (same code): updates schema/defaults/uiConfig/version if the
// file version is higher. Never downgrades.
@Injectable()
export class ConfigPackLoaderService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConfigPackLoaderService.name);
  private readonly packsDir = ConfigPackLoaderService.resolvePacksDir();

  // `__dirname` is dist/src/tenant/services when running from `nest build`
  // output, but Vercel bundles the function with esbuild and the relative hop
  // lands nowhere — the loader then found zero packs and silently seeded
  // nothing. Fall back to the process working directory (Vercel sets it to the
  // deployment root, where vercel.json's `includeFiles` puts packages/).
  private static resolvePacksDir(): string {
    const candidates = [
      path.resolve(__dirname, '../../../../packages/config-packs'),
      path.resolve(process.cwd(), 'packages/config-packs'),
      path.resolve(process.cwd(), '../packages/config-packs'),
    ];
    return candidates.find((dir) => fs.existsSync(dir)) ?? candidates[0];
  }

  constructor(
    @InjectRepository(ConfigPack)
    private readonly configPackRepo: Repository<ConfigPack>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.SKIP_CONFIG_PACK_LOADER === 'true') {
      this.logger.log(
        'Config pack loader skipped (SKIP_CONFIG_PACK_LOADER=true)',
      );
      return;
    }

    const report = await this.reload();
    this.logger.log(
      `Config pack loader complete — dir: ${report.packsDir}, files: ${report.filesFound}, ` +
        `inserted: ${report.inserted}, upgraded: ${report.upgraded}, ` +
        `up-to-date: ${report.upToDate}, errors: ${report.errors.length}`,
    );
  }

  /**
   * Load every pack on disk and **report what happened**.
   *
   * This used to be a boot-time side effect that logged and returned nothing,
   * which made it undiagnosable on serverless: cold-start logs are not where
   * anyone looks, and two failure modes are silent by construction —
   *
   *  - the packs directory not being present in the bundle (the loader logs a
   *    warning and cheerfully reports success over zero files), and
   *  - an UPDATE that RLS filters to zero rows. `config_packs` is FORCE RLS
   *    with `platform_global_write ... USING (app.rls_bypassed())`, and a
   *    policy-filtered UPDATE is not an error in Postgres — it affects no rows
   *    and returns cleanly. An initial INSERT can therefore succeed while every
   *    later version upgrade silently does nothing, which presents as a pack
   *    that is permanently one version behind the file that defines it.
   *
   * `verified` closes that second hole by reading the row back after writing
   * and comparing versions, so a swallowed write is reported rather than
   * assumed. Exposed over HTTP by `POST /jobs/packs/reload`.
   */
  async reload(): Promise<ConfigPackLoadReport> {
    // `config_packs` is a platform-global table: readable by every tenant but
    // writable only under an RLS bypass (see AddTenantRowLevelSecurity's
    // platform_global_write policy). Seeding has no tenant, so the whole pass
    // runs as system or every write is rejected by the policy.
    const report = await TenantContext.runAsSystem('load config packs from disk', () =>
      this.loadAll(),
    );
    // ADR 0037 D3: the guard's per-vertical pack summaries are stale now.
    forgetVerticalPackSummaries();
    return report;
  }

  /**
   * Deep-merge a country overlay onto its vertical base.
   *
   * Objects merge key-by-key; arrays merge **by identity** — an overlay entry
   * whose `key`/`type`/`id`/`code` matches a base entry replaces that entry,
   * anything unmatched is appended. Wholesale array replacement would force
   * every country pack to restate the vertical's nine entity types to add one
   * regulator, which is the duplication the base pack exists to remove.
   *
   * An array of scalars (`locales`) is replaced outright: there is no identity
   * to match on, and "AE speaks Arabic and English" is a statement about AE,
   * not an addition to the vertical's list.
   */
  static merge<T extends Record<string, unknown>>(base: T, overlay: T, at = ''): T {
    const out: Record<string, unknown> = { ...base };

    for (const [key, value] of Object.entries(overlay)) {
      if (value === undefined) continue;
      const existing = out[key];

      if (Array.isArray(value) && Array.isArray(existing)) {
        out[key] = ConfigPackLoaderService.mergeArrays(existing, value, at ? `${at}.${key}` : key);
      } else if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        existing &&
        typeof existing === 'object' &&
        !Array.isArray(existing)
      ) {
        out[key] = ConfigPackLoaderService.merge(
          existing as Record<string, unknown>,
          value as Record<string, unknown>,
          at ? `${at}.${key}` : key,
        );
      } else {
        out[key] = value;
      }
    }

    return out as T;
  }

  /**
   * Every `fees[].atStep` and `paymentPlans[].stages[].atStep` that names no
   * `workflows[].steps[].id` in the resolved pack. Empty when the pack is
   * consistent — or when it declares no workflows at all, in which case there
   * is nothing for a step reference to be checked against and the fee is
   * simply informational.
   */
  static danglingStepReferences(pack: ConfigPackDefinition): string[] {
    const workflows = (pack.workflows ?? []) as Array<{
      id?: string;
      steps?: Array<{ id?: string }>;
    }>;
    if (!workflows.length) return [];
    const stepIds = new Set<string>();
    for (const wf of workflows) {
      for (const step of wf.steps ?? []) {
        if (typeof step.id === 'string') stepIds.add(step.id);
      }
    }
    const problems: string[] = [];
    for (const fee of (pack.fees ?? []) as Array<{ key: string; atStep?: string }>) {
      if (fee.atStep && !stepIds.has(fee.atStep)) {
        problems.push(
          `fees[${fee.key}].atStep '${fee.atStep}' matches no workflow step`,
        );
      }
    }
    for (const plan of (pack.paymentPlans ?? []) as Array<{
      key: string;
      stages?: Array<{ atStep: string }>;
    }>) {
      for (const stage of plan.stages ?? []) {
        if (!stepIds.has(stage.atStep)) {
          problems.push(
            `paymentPlans[${plan.key}].stages.atStep '${stage.atStep}' matches no workflow step`,
          );
        }
      }
    }
    return problems;
  }

  /**
   * ADR 0030 D1 and D1a — every stage-binding declaration core could not
   * read unambiguously. (Was `paymentGateBindingProblems`; renamed per D1a
   * because it now guards `atOrAfterSubmission` as well.)
   *
   * The payment gate and VAC both need to know where a record keeps its
   * stage (`workflows[].stageAttribute`, a dot path into
   * `verticalAttributes`). So a pack is refused when
   *  1. a workflow for entity type T has a `paymentGate: true` step but no
   *     workflow for T declares `stageAttribute`;
   *  2. two workflows for T declare different `stageAttribute` or
   *     `clientAttribute` values;
   *  3. (D1a) a workflow for T has an `atOrAfterSubmission: true` step but no
   *     workflow for T declares `stageAttribute`; or
   *  4. (D1a) one step id appears in two stage-binding workflows for T,
   *     flagged `atOrAfterSubmission` in one and not in the other — the
   *     binding could not say whether that stage is after submission.
   * Empty when the pack declares no binding — every GRC pack.
   *
   * Reads the keys defensively: until `WorkflowStepSchema` and the workflow
   * element declare them (ADR 0030 D1 schema change), Zod strips them before
   * this runs and there is nothing to check.
   */
  /**
   * ADR 0036 D3.1 item 6: `<workflowId>.<stepId>` for every step armed by
   * `paymentGate: true` that no `fees[].atStep` and no
   * `paymentPlans[].stages[].atStep` names. Such a step is still refused with
   * `charge_not_raised` until a charge is raised by hand or waived, so this
   * is a warning for the pack author, never a refusal. Empty for a pack with
   * no gated step (every GRC pack).
   */
  static unchargedGatedSteps(pack: ConfigPackDefinition): string[] {
    const p = pack as {
      workflows?: Array<{ id?: string; steps?: Array<{ id?: string; paymentGate?: boolean }> }>;
      fees?: Array<{ atStep?: string }>;
      paymentPlans?: Array<{ stages?: Array<{ atStep?: string }> }>;
    };
    const named = new Set<string>();
    for (const f of p.fees ?? []) if (typeof f?.atStep === 'string') named.add(f.atStep);
    for (const plan of p.paymentPlans ?? []) {
      for (const st of plan?.stages ?? []) if (typeof st?.atStep === 'string') named.add(st.atStep);
    }
    const out: string[] = [];
    for (const w of p.workflows ?? []) {
      for (const st of w?.steps ?? []) {
        if (st?.paymentGate === true && typeof st.id === 'string' && !named.has(st.id)) {
          out.push(`${w.id ?? '?'}.${st.id}`);
        }
      }
    }
    return out;
  }

  /**
   * Every condition variable that names nothing the entity type declares.
   *
   * Owen's gate, 2026-12-17: 20 conditions in the immigration packs read
   * `matter.subclass`. No entity type declares it and nothing writes it, so
   * 13 checklist requirements vanished from every case, a workflow routed
   * every case down one branch and an alert could never fire, and nothing
   * said so. A variable is accepted when, after a trailing `_daysUntil` /
   * `_daysSince` is removed, its first segment is a field the entity type
   * declares or a promoted column, or the whole path is a workflow's
   * `stageAttribute` / `clientAttribute` for that type.
   *
   * Which entity type: `alertRules[].entityType` and `workflows[].entityType`
   * name theirs. `documentTypes[].appliesWhen` and `rules[].when` are
   * evaluated against whatever record they are asked about, so they are
   * checked against the fields of every entity type in the pack.
   *
   * Reported, not refused (`reload` logs these): the GRC packs fail it
   * (`screening.riskLevel` on two transitions; GRC packs are not changed in
   * the round that added this) and so do several immigration alert dates the
   * entity types never declared. Making it a refusal is a pack-authoring
   * decision once those are declared.
   */
  static undeclaredConditionVariables(pack: ConfigPackDefinition): string[] {
    const p = pack as unknown as {
      code?: string;
      entityTypes?: Array<{ type?: string; fields?: Array<{ key?: string }> }>;
      documentTypes?: Array<{ key?: string; appliesWhen?: unknown }>;
      rules?: Array<{ key?: string; when?: unknown }>;
      alertRules?: Array<{ key?: string; entityType?: string; when?: unknown }>;
      workflows?: Array<{
        id?: string;
        entityType?: string;
        stageAttribute?: string;
        clientAttribute?: string;
        steps?: Array<{
          id?: string;
          transitions?: Array<{ to?: string; condition?: string }>;
        }>;
      }>;
    };
    const fieldsByType = new Map<string, Set<string>>();
    for (const et of p.entityTypes ?? []) {
      if (typeof et?.type !== 'string') continue;
      const set = fieldsByType.get(et.type) ?? new Set<string>();
      for (const f of et.fields ?? []) if (typeof f?.key === 'string') set.add(f.key);
      fieldsByType.set(et.type, set);
    }
    const pathsByType = new Map<string, Set<string>>();
    for (const w of p.workflows ?? []) {
      const set = pathsByType.get(w?.entityType ?? '') ?? new Set<string>();
      for (const a of [w?.stageAttribute, w?.clientAttribute]) {
        if (typeof a === 'string') set.add(a);
      }
      pathsByType.set(w?.entityType ?? '', set);
    }
    const union = <T>(sets: Iterable<Set<T>>) => {
      const out = new Set<T>();
      for (const s of sets) for (const v of s) out.add(v);
      return out;
    };
    const allFields = union(fieldsByType.values());
    const allPaths = union(pathsByType.values());

    const varsIn = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(varsIn);
      if (!node || typeof node !== 'object') return [];
      const entries = Object.entries(node as Record<string, unknown>);
      if (entries.length === 1 && entries[0][0] === 'var') {
        const v = entries[0][1];
        const name = Array.isArray(v) ? v[0] : v;
        return typeof name === 'string' && name !== '' ? [name] : [];
      }
      return entries.flatMap(([, v]) => varsIn(v));
    };
    const declared = (name: string, fields: Set<string>, paths: Set<string>) => {
      const bare = name.replace(/_(daysUntil|daysSince)$/, '');
      if (paths.has(bare)) return true;
      const head = bare.split('.')[0];
      return fields.has(head) || ConfigPackLoaderService.PROMOTED_COLUMNS.has(head);
    };

    const code = p.code ?? '?';
    const out: string[] = [];
    const check = (where: string, rule: unknown, fields: Set<string>, paths: Set<string>, of: string) => {
      for (const name of new Set(varsIn(rule))) {
        if (!declared(name, fields, paths)) {
          out.push(`${code}: ${where} reads '${name}', not a declared field${of}`);
        }
      }
    };

    for (const d of p.documentTypes ?? []) {
      if (d?.appliesWhen != null) {
        check(`documentTypes[${d.key}].appliesWhen`, d.appliesWhen, allFields, allPaths, '');
      }
    }
    for (const r of p.rules ?? []) {
      if (r?.when != null) check(`rules[${r.key}].when`, r.when, allFields, allPaths, '');
    }
    for (const r of p.alertRules ?? []) {
      const t = r?.entityType ?? '';
      check(
        `alertRules[${r.key}].when`,
        r?.when,
        fieldsByType.get(t) ?? new Set(),
        pathsByType.get(t) ?? new Set(),
        ` of '${t}'`,
      );
    }
    for (const w of p.workflows ?? []) {
      const t = w?.entityType ?? '';
      for (const st of w?.steps ?? []) {
        for (const tr of st?.transitions ?? []) {
          if (!tr?.condition) continue;
          const compiled = compileCondition(tr.condition);
          // An uncompilable condition is already reported at materialisation
          // (`unevaluableConditions`) and never opens; nothing to name here.
          if (!compiled.ok) continue;
          check(
            `workflows[${w.id}].steps[${st.id}].transitions[->${tr.to}].condition`,
            compiled.compiled.jsonLogic,
            fieldsByType.get(t) ?? new Set(),
            pathsByType.get(t) ?? new Set(),
            ` of '${t}'`,
          );
        }
      }
    }
    return out;
  }

  /**
   * `universal_entities` columns a condition can read directly (every
   * evaluator puts them beside the vertical attributes), and `_now`.
   */
  private static readonly PROMOTED_COLUMNS = new Set([
    'id', 'tenantId', 'type', 'firstName', 'lastName', 'email', 'phoneNumber',
    'status', 'dueDate', 'assignedTo', 'subjectEmail', 'recordNumber',
    'vertical', 'environment', 'createdAt', 'updatedAt', 'deletedAt', '_now',
  ]);

  static stageBindingProblems(pack: ConfigPackDefinition): string[] {
    const workflows = ((pack as { workflows?: unknown[] }).workflows ??
      []) as Array<{
      id?: string;
      entityType?: string;
      stageAttribute?: string;
      clientAttribute?: string;
      steps?: Array<{
        id?: string;
        paymentGate?: boolean;
        atOrAfterSubmission?: boolean;
      }>;
    }>;
    const byType = new Map<string, typeof workflows>();
    for (const wf of workflows) {
      const t = wf.entityType ?? '';
      byType.set(t, [...(byType.get(t) ?? []), wf]);
    }

    const problems: string[] = [];
    for (const [type, wfs] of byType) {
      const stage = new Set(
        wfs.map((w) => w.stageAttribute).filter((v) => v !== undefined),
      );
      const client = new Set(
        wfs.map((w) => w.clientAttribute).filter((v) => v !== undefined),
      );
      if (stage.size > 1) {
        problems.push(
          `workflows for '${type}' disagree on stageAttribute: ${[...stage].join(', ')}`,
        );
      }
      if (client.size > 1) {
        problems.push(
          `workflows for '${type}' disagree on clientAttribute: ${[...client].join(', ')}`,
        );
      }
      if (stage.size === 0) {
        for (const wf of wfs) {
          for (const step of wf.steps ?? []) {
            if (step.paymentGate === true) {
              problems.push(
                `workflows[${wf.id}].steps[${step.id}] is paymentGate but no ` +
                  `workflow for '${type}' declares stageAttribute`,
              );
            }
            if (step.atOrAfterSubmission === true) {
              problems.push(
                `workflows[${wf.id}].steps[${step.id}] is atOrAfterSubmission but no ` +
                  `workflow for '${type}' declares stageAttribute`,
              );
            }
          }
        }
      } else {
        // D1a rule 4: across the stage-binding workflows for T, one step id
        // must be flagged the same way everywhere it appears.
        const flagOf = new Map<string, Set<boolean>>();
        for (const wf of wfs) {
          if (wf.stageAttribute === undefined) continue;
          for (const step of wf.steps ?? []) {
            if (typeof step.id !== 'string') continue;
            const seen = flagOf.get(step.id) ?? new Set<boolean>();
            seen.add(step.atOrAfterSubmission === true);
            flagOf.set(step.id, seen);
          }
        }
        for (const [stepId, seen] of flagOf) {
          if (seen.size > 1) {
            problems.push(
              `workflows for '${type}' disagree on whether step '${stepId}' is ` +
                `atOrAfterSubmission`,
            );
          }
        }
      }
    }
    return problems;
  }

  /**
   * ADR 0035 D4a: a template that requires a `tenant.profile.registration.*`
   * and prints it nowhere fails the pack load. Always an authoring error (AU
   * 2.15.0 was in this state). Generation keeps the same check as a backstop
   * (`templatePrintingProblem`), plus the GST rule, which is not a load error
   * because the base pack is legitimately incomplete until an overlay declares
   * its scheme.
   */
  static unprintedRegistrationTemplates(pack: { documentTemplates?: unknown[] }): string[] {
    const problems: string[] = [];
    for (const t of (pack.documentTemplates ?? []) as Array<{ key?: string; requires?: string[]; requiresTrue?: string[] }>) {
      const missing = unprintedRequirements(t);
      if (missing.length) {
        problems.push(
          `documentTemplates[${t.key}] requires ${missing.join(', ')} but prints it nowhere ` +
            '(header, footer, blocks or file name); a document must show a registration it depends on.',
        );
      }
    }
    return problems;
  }

  /**
   * ADR 0035 D4/D14: every `firmSetup.registrationSchemes[].scheme` must name
   * a format core holds, once. A scheme with no format would let a firm save
   * any string as its business number and print it on an invoice.
   */
  static unknownRegistrationSchemes(pack: ConfigPackDefinition): string[] {
    const schemes = pack.firmSetup?.registrationSchemes ?? [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const s of schemes) {
      if (!isKnownRegistrationScheme(s.scheme)) {
        out.push(
          `firmSetup.registrationSchemes: '${s.scheme}' has no format in core ` +
            '(src/tenant/services/registration-formats.ts)',
        );
      }
      if (seen.has(s.scheme)) {
        out.push(`firmSetup.registrationSchemes: '${s.scheme}' is declared twice`);
      }
      seen.add(s.scheme);
    }
    return out;
  }

  /**
   * Every `importMappings[]` entry whose `targetEntityType` is a subject type
   * (`person`, `organization`) or `lead`, but whose `fields[]` map nothing to
   * `firstName`, `lastName` or `email`. ADR 0011 §2.3.
   *
   * Such a mapping can only ever produce records with no promoted-column
   * identity — the "unnamed client" failure — and `ImportService.commit`
   * would write them exactly as silently as it writes today's correct ones.
   * Both shipped packs are correct today; nothing but this makes that a
   * property of the system rather than a coincidence.
   *
   * **Rejected at LOAD, not at import-commit.** Checking at commit time would
   * let a bad pack sit live and undetected until the first real import run —
   * possibly a firm's entire client base, imported once, silently unnamed,
   * discovered only when someone scrolls the client list. Rejecting here
   * surfaces the authoring mistake to whoever publishes the pack, before any
   * tenant's data is at risk. Same failure direction as
   * `danglingStepReferences` above, for the same reason.
   *
   * Core-neutral by construction: it names only `EntityType` values and the
   * pack's own declared `fields[].to`. It does not know what a "client" is in
   * any vertical's vocabulary. `vendor` is deliberately absent — a GRC vendor
   * is a company identified by a legal name, and `vendors_csv` in `grc.json`
   * maps `legalName` into `verticalAttributes` on purpose; holding it to
   * `firstName`/`lastName` would reject a correct GovernanceX pack (§7.2).
   */
  static unnamedSubjectMappings(pack: ConfigPackDefinition): string[] {
    const IDENTITY_TARGETS = ['firstName', 'lastName', 'email'];
    const NEEDS_IDENTITY = new Set(['person', 'organization', 'lead']);

    const problems: string[] = [];
    for (const mapping of (pack.importMappings ?? []) as Array<{
      key: string;
      targetEntityType: string;
      fields?: Array<{ to: string }>;
    }>) {
      if (!NEEDS_IDENTITY.has(mapping.targetEntityType)) continue;

      const targets = new Set((mapping.fields ?? []).map((f) => f.to));
      const hasIdentity = IDENTITY_TARGETS.some((t) => targets.has(t));
      if (!hasIdentity) {
        problems.push(
          `importMappings[${mapping.key}] targets '${mapping.targetEntityType}' but maps ` +
            `no field to firstName, lastName, or email`,
        );
      }
    }
    return problems;
  }

  /** The field an array element is identified by, in precedence order. */
  private static identityOf(item: unknown): string | null {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    for (const field of ['key', 'type', 'id', 'code']) {
      if (typeof record[field] === 'string') return `${field}:${record[field]}`;
    }
    return null;
  }

  /**
   * ADR 0035 D4a (A2): base elements are never collapsed. Before this, the
   * base pass keyed every element by identity into a map, so two base blocks
   * of one `type` became one (the last), even when the overlay said nothing
   * about them: an empty overlay `blocks` array printed the tax invoice's
   * "Total" twice and lost "Issued to".
   * - An empty overlay array returns the base unchanged.
   * - An overlay element with no identity: the overlay replaces the array.
   * - An overlay element whose identity the base holds once merges into it,
   *   in place; one the base does not hold is appended.
   * - An overlay element whose identity the base holds more than once fails
   *   the pack load ("ambiguous identity"): the overlay cannot say which one
   *   it means, and guessing is how the collapse happened.
   * Base elements with no identity keep their place.
   */
  private static mergeArrays(base: unknown[], overlay: unknown[], at = ''): unknown[] {
    if (overlay.length === 0) return [...base];
    // Scalars, or objects with nothing to match on: the overlay is the answer.
    if (overlay.some((i) => ConfigPackLoaderService.identityOf(i) === null)) {
      return overlay;
    }

    const out: unknown[] = [...base];
    const positions = new Map<string, number[]>();
    base.forEach((item, i) => {
      const id = ConfigPackLoaderService.identityOf(item);
      if (id) positions.set(id, [...(positions.get(id) ?? []), i]);
    });

    for (const item of overlay) {
      const id = ConfigPackLoaderService.identityOf(item)!;
      const hits = positions.get(id) ?? [];
      if (hits.length > 1) {
        throw new Error(
          `ambiguous identity ${id}${at ? ` in ${at}` : ''}: the base holds it ${hits.length} times, ` +
            'so an overlay element naming it cannot say which one it means. Remove that overlay element, ' +
            'or replace the whole parent object (ADR 0035 D4a).',
        );
      }
      if (hits.length === 1) {
        const existing = out[hits[0]];
        out[hits[0]] =
          existing && typeof existing === 'object'
            ? ConfigPackLoaderService.merge(
                existing as Record<string, unknown>,
                item as Record<string, unknown>,
                `${at}[${id}]`,
              )
            : item;
      } else {
        positions.set(id, [out.length]);
        out.push(item);
      }
    }
    return out;
  }

  /**
   * ADR 0037 §4 stage 1: overlays that claim the same (vertical, country),
   * keyed by code, each with the message naming all of them. The vertical of
   * an overlay that omits it is its base's (`extends`).
   */
  static duplicateCountryOverlays(
    raws: Array<Record<string, unknown>>,
  ): Map<string, string> {
    const byCode = new Map(raws.map((r) => [r.code as string, r]));
    const verticalOf = (r: Record<string, unknown>, depth = 0): string | null => {
      if (typeof r.vertical === 'string') return r.vertical;
      const base = typeof r.extends === 'string' ? byCode.get(r.extends) : undefined;
      return base && depth < 5 ? verticalOf(base, depth + 1) : null;
    };
    const groups = new Map<string, string[]>();
    for (const r of raws) {
      if (typeof r.code !== 'string' || typeof r.country !== 'string' || !r.country) continue;
      const key = `${verticalOf(r)}:${r.country}`;
      groups.set(key, [...(groups.get(key) ?? []), r.code]);
    }
    const out = new Map<string, string>();
    for (const [key, codes] of groups) {
      if (codes.length < 2) continue;
      const [vertical, country] = key.split(':');
      const message =
        `two or more country packs claim (${vertical}, ${country}): ` +
        `${[...codes].sort().join(', ')}. A firm's country must name exactly one; ` +
        'none of them is loaded or upgraded (ADR 0037).';
      for (const code of codes) out.set(code, message);
    }
    return out;
  }

  private async loadAll(): Promise<ConfigPackLoadReport> {
    const files = this.findPackFiles(this.packsDir);

    const report: ConfigPackLoadReport = {
      packsDir: this.packsDir,
      packsDirExists: fs.existsSync(this.packsDir),
      filesFound: files.length,
      inserted: 0,
      upgraded: 0,
      upToDate: 0,
      packs: [],
      errors: [],
    };

    // Read every file first, so an overlay can extend a base regardless of the
    // order the directory walk happens to return them in.
    const rawByCode = new Map<string, Record<string, unknown>>();
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<
          string,
          unknown
        >;
        if (typeof raw.code === 'string') rawByCode.set(raw.code, raw);
      } catch (err: unknown) {
        report.errors.push(
          `${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // ADR 0037: a firm's country names exactly one overlay of its vertical,
    // so two overlays claiming one (vertical, country) are both refused.
    const duplicates = ConfigPackLoaderService.duplicateCountryOverlays([
      ...rawByCode.values(),
    ]);

    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
        const duplicate =
          typeof raw?.code === 'string' ? duplicates.get(raw.code) : undefined;
        if (duplicate) {
          report.errors.push(`${file}: ${duplicate}`);
          continue;
        }
        const resolved = this.resolveInheritance(raw, rawByCode, report);
        const result = safeValidateConfigPack(resolved);

        if (!result.success) {
          report.errors.push(
            `${file}: ${result.error.issues
              .map((i) => `${i.path.join('.')} ${i.message}`)
              .join('; ')}`,
          );
          continue;
        }

        // Referential check that Zod cannot express: a fee or a payment-plan
        // stage is due "at" a workflow step, and the arrears gate
        // (WorkflowService → FeeScheduleService.arrearsBlocking) matches that
        // id against the state being left. An `atStep` naming no step in any
        // of the pack's workflows is not a fee that is never due — it is a
        // gate that is silently inert, which is the "everything freezes"
        // promise quietly not kept. Reject the pack so the author sees it.
        const dangling = ConfigPackLoaderService.danglingStepReferences(
          result.data,
        );
        if (dangling.length) {
          report.errors.push(`${file}: ${dangling.join('; ')}`);
          continue;
        }

        // ADR 0030 D1 — a payment gate the gate could not read (no
        // stageAttribute, or workflows for one type disagreeing) is refused
        // here rather than failing silently at runtime.
        const gateProblems = ConfigPackLoaderService.stageBindingProblems(
          result.data,
        );
        if (gateProblems.length) {
          report.errors.push(`${file}: ${gateProblems.join('; ')}`);
          continue;
        }

        // ADR 0036 D3.1 item 6: warn, do not refuse.
        const uncharged = ConfigPackLoaderService.unchargedGatedSteps(result.data);
        if (uncharged.length) {
          this.logger.warn(
            `${result.data.code}: payment-gated step(s) with no fee or plan stage ` +
              `declaring them: ${uncharged.join(', ')}. Each is refused ` +
              `(charge_not_raised) until a charge is raised by hand or waived.`,
          );
        }

        // Second referential check Zod cannot express — ADR 0011 §2.3. An
        // import mapping that produces subject records with nothing in
        // firstName/lastName/email produces a client list of unnamed rows,
        // and does it silently. Reject the pack so the author sees it, in
        // exactly the same shape and with the same `continue` as above.
        const unnamed = ConfigPackLoaderService.unnamedSubjectMappings(
          result.data,
        );
        if (unnamed.length) {
          report.errors.push(`${file}: ${unnamed.join('; ')}`);
          continue;
        }

        // ADR 0035 D4: a registration scheme core has no format for cannot
        // be checked, so a firm could save anything under it. Refused.
        const unknownSchemes = ConfigPackLoaderService.unknownRegistrationSchemes(
          result.data,
        );
        if (unknownSchemes.length) {
          report.errors.push(`${file}: ${unknownSchemes.join('; ')}`);
          continue;
        }

        // ADR 0035 D4a: a template requiring a registration it never prints.
        const unprinted = ConfigPackLoaderService.unprintedRegistrationTemplates(
          result.data,
        );
        if (unprinted.length) {
          report.errors.push(`${file}: ${unprinted.join('; ')}`);
          continue;
        }

        // Reported, not refused: see `undeclaredConditionVariables`.
        const undeclared = ConfigPackLoaderService.undeclaredConditionVariables(
          result.data,
        );
        if (undeclared.length) {
          this.logger.warn(
            `${result.data.code}: ${undeclared.length} condition variable(s) name ` +
              `no declared field, so each evaluates as absent on every record: ` +
              undeclared.join('; '),
          );
        }

        const outcome = await this.upsertPack(result.data);
        if (outcome === 'inserted') report.inserted++;
        else if (outcome === 'upgraded') report.upgraded++;
        else report.upToDate++;

        // Read back. Without this the report would only say what was
        // attempted, and an RLS-filtered write looks identical to a successful
        // one from the writer's side.
        const stored = await this.configPackRepo.findOne({
          where: { code: result.data.code },
        });

        report.packs.push({
          code: result.data.code,
          fileVersion: result.data.version,
          storedVersion: stored?.version ?? null,
          outcome,
          verified: stored?.version === result.data.version,
          sections: Object.keys(
            (stored?.schema as Record<string, unknown> | undefined) ?? {},
          ).sort(),
        });

        if (stored && stored.version !== result.data.version) {
          report.errors.push(
            `${result.data.code}: write reported '${outcome}' but stored version is ` +
              `${stored.version}, not ${result.data.version} — the write was almost ` +
              `certainly filtered by RLS (config_packs is FORCE RLS and requires ` +
              `app.rls_bypassed() to write).`,
          );
        }
      } catch (err: unknown) {
        report.errors.push(
          `${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const error of report.errors) this.logger.error(error);

    return report;
  }

  /**
   * Walk the `extends` chain and merge base-first.
   *
   * A missing base is reported and the overlay loads alone — a country pack
   * that silently lost its vertical's entity types would present as an empty
   * product, which is far worse than a named error. A cycle is broken at the
   * repeat and reported for the same reason.
   */
  private resolveInheritance(
    raw: Record<string, unknown>,
    all: Map<string, Record<string, unknown>>,
    report: ConfigPackLoadReport,
  ): Record<string, unknown> {
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let current = raw;

    while (typeof current.extends === 'string') {
      const parentCode = current.extends;
      if (seen.has(parentCode)) {
        report.errors.push(
          `${String(raw.code)}: circular extends at '${parentCode}' — chain broken here`,
        );
        break;
      }
      seen.add(parentCode);

      const parent = all.get(parentCode);
      if (!parent) {
        report.errors.push(
          `${String(raw.code)}: extends '${parentCode}', which is not on disk — ` +
            `loading the overlay alone, so anything the base defines is missing`,
        );
        break;
      }

      chain.unshift(parent);
      current = parent;
    }

    if (chain.length === 0) return raw;

    // Base-most first, then each descendant, then the pack itself last so it
    // always wins.
    const inherited = chain.reduce(
      (acc, next) => ConfigPackLoaderService.merge(acc, next),
      {} as Record<string, unknown>,
    );

    const merged = ConfigPackLoaderService.merge(inherited, raw);
    // `extends` is a build-time instruction, not stored state — the row that
    // lands in the database is already fully resolved.
    delete merged.extends;
    return merged;
  }

  private findPackFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) {
      this.logger.warn(`Config packs directory not found: ${dir}`);
      return [];
    }

    const results: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.name.startsWith('_')) continue; // skip _schema/
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.findPackFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        results.push(fullPath);
      }
    }

    return results;
  }

  private async upsertPack(
    def: ConfigPackDefinition,
  ): Promise<'inserted' | 'up-to-date' | 'upgraded'> {
    const existing = await this.configPackRepo.findOne({
      where: { code: def.code },
    });

    const packData = {
      code: def.code,
      name: def.name,
      description: def.description ?? '',
      version: def.version,
      vertical: def.vertical,
      schema: {
        roles: def.roles ?? [],
        documentTypes: def.documentTypes ?? [],
        workflows: def.workflows ?? [],
        screening: def.screening ?? null,
        compliance: def.compliance ?? null,
        kpis: def.kpis ?? [],
        // Without this key the block is validated and then dropped on the
        // way to the database — the UI would never see it.
        entityTypes: def.entityTypes ?? [],
        regulators: def.regulators ?? [],
        // Same hazard as entityTypes: this list is the *only* thing that
        // reaches the database. A section added to the Zod schema but not
        // named here validates cleanly, loads without error, and then does
        // not exist at runtime — which is indistinguishable from an authoring
        // mistake in the pack. `config-pack-loader.service.spec.ts` asserts
        // every optional section round-trips, so adding one to the schema and
        // forgetting it here fails a test rather than shipping.
        prompts: def.prompts ?? [],
        messaging: def.messaging ?? { templates: [], sequences: [] },
        // The nine Layer 4 arrays (docs/FEATURE_PARITY_MAP.md §5). Each is read
        // by exactly one generic evaluator in core; none of them means anything
        // to core on its own, which is the point — the vertical is the JSON.
        rules: def.rules ?? [],
        alertRules: def.alertRules ?? [],
        fees: def.fees ?? [],
        paymentPlans: def.paymentPlans ?? [],
        scoringModels: def.scoringModels ?? [],
        relationships: def.relationships ?? [],
        navigation: def.navigation ?? [],
        dashboards: def.dashboards ?? [],
        importMappings: def.importMappings ?? [],
        // Documents the platform generates, read by DocumentGenerationService.
        documentTemplates: def.documentTemplates ?? [],
        // ADR 0035 D14: the firm setup wizard's per-pack configuration, read
        // by TenantProfileService and the profile step reader.
        firmSetup: def.firmSetup ?? null,
        country: def.country,
        locales: def.locales,
        metadata: def.metadata ?? {},
      },
      defaults: (def.defaults as Record<string, unknown>) ?? {},
      uiConfig: def.uiConfig ?? {},
      isActive: true,
    };

    if (!existing) {
      await this.configPackRepo.save(this.configPackRepo.create(packData));
      this.logger.log(`Inserted config pack: ${def.code} v${def.version}`);
      return 'inserted';
    }

    if (this.compareVersions(def.version, existing.version) > 0) {
      await this.configPackRepo.save({ ...existing, ...packData });
      this.logger.log(
        `Upgraded config pack: ${def.code} v${existing.version} → v${def.version}`,
      );
      return 'upgraded';
    }

    return 'up-to-date';
  }

  // Returns positive if a > b, 0 if equal, negative if a < b
  private compareVersions(a: string, b: string): number {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }
}
