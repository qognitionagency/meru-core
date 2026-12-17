import { BrandingService } from './branding.service';

/**
 * ADR 0035 D3 compatibility (stacking rule): `BrandingService.get()
 * .onboardingComplete`, which GovX also reads, is `completedAt IS NOT NULL OR
 * settings.branding.onboardingComplete = true`. A firm that finishes through
 * `POST /tenant/onboarding/complete` is not sent back into the old wizard, and
 * a GRC tenant with no onboarding row reads exactly what it read before.
 */
describe('BrandingService.get().onboardingComplete (ADR 0035 D3)', () => {
  const T = '00000000-0000-4000-8000-0000000000a1';
  function build(legacy: boolean | undefined, completedAt: Date | null | undefined, marker = false) {
    const tenantRepo = {
      findOne: jest.fn(async () => ({
        id: T,
        name: 'Firm',
        settings: { branding: legacy === undefined ? {} : { onboardingComplete: legacy } },
      })),
    };
    const onboardingRepo = {
      findOne: jest.fn(async () =>
        completedAt === undefined && !marker ? null : { tenantId: T, completedAt: completedAt ?? null, completedViaLegacyFlag: marker },
      ),
    };
    return { svc: new BrandingService(tenantRepo as any, onboardingRepo as any), onboardingRepo };
  }

  it.each([
    [undefined, undefined, false],
    [false, undefined, false],
    [true, undefined, true],
    [undefined, null, false],
    [undefined, new Date(), true],
    [false, new Date(), true],
  ])('legacy flag %p, completedAt %p -> %p', async (legacy, completedAt, expected) => {
    const { svc, onboardingRepo } = build(legacy as any, completedAt as any);
    expect((await svc.get(T)).onboardingComplete).toBe(expected);
    // Tenant scope: by the caller's tenant id, under RLS.
    expect(onboardingRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: T } }));
  });

  it('M6 marker with no date (legacy flag since cleared) still reads complete: one rule with GET /tenant/onboarding', async () => {
    const { svc } = build(false, null, true);
    expect((await svc.get(T)).onboardingComplete).toBe(true);
  });
});

/** Owen 2026-12-18 item 4: the backfill records no invented date. */
describe('M6 backfill of legacy completion', () => {
  it('writes completedAt NULL with completedViaLegacyFlag true, never now()', async () => {
    const { AddFirmSetup1757800000000: M6 } = require('../../migrations/1757800000000-AddFirmSetup');
    const sql: string[] = [];
    const runner = { query: async (q: string) => (sql.push(q.replace(/\s+/g, ' ')), []) };
    await new M6().up(runner as any);
    const backfill = sql.find((q) => /INSERT INTO "tenant_onboarding"/.test(q) && /onboardingComplete/.test(q))!;
    expect(backfill).toMatch(/"completedViaLegacyFlag"/);
    expect(backfill).not.toMatch(/now\(\)/);
    expect(backfill).toMatch(/"completedAt"/);
  });
});
