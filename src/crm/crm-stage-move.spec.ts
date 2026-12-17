import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityStatus, EntityType } from './entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from '../billing/payment-gate-fakes.forspec';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { MeruErrorCode } from '../common/types';
import type { Actor } from '../common/access';
import { sameRepoTransactions } from './vac-fakes.forspec';

/**
 * ADR 0036 D2 on the PATCH path, end to end: the SHIPPED packs through the
 * real loader, the real `PaymentGateService` and the real lock evaluator.
 * One stateful record per test, so a sequence of PATCHes sees its own writes.
 */
const T = 't-immi';
const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };

async function shipped(code: string) {
  const rows = new Map<string, any>();
  await new ConfigPackLoaderService({
    findOne: async ({ where }: any) => rows.get(where.code) ?? null,
    create: (x: any) => x,
    save: async (x: any) => (rows.set(x.code, x), x),
  } as any).reload();
  return rows.get(code);
}

async function world(
  code: string,
  type: EntityType,
  verticalAttributes: Record<string, unknown>,
  payments: FakePaymentRow[] = [],
) {
  const pack = await shipped(code);
  const row: any = {
    id: 'rec-1',
    tenantId: T,
    type,
    status: EntityStatus.OPEN,
    assignedTo: 'staff-1',
    workflowInstanceId: null,
    verticalAttributes,
    metadata: {},
  };
  const save = jest.fn(async (e: any) => ({ ...e }));
  const repo: any = { findOne: async () => row, save };
  Object.assign(repo, sameRepoTransactions(repo));
  const packs = {
    section: async (_v: unknown, key: string) => pack.schema[key] ?? null,
    forVertical: async () => pack,
  };
  const paymentRepo = fakePaymentRepo(payments);
  const gate = new PaymentGateService(
    paymentRepo as any,
    packs as any,
    {
      clientIdsForRead: async (_t: string, id: string) =>
        id === 'person-1' ? ['person-1', 'user-1'] : [id],
    } as any,
    { arrearsBlocking: async () => [] } as any,
    { logEvent: jest.fn(async () => ({})) } as any,
  );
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
    gate,
    { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
  );
  const patch = (va: Record<string, unknown>) =>
    service.updateEntity('rec-1', T, STAFF, { verticalAttributes: va } as any, code === 'ae-grc' ? 'grc' : 'immigration');
  return { patch, save, row, paymentRepo };
}

const err = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);
const paid = (atStep: string) =>
  charge({ tenantId: T, entityId: 'rec-1', atStep, status: 'paid' });

describe('ADR 0036 D2 on PATCH /crm/entities/:id (shipped AU pack)', () => {
  const matter = (m: Record<string, unknown>) => ({ matter: { clientId: 'person-1', ...m } });

  it('an undeclared target stage is 400 MER-VAL-0006, nothing saved, no payments read', async () => {
    const w = await world('au-immigration', EntityType.CASE, matter({ stage: 'drafting' }));
    const e = await err(w.patch({ matter: { stage: 'submitted' } }));
    expect(e).toBeInstanceOf(BadRequestException);
    const body = (e as HttpException).getResponse() as any;
    expect(body.code).toBe(MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE);
    expect(body.details).toMatchObject({ stageAttribute: 'matter.stage', value: 'submitted' });
    expect(w.save).not.toHaveBeenCalled();
    expect(w.paymentRepo.find).not.toHaveBeenCalled();
  });

  it('an undeclared value already stored is not re-checked by an edit that does not move the stage', async () => {
    const w = await world('au-immigration', EntityType.CASE, matter({ stage: 'legacy_value' }));
    await w.patch({ matter: { notes: 'x' } });
    expect(w.save).toHaveBeenCalledTimes(1);
  });

  it.each([null, ''])('clearing the stage (%p) is allowed from an ungated step', async (to) => {
    const w = await world('au-immigration', EntityType.CASE, matter({ stage: 'drafting' }));
    await w.patch({ matter: { stage: to } });
    expect(w.save).toHaveBeenCalledTimes(1);
  });

  it('a forward jump past an un-raised gated step is 409, naming the step passed', async () => {
    const w = await world('au-immigration', EntityType.CASE, matter({ stage: 'drafting' }), [paid('apf')]);
    const e = await err(w.patch({ matter: { stage: 'lodged' } }));
    expect(e).toBeInstanceOf(ConflictException);
    expect(((e as HttpException).getResponse() as any).details).toMatchObject({
      path: 'patch',
      fromStage: 'drafting',
      passedStage: 'lodgement_fee',
      toStage: 'lodged',
      reason: 'charge_not_raised',
    });
    expect(w.save).not.toHaveBeenCalled();
  });

  it('no stage yet, set straight to lodged: every gated step before it is checked (unknown position)', async () => {
    const w = await world('au-immigration', EntityType.CASE, matter({}));
    const e = await err(w.patch({ matter: { stage: 'lodged' } }));
    expect(((e as HttpException).getResponse() as any).details).toMatchObject({
      fromStage: null,
      passedStage: 'signup_payment',
    });
  });

  it('no stage yet, set to intake: nothing gated before it, saves', async () => {
    const w = await world('au-immigration', EntityType.CASE, matter({}));
    await w.patch({ matter: { stage: 'intake' } });
    expect(w.save).toHaveBeenCalledTimes(1);
  });

  /**
   * Owen's loophole: move back before lodgement, change who pays the visa
   * charge, re-lodge. What D2 does to each step:
   */
  describe('the settlement-mode loophole (back, change mode, re-lodge)', () => {
    const lodged = () =>
      ({ ...matter({ stage: 'lodged' }), vacStatus: 'unpaid', vacSettlementMode: 'client_pays_direct' });
    const allRaised = () => [paid('signup_payment'), paid('apf'), paid('lodgement_fee')];

    it('STILL OPEN when every gated step was raised and paid, the normal state of a lodged matter', async () => {
      const w = await world('au-immigration', EntityType.CASE, lodged(), allRaised());
      // the lock holds while lodged
      expect(await err(w.patch({ vacSettlementMode: 'firm_pays_on_behalf' }))).toBeInstanceOf(ConflictException);
      // 1. back to drafting: backward, only the stage left (lodged, ungated) is checked
      await w.patch({ matter: { stage: 'drafting' } });
      // 2. the lock reads the stored stage, now drafting: the mode changes
      await w.patch({ vacSettlementMode: 'firm_pays_on_behalf' });
      // 3. re-lodge: passes apf and lodgement_fee, both raised and paid, so D2 allows it
      await w.patch({ matter: { stage: 'lodged' } });
      expect(w.row.verticalAttributes).toMatchObject({
        matter: { stage: 'lodged' },
        vacSettlementMode: 'firm_pays_on_behalf',
      });
    });

    it('closed only where a passed gate would refuse: a charge outstanding at lodgement_fee blocks the re-lodge', async () => {
      const w = await world('au-immigration', EntityType.CASE, lodged(), [
        ...allRaised(),
        charge({ tenantId: T, entityId: 'rec-1', atStep: 'lodgement_fee', status: 'pending' }),
      ]);
      await w.patch({ matter: { stage: 'drafting' } });
      await w.patch({ vacSettlementMode: 'firm_pays_on_behalf' });
      const e = await err(w.patch({ matter: { stage: 'lodged' } }));
      expect(((e as HttpException).getResponse() as any).details).toMatchObject({
        passedStage: 'lodgement_fee',
        reason: 'charges_outstanding',
      });
      expect(w.row.verticalAttributes.matter.stage).toBe('drafting');
    });
  });
});

describe('ADR 0036 D2 leaves GRC alone (shipped ae-grc pack)', () => {
  it('a GRC record\'s stage-like attribute moves freely: no binding, no 400, no payments read', async () => {
    const w = await world('ae-grc', 'obligation' as EntityType, { stage: 'identified' });
    await w.patch({ stage: 'not_a_declared_anything' });
    expect(w.save).toHaveBeenCalledTimes(1);
    expect(w.paymentRepo.find).not.toHaveBeenCalled();
  });
});
