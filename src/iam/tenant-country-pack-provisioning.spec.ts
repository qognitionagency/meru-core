import { BadRequestException, HttpException, InternalServerErrorException, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { Tenant, TenantPlan, VerticalType } from './entities/tenant.entity';
import { User } from './entities/user.entity';
import { TenantSetting } from '../tenant/entities/tenant-setting.entity';
import { TenantConfigPin } from './entities/tenant-config-pin.entity';
import { ConfigPack } from '../tenant/entities/config-pack.entity';
import { TenantConnector } from '../integrations/entities/tenant-connector.entity';
import { TenantSignupInvite } from './entities/tenant-signup-invite.entity';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { ConfigPackService } from '../tenant/services/config-pack.service';
import { MeruErrorCode } from '../common/types';
import { AddTenantConfigPinUnique1757600000000 } from '../migrations/1757600000000-AddTenantConfigPinUnique';
import { ALL_MIGRATIONS } from '../config/migrations';
import { AuditSeverity } from '../audit/entities/audit-log.entity';

/**
 * ADR 0037 D1 (accepted 2026-12-17): a firm's country pack is chosen at
 * provisioning and pinned IN THE SAME TRANSACTION as the tenant, on both
 * creation paths (`POST /tenants` → provisionTenant, `POST /tenants/signup`
 * → createTenant). Run over the SHIPPED packs through the real loader.
 *
 * The database is an in-memory fake with real transaction semantics: writes
 * are staged and only become visible on commit; rollback discards them. So
 * "a failed pin leaves no tenant and no user" is asserted on what was
 * committed, not on which mocks were called.
 */
const ENTITY_NAMES = new Map<unknown, string>([
  [Tenant, 'Tenant'],
  [User, 'User'],
  [TenantSetting, 'TenantSetting'],
  [TenantConfigPin, 'TenantConfigPin'],
  [TenantConnector, 'TenantConnector'],
  [ConfigPack, 'ConfigPack'],
  [TenantSignupInvite, 'TenantSignupInvite'],
]);

async function shippedPacks(extra: any[] = []) {
  const rows = new Map<string, any>();
  let n = 0;
  await new ConfigPackLoaderService({
    findOne: async ({ where }: any) => rows.get(where.code) ?? null,
    create: (x: any) => x,
    save: async (x: any) => (rows.set(x.code, { id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, ...x }), x),
  } as any).reload();
  return [...rows.values(), ...extra];
}

function fakeDb(packs: any[], opts: { failOn?: string; invite?: any } = {}) {
  const committed: Record<string, any[]> = {
    Tenant: [], User: [], TenantSetting: [], TenantConfigPin: [], TenantConnector: [],
  };
  let staged: Array<[string, any]> = [];
  const match = (row: any, where: any) => Object.entries(where ?? {}).every(([k, v]) => row[k] === v);
  const manager: any = {
    find: jest.fn(async (E: unknown, o: any = {}) => {
      const name = ENTITY_NAMES.get(E);
      if (name === 'ConfigPack') return packs.filter((p) => match(p, o.where));
      return (committed[name!] ?? []).filter((r) => match(r, o.where));
    }),
    findOne: jest.fn(async (E: unknown, o: any = {}) => {
      const name = ENTITY_NAMES.get(E);
      if (name === 'ConfigPack') return packs.find((p) => match(p, o.where)) ?? null;
      return (committed[name!] ?? []).find((r) => match(r, o.where)) ?? null;
    }),
    create: jest.fn((E: unknown, data: any) => {
      const out = Array.isArray(data) ? data.map((d) => ({ ...d })) : { ...data };
      for (const o of Array.isArray(out) ? out : [out]) Object.defineProperty(o, '__e', { value: ENTITY_NAMES.get(E) });
      return out;
    }),
    save: jest.fn(async (a: any, b?: any) => {
      const [name, data] = b === undefined ? [(Array.isArray(a) ? a[0] : a).__e, a] : [ENTITY_NAMES.get(a)!, b];
      if (opts.failOn === name) throw new Error(`insert into ${name} failed`);
      for (const d of Array.isArray(data) ? data : [data]) staged.push([name, d]);
      return data;
    }),
    // signup's atomic invite burn
    createQueryBuilder: jest.fn(() => {
      const qb: any = {
        update: () => qb, set: () => qb, where: () => qb, andWhere: () => qb, returning: () => qb,
        execute: async () => ({ raw: opts.invite ? [opts.invite] : [] }),
      };
      return qb;
    }),
  };
  const queryRunner = {
    connect: jest.fn(async () => undefined),
    startTransaction: jest.fn(async () => { staged = []; }),
    commitTransaction: jest.fn(async () => {
      for (const [name, d] of staged) (committed[name] ??= []).push(d);
      staged = [];
    }),
    rollbackTransaction: jest.fn(async () => { staged = []; }),
    release: jest.fn(async () => undefined),
    manager,
  };
  return { dataSource: { createQueryRunner: () => queryRunner, getRepository: () => ({}) }, queryRunner, committed };
}

async function world(opts: { failOn?: string; extraPacks?: any[]; invite?: any } = {}) {
  const packs = await shippedPacks(opts.extraPacks);
  const db = fakeDb(packs, opts);
  const audit = { logEvent: jest.fn(async (r: any) => r) };
  const mail = { sendWelcome: jest.fn(async () => ({ delivered: true })) };
  const service = new TenantProvisioningService(
    undefined as never, undefined as never, undefined as never, undefined as never,
    db.dataSource as never, undefined as never, mail as never, audit as never,
  );
  const inviteUser = jest.fn(async () => ({ inviteSent: true, inviteUrl: 'x' }));
  return { service, db, audit, inviteUser, packs };
}

const OPERATOR = 'op-1';
const base = (over: Record<string, unknown> = {}) => ({
  name: 'Harbour Migration',
  slug: 'harbour',
  vertical: VerticalType.IMMIGRATION,
  plan: TenantPlan.PROFESSIONAL,
  adminEmail: 'owner@example.test',
  ...over,
});
const err = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);
const body = (e: unknown) => (e as HttpException).getResponse() as any;

describe('ADR 0037 D1: POST /tenants (provisionTenant) pins the country pack in the same transaction', () => {
  const env = process.env.COUNTRY_PACK_ENFORCEMENT;
  beforeEach(() => {
    delete process.env.COUNTRY_PACK_ENFORCEMENT;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (env === undefined) delete process.env.COUNTRY_PACK_ENFORCEMENT;
    else process.env.COUNTRY_PACK_ENFORCEMENT = env;
  });

  it('country AU: tenant and pin commit together; pinnedBy is the operator; country:AU derived into modules', async () => {
    const w = await world();
    const au = w.packs.find((p) => p.code === 'au-immigration');
    const res = await w.service.provisionTenant(base({ country: 'AU' }) as any, w.inviteUser, OPERATOR);
    expect(w.db.committed.Tenant).toHaveLength(1);
    const tenant = w.db.committed.Tenant[0];
    expect(w.db.committed.TenantConfigPin).toEqual([
      expect.objectContaining({ tenantId: tenant.id, configPackId: au.id, pinnedVersion: au.version, pinnedBy: OPERATOR }),
    ]);
    expect(tenant.settings.modules.filter((m: string) => m.startsWith('country:'))).toEqual(['country:AU']);
    expect(res.countryPack).toEqual({
      state: 'pinned', code: 'au-immigration', country: 'AU', pinnedVersion: au.version, servedVersion: au.version,
    });
  });

  it('a country with no pack for the vertical: 400 MER-VAL-0006 naming the countries that exist; nothing committed, no invite', async () => {
    const w = await world();
    const e = await err(w.service.provisionTenant(base({ country: 'FR' }) as any, w.inviteUser, OPERATOR));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e)).toMatchObject({
      code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE,
      details: { field: 'country', value: 'FR', allowed: ['AU', 'CA', 'GB', 'NZ'] },
    });
    expect(w.db.committed.Tenant).toEqual([]);
    expect(w.inviteUser).not.toHaveBeenCalled();
  });

  it('THE pin insert fails: rolled back, no tenant, no connector, no admin invited', async () => {
    const w = await world({ failOn: 'TenantConfigPin' });
    const e = await err(
      w.service.provisionTenant(base({ country: 'AU', connectors: ['au-home-affairs'] }) as any, w.inviteUser, OPERATOR),
    );
    expect((e as Error).message).toBe('insert into TenantConfigPin failed');
    expect(w.db.queryRunner.rollbackTransaction).toHaveBeenCalled();
    expect(w.db.committed.Tenant).toEqual([]);
    expect(w.db.committed.TenantConnector).toEqual([]);
    expect(w.db.committed.TenantConfigPin).toEqual([]);
    expect(w.inviteUser).not.toHaveBeenCalled();
    expect(w.db.queryRunner.release).toHaveBeenCalled();
  });

  it('no country, COUNTRY_PACK_ENFORCEMENT unset: created as before (unpinned, state missing), modules untouched', async () => {
    const w = await world();
    const res = await w.service.provisionTenant(
      base({ modules: ['country:AU', 'country:NZ'] }) as any, w.inviteUser, OPERATOR,
    );
    expect(w.db.committed.Tenant).toHaveLength(1);
    expect(w.db.committed.TenantConfigPin).toEqual([]);
    expect(w.db.committed.Tenant[0].settings.modules).toEqual(expect.arrayContaining(['country:AU', 'country:NZ']));
    expect(res.countryPack).toMatchObject({ state: 'missing', code: null, country: null });
    expect(w.inviteUser).toHaveBeenCalledTimes(1);
  });

  it('no country, COUNTRY_PACK_ENFORCEMENT=on: 400 MER-VAL-0002, nothing committed', async () => {
    process.env.COUNTRY_PACK_ENFORCEMENT = 'on';
    const w = await world();
    const e = await err(w.service.provisionTenant(base() as any, w.inviteUser, OPERATOR));
    expect(body(e)).toMatchObject({ code: MeruErrorCode.VALIDATION_REQUIRED_FIELD, details: { field: 'country' } });
    expect(w.db.committed.Tenant).toEqual([]);
  });

  it('a modules country entry that disagrees with country: 400, nothing committed', async () => {
    const w = await world();
    const e = await err(w.service.provisionTenant(base({ country: 'AU', modules: ['country:NZ'] }) as any, w.inviteUser, OPERATOR));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.db.committed.Tenant).toEqual([]);
  });

  it('operator "no country pack": base pack by decision, recorded on settings with a CRITICAL audit row, no pin', async () => {
    const w = await world();
    const reason = 'Demo firm, shows the base pack on purpose';
    const res = await w.service.provisionTenant(
      base({ countryPack: 'none', countryPackReason: reason }) as any, w.inviteUser, OPERATOR,
    );
    const tenant = w.db.committed.Tenant[0];
    expect(w.db.committed.TenantConfigPin).toEqual([]);
    expect(tenant.settings.countryPack).toMatchObject({ state: 'none', reason, decidedBy: OPERATOR });
    expect(typeof tenant.settings.countryPack.decidedAt).toBe('string');
    expect(res.countryPack).toMatchObject({ state: 'none', reason });
    expect(w.audit.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: tenant.id, severity: AuditSeverity.CRITICAL, context: expect.objectContaining({ event: 'tenant.country_pack_none' }) }),
    );
  });

  it.each([
    ['without a reason', { countryPack: 'none' }],
    ['with a short reason', { countryPack: 'none', countryPackReason: 'demo' }],
    ['together with a country', { countryPack: 'none', countryPackReason: 'Demo firm, base pack', country: 'AU' }],
  ])('"no country pack" %s: 400, nothing committed', async (_l, over) => {
    const w = await world();
    const e = await err(w.service.provisionTenant(base(over) as any, w.inviteUser, OPERATOR));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.db.committed.Tenant).toEqual([]);
  });

  it('a vertical with no country packs (labour): a country is refused; without one the firm is created on the base pack', async () => {
    const w = await world();
    const e = await err(w.service.provisionTenant(base({ vertical: VerticalType.LABOUR, country: 'AU' }) as any, w.inviteUser, OPERATOR));
    expect(e).toBeInstanceOf(BadRequestException);
    const res = await w.service.provisionTenant(base({ vertical: VerticalType.LABOUR }) as any, w.inviteUser, OPERATOR);
    expect(res.countryPack).toMatchObject({ state: 'none', code: null });
  });

  it('two active overlays for one (vertical, country): 500, nothing committed', async () => {
    const w = await world({
      extraPacks: [{ id: '00000000-0000-4000-8000-0000000000ff', code: 'au-immigration-dup', vertical: 'immigration', version: '1.0.0', isActive: true, schema: { country: 'AU' } }],
    });
    const e = await err(w.service.provisionTenant(base({ country: 'AU' }) as any, w.inviteUser, OPERATOR));
    expect(e).toBeInstanceOf(InternalServerErrorException);
    expect(w.db.committed.Tenant).toEqual([]);
  });

  it('GRC: country AE pins ae-grc the same way (stacking: same code path, no immigration vocabulary)', async () => {
    const w = await world();
    const res = await w.service.provisionTenant(base({ vertical: VerticalType.GRC, country: 'AE' }) as any, w.inviteUser, OPERATOR);
    expect(res.countryPack).toMatchObject({ state: 'pinned', code: 'ae-grc', country: 'AE' });
  });
});

describe('ADR 0037 D1: POST /tenants/signup (createTenant) pins in its existing transaction', () => {
  const token = 'tok-123';
  const invite = () => ({
    id: 'inv-1', email: 'owner@example.test', issuedBy: OPERATOR,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    allowedSlug: null, allowedVertical: null, allowedPlan: null,
  });
  const dto = (over: Record<string, unknown> = {}) => ({
    name: 'Harbour Migration', slug: 'harbour', vertical: VerticalType.IMMIGRATION,
    firstName: 'Ana', lastName: 'Lee', email: 'owner@example.test', password: 'correct-horse-1', token, ...over,
  });
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('country AU: tenant, owner and pin commit together; pinnedBy is null (no session at signup)', async () => {
    const w = await world({ invite: invite() });
    const res = await w.service.createTenant(dto({ country: 'AU' }) as any);
    expect(w.db.committed.Tenant).toHaveLength(1);
    expect(w.db.committed.User).toHaveLength(1);
    expect(w.db.committed.TenantConfigPin).toEqual([
      expect.objectContaining({ tenantId: w.db.committed.Tenant[0].id, pinnedBy: null }),
    ]);
    expect((res as any).countryPack).toMatchObject({ state: 'pinned', code: 'au-immigration' });
  });

  it('THE pin insert fails: no tenant and no user are left behind', async () => {
    const w = await world({ invite: invite(), failOn: 'TenantConfigPin' });
    const e = await err(w.service.createTenant(dto({ country: 'AU' }) as any));
    expect((e as Error).message).toBe('insert into TenantConfigPin failed');
    expect(w.db.committed.Tenant).toEqual([]);
    expect(w.db.committed.User).toEqual([]);
    expect(w.db.queryRunner.rollbackTransaction).toHaveBeenCalled();
  });

  it('an unknown country: 400 before anything is committed', async () => {
    const w = await world({ invite: invite() });
    const e = await err(w.service.createTenant(dto({ country: 'FR' }) as any));
    expect(body(e)).toMatchObject({ code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE });
    expect(w.db.committed.Tenant).toEqual([]);
  });

  it('no country (ImmiStack onboarding today): created unpinned as before, state missing', async () => {
    const w = await world({ invite: invite() });
    const res = await w.service.createTenant(dto() as any);
    expect(w.db.committed.TenantConfigPin).toEqual([]);
    expect((res as any).countryPack).toMatchObject({ state: 'missing' });
  });
});

/**
 * ADR 0037: `country:XX` is derived from the pin and cannot be changed
 * through entitlements, on either route (`PUT /tenants/me/entitlements`,
 * operator `PUT /tenants/:id/entitlements`).
 */
describe('ADR 0037: country entries cannot be changed through entitlements', () => {
  const env = process.env.COUNTRY_PACK_ENFORCEMENT;
  afterEach(() => {
    if (env === undefined) delete process.env.COUNTRY_PACK_ENFORCEMENT;
    else process.env.COUNTRY_PACK_ENFORCEMENT = env;
  });

  async function entitlementWorld(opts: { pinned?: string; modules?: string[]; vertical?: VerticalType }) {
    const packs = await shippedPacks();
    const tenant: any = {
      id: '11111111-1111-4111-8111-111111111111',
      vertical: opts.vertical ?? VerticalType.IMMIGRATION,
      plan: TenantPlan.PROFESSIONAL,
      status: 'trial',
      settings: { modules: opts.modules ?? ['crm', 'cases'] },
    };
    const pinPack = opts.pinned ? packs.find((p) => p.code === opts.pinned) : null;
    const pins = pinPack
      ? [{ tenantId: tenant.id, configPackId: pinPack.id, pinnedVersion: pinPack.version, configPack: pinPack }]
      : [];
    const tenantRepo = {
      findOne: jest.fn(async () => tenant),
      save: jest.fn(async (t: any) => t),
    };
    const ids = (w: any) => (w?.tenantId?._value as string[] | undefined) ?? [w?.tenantId];
    const manager = {
      find: jest.fn(async (E: unknown, o: any = {}) => {
        if (E === TenantConfigPin) return pins.filter((p) => ids(o.where).includes(p.tenantId));
        if (E === ConfigPack) return packs.filter((p) => p.vertical === o.where.vertical && p.isActive === o.where.isActive);
        return [];
      }),
    };
    // getEntitlements' lean read (derived country): same pin, same packs.
    (manager as any).query = jest.fn(async (q: string, params: any[]) => {
      const tag = /country-pack:(\w+)/.exec(q)?.[1];
      if (tag === 'tenant') return [{ vertical: tenant.vertical, decision: null }];
      if (tag === 'pins') return pins.map((p) => ({ configPackId: p.configPackId }));
      if (tag === 'packs')
        return packs.filter((p) => p.vertical === params[0] && p.isActive).map((p) => ({
          id: p.id, code: p.code, version: p.version, country: p.schema?.country ?? null, boundTypes: [],
        }));
      throw new Error(`unexpected SQL ${q}`);
    });
    jest.requireActual('../tenant/services/country-pack').forgetAllCountryPackCaches();
    const dataSource = { manager, getRepository: () => ({ find: async () => [] }) };
    const service = new TenantProvisioningService(
      tenantRepo as never, undefined as never, undefined as never, undefined as never,
      dataSource as never, undefined as never, undefined as never, undefined as never,
    );
    return { service, tenant, tenantRepo };
  }

  it.each(['own', 'operator'] as const)('%s route, pinned AU firm: country:NZ is a 400; nothing saved', async (route) => {
    const w = await entitlementWorld({ pinned: 'au-immigration', modules: ['crm', 'country:AU'] });
    const call =
      route === 'own'
        ? w.service.updateOwnEntitlements(w.tenant.id, ['crm', 'country:NZ'])
        : w.service.updateEntitlementsAsOperator(w.tenant.id, ['crm', 'country:NZ']);
    const e = await err(call);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e).message).toMatch(/country is set by the country pack, not by entitlements/);
    expect(w.tenantRepo.save).not.toHaveBeenCalled();
  });

  it.each(['own', 'operator'] as const)('%s route, pinned AU firm: echoing country:AU, or omitting it, keeps exactly country:AU', async (route) => {
    for (const modules of [['crm', 'country:AU'], ['crm']]) {
      const w = await entitlementWorld({ pinned: 'au-immigration', modules: ['crm', 'country:AU'] });
      if (route === 'own') await w.service.updateOwnEntitlements(w.tenant.id, modules);
      else await w.service.updateEntitlementsAsOperator(w.tenant.id, modules);
      expect(w.tenant.settings.modules.filter((m: string) => m.startsWith('country:'))).toEqual(['country:AU']);
    }
  });

  it('unpinned firm, COUNTRY_PACK_ENFORCEMENT unset: accepted as before (ImmiStack onboarding still saves countries)', async () => {
    delete process.env.COUNTRY_PACK_ENFORCEMENT;
    const w = await entitlementWorld({ modules: ['crm'] });
    await w.service.updateOwnEntitlements(w.tenant.id, ['crm', 'country:AU']);
    expect(w.tenant.settings.modules).toContain('country:AU');
  });

  it('unpinned firm, COUNTRY_PACK_ENFORCEMENT=on: a country change is a 400', async () => {
    process.env.COUNTRY_PACK_ENFORCEMENT = 'on';
    const w = await entitlementWorld({ modules: ['crm'] });
    const e = await err(w.service.updateOwnEntitlements(w.tenant.id, ['crm', 'country:AU']));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.tenantRepo.save).not.toHaveBeenCalled();
  });

  it('GRC firm pinned to ae-grc: same rule, same code path', async () => {
    const w = await entitlementWorld({ vertical: VerticalType.GRC, pinned: 'ae-grc', modules: ['crm', 'country:AE'] });
    const e = await err(w.service.updateEntitlementsAsOperator(w.tenant.id, ['crm', 'country:SA']));
    expect(e).toBeInstanceOf(BadRequestException);
  });
});

/**
 * ADR 0037 D1 "one pin per vertical", and the coordinator's 2026-12-17 add:
 * `pinnedBy` is the acting user from the token, never the body.
 */
describe('ADR 0037: POST /config-packs/pin/:tenantId', () => {
  const T = '22222222-2222-4222-8222-222222222222';
  async function pinWorld(opts: { modules?: string[] | null; vertical?: string; auditFails?: boolean } = {}) {
    const packs = await shippedPacks();
    const byId = (id: string) => packs.find((p) => p.id === id);
    const pins: any[] = [];
    const tenant: any = {
      id: T, vertical: opts.vertical ?? 'immigration',
      settings: opts.modules === null ? {} : { modules: opts.modules ?? ['crm', 'country:NZ'] },
    };
    const pinRepo: any = {
      find: async ({ where }: any) => pins.filter((p) => p.tenantId === where.tenantId).map((p) => ({ ...p, configPack: byId(p.configPackId) })),
      findOne: async ({ where }: any) => pins.find((p) => p.tenantId === where.tenantId && p.configPackId === where.configPackId) ?? null,
      create: (x: any) => ({ ...x }),
      // By primary key, as TypeORM does: an existing row is replaced, a new one inserted.
      save: async (x: any) => {
        const row = { ...x, id: x.id ?? `pin-${pins.length + 1}` };
        const at = pins.findIndex((p) => p.id === row.id);
        if (at >= 0) pins[at] = row; else pins.push(row);
        return row;
      },
      remove: async (x: any) => { pins.splice(pins.findIndex((p) => p.id === x.id), 1); },
    };
    const lockQb: any = { setLock: () => lockQb, where: () => lockQb, getOne: async () => tenant };
    const txManager = {
      getRepository: () => pinRepo,
      // The tenant row, read with SELECT ... FOR UPDATE.
      createQueryBuilder: () => lockQb,
      save: async (_E: unknown, x: any) => x,
    };
    pinRepo.manager = { transaction: async (cb: any) => cb(txManager) };
    const packRepo = { findOne: async ({ where }: any) => byId(where.id) ?? null };
    const audit = { logEvent: jest.fn(async (x: any) => { if (opts.auditFails) throw new Error('audit down'); return x; }) };
    const svc = new ConfigPackService(packRepo as any, pinRepo, audit as any);
    const pack = (code: string) => packs.find((p) => p.code === code);
    return { svc, pins, tenant, pack, audit };
  }

  // Anton, staging review 2026-12-17 (MEDIUM 6).
  describe('audit names the pack, on every pin and unpin, own tenant included', () => {
    it('a pin writes one row naming the pack code, id, version and country, filed under the firm', async () => {
      const w = await pinWorld();
      const au = w.pack('au-immigration');
      await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR);
      expect(w.audit.logEvent).toHaveBeenCalledTimes(1);
      const row = w.audit.logEvent.mock.calls[0][0];
      expect(row).toMatchObject({
        tenantId: T, userId: OPERATOR, entityType: 'tenant_config_pin', entityId: T,
        context: expect.objectContaining({ event: 'config_pack.pinned', configPackId: au.id, configPackCode: 'au-immigration', pinnedVersion: au.version, country: 'AU' }),
      });
      expect(row.description).toContain('au-immigration');
    });

    it('an unpin writes one row naming the pack it removed', async () => {
      const w = await pinWorld();
      const au = w.pack('au-immigration');
      await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR);
      w.audit.logEvent.mockClear();
      await w.svc.unpinFromTenant(T, au.id, OPERATOR);
      expect(w.pins).toHaveLength(0);
      expect(w.audit.logEvent).toHaveBeenCalledTimes(1);
      expect(w.audit.logEvent.mock.calls[0][0]).toMatchObject({
        tenantId: T, userId: OPERATOR,
        context: expect.objectContaining({ event: 'config_pack.unpinned', configPackId: au.id, configPackCode: 'au-immigration' }),
      });
    });

    it('a pin whose audit row cannot be written is refused (503), not made silently', async () => {
      const w = await pinWorld({ auditFails: true });
      const au = w.pack('au-immigration');
      const e = await err(w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR));
      expect((e as HttpException).getStatus()).toBe(503);
    });
  });

  it("a pack of another vertical is refused (400 MER-VAL-0005), nothing pinned, nothing derived", async () => {
    const w = await pinWorld({ vertical: 'grc' });
    const au = w.pack('au-immigration');
    const e = await err(w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR));
    expect((e as HttpException).getStatus()).toBe(400);
    expect(body(e)).toMatchObject({ code: MeruErrorCode.VALIDATION_CONSTRAINT });
    expect(w.pins).toHaveLength(0);
    expect(w.tenant.settings.modules).toEqual(['crm', 'country:NZ']);
    // GRC unaffected: a GRC pack on a GRC firm still pins.
    const ae = w.pack('ae-grc');
    await expect(w.svc.pinToTenant(T, { configPackId: ae.id, pinnedVersion: ae.version } as any, OPERATOR)).resolves.toBeDefined();
  });

  it('records the acting user as pinnedBy and ignores a body pinnedBy', async () => {
    const w = await pinWorld();
    const au = w.pack('au-immigration');
    await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version, pinnedBy: 'someone-else' } as any, OPERATOR);
    expect(w.pins).toEqual([expect.objectContaining({ tenantId: T, configPackId: au.id, pinnedBy: OPERATOR })]);
  });

  it('re-pinning the same pack updates the label and pinnedBy; no second row', async () => {
    const w = await pinWorld();
    const au = w.pack('au-immigration');
    await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: '1.0.0' } as any, 'op-a');
    await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, 'op-b');
    expect(w.pins).toHaveLength(1);
    expect(w.pins[0]).toMatchObject({ pinnedVersion: au.version, pinnedBy: 'op-b' });
  });

  it('a second pack of the same vertical: 409 MER-RES-0002, nothing written', async () => {
    const w = await pinWorld();
    const au = w.pack('au-immigration');
    const nz = w.pack('nz-immigration');
    await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR);
    const e = await err(w.svc.pinToTenant(T, { configPackId: nz.id, pinnedVersion: nz.version } as any, OPERATOR));
    expect((e as HttpException).getStatus()).toBe(409);
    expect(body(e)).toMatchObject({ code: MeruErrorCode.RESOURCE_ALREADY_EXISTS });
    expect(w.pins).toHaveLength(1);
  });

  it('derives country:XX into a stored module list; leaves a firm with no list alone', async () => {
    const w = await pinWorld();
    const au = w.pack('au-immigration');
    await w.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR);
    expect(w.tenant.settings.modules).toEqual(['crm', 'country:AU']);
    const w2 = await pinWorld({ modules: null });
    await w2.svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR);
    expect(w2.tenant.settings.modules).toBeUndefined();
  });
});

describe('ADR 0037 §4 stage 1: the loader refuses two overlays for one (vertical, country)', () => {
  it('names both codes; a lone overlay and a base are not affected', () => {
    const problems = ConfigPackLoaderService.duplicateCountryOverlays([
      { code: 'immigration', vertical: 'immigration' },
      { code: 'au-immigration', vertical: 'immigration', country: 'AU' },
      { code: 'au-immigration-2', extends: 'immigration', country: 'AU' },
      { code: 'nz-immigration', vertical: 'immigration', country: 'NZ' },
      { code: 'ae-grc', vertical: 'grc', country: 'AE' },
      { code: 'grc', vertical: 'grc' },
    ]);
    expect([...problems.keys()].sort()).toEqual(['au-immigration', 'au-immigration-2']);
    expect(problems.get('au-immigration')).toMatch(/au-immigration, au-immigration-2/);
  });

  it('the shipped packs have no duplicate', async () => {
    const packs = await shippedPacks();
    const keys = packs.filter((p) => p.schema?.country).map((p) => `${p.vertical}:${p.schema.country}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('M-0037a AddTenantConfigPinUnique1757600000000', () => {
  const runner = (pairs: number) => {
    const sql: string[] = [];
    return {
      sql,
      query: jest.fn(async (q: string) => (sql.push(q.replace(/\s+/g, ' ').trim()), /count\(\*\) AS pairs/.test(q) ? [{ pairs: String(pairs) }] : [])),
    };
  };
  it('up: creates the unique index when there are no duplicate pairs', async () => {
    const r = runner(0);
    await new AddTenantConfigPinUnique1757600000000().up(r as any);
    expect(r.sql[1]).toBe('CREATE UNIQUE INDEX IF NOT EXISTS "UQ_tenant_config_pins_tenant_pack" ON "tenant_config_pins" ("tenantId", "configPackId")');
  });
  it('up: refuses over duplicates and changes nothing', async () => {
    const r = runner(2);
    await expect(new AddTenantConfigPinUnique1757600000000().up(r as any)).rejects.toThrow(/2 \(tenantId, configPackId\) pair/);
    expect(r.sql).toHaveLength(1);
  });
  it('down: drops the index', async () => {
    const r = runner(0);
    await new AddTenantConfigPinUnique1757600000000().down(r as any);
    expect(r.sql).toEqual(['DROP INDEX IF EXISTS "UQ_tenant_config_pins_tenant_pack"']);
  });
  it('is registered in ALL_MIGRATIONS', () => {
    expect(ALL_MIGRATIONS).toContain(AddTenantConfigPinUnique1757600000000);
  });
});

/**
 * ADR 0037 D2: the operator sees each firm's country pack state. Read inside
 * the routes' existing `runAsGod`; these are the service halves.
 */
describe('ADR 0037 D2: country pack state on the operator list, stats and preview', () => {
  const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
  async function opWorld() {
    const packs = await shippedPacks();
    const au = packs.find((p) => p.code === 'au-immigration');
    const tenants: any[] = [
      { id: id(1), slug: 'pinned-au', name: 'A', vertical: 'immigration', status: 'trial', plan: 'free', settings: {} },
      { id: id(2), slug: 'none-by-decision', name: 'B', vertical: 'immigration', status: 'trial', plan: 'free', settings: { countryPack: { state: 'none', reason: 'Demo firm, base pack' } } },
      { id: id(3), slug: 'missing-imm', name: 'C', vertical: 'immigration', status: 'active', plan: 'free', settings: {} },
      { id: id(4), slug: 'labour', name: 'D', vertical: 'labour', status: 'trial', plan: 'free', settings: {} },
      { id: id(5), slug: 'missing-grc', name: 'E', vertical: 'grc', status: 'trial', plan: 'free', settings: {} },
    ];
    const pins = [{ tenantId: id(1), configPackId: au.id, pinnedVersion: '2.0.0', configPack: au }];
    const manager = {
      find: jest.fn(async (E: unknown, o: any = {}) => {
        if (E === TenantConfigPin) return pins.filter((p) => (o.where.tenantId._value ?? [o.where.tenantId]).includes(p.tenantId));
        if (E === ConfigPack) return packs.filter((p) => p.vertical === o.where.vertical && p.isActive === o.where.isActive);
        return [];
      }),
      findOne: jest.fn(async (E: unknown, o: any) => (E === Tenant ? tenants.find((t) => t.id === o.where.id) ?? null : null)),
      count: jest.fn(async () => 2),
      query: jest.fn(async () => [{ count: '3' }]),
    };
    const queryRunner = { connect: jest.fn(), release: jest.fn(), manager };
    const dataSource = { manager, createQueryRunner: () => queryRunner };
    const tenantRepo = { find: jest.fn(async () => tenants) };
    const userRepo = {
      createQueryBuilder: () => ({ select: () => ({ addSelect: () => ({ groupBy: () => ({ getRawMany: async () => [] }) }) }) }),
    };
    const service = new TenantProvisioningService(
      tenantRepo as never, userRepo as never, undefined as never, undefined as never,
      dataSource as never, undefined as never, undefined as never, undefined as never,
    );
    (service as any).calculateStorageUsage = async () => 0;
    return { service, au, manager };
  }

  it('list: pinned, none (decision), missing, none (no country packs), missing (GRC)', async () => {
    const w = await opWorld();
    const rows = await w.service.listAllTenants();
    const by = Object.fromEntries(rows.map((r: any) => [r.slug, r.countryPack]));
    expect(by['pinned-au']).toEqual({ state: 'pinned', code: 'au-immigration', country: 'AU', pinnedVersion: '2.0.0', servedVersion: w.au.version });
    expect(by['none-by-decision']).toMatchObject({ state: 'none', code: null, reason: 'Demo firm, base pack' });
    expect(by['missing-imm']).toMatchObject({ state: 'missing', code: null });
    expect(by['labour']).toMatchObject({ state: 'none', reason: 'This vertical has no country packs.' });
    expect(by['missing-grc']).toMatchObject({ state: 'missing' });
    // Two reads for five tenants: pins once, packs once per vertical.
    expect(w.manager.find.mock.calls.filter(([E]) => E === TenantConfigPin)).toHaveLength(1);
  });

  it('stats: countryPack only when asked (the controller asks for platform_admin only)', async () => {
    const w = await opWorld();
    expect(await w.service.getTenantStats(id(3))).not.toHaveProperty('countryPack');
    expect(await w.service.getTenantStats(id(3), { includeCountryPack: true })).toMatchObject({
      users: 2, entities: 3, countryPack: { state: 'missing' },
    });
  });

  it('preview: only the firms missing a pin, with the countries each could take; reads only', async () => {
    const w = await opWorld();
    const report = await w.service.countryPackPreview();
    expect(report).toEqual({
      enforcement: 'off',
      missing: [
        expect.objectContaining({ id: id(3), slug: 'missing-imm', vertical: 'immigration', availableCountries: ['AU', 'CA', 'GB', 'NZ'] }),
        expect.objectContaining({ id: id(5), slug: 'missing-grc', vertical: 'grc', availableCountries: ['AE', 'BH', 'QA', 'SA'] }),
      ],
      counts: { pinned: 1, none: 2, missing: 2 },
    });
  });
});

describe('ADR 0037 D2: GET /tenants/:id/stats asks for the country pack only for platform_admin', () => {
  const { TenantProvisioningController } = jest.requireActual('./tenant-provisioning.controller');
  const OWN = '00000000-0000-4000-8000-0000000000c1';
  const OTHER = '00000000-0000-4000-8000-0000000000c2';
  const make = () => {
    const getTenantStats = jest.fn(async () => ({}));
    const runAsGod = jest.fn(async (_u: string, _t: string, _r: string, work: () => unknown) => work());
    const c = new TenantProvisioningController({ getTenantStats } as any, { runAsGod } as any, {} as any);
    return { c, getTenantStats, runAsGod };
  };
  it('staff, own firm: no country pack', async () => {
    const w = make();
    await w.c.getStats({ user: { id: 's', tenantId: OWN, roles: ['staff'] } } as any, OWN);
    expect(w.getTenantStats).toHaveBeenCalledWith(OWN, { includeCountryPack: false });
  });
  it('platform_admin, another firm: through runAsGod, with the country pack', async () => {
    const w = make();
    await w.c.getStats({ user: { id: 'op', tenantId: OWN, roles: ['platform_admin'] } } as any, OTHER);
    expect(w.runAsGod).toHaveBeenCalledWith('op', OTHER, expect.any(String), expect.any(Function));
    expect(w.getTenantStats).toHaveBeenCalledWith(OTHER, { includeCountryPack: true });
  });
});

describe('ADR 0037 D2: GET /health/capabilities counts firms by country pack state', () => {
  it('counts live firms in each state; unreadable is null, never zero', async () => {
    const packs = await shippedPacks();
    const au = packs.find((p) => p.code === 'au-immigration');
    const tenants = [
      { id: 't1', vertical: 'immigration', settings: {} },
      { id: 't2', vertical: 'immigration', settings: {} },
      { id: 't3', vertical: 'labour', settings: {} },
    ];
    const manager = {
      find: jest.fn(async (E: unknown, o: any = {}) => {
        if (E === Tenant) return tenants;
        if (E === TenantConfigPin) return [{ tenantId: 't1', configPackId: au.id, pinnedVersion: au.version, configPack: au }];
        if (E === ConfigPack) return packs.filter((p) => p.vertical === o.where.vertical && p.isActive === o.where.isActive);
        return [];
      }),
    };
    const { CapabilitiesService } = jest.requireActual('../health/capabilities.service');
    const svc = new CapabilitiesService({ get: () => undefined } as any, { manager } as any);
    expect(await svc.countryPackCounts()).toEqual({ pinned: 1, none: 1, missing: 1 });
    const broken = new CapabilitiesService({ get: () => undefined } as any, {
      manager: { find: async () => { throw new Error('down'); } },
    } as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(await broken.countryPackCounts()).toBeNull();
    jest.restoreAllMocks();
  });
});

/**
 * ADR 0037 D3: `CountryPackGuard`, behind `COUNTRY_PACK_ENFORCEMENT` (default
 * off). Off: nothing a caller sees changes (would-be refusals are logged and
 * counted). On: a `missing` firm's writes are refused 409 MER-TENANT-0016;
 * reads are never guarded.
 *
 * Owen's gate (2026-12-17): the decision must be cheap. The fake database
 * answers the guard's three tagged queries and counts them; `find` (which
 * would load whole pack rows) is not provided at all.
 */
describe('ADR 0037 D3: CountryPackGuard', () => {
  const { CountryPackGuard, COUNTRY_PACK_RECORD_TYPE } = jest.requireActual('../tenant/guards/country-pack.guard');
  const cache = jest.requireActual('../tenant/services/country-pack');
  const { Reflector } = jest.requireActual('@nestjs/core');
  const env = process.env.COUNTRY_PACK_ENFORCEMENT;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    cache.forgetAllCountryPackCaches();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (env === undefined) delete process.env.COUNTRY_PACK_ENFORCEMENT;
    else process.env.COUNTRY_PACK_ENFORCEMENT = env;
  });

  const TID = '33333333-3333-4333-8333-333333333333';
  // What the summary SQL computes in Postgres, computed here from the shipped packs.
  const summaryRows = (packs: any[], vertical: string) =>
    packs
      .filter((p) => p.vertical === vertical && p.isActive)
      .map((p) => ({
        id: p.id,
        code: p.code,
        version: p.version,
        country: p.schema?.country ?? null,
        boundTypes: Array.from(new Set((p.schema?.workflows ?? [])
          .filter((w: any) => typeof w.stageAttribute === 'string' && typeof w.entityType === 'string')
          .map((w: any) => w.entityType))),
      }));

  async function guardWorld(opts: { vertical?: string; pinned?: string; decision?: string; throws?: boolean; recordType?: string; importMappings?: any[] } = {}) {
    const packs = await shippedPacks();
    const state = { pinned: opts.pinned ? packs.find((p) => p.code === opts.pinned).id : null as string | null };
    const sql: string[] = [];
    const tag = (q: string) => /country-pack:(\w+)/.exec(q)?.[1] ?? 'untagged';
    const manager = {
      query: jest.fn(async (q: string, params: any[]) => {
        sql.push(q);
        if (opts.throws) throw new Error('database unavailable');
        switch (tag(q)) {
          case 'tenant':
            return params[0] === TID ? [{ vertical: opts.vertical ?? 'immigration', decision: opts.decision ?? null }] : [];
          case 'pins':
            return params[0] === TID && state.pinned ? [{ configPackId: state.pinned }] : [];
          case 'packs':
            return summaryRows(packs, params[0]);
          case 'record':
            return opts.recordType && params[1] === TID ? [{ type: opts.recordType }] : [];
          case 'import':
            return Array.from(new Set(packs
              .filter((p) => p.vertical === params[0] && p.isActive)
              .flatMap((p) => (opts.importMappings ?? p.schema?.importMappings ?? [])
                .filter((m: any) => m.key === params[1])
                .map((m: any) => m.targetEntityType)))).map((type) => ({ type }));
        }
        throw new Error(`unexpected SQL: ${q}`);
      }),
    };
    const guard = new CountryPackGuard(new Reflector(), { manager } as any);
    const count = (t: string) => sql.filter((q) => tag(q) === t).length;
    return { guard, manager, sql, count, state, packs };
  }
  const handler = (source?: string) => {
    const fn = () => undefined;
    if (source) Reflect.defineMetadata(COUNTRY_PACK_RECORD_TYPE, source, fn);
    return fn;
  };
  const ctx = (h: () => void, req: any) =>
    ({ getHandler: () => h, getClass: () => class {}, switchToHttp: () => ({ getRequest: () => req }) }) as any;
  const user = { id: 'u1', tenantId: TID, roles: ['staff'] };
  const write = (w: any, source?: string, b: any = {}, params: any = {}, query: any = {}) =>
    w.guard.canActivate(ctx(handler(source), { user, body: b, params, query }));

  describe('COUNTRY_PACK_ENFORCEMENT unset (default off): zero behaviour change', () => {
    it.each([
      ['a missing immigration firm creating a case', {}, 'body', { type: 'case' }],
      ['a missing immigration firm transitioning a workflow', {}, undefined, {}],
    ])('%s: allowed, logged as a would-be refusal', async (_l, o, source, b) => {
      delete process.env.COUNTRY_PACK_ENFORCEMENT;
      const w = await guardWorld(o as any);
      await expect(write(w, source as any, b)).resolves.toBe(true);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/would refuse/);
    });

    it('a read failure is not a 503 while off: allowed, logged', async () => {
      process.env.COUNTRY_PACK_ENFORCEMENT = 'off';
      const w = await guardWorld({ throws: true });
      await expect(write(w)).resolves.toBe(true);
    });
  });

  describe('COUNTRY_PACK_ENFORCEMENT=on', () => {
    beforeEach(() => (process.env.COUNTRY_PACK_ENFORCEMENT = 'on'));

    it('missing firm, POST /crm/entities type case (a type a pack of the vertical binds): 409 MER-TENANT-0016', async () => {
      const w = await guardWorld();
      const e = await err(write(w, 'body', { type: 'case' }));
      expect((e as HttpException).getStatus()).toBe(409);
      expect(body(e)).toMatchObject({
        code: MeruErrorCode.TENANT_COUNTRY_PACK_REQUIRED,
        message: 'This firm has no country pack. Ask the operator to set one.',
      });
    });

    it('missing firm, POST /crm/entities type person (bound by no pack): allowed', async () => {
      const w = await guardWorld();
      await expect(write(w, 'body', { type: 'person' })).resolves.toBe(true);
    });

    it('missing firm, PATCH /crm/entities/:id reads the record type: case refused, person allowed', async () => {
      const id = '44444444-4444-4444-8444-444444444444';
      const w = await guardWorld({ recordType: 'case' });
      await expect(write(w, 'entityParam', {}, { id })).rejects.toBeInstanceOf(HttpException);
      const w2 = await guardWorld({ recordType: 'person' });
      await expect(write(w2, 'entityParam', {}, { id })).resolves.toBe(true);
    });

    it('missing IMMIGRATION firm, workflow transition or payment (no record type): 409, a pack of its vertical binds a stage', async () => {
      const w = await guardWorld();
      await expect(write(w)).rejects.toBeInstanceOf(HttpException);
    });

    it('missing GRC firm (paused vertical), workflow transition or payment: allowed, no GRC pack binds a stage', async () => {
      const w = await guardWorld({ vertical: 'grc' });
      await expect(write(w)).resolves.toBe(true);
      await expect(write(w, 'body', { type: 'obligation' })).resolves.toBe(true);
    });

    it.each([
      ['pinned to au-immigration', { pinned: 'au-immigration' }],
      ['pinned to ca-immigration', { pinned: 'ca-immigration' }],
      ['on the base pack by operator decision', { decision: 'none' }],
      ['in a vertical with no country packs (labour)', { vertical: 'labour' }],
      ['GRC pinned to ae-grc', { vertical: 'grc', pinned: 'ae-grc' }],
    ])('firm %s: allowed', async (_l, o) => {
      const w = await guardWorld(o as any);
      await expect(write(w, undefined, { type: 'case' })).resolves.toBe(true);
    });

    // Anton, staging review 2026-12-17 (MEDIUM 5).
    it('the PUT alias, convert and import commit carry the guard with the right record-type source', () => {
      const { GUARDS_METADATA } = jest.requireActual('@nestjs/common/constants');
      const { CrmController } = jest.requireActual('../crm/crm.controller');
      const { IntegrationsController } = jest.requireActual('../integrations/integrations.controller');
      const routes: Array<[Function, string]> = [
        [CrmController.prototype.replaceEntity, 'entityParam'],
        [CrmController.prototype.convertEntity, 'entityParam'],
        [IntegrationsController.prototype.runImport, 'importCommit'],
      ];
      for (const [h, source] of routes) {
        expect(Reflect.getMetadata(GUARDS_METADATA, h)).toContain(CountryPackGuard);
        expect(Reflect.getMetadata(COUNTRY_PACK_RECORD_TYPE, h)).toBe(source);
      }
    });

    it('import: a dry run is a read (never refused, nothing read); a commit is refused only for a mapping onto a bound type', async () => {
      const w = await guardWorld();
      await expect(write(w, 'importCommit', {}, { mappingKey: 'clients_csv' }, {})).resolves.toBe(true);
      expect(w.sql).toEqual([]);
      await expect(write(w, 'importCommit', {}, { mappingKey: 'clients_csv' }, { commit: 'true' })).resolves.toBe(true);
      const wCase = await guardWorld({ importMappings: [{ key: 'cases_csv', targetEntityType: 'case' }] });
      const e = await err(write(wCase, 'importCommit', {}, { mappingKey: 'cases_csv' }, { commit: 'true' }));
      expect((e as HttpException).getStatus()).toBe(409);
    });

    it('the pin cannot be read: 503 MER-SRV-0005, fail closed', async () => {
      const w = await guardWorld({ throws: true });
      const e = await err(write(w));
      expect((e as HttpException).getStatus()).toBe(503);
      expect(body(e)).toMatchObject({ code: MeruErrorCode.PAYMENT_GATE_UNAVAILABLE });
    });

    it("no tenant on the token: not this guard's question, nothing read", async () => {
      const w = await guardWorld();
      await expect(w.guard.canActivate(ctx(handler(), { user: { id: 'p', roles: ['platform_admin'] }, body: {}, params: {} }))).resolves.toBe(true);
      expect(w.sql).toEqual([]);
    });
  });

  describe("cost (Owen's gate): what a guarded write reads", () => {
    beforeEach(() => (process.env.COUNTRY_PACK_ENFORCEMENT = 'on'));

    it('never selects the pack schema json; the pack summary is computed in SQL', async () => {
      const w = await guardWorld();
      await expect(write(w, 'body', { type: 'person' })).resolves.toBe(true);
      const packSql = w.sql.find((q) => /country-pack:packs/.test(q))!;
      // `schema` appears only under a jsonb operator, never as a selected column.
      expect(packSql.replace(/schema\s*(->>?|#>>?)/g, '')).not.toMatch(/\bschema\b/);
      expect(w.sql.every((q) => !/SELECT\s+\*/i.test(q))).toBe(true);
    });

    it('a second guarded write for a missing firm reads no pack (vertical summary cached); its state is re-read, never cached', async () => {
      const w = await guardWorld();
      await expect(write(w, 'body', { type: 'person' })).resolves.toBe(true);
      await expect(write(w, 'body', { type: 'person' })).resolves.toBe(true);
      expect(w.count('packs')).toBe(1);
      expect(w.count('pins')).toBe(2);
    });

    it('a firm pinned after a refusal is not refused on its next write (missing is never cached)', async () => {
      const w = await guardWorld();
      await expect(write(w)).rejects.toBeInstanceOf(HttpException);
      w.state.pinned = w.packs.find((p: any) => p.code === 'au-immigration').id;
      await expect(write(w)).resolves.toBe(true);
    });

    it('a pinned firm is cached: a second write reads nothing', async () => {
      const w = await guardWorld({ pinned: 'au-immigration' });
      await write(w);
      const before = w.sql.length;
      await write(w);
      expect(w.sql.length).toBe(before);
    });

    it(`a stale "pinned" never outlives an unpin by more than ${30} s in another process, and not at all in this one`, async () => {
      const w = await guardWorld({ pinned: 'au-immigration' });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      await expect(write(w)).resolves.toBe(true);
      w.state.pinned = null; // unpinned by another process: no invalidation reaches this one
      now.mockReturnValue(1_000_000 + cache.FIRM_STATE_TTL_MS - 1);
      await expect(write(w)).resolves.toBe(true); // within the bound
      now.mockReturnValue(1_000_000 + cache.FIRM_STATE_TTL_MS);
      await expect(write(w)).rejects.toBeInstanceOf(HttpException); // bound reached
      expect(cache.FIRM_STATE_TTL_MS).toBe(30_000);
    });

    it('an unpin in this process invalidates at once (ConfigPackService.unpinFromTenant)', async () => {
      const w = await guardWorld({ pinned: 'au-immigration' });
      await expect(write(w)).resolves.toBe(true);
      w.state.pinned = null;
      const pinRepo = { findOne: async () => ({ tenantId: TID }), remove: async () => undefined };
      // The unpin is audited before it happens (Anton, 2026-12-17), so the audit must answer.
      await new ConfigPackService({} as any, pinRepo as any, { logEvent: async () => undefined } as any).unpinFromTenant(TID, 'any');
      await expect(write(w)).rejects.toBeInstanceOf(HttpException);
    });

    it('a pack load or reload invalidates the vertical summaries', async () => {
      const w = await guardWorld();
      await write(w, 'body', { type: 'person' });
      await new ConfigPackLoaderService({
        findOne: async () => null, create: (x: any) => x, save: async (x: any) => x,
      } as any).reload();
      await write(w, 'body', { type: 'person' });
      expect(w.count('packs')).toBe(2);
    });
  });

  // Five ADR routes, plus the PUT alias, convert and import (Anton, 2026-12-17).
  it('is on exactly the ADR routes plus PUT, convert and import, and on no read', () => {
    const { CrmController } = jest.requireActual('../crm/crm.controller');
    const { WorkflowController } = jest.requireActual('../workflow/workflow.controller');
    const { PaymentsController } = jest.requireActual('../billing/payments.controller');
    const guarded = (C: any) =>
      Object.getOwnPropertyNames(C.prototype).filter((m) =>
        (Reflect.getMetadata('__guards__', C.prototype[m]) ?? []).includes(CountryPackGuard),
      ).sort();
    const { IntegrationsController } = jest.requireActual('../integrations/integrations.controller');
    expect(guarded(CrmController)).toEqual(['convertEntity', 'createEntity', 'replaceEntity', 'updateEntity']);
    expect(guarded(IntegrationsController)).toEqual(['runImport']);
    expect(guarded(WorkflowController)).toEqual(['transition']);
    expect(guarded(PaymentsController)).toEqual(['create', 'schedule']);
    expect(Reflect.getMetadata(COUNTRY_PACK_RECORD_TYPE, CrmController.prototype.createEntity)).toBe('body');
    expect(Reflect.getMetadata(COUNTRY_PACK_RECORD_TYPE, CrmController.prototype.updateEntity)).toBe('entityParam');
  });
});

/**
 * Owen's gate (2026-12-17): two pins of different packs for one tenant at the
 * same moment both read "no pin" and both insert, because the unique index is
 * per (tenant, pack), not per vertical. `pinToTenant` locks the tenant row
 * first, so the second waits for the first to commit and then sees its pin.
 */
describe('ADR 0037: concurrent pins keep one pin per vertical', () => {
  const T = '55555555-5555-4555-8555-555555555555';
  it('AU and NZ pinned at the same moment: exactly one pin, the other is 409', async () => {
    const packs = await shippedPacks();
    const byId = (id: string) => packs.find((p) => p.id === id);
    const committed: any[] = [];
    // A row lock that is held until the holder's transaction ends, like Postgres.
    let lockHeld: Promise<void> | null = null;
    const tenant: any = { id: T, settings: { modules: ['crm'] } };
    const pinRepo: any = {
      manager: {
        transaction: async (cb: any) => {
          const staged: any[] = [];
          let release: () => void = () => undefined;
          const tx = {
            getRepository: () => ({
              // The statement sees what was committed when it started, then the
              // round trip yields, as a real read does.
              find: async ({ where }: any) => {
                const seen = committed.filter((p) => p.tenantId === where.tenantId).map((p) => ({ ...p, configPack: byId(p.configPackId) }));
                await new Promise((r) => setImmediate(r));
                return seen;
              },
              create: (x: any) => ({ ...x }),
              save: async (x: any) => (staged.push(x), x),
            }),
            createQueryBuilder: () => {
              const qb: any = {
                setLock: () => qb,
                where: () => qb,
                getOne: async () => {
                  while (lockHeld) await lockHeld;
                  lockHeld = new Promise<void>((r) => (release = () => { lockHeld = null; r(); }));
                  return tenant;
                },
              };
              return qb;
            },
            findOne: async () => tenant,
            save: async (_E: unknown, x: any) => x,
          };
          try {
            const out = await cb(tx);
            committed.push(...staged);
            return out;
          } finally {
            release();
          }
        },
      },
    };
    const svc = new ConfigPackService({ findOne: async ({ where }: any) => byId(where.id) ?? null } as any, pinRepo, { logEvent: async () => undefined } as any);
    const au = packs.find((p) => p.code === 'au-immigration');
    const nz = packs.find((p) => p.code === 'nz-immigration');
    const results = await Promise.allSettled([
      svc.pinToTenant(T, { configPackId: au.id, pinnedVersion: au.version } as any, OPERATOR),
      svc.pinToTenant(T, { configPackId: nz.id, pinnedVersion: nz.version } as any, OPERATOR),
    ]);
    expect(committed).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as HttpException).getStatus()).toBe(409);
  });
});

/**
 * Dev browser run (2026-12-17): pinning through POST /config-packs/pin added
 * `country:XX` only when the firm already stored a module list, while
 * provisioning with a country always added it. The entitlements a portal
 * reads now derive the country from the pin, so storage does not matter.
 */
describe('ADR 0037: country:XX in entitlements is derived from the pin on every path', () => {
  const cache = jest.requireActual('../tenant/services/country-pack');
  const TT = '66666666-6666-4666-8666-666666666666';
  beforeEach(() => cache.forgetAllCountryPackCaches());

  async function entWorld(opts: { stored?: string[] | null; pinned?: string | null }) {
    const packs = await shippedPacks();
    const pinId = opts.pinned ? packs.find((p) => p.code === opts.pinned).id : null;
    const tenant: any = {
      id: TT, vertical: 'immigration', plan: TenantPlan.PROFESSIONAL, status: 'trial',
      settings: opts.stored === null ? {} : { modules: opts.stored ?? ['crm'] },
    };
    const manager = {
      query: jest.fn(async (q: string, params: any[]) => {
        const tag = /country-pack:(\w+)/.exec(q)?.[1];
        if (tag === 'tenant') return params[0] === TT ? [{ vertical: 'immigration', decision: null }] : [];
        if (tag === 'pins') return pinId ? [{ configPackId: pinId }] : [];
        if (tag === 'packs')
          return packs.filter((p) => p.vertical === params[0] && p.isActive).map((p) => ({
            id: p.id, code: p.code, version: p.version, country: p.schema?.country ?? null, boundTypes: [],
          }));
        throw new Error(`unexpected SQL ${q}`);
      }),
    };
    const service = new TenantProvisioningService(
      { findOne: async () => tenant } as never, undefined as never, undefined as never, undefined as never,
      { manager, getRepository: () => ({ find: async () => [] }) } as never,
      undefined as never, undefined as never, undefined as never,
    );
    return { service };
  }
  const countries = (m: string[]) => m.filter((x) => x.startsWith('country:'));

  it('pinned through POST /config-packs/pin with NO stored module list: country:AU (as provisioning gives)', async () => {
    const w = await entWorld({ stored: null, pinned: 'au-immigration' });
    expect(countries((await w.service.getEntitlements(TT)).modules)).toEqual(['country:AU']);
  });

  it('provisioned with country AU (stored list carries country:AU): country:AU', async () => {
    const w = await entWorld({ stored: ['crm', 'country:AU'], pinned: 'au-immigration' });
    expect(countries((await w.service.getEntitlements(TT)).modules)).toEqual(['country:AU']);
  });

  it('a stored country that disagrees with the pin is not shown: the pin wins', async () => {
    const w = await entWorld({ stored: ['crm', 'country:NZ'], pinned: 'au-immigration' });
    expect(countries((await w.service.getEntitlements(TT)).modules)).toEqual(['country:AU']);
  });

  it('unpinned: the stored list as before', async () => {
    const w = await entWorld({ stored: ['crm', 'country:NZ'], pinned: null });
    expect(countries((await w.service.getEntitlements(TT)).modules)).toEqual(['country:NZ']);
  });
});
