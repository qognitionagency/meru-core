import { randomUUID } from 'crypto';
import {
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CrmService } from '../crm/crm.service';
import { CrmAccessService } from '../crm/crm-access.service';
import { EntityStatus, EntityType } from '../crm/entities/universal-entity.entity';
import { PaymentGateService } from './payment-gate.service';
import { charge, fakePaymentRepo } from './payment-gate-fakes.forspec';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { ConfigPackService } from '../tenant/services/config-pack.service';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import { TenantContext } from '../core/tenancy/tenant-context';
import { MeruErrorCode } from '../common/types';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import type { Actor } from '../common/access';
import { sameRepoTransactions } from '../crm/vac-fakes.forspec';

/**
 * Found on dev 2026-12-17 (firm-journey re-run, API b7af28a, packs
 * immigration 2.13.0 / au-immigration 2.11.0): `PATCH /crm/entities/:id`
 * moved a matter off `signup_payment` with A$1,500 pending — 200, not 409.
 *
 * Every other gate spec hands the service the AU pack directly
 * (`forVertical: async () => pack`), so none of them ever exercised how a
 * TENANT reaches that pack. Here the real `VerticalPackService` resolves it,
 * through the real loader's rows and a pin made by the real
 * `ConfigPackService.pinToTenant`, inside a `TenantContext` like a request.
 *
 * What dev showed (read-only GETs as the demo firm admin):
 *   GET /config-packs/pin/<demo tenant>  → 200 []   (no pin)
 *   GET /payments/plans                  → base `immigration` fees
 *     (`gov_482_primary@lodgement`), not the overlay's (`@lodgement_fee`)
 * so the firm resolves the BASE pack, which binds no stage: the gate is not
 * armed and nothing said so.
 */
const T = 't-demo';
const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };

/** In-memory `config_packs`: what the loader, VerticalPackService and ConfigPackService call. */
function packTable() {
  const rows = new Map<string, any>();
  const repo: any = {
    rows,
    findOne: async ({ where }: any) =>
      [...rows.values()].find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null,
    find: async ({ where }: any) =>
      [...rows.values()].filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)),
    create: (x: any) => ({ ...x }),
    save: async (x: any) => {
      const row = { id: x.id ?? randomUUID(), ...x };
      rows.set(row.code, row);
      return row;
    },
    // VerticalPackService's unpinned fallback: base (no country) first, then version.
    createQueryBuilder: () => {
      let vertical: string | undefined;
      const qb: any = {
        where: (_s: string, p: any) => ((vertical = p.vertical), qb),
        andWhere: () => qb,
        orderBy: () => qb,
        addOrderBy: () => qb,
        getOne: async () =>
          [...rows.values()]
            .filter((r) => r.vertical === vertical && r.isActive)
            .sort((a, b) => Number(!!a.schema?.country) - Number(!!b.schema?.country))[0] ?? null,
      };
      return qb;
    },
  };
  return repo;
}

function pinTable(packs: any) {
  const pins: any[] = [];
  const table: any = {
    // ADR 0037: `pinToTenant` writes in one transaction on this repo's manager.
    manager: {
      transaction: async (cb: any) =>
        cb({
          getRepository: () => table,
          // The tenant row lock (SELECT ... FOR UPDATE); no tenant row here.
          createQueryBuilder: () => {
            const qb: any = { setLock: () => qb, where: () => qb, getOne: async () => null };
            return qb;
          },
          save: async (_e: any, x: any) => x,
        }),
    },
    pins,
    find: jest.fn(async ({ where }: any) => {
      if (table.throwing) throw new Error('relation "tenant_config_pins" is unreadable');
      return pins
        .filter((p) => p.tenantId === where.tenantId)
        .map((p) => ({ ...p, configPack: [...packs.rows.values()].find((r: any) => r.id === p.configPackId) }));
    }),
    findOne: async ({ where }: any) =>
      pins.find((p) => p.tenantId === where.tenantId && p.configPackId === where.configPackId) ?? null,
    create: (x: any) => ({ ...x }),
    save: async (x: any) => (pins.push({ pinnedAt: new Date(), ...x }), x),
  };
  return table;
}

async function world(opts: { pin?: string; pinsThrow?: boolean; vertical?: string; type?: EntityType; matter?: any; decision?: 'none' } = {}) {
  const packs = packTable();
  await new ConfigPackLoaderService(packs).reload();
  const pins = pinTable(packs);
  const audit = { logEvent: jest.fn(async (r: any) => r) };
  if (opts.pin) {
    // The operator route POST /config-packs/pin/:tenantId, through its real service.
    const pack = packs.rows.get(opts.pin);
    await new ConfigPackService(packs, pins as any, audit as any).pinToTenant(T, {
      configPackId: pack.id,
      pinnedVersion: pack.version,
    } as any);
  }
  // Unreadable from here on: the pin above was written, the gate's read fails.
  pins.throwing = !!opts.pinsThrow;
  // The tenant row as the gate reads it (own binding): settings.countryPack.
  pins.manager.findOne = async () => ({
    id: T,
    settings: opts.decision ? { countryPack: { state: opts.decision, reason: 'Demo firm, base pack' } } : {},
  });
  const vps = new VerticalPackService(packs, pins as any);

  const row: any = {
    id: 'rec-1',
    tenantId: T,
    type: opts.type ?? EntityType.CASE,
    status: EntityStatus.OPEN,
    assignedTo: 'staff-1',
    workflowInstanceId: null,
    verticalAttributes: opts.matter ?? { matter: { stage: 'signup_payment', clientId: 'person-1' } },
    metadata: {},
  };
  const save = jest.fn(async (e: any) => ({ ...e }));
  const paymentRepo = fakePaymentRepo([charge({ tenantId: T, entityId: 'rec-1', amountMinor: '150000' })]);
  const gate = new PaymentGateService(
    paymentRepo as any,
    vps,
    { clientIdsForRead: async (_t: string, id: string) => [id] } as any,
    { arrearsBlocking: async () => [] } as any,
    audit as any,
  );
  const entityRepo: any = { findOne: async () => row, save };
  Object.assign(entityRepo, sameRepoTransactions(entityRepo));
  const crm = new CrmService(
    entityRepo,
    {} as any,
    {} as any,
    {} as any,
    { assertCompletable: async () => undefined } as any,
    new CrmAccessService(),
    vps as any,
    { evaluate: () => false } as any,
    {} as any,
    gate,
    { logEvent: async () => ({}) } as any /* CrmService's own audit: not what this spec is about */,
  );
  const vertical = opts.vertical ?? 'immigration';
  const patch = (va: any) =>
    TenantContext.run({ tenantId: T } as any, () =>
      crm.updateEntity('rec-1', T, STAFF, { verticalAttributes: va } as any, vertical),
    );
  return { patch, save, audit, gate, vps };
}

const err = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

describe('payment gate through real pin resolution (dev finding 2026-12-17)', () => {
  let logError: jest.SpyInstance;
  beforeEach(() => {
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('a firm pinned to au-immigration is gated end to end: 409 MER-RES-0006, nothing saved', async () => {
    const w = await world({ pin: 'au-immigration' });
    const e = await err(w.patch({ matter: { stage: 'portal_access' } }));
    expect(e).toBeInstanceOf(ConflictException);
    expect(((e as HttpException).getResponse() as any)).toMatchObject({
      code: MeruErrorCode.PAYMENT_GATE_BLOCKED,
      details: { reason: 'charges_outstanding', fromStage: 'signup_payment' },
    });
    expect(w.save).not.toHaveBeenCalled();
  });

  it('the pin cannot be read: the gate fails CLOSED, 503 MER-SRV-0005, nothing saved (was: base pack, move allowed)', async () => {
    const w = await world({ pin: 'au-immigration', pinsThrow: true });
    const e = await err(w.patch({ matter: { stage: 'portal_access' } }));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(((e as HttpException).getResponse() as any).code).toBe(MeruErrorCode.PAYMENT_GATE_UNAVAILABLE);
    expect(w.save).not.toHaveBeenCalled();
  });

  describe('an UNPINNED immigration firm (the demo firm on dev)', () => {
    it('resolves the base pack, which binds no stage, so the gate is not armed (operator decision pending, no auto-pin)', async () => {
      const w = await world();
      await w.patch({ matter: { stage: 'portal_access' } });
      expect(w.save).toHaveBeenCalledTimes(1);
    });

    it('says so: an error log naming the tenant and the pack that would bind it', async () => {
      const w = await world();
      await w.patch({ matter: { stage: 'portal_access' } });
      const lines = logError.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('not armed'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(T);
      expect(lines[0]).toContain("'case'");
      expect(lines[0]).toContain('au-immigration');
    });

    it('and an operator-visible WARNING audit row on the tenant, once per tenant and type', async () => {
      const w = await world();
      await w.patch({ matter: { stage: 'portal_access' } });
      await w.patch({ matter: { stage: 'document_request' } });
      const rows = w.audit.logEvent.mock.calls.map((c) => c[0]).filter((r) => r.context?.event === 'payment_gate.not_armed');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenantId: T,
        severity: AuditSeverity.WARNING,
        entityType: 'tenant',
        entityId: T,
        context: { vertical: 'immigration', recordType: 'case', resolvedPack: 'immigration', bindingPacks: ['au-immigration'] },
      });
    });
  });

  // ADR 0037 D2 (Kyle): a firm pinned to an overlay that binds no stage by
  // design (CA, GB, NZ) is a declared state, not a fault. Only "missing" (no
  // country pack at all) is signalled.
  it.each(['ca-immigration', 'uk-immigration', 'nz-immigration'])(
    'a firm pinned to %s: not gated by design, and no warning row and no error log',
    async (code) => {
      const w = await world({ pin: code });
      await w.patch({ matter: { stage: 'portal_access' } });
      expect(w.save).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls.filter((c) => String(c[0]).includes('not armed'))).toHaveLength(0);
      expect(
        w.audit.logEvent.mock.calls.filter((c) => (c[0] as any).context?.event === 'payment_gate.not_armed'),
      ).toHaveLength(0);
    },
  );

  // ADR 0037 D2: a firm on the base pack by the operator's recorded decision
  // ("no country pack") is a declared state too; only "missing" is signalled.
  it('an unpinned firm with the operator decision "none": not signalled', async () => {
    const w = await world({ decision: 'none' });
    await w.patch({ matter: { stage: 'portal_access' } });
    expect(w.save).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls.filter((c) => String(c[0]).includes('not armed'))).toHaveLength(0);
    expect(
      w.audit.logEvent.mock.calls.filter((c) => (c[0] as any).context?.event === 'payment_gate.not_armed'),
    ).toHaveLength(0);
  });

  it('GRC (unpinned, shipped grc packs): no binding anywhere, so no signal and no payments read', async () => {
    const w = await world({ vertical: 'grc', type: 'obligation' as EntityType, matter: { stage: 'identified' } });
    await w.patch({ stage: 'remediated' });
    expect(w.save).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls.filter((c) => String(c[0]).includes('not armed'))).toHaveLength(0);
    expect(w.audit.logEvent).not.toHaveBeenCalled();
  });
});

describe('GET /config-packs/:id with a non-UUID (dev: /config-packs/me and /config-packs/pins answered 500)', () => {
  it('is a clean 404, and the database is never asked', async () => {
    const repo = { findOne: jest.fn() };
    const svc = new ConfigPackService(repo as any, {} as any, {} as any);
    for (const id of ['me', 'pins']) {
      await expect(svc.findById(id)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(repo.findOne).not.toHaveBeenCalled();
  });
});
