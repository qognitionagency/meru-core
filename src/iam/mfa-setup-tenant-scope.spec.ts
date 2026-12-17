import { NotFoundException } from '@nestjs/common';
import { authenticator } from 'otplib';
import { IamService } from './iam.service';
import { IamController } from './iam.controller';

/**
 * ADR 0023 D15 item 5 — `setupMfa` and `verifyMfaSetup` look the user up by
 * `{ id, tenantId }`, not `{ id }` alone, and `verifyMfaSetup` switches MFA on
 * with a conditional update (`mfaEnabled: false` in the WHERE), so a
 * double-submit or a row that changed underneath is a recorded
 * `no_row_updated`, not a second "enabled" fact. RLS is the last line, not
 * the first: under a future runAsSystem/runAsGod caller it filters nothing.
 */
describe('MFA enrolment is tenant-scoped in the query (ADR 0023 D15 item 5)', () => {
  const T = 'tenant-1';
  const SECRET = authenticator.generateSecret();

  function build(row: Record<string, any> | null, updateAffected = 1) {
    const audit: Array<Record<string, any>> = [];
    const userRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        row && where.id === row.id && where.tenantId === row.tenantId ? { ...row } : null,
      ),
      update: jest.fn(async () => ({ affected: updateAffected })),
      save: jest.fn(async () => {
        throw new Error('MFA enrolment must not use save()');
      }),
    };
    const service = new IamService(
      userRepo as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logEvent: jest.fn(async (d: any) => (audit.push(d), {})) } as any,
    );
    return { service, userRepo, audit };
  }

  const pending = () => ({
    id: 'u1',
    tenantId: T,
    email: 'u1@acme.test',
    mfaEnabled: false,
    mfaSecret: SECRET,
  });

  describe('setupMfa', () => {
    it('loads by { id, tenantId } and writes the secret with the same predicate', async () => {
      const { service, userRepo } = build({ ...pending(), mfaSecret: null });
      await service.setupMfa(T, 'u1');
      expect(userRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'u1', tenantId: T } }),
      );
      expect(userRepo.update).toHaveBeenCalledWith(
        { id: 'u1', tenantId: T },
        expect.objectContaining({ mfaSecret: expect.any(String) }),
      );
    });

    it('404s a user id from another tenant', async () => {
      const { service, userRepo } = build({ ...pending(), tenantId: 'tenant-2' });
      await expect(service.setupMfa(T, 'u1')).rejects.toBeInstanceOf(NotFoundException);
      expect(userRepo.update).not.toHaveBeenCalled();
    });
  });

  describe('verifyMfaSetup', () => {
    it('loads by { id, tenantId } and switches on with a conditional update', async () => {
      const { service, userRepo } = build(pending());
      await service.verifyMfaSetup(T, 'u1', authenticator.generate(SECRET));
      expect(userRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'u1', tenantId: T } }),
      );
      expect(userRepo.update).toHaveBeenCalledWith(
        { id: 'u1', tenantId: T, mfaEnabled: false },
        { mfaEnabled: true },
      );
    });

    it('404s a user id from another tenant before any code is checked', async () => {
      const { service, audit } = build({ ...pending(), tenantId: 'tenant-2' });
      await expect(
        service.verifyMfaSetup(T, 'u1', authenticator.generate(SECRET)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit).toHaveLength(0);
    });

    it('zero rows updated is a 404 recorded as not_applied / no_row_updated', async () => {
      const { service, audit } = build(pending(), 0);
      await expect(
        service.verifyMfaSetup(T, 'u1', authenticator.generate(SECRET)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.map((a) => a.context?.event)).toEqual([
        'mfa.enable.requested',
        'mfa.enable.not_applied',
      ]);
      expect(audit[1].context.reason).toBe('no_row_updated');
    });
  });

  it('the controller passes the caller\'s own tenant from the token', async () => {
    const iam = {
      setupMfa: jest.fn(async () => ({})),
      verifyMfaSetup: jest.fn(async () => ({})),
    };
    const controller = new IamController(iam as any, {} as any);
    const req = { user: { id: 'u1', tenantId: T } };
    await controller.setupMfa(req);
    await controller.verifyMfaSetup(req, { token: '123456' } as any);
    expect(iam.setupMfa).toHaveBeenCalledWith(T, 'u1');
    expect(iam.verifyMfaSetup).toHaveBeenCalledWith(T, 'u1', '123456');
  });
});
