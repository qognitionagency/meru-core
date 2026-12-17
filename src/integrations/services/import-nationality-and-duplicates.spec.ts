import { ImportService } from './import.service';
import { ConfigPackLoaderService } from '../../tenant/services/config-pack-loader.service';

/**
 * Simulation finding 3, run through the SHIPPED immigration `leads_csv`
 * mapping (the one a firm's HubSpot export goes through).
 *
 * (a) `country_iso2` cut the cell to two letters: Vietnam -> "VI" (the US
 *     Virgin Islands), Nepal -> "NE" (Niger), China -> "CH" (Switzerland).
 *     A wrong country that is itself a valid code. Names now map to their
 *     ISO 3166-1 code; anything that cannot be mapped keeps its original
 *     text. Nothing is truncated.
 * (b) A duplicate email inside one file was imported twice, where hand entry
 *     refuses it ("Entity with this email already exists"). The dry run now
 *     marks every later row carrying an email already seen in the file as a
 *     skip with an error, so a reviewer sees it before anything is written.
 */
describe('ImportService on the shipped leads_csv mapping', () => {
  async function leadsMapping() {
    const rows = new Map<string, any>();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    const pack = rows.get('immigration');
    const mapping = pack.schema.importMappings.find((m: any) => m.key === 'leads_csv');
    expect(mapping).toBeDefined();
    return { pack, mapping };
  }

  async function build() {
    const { pack, mapping } = await leadsMapping();
    const saved: any[] = [];
    const entities = {
      createQueryBuilder: jest.fn(() => {
        const qb: any = { where: () => qb, andWhere: () => qb, getOne: async () => null };
        return qb;
      }),
      manager: { query: jest.fn(async () => [{ value: 1 }]) },
      findOne: jest.fn(async () => null),
      update: jest.fn(async () => ({ affected: 1 })),
      create: jest.fn((x: unknown) => x),
      save: jest.fn(async (x: any) => (saved.push(x), x)),
    };
    const packs = {
      list: jest.fn(async (_v: unknown, key: string) => {
        const v = pack.schema[key];
        return Array.isArray(v) ? v : [];
      }),
      section: jest.fn(async (_v: unknown, key: string) => pack.schema[key] ?? null),
    };
    return { service: new ImportService(entities as any, packs as any, { indexEntityData: async () => undefined } as any), saved };
  }

  const header = 'First Name,Last Name,Email,Nationality,Source';

  it.each([
    ['Vietnam', 'VN'],
    ['Nepal', 'NP'],
    ['China', 'CN'],
    ['india', 'IN'],
    ['  United Kingdom ', 'GB'],
    ['UK', 'GB'],
    ['USA', 'US'],
    ['Viet Nam', 'VN'],
    ['vn', 'VN'],
    ['NP', 'NP'],
    // ICU also names withdrawn codes (SU, YU, FX, ZR, HV, DY, TP); a current
    // name must map to its current code.
    ['Russia', 'RU'],
    ['Serbia', 'RS'],
    ['France', 'FR'],
    ['Benin', 'BJ'],
    ['Burkina Faso', 'BF'],
    ['Timor-Leste', 'TL'],
    ['SU', 'SU'],
    // Cannot be mapped: kept as written, never cut to "AT" or "PE".
    ['Atlantis', 'Atlantis'],
    ['Persia', 'Persia'],
    // Not an ISO 3166-1 country, though ICU names it.
    ['EU', 'EU'],
  ])('nationality %j imports as %j', async (cell, expected) => {
    const { service } = await build();
    const plan = await service.run(
      't1',
      'immigration',
      'leads_csv',
      `${header}\nAn,Nguyen,an@example.test,"${cell}",Referral\n`,
    );
    expect(plan.rows[0].errors).toEqual([]);
    expect(plan.rows[0].values.nationality).toBe(expected);
  });

  it('marks a later row with an email already seen in the file as a skip, in the dry run', async () => {
    const { service } = await build();
    const plan = await service.run(
      't1',
      'immigration',
      'leads_csv',
      `${header}\n` +
        'An,Nguyen,an@example.test,Vietnam,Referral\n' +
        'Bo,Tran,bo@example.test,Nepal,Website\n' +
        'An,Nguyen,AN@Example.test,Vietnam,Website\n',
    );
    expect(plan.dryRun).toBe(true);
    expect(plan.rows.map((r) => r.action)).toEqual(['create', 'create', 'skip']);
    expect(plan.rows[2].errors.join(' ')).toMatch(/row 2/);
    expect(plan.creates).toBe(2);
    expect(plan.skipped).toBe(1);
  });

  it('a commit writes the first occurrence only', async () => {
    const { service, saved } = await build();
    const plan = await service.run(
      't1',
      'immigration',
      'leads_csv',
      `${header}\n` +
        'An,Nguyen,an@example.test,Vietnam,Referral\n' +
        'An,Nguyen,an@example.test,Vietnam,Website\n',
      { commit: true },
    );
    expect(plan.committed).toEqual({ created: 1, updated: 0, failed: 0, indexFailed: 0, indexFailedRows: [] });
    expect(saved).toHaveLength(1);
    expect(saved[0].verticalAttributes.source).toBe('Referral');
  });
});
