import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PaymentGateService, PaymentGateCheck } from './payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from './payment-gate-fakes.forspec';
import { MeruErrorCode } from '../common/types';
import { AuditAction, AuditSeverity } from '../audit/entities/audit-log.entity';

/**
 * ADR 0030 — the server-side payment gate.
 *
 * One function, `assertMayMove`, decides whether a record may leave a
 * stage while charges are outstanding. These specs drive it through its
 * public surface with an in-memory `payments` table, so they say which rows
 * block, not what the query looks like.
 */

const T = 't-immi';
const MATTER = 'matter-1';
const OTHER_MATTER = 'matter-2';
const PERSON = 'person-1';
const PERSON_USER = 'user-of-person-1';

/** wf_visa_matter, as ADR 0030 D1 asks the AU overlay to declare it. */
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
          // a payment-typed step that has NOT opted in: never gated by type
          { id: 'disbursement', type: 'payment' },
        ],
      },
    ],
  },
};

/** GRC: workflows, no gate, no plans. */
const GRC_PACK = {
  code: 'grc',
  version: '2.1.0',
  schema: {
    workflows: [
      {
        id: 'wf_obligation',
        name: 'Obligation',
        entityType: 'obligation',
        steps: [
          { id: 'identified', type: 'review' },
          { id: 'remediated', type: 'review' },
        ],
      },
    ],
  },
};

/**
 * ADR 0036 D3: a step armed by its own flag also refuses until a charge for
 * it has been RAISED. The "does not count" cases below are about which rows
 * BLOCK as outstanding, so each carries one paid charge tagged to the step,
 * which is raised and blocks nothing. Not-raised is covered in
 * `payment-gate-pass-and-raised.spec.ts`.
 */
const raised = () => charge({ entityId: MATTER, atStep: 'signup_payment', status: 'paid' });

function build(opts: {
  pack?: unknown;
  rows?: FakePaymentRow[];
  packThrows?: boolean;
  paymentsThrow?: boolean;
  clientIdsThrow?: boolean;
  auditThrows?: boolean;
  arrears?: FakePaymentRow[];
} = {}) {
  const repo = fakePaymentRepo(opts.rows ?? []);
  if (opts.paymentsThrow) {
    repo.find.mockRejectedValue(new Error('connection terminated'));
  }
  const packs = {
    forVertical: jest.fn(async () => {
      if (opts.packThrows) throw new Error('config_packs unreadable');
      return opts.pack === undefined ? IMMI_PACK : opts.pack;
    }),
  };
  const payments = {
    clientIdsForRead: jest.fn(async (_t: string, id: string) => {
      if (opts.clientIdsThrow) throw new Error('users unreadable');
      return id === PERSON ? [PERSON, PERSON_USER] : [id];
    }),
  };
  const feeSchedule = {
    arrearsBlocking: jest.fn(async () => opts.arrears ?? []),
  };
  const audit = {
    logEvent: jest.fn(async () => {
      if (opts.auditThrows) throw new Error('audit_logs unavailable');
      return {};
    }),
  };
  const gate = new PaymentGateService(
    repo as any,
    packs as any,
    payments as any,
    feeSchedule as any,
    audit as any,
  );
  return { gate, repo, packs, payments, feeSchedule, audit };
}

function check(over: Partial<PaymentGateCheck> = {}): PaymentGateCheck {
  return {
    tenantId: T,
    vertical: 'immigration',
    path: 'patch',
    record: { id: MATTER, type: 'case' },
    fromStage: 'signup_payment',
    toStage: 'portal_access',
    clientRefsBefore: [PERSON],
    clientRefsAfter: [PERSON],
    actor: { id: 'staff-1', roles: ['staff'] },
    override: null,
    ...over,
  };
}

async function refusal(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (err) {
    return err as HttpException;
  }
  throw new Error('expected the gate to refuse');
}

const body = (e: HttpException) => e.getResponse() as Record<string, any>;

describe('PaymentGateService (ADR 0030)', () => {
  describe('when the stage is not gated', () => {
    it('is not armed and reads nothing from payments for a GRC record', async () => {
      const { gate, repo, feeSchedule } = build({ pack: GRC_PACK });
      const result = await gate.evaluate(
        check({
          vertical: 'grc',
          record: { id: 'ob-1', type: 'obligation' },
          fromStage: 'identified',
          toStage: 'remediated',
        }),
      );
      expect(result.armed).toBe(false);
      expect(repo.find).not.toHaveBeenCalled();
      expect(feeSchedule.arrearsBlocking).not.toHaveBeenCalled();
    });

    it('lets a GRC record leave its stage with no payments query', async () => {
      const { gate, repo } = build({ pack: GRC_PACK });
      await expect(
        gate.assertMayMove(
          check({
            vertical: 'grc',
            record: { id: 'ob-1', type: 'obligation' },
            fromStage: 'identified',
            toStage: 'remediated',
          }),
        ),
      ).resolves.toBeNull();
      expect(repo.find).not.toHaveBeenCalled();
    });

    it('treats a vertical with no pack at all as not gated, not as an error', async () => {
      const { gate, repo } = build({ pack: null });
      await expect(gate.assertMayMove(check())).resolves.toBeNull();
      expect(repo.find).not.toHaveBeenCalled();
    });

    it('does not gate a payment-typed step that has not opted in', async () => {
      const { gate, repo } = build({
        rows: [charge({ entityId: MATTER })],
      });
      await expect(
        gate.assertMayMove(check({ fromStage: 'disbursement' })),
      ).resolves.toBeNull();
      expect(repo.find).not.toHaveBeenCalled();
    });

    it('does not gate the same step id on a different entity type', async () => {
      const { gate } = build({ rows: [charge({ entityId: 'p-9' })] });
      await expect(
        gate.assertMayMove(check({ record: { id: 'p-9', type: 'person' } })),
      ).resolves.toBeNull();
    });
  });

  describe('which charges block (D2)', () => {
    it('refuses with 409 MER-RES-0006 while an inbound charge on the record is pending', async () => {
      const c = charge({ entityId: MATTER, amountMinor: '33000' });
      const { gate } = build({ rows: [c] });

      const err = await refusal(gate.assertMayMove(check()));

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getStatus()).toBe(409);
      const b = body(err);
      expect(b.code).toBe(MeruErrorCode.PAYMENT_GATE_BLOCKED);
      expect(b.code).toBe('MER-RES-0006');
      expect(b.message).toMatch(/signup_payment/);
      expect(b.details).toMatchObject({
        gate: 'payment',
        path: 'patch',
        recordId: MATTER,
        fromStage: 'signup_payment',
        toStage: 'portal_access',
        reason: 'charges_outstanding',
        clientScope: 'linked',
        overridable: true,
        truncated: false,
        totals: [{ currency: 'AUD', amountMinor: 33000 }],
      });
      expect(b.details.blocking).toEqual([
        {
          id: c.id,
          amountMinor: 33000,
          currency: 'AUD',
          status: 'pending',
          description: 'Engagement fee',
          dueDate: null,
          entityId: MATTER,
          atStep: null,
          planKey: null,
        },
      ]);
    });

    it('serialises amountMinor as a number, the same JSON type GET /payments items use', async () => {
      const { gate } = build({ rows: [charge({ entityId: MATTER, amountMinor: '120' })] });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(typeof b.details.blocking[0].amountMinor).toBe('number');
      expect(typeof b.details.totals[0].amountMinor).toBe('number');
    });

    it('counts failed charges as outstanding', async () => {
      const { gate } = build({ rows: [charge({ entityId: MATTER, status: 'failed' })] });
      expect(body(await refusal(gate.assertMayMove(check()))).details.blocking).toHaveLength(1);
    });

    it.each(['paid', 'cancelled', 'refunded'] as const)('does not count a %s charge', async (status) => {
      const { gate } = build({ rows: [charge({ entityId: MATTER, status }), raised()] });
      await expect(gate.assertMayMove(check())).resolves.toBeNull();
    });

    it('never counts an outbound row — the firm\'s own spending does not hold up a matter', async () => {
      const { gate } = build({
        rows: [charge({ entityId: MATTER, direction: 'outbound', clientId: null }), raised()],
      });
      await expect(gate.assertMayMove(check())).resolves.toBeNull();
    });

    it('counts an unattached charge on the client, under either stored id', async () => {
      const { gate } = build({
        rows: [
          charge({ entityId: null, clientId: PERSON_USER, amountMinor: '100' }),
          charge({ entityId: null, clientId: PERSON, amountMinor: '200' }),
        ],
      });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.blocking).toHaveLength(2);
      expect(b.details.totals).toEqual([{ currency: 'AUD', amountMinor: 300 }]);
    });

    it('does not count a charge attached to another matter of the same client', async () => {
      const { gate } = build({
        rows: [charge({ entityId: OTHER_MATTER, clientId: PERSON_USER }), raised()],
      });
      await expect(gate.assertMayMove(check())).resolves.toBeNull();
    });

    it('counts a charge due at this step, and not one due at another', async () => {
      const here = charge({ entityId: MATTER, atStep: 'signup_payment' });
      const later = charge({ entityId: MATTER, atStep: 'lodgement_fee' });
      const { gate } = build({ rows: [here, later] });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.blocking.map((x: any) => x.id)).toEqual([here.id]);
    });

    it('never counts another tenant\'s rows', async () => {
      const { gate } = build({
        rows: [charge({ tenantId: 't-other', entityId: MATTER }), raised()],
      });
      await expect(gate.assertMayMove(check())).resolves.toBeNull();
    });

    it('totals per currency and never sums across currencies', async () => {
      const { gate } = build({
        rows: [
          charge({ entityId: MATTER, amountMinor: '100', currency: 'AUD' }),
          charge({ entityId: MATTER, amountMinor: '50', currency: 'NZD' }),
          charge({ entityId: MATTER, amountMinor: '25', currency: 'AUD' }),
        ],
      });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.totals).toEqual([
        { currency: 'AUD', amountMinor: 125 },
        { currency: 'NZD', amountMinor: 50 },
      ]);
      expect(b.message).not.toMatch(/175/);
    });

    it('says truncated, and keeps 100 rows, when more than 100 block', async () => {
      const rows = Array.from({ length: 105 }, () => charge({ entityId: MATTER }));
      const { gate, repo } = build({ rows });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.truncated).toBe(true);
      expect(b.details.blocking).toHaveLength(100);
      expect((repo.find.mock.calls[0][0] as any).take).toBe(101);
    });

    it('cannot be dodged by repointing the client in the same change', async () => {
      const { gate, payments } = build({
        rows: [charge({ entityId: null, clientId: PERSON_USER })],
      });
      const err = await refusal(
        gate.assertMayMove(
          check({ clientRefsBefore: [PERSON], clientRefsAfter: ['person-unrelated'] }),
        ),
      );
      expect(err).toBeInstanceOf(ConflictException);
      expect(payments.clientIdsForRead).toHaveBeenCalledWith(T, PERSON);
      expect(payments.clientIdsForRead).toHaveBeenCalledWith(T, 'person-unrelated');
    });

    it('refuses with client_not_linked when the client attribute is empty before and after', async () => {
      const { gate } = build({ rows: [] });
      const b = body(
        await refusal(gate.assertMayMove(check({ clientRefsBefore: [], clientRefsAfter: [''] }))),
      );
      expect(b.details.reason).toBe('client_not_linked');
      expect(b.details.clientScope).toBe('not_linked');
      expect(b.details.overridable).toBe(true);
    });

    it('counts only record charges, and says so, when the pack declares no client attribute', async () => {
      const pack = JSON.parse(JSON.stringify(IMMI_PACK));
      delete pack.schema.workflows[0].clientAttribute;
      const { gate, payments } = build({
        pack,
        rows: [
          charge({ entityId: null, clientId: PERSON_USER }),
          charge({ entityId: MATTER }),
        ],
      });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.clientScope).toBe('not_declared');
      expect(b.details.blocking).toHaveLength(1);
      expect(payments.clientIdsForRead).not.toHaveBeenCalled();
    });

    it('refuses with record_unresolved when a gated workflow has no record', async () => {
      const { gate } = build();
      const b = body(
        await refusal(
          gate.assertMayMove(
            check({ path: 'workflow', record: null, entityType: 'case' }),
          ),
        ),
      );
      expect(b.details.reason).toBe('record_unresolved');
    });
  });

  describe('the legacy plan gate (D1 B) is one input, unchanged', () => {
    const planPack = {
      code: 'immigration',
      version: '2.6.0',
      schema: {
        workflows: [
          {
            id: 'wf',
            name: 'wf',
            entityType: 'case',
            steps: [{ id: 'lodgement', type: 'payment' }],
          },
        ],
        paymentPlans: [
          { key: 'staged', blockProgressOnArrears: true, stages: [{ atStep: 'lodgement' }] },
        ],
      },
    };

    it('blocks on arrearsBlocking\'s rows and reads no new query of its own', async () => {
      const portion = charge({ entityId: MATTER, atStep: 'lodgement', planKey: 'staged' });
      const { gate, feeSchedule, repo } = build({ pack: planPack, arrears: [portion] });
      const b = body(
        await refusal(gate.assertMayMove(check({ fromStage: 'lodgement' }))),
      );
      expect(feeSchedule.arrearsBlocking).toHaveBeenCalledWith(T, 'immigration', MATTER, 'lodgement');
      expect(b.details.blocking.map((x: any) => x.id)).toEqual([portion.id]);
      expect(b.details.blocking[0].planKey).toBe('staged');
      expect(repo.find).not.toHaveBeenCalled();
    });

    it('unions with the step gate without listing a row twice', async () => {
      const pack = JSON.parse(JSON.stringify(IMMI_PACK));
      pack.schema.paymentPlans = [
        { key: 'staged', blockProgressOnArrears: true, stages: [{ atStep: 'signup_payment' }] },
      ];
      const portion = charge({ entityId: MATTER, atStep: 'signup_payment', planKey: 'staged' });
      const { gate } = build({ pack, rows: [portion], arrears: [portion] });
      const b = body(await refusal(gate.assertMayMove(check())));
      expect(b.details.blocking).toHaveLength(1);
    });
  });

  describe('fails closed: 503 MER-SRV-0005, never an allow', () => {
    it.each([
      ['the pack', { packThrows: true }],
      ['payments', { paymentsThrow: true }],
      ['the client ids', { clientIdsThrow: true }],
    ])('when %s cannot be read', async (_what, opts) => {
      const { gate } = build({ rows: [], ...opts });
      const err = await refusal(gate.assertMayMove(check()));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(body(err).code).toBe(MeruErrorCode.PAYMENT_GATE_UNAVAILABLE);
      expect(body(err).code).toBe('MER-SRV-0005');
      expect(body(err).details).toMatchObject({ gate: 'payment', overridable: false });
      expect(JSON.stringify(body(err))).not.toMatch(/connection terminated|unreadable/);
    });

    it('is not waived by a firm_admin override', async () => {
      const { gate, audit } = build({ paymentsThrow: true });
      const err = await refusal(
        gate.assertMayMove(
          check({
            actor: { id: 'fa-1', roles: ['firm_admin'] },
            override: { reason: 'client paid in cash at reception' },
          }),
        ),
      );
      expect(err.getStatus()).toBe(503);
      expect(audit.logEvent).not.toHaveBeenCalled();
    });
  });

  describe('the override (D5)', () => {
    const blocked = () => build({ rows: [charge({ entityId: MATTER })] });
    const reason = 'client paid in cash at reception, receipt 0042';

    // Owen's FIX item 6: the CRITICAL "overridden" row is a statement of
    // fact, so it is written only once the change has landed. Before the
    // change there is a strict REQUEST row (no change is stated in it); if
    // the save then fails, a not_applied row follows instead.
    it('lets a firm_admin through on a strict request row, and writes no CRITICAL row yet', async () => {
      const { gate, audit } = blocked();
      const handle = await gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      expect(handle).not.toBeNull();
      expect(audit.logEvent).toHaveBeenCalledTimes(1);
      const request = (audit.logEvent.mock.calls[0] as any[])[0];
      expect(request.severity).not.toBe(AuditSeverity.CRITICAL);
      expect(request.context.kind).toBe('payment_gate_override_requested');
      expect(request.context.gateReason).toBe('charges_outstanding');
      expect(request.beforeState).toBeUndefined();
      expect(request.afterState).toBeUndefined();
    });

    it('writes the CRITICAL overridden row when the caller reports the change applied', async () => {
      const { gate, audit } = blocked();
      const handle = await gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      await handle!.applied();
      expect(audit.logEvent).toHaveBeenCalledTimes(2);
      const request = (audit.logEvent.mock.calls[0] as any[])[0];
      const entry = (audit.logEvent.mock.calls[1] as any[])[0];
      expect(entry.context.changeId).toBe(request.context.changeId);
      expect(entry).toMatchObject({
        tenantId: T,
        userId: 'fa-1',
        action: AuditAction.APPROVE,
        severity: AuditSeverity.CRITICAL,
        entityType: 'universal_entity',
        entityId: MATTER,
        context: {
          kind: 'payment_gate_override',
          path: 'patch',
          fromStage: 'signup_payment',
          toStage: 'portal_access',
          reason,
          gateReason: 'charges_outstanding',
          clientScope: 'linked',
          truncated: false,
        },
      });
      expect(entry.context.blocking[0]).toMatchObject({ amountMinor: 33000, currency: 'AUD', status: 'pending' });
    });

    // Dev browser run 2026-12-17: the audit screen labelled this row
    // "Approve universal_entity". Each of the three rows now names itself in
    // `context.event`, with the waived stage and the record id flat on the
    // context so a screen can label it without reading `path` or `entityId`.
    // No name ends in `.requested`, so the strict-change reconciler (which
    // scans `%.requested`) is not drawn in.
    it('names each waiver row: payment_gate.waiver_requested, payment_gate.waived, payment_gate.waiver_not_applied', async () => {
      const ok = blocked();
      const h1 = await ok.gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      await h1!.applied();
      const [req, waived] = ok.audit.logEvent.mock.calls.map((c: any[]) => c[0]);
      for (const row of [req, waived]) {
        expect(row.context).toMatchObject({ stage: 'signup_payment', recordId: MATTER, reason });
      }
      expect(req.context.event).toBe('payment_gate.waiver_requested');
      expect(waived.context.event).toBe('payment_gate.waived');
      expect(waived.description).toBe(
        `Payment gate waived by a firm admin at stage 'signup_payment' (charges_outstanding): ${reason}`,
      );

      const bad = blocked();
      const h2 = await bad.gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      await h2!.notApplied(new Error('save failed'));
      expect(bad.audit.logEvent.mock.calls.map((c: any[]) => c[0].context.event)).toEqual([
        'payment_gate.waiver_requested',
        'payment_gate.waiver_not_applied',
      ]);
      for (const c of bad.audit.logEvent.mock.calls) expect((c[0] as any).context.event).not.toMatch(/\.requested$/);
    });

    it('writes a not_applied row, and never the CRITICAL row, when the change fails', async () => {
      const { gate, audit } = blocked();
      const handle = await gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      await handle!.notApplied(new Error('save failed'));
      const kinds = audit.logEvent.mock.calls.map((c: any[]) => c[0].context.kind);
      expect(kinds).toEqual(['payment_gate_override_requested', 'payment_gate_override_not_applied']);
      expect(audit.logEvent.mock.calls.some((c: any[]) => c[0].severity === AuditSeverity.CRITICAL)).toBe(false);
    });

    it('refuses the change when the override cannot be audited', async () => {
      const { gate } = build({ rows: [charge({ entityId: MATTER })], auditThrows: true });
      const err = await refusal(
        gate.assertMayMove(
          check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
        ),
      );
      expect(err.getStatus()).toBe(503);
    });

    it('also waives client_not_linked', async () => {
      const { gate, audit } = build({ rows: [] });
      await expect(
        gate.assertMayMove(
          check({
            clientRefsBefore: [],
            clientRefsAfter: [],
            actor: { id: 'fa-1', roles: ['firm_admin'] },
            override: { reason },
          }),
        ),
      ).resolves.not.toBeNull();
      expect((audit.logEvent.mock.calls[0] as any[])[0].context.gateReason).toBe('client_not_linked');
    });

    it('is ignored, and nothing audited, when the gate would not have blocked', async () => {
      const { gate, audit } = build({ rows: [raised()] });
      const handle = await gate.assertMayMove(
        check({ actor: { id: 'fa-1', roles: ['firm_admin'] }, override: { reason } }),
      );
      expect(handle).toBeNull();
      expect(audit.logEvent).not.toHaveBeenCalled();
    });

    it.each([
      ['staff', ['staff']],
      ['client', ['client']],
      ['bare platform_admin', ['platform_admin']],
    ])('is 403 MER-AUTH-0009 for %s, whether or not the gate would block', async (_who, roles) => {
      for (const rows of [[charge({ entityId: MATTER })], []]) {
        const { gate, audit } = build({ rows });
        const err = await refusal(
          gate.assertMayMove(check({ actor: { id: 'x', roles }, override: { reason } })),
        );
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(body(err).code).toBe(MeruErrorCode.AUTH_INSUFFICIENT_ROLE);
        expect(audit.logEvent).not.toHaveBeenCalled();
      }
    });

    it('is 403 for an impersonation session, even one acting as a firm_admin', async () => {
      const { gate, audit } = blocked();
      const err = await refusal(
        gate.assertMayMove(
          check({
            actor: {
              id: 'fa-1',
              roles: ['firm_admin'],
              impersonatedBy: { operatorId: 'op', operatorTenantId: 'plat' },
            },
            override: { reason },
          }),
        ),
      );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(audit.logEvent).not.toHaveBeenCalled();
    });
  });

  describe('bindingFor', () => {
    it('returns the pack-declared attribute paths for the entity type', async () => {
      const { gate } = build();
      await expect(gate.bindingFor('immigration', 'case')).resolves.toEqual({
        stageAttribute: 'matter.stage',
        clientAttribute: 'matter.clientId',
        // ADR 0036 D2: the bound workflow's step ids, in its order.
        knownSteps: ['cost_agreement', 'signup_payment', 'portal_access', 'disbursement'],
      });
    });

    it('returns null for a type no workflow binds — every GRC type', async () => {
      const { gate } = build({ pack: GRC_PACK });
      await expect(gate.bindingFor('grc', 'obligation')).resolves.toBeNull();
    });

    it('returns null when there is no pack', async () => {
      const { gate } = build({ pack: null });
      await expect(gate.bindingFor('immigration', 'case')).resolves.toBeNull();
    });

    it('answers 503 when the pack cannot be read', async () => {
      const { gate } = build({ packThrows: true });
      const err = await refusal(gate.bindingFor('immigration', 'case'));
      expect(body(err).code).toBe('MER-SRV-0005');
    });
  });

  describe('readAttribute', () => {
    it('reads a dot path into verticalAttributes', () => {
      expect(PaymentGateService.readAttribute({ matter: { stage: 'apf' } }, 'matter.stage')).toBe('apf');
      expect(PaymentGateService.readAttribute({}, 'matter.stage')).toBeUndefined();
      expect(PaymentGateService.readAttribute(null, 'matter.stage')).toBeUndefined();
    });
  });
});
