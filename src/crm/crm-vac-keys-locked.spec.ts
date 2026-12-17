import { ConflictException } from '@nestjs/common';
import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityStatus, EntityType } from './entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import type { Actor } from '../common/access';
import { sameRepoTransactions } from './vac-fakes.forspec';

/**
 * Owen's FIX 5e — `PATCH /crm/entities/:id` must not write the keys the VAC
 * routes own. Before this a staff PATCH of `{ vacStatus: 'verified' }` set
 * the status with no `vacVerification`, no evidence and no VAC audit row —
 * exactly the shortcut ADR 0026's dedicated routes exist to close.
 *
 * Declared in the pack, not in core: the `case` entity type locks each key
 * with `lockedWhen: true`, the platform's existing field lock
 * (`CrmService.assertNoLockedFieldChanged`). Run against the shipped packs
 * through the real loader and the real JsonLogic evaluator.
 */
describe('PATCH /crm/entities/:id refuses the VAC-owned keys (shipped immigration pack)', () => {
  const T = 't-immi';
  const FIRM_ADMIN: Actor = { id: 'fa-1', roles: ['firm_admin'] };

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

  async function crm(code: string, type: EntityType, attrs: Record<string, unknown>) {
    const pack = await storedPack(code);
    const row: any = {
      id: 'rec-1',
      tenantId: T,
      type,
      status: EntityStatus.OPEN,
      assignedTo: 'fa-1',
      verticalAttributes: attrs,
      metadata: {},
    };
    const save = jest.fn(async (e: any) => ({ ...e }));
    const packs = {
      section: async (_v: unknown, key: string) => pack.schema[key] ?? null,
      forVertical: async () => pack,
    };
    // A `case` carries route-owned keys, so the PATCH saves inside a
    // transaction (re-read under lock); run it against this same mock.
    const repo: any = { findOne: async () => row, save };
    Object.assign(repo, sameRepoTransactions(repo));
    const service = new CrmService(
      repo,
      {} as any,
      {} as any,
      {} as any,
      { assertCompletable: async () => undefined } as any,
      new CrmAccessService(),
      packs as any,
      new RuleEvaluatorService(),
      {} as any,
      { bindingFor: async () => null, assertOverrideAllowed: () => undefined } as any, { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
    );
    return { service, save };
  }

  it.each([
    ['vacStatus', 'verified'],
    ['vacVerification', { verifiedBy: 'fa-1', trn: 'TRN-1' }],
    ['vacCardAuthority', { brand: 'visa', last4: '1111' }],
    ['vacEvidenceSubmission', { submittedBy: 'fa-1' }],
    ['vacAlertDismissals', []],
  ])('refuses %s with 409 and saves nothing', async (key, value) => {
    const { service, save } = await crm('immigration', EntityType.CASE, {
      vacStatus: 'evidence_pending',
    });
    await expect(
      service.updateEntity('rec-1', T, FIRM_ADMIN, { verticalAttributes: { [key]: value } } as any, 'immigration'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(save).not.toHaveBeenCalled();
  });

  it('says the key has its own route, not that it is locked "at this stage"', async () => {
    const { service } = await crm('immigration', EntityType.CASE, {});
    const err = await service
      .updateEntity('rec-1', T, FIRM_ADMIN, { verticalAttributes: { vacStatus: 'verified' } } as any, 'immigration')
      .catch((e) => e);
    expect(err.message).toMatch(/Government charge status/);
    expect(err.message).toMatch(/dedicated route/);
    expect(err.message).not.toMatch(/at this stage/);
  });

  it('refuses clearing a VAC key (null deletes on PATCH)', async () => {
    const { service, save } = await crm('immigration', EntityType.CASE, { vacStatus: 'verified' });
    await expect(
      service.updateEntity('rec-1', T, FIRM_ADMIN, { verticalAttributes: { vacStatus: null } } as any, 'immigration'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(save).not.toHaveBeenCalled();
  });

  it('the AU overlay inherits the locks', async () => {
    const { service } = await crm('au-immigration', EntityType.CASE, {});
    await expect(
      service.updateEntity('rec-1', T, FIRM_ADMIN, { verticalAttributes: { vacStatus: 'verified' } } as any, 'immigration'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('still saves an ordinary edit on the same record', async () => {
    const { service, save } = await crm('immigration', EntityType.CASE, { vacStatus: 'verified' });
    await service.updateEntity(
      'rec-1', T, FIRM_ADMIN, { verticalAttributes: { notes: 'called the client' } } as any, 'immigration',
    );
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('GRC: the same key names on an obligation are not locked (stacking)', async () => {
    const { service, save } = await crm('ae-grc', EntityType.OBLIGATION, {});
    await service.updateEntity(
      'rec-1', T, FIRM_ADMIN, { verticalAttributes: { vacStatus: 'anything' } } as any, 'grc',
    );
    expect(save).toHaveBeenCalledTimes(1);
  });
});

/**
 * Owen's re-gate, item 2 — `POST /crm/entities` could create a case already
 * carrying a VAC-owned key, e.g. `vacStatus: 'verified'` with no evidence and
 * no verification. Same pack declaration (`lockedWhen: true`), same refusal.
 */
describe('POST /crm/entities refuses the VAC-owned keys (shipped immigration pack)', () => {
  const T = 't-immi';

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

  async function crm(code: string) {
    const pack = await storedPack(code);
    const inserted: any[] = [];
    const queryRunner = {
      connect: jest.fn(async () => undefined),
      startTransaction: jest.fn(async () => undefined),
      commitTransaction: jest.fn(async () => undefined),
      rollbackTransaction: jest.fn(async () => undefined),
      release: jest.fn(async () => undefined),
      // `claimRecordNumber` runs one INSERT … RETURNING on this manager.
      query: jest.fn(async () => [{ value: 1 }]),
      manager: {
        query: jest.fn(async () => [{ value: 1 }]),
        create: (_cls: unknown, x: any) => x,
        save: jest.fn(async (x: any) => (inserted.push(x), { id: 'new-1', ...x })),
      },
    };
    const packs = {
      section: async (_v: unknown, key: string) => pack.schema[key] ?? null,
      forVertical: async () => pack,
    };
    const service = new CrmService(
      { findOne: async () => null } as any,
      { getSettings: async () => ({}) } as any,
      { indexEntityData: async () => undefined } as any,
      {} as any,
      {} as any,
      new CrmAccessService(),
      packs as any,
      new RuleEvaluatorService(),
      { createQueryRunner: () => queryRunner } as any,
      {} as any, { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
    );
    return { service, inserted, queryRunner };
  }

  it.each([
    ['vacStatus', 'verified'],
    ['vacVerification', { verifiedBy: 'fa-1', trn: 'TRN-1' }],
    ['vacCardAuthority', { brand: 'visa', last4: '1111' }],
    ['vacEvidenceSubmission', { submittedBy: 'fa-1' }],
    ['vacAlertDismissals', []],
    ['vacStatus', null],
  ])('refuses a case created with %s = %j, 409, nothing inserted', async (key, value) => {
    const { service, inserted, queryRunner } = await crm('immigration');
    const err = await service
      .createEntity(
        T,
        { type: EntityType.CASE, verticalAttributes: { [key]: value, matter: { stage: 'lead' } } } as any,
        'immigration',
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/dedicated route/);
    expect(inserted).toHaveLength(0);
    expect(queryRunner.startTransaction).not.toHaveBeenCalled();
  });

  it('the AU overlay inherits the refusal', async () => {
    const { service } = await crm('au-immigration');
    await expect(
      service.createEntity(
        T,
        { type: EntityType.CASE, verticalAttributes: { vacStatus: 'verified' } } as any,
        'immigration',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // Coordinator's item 4 (2026-12-17): FR-6.4 says a new matter starts
  // `unpaid`. A route-owned key is accepted on create only when its value
  // equals the pack's declared `default` for that field; when absent, the
  // default is applied. Pack-driven: the immigration `case` declares
  // `vacStatus.default = "unpaid"`, core names no value.
  it('accepts a route-owned key whose value equals the pack default', async () => {
    const { service, inserted } = await crm('immigration');
    await service.createEntity(
      T,
      { type: EntityType.CASE, verticalAttributes: { vacStatus: 'unpaid', matter: { stage: 'lead' } } } as any,
      'immigration',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].verticalAttributes.vacStatus).toBe('unpaid');
  });

  it('applies the pack default when the route-owned key is absent', async () => {
    const { service, inserted } = await crm('immigration');
    await service.createEntity(
      T,
      { type: EntityType.CASE, verticalAttributes: { matter: { stage: 'lead' } } } as any,
      'immigration',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].verticalAttributes).toEqual({ matter: { stage: 'lead' }, vacStatus: 'unpaid' });
  });

  it('applies the default even when the create carries no verticalAttributes at all', async () => {
    const { service, inserted } = await crm('au-immigration');
    await service.createEntity(T, { type: EntityType.CASE } as any, 'immigration');
    expect(inserted[0].verticalAttributes).toEqual({ vacStatus: 'unpaid' });
  });

  it('a route-owned key with no declared default gets nothing applied', async () => {
    const { service, inserted } = await crm('immigration');
    await service.createEntity(T, { type: EntityType.CASE, verticalAttributes: {} } as any, 'immigration');
    const attrs = inserted[0].verticalAttributes;
    for (const k of ['vacVerification', 'vacCardAuthority', 'vacEvidenceSubmission', 'vacAlertDismissals']) {
      expect(attrs).not.toHaveProperty(k);
    }
  });

  it('a non-case type in the same pack gets no default (a person is not a matter)', async () => {
    const { service, inserted } = await crm('immigration');
    await service.createEntity(
      T,
      { type: EntityType.PERSON, firstName: 'A', verticalAttributes: { note: 'x' } } as any,
      'immigration',
    );
    expect(inserted[0].verticalAttributes).toEqual({ note: 'x' });
  });

  it('GRC: the same key names on an obligation are created as before, and no default is applied (stacking)', async () => {
    const { service, inserted } = await crm('ae-grc');
    await service.createEntity(
      T,
      { type: EntityType.OBLIGATION, verticalAttributes: { vacStatus: 'anything' } } as any,
      'grc',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].verticalAttributes).toEqual({ vacStatus: 'anything' });

    const second = await crm('ae-grc');
    await second.service.createEntity(T, { type: EntityType.OBLIGATION, verticalAttributes: {} } as any, 'grc');
    expect(second.inserted[0].verticalAttributes).toEqual({});
  });
});
