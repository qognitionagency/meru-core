import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExecutionContext } from '@nestjs/common';
import { ROLES_KEY } from '../iam/decorators/roles.decorator';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { CrmController } from './crm.controller';
import { VacService } from './vac.service';
import { fakePacks, sameRepoTransactions } from './vac-fakes.forspec';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import type { Actor } from '../common/access';

/**
 * ADR 0026 §2 D1 — `POST /crm/entities/:id/vac/self-report` is
 * `@Roles(PlatformRole.CLIENT)` at the controller (a `firm_admin`/`staff`
 * token 403s before `VacService.selfReport` is ever reached), and
 * `CrmAccessService.assert(entity, actor, 'read')` is the second, different
 * layer: it narrows a CLIENT token to their own record. Two layers, two jobs
 * — see `VacService`'s own header comment.
 */
describe('POST /crm/entities/:id/vac/self-report — ADR 0026 D1', () => {
  const T = 'tenant-1';
  const OWNED_CASE = 'case-owned';
  const FOREIGN_CASE = 'case-foreign';
  const OTHER_CASE = 'case-other';

  const clientA: Actor = {
    id: 'client-a',
    roles: [PlatformRole.CLIENT],
    email: 'a@example.test',
  };
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };

  describe('the @Roles guard', () => {
    it('is declared CLIENT-only on the controller handler', () => {
      const roles = Reflect.getMetadata(
        ROLES_KEY,
        CrmController.prototype.selfReportVac,
      );
      expect(roles).toEqual([PlatformRole.CLIENT]);
    });

    function context(user: Record<string, unknown>): ExecutionContext {
      return {
        switchToHttp: () => ({ getRequest: () => ({ user }) }),
        getHandler: () => CrmController.prototype.selfReportVac,
        getClass: () => CrmController,
      } as unknown as ExecutionContext;
    }

    it('403s a staff token before the handler runs', async () => {
      const guard = new PolicyGuard(
        new Reflector(),
        {} as any, // verticalPolicyService — never reached, role check fails first
        {} as any, // dataSource
      );

      await expect(
        guard.canActivate(
          context({ id: 'staff-1', roles: [PlatformRole.STAFF] }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('403s a firm_admin token before the handler runs', async () => {
      const guard = new PolicyGuard(new Reflector(), {} as any, {} as any);

      await expect(
        guard.canActivate(
          context({ id: 'fa-1', roles: [PlatformRole.FIRM_ADMIN] }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lets a client token past the role gate', async () => {
      const guard = new PolicyGuard(
        new Reflector(),
        { getPolicy: async () => ({ rules: {} }) } as any,
        {} as any,
      );

      await expect(
        guard.canActivate(
          context({
            id: 'client-a',
            roles: [PlatformRole.CLIENT],
            tenant: { vertical: 'immigration' },
          }),
        ),
      ).resolves.toBe(true);
    });
  });

  function build() {
    const assignments: Record<string, string[]> = {};
    const subjects: Record<string, string[]> = {
      'a@example.test': [OWNED_CASE],
    };

    function ownedEntityQueryBuilder() {
      const params: Record<string, any> = {};
      const bind = (_sql: string, p: Record<string, any> = {}) => {
        Object.assign(params, p);
        return qb;
      };
      const qb: any = {
        select: () => qb,
        where: bind,
        andWhere: bind,
        getRawMany: async () => {
          const ids = new Set<string>(assignments[params.userId ?? params.crmActorId] ?? []);
          const email = params.email ?? params.crmActorEmail;
          if (email) for (const id of subjects[email] ?? []) ids.add(id);
          return [...ids].map((id) => ({ id }));
        },
      };
      return qb;
    }

    const entities: Record<string, any> = {
      [OWNED_CASE]: {
        id: OWNED_CASE,
        tenantId: T,
        type: 'case',
        recordNumber: 'CS-000001',
        assignedTo: null,
        subjectEmail: 'a@example.test',
        verticalAttributes: {},
      },
      [FOREIGN_CASE]: {
        id: FOREIGN_CASE,
        tenantId: T,
        type: 'case',
        recordNumber: 'CS-000002',
        assignedTo: null,
        subjectEmail: 'someone-else@example.test',
        verticalAttributes: {},
      },
      [OTHER_CASE]: {
        id: OTHER_CASE,
        tenantId: T,
        type: 'case',
        recordNumber: 'CS-000003',
        assignedTo: null,
        subjectEmail: 'a@example.test',
        verticalAttributes: {},
      },
    };

    const entityRepo = {
      createQueryBuilder: jest.fn(() => ownedEntityQueryBuilder()),
      findOne: jest.fn(async ({ where }: any) => {
        const e = entities[where.id];
        return e && where.tenantId === T ? { ...e } : null;
      }),
      save: jest.fn(async (e: any) => e),
    };

    const documents: Record<string, any> = {
      'doc-owned-linked': {
        id: 'doc-owned-linked',
        tenantId: T,
        uploadedById: 'client-a',
        linkedEntityId: OWNED_CASE,
        rbac: {},
      },
      'doc-wrong-case': {
        id: 'doc-wrong-case',
        tenantId: T,
        uploadedById: 'client-a',
        // Uploaded by the client but linked to a DIFFERENT case of theirs —
        // D1a's third check.
        linkedEntityId: OTHER_CASE,
        rbac: {},
      },
      'doc-not-readable': {
        id: 'doc-not-readable',
        tenantId: T,
        uploadedById: 'staff-1',
        // Neither uploaded by client-a nor linked to a case client-a owns —
        // genuinely unreadable by them, unlike `doc-wrong-case` below (which
        // IS readable, just linked to the wrong case).
        linkedEntityId: FOREIGN_CASE,
        rbac: {},
      },
    };

    const documentRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const d = documents[where.id];
        return d && where.tenantId === T ? { ...d } : null;
      }),
    };

    const users = {
      find: jest.fn(async () => []),
    };

    const access = new CrmAccessService();
    const documentAccess = new DocumentAccessService(
      entityRepo as any,
      {} as any,
      {} as any,
    );
    const tasks = { createTask: jest.fn(async () => ({ id: 'task-1' })) };
    const audit = { logUpdate: jest.fn(async () => undefined), logEvent: jest.fn(async () => undefined) };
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
      fakePacks() as any,
    );

    return { service, entityRepo, documentRepo, tasks, audit };
  }

  it('refuses a client self-reporting on another client\'s matter — 404 not 403', async () => {
    const { service, entityRepo } = build();

    await expect(
      service.selfReport(T, FOREIGN_CASE, clientA, {}, 'immigration'),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Refused at the ownership check — nothing about the record's evidence or
    // task path is reached.
    expect(entityRepo.save).not.toHaveBeenCalled();
  });

  it('allows a client to self-report on their own matter', async () => {
    const { service } = build();

    const result = await service.selfReport(
      T,
      OWNED_CASE,
      clientA,
      { note: 'paid by bank transfer' },
      'immigration',
    );

    expect(result.vacStatus).toBe('evidence_pending');
    expect(result.vacEvidenceSubmission.submittedBy).toBe('client-a');
    expect(result.vacEvidenceSubmission.note).toBe('paid by bank transfer');
  });

  it('never downgrades an already-verified record — but still records the submission and still opens the task', async () => {
    // MARS decision, pinned here: an already-verified record is never flipped
    // back to `evidence_pending` by a client, but the submission itself
    // (a second receipt, say) is still worth recording, and staff are still
    // told about it — only the `vacStatus` write is skipped.
    const { service, entityRepo, tasks, audit } = build();
    entityRepo.findOne = jest.fn(async ({ where }: any) =>
      where.id === OWNED_CASE
        ? {
            id: OWNED_CASE,
            tenantId: T,
            type: 'case',
            assignedTo: 'staff-assigned',
            subjectEmail: 'a@example.test',
            verticalAttributes: { vacStatus: 'verified' },
          }
        : null,
    );

    const result = await service.selfReport(
      T,
      OWNED_CASE,
      clientA,
      { note: 'second receipt, just in case' },
      'immigration',
    );

    expect(result.vacStatus).toBe('verified');
    expect(result.vacEvidenceSubmission).toMatchObject({
      submittedBy: 'client-a',
      note: 'second receipt, just in case',
    });
    expect(result.staffNotified).toBe(true);
    expect(tasks.createTask).toHaveBeenCalledWith(
      T,
      expect.objectContaining({ assignedTo: 'staff-assigned', entityId: OWNED_CASE }),
    );
    expect(audit.logUpdate).toHaveBeenCalledWith(
      T,
      'client-a',
      'case',
      OWNED_CASE,
      expect.objectContaining({ vacStatus: 'verified' }),
      expect.objectContaining({ vacStatus: 'verified' }),
      expect.objectContaining({ taskCreated: true }),
    );
  });

  describe('D1a — evidenceDocumentId validation, all three failures answer the same 404', () => {
    it('refuses a document id that does not exist', async () => {
      const { service } = build();
      await expect(
        service.selfReport(
          T,
          OWNED_CASE,
          clientA,
          { evidenceDocumentId: 'doc-does-not-exist' },
          'immigration',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a document the caller cannot read', async () => {
      const { service } = build();
      await expect(
        service.selfReport(
          T,
          OWNED_CASE,
          clientA,
          { evidenceDocumentId: 'doc-not-readable' },
          'immigration',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a document linked to a different case, even one the client also owns', async () => {
      const { service } = build();
      await expect(
        service.selfReport(
          T,
          OWNED_CASE,
          clientA,
          { evidenceDocumentId: 'doc-wrong-case' },
          'immigration',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('accepts a document linked to the same case and readable by the caller', async () => {
      const { service } = build();
      const result = await service.selfReport(
        T,
        OWNED_CASE,
        clientA,
        { evidenceDocumentId: 'doc-owned-linked' },
        'immigration',
      );
      expect(result.vacEvidenceSubmission.evidenceDocumentId).toBe('doc-owned-linked');
    });
  });

  it('a staff actor calling VacService.selfReport directly is not narrowed by ownership (the @Roles guard is what stops them in practice)', async () => {
    // This documents the layering, not a recommendation to call it this way:
    // `hasTenantWideReach` is true for staff, so the SERVICE-level check alone
    // would let them through. Production safety is the controller's
    // `@Roles(PlatformRole.CLIENT)`, asserted above.
    const { service } = build();
    const result = await service.selfReport(T, FOREIGN_CASE, staff, {}, 'immigration');
    expect(result.vacStatus).toBe('evidence_pending');
  });
});
