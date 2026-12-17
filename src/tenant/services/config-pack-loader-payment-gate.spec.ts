import { ConfigPackLoaderService } from './config-pack-loader.service';

/**
 * ADR 0030 D1 — the loader refuses a resolved pack whose payment-gate
 * declaration the gate could not read: a gated step with no `stageAttribute`
 * for its entity type, or two workflows for one type disagreeing on
 * `stageAttribute` / `clientAttribute`. Fails at load, not silently at
 * runtime — the same shape and failure direction as `danglingStepReferences`.
 */
describe('ConfigPackLoaderService.stageBindingProblems (ADR 0030 D1, D1a)', () => {
  const problems = (workflows: unknown[]) =>
    ConfigPackLoaderService.stageBindingProblems({ workflows } as any);

  it('accepts a pack with no gate at all (every GRC pack)', () => {
    expect(
      problems([
        { id: 'wf_ob', entityType: 'obligation', steps: [{ id: 'a', type: 'review' }] },
      ]),
    ).toEqual([]);
    expect(ConfigPackLoaderService.stageBindingProblems({} as any)).toEqual([]);
  });

  it('accepts a gated step whose type declares a stageAttribute', () => {
    expect(
      problems([
        {
          id: 'wf_visa_matter',
          entityType: 'case',
          stageAttribute: 'matter.stage',
          clientAttribute: 'matter.clientId',
          steps: [{ id: 'signup_payment', type: 'payment', paymentGate: true }],
        },
        // a second workflow for the same type, binding stated once is enough
        { id: 'wf_student_500', entityType: 'case', steps: [{ id: 'payment', type: 'payment' }] },
      ]),
    ).toEqual([]);
  });

  it('refuses a gated step when no workflow for its type declares stageAttribute', () => {
    const out = problems([
      {
        id: 'wf_visa_matter',
        entityType: 'case',
        steps: [{ id: 'signup_payment', type: 'payment', paymentGate: true }],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/wf_visa_matter/);
    expect(out[0]).toMatch(/signup_payment/);
    expect(out[0]).toMatch(/stageAttribute/);
  });

  it('refuses two workflows for one type that disagree on stageAttribute', () => {
    const out = problems([
      { id: 'a', entityType: 'case', stageAttribute: 'matter.stage', steps: [] },
      { id: 'b', entityType: 'case', stageAttribute: 'stage', steps: [] },
    ]);
    expect(out.join(' ')).toMatch(/case.*stageAttribute/);
  });

  it('refuses two workflows for one type that disagree on clientAttribute', () => {
    const out = problems([
      { id: 'a', entityType: 'case', stageAttribute: 's', clientAttribute: 'matter.clientId', steps: [] },
      { id: 'b', entityType: 'case', stageAttribute: 's', clientAttribute: 'clientId', steps: [] },
    ]);
    expect(out.join(' ')).toMatch(/case.*clientAttribute/);
  });

  it('does not compare workflows of different entity types', () => {
    expect(
      problems([
        { id: 'a', entityType: 'case', stageAttribute: 'matter.stage', steps: [] },
        { id: 'b', entityType: 'lead', stageAttribute: 'lead.stage', steps: [] },
      ]),
    ).toEqual([]);
  });

  // ── D1a (Kyle, 2026-12-17): `atOrAfterSubmission` ───────────────────────

  it('refuses an atOrAfterSubmission step when no workflow for its type declares stageAttribute', () => {
    const out = problems([
      { id: 'wf_sub', entityType: 'case', steps: [{ id: 'decision', atOrAfterSubmission: true }] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/wf_sub/);
    expect(out[0]).toMatch(/decision/);
    expect(out[0]).toMatch(/atOrAfterSubmission/);
    expect(out[0]).toMatch(/stageAttribute/);
  });

  it('refuses one step id flagged in one stage-binding workflow and not in another', () => {
    const out = problems([
      {
        id: 'a', entityType: 'case', stageAttribute: 'matter.stage',
        steps: [{ id: 'decision', atOrAfterSubmission: true }],
      },
      { id: 'b', entityType: 'case', stageAttribute: 'matter.stage', steps: [{ id: 'decision' }] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/'case'/);
    expect(out[0]).toMatch(/decision/);
    expect(out[0]).toMatch(/atOrAfterSubmission/);
  });

  it('accepts the same step id flagged consistently, and unflagged ids in a non-binding workflow', () => {
    expect(
      problems([
        { id: 'a', entityType: 'case', stageAttribute: 's', steps: [{ id: 'decision', atOrAfterSubmission: true }] },
        { id: 'b', entityType: 'case', stageAttribute: 's', steps: [{ id: 'decision', atOrAfterSubmission: true }] },
        { id: 'c', entityType: 'case', steps: [{ id: 'decision' }] },
      ]),
    ).toEqual([]);
  });

  it('every shipped pack still loads (AU 2.11.0 included)', async () => {
    const rows = new Map<string, any>();
    const repo = {
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    };
    const report = await new ConfigPackLoaderService(repo as any).reload();
    expect(report.errors).toEqual([]);
    expect(rows.get('au-immigration')?.version).toBe('2.11.0');
    expect(rows.size).toBeGreaterThanOrEqual(10);
  });

  it('is called by the loader next to the atStep check', () => {
    // Same guard style as config-pack-loader.service.spec.ts: the loader's
    // own source must call it and `continue` on a problem.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(
      require('path').join(__dirname, 'config-pack-loader.service.ts'),
      'utf8',
    );
    expect(src).toMatch(
      /ConfigPackLoaderService\.stageBindingProblems\(\s*result\.data,?\s*\)/,
    );
  });
});
