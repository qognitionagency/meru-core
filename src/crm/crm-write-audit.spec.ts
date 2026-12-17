import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityType } from './entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { PaymentsService } from '../billing/payments.service';
import { PaymentDirection, PaymentStatus } from '../billing/entities/payment.entity';
import { AuditAction } from '../audit/entities/audit-log.entity';
import type { Actor } from '../common/access';

/**
 * Simulation finding 5: creating a lead, converting it, opening a matter,
 * and raising or settling a charge wrote NO audit entry (CLAUDE.md §5.4:
 * every state-changing action writes to AUD). Each now writes one, naming
 * the actor, the tenant and the record id. No names, emails or amounts of
 * a person go in the row beyond what identifies the record.
 *
 * Written after the change commits and best-effort, like the VAC outcome
 * rows: the record exists either way, and failing the request after a
 * committed write would invite a retry that duplicates it. A failed audit
 * write is logged as an error.
 */
const T = 't-immi';
const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };

function crm(opts: { existing?: Record<string, any>; auditFails?: boolean } = {}) {
  const audit = {
    logEvent: jest.fn(async (x: any) => {
      if (opts.auditFails) throw new Error('audit down');
      return x;
    }),
  };
  const queryRunner = {
    connect: async () => undefined,
    startTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    release: async () => undefined,
    query: async () => [{ value: 7 }],
    manager: {
      query: async () => [{ value: 7 }],
      create: (_c: unknown, x: any) => x,
      save: jest.fn(async (...args: any[]) => {
        const x = args.length > 1 ? args[1] : args[0];
        return { id: x.id ?? 'new-1', ...x };
      }),
    },
  };
  const service = new CrmService(
    { findOne: async () => opts.existing ?? null } as any,
    { getSettings: async () => null } as any,
    { indexEntityData: async () => undefined } as any,
    {} as any,
    {} as any,
    new CrmAccessService(),
    { section: async () => null, list: async () => [] } as any,
    new RuleEvaluatorService(),
    { createQueryRunner: () => queryRunner } as any,
    {} as any,
    audit as any,
  );
  return { service, audit };
}

describe('CRM writes are audited', () => {
  it.each([
    [EntityType.LEAD, 'creating a lead'],
    [EntityType.PERSON, 'creating a client'],
    [EntityType.CASE, 'opening a matter'],
  ])('%s: %s writes a CREATE row with actor, tenant and record id', async (type) => {
    const { service, audit } = crm();
    await service.createEntity(
      T,
      { type, firstName: 'An', lastName: 'Nguyen', email: 'an@example.test' } as any,
      null,
      STAFF,
    );
    expect(audit.logEvent).toHaveBeenCalledTimes(1);
    const row = audit.logEvent.mock.calls[0][0];
    expect(row).toMatchObject({
      tenantId: T,
      userId: 'staff-1',
      action: AuditAction.CREATE,
      entityType: type,
      entityId: 'new-1',
    });
    // No personal data in the row.
    expect(JSON.stringify(row)).not.toMatch(/Nguyen|an@example/);
  });

  it('a create with no authenticated actor (public intake) is still audited, as unauthenticated', async () => {
    const { service, audit } = crm();
    await service.createEntity(T, { type: EntityType.LEAD } as any);
    expect(audit.logEvent.mock.calls[0][0]).toMatchObject({
      tenantId: T,
      userId: 'unauthenticated',
      entityId: 'new-1',
    });
  });

  it('a failed audit write does not fail the committed create; it is logged', async () => {
    const { service } = crm({ auditFails: true });
    const err = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await expect(
      service.createEntity(T, { type: EntityType.LEAD } as any, null, STAFF),
    ).resolves.toMatchObject({ id: 'new-1' });
    expect(err.mock.calls.flat().join(' ')).toMatch(/audit/i);
  });

  it('converting a lead to a client writes an UPDATE row naming both types', async () => {
    const lead = {
      id: 'lead-1',
      tenantId: T,
      type: EntityType.LEAD,
      status: 'open',
      assignedTo: 'staff-1',
      recordNumber: null,
      verticalAttributes: {},
    };
    const { service, audit } = crm({ existing: lead });
    await service.convertEntity('lead-1', T, STAFF, EntityType.PERSON, 'immigration');
    expect(audit.logEvent).toHaveBeenCalledTimes(1);
    expect(audit.logEvent.mock.calls[0][0]).toMatchObject({
      tenantId: T,
      userId: 'staff-1',
      action: AuditAction.UPDATE,
      entityType: EntityType.PERSON,
      entityId: 'lead-1',
      beforeState: { type: EntityType.LEAD },
      afterState: { type: EntityType.PERSON },
      context: { event: 'crm.entity.converted' },
    });
  });
});

describe('Charges are audited', () => {
  function payments(row?: Record<string, any>) {
    const audit = { logEvent: jest.fn(async (x: any) => x) };
    const repo = {
      create: (x: any) => x,
      save: jest.fn(async (x: any) => ({ id: x.id ?? 'pay-1', ...x })),
      findOne: jest.fn(async ({ where }: any) =>
        row && where.id === row.id && where.tenantId === T ? { ...row } : null,
      ),
      // settle writes conditionally on the status it read (Owen, D3a gate)
      update: jest.fn(async (where: any) => ({
        affected: row && where.id === row.id && where.status === row.status ? 1 : 0,
      })),
    };
    return { service: new PaymentsService(repo as any, {} as any, audit as any, {} as any), audit };
  }

  it('raising a charge writes a CREATE row with actor, tenant and payment id', async () => {
    const { service, audit } = payments();
    await service.create(
      T,
      {
        direction: PaymentDirection.OUTBOUND,
        payee: 'Department of Home Affairs',
        amountMinor: 3305000,
        currency: 'aud',
        description: 'VAC',
        entityId: 'matter-1',
      } as any,
      STAFF,
    );
    expect(audit.logEvent.mock.calls[0][0]).toMatchObject({
      tenantId: T,
      userId: 'staff-1',
      action: AuditAction.CREATE,
      entityType: 'payment',
      entityId: 'pay-1',
      afterState: { status: PaymentStatus.PENDING, direction: 'outbound', entityId: 'matter-1' },
      context: { event: 'payment.raised' },
    });
  });

  it('settling a charge writes an UPDATE row with the status before and after', async () => {
    const { service, audit } = payments({
      id: 'pay-2',
      tenantId: T,
      status: PaymentStatus.PENDING,
      amountMinor: '1000',
      currency: 'AUD',
      metadata: {},
    });
    await service.settle(T, 'pay-2', { status: PaymentStatus.PAID } as any, STAFF);
    expect(audit.logEvent.mock.calls[0][0]).toMatchObject({
      tenantId: T,
      userId: 'staff-1',
      action: AuditAction.UPDATE,
      entityType: 'payment',
      entityId: 'pay-2',
      beforeState: { status: PaymentStatus.PENDING },
      afterState: { status: PaymentStatus.PAID },
      context: { event: 'payment.settled' },
    });
  });
});
