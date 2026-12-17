import { PackRuleService } from './pack-rule.service';
import { RuleEvaluatorService } from './rule-evaluator.service';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';

/**
 * Owen, before `main`: the VAC compliance rule never fired. The shipped
 * `rules[]` entry and its `alertRules[]` twin read a top-level `stage` and
 * compared it with "submitted / additional_info / granted / refused". ImmiStack
 * writes the stage at `matter.stage` (the path the AU workflow's
 * `stageAttribute` binds), in the step-id vocabulary of `wf_visa_matter`. So
 * the rule was always `skipped` and the alert never matched.
 *
 * Evaluated here against the SHIPPED packs, on a record shaped exactly as
 * ImmiStack writes it. The set of stages that should trip it is read from the
 * pack's own `atOrAfterSubmission` flags, so the rule and the flags cannot
 * drift apart unseen.
 */
// FOLLOW-UP: these step ids are the AU overlay's (`wf_visa_matter`); move the rule, the alert and the lock into `countries/au-immigration.json` before a second country ships.
describe('Shipped VAC rule reads the stage where ImmiStack writes it', () => {
  async function stored() {
    const rows = new Map<string, any>();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    return rows;
  }

  const record = (matter: Record<string, unknown>, vacStatus?: string) => ({
    id: 'matter-1',
    type: 'case',
    status: 'open',
    subjectEmail: 'applicant@example.test',
    assignedTo: 'staff-1',
    verticalAttributes: {
      matter: { clientId: 'person-1', ...matter },
      ...(vacStatus !== undefined ? { vacStatus } : {}),
    },
  });

  let rows: Map<string, any>;
  let submittedSteps: string[];
  let preSubmissionSteps: string[];
  beforeAll(async () => {
    rows = await stored();
    const wf = rows
      .get('au-immigration')
      .schema.workflows.find((w: any) => w.stageAttribute === 'matter.stage');
    // `closed` is flagged at-or-after-submission in the pack, but a matter
    // can be closed WITHOUT ever being lodged (withdrawn). Owen: it must not
    // trip a rule about lodgement. A `matter.lodgedAt` condition cannot
    // distinguish the two either: the evaluator skips the whole rule when
    // any named variable is missing, and nothing writes `lodgedAt` today.
    submittedSteps = wf.steps
      .filter((s: any) => s.atOrAfterSubmission && s.id !== 'closed')
      .map((s: any) => s.id);
    preSubmissionSteps = wf.steps.filter((s: any) => !s.atOrAfterSubmission).map((s: any) => s.id);
    expect(submittedSteps.length).toBeGreaterThan(0);
  });

  const RULE = 'vac_unverified_at_or_beyond_lodgement';
  const ALERT = 'vac_unverified_after_lodgement';

  describe.each(['immigration', 'au-immigration'])('pack %s', (code) => {
    const service = () =>
      new PackRuleService(
        {
          sectionWithPack: async () => ({
            pack: { code, version: rows.get(code).version },
            section: rows.get(code).schema.rules,
          }),
        } as any,
        new RuleEvaluatorService(),
      );
    const alert = () => rows.get(code).schema.alertRules.find((a: any) => a.key === ALERT);

    it('reports a violation at every step the pack flags as at or after submission, VAC unverified', async () => {
      for (const stage of submittedSteps) {
        const report = await service().evaluate('immigration', record({ stage }, 'unpaid'));
        expect(report.violations.map((v) => v.key)).toContain(RULE);
        expect(new RuleEvaluatorService().matches(alert().when, record({ stage }, 'unpaid'))).toBe(true);
      }
    });

    it('no violation before submission, or once VAC is verified', async () => {
      for (const stage of preSubmissionSteps) {
        const report = await service().evaluate('immigration', record({ stage }, 'unpaid'));
        expect(report.violations.map((v) => v.key)).not.toContain(RULE);
      }
      const verified = await service().evaluate('immigration', record({ stage: submittedSteps[0] }, 'verified'));
      expect(verified.violations.map((v) => v.key)).not.toContain(RULE);
      expect(verified.skipped.map((s) => s.key)).not.toContain(RULE);
    });

    it('closed (possibly withdrawn before lodgement) with VAC unverified: no violation, no alert', async () => {
      const report = await service().evaluate('immigration', record({ stage: 'closed' }, 'unpaid'));
      expect(report.violations.map((v) => v.key)).not.toContain(RULE);
      expect(new RuleEvaluatorService().matches(alert().when, record({ stage: 'closed' }, 'unpaid'))).toBe(false);
    });

    it('stage absent: skipped (unknown), never passed, and the alert does not fire', async () => {
      const report = await service().evaluate('immigration', record({}, 'unpaid'));
      expect(report.skipped.map((s) => s.key)).toContain(RULE);
      expect(report.violations.map((v) => v.key)).not.toContain(RULE);
      expect(new RuleEvaluatorService().matches(alert().when, record({}, 'unpaid'))).toBe(false);
    });

    it('no shipped rule or alert rule reads a top-level `stage`', () => {
      const schema = rows.get(code).schema;
      const text = JSON.stringify([schema.rules ?? [], schema.alertRules ?? []]);
      expect(text).not.toMatch(/"var":\s*"stage"/);
    });
  });

  it('a database already holding this branch\'s previous versions upgrades, and every immigration pack carries the fix', async () => {
    // The versions now on `staging` (2.12.0 / 2.10.0 / 2.6.0): they carry
    // the `closed` step in the rule and the old lock path, so they must upgrade.
    const previous: Record<string, string> = {
      immigration: '2.12.0',
      'au-immigration': '2.10.0',
      'ca-immigration': '2.6.0',
      'uk-immigration': '2.6.0',
      'nz-immigration': '2.6.0',
    };
    const seeded = new Map<string, any>(
      Object.entries(previous).map(([code, version]) => [code, { code, version, schema: { rules: [], entityTypes: [] } }]),
    );
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => seeded.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (seeded.set(x.code, x), x),
    } as any).reload();
    for (const code of Object.keys(previous)) {
      const rule = seeded.get(code).schema.rules.find((r: any) => r.key === RULE);
      expect([code, JSON.stringify(rule?.when)]).toEqual([code, expect.stringContaining('matter.stage')]);
      expect([code, JSON.stringify(rule?.when)]).not.toEqual([code, expect.stringContaining('closed')]);
      const lock = seeded
        .get(code)
        .schema.entityTypes.find((e: any) => e.type === 'case')
        .fields.find((f: any) => f.key === 'vacSettlementMode').lockedWhen;
      expect([code, JSON.stringify(lock)]).toEqual([code, expect.stringContaining('matter.stage')]);
    }
  });
});

