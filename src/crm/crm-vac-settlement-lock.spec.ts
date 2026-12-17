import { ConflictException } from '@nestjs/common';
import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityStatus, EntityType } from './entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import type { Actor } from '../common/access';
import { sameRepoTransactions } from './vac-fakes.forspec';

/**
 * Owen, before `main`: `vacSettlementMode.lockedWhen` read a top-level
 * `stage` in a vocabulary nothing writes, so who pays the government charge
 * stayed editable after lodgement. It now reads `matter.stage` (where
 * ImmiStack writes it) with the AU `wf_visa_matter` step ids.
 *
 * The lock is evaluated against the record AS STORED, before this PATCH.
 *
 * Stage absent: the write is ALLOWED, as unknown. `{"in":[{"var":"matter.stage"},…]}`
 * over a missing variable is false, and a lock that fails closed on missing
 * data would freeze every record that has no stage yet (`assertNoLockedFieldChanged`:
 * "never everything is read-only and nobody knows why"). Pinned below so a
 * change to that posture is deliberate.
 *
 * FOLLOW-UP: the step ids are the AU overlay's; move this lock into
 * `countries/au-immigration.json` before a second country ships.
 */
describe('vacSettlementMode locks once the matter is lodged (shipped packs)', () => {
  const T = 't-immi';
  const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };

  async function crm(code: string, matter: Record<string, unknown>) {
    const rows = new Map<string, any>();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    } as any).reload();
    const pack = rows.get(code);
    const row: any = {
      id: 'rec-1',
      tenantId: T,
      type: EntityType.CASE,
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      verticalAttributes: { matter, vacStatus: 'unpaid', vacSettlementMode: 'client_pays_direct' },
      metadata: {},
    };
    const save = jest.fn(async (e: any) => ({ ...e }));
    const repo: any = { findOne: async () => row, save };
    Object.assign(repo, sameRepoTransactions(repo));
    const service = new CrmService(
      repo,
      {} as any,
      {} as any,
      {} as any,
      { assertCompletable: async () => undefined } as any,
      new CrmAccessService(),
      {
        section: async (_v: unknown, key: string) => pack.schema[key] ?? null,
        forVertical: async () => pack,
      } as any,
      new RuleEvaluatorService(),
      {} as any,
      { bindingFor: async () => null, assertOverrideAllowed: () => undefined } as any,
      { logEvent: async () => ({}) } as any,
    );
    const patch = () =>
      service.updateEntity(
        'rec-1',
        T,
        STAFF,
        { verticalAttributes: { vacSettlementMode: 'firm_pays_on_behalf' } } as any,
        'immigration',
      );
    return { patch, save };
  }

  describe.each(['immigration', 'au-immigration'])('pack %s', (code) => {
    it.each(['lodged', 'decision', 'art_review', 'closed'])('refused with 409 at %s', async (stage) => {
      const { patch, save } = await crm(code, { stage });
      const err = await patch().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toMatch(/cannot be changed on this record/);
      expect(save).not.toHaveBeenCalled();
    });

    it.each(['intake', 'signup_payment', 'apf', 'lodgement_fee'])('allowed before lodgement, at %s', async (stage) => {
      const { patch, save } = await crm(code, { stage });
      await patch();
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('stage absent: allowed, as unknown (the lock does not fail closed)', async () => {
      const { patch, save } = await crm(code, {});
      await patch();
      expect(save).toHaveBeenCalledTimes(1);
    });
  });
});
