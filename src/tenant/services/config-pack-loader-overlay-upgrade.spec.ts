import { ConfigPackLoaderService } from './config-pack-loader.service';

/**
 * The loader compares each pack's OWN version (`upsertPack`). An overlay
 * stores the resolved base+overlay, so a change made only in the base
 * (`verticals/immigration.json` 2.11.0: `compliance.cardDataGuard` and the
 * `vac_card_authority` template, ADR 0026) reaches an unpinned firm but never
 * a firm pinned to its country overlay unless the overlay is bumped too.
 *
 * Seeded at the overlay versions last loaded on dev and production
 * (au 2.8.3, ca/uk/nz 2.4.2 — workspace CLAUDE.md, 2026-11-17 measurement),
 * with the schema they had then. A reload must upgrade every one of them and
 * leave the new base content in the stored row.
 */
describe('ConfigPackLoaderService — immigration overlays carry the 2.11.0 base content', () => {
  const PREVIOUSLY_LOADED: Record<string, string> = {
    'au-immigration': '2.8.3',
    'ca-immigration': '2.4.2',
    'uk-immigration': '2.4.2',
    'nz-immigration': '2.4.2',
  };

  function seededRepo() {
    const rows = new Map<string, Record<string, any>>();
    for (const [code, version] of Object.entries(PREVIOUSLY_LOADED)) {
      rows.set(code, {
        code,
        version,
        schema: { compliance: { dataResidency: 'AU' }, documentTemplates: [] },
      });
    }
    return {
      rows,
      findOne: async ({ where }: { where: { code: string } }) =>
        rows.has(where.code) ? { ...rows.get(where.code)! } : null,
      create: (x: Record<string, any>) => ({ ...x }),
      save: async (x: Record<string, any>) => {
        rows.set(x.code, { ...x });
        return x;
      },
    };
  }

  it.each(Object.keys(PREVIOUSLY_LOADED))(
    '%s is upgraded and stores cardDataGuard and the vac_card_authority template',
    async (code) => {
      const repo = seededRepo();
      const report = await new ConfigPackLoaderService(repo as any).reload();
      expect(report.errors).toEqual([]);

      const entry = report.packs.find((p) => p.code === code)!;
      expect(entry.outcome).toBe('upgraded');
      expect(entry.verified).toBe(true);

      const stored = repo.rows.get(code)!;
      expect(stored.schema.compliance.cardDataGuard).toEqual({
        mode: 'block',
        redactExtraction: true,
      });
      expect(
        stored.schema.documentTemplates.map((t: { key: string }) => t.key),
      ).toContain('vac_card_authority');
    },
  );
});
