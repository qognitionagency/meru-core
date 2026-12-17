import * as fs from 'fs';
import * as path from 'path';
import { ServiceUnavailableException } from '@nestjs/common';
import { VacService } from './vac.service';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { UserStatus } from '../iam/entities/user.entity';
import type { Actor } from '../common/access';
import { deferred, lockingEntityRepo } from './vac-fakes.forspec';

/**
 * Owen's FIX on the VAC routes (ADR 0026), items 5a–5d and 5f:
 *
 * a. each write re-reads the record under a pessimistic write lock inside a
 *    transaction, so a client self-report cannot erase a staff verification
 *    by saving a stale copy of `verticalAttributes`;
 * b. the stage, and which stages count as "at or after submission", come from
 *    the pack, not from vocabulary in core;
 * c. request → change → applied/not_applied auditing, IAM's pattern: a write
 *    whose request row cannot be written does not happen;
 * d. a caller-supplied card-authority expiry cannot exceed what the authority
 *    text promises (earlier of lodgement or 30 days from capture);
 * f. the self-report task is opened after the save, never for a write that
 *    did not land.
 */
describe('VacService — write integrity (Owen FIX, ADR 0026)', () => {
  const T = 'tenant-1';
  const CASE = 'case-1';
  const ACCEPTED_SHA = 'c'.repeat(64);
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };
  const client: Actor = {
    id: 'client-a',
    roles: [PlatformRole.CLIENT],
    email: 'a@example.test',
  };

  /** The binding the AU pack declares (ADR 0030 D1), plus the submission flags. */
  const WORKFLOWS = [
    {
      id: 'wf_visa_matter',
      entityType: 'case',
      stageAttribute: 'matter.stage',
      clientAttribute: 'matter.clientId',
      steps: [
        { id: 'drafting' },
        { id: 'lodged', atOrAfterSubmission: true },
        { id: 'decision', atOrAfterSubmission: true },
      ],
    },
  ];

  function build(
    attrs: Record<string, unknown> = {},
    opts: { workflows?: unknown[] | null; guard?: () => Promise<unknown> } = {},
  ) {
    const repo = lockingEntityRepo({
      id: CASE,
      tenantId: T,
      type: 'case',
      assignedTo: 'staff-1',
      subjectEmail: 'a@example.test',
      verticalAttributes: { matter: { stage: 'drafting' }, ...attrs },
    });
    const tasks = { createTask: jest.fn(async () => ({ id: 'task-1' })) };
    const audit = {
      logUpdate: jest.fn(async () => ({})),
      logEvent: jest.fn(async () => ({})),
    };
    const users = {
      find: jest.fn(async () => []),
      findOne: jest.fn(async ({ where }: any) =>
        where.id === 'staff-1' && where.tenantId === T && where.status === UserStatus.ACTIVE
          ? { id: 'staff-1' }
          : null,
      ),
    };
    const cardDataGuard = {
      resolve: jest.fn(
        opts.guard ?? (async () => ({ mode: 'off' as const, redactExtraction: false })),
      ),
    };
    const workflows = opts.workflows === undefined ? WORKFLOWS : opts.workflows;
    const packs = {
      section: jest.fn(async (_v: unknown, key: string) =>
        key === 'workflows' ? workflows : null,
      ),
    };
    const service = new VacService(
      repo as any,
      { findOne: jest.fn(async () => null) } as any,
      users as any,
      new CrmAccessService(),
      new DocumentAccessService({} as any, {} as any, {} as any),
      tasks as any,
      audit as any,
      cardDataGuard as any,
      packs as any,
    );
    return { service, repo, tasks, audit, cardDataGuard };
  }

  const stored = (repo: ReturnType<typeof lockingEntityRepo>) =>
    repo.rows.get(CASE)!.verticalAttributes;

  /** Every audit row written, in order, as `{ fn, event, ... }`. */
  function auditRows(audit: { logUpdate: jest.Mock; logEvent: jest.Mock }) {
    const rows: Array<{ order: number; event: string; arg: any }> = [];
    audit.logEvent.mock.calls.forEach((c, i) =>
      rows.push({ order: audit.logEvent.mock.invocationCallOrder[i], event: c[0].context?.event, arg: c[0] }),
    );
    audit.logUpdate.mock.calls.forEach((c, i) =>
      rows.push({ order: audit.logUpdate.mock.invocationCallOrder[i], event: c[6]?.event, arg: c }),
    );
    return rows.sort((a, b) => a.order - b.order);
  }

  const card = (over: Record<string, unknown> = {}) =>
    ({
      brand: 'visa',
      last4: '1111',
      maxAmountMinor: 19000,
      currency: 'AUD',
      purpose: 'Subclass 500 application charge',
      authorisedUserId: 'staff-1',
      acceptanceSha256: ACCEPTED_SHA,
      ...over,
    }) as any;

  // ── a. lost update ──────────────────────────────────────────────────────

  describe('a. no lost update', () => {
    it('a client self-report racing a staff verification cannot erase it', async () => {
      // Hold the self-report after its first read, let the verification land,
      // then let the self-report finish. Before the fix it saved its stale
      // copy of verticalAttributes and wiped vacVerification.
      const hold = deferred();
      let first = true;
      const { service, repo } = build({}, {
        guard: async () => {
          if (first) {
            first = false;
            await hold.promise;
          }
          return { mode: 'warn', redactExtraction: false };
        },
      });

      const report = service.selfReport(T, CASE, client, { note: 'paid it' }, 'immigration');
      await new Promise((r) => setImmediate(r));
      await service.verify(
        T,
        CASE,
        staff,
        { evidenceKind: 'lodgement_confirmation_trn', trn: 'TRN-9' } as any,
        'immigration',
      );
      hold.resolve();
      await report;

      const attrs = stored(repo);
      expect(attrs.vacStatus).toBe('verified');
      expect(attrs.vacVerification).toMatchObject({ verifiedBy: 'staff-1', trn: 'TRN-9' });
      expect(attrs.vacEvidenceSubmission).toMatchObject({ submittedBy: 'client-a' });
    });

    it('every VAC write re-reads the record under pessimistic_write, scoped { id, tenantId }', async () => {
      const { service, repo } = build({
        acceptances: [{ subject: 'vac_card_authority', documentSha256: ACCEPTED_SHA }],
      });
      await service.selfReport(T, CASE, client, {}, 'immigration');
      await service.verify(T, CASE, staff, { evidenceKind: 'x', trn: 'TRN-1' } as any, 'immigration');
      await service.dismissAlert(T, CASE, staff, { reason: 'x'.repeat(25) }, 'immigration');
      await service.recordCardAuthority(T, CASE, staff, card(), 'immigration');
      await service.revokeCardAuthority(T, CASE, staff, { reason: 'client withdrew it' }, 'immigration');

      expect(repo.lockedReads).toEqual(
        Array(5).fill({ id: CASE, tenantId: T, mode: 'pessimistic_write' }),
      );
      // Nothing saved outside a transaction.
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('dismissals appended concurrently are both kept', async () => {
      const { service, repo } = build();
      await Promise.all([
        service.dismissAlert(T, CASE, staff, { reason: 'first reviewer note, long enough' }, 'immigration'),
        service.dismissAlert(T, CASE, staff, { reason: 'second reviewer note, long enough' }, 'immigration'),
      ]);
      expect(stored(repo).vacAlertDismissals).toHaveLength(2);
    });
  });

  // ── b. stage from the pack ──────────────────────────────────────────────

  describe('b. stage vocabulary comes from the pack', () => {
    const dismiss = (s: VacService) =>
      s.dismissAlert(T, CASE, staff, { reason: 'Reviewed — paid outside the portal' }, 'immigration');
    const appliedDismissal = (audit: any) =>
      auditRows(audit).find((r) => r.event === 'vac.alert.dismissed')!.arg;

    it('WARNING when the pack-bound stage is a step flagged at-or-after submission', async () => {
      const { service, audit } = build({ matter: { stage: 'lodged' } });
      await dismiss(service);
      const row = appliedDismissal(audit);
      expect(row.severity).toBe('warning');
      expect(row.context).toMatchObject({ stage: 'lodged', stageKnown: true });
    });

    it('INFO when the pack-bound stage is before submission', async () => {
      const { service, audit } = build({ matter: { stage: 'drafting' } });
      await dismiss(service);
      expect(appliedDismissal(audit).severity).toBe('info');
    });

    it('ignores a top-level `stage` the pack does not bind', async () => {
      const { service, audit } = build({ stage: 'submitted', matter: { stage: 'drafting' } });
      await dismiss(service);
      expect(appliedDismissal(audit).severity).toBe('info');
    });

    it('unknown stage (no binding in the pack) is recorded as unknown, at WARNING, never as clear', async () => {
      const { service, audit } = build({ stage: 'submitted' }, { workflows: null });
      await dismiss(service);
      const row = appliedDismissal(audit);
      expect(row.severity).toBe('warning');
      expect(row.context).toMatchObject({ stage: null, stageKnown: false });
    });

    // Kyle, ADR 0030 D1a change 1: a stage value that names no step in a
    // stage-binding workflow is UNKNOWN — a typo or legacy value must not be
    // read as "before submission" and logged at INFO.
    it('a stage that names no step is unknown: WARNING, stageKnown false', async () => {
      const { service, audit } = build({ matter: { stage: 'not_a_step' } });
      await dismiss(service);
      const row = appliedDismissal(audit);
      expect(row.severity).toBe('warning');
      expect(row.context).toMatchObject({ stage: 'not_a_step', stageKnown: false });
    });

    it('a step id from a workflow that binds no stage is unknown too', async () => {
      const { service, audit } = build({ matter: { stage: 'subclass_only_step' } }, {
        workflows: [
          ...WORKFLOWS,
          { id: 'wf_other', entityType: 'case', steps: [{ id: 'subclass_only_step' }] },
        ],
      });
      await dismiss(service);
      expect(appliedDismissal(audit).severity).toBe('warning');
      expect(appliedDismissal(audit).context).toMatchObject({ stageKnown: false });
    });

    it('core names no stage of any vertical', () => {
      const src = fs.readFileSync(path.join(__dirname, 'vac.service.ts'), 'utf-8');
      for (const word of ["'submitted'", "'additional_info'", "'granted'", "'refused'", "'lodged'"]) {
        expect(src).not.toContain(word);
      }
    });
  });

  // ── c. request → applied ────────────────────────────────────────────────

  describe('c. request-then-applied auditing', () => {
    it('writes a request row before the save and the applied row after it', async () => {
      const { service, audit, repo } = build();
      const saveSpy = jest.spyOn(repo.manager, 'transaction');
      await service.verify(T, CASE, staff, { evidenceKind: 'x', trn: 'TRN-1' } as any, 'immigration');

      const rows = auditRows(audit);
      expect(rows.map((r) => r.event)).toEqual(['vac.status.verify.requested', 'vac.status.verified']);
      expect(rows[0].order).toBeLessThan(saveSpy.mock.invocationCallOrder[0]);
      // The request row states a target, never a changed field.
      expect(rows[0].arg.beforeState).toBeUndefined();
      expect(rows[0].arg.afterState).toBeUndefined();
      expect(rows[0].arg.context.changeId).toBe(rows[1].arg[6].changeId);
    });

    it('a request row that cannot be written refuses the change: 503, nothing saved', async () => {
      const { service, audit, repo } = build();
      audit.logEvent.mockRejectedValueOnce(new Error('audit down'));
      await expect(
        service.verify(T, CASE, staff, { evidenceKind: 'x', trn: 'TRN-1' } as any, 'immigration'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(repo.saves).toHaveLength(0);
      expect(stored(repo).vacStatus).toBeUndefined();
    });

    it('a save that fails leaves a not_applied row and no applied row', async () => {
      const { service, audit, repo } = build();
      repo.failNextSave(new Error('db write failed'));
      await expect(
        service.verify(T, CASE, staff, { evidenceKind: 'x', trn: 'TRN-1' } as any, 'immigration'),
      ).rejects.toThrow('db write failed');
      expect(auditRows(audit).map((r) => r.event)).toEqual([
        'vac.status.verify.requested',
        'vac.status.verify.not_applied',
      ]);
    });
  });

  // ── d. expiry cap ───────────────────────────────────────────────────────

  describe('d. card-authority expiry is capped to what the authority promises', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const accepted = { acceptances: [{ subject: 'vac_card_authority', documentSha256: ACCEPTED_SHA }] };

    it('caps a requested expiry beyond 30 days from capture', async () => {
      const { service, repo } = build(accepted);
      const before = Date.now();
      await service.recordCardAuthority(
        T, CASE, staff, card({ expiresAt: new Date(before + 90 * DAY).toISOString() }), 'immigration',
      );
      const exp = Date.parse(stored(repo).vacCardAuthority.expiresAt);
      expect(exp).toBeLessThanOrEqual(Date.now() + 30 * DAY);
      expect(exp).toBeGreaterThanOrEqual(before + 30 * DAY - 5000);
    });

    it('caps a requested expiry beyond the recorded lodgement date', async () => {
      const lodgedAt = new Date(Date.now() + 5 * DAY).toISOString();
      const { service, repo } = build({ ...accepted, matter: { stage: 'drafting', lodgedAt } });
      await service.recordCardAuthority(
        T, CASE, staff, card({ expiresAt: new Date(Date.now() + 20 * DAY).toISOString() }), 'immigration',
      );
      expect(stored(repo).vacCardAuthority.expiresAt).toBe(lodgedAt);
    });

    it('keeps a requested expiry that is earlier than the cap', async () => {
      const wanted = new Date(Date.now() + 3 * DAY).toISOString();
      const { service, repo } = build(accepted);
      await service.recordCardAuthority(T, CASE, staff, card({ expiresAt: wanted }), 'immigration');
      expect(stored(repo).vacCardAuthority.expiresAt).toBe(wanted);
    });
  });

  // ── f. task after save ──────────────────────────────────────────────────

  describe('f. the self-report task follows the save', () => {
    it('opens the task only after the record is saved', async () => {
      const { service, tasks, repo } = build();
      const tx = jest.spyOn(repo.manager, 'transaction');
      await service.selfReport(T, CASE, client, { note: 'paid' }, 'immigration');
      expect(tasks.createTask).toHaveBeenCalledTimes(1);
      expect(tasks.createTask.mock.invocationCallOrder[0]).toBeGreaterThan(
        tx.mock.invocationCallOrder[0],
      );
      expect(repo.saves).toHaveLength(1);
    });

    it('opens no task when the save fails', async () => {
      const { service, tasks, repo } = build();
      repo.failNextSave(new Error('db write failed'));
      await expect(
        service.selfReport(T, CASE, client, { note: 'paid' }, 'immigration'),
      ).rejects.toThrow('db write failed');
      expect(tasks.createTask).not.toHaveBeenCalled();
    });
  });
});
