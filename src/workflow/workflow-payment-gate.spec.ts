import { ConflictException, HttpException, ValidationPipe } from '@nestjs/common';
import { CrmAccessService } from '../crm/crm-access.service';
import { WorkflowEngineService } from './workflow.service';
import { InstanceStatus } from './entities/workflow-instance.entity';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from '../billing/payment-gate-fakes.forspec';
import { TransitionDto } from './dto/transition.dto';

/**
 * ADR 0030 D3, workflow path: `WorkflowEngineService.transition` asks
 * `PaymentGateService.assertMayMove` — the same function the PATCH
 * path asks — instead of `FeeScheduleService.arrearsBlocking` directly. The
 * refusal changes from 400 to 409 `MER-RES-0006`.
 *
 * Built directly, as `workflow-signoff.spec.ts` is, with a REAL
 * PaymentGateService over an in-memory `payments` table.
 */
describe('WorkflowEngineService.transition — payment gate (ADR 0030)', () => {
  const T = 't-immi';
  const MATTER = 'matter-1';

  const IMMI_PACK = {
    code: 'au-immigration',
    version: '2.9.0',
    schema: {
      workflows: [
        {
          id: 'wf_visa_matter',
          name: 'Visa matter',
          entityType: 'case',
          stageAttribute: 'matter.stage',
          clientAttribute: 'matter.clientId',
          steps: [
            { id: 'signup_payment', type: 'payment', paymentGate: true },
            { id: 'portal_access', type: 'form' },
          ],
        },
      ],
    },
  };
  const GRC_PACK = {
    code: 'grc',
    version: '2.1.0',
    schema: {
      workflows: [
        { id: 'wf_ob', name: 'ob', entityType: 'obligation', steps: [{ id: 'identified', type: 'review' }] },
      ],
    },
  };

  function build(opts: {
    pack: unknown;
    vertical: string;
    entityType: string;
    fromState: string;
    entityId?: string | null;
    record?: Record<string, unknown> | null;
    rows?: FakePaymentRow[];
  }) {
    const instance: any = {
      id: 'inst-1',
      tenantId: T,
      entityId: opts.entityId === undefined ? MATTER : opts.entityId,
      entityType: opts.entityType,
      vertical: opts.vertical,
      status: InstanceStatus.ACTIVE,
      currentStateId: 's-from',
      currentState: { id: 's-from', name: opts.fromState, type: 'normal' },
      workflow: { entityType: opts.entityType, slaConfig: { enabled: false } },
      context: {},
      history: [],
    };
    const transition = {
      id: 'tr-1',
      fromStateId: 's-from',
      toStateId: 's-to',
      isActive: true,
      permissions: { roles: [PlatformRole.STAFF, PlatformRole.FIRM_ADMIN] },
      actions: [],
      toState: { id: 's-to', name: 'portal_access', type: 'normal' },
    };
    const update = jest.fn(async () => undefined);
    const queryRunner = {
      connect: async () => undefined,
      startTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      release: async () => undefined,
      manager: { update },
    };
    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        where.tenantId === T && where.id === MATTER ? (opts.record ?? null) : null,
      ),
    };
    const paymentRepo = fakePaymentRepo(opts.rows ?? []);
    const audit = { logEvent: jest.fn(async () => ({})) };
    const gate = new PaymentGateService(
      paymentRepo as any,
      { forVertical: async () => opts.pack } as any,
      {
        clientIdsForRead: async (_t: string, id: string) =>
          id === 'person-1' ? ['person-1', 'user-1'] : [id],
      } as any,
      { arrearsBlocking: jest.fn(async () => []) } as any,
      audit as any,
    );
    const unused = {} as any;
    const service = new WorkflowEngineService(
      unused,
      unused,
      { findOne: async () => transition } as any,
      { findOne: async () => instance } as any,
      entityRepo as any,
      { createQueryRunner: () => queryRunner } as any,
      unused,
      unused,
      unused,
      unused,
      unused,
      gate,
      unused,
      audit as any,
      unused,
      new CrmAccessService(),
    );
    return { service, instance, update, paymentRepo, entityRepo, audit };
  }

  const staff = {
    instanceId: 'inst-1',
    tenantId: T,
    transitionId: 'tr-1',
    userId: 'staff-1',
    userRoles: [PlatformRole.STAFF],
  };

  const caseRecord = (clientId: string | null) => ({
    id: MATTER,
    tenantId: T,
    type: 'case',
    verticalAttributes: { matter: { stage: 'signup_payment', clientId } },
  });

  it('refuses with 409 MER-RES-0006 (not 400) while a charge is outstanding, and does not move', async () => {
    const { service, update } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: caseRecord('person-1'),
      rows: [charge({ tenantId: T, entityId: null, clientId: 'user-1' })],
    });

    let err: unknown;
    try {
      await service.transition(staff);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    const body = (err as HttpException).getResponse() as any;
    expect(body.code).toBe('MER-RES-0006');
    expect(body.details).toMatchObject({
      path: 'workflow',
      recordId: MATTER,
      fromStage: 'signup_payment',
      toStage: 'portal_access',
      reason: 'charges_outstanding',
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('loads the record by { id, tenantId } to read its client', async () => {
    const { service, entityRepo } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: caseRecord('person-1'),
      // ADR 0036 D3: a raised (paid) charge for the step, so the move proceeds.
      rows: [charge({ tenantId: T, entityId: MATTER, atStep: 'signup_payment', status: 'paid' })],
    });
    await service.transition(staff);
    expect(entityRepo.findOne).toHaveBeenCalledWith({ where: { id: MATTER, tenantId: T } });
  });

  it('moves once nothing is outstanding and the step\'s charge was raised (ADR 0036 D3)', async () => {
    const { service, update } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: caseRecord('person-1'),
      rows: [charge({ tenantId: T, entityId: MATTER, atStep: 'signup_payment', status: 'paid' })],
    });
    await service.transition(staff);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('refuses record_unresolved when the instance\'s record does not load', async () => {
    const { service } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: null,
    });
    await expect(service.transition(staff)).rejects.toMatchObject({
      response: expect.objectContaining({
        details: expect.objectContaining({ reason: 'record_unresolved' }),
      }),
    });
  });

  it('passes a firm_admin override through, audited, and moves', async () => {
    const { service, update, audit } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: caseRecord('person-1'),
      rows: [charge({ tenantId: T, entityId: MATTER })],
    });
    await service.transition({
      ...staff,
      userId: 'fa-1',
      userRoles: [PlatformRole.FIRM_ADMIN],
      paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
    });
    expect(audit.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ kind: 'payment_gate_override', path: 'workflow' }) }),
    );
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('leaves no CRITICAL "overridden" row when the transition write fails after an override', async () => {
    const { service, update, audit } = build({
      pack: IMMI_PACK,
      vertical: 'immigration',
      entityType: 'case',
      fromState: 'signup_payment',
      record: caseRecord('person-1'),
      rows: [charge({ tenantId: T, entityId: MATTER })],
    });
    update.mockRejectedValueOnce(new Error('db write failed'));
    await expect(
      service.transition({
        ...staff,
        userId: 'fa-1',
        userRoles: [PlatformRole.FIRM_ADMIN],
        paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
      }),
    ).rejects.toThrow('db write failed');
    const kinds = audit.logEvent.mock.calls.map((c: any[]) => c[0].context?.kind);
    expect(kinds).toEqual(['payment_gate_override_requested', 'payment_gate_override_not_applied']);
  });

  it('GRC: a transition issues zero payments queries and no record load, and moves as before', async () => {
    const { service, paymentRepo, entityRepo, update } = build({
      pack: GRC_PACK,
      vertical: 'grc',
      entityType: 'obligation',
      fromState: 'identified',
      rows: [charge({ tenantId: T, entityId: MATTER })],
    });
    await service.transition(staff);
    expect(paymentRepo.find).not.toHaveBeenCalled();
    expect(entityRepo.findOne).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });

  describe('TransitionDto passes the global ValidationPipe (main.ts options)', () => {
    // Before this change TransitionDto carried no class-validator decorators,
    // so `whitelist` + `forbidNonWhitelisted` answered 400 "property
    // transitionId should not exist" to every call that named a transition.
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const run = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype: TransitionDto });

    it('accepts transitionId, context and paymentGateOverride', async () => {
      const out = await run({
        transitionId: '7d8f5c1e-1111-4a5b-9c9d-0123456789ab',
        context: { note: 'x' },
        paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
      });
      expect(out).toMatchObject({ transitionId: '7d8f5c1e-1111-4a5b-9c9d-0123456789ab' });
    });

    it('refuses an override reason shorter than 10 or longer than 500 characters', async () => {
      await expect(run({ paymentGateOverride: { reason: 'short' } })).rejects.toBeInstanceOf(HttpException);
      await expect(run({ paymentGateOverride: { reason: 'x'.repeat(501) } })).rejects.toBeInstanceOf(HttpException);
    });

    it('still refuses an unknown property', async () => {
      await expect(run({ somethingElse: 1 })).rejects.toBeInstanceOf(HttpException);
    });
  });
});
