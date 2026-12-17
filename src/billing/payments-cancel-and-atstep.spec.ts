import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentStatus } from './entities/payment.entity';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { UniversalEntity } from '../crm/entities/universal-entity.entity';
import { MeruErrorCode } from '../common/types';
import { AuditSeverity } from '../audit/entities/audit-log.entity';

/**
 * ADR 0036 D3a (accepted 2026-12-17): cancelling a charge is firm-admin only,
 * with a reason, and the request is audited BEFORE the change.
 * ADR 0036 D3.1 item 7: `POST /payments` takes an optional `atStep`,
 * validated against the caller's own pack binding.
 * Both run on the SHIPPED packs through the real loader.
 */
const T = 't-immi';
const FIRM_ADMIN = { id: 'fa-1', roles: ['firm_admin'] };
const STAFF = { id: 'st-1', roles: ['staff'] };
const REASON = 'Raised in error, duplicate of the engagement fee';

async function shipped(code: string) {
  const rows = new Map<string, any>();
  await new ConfigPackLoaderService({
    findOne: async ({ where }: any) => rows.get(where.code) ?? null,
    create: (x: any) => x,
    save: async (x: any) => (rows.set(x.code, x), x),
  } as any).reload();
  return rows.get(code);
}

async function build(opts: {
  payment?: Record<string, any>;
  records?: Record<string, any>[];
  packCode?: string;
  auditFailsOn?: string;
  saveThrows?: boolean;
  /** Owen's race: every conditional UPDATE waits until the test releases it. */
  holdUpdates?: boolean;
} = {}) {
  const pack = await shipped(opts.packCode ?? 'au-immigration');
  const payment: Record<string, any> | null = opts.payment
    ? { tenantId: T, metadata: {}, amountMinor: '33000', currency: 'AUD', direction: 'inbound', ...opts.payment }
    : null;
  const saved: any[] = [];
  const held: Array<() => void> = [];
  const paymentRepo = {
    // A snapshot, as a real read is: two callers each get their own copy.
    findOne: jest.fn(async ({ where }: any) =>
      payment && where.id === payment.id && where.tenantId === payment.tenantId
        ? { ...payment, metadata: { ...(payment.metadata ?? {}) } }
        : null,
    ),
    create: (x: any) => ({ ...x }),
    save: jest.fn(async (x: any) => {
      if (opts.saveThrows) throw new Error('write failed');
      saved.push({ ...x, metadata: { ...(x.metadata ?? {}) } });
      return { id: x.id ?? 'pay-new', ...x };
    }),
    // UPDATE payments SET … WHERE <every key in where>; reports rows matched.
    update: jest.fn(async (where: any, patch: any) => {
      if (opts.holdUpdates) await new Promise<void>((r) => held.push(r));
      if (opts.saveThrows) throw new Error('write failed');
      const match = payment && Object.entries(where).every(([k, v]) => payment[k] === v);
      if (!match) return { affected: 0 };
      Object.assign(payment!, patch);
      saved.push({ ...payment, metadata: { ...(payment!.metadata ?? {}) } });
      return { affected: 1 };
    }),
  };
  const records = opts.records ?? [];
  const entityRepo = {
    findOne: jest.fn(async ({ where }: any) =>
      records.find((r) => r.id === where.id && r.tenantId === where.tenantId) ?? null,
    ),
  };
  const dataSource = {
    getRepository: (e: unknown) => {
      if (e === UniversalEntity) return entityRepo;
      throw new Error('unexpected repository');
    },
  };
  const events: any[] = [];
  const audit = {
    logEvent: jest.fn(async (row: any) => {
      if (opts.auditFailsOn && row.context?.event === opts.auditFailsOn) throw new Error('audit down');
      events.push(row);
      return row;
    }),
  };
  const packs = {
    section: async (_v: unknown, key: string) => pack?.schema?.[key] ?? null,
    forVertical: async () => pack,
  };
  const service = new PaymentsService(paymentRepo as any, dataSource as any, audit as any, packs as any);
  return { service, paymentRepo, entityRepo, saved, events, payment, held };
}

const matterAt = (stage: string) => ({
  id: 'rec-1',
  tenantId: T,
  type: 'case',
  verticalAttributes: { matter: { stage, clientId: 'person-1' } },
});

const cancel = (reason?: string) => ({ status: PaymentStatus.CANCELLED, ...(reason === undefined ? {} : { reason }) }) as any;
const body = (e: unknown) => (e as HttpException).getResponse() as any;
const err = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

describe('ADR 0036 D3a: cancelling a charge', () => {
  it.each([
    ['staff', STAFF],
    ['a bare platform_admin', { id: 'pa-1', roles: ['platform_admin'] }],
    ['a firm_admin in an impersonation session', { ...FIRM_ADMIN, impersonatedBy: { operatorId: 'op', operatorTenantId: 't-op' } }],
  ])('%s gets 403 MER-AUTH-0009, before anything is read or written', async (_w, actor) => {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' } });
    const e = await err(w.service.settle(T, 'pay-1', cancel(REASON), actor as any, 'immigration'));
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(body(e)).toMatchObject({
      code: MeruErrorCode.AUTH_INSUFFICIENT_ROLE,
      message: 'Only a firm admin may cancel a charge.',
    });
    expect(w.paymentRepo.findOne).not.toHaveBeenCalled();
    expect(w.paymentRepo.save).not.toHaveBeenCalled();
    expect(w.paymentRepo.update).not.toHaveBeenCalled();
    expect(w.events).toEqual([]);
  });

  it('the role check is deterministic: staff cancelling an already-terminal charge is still 403, not 400', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'paid' } });
    expect(await err(w.service.settle(T, 'pay-1', cancel(REASON), STAFF as any))).toBeInstanceOf(ForbiddenException);
  });

  it('staff may still settle and fail charges: only cancellation is restricted', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' } });
    await w.service.settle(T, 'pay-1', { status: PaymentStatus.PAID } as any, STAFF as any);
    expect(w.saved[0].status).toBe('paid');
  });

  it.each([
    ['missing', undefined],
    ['shorter than 10 characters', 'oops'],
    ['only whitespace', '            '],
    ['longer than 500 characters', 'x'.repeat(501)],
  ])('a firm admin with a reason %s gets 400 MER-VAL-0002, nothing written', async (_l, reason) => {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' } });
    const e = await err(w.service.settle(T, 'pay-1', cancel(reason), FIRM_ADMIN as any));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e)).toMatchObject({ code: MeruErrorCode.VALIDATION_REQUIRED_FIELD, details: { field: 'reason' } });
    expect(w.paymentRepo.save).not.toHaveBeenCalled();
    expect(w.paymentRepo.update).not.toHaveBeenCalled();
    expect(w.events).toEqual([]);
  });

  it('a firm admin cancels: request row (WARNING) before the save, reason stored, cancelled row after, one changeId, no payment.settled row', async () => {
    const w = await build({
      payment: { id: 'pay-1', status: 'pending', entityId: 'rec-1', clientId: 'user-1', atStep: null },
      records: [matterAt('drafting')],
    });
    await w.service.settle(T, 'pay-1', cancel(REASON), FIRM_ADMIN as any, 'immigration');

    expect(w.events.map((e) => e.context.event)).toEqual(['payment.cancel_requested', 'payment.cancelled']);
    const [req, done] = w.events;
    expect(req).toMatchObject({
      tenantId: T,
      userId: 'fa-1',
      entityType: 'payment',
      entityId: 'pay-1',
      severity: AuditSeverity.WARNING,
      context: {
        recordId: 'rec-1',
        clientId: 'user-1',
        amountMinor: 33000,
        currency: 'AUD',
        atStep: null,
        statusBefore: 'pending',
        reason: REASON,
      },
    });
    expect(done.context.changeId).toBe(req.context.changeId);
    // ungated stage, no atStep
    expect(done.severity).toBe(AuditSeverity.WARNING);

    // the request row was written before the save
    const reqOrder = w.events.indexOf(req);
    expect(reqOrder).toBe(0);
    expect(w.saved[0]).toMatchObject({
      status: 'cancelled',
      metadata: { cancelReason: REASON, cancelledBy: 'fa-1' },
    });
    expect(typeof w.saved[0].metadata.cancelledAt).toBe('string');
  });

  it.each([
    ['the charge carries atStep', { atStep: 'signup_payment' }, matterAt('drafting')],
    ['the record is at a gated step', { atStep: null }, matterAt('apf')],
    ['the record cannot be read (unknown is not clear)', { atStep: null }, null],
  ])('the cancelled row is CRITICAL when %s', async (_l, over, record) => {
    const w = await build({
      payment: { id: 'pay-1', status: 'pending', entityId: 'rec-1', ...over },
      records: record ? [record] : [],
    });
    await w.service.settle(T, 'pay-1', cancel(REASON), FIRM_ADMIN as any, 'immigration');
    expect(w.events[1]).toMatchObject({ severity: AuditSeverity.CRITICAL, context: { event: 'payment.cancelled' } });
  });

  it('the request row cannot be written: 503, nothing changes', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' }, auditFailsOn: 'payment.cancel_requested' });
    const e = await err(w.service.settle(T, 'pay-1', cancel(REASON), FIRM_ADMIN as any));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(w.paymentRepo.update).not.toHaveBeenCalled();
    expect(w.payment!.status).toBe('pending');
  });

  it('the save fails: a cancel_not_applied row with the same changeId, and the error is rethrown', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' }, saveThrows: true });
    const e = await err(w.service.settle(T, 'pay-1', cancel(REASON), FIRM_ADMIN as any));
    expect((e as Error).message).toBe('write failed');
    expect(w.events.map((x) => x.context.event)).toEqual(['payment.cancel_requested', 'payment.cancel_not_applied']);
    expect(w.events[1].context.changeId).toBe(w.events[0].context.changeId);
  });

  it('a refund is unchanged: staff may record it, one payment.settled row', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'paid' } });
    await w.service.settle(T, 'pay-1', { status: PaymentStatus.REFUNDED } as any, STAFF as any);
    expect(w.events.map((x) => x.context.event)).toEqual(['payment.settled']);
  });
});

/**
 * Owen's FIX (D3a gate): cancel and settle each read the charge, check the
 * transition, then write. Two of them on one charge used to both pass the
 * check, and the last whole-row save won: a paid charge could end up
 * cancelled. Each write is now conditional on the status that was read; the
 * loser matches no row and gets 409, with a not-applied audit row.
 */
describe('cancel versus settle on the same charge (both orders)', () => {
  async function race(first: 'cancel' | 'settle') {
    const w = await build({ payment: { id: 'pay-1', status: 'pending' }, holdUpdates: true });
    const cancelling = err(w.service.settle(T, 'pay-1', cancel(REASON), FIRM_ADMIN as any));
    const settling = err(w.service.settle(T, 'pay-1', { status: PaymentStatus.PAID } as any, STAFF as any));
    // both have read `pending` and are waiting at their UPDATE
    for (let i = 0; i < 200 && w.held.length < 2; i++) await new Promise((r) => setImmediate(r));
    if (w.held.length < 2) {
      throw new Error(`expected both writers held at a conditional UPDATE, got ${w.held.length}`);
    }
    const order = (w.paymentRepo.update.mock.calls as any[]).map((c) => c[1].status);
    const release = (status: string) => w.held[order.indexOf(status)]();
    release(first === 'cancel' ? 'cancelled' : 'paid');
    await new Promise((r) => setImmediate(r));
    release(first === 'cancel' ? 'paid' : 'cancelled');
    return { w, cancelErr: await cancelling, settleErr: await settling };
  }

  it('settle lands first: the cancel matches no row, 409 MER-RES-0005, the charge stays paid', async () => {
    const { w, cancelErr, settleErr } = await race('settle');
    expect(settleErr).toBeUndefined();
    expect(cancelErr).toBeInstanceOf(ConflictException);
    expect(body(cancelErr)).toMatchObject({
      code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
      details: { paymentId: 'pay-1', expectedStatus: 'pending' },
    });
    expect(w.payment!.status).toBe('paid');
    expect(w.payment!.metadata.cancelReason).toBeUndefined();
    const ev = w.events.map((e) => e.context.event);
    expect(ev).toEqual(expect.arrayContaining(['payment.cancel_requested', 'payment.settled', 'payment.cancel_not_applied']));
    expect(ev).not.toContain('payment.cancelled');
  });

  it('cancel lands first: the settle matches no row, 409, the charge stays cancelled and no settled row', async () => {
    const { w, cancelErr, settleErr } = await race('cancel');
    expect(cancelErr).toBeUndefined();
    expect(settleErr).toBeInstanceOf(ConflictException);
    expect(body(settleErr).code).toBe(MeruErrorCode.RESOURCE_VERSION_CONFLICT);
    expect(w.payment!.status).toBe('cancelled');
    expect(w.payment!.paidAt ?? null).toBeNull();
    const ev = w.events.map((e) => e.context.event);
    expect(ev).toEqual(expect.arrayContaining(['payment.cancel_requested', 'payment.cancelled', 'payment.settle_not_applied']));
    expect(ev).not.toContain('payment.settled');
  });

  it('every write is conditional on the status read, scoped to the tenant', async () => {
    const w = await build({ payment: { id: 'pay-1', status: 'paid' } });
    await w.service.settle(T, 'pay-1', { status: PaymentStatus.REFUNDED } as any, STAFF as any);
    expect(w.paymentRepo.update).toHaveBeenCalledWith(
      { id: 'pay-1', tenantId: T, status: 'paid' },
      expect.objectContaining({ status: 'refunded' }),
    );
    expect(w.paymentRepo.save).not.toHaveBeenCalled();
  });
});

describe('ADR 0036 D3.1 item 7: POST /payments atStep', () => {
  const dto = (over: Record<string, unknown>) =>
    ({ clientId: 'user-1', amountMinor: 33000, currency: 'AUD', description: 'APF', ...over }) as any;
  // resolveClientUserId is not what this spec is about
  const stubClient = (s: PaymentsService) =>
    jest.spyOn(s, 'resolveClientUserId').mockImplementation(async (_t, id) => id);

  it('a declared step on a record of a bound type is stored on the row', async () => {
    const w = await build({ records: [matterAt('apf')] });
    stubClient(w.service);
    await w.service.create(T, dto({ entityId: 'rec-1', atStep: 'apf' }), STAFF as any, 'immigration');
    expect(w.saved[0]).toMatchObject({ atStep: 'apf', entityId: 'rec-1' });
    expect(w.entityRepo.findOne).toHaveBeenCalledWith({ where: { id: 'rec-1', tenantId: T } });
  });

  it('an unattached client charge may carry a step one of the bound types declares', async () => {
    const w = await build();
    stubClient(w.service);
    await w.service.create(T, dto({ atStep: 'signup_payment' }), STAFF as any, 'immigration');
    expect(w.saved[0]).toMatchObject({ atStep: 'signup_payment', entityId: null });
  });

  it('an undeclared step: 400 MER-VAL-0006, nothing saved', async () => {
    const w = await build({ records: [matterAt('apf')] });
    stubClient(w.service);
    const e = await err(w.service.create(T, dto({ entityId: 'rec-1', atStep: 'submitted' }), STAFF as any, 'immigration'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e)).toMatchObject({ code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE, details: { field: 'atStep', value: 'submitted' } });
    expect(w.paymentRepo.save).not.toHaveBeenCalled();
  });

  it.each([
    ['the record is not in this tenant', [{ ...matterAt('apf'), tenantId: 't-other' }]],
    ['the record\'s type binds no stage', [{ ...matterAt('apf'), type: 'person' }]],
  ])('%s: 400, nothing saved', async (_l, records) => {
    const w = await build({ records });
    stubClient(w.service);
    const e = await err(w.service.create(T, dto({ entityId: 'rec-1', atStep: 'apf' }), STAFF as any, 'immigration'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.paymentRepo.save).not.toHaveBeenCalled();
  });

  it('GRC: no bound type, so any atStep is 400; a charge without one is unchanged', async () => {
    const w = await build({ packCode: 'ae-grc' });
    stubClient(w.service);
    expect(await err(w.service.create(T, dto({ atStep: 'identified' }), STAFF as any, 'grc'))).toBeInstanceOf(BadRequestException);
    await w.service.create(T, dto({}), STAFF as any, 'grc');
    expect(w.saved[0].atStep ?? null).toBeNull();
  });
});
