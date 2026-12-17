import { TenantSettingsService } from './tenant-settings.service';
import { CrmService } from '../crm/crm.service';
import { CrmAccessService } from '../crm/crm-access.service';
import { EntityType } from '../crm/entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { ConfigPackLoaderService } from './services/config-pack-loader.service';

/**
 * Simulation finding 2: a new ImmiStack client could not be saved —
 * "Missing required vertical attribute: Tax ID (taxId)". A tenant with no
 * `tenant_settings` row was handed a hardcoded "Fintech" config whose `taxId`
 * is required, and `CrmService.createEntity` enforces that list on every
 * subject record. No vertical Meru serves is "fintech"; an immigration (or
 * GRC) tenant must never inherit another vertical's required fields.
 */
describe('TenantSettingsService: a tenant with no settings row', () => {
  const T = 't-immi';

  it('returns null, not another vertical\'s config with a required Tax ID', async () => {
    const repo = { findOne: jest.fn(async () => null) };
    const service = new TenantSettingsService(repo as any);

    const settings = await service.getSettings(T);

    expect(settings).toBeNull();
    // Tenant scope: the lookup is by the caller's own tenant id.
    expect(repo.findOne).toHaveBeenCalledWith({ where: { tenantId: T } });
  });

  it('a stored config is returned unchanged', async () => {
    const config = {
      vertical: 'grc',
      entityName: 'Counterparty',
      fields: [{ key: 'lei', type: 'text', label: 'LEI', required: true }],
    };
    const repo = { findOne: jest.fn(async () => ({ tenantId: T, config })) };
    const service = new TenantSettingsService(repo as any);

    expect(await service.getSettings(T)).toBe(config);
  });
});

describe('CrmService.createEntity on a tenant with no settings row', () => {
  async function crm(code: string) {
    const rows = new Map<string, any>();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    const pack = rows.get(code);
    const inserted: any[] = [];
    const queryRunner = {
      connect: async () => undefined,
      startTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      release: async () => undefined,
      query: async () => [{ value: 1 }],
      manager: {
        query: async () => [{ value: 1 }],
        create: (_c: unknown, x: any) => x,
        save: async (x: any) => (inserted.push(x), { id: 'new-1', ...x }),
      },
    };
    const service = new CrmService(
      { findOne: async () => null } as any,
      // The REAL settings service over an empty `tenant_settings` table.
      new TenantSettingsService({ findOne: async () => null } as any),
      { indexEntityData: async () => undefined } as any,
      {} as any,
      {} as any,
      new CrmAccessService(),
      {
        section: async (_v: unknown, key: string) => pack.schema[key] ?? null,
        forVertical: async () => pack,
      } as any,
      new RuleEvaluatorService(),
      { createQueryRunner: () => queryRunner } as any,
      {} as any, { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
    );
    return { service, inserted };
  }

  it('an immigration client is saved without a Tax ID (the ImmiStack create payload)', async () => {
    const { service, inserted } = await crm('au-immigration');
    await service.createEntity(
      't-immi',
      {
        type: EntityType.PERSON,
        firstName: 'Test',
        lastName: 'Client',
        email: 'client@example.test',
        verticalAttributes: { client: { nationality: 'Vietnam' } },
      } as any,
      'immigration',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].verticalAttributes).not.toHaveProperty('taxId');
  });

  it('GRC is unaffected: a counterparty saves without a Tax ID too', async () => {
    const { service, inserted } = await crm('ae-grc');
    await service.createEntity(
      't-grc',
      { type: EntityType.ORGANIZATION, firstName: 'Acme', verticalAttributes: {} } as any,
      'grc',
    );
    expect(inserted).toHaveLength(1);
  });
});
