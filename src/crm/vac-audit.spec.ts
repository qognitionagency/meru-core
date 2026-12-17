import { VacService } from './vac.service';
import { fakePacks, sameRepoTransactions } from './vac-fakes.forspec';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { UserStatus } from '../iam/entities/user.entity';
import type { Actor } from '../common/access';

const ACCEPTED_SHA = 'b'.repeat(64);

/**
 * ADR 0026 §9 — every one of the five VAC routes writes exactly one audit
 * entry that STATES THE CHANGE, with `beforeState`/`afterState` scoped to the
 * field that changed (never the full `verticalAttributes` blob), and a
 * 422-refused `card-authority`/`revoke` write produces ZERO audit entries
 * (covered in `vac-card-authority.spec.ts`).
 *
 * Since Owen's FIX (2026-12-17) each route also writes one `<event>.requested`
 * row BEFORE the change (request-then-applied, IAM's pattern). That row names
 * the target in `context.requested` and carries no `beforeState`/
 * `afterState`, so it never reads as a changed field; it is split out below.
 */
describe('VacService — every route audits exactly once, narrowly scoped (ADR 0026 §9)', () => {
  const T = 'tenant-1';
  const CASE_ID = 'case-1';
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };
  const clientA: Actor = {
    id: 'client-a',
    roles: [PlatformRole.CLIENT],
    email: 'a@example.test',
  };

  const WORKFLOWS = [
    {
      id: 'wf',
      entityType: 'case',
      stageAttribute: 'matter.stage',
      steps: [{ id: 'drafting' }, { id: 'lodged', atOrAfterSubmission: true }],
    },
  ];

  function build(seedAttrs: Record<string, unknown> = {}) {
    const entity: any = {
      id: CASE_ID,
      tenantId: T,
      type: 'case',
      assignedTo: 'staff-1',
      subjectEmail: 'a@example.test',
      verticalAttributes: {
        // Untouched sibling data — must never appear as `beforeState`/
        // `afterState` on any of these five calls.
        unrelatedField: 'must-not-be-in-audit-state',
        ...seedAttrs,
      },
    };

    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        where.id === CASE_ID && where.tenantId === T ? entity : null,
      ),
      save: jest.fn(async (e: any) => e),
    };

    const access = new CrmAccessService();
    const documentAccess = new DocumentAccessService({} as any, {} as any, {} as any);
    const tasks = { createTask: jest.fn(async () => ({ id: 'task-1' })) };
    const audit = { logUpdate: jest.fn(async () => undefined), logEvent: jest.fn(async () => undefined) };
    const documentRepo = { findOne: jest.fn(async () => null) };
    // `recordCardAuthority` resolves `authorisedUserId` to an ACTIVE user in
    // this tenant; the mock honours all three `where` keys.
    const seededUsers = [{ id: 'staff-1', tenantId: T, status: UserStatus.ACTIVE }];
    const users = {
      find: jest.fn(async () => []),
      findOne: jest.fn(async ({ where }: any) =>
        seededUsers.find(
          (u) =>
            u.id === where.id &&
            u.tenantId === where.tenantId &&
            u.status === where.status,
        ) ?? null,
      ),
    };
    // `VacService` takes `CardDataGuardService` (ADR 0026 §4/§15), not the
    // pack service — same mock shape as the sibling VAC specs.
    const cardDataGuard = {
      resolve: jest.fn(async () => ({ mode: 'off' as const, redactExtraction: false })),
    };

    Object.assign(entityRepo, sameRepoTransactions(entityRepo));
    const service = new VacService(
      entityRepo as any,
      documentRepo as any,
      users as any,
      access,
      documentAccess,
      tasks as any,
      audit as any,
      cardDataGuard as any,
      fakePacks(WORKFLOWS) as any,
    );

    return { service, entity, audit };
  }

  /**
   * Split the `logEvent` calls into request rows and the rest. Asserts every
   * request row states no change and that there is exactly one per call.
   */
  function outcomeEvents(audit: { logEvent: jest.Mock }) {
    const calls = audit.logEvent.mock.calls.map((c) => c[0]);
    const requests = calls.filter((e) => String(e.context?.event).endsWith('.requested'));
    expect(requests).toHaveLength(1);
    for (const r of requests) {
      expect(r.beforeState).toBeUndefined();
      expect(r.afterState).toBeUndefined();
    }
    return calls.filter((e) => !String(e.context?.event).endsWith('.requested'));
  }

  /** Every call in this file's `beforeState`/`afterState` must never carry this. */
  function assertNeverCarriesUnrelatedField(audit: { logUpdate: jest.Mock; logEvent: jest.Mock }) {
    for (const call of [...audit.logUpdate.mock.calls, ...audit.logEvent.mock.calls]) {
      const asJson = JSON.stringify(call);
      expect(asJson).not.toContain('must-not-be-in-audit-state');
    }
  }

  it('self-report writes exactly one audit entry, scoped to vacStatus/vacEvidenceSubmission', async () => {
    const { service, audit } = build();

    await service.selfReport(T, CASE_ID, clientA, { note: 'paid' });

    expect(audit.logUpdate).toHaveBeenCalledTimes(1);
    expect(outcomeEvents(audit)).toHaveLength(0);
    const [, , , , before, after] = audit.logUpdate.mock.calls[0];
    expect(Object.keys(before).sort()).toEqual(['vacEvidenceSubmission', 'vacStatus']);
    expect(Object.keys(after).sort()).toEqual(['vacEvidenceSubmission', 'vacStatus']);
    assertNeverCarriesUnrelatedField(audit);
  });

  it('verify writes exactly one audit entry, scoped to vacStatus/vacVerification', async () => {
    const { service, audit } = build();

    await service.verify(T, CASE_ID, staff, {
      evidenceKind: 'lodgement_confirmation_trn',
      trn: 'TRN-1',
    });

    expect(audit.logUpdate).toHaveBeenCalledTimes(1);
    expect(outcomeEvents(audit)).toHaveLength(0);
    const [, , , , before, after] = audit.logUpdate.mock.calls[0];
    expect(Object.keys(before).sort()).toEqual(['vacStatus', 'vacVerification']);
    expect(Object.keys(after).sort()).toEqual(['vacStatus', 'vacVerification']);
    assertNeverCarriesUnrelatedField(audit);
  });

  it('dismissAlert writes exactly one audit entry, scoped to vacAlertDismissals', async () => {
    const { service, audit } = build();

    await service.dismissAlert(T, CASE_ID, staff, {
      reason: 'Reviewed the file — payment confirmed outside the portal',
    });

    const outcomes = outcomeEvents(audit);
    expect(outcomes).toHaveLength(1);
    expect(audit.logUpdate).not.toHaveBeenCalled();
    const [{ beforeState, afterState }] = outcomes;
    expect(Object.keys(beforeState)).toEqual(['vacAlertDismissals']);
    expect(Object.keys(afterState)).toEqual(['vacAlertDismissals']);
    assertNeverCarriesUnrelatedField(audit);
  });

  it('dismissAlert audits WARNING when the case is still at or beyond lodgement', async () => {
    // Stage read through the pack's binding (matter.stage), and the step is
    // flagged atOrAfterSubmission — no stage name lives in core.
    const { service, audit } = build({ matter: { stage: 'lodged' }, vacStatus: 'evidence_pending' });

    await service.dismissAlert(T, CASE_ID, staff, {
      reason: 'Reviewed the file — payment confirmed outside the portal',
    });

    const [{ severity }] = outcomeEvents(audit);
    expect(severity).toBe('warning');
  });

  it('dismissAlert audits INFO when the case is not at or beyond lodgement', async () => {
    const { service, audit } = build({ matter: { stage: 'drafting' } });

    await service.dismissAlert(T, CASE_ID, staff, {
      reason: 'Reviewed the file — payment confirmed outside the portal',
    });

    const [{ severity }] = outcomeEvents(audit);
    expect(severity).toBe('info');
  });

  it('recordCardAuthority writes exactly one audit entry, scoped to vacCardAuthority', async () => {
    const { service, audit } = build({
      acceptances: [{ subject: 'vac_card_authority', documentSha256: ACCEPTED_SHA }],
    });

    await service.recordCardAuthority(
      T,
      CASE_ID,
      staff,
      {
        brand: 'visa',
        last4: '1234',
        maxAmountMinor: 100,
        currency: 'AUD',
        purpose: 'Subclass 482 application charge',
        authorisedUserId: 'staff-1',
        acceptanceSha256: ACCEPTED_SHA,
      } as any,
      'immigration',
    );

    expect(audit.logUpdate).toHaveBeenCalledTimes(1);
    const [, , , , before, after] = audit.logUpdate.mock.calls[0];
    expect(Object.keys(before)).toEqual(['vacCardAuthority']);
    expect(Object.keys(after)).toEqual(['vacCardAuthority']);
    assertNeverCarriesUnrelatedField(audit);
  });

  it('revokeCardAuthority writes exactly one audit entry, scoped to vacCardAuthority', async () => {
    const { service, audit } = build({
      vacCardAuthority: {
        brand: 'visa',
        last4: '1234',
        revokedAt: null,
        revokedBy: null,
        revocationReason: null,
      },
    });

    await service.revokeCardAuthority(
      T,
      CASE_ID,
      staff,
      { reason: 'Client requested cancellation of the card authority' },
      'immigration',
    );

    expect(audit.logUpdate).toHaveBeenCalledTimes(1);
    const [, , , , before, after] = audit.logUpdate.mock.calls[0];
    expect(Object.keys(before)).toEqual(['vacCardAuthority']);
    expect(Object.keys(after)).toEqual(['vacCardAuthority']);
    assertNeverCarriesUnrelatedField(audit);
  });
});
