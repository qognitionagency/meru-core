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

/**
 * Dev browser run (2026-12-17): the shipped document templates printed the
 * record's raw id and read a subclass key nothing writes. Fixed in the BASE
 * pack (2.14.0), so every immigration overlay is bumped too: seeded at the
 * versions loaded on dev that day, a reload must upgrade all five rows and
 * store the corrected templates.
 */
describe('ConfigPackLoaderService — the corrected document templates reach every immigration pack', () => {
  const LOADED_ON_DEV: Record<string, string> = {
    immigration: '2.13.0',
    'au-immigration': '2.11.0',
    'ca-immigration': '2.7.0',
    'uk-immigration': '2.7.0',
    'nz-immigration': '2.7.0',
  };

  it.each(Object.keys(LOADED_ON_DEV))('%s is upgraded and stores the corrected cost agreement', async (code) => {
    const rows = new Map<string, Record<string, any>>(
      Object.entries(LOADED_ON_DEV).map(([c, version]) => [c, { code: c, version, schema: {} }]),
    );
    const repo = {
      findOne: async ({ where }: any) => (rows.has(where.code) ? { ...rows.get(where.code)! } : null),
      create: (x: any) => ({ ...x }),
      save: async (x: any) => (rows.set(x.code, { ...x }), x),
    };
    const report = await new ConfigPackLoaderService(repo as any).reload();
    expect(report.errors).toEqual([]);
    expect(report.packs.find((p) => p.code === code)).toMatchObject({ outcome: 'upgraded', verified: true });
    const cost = rows.get(code)!.schema.documentTemplates.find((t: any) => t.key === 'cost_agreement');
    const values = cost.blocks.filter((b: any) => b.type === 'keyValue').flatMap((b: any) => b.rows);
    expect(values).toEqual(
      expect.arrayContaining([
        { label: 'Matter reference', value: '{{client.recordNumber}}' },
        { label: 'Visa subclass', value: '{{client.attributes.visaSubclass}}' },
      ]),
    );
  });
});

/**
 * Release C (ADR 0028 D8): new leads store `intakeReferredBy`, which no pack
 * declared, so a referral would be stored and never shown. The base pack
 * declares it, keeps `intakePartner` so earlier records still render, and
 * every immigration overlay is bumped so a reload carries it to all five rows.
 * Seeded at the versions committed before this change.
 */
describe('ConfigPackLoaderService — the lead declares intakeReferredBy in every immigration pack', () => {
  const BEFORE: Record<string, string> = {
    immigration: '2.15.0',
    'au-immigration': '2.13.0',
    'ca-immigration': '2.9.0',
    'uk-immigration': '2.9.0',
    'nz-immigration': '2.9.0',
  };

  it.each(Object.keys(BEFORE))('%s is upgraded; its lead has "Referred by" and keeps the earlier field', async (code) => {
    const rows = new Map<string, Record<string, any>>(
      Object.entries(BEFORE).map(([c, version]) => [c, { code: c, version, schema: {} }]),
    );
    const repo = {
      findOne: async ({ where }: any) => (rows.has(where.code) ? { ...rows.get(where.code)! } : null),
      create: (x: any) => ({ ...x }),
      save: async (x: any) => (rows.set(x.code, { ...x }), x),
    };
    const report = await new ConfigPackLoaderService(repo as any).reload();
    expect(report.errors).toEqual([]);
    expect(report.packs.find((p) => p.code === code)).toMatchObject({ outcome: 'upgraded', verified: true });
    const lead = rows.get(code)!.schema.entityTypes.find((t: any) => t.type === 'lead');
    const fields = Object.fromEntries(lead.fields.map((f: any) => [f.key, f.label]));
    expect(fields.intakeReferredBy).toBe('Referred by');
    expect(fields.intakePartner).toBe('Referred by (earlier records)');
    expect(fields.intakeReferrer).toBe('Referrer');
  });
});
