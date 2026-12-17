import { ConflictException, HttpException } from '@nestjs/common';
import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { EntityStatus, EntityType } from './entities/universal-entity.entity';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo } from '../billing/payment-gate-fakes.forspec';
import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { MeruErrorCode } from '../common/types';
import type { Actor } from '../common/access';

/**
 * ADR 0030 D1, end to end through the SHIPPED packs.
 *
 * The other payment-gate specs hand the service a pack object written in the
 * test, which is why they passed while the gate was inert in production: the
 * Zod schema did not declare `paymentGate`, `stageAttribute` or
 * `clientAttribute`, so the loader stripped all three and `bindingFor`
 * answered null for every record. This file runs the real loader over the
 * real `packages/config-packs` directory into an in-memory `config_packs`
 * table, and gates a PATCH against the row the loader actually stored.
 */

/** An in-memory `config_packs` repository: just what `ConfigPackLoaderService` calls. */
function memoryPackRepo() {
  const rows = new Map<string, Record<string, any>>();
  return {
    rows,
    findOne: async ({ where }: { where: { code: string } }) =>
      rows.has(where.code) ? { ...rows.get(where.code)! } : null,
    create: (x: Record<string, any>) => ({ ...x }),
    save: async (x: Record<string, any>) => {
      rows.set(x.code, { ...x });
      return x;
    },
  };
}

async function loadShippedPacks() {
  const repo = memoryPackRepo();
  const report = await new ConfigPackLoaderService(repo as any).reload();
  return { repo, report };
}

describe('Payment gate on the shipped AU pack (ADR 0030 D1)', () => {
  const T = 't-immi';
  const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };

  function crmFor(pack: unknown, row: Record<string, any>, rows = [] as any[]) {
    const save = jest.fn(async (e: any) => ({ ...e }));
    const entityRepo = { findOne: async () => row, save };
    const packs = {
      section: async () => null,
      forVertical: async () => pack,
    };
    const paymentRepo = fakePaymentRepo(rows);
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
    return { service, save, paymentRepo };
  }

  it('the loader stores the AU visa-matter binding and its three gated steps', async () => {
    const { repo, report } = await loadShippedPacks();
    expect(report.errors).toEqual([]);

    const au = repo.rows.get('au-immigration')!;
    const wf = au.schema.workflows.find((w: any) => w.id === 'wf_visa_matter');
    expect(wf).toMatchObject({
      entityType: 'case',
      stageAttribute: 'matter.stage',
      clientAttribute: 'matter.clientId',
    });
    const gated = wf.steps
      .filter((s: any) => s.paymentGate === true)
      .map((s: any) => s.id)
      .sort();
    expect(gated).toEqual(['apf', 'lodgement_fee', 'signup_payment']);
  });

  it('the loader stores which AU visa-matter steps are at or after submission (VacService reads it)', async () => {
    const { repo } = await loadShippedPacks();
    const wf = repo.rows
      .get('au-immigration')!
      .schema.workflows.find((w: any) => w.id === 'wf_visa_matter');
    const after = wf.steps
      .filter((s: any) => s.atOrAfterSubmission === true)
      .map((s: any) => s.id);
    expect(after).toEqual(['lodged', 'decision', 'art_review', 'closed']);
  });

  it('refuses a PATCH moving a matter off signup_payment with an inbound charge outstanding: 409 MER-RES-0006', async () => {
    const { repo } = await loadShippedPacks();
    const au = repo.rows.get('au-immigration')!;
    const row = {
      id: 'rec-1',
      tenantId: T,
      type: EntityType.CASE,
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      verticalAttributes: { matter: { stage: 'signup_payment', clientId: 'person-1' } },
      metadata: {},
    };
    const { service, save } = crmFor(au, row, [
      charge({ tenantId: T, entityId: 'rec-1' }),
    ]);

    let err: unknown;
    try {
      await service.updateEntity(
        'rec-1',
        T,
        STAFF,
        { verticalAttributes: { matter: { stage: 'portal_access' } } } as any,
        'immigration',
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    const body = (err as HttpException).getResponse() as any;
    expect(body.code).toBe(MeruErrorCode.PAYMENT_GATE_BLOCKED);
    expect(body.code).toBe('MER-RES-0006');
    expect(body.details).toMatchObject({
      gate: 'payment',
      path: 'patch',
      fromStage: 'signup_payment',
      toStage: 'portal_access',
      reason: 'charges_outstanding',
    });
    expect(body.details.blocking).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  });

  it('GRC on its shipped pack: a stage-like PATCH reads no payments and saves as before', async () => {
    const { repo } = await loadShippedPacks();
    const grc = repo.rows.get('ae-grc')!;
    expect(grc).toBeDefined();
    const row = {
      id: 'ob-1',
      tenantId: 't-grc',
      type: EntityType.OBLIGATION,
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      verticalAttributes: { stage: 'identified', matter: { stage: 'signup_payment' } },
      metadata: {},
    };
    const { service, save, paymentRepo } = crmFor(grc, row, [
      charge({ tenantId: 't-grc', entityId: 'ob-1' }),
    ]);
    await service.updateEntity(
      'ob-1',
      't-grc',
      STAFF,
      { verticalAttributes: { stage: 'remediated', matter: { stage: 'portal_access' } } } as any,
      'grc',
    );
    expect(paymentRepo.find).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  /*
   * Simulation finding 1: "opening a matter starts no workflow, so the
   * frontend PATCHes the stage directly". The PATCH path never reads
   * `workflow_instances`: these records carry no instance, and the CrmService
   * here is built with no workflow dependency at all.
   */
  describe('a matter with NO workflow instance', () => {
    async function patchOff(row: Record<string, any>, rows: any[]) {
      const { repo } = await loadShippedPacks();
      const au = repo.rows.get('au-immigration')!;
      const { service, save, paymentRepo } = crmFor(au, row, rows);
      let err: unknown;
      try {
        await service.updateEntity(
          row.id,
          T,
          STAFF,
          { verticalAttributes: { matter: { stage: 'portal_access' } } } as any,
          'immigration',
        );
      } catch (e) {
        err = e;
      }
      return { err, save, paymentRepo };
    }
    const base = (matter: Record<string, unknown>) => ({
      id: 'rec-2',
      tenantId: T,
      type: EntityType.CASE,
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      workflowInstanceId: null,
      verticalAttributes: { matter },
      metadata: {},
    });

    it('still runs the gate: an outstanding inbound charge blocks with 409', async () => {
      const { err, save } = await patchOff(
        base({ stage: 'signup_payment', clientId: 'person-1' }),
        [charge({ tenantId: T, entityId: 'rec-2' })],
      );
      expect(err).toBeInstanceOf(ConflictException);
      expect(((err as HttpException).getResponse() as any).details.reason).toBe(
        'charges_outstanding',
      );
      expect(save).not.toHaveBeenCalled();
    });

    // ADR 0036 D3 (accepted 2026-12-17) REPLACES 0030 D2's "never raised =
    // nothing owed": a flagged step cannot be left until its charge is raised.
    it('ADR 0036 D3: no charge ever raised and the client linked = refused charge_not_raised', async () => {
      const { err, save, paymentRepo } = await patchOff(
        base({ stage: 'signup_payment', clientId: 'person-1' }),
        [],
      );
      expect(err).toBeInstanceOf(ConflictException);
      expect(((err as HttpException).getResponse() as any).details).toMatchObject({
        reason: 'charge_not_raised',
        passedStage: null,
        expected: [{ source: 'plan', key: 'staged_482', label: 'On engagement' }],
      });
      expect(paymentRepo.find).toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it('ADR 0036 D3: the step\'s charge raised and paid, the move saves', async () => {
      const { err, save } = await patchOff(
        base({ stage: 'signup_payment', clientId: 'person-1' }),
        [charge({ tenantId: T, entityId: 'rec-2', atStep: 'signup_payment', status: 'paid' })],
      );
      expect(err).toBeUndefined();
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('ADR 0030 D2: no charge raised and NO client linked = unknown, refused as client_not_linked', async () => {
      const { err, save } = await patchOff(base({ stage: 'signup_payment' }), []);
      expect(err).toBeInstanceOf(ConflictException);
      expect(((err as HttpException).getResponse() as any).details.reason).toBe(
        'client_not_linked',
      );
      expect(save).not.toHaveBeenCalled();
    });
  });
});
