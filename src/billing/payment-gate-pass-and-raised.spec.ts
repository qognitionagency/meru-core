import { ConflictException, HttpException } from '@nestjs/common';
import { PaymentGateService, PaymentGateCheck } from './payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from './payment-gate-fakes.forspec';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { MeruErrorCode } from '../common/types';

/**
 * ADR 0036, accepted by the operator 2026-12-17, on the SHIPPED AU pack.
 *
 * D2: a move may not pass a gated step whose gate would refuse. Order is the
 *     bound workflow's step order. An unknown (or absent) starting stage is
 *     checked against every gated step before the target. Backward moves
 *     check only the stage left.
 * D3: a step armed by its own `paymentGate` flag cannot be left (or passed)
 *     until an inbound charge tagged `atStep = S` exists in pending, failed
 *     or paid; otherwise `charge_not_raised`. Outstanding wins over not raised.
 *
 * AU `wf_visa_matter` order: intake, cost_agreement, signup_payment (G),
 * portal_access, document_request, health_insurance, drafting,
 * client_approval, apf (G), lodgement_fee (G), lodged, decision (plan-gated
 * by `staged_482`), art_review, closed.
 */
const T = 't-immi';
const MATTER = 'matter-1';
const PERSON = 'person-1';
const PERSON_USER = 'user-1';
const STAFF = { id: 'staff-1', roles: ['staff'] };
const FIRM_ADMIN = { id: 'fa-1', roles: ['firm_admin'] };

async function shipped(code: string) {
  const rows = new Map<string, any>();
  await new ConfigPackLoaderService({
    findOne: async ({ where }: any) => rows.get(where.code) ?? null,
    create: (x: any) => x,
    save: async (x: any) => (rows.set(x.code, x), x),
  } as any).reload();
  return rows.get(code);
}

async function gate(rows: FakePaymentRow[], code = 'au-immigration') {
  const pack = await shipped(code);
  const repo = fakePaymentRepo(rows);
  const audit = { logEvent: jest.fn(async (x: any) => x) };
  const service = new PaymentGateService(
    repo as any,
    { forVertical: async () => pack } as any,
    {
      clientIdsForRead: async (_t: string, id: string) =>
        id === PERSON ? [PERSON, PERSON_USER] : [id],
    } as any,
    { arrearsBlocking: async () => [] } as any,
    audit as any,
  );
  return { service, repo, audit };
}

const check = (fromStage: string | null, toStage: string | null, over: Partial<PaymentGateCheck> = {}): PaymentGateCheck => ({
  tenantId: T,
  vertical: 'immigration',
  path: 'patch',
  record: { id: MATTER, type: 'case' },
  fromStage,
  toStage,
  clientRefsBefore: [PERSON],
  clientRefsAfter: [PERSON],
  actor: STAFF,
  override: null,
  ...over,
});

async function refusal(p: Promise<unknown>) {
  const err = await p.catch((e) => e);
  expect(err).toBeInstanceOf(ConflictException);
  const body = (err as HttpException).getResponse() as any;
  expect(body.code).toBe(MeruErrorCode.PAYMENT_GATE_BLOCKED);
  return body.details;
}

const paidAt = (step: string, over: Partial<FakePaymentRow> = {}) =>
  charge({ entityId: MATTER, atStep: step, status: 'paid', ...over });

describe('D3: a gated step whose charge was never raised', () => {
  it('leaving signup_payment with no charge at all: 409 charge_not_raised, with what the pack offers to raise', async () => {
    const { service } = await gate([]);
    const d = await refusal(service.assertMayMove(check('signup_payment', 'portal_access')));
    expect(d).toMatchObject({
      gate: 'payment',
      reason: 'charge_not_raised',
      fromStage: 'signup_payment',
      passedStage: null,
      toStage: 'portal_access',
      overridable: true,
      blocking: [],
    });
    expect(d.expected).toEqual([{ source: 'plan', key: 'staged_482', label: 'On engagement' }]);
  });

  it('lodgement_fee offers its fees and its plan stage', async () => {
    const { service } = await gate([]);
    const d = await refusal(service.assertMayMove(check('lodgement_fee', 'lodged')));
    expect(d.expected.map((e: any) => `${e.source}:${e.key}`)).toEqual([
      'fee:gov_482_primary',
      'fee:gov_482_dependent',
      'plan:staged_482',
    ]);
  });

  it('apf declares no fee and no plan stage: still refused, `expected: []`', async () => {
    const { service } = await gate([]);
    const d = await refusal(service.assertMayMove(check('apf', 'lodgement_fee')));
    expect(d).toMatchObject({ reason: 'charge_not_raised', expected: [] });
  });

  it.each([
    ['a paid charge on the record', paidAt('signup_payment')],
    ['a paid unattached charge of the client', paidAt('signup_payment', { entityId: null, clientId: PERSON_USER })],
  ])('raised and paid (%s): may leave', async (_l, row) => {
    const { service } = await gate([row]);
    await expect(service.assertMayMove(check('signup_payment', 'portal_access'))).resolves.toBeNull();
  });

  it.each([
    ['untagged (atStep null), paid', paidAt('signup_payment', { atStep: null })],
    ['tagged to another step, paid', paidAt('apf')],
    ['cancelled', paidAt('signup_payment', { status: 'cancelled' })],
    ['refunded', paidAt('signup_payment', { status: 'refunded' })],
    ['outbound, paid', paidAt('signup_payment', { direction: 'outbound' })],
    ['another tenant', paidAt('signup_payment', { tenantId: 't-other' })],
  ])('%s: does not count as raised', async (_l, row) => {
    const { service } = await gate([row]);
    const d = await refusal(service.assertMayMove(check('signup_payment', 'portal_access')));
    expect(d.reason).toBe('charge_not_raised');
  });

  it.each(['pending', 'failed'] as const)('a %s charge for the step: charges_outstanding wins', async (status) => {
    const { service } = await gate([paidAt('signup_payment', { status })]);
    const d = await refusal(service.assertMayMove(check('signup_payment', 'portal_access')));
    expect(d.reason).toBe('charges_outstanding');
    expect(d.blocking).toHaveLength(1);
  });

  it('a firm admin waives it through the existing override: request row carries gateReason charge_not_raised', async () => {
    const { service, audit } = await gate([]);
    const record = await service.assertMayMove(
      check('signup_payment', 'portal_access', {
        actor: FIRM_ADMIN,
        override: { reason: 'Pro bono matter, no engagement fee' },
      }),
    );
    expect(record).not.toBeNull();
    const ctx = audit.logEvent.mock.calls[0][0].context;
    expect(ctx).toMatchObject({ kind: 'payment_gate_override_requested', gateReason: 'charge_not_raised' });
  });
});

describe('D2: a move may not pass a gated step whose gate would refuse', () => {
  const allPaid = () => [paidAt('signup_payment'), paidAt('apf'), paidAt('lodgement_fee')];

  it('forward intake → lodged with only signup_payment raised: refused at apf, the first refusing step passed', async () => {
    const { service } = await gate([paidAt('signup_payment')]);
    const d = await refusal(service.assertMayMove(check('intake', 'lodged')));
    expect(d).toMatchObject({ reason: 'charge_not_raised', fromStage: 'intake', passedStage: 'apf', toStage: 'lodged' });
  });

  it('forward past signup_payment with an untagged pending charge: charges_outstanding at the passed step', async () => {
    const { service } = await gate([...allPaid(), charge({ entityId: MATTER })]);
    const d = await refusal(service.assertMayMove(check('cost_agreement', 'portal_access')));
    expect(d).toMatchObject({ reason: 'charges_outstanding', passedStage: 'signup_payment' });
  });

  it('forward over every gated step with each raised and paid: allowed', async () => {
    const { service } = await gate(allPaid());
    await expect(service.assertMayMove(check('intake', 'lodged'))).resolves.toBeNull();
  });

  it('the target itself is not checked (moving INTO a gated step is never gated)', async () => {
    const { service } = await gate([paidAt('signup_payment')]);
    await expect(service.assertMayMove(check('portal_access', 'apf'))).resolves.toBeNull();
  });

  it('backward lodged → intake with nothing raised: only the stage left is checked, allowed', async () => {
    const { service, repo } = await gate([]);
    await expect(service.assertMayMove(check('lodged', 'intake'))).resolves.toBeNull();
    expect(repo.find).not.toHaveBeenCalled();
  });

  it.each([
    ['an undeclared starting stage', 'submitted'],
    ['no starting stage at all', null],
  ])('%s: every gated step before the target is checked (unknown position fails closed)', async (_l, from) => {
    const { service } = await gate([]);
    const d = await refusal(service.assertMayMove(check(from, 'document_request')));
    expect(d).toMatchObject({ passedStage: 'signup_payment', fromStage: from, reason: 'charge_not_raised' });
  });

  it('an unknown start whose target precedes every gated step: allowed', async () => {
    const { service } = await gate([]);
    await expect(service.assertMayMove(check('submitted', 'cost_agreement'))).resolves.toBeNull();
  });

  it('one override covers the whole move: three-row pattern written once, context.passed lists each refusing step', async () => {
    const { service, audit } = await gate([]);
    const record = await service.assertMayMove(
      check('intake', 'lodged', { actor: FIRM_ADMIN, override: { reason: 'Matter migrated from HubSpot mid-flow' } }),
    );
    expect(audit.logEvent).toHaveBeenCalledTimes(1);
    const ctx = audit.logEvent.mock.calls[0][0].context;
    expect(ctx.passed.map((p: any) => [p.stage, p.gateReason])).toEqual([
      ['signup_payment', 'charge_not_raised'],
      ['apf', 'charge_not_raised'],
      ['lodgement_fee', 'charge_not_raised'],
    ]);
    await record!.applied();
    expect(audit.logEvent).toHaveBeenCalledTimes(2);
    expect(audit.logEvent.mock.calls[1][0].context.passed).toHaveLength(3);
  });

  // Owen's gate, 2026-12-17: the flat `stage` field (added for the audit
  // screen's label) named the stage LEFT even when the waived gate was a step
  // the move passed. It now names the step that refused first.
  it('a waiver of a passed step labels that step: stage = passedStage, fromStage kept', async () => {
    const { service, audit } = await gate([]);
    const record = await service.assertMayMove(
      check('intake', 'lodged', { actor: FIRM_ADMIN, override: { reason: 'Matter migrated from HubSpot mid-flow' } }),
    );
    await record!.applied();
    for (const call of audit.logEvent.mock.calls) {
      expect(call[0].context).toMatchObject({ stage: 'signup_payment', passedStage: 'signup_payment', fromStage: 'intake' });
    }
    expect(audit.logEvent.mock.calls[1][0].description).toContain("stage 'signup_payment'");
  });

  it('GRC on its shipped pack: no binding, nothing passed, no payments read', async () => {
    const { service, repo } = await gate([], 'ae-grc');
    await expect(
      service.assertMayMove(check('identified', 'remediated', { record: { id: 'ob-1', type: 'obligation' } })),
    ).resolves.toBeNull();
    expect(repo.find).not.toHaveBeenCalled();
  });
});
