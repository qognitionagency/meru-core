import { ConflictException, ForbiddenException, HttpException, ValidationPipe } from '@nestjs/common';
import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityStatus, EntityType } from './entities/universal-entity.entity';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from '../billing/payment-gate-fakes.forspec';
import { UpdateEntityDto } from './dto/update-entity.dto';
import type { Actor } from '../common/access';

/**
 * ADR 0030 D3, PATCH path: `PATCH /crm/entities/:id` that changes the pack's
 * `stageAttribute` asks the same `PaymentGateService.assertMayLeaveStage` the
 * workflow transition asks. Before this the PATCH path checked nothing, and
 * ImmiStack falls back to it whenever a matter has no workflow instance — so
 * the browser was the only payment gate that ran.
 */
describe('CrmService.updateEntity — payment gate (ADR 0030)', () => {
  const T = 't-immi';
  const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };
  const FIRM_ADMIN: Actor = { id: 'fa-1', roles: ['firm_admin'] };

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
            { id: 'cost_agreement', type: 'document' },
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
        {
          id: 'wf_ob',
          name: 'ob',
          entityType: 'obligation',
          steps: [{ id: 'identified', type: 'review' }, { id: 'remediated', type: 'review' }],
        },
      ],
    },
  };

  function harness(opts: {
    pack: unknown;
    type?: EntityType;
    attrs?: Record<string, unknown>;
    rows?: FakePaymentRow[];
  }) {
    const row: any = {
      id: 'rec-1',
      tenantId: T,
      type: opts.type ?? EntityType.CASE,
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      verticalAttributes: opts.attrs ?? {
        matter: { stage: 'signup_payment', clientId: 'person-1' },
      },
      metadata: {},
      relationships: [],
    };
    const save = jest.fn(async (e: any) => ({ ...e }));
    const entityRepo = { findOne: async () => row, save };
    const packs = {
      // CrmService's own section reads (locked fields, declared sets): inert.
      section: async () => null,
      forVertical: async () => opts.pack,
    };
    const paymentRepo = fakePaymentRepo(opts.rows ?? []);
    const audit = { logEvent: jest.fn(async () => ({})) };
    const gate = new PaymentGateService(
      paymentRepo as any,
      packs as any,
      {
        clientIdsForRead: async (_t: string, id: string) =>
          id === 'person-1' ? ['person-1', 'user-1'] : [id],
      } as any,
      { arrearsBlocking: async () => [] } as any,
      audit as any,
    );
    const service = new CrmService(
      entityRepo as any,
      {} as any,
      {} as any,
      {} as any,
      { assertCompletable: async () => undefined } as any,
      new CrmAccessService(),
      packs as any,
      {} as any,
      {} as any,
      gate, { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
    );
    return { service, row, save, paymentRepo, audit };
  }

  const owing = () => [charge({ tenantId: T, entityId: 'rec-1' })];

  it('refuses 409 MER-RES-0006 when the stage moves off a gated step with a charge outstanding, and saves nothing', async () => {
    const { service, save } = harness({ pack: IMMI_PACK, rows: owing() });
    let err: unknown;
    try {
      await service.updateEntity('rec-1', T, STAFF, {
        verticalAttributes: { matter: { stage: 'portal_access' } },
      } as any, 'immigration');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    expect(((err as HttpException).getResponse() as any).details).toMatchObject({
      path: 'patch',
      recordId: 'rec-1',
      fromStage: 'signup_payment',
      toStage: 'portal_access',
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('gates a backwards move and a cleared stage too', async () => {
    for (const to of ['cost_agreement', null]) {
      const { service, save } = harness({ pack: IMMI_PACK, rows: owing() });
      await expect(
        service.updateEntity('rec-1', T, STAFF, {
          verticalAttributes: { matter: { stage: to } },
        } as any, 'immigration'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(save).not.toHaveBeenCalled();
    }
  });

  it('never gates moving INTO a gated stage', async () => {
    const { service, save } = harness({
      pack: IMMI_PACK,
      attrs: { matter: { stage: 'cost_agreement', clientId: 'person-1' } },
      rows: owing(),
    });
    await service.updateEntity('rec-1', T, STAFF, {
      verticalAttributes: { matter: { stage: 'signup_payment' } },
    } as any, 'immigration');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('never gates an edit that leaves the stage alone, and reads no payments for it', async () => {
    const { service, save, paymentRepo } = harness({ pack: IMMI_PACK, rows: owing() });
    await service.updateEntity('rec-1', T, STAFF, {
      firstName: 'Layla',
      verticalAttributes: { matter: { governmentRef: 'TRN-1' } },
    } as any, 'immigration');
    expect(save).toHaveBeenCalledTimes(1);
    expect(paymentRepo.find).not.toHaveBeenCalled();
  });

  it('cannot be dodged by repointing the client in the same PATCH', async () => {
    const { service } = harness({
      pack: IMMI_PACK,
      rows: [charge({ tenantId: T, entityId: null, clientId: 'user-1' })],
    });
    await expect(
      service.updateEntity('rec-1', T, STAFF, {
        verticalAttributes: { matter: { stage: 'portal_access', clientId: 'person-other' } },
      } as any, 'immigration'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('lets a firm_admin override through, audited, and never stores the override on the record', async () => {
    const { service, save, audit } = harness({ pack: IMMI_PACK, rows: owing() });
    const updated = await service.updateEntity('rec-1', T, FIRM_ADMIN, {
      verticalAttributes: { matter: { stage: 'portal_access' } },
      paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
    } as any, 'immigration');
    expect(audit.logEvent).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
    const saved = save.mock.calls[0][0];
    expect(saved).not.toHaveProperty('paymentGateOverride');
    expect(JSON.stringify(saved.verticalAttributes)).not.toMatch(/paymentGateOverride|receipt 0042/);
    expect(updated).not.toHaveProperty('paymentGateOverride');
    // the strict request row precedes the save; the CRITICAL "overridden"
    // row follows it (Owen's FIX item 6)
    expect(audit.logEvent.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
    expect((audit.logEvent.mock.calls[0] as any[])[0].context.kind).toBe('payment_gate_override_requested');
    expect(audit.logEvent.mock.invocationCallOrder[1]).toBeGreaterThan(save.mock.invocationCallOrder[0]);
    expect((audit.logEvent.mock.calls[1] as any[])[0].context.kind).toBe('payment_gate_override');
  });

  it('leaves no CRITICAL "overridden" row when the save after an override fails', async () => {
    const { service, save, audit } = harness({ pack: IMMI_PACK, rows: owing() });
    save.mockRejectedValueOnce(new Error('db write failed'));
    await expect(
      service.updateEntity('rec-1', T, FIRM_ADMIN, {
        verticalAttributes: { matter: { stage: 'portal_access' } },
        paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
      } as any, 'immigration'),
    ).rejects.toThrow('db write failed');
    const kinds = audit.logEvent.mock.calls.map((c: any[]) => c[0].context.kind);
    expect(kinds).toEqual(['payment_gate_override_requested', 'payment_gate_override_not_applied']);
  });

  it('refuses an override from staff (403) even on a PATCH that moves no stage', async () => {
    const { service, save } = harness({ pack: IMMI_PACK });
    await expect(
      service.updateEntity('rec-1', T, STAFF, {
        firstName: 'Layla',
        paymentGateOverride: { reason: 'paid in cash, receipt 0042' },
      } as any, 'immigration'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(save).not.toHaveBeenCalled();
  });

  it('GRC: a PATCH changing a stage-like attribute issues zero payments queries and saves as before', async () => {
    const { service, save, paymentRepo } = harness({
      pack: GRC_PACK,
      type: EntityType.OBLIGATION,
      attrs: { stage: 'identified' },
      rows: owing(),
    });
    await service.updateEntity('rec-1', T, STAFF, {
      verticalAttributes: { stage: 'remediated' },
    } as any, 'grc');
    expect(paymentRepo.find).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('UpdateEntityDto accepts paymentGateOverride under the global ValidationPipe', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    await expect(
      pipe.transform(
        { paymentGateOverride: { reason: 'paid in cash, receipt 0042' } },
        { type: 'body', metatype: UpdateEntityDto },
      ),
    ).resolves.toBeDefined();
    await expect(
      pipe.transform({ paymentGateOverride: { reason: 'nope' } }, { type: 'body', metatype: UpdateEntityDto }),
    ).rejects.toBeInstanceOf(HttpException);
  });
});
