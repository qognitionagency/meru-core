import { ImportService } from './import.service';
import { ConfigPackLoaderService } from '../../tenant/services/config-pack-loader.service';

/**
 * Owen's re-gate, item 2 — the importer is the other way to create (or
 * merge into) a record without going through `PATCH`, so it must refuse the
 * keys a pack reserves for a dedicated route (`lockedWhen: true`; on the
 * immigration `case` that is the VAC keys). Driven by the same pack
 * declaration, so core carries no VAC vocabulary (§7.1).
 *
 * Refused per row, in the dry-run diff as well as on commit: the reviewer
 * sees the refusal before anything is written.
 */
describe('ImportService refuses route-owned keys', () => {
  async function storedPack(code: string) {
    const rows = new Map<string, any>();
    const repo = {
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    };
    await new ConfigPackLoaderService(repo as any).reload();
    return rows.get(code);
  }

  function build(pack: any, mapping: any, opts: { matchExisting?: boolean } = {}) {
    const existing = {
      id: 'rec-1',
      tenantId: 't1',
      verticalAttributes: { reference: 'M-1', vacStatus: 'verified' },
    };
    const entities = {
      createQueryBuilder: jest.fn(() => {
        const qb: any = {
          where: () => qb,
          andWhere: () => qb,
          getOne: async () => (opts.matchExisting ? existing : null),
        };
        return qb;
      }),
      manager: { query: jest.fn(async () => [{ value: 1 }]) },
      findOne: jest.fn(async () => (opts.matchExisting ? existing : null)),
      update: jest.fn(async () => ({ affected: 1 })),
      create: jest.fn((x: unknown) => x),
      save: jest.fn(async (x: unknown) => x),
    };
    const packs = {
      list: jest.fn(async (_v: unknown, key: string) => {
        if (key === 'importMappings') return [mapping];
        const v = pack.schema[key];
        return Array.isArray(v) ? v : [];
      }),
      section: jest.fn(async (_v: unknown, key: string) => pack.schema[key] ?? null),
    };
    return { service: new ImportService(entities as any, packs as any, { indexEntityData: async () => undefined } as any), entities };
  }

  const mappingTo = (targetEntityType: string, to: string) => ({
    key: 'matters_csv',
    label: 'Matters',
    source: 'csv' as const,
    targetEntityType,
    fields: [
      { from: 'Ref', to: 'reference' },
      { from: 'Charge', to },
    ],
  });

  const csv = (charge: string) => `Ref,Charge\nM-1,${charge}\n`;

  /*
   * Coordinator's item 4 (2026-12-17): a route-owned key is accepted on an
   * import CREATE only when its value equals the pack's declared `default`;
   * any other value is refused for that row, in the dry-run diff, before
   * anything is written. Absent and declared → the default is applied to a
   * created row. An UPDATE row may never carry one: merging even the default
   * over an existing record would undo whatever the dedicated route wrote.
   */
  it.each([
    ['vacStatus', 'verified'],
    ['verticalAttributes.vacStatus', 'verified'],
    ['vacVerification', 'TRN-1'],
  ])('a created row writing %s = %j is refused in the dry run, naming the route', async (to, value) => {
    const pack = await storedPack('immigration');
    const { service, entities } = build(pack, mappingTo('case', to));
    const plan = await service.run('t1', 'immigration', 'matters_csv', csv(value));
    expect(plan.rows[0].action).toBe('skip');
    expect(plan.rows[0].errors.join(' ')).toMatch(/dedicated route/);
    expect(entities.save).not.toHaveBeenCalled();
  });

  it('a refused row is not written on commit either', async () => {
    const pack = await storedPack('au-immigration');
    const { service, entities } = build(pack, mappingTo('case', 'vacStatus'));
    const plan = await service.run('t1', 'immigration', 'matters_csv', csv('verified'), { commit: true });
    expect(plan.committed).toEqual({ created: 0, updated: 0, failed: 0, indexFailed: 0, indexFailedRows: [] });
    expect(entities.save).not.toHaveBeenCalled();
    expect(entities.manager.query).not.toHaveBeenCalled();
  });

  it('a created row whose route-owned value equals the pack default is imported', async () => {
    const pack = await storedPack('immigration');
    const { service, entities } = build(pack, mappingTo('case', 'vacStatus'));
    const plan = await service.run('t1', 'immigration', 'matters_csv', csv('unpaid'), { commit: true });
    expect(plan.committed).toEqual({ created: 1, updated: 0, failed: 0, indexFailed: 0, indexFailedRows: [] });
    expect((entities.save.mock.calls[0] as any)[0].verticalAttributes.vacStatus).toBe('unpaid');
  });

  it('a created case that does not map the key gets the pack default', async () => {
    const pack = await storedPack('immigration');
    const { service, entities } = build(pack, mappingTo('case', 'notes'));
    const plan = await service.run('t1', 'immigration', 'matters_csv', csv('hello'), { commit: true });
    expect(plan.committed).toEqual({ created: 1, updated: 0, failed: 0, indexFailed: 0, indexFailedRows: [] });
    expect((entities.save.mock.calls[0] as any)[0].verticalAttributes).toEqual({
      reference: 'M-1',
      notes: 'hello',
      vacStatus: 'unpaid',
    });
  });

  it('an UPDATE row may not carry a route-owned key, even the default value', async () => {
    const pack = await storedPack('immigration');
    const mapping = { ...mappingTo('case', 'vacStatus'), dedupeOn: ['reference'] };
    const { service, entities } = build(pack, mapping, { matchExisting: true });
    const plan = await service.run('t1', 'immigration', 'matters_csv', csv('unpaid'), { commit: true });
    expect(plan.rows[0].action).toBe('skip');
    expect(plan.rows[0].errors.join(' ')).toMatch(/dedicated route/);
    expect(entities.update).not.toHaveBeenCalled();
  });

  it('an UPDATE row that does not map the key does not get the default merged over the record', async () => {
    const pack = await storedPack('immigration');
    const mapping = { ...mappingTo('case', 'notes'), dedupeOn: ['reference'] };
    const { service, entities } = build(pack, mapping, { matchExisting: true });
    await service.run('t1', 'immigration', 'matters_csv', csv('hello'), { commit: true });
    const written = (entities.update.mock.calls[0] as any)[1].verticalAttributes;
    expect(written.vacStatus).toBe('verified'); // the existing record's, untouched
  });

  it('GRC: the same key name on an obligation imports as before, no default applied (stacking)', async () => {
    const pack = await storedPack('ae-grc');
    const { service, entities } = build(pack, mappingTo('obligation', 'vacStatus'));
    const plan = await service.run('t1', 'grc', 'matters_csv', csv('verified'), { commit: true });
    expect(plan.committed).toEqual({ created: 1, updated: 0, failed: 0, indexFailed: 0, indexFailedRows: [] });
    expect((entities.save.mock.calls[0] as any)[0].verticalAttributes).toEqual({
      reference: 'M-1',
      vacStatus: 'verified',
    });
  });
});
