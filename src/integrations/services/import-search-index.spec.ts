import { ImportService } from './import.service';
import { ConfigPackLoaderService } from '../../tenant/services/config-pack-loader.service';

/**
 * Owen, before `main`: create and convert write the search index
 * (`SearchService.indexEntityData`); import did not, so a firm's imported
 * client base was invisible to search. Imported rows now go through the SAME
 * call, for created and updated rows. A failed index write never fails the
 * import row (the record is already written); it is counted and its row
 * numbers reported in `committed`.
 */
describe('ImportService indexes imported records for search', () => {
  const T = 't1';

  async function build(opts: { existing?: Record<string, any>; indexFails?: (e: any) => boolean } = {}) {
    const rows = new Map<string, any>();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    const pack = rows.get('immigration');
    let n = 0;
    const entities = {
      createQueryBuilder: jest.fn(() => {
        const qb: any = {
          where: () => qb,
          andWhere: (_sql: string, p: any) => ((qb.p = { ...(qb.p ?? {}), ...p }), qb),
          getOne: async () =>
            opts.existing && Object.values(qb.p ?? {}).includes(opts.existing.email) ? opts.existing : null,
        };
        return qb;
      }),
      manager: { query: jest.fn(async () => [{ value: 1 }]) },
      findOne: jest.fn(async ({ where }: any) =>
        opts.existing && where.id === opts.existing.id && where.tenantId === T ? opts.existing : null,
      ),
      update: jest.fn(async () => ({ affected: 1 })),
      create: jest.fn((x: unknown) => x),
      save: jest.fn(async (x: any) => ({ id: `new-${++n}`, ...x })),
    };
    const indexed: any[] = [];
    const search = {
      indexEntityData: jest.fn(async (e: any) => {
        if (opts.indexFails?.(e)) throw new Error('index down');
        indexed.push(e);
        return e;
      }),
    };
    const packs = {
      list: jest.fn(async (_v: unknown, key: string) => {
        const v = pack.schema[key];
        return Array.isArray(v) ? v : [];
      }),
      section: jest.fn(async (_v: unknown, key: string) => pack.schema[key] ?? null),
    };
    return {
      service: new ImportService(entities as any, packs as any, search as any),
      indexed,
      search,
    };
  }

  const header = 'First Name,Last Name,Email,Nationality,Source';

  it('a created row is indexed through SearchService.indexEntityData, under the caller tenant', async () => {
    const { service, indexed } = await build();
    const plan = await service.run(T, 'immigration', 'leads_csv',
      `${header}\nAn,Nguyen,an@example.test,Vietnam,Referral\n`, { commit: true });
    expect(plan.committed).toMatchObject({ created: 1, failed: 0, indexFailed: 0 });
    expect(indexed).toHaveLength(1);
    expect(indexed[0]).toMatchObject({ id: 'new-1', tenantId: T, type: 'lead', firstName: 'An' });
  });

  it('an updated row is re-indexed with its merged values', async () => {
    const existing = {
      id: 'lead-9',
      tenantId: T,
      type: 'lead',
      firstName: 'Old',
      email: 'an@example.test',
      verticalAttributes: { visaInterest: '482' },
    };
    const { service, indexed } = await build({ existing });
    const plan = await service.run(T, 'immigration', 'leads_csv',
      `${header}\nAn,Nguyen,an@example.test,Vietnam,Referral\n`, { commit: true });
    expect(plan.committed).toMatchObject({ updated: 1, indexFailed: 0 });
    expect(indexed[0]).toMatchObject({
      id: 'lead-9',
      tenantId: T,
      firstName: 'An',
      verticalAttributes: { visaInterest: '482', source: 'Referral', nationality: 'VN' },
    });
  });

  it('a failed index write does not fail the row; it is counted and its row reported', async () => {
    const { service } = await build({ indexFails: (e) => e.firstName === 'Bo' });
    const plan = await service.run(T, 'immigration', 'leads_csv',
      `${header}\nAn,Nguyen,an@example.test,Vietnam,Referral\nBo,Tran,bo@example.test,Nepal,Web\n`,
      { commit: true });
    expect(plan.committed).toEqual({
      created: 2,
      updated: 0,
      failed: 0,
      indexFailed: 1,
      indexFailedRows: [3],
    });
  });

  it('a dry run indexes nothing', async () => {
    const { service, search } = await build();
    await service.run(T, 'immigration', 'leads_csv', `${header}\nAn,Nguyen,an@example.test,Vietnam,Referral\n`);
    expect(search.indexEntityData).not.toHaveBeenCalled();
  });
});
