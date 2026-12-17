import { CrmService } from './crm.service';
import { CrmAccessService } from './crm-access.service';
import { VacService } from './vac.service';
import { EntityStatus } from './entities/universal-entity.entity';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import type { Actor } from '../common/access';
import { deferred, lockingEntityRepo } from './vac-fakes.forspec';

/**
 * Owen's re-gate, item 1 — a generic PATCH racing a VAC write.
 *
 * `CrmService.updateEntity` reads the record, runs its checks (pack reads,
 * relations, the payment gate), then saves. A VAC verification that commits
 * in that window used to be undone by the save: the PATCH wrote back its
 * stale copy of `verticalAttributes`, and no audit row said so.
 *
 * Which keys are route-owned is the pack's declaration (`lockedWhen: true`),
 * not a list in core. One `lockingEntityRepo` backs both services, so the
 * VAC write and the PATCH really do race on the same row.
 */
describe('PATCH /crm/entities/:id cannot write VAC-owned keys back from a stale read', () => {
  const T = 'tenant-1';
  const CASE = 'case-1';
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };

  /** The shape of the shipped immigration pack's `case` declaration. */
  const ENTITY_TYPES = [
    {
      type: 'case',
      label: 'Matter',
      fields: [
        { key: 'notes', label: 'Notes', type: 'text' },
        { key: 'vacStatus', label: 'Government charge status', type: 'readonly', lockedWhen: true },
        { key: 'vacVerification', label: 'Government charge verification', type: 'readonly', lockedWhen: true },
        { key: 'vacEvidenceSubmission', label: 'Client-reported evidence', type: 'readonly', lockedWhen: true },
      ],
    },
  ];

  function build(
    seed: Record<string, unknown>,
    opts: { entityTypes?: unknown[] | null } = {},
  ) {
    const repo = lockingEntityRepo({
      id: CASE,
      tenantId: T,
      type: 'case',
      status: EntityStatus.OPEN,
      assignedTo: 'staff-1',
      subjectEmail: 'a@example.test',
      metadata: {},
      verticalAttributes: seed,
    });

    // Hold the PATCH just after its first (unlocked) read of the record — the
    // read it runs every check against — so a VAC write can land before the
    // PATCH saves. Only the first read is held: the PATCH starts first, so
    // that read is the PATCH's, and the VAC write's own reads pass through.
    const hold = deferred();
    let held = false;
    const plainFindOne = repo.findOne.getMockImplementation()!;
    repo.findOne.mockImplementation(async (args: any) => {
      const row = await plainFindOne(args);
      if (!held) {
        held = true;
        await hold.promise;
      }
      return row;
    });
    const entityTypes = opts.entityTypes === undefined ? ENTITY_TYPES : opts.entityTypes;
    const crmPacks = {
      section: jest.fn(async (_v: unknown, key: string) =>
        key === 'entityTypes' ? entityTypes : null,
      ),
    };

    const crm = new CrmService(
      repo as any,
      {} as any,
      {} as any,
      {} as any,
      { assertCompletable: async () => undefined } as any,
      new CrmAccessService(),
      crmPacks as any,
      new RuleEvaluatorService(),
      {} as any,
      { bindingFor: async () => null, assertOverrideAllowed: () => undefined } as any, { logEvent: async () => ({}) } as any /* audit stub: these specs are not about audit */,
    );

    const vac = new VacService(
      repo as any,
      { findOne: jest.fn(async () => null) } as any,
      { find: jest.fn(async () => []), findOne: jest.fn(async () => null) } as any,
      new CrmAccessService(),
      new DocumentAccessService({} as any, {} as any, {} as any),
      { createTask: jest.fn(async () => ({ id: 'task-1' })) } as any,
      { logUpdate: jest.fn(async () => ({})), logEvent: jest.fn(async () => ({})) } as any,
      { resolve: jest.fn(async () => ({ mode: 'off', redactExtraction: false })) } as any,
      { section: jest.fn(async () => null) } as any,
    );

    return { crm, vac, repo, hold };
  }

  const stored = (repo: ReturnType<typeof lockingEntityRepo>) =>
    repo.rows.get(CASE)!.verticalAttributes;

  async function raceVerifyAgainst(
    patch: Record<string, unknown>,
    seed: Record<string, unknown> = {
      vacStatus: 'evidence_pending',
      vacEvidenceSubmission: { submittedBy: 'client-a' },
    },
    opts: { entityTypes?: unknown[] | null } = {},
  ) {
    const { crm, vac, repo, hold } = build(seed, opts);
    const pending = crm.updateEntity(CASE, T, staff, patch as any, 'immigration');
    await new Promise((r) => setImmediate(r));
    await vac.verify(
      T,
      CASE,
      staff,
      { evidenceKind: 'lodgement_confirmation_trn', trn: 'TRN-9' } as any,
      'immigration',
    );
    hold.resolve();
    await pending;
    return repo;
  }

  it('an ordinary attribute edit racing a verification keeps the verification', async () => {
    const repo = await raceVerifyAgainst({ verticalAttributes: { notes: 'called the client' } });

    const attrs = stored(repo);
    expect(attrs.notes).toBe('called the client');
    expect(attrs.vacStatus).toBe('verified');
    expect(attrs.vacVerification).toMatchObject({ verifiedBy: 'staff-1', trn: 'TRN-9' });
    expect(attrs.vacEvidenceSubmission).toMatchObject({ submittedBy: 'client-a' });
  });

  it('a column-only edit (no verticalAttributes) racing a verification keeps it too', async () => {
    const repo = await raceVerifyAgainst({ status: EntityStatus.IN_PROGRESS });

    expect(repo.rows.get(CASE)!.status).toBe(EntityStatus.IN_PROGRESS);
    expect(stored(repo).vacStatus).toBe('verified');
    expect(stored(repo).vacVerification).toMatchObject({ trn: 'TRN-9' });
  });

  it('a route-owned key the VAC write removed is not resurrected by the PATCH', async () => {
    // A stale `vacVerification` that the newer row no longer carries must not
    // come back: preserving means "as the row now stands", absent included.
    const { crm, repo, hold } = build({
      vacStatus: 'verified',
      vacVerification: { verifiedBy: 'old', trn: 'TRN-OLD' },
    });
    const pending = crm.updateEntity(
      CASE, T, staff, { verticalAttributes: { notes: 'x' } } as any, 'immigration',
    );
    await new Promise((r) => setImmediate(r));
    const row = repo.rows.get(CASE)!;
    row.verticalAttributes = { vacStatus: 'unpaid' };
    hold.resolve();
    await pending;

    expect(stored(repo)).toEqual({ vacStatus: 'unpaid', notes: 'x' });
  });

  it('the save re-reads the row under pessimistic_write, scoped { id, tenantId }', async () => {
    const repo = await raceVerifyAgainst({ verticalAttributes: { notes: 'x' } });
    // One lock from the VAC verify, one from the PATCH's save.
    expect(repo.lockedReads).toEqual([
      { id: CASE, tenantId: T, mode: 'pessimistic_write' },
      { id: CASE, tenantId: T, mode: 'pessimistic_write' },
    ]);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('a type with no route-owned keys (GRC, or no pack) takes no lock and saves as before', async () => {
    const { crm, repo, hold } = build({}, { entityTypes: null });
    hold.resolve();
    await crm.updateEntity(
      CASE, T, staff, { verticalAttributes: { notes: 'x' } } as any, 'grc',
    );
    expect(repo.manager.transaction).not.toHaveBeenCalled();
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(stored(repo).notes).toBe('x');
  });
});
