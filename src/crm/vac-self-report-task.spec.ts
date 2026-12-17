import { VacService } from './vac.service';
import { fakePacks, sameRepoTransactions } from './vac-fakes.forspec';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { UserStatus } from '../iam/entities/user.entity';
import type { Actor } from '../common/access';

/**
 * ADR 0026 §D1a (second pass, per §15's changelog) — the no-assignee
 * fallback and its audit/response contract.
 */
describe('VacService.selfReport — task assignment (ADR 0026 D1a)', () => {
  const T = 'tenant-1';
  const OTHER_TENANT = 'tenant-2';
  const CASE_ID = 'case-1';

  const clientA: Actor = {
    id: 'client-a',
    roles: [PlatformRole.CLIENT],
    email: 'a@example.test',
  };

  function build(opts: {
    assignedTo: string | null;
    users: Array<{ id: string; tenantId: string; status: UserStatus; roles: string[]; createdAt: Date }>;
  }) {
    const entity = {
      id: CASE_ID,
      tenantId: T,
      type: 'case',
      recordNumber: 'CS-000001',
      assignedTo: opts.assignedTo,
      subjectEmail: 'a@example.test',
      verticalAttributes: {},
    };

    const entityRepo = {
      createQueryBuilder: jest.fn(() => ({
        select: () => entityRepo.createQueryBuilder(),
        where: () => entityRepo.createQueryBuilder(),
        andWhere: () => entityRepo.createQueryBuilder(),
        getRawMany: async () => [{ id: CASE_ID }],
      })),
      findOne: jest.fn(async ({ where }: any) =>
        where.id === CASE_ID && where.tenantId === T ? { ...entity } : null,
      ),
      save: jest.fn(async (e: any) => e),
    };

    const documentRepo = { findOne: jest.fn(async () => null) };
    const usersRepo = {
      find: jest.fn(async (query: any) => {
        expect(query.where.tenantId).toBe(T); // never a cross-tenant read
        return opts.users
          .filter((u) => u.tenantId === query.where.tenantId && u.status === query.where.status)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      }),
    };

    const access = new CrmAccessService();
    const documentAccess = new DocumentAccessService(entityRepo as any, {} as any, {} as any);
    const tasks = { createTask: jest.fn(async (_tenantId: string, dto: any) => ({ id: 'task-1', ...dto })) };
    const audit = { logUpdate: jest.fn(async () => undefined), logEvent: jest.fn(async () => undefined) };
    const cardDataGuard = { resolve: jest.fn(async () => ({ mode: 'off' as const, redactExtraction: false })) };

    Object.assign(entityRepo, sameRepoTransactions(entityRepo));
    const service = new VacService(
      entityRepo as any,
      documentRepo as any,
      usersRepo as any,
      access,
      documentAccess,
      tasks as any,
      audit as any,
      cardDataGuard as any,
      fakePacks() as any,
    );

    return { service, tasks, audit, usersRepo };
  }

  it('an assigned case creates the task on the assignee, taskAssignee: case_assignee', async () => {
    const { service, tasks, audit } = build({ assignedTo: 'staff-42', users: [] });

    const result = await service.selfReport(T, CASE_ID, clientA, {}, 'immigration');

    expect(result.staffNotified).toBe(true);
    expect(tasks.createTask).toHaveBeenCalledWith(
      T,
      expect.objectContaining({ assignedTo: 'staff-42', entityId: CASE_ID }),
    );
    expect(audit.logUpdate).toHaveBeenCalledWith(
      T,
      'client-a',
      'case',
      CASE_ID,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        event: 'vac.self_report.recorded',
        taskCreated: true,
        taskAssignee: 'case_assignee',
      }),
    );
  });

  it('an unassigned case with an active firm_admin falls back to the OLDEST by createdAt, taskAssignee: firm_admin_fallback', async () => {
    const { service, tasks, audit } = build({
      assignedTo: null,
      users: [
        {
          id: 'fa-newer',
          tenantId: T,
          status: UserStatus.ACTIVE,
          roles: [PlatformRole.FIRM_ADMIN],
          createdAt: new Date('2026-02-01'),
        },
        {
          id: 'fa-oldest',
          tenantId: T,
          status: UserStatus.ACTIVE,
          roles: [PlatformRole.FIRM_ADMIN],
          createdAt: new Date('2026-01-01'),
        },
        {
          id: 'staff-not-admin',
          tenantId: T,
          status: UserStatus.ACTIVE,
          roles: [PlatformRole.STAFF],
          createdAt: new Date('2025-12-01'),
        },
      ],
    });

    const result = await service.selfReport(T, CASE_ID, clientA, {}, 'immigration');

    expect(result.staffNotified).toBe(true);
    expect(tasks.createTask).toHaveBeenCalledWith(
      T,
      expect.objectContaining({ assignedTo: 'fa-oldest' }),
    );
    expect(audit.logUpdate).toHaveBeenCalledWith(
      T,
      'client-a',
      'case',
      CASE_ID,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ taskCreated: true, taskAssignee: 'firm_admin_fallback' }),
    );
  });

  it('a tenant with zero active firm_admin users creates no task, and the vacStatus write still succeeds', async () => {
    const { service, tasks, audit } = build({
      assignedTo: null,
      users: [
        {
          id: 'staff-1',
          tenantId: T,
          status: UserStatus.ACTIVE,
          roles: [PlatformRole.STAFF],
          createdAt: new Date('2026-01-01'),
        },
      ],
    });

    const result = await service.selfReport(T, CASE_ID, clientA, {}, 'immigration');

    expect(result.vacStatus).toBe('evidence_pending');
    expect(result.staffNotified).toBe(false);
    expect(tasks.createTask).not.toHaveBeenCalled();
    expect(audit.logUpdate).toHaveBeenCalledWith(
      T,
      'client-a',
      'case',
      CASE_ID,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ taskCreated: false, taskAssignee: null }),
    );
  });

  it('the fallback query never returns a user from a different tenant', async () => {
    const { service, tasks, usersRepo } = build({
      assignedTo: null,
      users: [
        {
          id: 'fa-other-tenant',
          tenantId: OTHER_TENANT,
          status: UserStatus.ACTIVE,
          roles: [PlatformRole.FIRM_ADMIN],
          createdAt: new Date('2020-01-01'),
        },
      ],
    });

    const result = await service.selfReport(T, CASE_ID, clientA, {}, 'immigration');

    expect(usersRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: T }) }),
    );
    expect(tasks.createTask).not.toHaveBeenCalled();
    expect(result.staffNotified).toBe(false);
  });
});
