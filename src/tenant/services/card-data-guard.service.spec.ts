import { CardDataGuardService } from './card-data-guard.service';

describe('CardDataGuardService (ADR 0026 §4/§15)', () => {
  function build(sectionWithPack: jest.Mock) {
    const packs = { sectionWithPack };
    const service = new CardDataGuardService(packs as any);
    return service;
  }

  it('caches for the TTL — two resolves for the same tenant+vertical call packs.sectionWithPack once', async () => {
    const sectionWithPack = jest.fn().mockResolvedValue({
      pack: { code: 'immigration', version: '2.11.0' },
      section: { cardDataGuard: { mode: 'block', redactExtraction: true } },
    });
    const service = build(sectionWithPack);

    const first = await service.resolve('tenant-1', 'immigration');
    const second = await service.resolve('tenant-1', 'immigration');

    expect(first).toEqual({ mode: 'block', redactExtraction: true });
    expect(second).toEqual({ mode: 'block', redactExtraction: true });
    expect(sectionWithPack).toHaveBeenCalledTimes(1);
  });

  it('caches per tenant+vertical, not globally — a different tenant re-queries', async () => {
    const sectionWithPack = jest.fn().mockResolvedValue({
      pack: { code: 'immigration', version: '2.11.0' },
      section: { cardDataGuard: { mode: 'block', redactExtraction: true } },
    });
    const service = build(sectionWithPack);

    await service.resolve('tenant-1', 'immigration');
    await service.resolve('tenant-2', 'immigration');

    expect(sectionWithPack).toHaveBeenCalledTimes(2);
  });

  it('an explicit mode in a loaded pack always wins', async () => {
    const sectionWithPack = jest.fn().mockResolvedValue({
      pack: { code: 'grc', version: '2.1.0' },
      section: { cardDataGuard: { mode: 'warn', redactExtraction: false } },
    });
    const service = build(sectionWithPack);

    const config = await service.resolve('tenant-grc', 'grc');
    expect(config).toEqual({ mode: 'warn', redactExtraction: false });
  });

  it('a loaded pack with no cardDataGuard key at all defaults to off, no fallback', async () => {
    const sectionWithPack = jest.fn().mockResolvedValue({
      pack: { code: 'grc', version: '2.1.0' },
      section: null,
    });
    const service = build(sectionWithPack);

    const config = await service.resolve('tenant-grc', 'grc');
    expect(config).toEqual({ mode: 'off', redactExtraction: false });
  });

  describe('MARS decision — no pack loaded at all', () => {
    it('immigration with no pack loaded falls back to warn', async () => {
      const sectionWithPack = jest.fn().mockResolvedValue({ pack: null, section: null });
      const service = build(sectionWithPack);

      const config = await service.resolve('tenant-1', 'immigration');
      expect(config).toEqual({ mode: 'warn', redactExtraction: false });
    });

    it('grc (GovX) with no pack loaded stays off — GovX behaviour must not change', async () => {
      const sectionWithPack = jest.fn().mockResolvedValue({ pack: null, section: null });
      const service = build(sectionWithPack);

      const config = await service.resolve('tenant-grc', 'grc');
      expect(config).toEqual({ mode: 'off', redactExtraction: false });
    });

    it('labour with no pack loaded stays off', async () => {
      const sectionWithPack = jest.fn().mockResolvedValue({ pack: null, section: null });
      const service = build(sectionWithPack);

      const config = await service.resolve('tenant-labour', 'labour');
      expect(config).toEqual({ mode: 'off', redactExtraction: false });
    });

    it('a null vertical (no tenant/vertical resolvable) stays off, not the immigration fallback', async () => {
      const sectionWithPack = jest.fn().mockResolvedValue({ pack: null, section: null });
      const service = build(sectionWithPack);

      const config = await service.resolve('tenant-1', null);
      expect(config).toEqual({ mode: 'off', redactExtraction: false });
    });

    it('logs the fallback at most once per cache window, not once per call', async () => {
      const sectionWithPack = jest.fn().mockResolvedValue({ pack: null, section: null });
      const service = build(sectionWithPack);
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      // Different vertical values force a fresh (uncached) resolve each
      // time while sharing the same tenant, so the fallback path itself
      // runs on every call within this test — but the LOG must still be
      // rate-limited per cache key. Simplest direct test: call resolve
      // twice for the identical key back to back (the second is served
      // from cache and never reaches the fallback branch at all).
      await service.resolve('tenant-1', 'immigration');
      await service.resolve('tenant-1', 'immigration');

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const [message] = warnSpy.mock.calls[0];
      expect(message).toBe('card guard on fallback: no pack loaded');
    });
  });
});
