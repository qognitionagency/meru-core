import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ConfigPackSchema,
  safeValidateConfigPack,
} from '../../../packages/config-packs/_schema/pack.schema';
import { Logger } from '@nestjs/common';
import { ConfigPackLoaderService } from './config-pack-loader.service';
import { RuleEvaluatorService } from '../../rules/rule-evaluator.service';

/**
 * The guard against this repo's most repeated config-pack failure: a section is
 * added to the Zod schema, validates fine, and is then dropped on the way to the
 * database because nobody added it to the loader's `schema:` key list. It
 * happened to `entityTypes` (e8758da) and it is invisible — the pack loads
 * without an error and the section simply does not exist at runtime.
 *
 * So this test reads the loader's own source and asserts that every optional
 * top-level section in the Zod schema is named in it. It is a source-text
 * assertion rather than a behavioural one on purpose: instantiating the loader
 * needs a database, and the failure being defended against is a missing line of
 * code, which is exactly what a source assertion catches.
 */
describe('config pack schema ↔ loader parity', () => {
  const loaderSource = fs.readFileSync(
    path.resolve(__dirname, 'config-pack-loader.service.ts'),
    'utf-8',
  );

  // Keys the loader stores outside `schema` (they are columns on the entity) or
  // that it deliberately does not persist.
  const notInSchemaBlob = new Set([
    'code',
    'name',
    'description',
    'version',
    'vertical',
    'defaults',
    'uiConfig',
    // `extends` is a build-time instruction, not stored state: the loader
    // resolves the inheritance chain and stores the merged result, then drops
    // the key. Persisting it would invite a reader to re-resolve a pack that is
    // already resolved.
    'extends',
  ]);

  const sectionKeys = Object.keys(ConfigPackSchema.shape).filter(
    (k) => !notInSchemaBlob.has(k),
  );

  it.each(sectionKeys)(
    'loader persists the "%s" section',
    (key) => {
      // Matches `key: def.key ?? …` in the packData `schema` block.
      expect(loaderSource).toMatch(new RegExp(`\\b${key}:\\s*def\\.${key}\\b`));
    },
  );

  it('rejects a regulator that claims an adapter without naming one', () => {
    // The guard behind the availability field: "adapter" is a promise that
    // something resolvable exists, so it cannot be made without an adapterId.
    const base = {
      code: 'zz-immigration',
      name: 'Test pack',
      version: '1.0.0',
      vertical: 'immigration',
      country: 'ZZ',
      locales: ['en'],
    };

    const bad = safeValidateConfigPack({
      ...base,
      regulators: [
        { id: 'x', name: 'X', country: 'ZZ', availability: 'adapter' },
      ],
    });
    expect(bad.success).toBe(false);

    const good = safeValidateConfigPack({
      ...base,
      regulators: [
        { id: 'x', name: 'X', country: 'ZZ', availability: 'licence_required' },
      ],
    });
    expect(good.success).toBe(true);
  });

  it('has at least the sections the modules read at runtime', () => {
    // Named explicitly so deleting one from the Zod schema fails here rather
    // than silently reducing the it.each list to nothing.
    expect(sectionKeys).toEqual(
      expect.arrayContaining([
        'documentTypes',
        'entityTypes',
        'workflows',
        'prompts',
        'messaging',
      ]),
    );
  });
});

/**
 * Every pack on disk must validate. A pack that fails validation is skipped by
 * the loader with a logged error, which on a cold serverless boot nobody reads —
 * the observable symptom is a feature quietly having no configuration.
 */
describe('packs on disk', () => {
  const packsDir = path.resolve(__dirname, '../../../packages/config-packs');

  const files: string[] = [];
  for (const entry of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('_')) {
      for (const file of fs.readdirSync(path.join(packsDir, entry.name))) {
        if (file.endsWith('.json')) {
          files.push(path.join(packsDir, entry.name, file));
        }
      }
    }
  }

  /**
   * Every pack as the loader will actually store it — inheritance resolved.
   *
   * Checking raw files would assert that each country overlay restates its
   * vertical's prompts and entity types, which is precisely what the base pack
   * exists to stop it doing. What must hold is that the *resolved* pack is
   * complete.
   */
  const rawByCode = new Map<string, Record<string, unknown>>();
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    rawByCode.set(raw.code, raw);
  }

  const resolveFile = (file: string): Record<string, unknown> => {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (typeof raw.extends !== 'string') return raw;
    const base = rawByCode.get(raw.extends);
    if (!base) return raw;
    const merged = ConfigPackLoaderService.merge(base, raw) as Record<
      string,
      unknown
    >;
    delete merged.extends;
    return merged;
  };

  it('every fee and payment-plan atStep names a real workflow step (resolved)', () => {
    // The arrears gate keys on the step id; an id from a workflow the overlay
    // replaced is a gate that never fires. AU's wf_visa_matter once inherited
    // staged_482 pointing at 482-tss step ids for exactly this reason.
    for (const file of files) {
      const resolved = resolveFile(file);
      const parsed = safeValidateConfigPack(resolved);
      if (!parsed.success) continue; // the schema test below reports it
      expect({
        file: path.basename(file),
        dangling: ConfigPackLoaderService.danglingStepReferences(parsed.data),
      }).toEqual({ file: path.basename(file), dangling: [] });
    }
  });

  it('danglingStepReferences names the offending fee and stage', () => {
    const pack = safeValidateConfigPack({
      code: 'x',
      name: 'fixture',
      version: '1.0.0',
      vertical: 'immigration',
      locales: ['en'],
      workflows: [
        {
          id: 'wf',
          name: 'wf',
          entityType: 'case',
          steps: [
            { id: 'a', type: 'form', name: 'A' },
            { id: 'b', type: 'review', name: 'B' },
          ],
        },
      ],
      fees: [
        { key: 'f1', label: 'f1', kind: 'firm', amountMinor: 1, currency: 'AUD', basis: 'per_case', atStep: 'a' },
        { key: 'f2', label: 'f2', kind: 'firm', amountMinor: 1, currency: 'AUD', basis: 'per_case', atStep: 'zzz' },
      ],
      paymentPlans: [
        { key: 'p', label: 'p', type: 'stage_gated', stages: [{ atStep: 'b', portionBps: 5000 }, { atStep: 'nope', portionBps: 5000 }] },
      ],
    });
    expect(pack.success ? [] : pack.error.issues).toEqual([]);
    if (!pack.success) return;
    expect(ConfigPackLoaderService.danglingStepReferences(pack.data)).toEqual([
      "fees[f2].atStep 'zzz' matches no workflow step",
      "paymentPlans[p].stages.atStep 'nope' matches no workflow step",
    ]);
  });

  it('every shipped pack maps an identity field on every subject import', () => {
    // ADR 0011 §2.3. `ImportService.commit` writes whatever a mapping says, so
    // a mapping that targets `person`/`organization`/`lead` and points every
    // `to` at `verticalAttributes.*` imports a firm's entire client base as
    // rows with no name on the promoted columns — silently, discovered when
    // someone scrolls the client list. Both shipped packs are correct today;
    // this is what makes that a property of the system rather than luck.
    for (const file of files) {
      const resolved = resolveFile(file);
      const parsed = safeValidateConfigPack(resolved);
      if (!parsed.success) continue; // the schema test below reports it
      expect({
        file: path.basename(file),
        unnamed: ConfigPackLoaderService.unnamedSubjectMappings(parsed.data),
      }).toEqual({ file: path.basename(file), unnamed: [] });
    }
  });

  it('unnamedSubjectMappings names the offending mapping', () => {
    const pack = safeValidateConfigPack({
      code: 'x',
      name: 'fixture',
      version: '1.0.0',
      vertical: 'immigration',
      locales: ['en'],
      importMappings: [
        {
          key: 'good_csv',
          label: 'good',
          source: 'csv',
          targetEntityType: 'person',
          fields: [{ from: 'First Name', to: 'firstName' }],
        },
        {
          key: 'bad_csv',
          label: 'bad',
          source: 'csv',
          targetEntityType: 'person',
          fields: [
            { from: 'Passport', to: 'verticalAttributes.passportNumber' },
            { from: 'Nationality', to: 'verticalAttributes.nationality' },
          ],
        },
        {
          key: 'bad_leads',
          label: 'bad leads',
          source: 'csv',
          targetEntityType: 'lead',
          fields: [{ from: 'Source', to: 'verticalAttributes.source' }],
        },
      ],
    });
    expect(pack.success ? [] : pack.error.issues).toEqual([]);
    if (!pack.success) return;

    expect(ConfigPackLoaderService.unnamedSubjectMappings(pack.data)).toEqual([
      "importMappings[bad_csv] targets 'person' but maps no field to firstName, lastName, or email",
      "importMappings[bad_leads] targets 'lead' but maps no field to firstName, lastName, or email",
    ]);
  });

  it('accepts lastName or email alone — a walk-in client may have neither a first name nor an email', () => {
    // ADR 0011 §3 rejected "require email on every subject" as over-broad. Any
    // ONE of the three identity targets is enough; the check is about a
    // mapping that can only ever produce a blank, not about mandating a
    // particular field.
    for (const to of ['firstName', 'lastName', 'email']) {
      const pack = safeValidateConfigPack({
        code: 'x',
        name: 'fixture',
        version: '1.0.0',
        vertical: 'immigration',
        locales: ['en'],
        importMappings: [
          {
            key: 'm',
            label: 'm',
            source: 'csv',
            targetEntityType: 'organization',
            fields: [{ from: 'X', to }],
          },
        ],
      });
      if (!pack.success) throw new Error('fixture did not validate');
      expect(ConfigPackLoaderService.unnamedSubjectMappings(pack.data)).toEqual(
        [],
      );
    }
  });

  it("does not hold a GovX vendor mapping to a person's name shape", () => {
    // §7.2 — the stacking rule. `grc.json`'s `vendors_csv` targets `vendor`
    // and maps `legalName` into verticalAttributes deliberately: a vendor is a
    // company identified by a registered name, not a first/last pair. A check
    // that rejected it would break a correct GovernanceX pack for the sake of
    // an ImmiStack requirement.
    const pack = safeValidateConfigPack({
      code: 'x',
      name: 'fixture',
      version: '1.0.0',
      vertical: 'grc',
      locales: ['en'],
      importMappings: [
        {
          key: 'vendors_csv',
          label: 'vendors',
          source: 'csv',
          targetEntityType: 'vendor',
          fields: [{ from: 'Legal Name', to: 'verticalAttributes.legalName' }],
        },
      ],
    });
    if (!pack.success) throw new Error('fixture did not validate');
    expect(ConfigPackLoaderService.unnamedSubjectMappings(pack.data)).toEqual(
      [],
    );
  });

  it('the loader actually runs the check, not merely declares it', () => {
    // Same source-text guard the schema/loader parity block above uses, and
    // for the same reason: a validation function nobody calls is exactly the
    // "validates, stores, read by nobody" shape CLAUDE.md §4.1 warns about.
    const source = fs.readFileSync(
      path.resolve(__dirname, 'config-pack-loader.service.ts'),
      'utf-8',
    );
    expect(source).toMatch(
      /ConfigPackLoaderService\.unnamedSubjectMappings\(\s*result\.data,?\s*\)/,
    );
  });

  it('found packs to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s validates',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) {
        throw new Error(
          result.error.issues
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; '),
        );
      }
      expect(result.success).toBe(true);
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s ships a prompt library with one default per category',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const prompts = result.data.prompts ?? [];
      // A pack with no prompts is what made /ai/execute answer 500 for every
      // tenant. Every pack must carry a library.
      expect(prompts.length).toBeGreaterThan(0);

      const defaultsByCategory = new Map<string, number>();
      for (const p of prompts) {
        if (p.isCategoryDefault) {
          defaultsByCategory.set(
            p.category,
            (defaultsByCategory.get(p.category) ?? 0) + 1,
          );
        }
      }
      // Two defaults in one category makes the resolver's choice arbitrary.
      for (const [category, count] of defaultsByCategory) {
        expect(count).toBe(1);
      }

      const keys = prompts.map((p) => p.key);
      expect(new Set(keys).size).toBe(keys.length);
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s only references adapters that actually exist',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      // Read the ids off the adapter classes rather than hardcoding a list, so
      // adding an adapter does not need this test edited.
      const adapterDir = path.resolve(__dirname, '../../integrations/adapters');
      const registered = new Set(
        fs
          .readdirSync(adapterDir)
          .filter((f) => f.endsWith('.adapter.ts'))
          .flatMap((f) => {
            const src = fs.readFileSync(path.join(adapterDir, f), 'utf-8');
            const m = /readonly adapterId = '([^']+)'/.exec(src);
            return m ? [m[1]] : [];
          }),
      );

      // Both packs shipped regulators pointing at adapters that did not exist
      // — `au-vevo`, `uae-cbuae`, `refinitiv-worldcheck`, `dowjones-rnc`,
      // `finacle-core`, `uae-local-sanctions`. A dangling adapterId is
      // invisible until something resolves the regulator, gets `undefined`, and
      // fails as a missing capability rather than as a broken reference.
      //
      // A regulator with no adapter is legitimate — WorldCheck cannot exist in
      // code until a contract is signed — but it must say so via `availability`
      // rather than by naming an adapter that isn't there.
      for (const regulator of result.data.regulators ?? []) {
        if (regulator.availability === 'adapter') {
          expect(registered).toContain(regulator.adapterId);
        } else {
          expect(regulator.adapterId).toBeUndefined();
        }
      }

      // Same hazard in workflow steps that call an adapter — and here it is
      // not latent: this one executes.
      for (const workflow of result.data.workflows ?? []) {
        for (const step of workflow.steps) {
          if (step.apiAction) {
            expect(registered).toContain(step.apiAction.adapterId);
          }
        }
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s alert rules only reference things that exist',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const rules = result.data.alertRules ?? [];
      if (!rules.length) return;

      // Same class of defect as the dangling adapterIds: a rule that names a
      // role nobody holds, or a template that does not exist, fails at 3am
      // inside a sweep over a customer's records — and a rule that notifies
      // nobody is indistinguishable, from the outside, from a rule that never
      // matched.
      const roles = new Set((result.data.roles ?? []).map((r) => r.key));
      const templates = new Set(
        (result.data.messaging?.templates ?? []).map((t) => t.key),
      );

      // Read the entity types off the core enum rather than hardcoding them,
      // so adding one does not need this test edited. A rule scanning a type
      // core cannot store scans nothing, forever, silently.
      const entitySource = fs.readFileSync(
        path.resolve(__dirname, '../../crm/entities/universal-entity.entity.ts'),
        'utf-8',
      );
      const coreTypes = new Set(
        [...entitySource.matchAll(/^\s{2}[A-Z_]+ = '([a-z_]+)',$/gm)].map(
          (m) => m[1],
        ),
      );

      const ruleKeys = rules.map((r) => r.key);
      expect(new Set(ruleKeys).size).toBe(ruleKeys.length);

      for (const rule of rules) {
        expect(coreTypes).toContain(rule.entityType);

        for (const role of [
          ...(rule.notifyRoles ?? []),
          ...(rule.escalateToRoles ?? []),
        ]) {
          expect(roles).toContain(role);
        }

        if (rule.templateKey) expect(templates).toContain(rule.templateKey);

        // Escalating to nobody is a no-op that reads like a safety net.
        if (rule.escalateAfterHours !== null) {
          expect(rule.escalateToRoles.length).toBeGreaterThan(0);
        }
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s alert rules compile under the evaluator that will run them',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      // The pack schema types `when` as unknown — it has to, JsonLogic is
      // recursive and open-ended. So the only thing standing between a typo
      // and a rule that silently never matches is this: compile every
      // authored rule with the same evaluator the sweep uses.
      const evaluator = new RuleEvaluatorService();
      for (const rule of result.data.alertRules ?? []) {
        const check = evaluator.validate(rule.when);
        if (!check.valid) {
          throw new Error(`alertRules.${rule.key}: ${check.reason}`);
        }
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s relationships link entity types core can actually store',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const relationships = result.data.relationships ?? [];
      if (!relationships.length) return;

      const entitySource = fs.readFileSync(
        path.resolve(__dirname, '../../crm/entities/universal-entity.entity.ts'),
        'utf-8',
      );
      const coreTypes = new Set(
        [...entitySource.matchAll(/^\s{2}[A-Z_]+ = '([a-z_]+)',$/gm)].map(
          (m) => m[1],
        ),
      );
      // Types with no lifecycle can never be "still open", so a blocking
      // relation pointing at one blocks nothing — it reads like a dependency
      // and behaves like a note.
      const workable = new Set([
        'case',
        'obligation',
        'breach',
        'lead',
        'vendor',
        'control_test',
        'risk_scenario',
        'milestone',
        'rfi',
        'screening_match',
        'sar',
      ]);

      const keys = relationships.map((r) => r.key);
      expect(new Set(keys).size).toBe(keys.length);

      for (const relation of relationships) {
        expect(coreTypes).toContain(relation.fromType);
        expect(coreTypes).toContain(relation.toType);
        if (relation.blocksCompletion) {
          expect(workable).toContain(relation.toType);
        }
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s scoring models produce a band for every reachable score',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const models = result.data.scoringModels ?? [];
      if (!models.length) return;

      const evaluator = new RuleEvaluatorService();

      for (const model of models) {
        for (const factor of model.factors) {
          const check = evaluator.validate(factor.when);
          if (!check.valid) {
            throw new Error(
              `scoringModels.${model.key}.${factor.key}: ${check.reason}`,
            );
          }
        }

        if (!model.bands.length) continue;

        // A record that matches nothing still gets a score — the floor, which
        // is zero when every weight is positive and negative when penalties
        // exist. A band set that does not cover it leaves the commonest case
        // (a brand-new record) unbanded, which reads in a UI as broken.
        const floor = model.factors
          .filter((f) => f.weight < 0)
          .reduce((sum, f) => sum + f.weight, 0);
        const lowest = Math.min(...model.bands.map((b) => b.minScore));
        expect(lowest).toBeLessThanOrEqual(floor);

        const bandKeys = model.bands.map((b) => b.key);
        expect(new Set(bandKeys).size).toBe(bandKeys.length);
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s fees and payment plans are chargeable as authored',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const fees = result.data.fees ?? [];
      const plans = result.data.paymentPlans ?? [];
      if (!fees.length && !plans.length) return;

      // Every step id the pack's workflows actually define. A fee or a stage
      // pinned to a step that does not exist is never collected and never
      // gates anything — the same dangling-reference class as the adapter ids.
      const steps = new Set(
        (result.data.workflows ?? []).flatMap((w) => w.steps.map((s) => s.id)),
      );

      const feeKeys = fees.map((f) => f.key);
      expect(new Set(feeKeys).size).toBe(feeKeys.length);

      for (const fee of fees) {
        expect(fee.currency).toMatch(/^[A-Z]{3}$/);
        // Money is minor units and integral. A fractional cent in a regulated
        // ledger is a reportable incident, not a rounding preference.
        expect(Number.isInteger(fee.amountMinor)).toBe(true);
        if (fee.atStep) expect(steps).toContain(fee.atStep);
        // A government charge that is refundable is almost always an
        // authoring slip — regulators do not refund lodgement fees.
        if (fee.kind === 'government') expect(fee.refundable).toBe(false);
      }

      for (const plan of plans) {
        if (plan.type !== 'stage_gated') continue;

        expect(plan.stages.length).toBeGreaterThan(0);
        const total = plan.stages.reduce((sum, s) => sum + s.portionBps, 0);
        // The expander refuses these at runtime; catching it here means a
        // pack author finds out at review rather than a client finds out from
        // an invoice for 90% of the fee.
        expect(total).toBe(10_000);

        for (const stage of plan.stages) expect(steps).toContain(stage.atStep);
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s messaging sequences only reference templates that exist, and can stop',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const sequences = result.data.messaging?.sequences ?? [];
      if (!sequences.length) return;

      const templates = new Map(
        (result.data.messaging?.templates ?? []).map((t) => [t.key, t]),
      );
      const evaluator = new RuleEvaluatorService();

      // Everything the sequence runner can put in a template. A template that
      // declares more than this sends a client a literal `{{uploadUrl}}` —
      // the runner reports it, but reporting it after delivery is late.
      const supplied = new Set([
        'firstName',
        'lastName',
        'firmName',
        'entityId',
        'entityType',
        'dueDate',
      ]);

      for (const sequence of sequences) {
        expect(evaluator.validate(sequence.trigger.when).valid).toBe(true);
        if (sequence.stopWhen) {
          // The dangerous one: a sequence with an uncompilable stop condition
          // enrols correctly and then never stops.
          expect(evaluator.validate(sequence.stopWhen).valid).toBe(true);
        }

        for (const step of sequence.steps) {
          const template = templates.get(step.templateKey);
          expect(template).toBeDefined();
          for (const variable of template!.variables) {
            expect(supplied).toContain(variable);
          }
          if (step.when) {
            expect(evaluator.validate(step.when).valid).toBe(true);
          }
        }
      }
    },
  );

  it.each(files.map((f) => [path.basename(path.dirname(f)) + '/' + path.basename(f), f]))(
    '%s ships message templates with unique keys and declared variables',
    (_label, file) => {
      const result = safeValidateConfigPack(
        resolveFile(file),
      );
      if (!result.success) throw new Error('pack did not validate');

      const templates = result.data.messaging?.templates ?? [];
      expect(templates.length).toBeGreaterThan(0);

      const keys = templates.map((t) => t.key);
      expect(new Set(keys).size).toBe(keys.length);

      for (const t of templates) {
        // Every `{{placeholder}}` actually used must be declared, or a caller
        // has no way to know what to pass and the recipient gets a literal
        // `{{firstName}}`.
        const used = new Set(
          [...`${t.subject}\n${t.body}`.matchAll(/{{(\w+)}}/g)].map(
            (m) => m[1],
          ),
        );
        for (const name of used) {
          expect(t.variables).toContain(name);
        }
      }
    },
  );
});

/**
 * The behavioural half of the parity guard: a pack carrying every Layer 4
 * section is loaded through the real loader and the persisted row is inspected.
 *
 * The source-text test above catches a *missing key*. This one catches the
 * subtler version of the same bug — a key that is present but arrives empty, or
 * a nested block that is flattened on the way through. `entityTypes` was
 * stripped twice (e8758da) and neither strip was an error; the pack loaded
 * cleanly and the section simply was not there afterwards.
 *
 * No database: the repository is a stub and `runAsSystem` is AsyncLocalStorage
 * only, so what is asserted is exactly the object the loader hands to TypeORM.
 */
describe('a pack with every section survives load → persisted row', () => {
  // Deliberately terse but *non-empty* everywhere: the failure being defended
  // against turns a populated section into `[]`, which an emptiness check
  // would not notice.
  const fullPack = {
    code: 'zz-immigration',
    name: 'Round-trip test pack',
    version: '9.9.9',
    vertical: 'immigration',
    country: 'ZZ',
    locales: ['en'],
    roles: [{ key: 'agent', label: 'Agent', permissions: ['case:read'] }],
    documentTypes: [
      { key: 'passport', label: 'Passport', acceptedFormats: ['pdf', 'jpg'] },
    ],
    entityTypes: [{ type: 'case', label: 'Case', pluralLabel: 'Cases' }],
    kpis: [{ key: 'open_cases', label: 'Open cases', unit: 'count' }],
    prompts: [
      {
        key: 'summarise',
        category: 'entity_analysis',
        prompt: 'Summarise the following entity for a case officer: {{INPUT}}',
        isCategoryDefault: true,
      },
    ],
    messaging: {
      templates: [
        {
          key: 'welcome',
          name: 'Welcome',
          channel: 'email',
          subject: 'Hello {{name}}',
          body: 'Hello {{name}}',
          variables: ['name'],
        },
      ],
      sequences: [
        {
          key: 'chase_docs',
          label: 'Chase documents',
          trigger: { entityType: 'case', when: { var: 'awaitingDocuments' } },
          steps: [{ templateKey: 'welcome', afterHours: 24 }],
        },
      ],
    },
    rules: [
      { key: 'is_minor', label: 'Applicant is a minor', when: { '<': [{ var: 'age' }, 18] } },
    ],
    alertRules: [
      {
        key: 'visa_expiring',
        label: 'Visa expiring',
        entityType: 'case',
        when: { '<': [{ var: 'visaExpiry_daysUntil' }, 30] },
      },
    ],
    fees: [
      {
        key: 'gov_482',
        label: 'Subclass 482 charge',
        kind: 'government',
        amountMinor: 130000,
        currency: 'AUD',
      },
    ],
    paymentPlans: [{ key: 'upfront', label: 'Pay upfront', type: 'upfront' }],
    scoringModels: [
      {
        key: 'lead_score',
        label: 'Lead score',
        entityType: 'lead',
        factors: [
          { key: 'has_sponsor', label: 'Has sponsor', when: { var: 'sponsorId' }, weight: 10 },
        ],
      },
    ],
    relationships: [
      {
        key: 'blocks',
        label: 'Blocks',
        fromType: 'task',
        toType: 'task',
        blocksCompletion: true,
      },
    ],
    navigation: [{ key: 'cases', label: 'Cases', path: '/cases' }],
    dashboards: [
      {
        key: 'staff_home',
        label: 'Staff home',
        widgets: [
          { key: 'open', label: 'Open', type: 'count', source: 'case' },
        ],
      },
    ],
    importMappings: [
      {
        key: 'leads_csv',
        label: 'Leads CSV',
        source: 'csv',
        targetEntityType: 'lead',
        fields: [{ from: 'Email', to: 'email', required: true }],
      },
    ],
    documentTemplates: [
      {
        key: 'cost_agreement',
        label: 'Cost agreement',
        documentTypeKey: 'cost_agreement',
        requires: ['client.firstName'],
        blocks: [
          { type: 'heading', text: 'Cost agreement', level: 1 },
          { type: 'paragraph', text: 'Prepared for {{client.firstName}}.' },
          { type: 'signature', signatories: ['Client'] },
        ],
      },
    ],
  };

  let saved: Record<string, any> | undefined;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-packs-'));
    fs.mkdirSync(path.join(tmpDir, 'zz'));
    fs.writeFileSync(
      path.join(tmpDir, 'zz', 'immigration.json'),
      JSON.stringify(fullPack),
    );

    const repo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((x: Record<string, any>) => x),
      save: jest.fn((x: Record<string, any>) => {
        saved = x;
        return Promise.resolve(x);
      }),
    };

    const service = new ConfigPackLoaderService(repo as any);
    // The directory is resolved at construction from a fixed candidate list;
    // this is the only seam for pointing it at a fixture.
    (service as unknown as { packsDir: string }).packsDir = tmpDir;

    const report = await service.reload();
    // If the pack failed validation the loader skips it and logs — which is the
    // silent mode this whole file exists to make loud.
    expect(report.errors).toEqual([]);
    expect(report.inserted).toBe(1);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const arrays = [
    'roles',
    'documentTypes',
    'entityTypes',
    'kpis',
    'prompts',
    'rules',
    'alertRules',
    'fees',
    'paymentPlans',
    'scoringModels',
    'relationships',
    'navigation',
    'dashboards',
    'importMappings',
    'documentTemplates',
  ];

  it.each(arrays)('persists a non-empty "%s"', (key) => {
    expect(saved?.schema?.[key]).toHaveLength(1);
  });

  it('persists messaging templates and sequences', () => {
    expect(saved?.schema?.messaging?.templates).toHaveLength(1);
    expect(saved?.schema?.messaging?.sequences).toHaveLength(1);
  });

  it('keeps json-logic conditions intact rather than stringifying them', () => {
    // A `when` is `z.unknown()`, so nothing in the schema would object if it
    // arrived as "[object Object]". The evaluators cannot compile that.
    expect(saved?.schema?.alertRules?.[0].when).toEqual({
      '<': [{ var: 'visaExpiry_daysUntil' }, 30],
    });
    expect(saved?.schema?.rules?.[0].when).toEqual({ '<': [{ var: 'age' }, 18] });
  });

  it('applies schema defaults on the way through', () => {
    // Defaults are applied by Zod at parse time, so an author who omits
    // `cooldownHours` still gets one rather than `undefined` reaching a job
    // that multiplies by it.
    expect(saved?.schema?.alertRules?.[0].cooldownHours).toBe(24);
    expect(saved?.schema?.alertRules?.[0].severity).toBe('warning');
    expect(saved?.schema?.fees?.[0].basis).toBe('per_case');
  });
});

/**
 * Owen's gate, 2026-12-17: 20 conditions in the immigration packs read
 * `matter.subclass`, which no entity type declares and nothing writes. The
 * loader now names every condition variable that is not a declared field of
 * the entity type it applies to, a promoted column, or the pack's own
 * stage/client attribute. A WARNING, not a refusal: the GRC packs fail it
 * (`screening.riskLevel` is read by two transitions and declared by no GRC
 * entity type), and GRC packs are not to be changed in this round.
 */
describe('ConfigPackLoaderService.undeclaredConditionVariables', () => {
  const base = {
    code: 'demo', name: 'Demo', version: '1.0.0', vertical: 'immigration', locales: ['en'],
    entityTypes: [{ type: 'case', label: 'Case', fields: [{ key: 'visaSubclass', label: 'Subclass', type: 'text' }, { key: 'lodgedAt', label: 'Lodged', type: 'date' }] }],
  };

  it('names the pack, the path and the variable', () => {
    const out = ConfigPackLoaderService.undeclaredConditionVariables({
      ...base,
      documentTypes: [{ key: 'coe', label: 'CoE', appliesWhen: { in: [{ var: 'matter.subclass' }, ['500']] } }],
      alertRules: [{ key: 'late', label: 'Late', entityType: 'case', when: { '>': [{ var: 'courseEnd_daysSince' }, 1] } }],
      workflows: [{ id: 'wf', name: 'WF', entityType: 'case', steps: [{ id: 'a', name: 'A', type: 'x', transitions: [{ to: 'b', label: 'B', condition: "matter.subclass in ['500']" }] }] }],
      rules: [{ key: 'r', label: 'R', when: { '==': [{ var: 'applicant.age' }, 1] } }],
    } as any);
    expect(out).toEqual([
      "demo: documentTypes[coe].appliesWhen reads 'matter.subclass', not a declared field",
      "demo: rules[r].when reads 'applicant.age', not a declared field",
      "demo: alertRules[late].when reads 'courseEnd_daysSince', not a declared field of 'case'",
      "demo: workflows[wf].steps[a].transitions[->b].condition reads 'matter.subclass', not a declared field of 'case'",
    ]);
  });

  it('accepts declared fields, their date derivatives, promoted columns and the pack stage attribute', () => {
    expect(
      ConfigPackLoaderService.undeclaredConditionVariables({
        ...base,
        documentTypes: [{ key: 'x', label: 'X', appliesWhen: { and: [{ in: [{ var: 'visaSubclass' }, ['500']] }, { '!=': [{ var: 'status' }, 'closed'] }] } }],
        alertRules: [{ key: 'a', label: 'A', entityType: 'case', when: { and: [{ '<': [{ var: 'lodgedAt_daysSince' }, 3] }, { '==': [{ var: 'matter.stage' }, 'x'] }, { '<': [{ var: 'dueDate_daysUntil' }, 1] }] } }],
        workflows: [{ id: 'wf', name: 'WF', entityType: 'case', stageAttribute: 'matter.stage', steps: [] }],
      } as any),
    ).toEqual([]);
  });

  it('on the shipped packs: GRC is caught (hence a warning), and no immigration pack reads a subclass path it does not declare', async () => {
    const rows = new Map<string, any>();
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const report = await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    expect(report.errors).toEqual([]);
    expect(rows.size).toBe(10);
    const findings = [...rows.values()].flatMap((r) =>
      ConfigPackLoaderService.undeclaredConditionVariables({ ...r.schema, code: r.code }),
    );
    expect(findings.filter((f) => f.startsWith('grc:'))).toEqual([
      "grc: workflows[aml-customer-onboarding].steps[initial_screening].transitions[->document_collection].condition reads 'screening.riskLevel', not a declared field of 'case'",
      "grc: workflows[aml-customer-onboarding].steps[initial_screening].transitions[->enhanced_due_diligence].condition reads 'screening.riskLevel', not a declared field of 'case'",
    ]);
    expect(findings.filter((f) => /subclass/i.test(f))).toEqual([]);
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/grc: .*'screening\.riskLevel'/);
    expect(logged).toMatch(/au-immigration: .*'applicant\.age'/);
    warn.mockRestore();
  });
});

/**
 * ADR 0035 D4a (A2): `mergeArrays` must never collapse base elements that share
 * an identity. Measured 2026-12-18: an empty overlay `blocks` array, or an
 * overlay block naming a type the base uses twice, mapped every same-type base
 * block onto the last one, so the base tax invoice printed "Total" twice and
 * lost its "Issued to" block.
 */
describe('ConfigPackLoaderService.merge: arrays whose base repeats an identity (ADR 0035 D4a)', () => {
  const base = {
    documentTemplates: [
      {
        key: 'tax_invoice',
        label: 'Tax invoice',
        blocks: [
          { type: 'heading', text: 'Tax invoice' },
          { type: 'keyValue', rows: [{ label: 'Issued to', value: '{{client.fullName}}' }] },
          { type: 'table', columns: [] },
          { type: 'keyValue', rows: [{ label: 'Total', value: '{{paymentsTotal}}' }] },
        ],
      },
    ],
  };
  const merged = (overlay: Record<string, unknown>) =>
    ConfigPackLoaderService.merge(base as Record<string, unknown>, overlay) as typeof base;

  it('an empty overlay array returns the base unchanged', () => {
    const out = merged({ documentTemplates: [{ key: 'tax_invoice', blocks: [] }] });
    expect(out.documentTemplates[0].blocks).toEqual(base.documentTemplates[0].blocks);
  });

  it('an overlay that sends no blocks key keeps the base blocks (the AU header case)', () => {
    const out = merged({ documentTemplates: [{ key: 'tax_invoice', header: 'ABN {{x}}' }] });
    expect(out.documentTemplates[0].blocks).toEqual(base.documentTemplates[0].blocks);
    expect((out.documentTemplates[0] as any).header).toBe('ABN {{x}}');
  });

  it('an overlay element naming an identity the base holds twice fails the load ("ambiguous identity")', () => {
    expect(() =>
      merged({ documentTemplates: [{ key: 'tax_invoice', blocks: [{ type: 'keyValue', rows: [] }] }] }),
    ).toThrow(/ambiguous identity.*type:keyValue/);
  });

  it('an overlay element naming an identity the base holds once still merges into it, in place', () => {
    const out = merged({ documentTemplates: [{ key: 'tax_invoice', blocks: [{ type: 'heading', text: 'Invoice' }] }] });
    expect(out.documentTemplates[0].blocks.map((b: any) => b.text ?? b.type)).toEqual([
      'Invoice',
      'keyValue',
      'table',
      'keyValue',
    ]);
    expect(out.documentTemplates[0].blocks[1]).toEqual(base.documentTemplates[0].blocks[1]);
    expect(out.documentTemplates[0].blocks[3]).toEqual(base.documentTemplates[0].blocks[3]);
  });

  it('a new identity is appended, and the base is never mutated', () => {
    const snapshot = JSON.stringify(base);
    const out = merged({ documentTemplates: [{ key: 'tax_invoice', blocks: [{ type: 'signature' }] }] });
    expect(out.documentTemplates[0].blocks).toHaveLength(5);
    expect(JSON.stringify(base)).toBe(snapshot);
  });

  it('every shipped pack resolves, and every base template keeps its blocks unless the overlay replaced the template', () => {
    const packsDir = path.resolve(__dirname, '../../../packages/config-packs');
    const raws = new Map<string, any>();
    for (const d of ['verticals', 'countries']) {
      for (const f of fs.readdirSync(path.join(packsDir, d))) {
        const r = JSON.parse(fs.readFileSync(path.join(packsDir, d, f), 'utf-8'));
        raws.set(r.code, r);
      }
    }
    for (const raw of raws.values()) {
      if (typeof raw.extends !== 'string') continue;
      const parent = raws.get(raw.extends);
      const out = ConfigPackLoaderService.merge(parent, raw) as any;
      for (const t of parent.documentTemplates ?? []) {
        const overlayT = (raw.documentTemplates ?? []).find((x: any) => x.key === t.key);
        if (overlayT?.blocks !== undefined) continue;
        const resolved = out.documentTemplates.find((x: any) => x.key === t.key);
        expect({ pack: raw.code, template: t.key, blocks: resolved.blocks }).toEqual({
          pack: raw.code,
          template: t.key,
          blocks: t.blocks,
        });
      }
    }
  });
});
