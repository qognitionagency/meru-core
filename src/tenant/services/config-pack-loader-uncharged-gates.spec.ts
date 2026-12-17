import { Logger } from '@nestjs/common';
import { ConfigPackLoaderService } from './config-pack-loader.service';

/**
 * ADR 0036 D3.1 item 6: a step armed by `paymentGate: true` that no `fees[]`
 * entry and no `paymentPlans[].stages[]` entry names is still refused until a
 * charge is raised by hand or waived. The loader WARNS, naming such steps; it
 * does not refuse the pack (refusing would stop the AU pack loading today).
 */
describe('loader warning: gated steps with nothing declared to charge (ADR 0036 D3.1 item 6)', () => {
  const repo = () => {
    const rows = new Map<string, any>();
    return {
      rows,
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    };
  };

  it('names exactly apf on the shipped AU pack, and the pack still loads', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const r = repo();
    const report = await new ConfigPackLoaderService(r as any).reload();
    expect(report.errors).toEqual([]);
    expect(r.rows.get('au-immigration')).toBeDefined();
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('no fee or plan stage'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('au-immigration');
    expect(lines[0]).toContain('wf_visa_matter.apf');
    expect(lines[0]).not.toContain('signup_payment');
    expect(lines[0]).not.toContain('lodgement_fee');
    warn.mockRestore();
  });

  it('a pack with no gated step (every GRC pack) yields nothing', () => {
    expect(
      ConfigPackLoaderService.unchargedGatedSteps({
        workflows: [{ id: 'wf_obligation', entityType: 'obligation', steps: [{ id: 'identified' }] }],
      } as any),
    ).toEqual([]);
  });

  it('a fee or a plan stage naming the step clears it', () => {
    const pack = (extra: Record<string, unknown>) =>
      ({
        workflows: [
          { id: 'wf', entityType: 'case', stageAttribute: 's', steps: [{ id: 'a', paymentGate: true }, { id: 'b', paymentGate: true }] },
        ],
        ...extra,
      }) as any;
    expect(ConfigPackLoaderService.unchargedGatedSteps(pack({}))).toEqual(['wf.a', 'wf.b']);
    expect(
      ConfigPackLoaderService.unchargedGatedSteps(
        pack({ fees: [{ key: 'f', atStep: 'a' }], paymentPlans: [{ key: 'p', stages: [{ atStep: 'b' }] }] }),
      ),
    ).toEqual([]);
  });
});
