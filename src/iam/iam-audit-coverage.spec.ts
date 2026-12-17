import { ServiceUnavailableException } from '@nestjs/common';
import { IamService } from './iam.service';
import { PlatformRole } from './enums/platform-role.enum';
import { UserStatus } from './entities/user.entity';
import { AuthTokenType } from './entities/auth-token.entity';
import { AuditAction, AuditSeverity } from '../audit/entities/audit-log.entity';
import * as crypto from 'crypto';

/**
 * Seven IAM events wrote nothing to `audit_logs` before this: invite issue,
 * invite resend, password-reset request, credential-token redemption,
 * session revocation, role change and status change. A `firm_admin` minting
 * a password-set credential — or promoting a colleague to `platform_admin` —
 * left no trace to investigate.
 *
 * These tests assert the `action` and the entity each event is filed under —
 * not the full row shape — because `AuditService.logEvent` computes the hash
 * chain and checksum itself and is exercised on its own terms elsewhere
 * (`src/audit/`). What belongs here is "did IamService call it, with the
 * right event and the right tenant", the part IAM is actually responsible
 * for getting right.
 */
describe('IamService — IAM audit coverage', () => {
  const T = 'tenant-1';
  const ADMIN = { id: 'admin-1', roles: [PlatformRole.FIRM_ADMIN], email: 'admin@acme.test' };

  const DB_NOW = '2026-11-17T08:30:00.123456Z';

  function build() {
    const users: Array<Record<string, any>> = [];
    const authTokens: Array<Record<string, any>> = [];
    const sessions: Array<Record<string, any>> = [];
    const auditEvents: Array<Record<string, any>> = [];

    const userRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where.email !== undefined) {
          const match = users.find((u) => u.email === where.email);
          return match ? { ...match } : null;
        }
        const match = users.find(
          (u) =>
            u.id === where.id &&
            (where.tenantId === undefined || u.tenantId === where.tenantId),
        );
        return match ? { ...match } : null;
      }),
      create: jest.fn((x: any) => ({ id: `new-${users.length + 1}`, ...x })),
      // As TypeORM does: a property that is undefined is not written.
      save: jest.fn(async (u: any) => {
        const idx = users.findIndex((x) => x.id === u.id);
        const defined = Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined));
        if (idx === -1) users.push({ ...u });
        else users[idx] = { ...users[idx], ...defined };
        return u;
      }),
      query: jest.fn(async (sql: string, p: any[] = []) => {
        // updateUser's department write: a jsonb merge of that one key.
        if (/user:department/.test(sql)) {
          const row = users.find((u) => u.id === p[0] && u.tenantId === p[1]);
          if (!row) return [[], 0];
          row.attributes = { ...(row.attributes ?? {}), department: p[2] };
          return [[], 1];
        }
        // The database clock read `resetPassword` stamps credentialSetAt with.
        return [{ at: DB_NOW }];
      }),
    };

    const tenantRepo = { findOne: jest.fn(async () => ({ id: T, name: 'Acme' })) };

    const authTokenRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const match = authTokens.find((t) => t.tokenHash === where.tokenHash);
        return match ? { ...match } : null;
      }),
      update: jest.fn(async (where: any, patch: any) => {
        let affected = 0;
        for (const t of authTokens) {
          const idMatches = where.id === undefined || t.id === where.id;
          const userMatches = where.userId === undefined || t.userId === where.userId;
          const typeMatches = where.type === undefined || t.type === where.type;
          const usedAtMatches =
            where.usedAt === undefined || (where.usedAt === null ? t.usedAt == null : true);
          if (idMatches && userMatches && typeMatches && usedAtMatches && t.usedAt == null) {
            Object.assign(t, patch);
            affected++;
          }
        }
        return { affected };
      }),
      save: jest.fn(async (t: any) => {
        authTokens.push(t);
        return t;
      }),
      create: jest.fn((x: any) => ({ id: `tok-${authTokens.length + 1}`, ...x })),
    };

    const sessionRepo = {
      find: jest.fn(async () => sessions.filter((s) => !s.revokedAt)),
      update: jest.fn(async (where: any, patch: any) => {
        let affected = 0;
        for (const s of sessions) {
          const idMatches = where.id === undefined || s.id === where.id;
          const userMatches = where.userId === undefined || s.userId === where.userId;
          const revokedMatches = where.revokedAt === undefined || s.revokedAt == null;
          if (idMatches && userMatches && revokedMatches && s.revokedAt == null) {
            Object.assign(s, patch);
            affected++;
          }
        }
        return { affected };
      }),
    };

    const mailService = {
      sendInvite: jest.fn(async () => ({ delivered: true })),
      sendPasswordReset: jest.fn(async () => ({ delivered: true })),
      appUrl: 'https://app.immistack.com',
    };

    const auditService = {
      logEvent: jest.fn(async (dto: Record<string, any>) => {
        auditEvents.push(dto);
        return { id: `audit-${auditEvents.length}` };
      }),
    };

    // ADR 0023 D14: inviteUser inserts inside a transaction and counts
    // the actor's recent invite tokens for its rate limit.
    Object.assign(userRepo, {
      insert: jest.fn(async (row: any) => userRepo.save(row)),
      manager: {
        transaction: async (cb: any) =>
          cb({ getRepository: (e: any) => (e.name === 'User' ? userRepo : authTokenRepo) }),
      },
    });
    Object.assign(authTokenRepo, { count: jest.fn(async () => 0) });
    const service = new IamService(
      userRepo as any,
      tenantRepo as any,
      {} as any,
      sessionRepo as any,
      {} as any,
      authTokenRepo as any,
      {} as any,
      mailService as any,
      auditService as any,
    );

    return {
      service,
      users,
      authTokens,
      sessions,
      auditEvents,
      auditService,
      userRepo,
      mailService,
    };
  }

  function seed(users: Array<Record<string, any>>, over: Record<string, any>) {
    users.push({
      tenantId: T,
      email: `${over.id}@acme.test`,
      firstName: 'Layla',
      lastName: 'Rashid',
      roles: [PlatformRole.STAFF],
      attributes: {},
      status: UserStatus.ACTIVE,
      ...over,
    });
  }

  it('invite issue writes an audit row', async () => {
    const { service, auditEvents } = build();

    await service.inviteUser(
      T,
      { email: 'new@acme.test', role: PlatformRole.STAFF },
      { id: ADMIN.id, name: ADMIN.email },
      ADMIN.roles,
    );

    // ADR 0023 D14: a strict request row, then the fact, then delivery.
    expect(auditEvents.map((e) => e.context?.event)).toEqual([
      'invite.issue.requested',
      'invite.issued',
      'invite.delivery',
    ]);
    expect(auditEvents[1]).toMatchObject({
      tenantId: T,
      action: AuditAction.INVITE_ISSUED,
      entityType: 'user',
      userId: ADMIN.id,
    });
  });

  it('invite resend writes an audit row', async () => {
    const { service, users, auditEvents } = build();
    seed(users, { id: 'u1', status: UserStatus.INVITED });

    await service.resendInvite(T, 'u1', { id: ADMIN.id, name: ADMIN.email });

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        tenantId: T,
        action: AuditAction.INVITE_RESENT,
        entityType: 'user',
        entityId: 'u1',
      }),
    );
  });

  /**
   * On the same-tenant route (`UsersController.resendInvite`), `name` IS the
   * caller's email — `req.user.email`, passed straight through — so the audit
   * row's `userEmail` has always matched. This pins that unchanged.
   */
  it('invite resend audits the caller\'s email when no auditEmail is given (same-tenant route, unchanged)', async () => {
    const { service, users, auditEvents } = build();
    seed(users, { id: 'u1', status: UserStatus.INVITED });

    await service.resendInvite(T, 'u1', { id: ADMIN.id, name: ADMIN.email });

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        action: AuditAction.INVITE_RESENT,
        userEmail: ADMIN.email,
      }),
    );
  });

  /**
   * The God View admin-invite-resend route (`TenantProvisioningController`)
   * names the mail sender "Meru Platform" — the recipient has never heard of
   * the individual operator — but the audit trail must still name the REAL
   * operator. `auditEmail` is the seam: when given, it overrides `name` for
   * the audit row only; the mail body still gets `name`. Found by Anton's
   * review: `name` was previously the only source for both, so the audit row
   * would have recorded "Meru Platform" as the actor, not the operator who
   * actually triggered the resend.
   */
  it('invite resend audits auditEmail, not the mail display name, when the two diverge', async () => {
    const { service, users, auditEvents } = build();
    seed(users, { id: 'u1', status: UserStatus.INVITED });

    await service.resendInvite(T, 'u1', {
      id: ADMIN.id,
      name: 'Meru Platform',
      auditEmail: ADMIN.email,
    });

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        action: AuditAction.INVITE_RESENT,
        userEmail: ADMIN.email,
      }),
    );
    expect(auditEvents).not.toContainEqual(
      expect.objectContaining({
        action: AuditAction.INVITE_RESENT,
        userEmail: 'Meru Platform',
      }),
    );
  });

  it('a password-reset request writes an audit row scoped to the account holder', async () => {
    const { service, users, auditEvents } = build();
    seed(users, { id: 'u1' });

    await service.processPasswordReset('u1@acme.test');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        tenantId: T,
        userId: 'u1',
        action: AuditAction.PASSWORD_RESET_REQUESTED,
        entityType: 'user',
        entityId: 'u1',
      }),
    );
  });

  it('a password-reset request against a locked account is audited at WARNING, refused', async () => {
    const { service, users, auditEvents } = build();
    seed(users, { id: 'u1', status: UserStatus.LOCKED });

    await service.processPasswordReset('u1@acme.test');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        action: AuditAction.PASSWORD_RESET_REQUESTED,
        severity: AuditSeverity.WARNING,
        context: expect.objectContaining({ refused: true }),
      }),
    );
  });

  it('a password-reset request for an unknown address writes nothing (no tenant to scope it to)', async () => {
    const { service, auditEvents } = build();

    await service.processPasswordReset('nobody@acme.test');

    expect(auditEvents).toHaveLength(0);
  });

  // Anton, staging review 2026-12-17 (HIGH 3): a known address paid for a
  // token write, a tenant read, a mail round trip and an audit row before the
  // response; an unknown one returned at once. The response now waits on none
  // of it, whichever the address.
  describe('POST /auth/forgot-password answers before any work, the same for every address', () => {
    it('resolves { ok: true } while the mail for a known address is still in flight; the work then completes', async () => {
      const { service, users, mailService, auditEvents } = build();
      seed(users, { id: 'u1' });
      let finish: (v: unknown) => void = () => undefined;
      mailService.sendPasswordReset.mockImplementation(() => new Promise((r) => (finish = r)) as any);
      await expect(service.requestPasswordReset('u1@acme.test')).resolves.toEqual({ ok: true });
      expect(auditEvents).toHaveLength(0); // nothing done before the answer
      await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 20 && !mailService.sendPasswordReset.mock.calls.length; i++) {
        await new Promise((r) => setImmediate(r));
      }
      expect(mailService.sendPasswordReset).toHaveBeenCalledTimes(1);
      finish({ delivered: true });
      for (let i = 0; i < 20 && !auditEvents.length; i++) await new Promise((r) => setImmediate(r));
      expect(auditEvents.map((a) => a.action)).toContain(AuditAction.PASSWORD_RESET_REQUESTED);
    });

    it('the same answer for an unknown, a locked and a known address, and no lookup before it', async () => {
      const { service, users, userRepo } = build();
      seed(users, { id: 'u1' });
      seed(users, { id: 'u2', status: UserStatus.LOCKED });
      const findOne = jest.spyOn(userRepo, 'findOne');
      const answers = [
        service.requestPasswordReset('nobody@acme.test'),
        service.requestPasswordReset('u2@acme.test'),
        service.requestPasswordReset('u1@acme.test'),
      ];
      // Synchronously after the calls: no lookup has run yet.
      expect(findOne).not.toHaveBeenCalled();
      expect(await Promise.all(answers)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    });

    it('a failure in the work after the answer is logged, never thrown at the caller', async () => {
      const { service, users, mailService } = build();
      seed(users, { id: 'u1' });
      mailService.sendPasswordReset.mockRejectedValue(new Error('resend down'));
      const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      await expect(service.requestPasswordReset('u1@acme.test')).resolves.toEqual({ ok: true });
      for (let i = 0; i < 30 && !error.mock.calls.length; i++) await new Promise((r) => setImmediate(r));
      expect(String(error.mock.calls[0]?.[0])).toMatch(/Password reset/);
      expect(String(error.mock.calls[0]?.[0])).not.toContain('u1@acme.test');
    });
  });

  it('redeeming an invite token writes a TOKEN_REDEEMED row naming the token type', async () => {
    const { service, users, authTokens, auditEvents } = build();
    seed(users, { id: 'u1', status: UserStatus.INVITED });
    const rawToken = 'raw-invite-token';
    authTokens.push({
      id: 'tok-1',
      tenantId: T,
      userId: 'u1',
      type: AuthTokenType.INVITE,
      tokenHash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });

    await service.resetPassword(rawToken, 'a-new-password-123');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        tenantId: T,
        userId: 'u1',
        action: AuditAction.TOKEN_REDEEMED,
        entityType: 'user',
        entityId: 'u1',
        context: expect.objectContaining({ tokenType: AuthTokenType.INVITE }),
      }),
    );
  });

  it('redeeming a password-reset token writes a TOKEN_REDEEMED row naming the token type', async () => {
    const { service, users, authTokens, auditEvents } = build();
    seed(users, { id: 'u1' });
    const rawToken = 'raw-reset-token';
    authTokens.push({
      id: 'tok-1',
      tenantId: T,
      userId: 'u1',
      type: AuthTokenType.PASSWORD_RESET,
      tokenHash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });

    await service.resetPassword(rawToken, 'a-new-password-123');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        action: AuditAction.TOKEN_REDEEMED,
        context: expect.objectContaining({ tokenType: AuthTokenType.PASSWORD_RESET }),
      }),
    );
  });

  it('the TOKEN_REDEEMED row carries credentialSetAt from the DATABASE clock, the instant the MFA hard cap resets from', async () => {
    const { service, users, authTokens, auditEvents } = build();
    seed(users, { id: 'u1' });
    const rawToken = 'raw-reset-token-2';
    authTokens.push({
      id: 'tok-2',
      tenantId: T,
      userId: 'u1',
      type: AuthTokenType.PASSWORD_RESET,
      tokenHash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });

    await service.resetPassword(rawToken, 'a-new-password-123');

    const row = auditEvents.find((e: any) => e.action === AuditAction.TOKEN_REDEEMED);
    // The clock that stamps auth_attempts."createdAt", in UTC to the
    // microsecond — not Node's, which can be skewed against it.
    expect(row.context.credentialSetAt).toBe(DB_NOW);
  });

  it('a database clock that cannot be read costs the MFA-cap boundary, never the TOKEN_REDEEMED row', async () => {
    const { service, users, authTokens, auditEvents, userRepo } = build();
    seed(users, { id: 'u1' });
    const rawToken = 'raw-reset-token-3';
    authTokens.push({
      id: 'tok-3',
      tenantId: T,
      userId: 'u1',
      type: AuthTokenType.PASSWORD_RESET,
      tokenHash: crypto.createHash('sha256').update(rawToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });
    userRepo.query.mockRejectedValueOnce(new Error('clock read failed'));

    await expect(service.resetPassword(rawToken, 'a-new-password-123')).resolves.toEqual(
      expect.objectContaining({ ok: true }),
    );

    const row = auditEvents.find((e: any) => e.action === AuditAction.TOKEN_REDEEMED);
    expect(row).toBeDefined();
    expect(row.context.allSessionsRevoked).toBe(true);
    // Fail closed on the cap: no boundary, so this reset does not lift it.
    expect(row.context).not.toHaveProperty('credentialSetAt');
  });

  it('revoking one session writes a SESSION_REVOKED row scoped "single"', async () => {
    const { service, sessions, auditEvents } = build();
    sessions.push({ id: 's1', userId: 'u1', revokedAt: null });

    await service.revokeSessionById(T, 'u1', 's1');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        tenantId: T,
        userId: 'u1',
        action: AuditAction.SESSION_REVOKED,
        entityType: 'session',
        entityId: 's1',
        context: expect.objectContaining({ scope: 'single' }),
      }),
    );
  });

  it('signing out everywhere writes one SESSION_REVOKED row scoped "all"', async () => {
    const { service, sessions, auditEvents } = build();
    sessions.push({ id: 's1', userId: 'u1', revokedAt: null });
    sessions.push({ id: 's2', userId: 'u1', revokedAt: null });

    await service.revokeAllSessions(T, 'u1');

    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        action: AuditAction.SESSION_REVOKED,
        entityType: 'user',
        entityId: 'u1',
        context: expect.objectContaining({ scope: 'all', sessionCount: 2 }),
      }),
    );
    // One row for the whole sign-out-everywhere action, not one per session.
    expect(
      auditEvents.filter((e) => e.action === AuditAction.SESSION_REVOKED),
    ).toHaveLength(1);
  });

  describe('updateUser', () => {
    // Owen, 2026-12-17: `save` wrote back the whole `attributes` read at the
    // start, wiping MFA state written in between (or restoring an old
    // challenge). updateUser now writes only the key it owns.
    describe('never writes back attributes it read earlier', () => {
      const concurrentMfaWrite = (users: any[], userRepo: any) => {
        const original = userRepo.findOne.getMockImplementation();
        userRepo.findOne.mockImplementationOnce(async (q: any) => {
          const loaded = await original(q);
          // Between the read and the save, a sign-in records its MFA step.
          users[0].attributes = { ...users[0].attributes, mfaLastStep: 200 };
          delete users[0].attributes.mfaChallenge;
          return loaded;
        });
      };

      it('a name edit leaves attributes exactly as the database has them', async () => {
        const { service, users, userRepo } = build();
        seed(users, { id: 'u1', attributes: { department: 'Ops', mfaLastStep: 100, mfaChallenge: { jti: 'old', attempts: 0 } } });
        concurrentMfaWrite(users, userRepo);
        await service.updateUser(T, 'u1', { firstName: 'Renamed' }, ADMIN);
        expect(users[0].firstName).toBe('Renamed');
        expect(users[0].attributes).toEqual({ department: 'Ops', mfaLastStep: 200 });
      });

      it("a department edit merges that one key, keeps the MFA keys, and answers with the new department", async () => {
        const { service, users, userRepo } = build();
        seed(users, { id: 'u1', attributes: { department: 'Ops', mfaLastStep: 100, mfaChallenge: { jti: 'old', attempts: 0 } } });
        concurrentMfaWrite(users, userRepo);
        const out: any = await service.updateUser(T, 'u1', { department: 'Legal' }, ADMIN);
        expect(users[0].attributes).toEqual({ department: 'Legal', mfaLastStep: 200 });
        expect(out.department).toBe('Legal');
        const sql = userRepo.query.mock.calls.find((c: any[]) => /user:department/.test(c[0]));
        expect(sql[0]).toMatch(/WHERE id = \$1 AND "tenantId" = \$2/);
        expect(sql[1]).toEqual(['u1', T, 'Legal']);
      });
    });

    it('a role change writes a ROLE_CHANGED row with before/after', async () => {
      const { service, users, auditEvents } = build();
      seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });

      await service.updateUser(T, 'u1', { role: PlatformRole.FIRM_ADMIN }, ADMIN);

      expect(auditEvents).toContainEqual(
        expect.objectContaining({
          tenantId: T,
          userId: ADMIN.id,
          action: AuditAction.ROLE_CHANGED,
          entityType: 'user',
          entityId: 'u1',
          beforeState: { role: PlatformRole.STAFF },
          afterState: { role: PlatformRole.FIRM_ADMIN },
        }),
      );
    });

    it('a status change writes a STATUS_CHANGED row with before/after', async () => {
      const { service, users, auditEvents } = build();
      seed(users, { id: 'u1', status: UserStatus.ACTIVE });

      await service.updateUser(T, 'u1', { status: UserStatus.INACTIVE }, ADMIN);

      expect(auditEvents).toContainEqual(
        expect.objectContaining({
          action: AuditAction.STATUS_CHANGED,
          beforeState: { status: UserStatus.ACTIVE },
          afterState: { status: UserStatus.INACTIVE },
        }),
      );
    });

    it('setting a role to its current value writes nothing — this is a CHANGE log, not a write log', async () => {
      const { service, users, auditEvents } = build();
      seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });

      await service.updateUser(T, 'u1', { role: PlatformRole.STAFF }, ADMIN);

      expect(
        auditEvents.filter((e) => e.action === AuditAction.ROLE_CHANGED),
      ).toHaveLength(0);
    });

    it('editing only firstName writes neither a role nor a status event', async () => {
      const { service, users, auditEvents } = build();
      seed(users, { id: 'u1' });

      await service.updateUser(T, 'u1', { firstName: 'Renamed' }, ADMIN);

      expect(auditEvents).toHaveLength(0);
    });

    /**
     * ROLE_CHANGED / STATUS_CHANGED are the two IAM audit events that are NOT
     * best-effort (see `IamService.updateUser`'s own comment at the two
     * `auditService.logEvent` calls). A failed audit write for a privilege or
     * account-standing change must roll the change back — proven here by
     * asserting `userRepo.save` was never called and the error propagates,
     * not by inspecting a database transaction this test harness has none of.
     */
    it('TRANSACTIONAL: a role-change audit failure leaves the role unchanged and propagates', async () => {
      const { service, users, auditService, userRepo } = build();
      seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });
      auditService.logEvent.mockRejectedValueOnce(
        new Error('audit table unavailable'),
      );

      await expect(
        service.updateUser(T, 'u1', { role: PlatformRole.FIRM_ADMIN }, ADMIN),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      // Nothing persisted — the audit write happens BEFORE the save.
      expect(userRepo.save).not.toHaveBeenCalled();
      expect(users[0].roles).toEqual([PlatformRole.STAFF]);
    });

    it('TRANSACTIONAL: a status-change audit failure leaves the status unchanged and propagates', async () => {
      const { service, users, auditService, userRepo } = build();
      seed(users, { id: 'u1', status: UserStatus.ACTIVE });
      auditService.logEvent.mockRejectedValueOnce(
        new Error('audit table unavailable'),
      );

      await expect(
        service.updateUser(T, 'u1', { status: UserStatus.INACTIVE }, ADMIN),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(userRepo.save).not.toHaveBeenCalled();
      expect(users[0].status).toBe(UserStatus.ACTIVE);
    });

    it('TRANSACTIONAL: a role-change audit failure also blocks an unrelated firstName change in the same request', async () => {
      // The "all or nothing" consequence this method's own comment names: a
      // request touching a privilege field cannot partially succeed.
      const { service, users, auditService, userRepo } = build();
      seed(users, { id: 'u1', roles: [PlatformRole.STAFF], firstName: 'Original' });
      auditService.logEvent.mockRejectedValueOnce(
        new Error('audit table unavailable'),
      );

      await expect(
        service.updateUser(
          T,
          'u1',
          { role: PlatformRole.FIRM_ADMIN, firstName: 'Renamed' },
          ADMIN,
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(userRepo.save).not.toHaveBeenCalled();
      expect(users[0].firstName).toBe('Original');
    });

    /**
     * Owen's gate: the strict pre-save row used to BE the ROLE_CHANGED /
     * STATUS_CHANGED row. If `userRepo.save` then threw, that row stood as a
     * fact about a change that never happened. Now the pre-save row is a
     * REQUEST (`AuditAction.UPDATE`, `context.event: 'role.change.requested'`),
     * ROLE_CHANGED / STATUS_CHANGED are written only once the save has
     * succeeded, and a failed save leaves `*.not_applied` instead.
     */
    describe('intent first, then the outcome', () => {
      it('writes the request before the save and ROLE_CHANGED only after it', async () => {
        const { service, users, auditEvents, auditService, userRepo } = build();
        seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });

        await service.updateUser(T, 'u1', { role: PlatformRole.FIRM_ADMIN }, ADMIN);

        expect(auditEvents.map((e) => e.context?.event ?? e.action)).toEqual([
          'role.change.requested',
          'role.changed',
        ]);
        const [requested, changed] = auditEvents;
        // The request names its target in context, never as before/after —
        // `logEvent` would turn before/after into a "Changed fields" entry
        // for a change that has not happened (iam-audited-change.spec.ts).
        expect(requested).toMatchObject({
          action: AuditAction.UPDATE,
          entityId: 'u1',
          context: {
            requested: {
              field: 'role',
              from: PlatformRole.STAFF,
              to: PlatformRole.FIRM_ADMIN,
            },
          },
        });
        expect(requested).not.toHaveProperty('beforeState');
        expect(requested).not.toHaveProperty('afterState');
        expect(requested.description).toMatch(/requested/i);
        expect(changed.action).toBe(AuditAction.ROLE_CHANGED);

        const saveOrder = userRepo.save.mock.invocationCallOrder[0];
        const [reqOrder, doneOrder] = auditService.logEvent.mock.invocationCallOrder;
        expect(reqOrder).toBeLessThan(saveOrder);
        expect(doneOrder).toBeGreaterThan(saveOrder);
      });

      it('if the save THROWS, writes role.change.not_applied, no ROLE_CHANGED, and rethrows', async () => {
        const { service, users, auditEvents, userRepo } = build();
        seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });
        const dropped = new Error('Connection terminated unexpectedly');
        userRepo.save.mockRejectedValueOnce(dropped);

        await expect(
          service.updateUser(T, 'u1', { role: PlatformRole.FIRM_ADMIN }, ADMIN),
        ).rejects.toBe(dropped);

        expect(auditEvents.map((e) => e.context?.event)).toEqual([
          'role.change.requested',
          'role.change.not_applied',
        ]);
        expect(auditEvents[1].context).toMatchObject({ reason: 'write_failed' });
        expect(
          auditEvents.filter((e) => e.action === AuditAction.ROLE_CHANGED),
        ).toHaveLength(0);
      });

      it('if the save THROWS on a status change, writes status.change.not_applied and no STATUS_CHANGED', async () => {
        const { service, users, auditEvents, userRepo } = build();
        seed(users, { id: 'u1', status: UserStatus.ACTIVE });
        const timeout = new Error('Query read timeout');
        userRepo.save.mockRejectedValueOnce(timeout);

        await expect(
          service.updateUser(T, 'u1', { status: UserStatus.INACTIVE }, ADMIN),
        ).rejects.toBe(timeout);

        expect(auditEvents.map((e) => e.context?.event)).toEqual([
          'status.change.requested',
          'status.change.not_applied',
        ]);
        expect(
          auditEvents.filter((e) => e.action === AuditAction.STATUS_CHANGED),
        ).toHaveLength(0);
      });

      it('if the SECOND intent cannot be written, the first is marked not_applied and nothing is saved', async () => {
        const { service, users, auditEvents, auditService, userRepo } = build();
        seed(users, {
          id: 'u1',
          roles: [PlatformRole.STAFF],
          status: UserStatus.ACTIVE,
        });
        // First call (role intent) succeeds via the default impl; second
        // (status intent) fails.
        const realImpl = auditService.logEvent.getMockImplementation()!;
        auditService.logEvent
          .mockImplementationOnce(realImpl)
          .mockRejectedValueOnce(new Error('audit table unavailable'));

        await expect(
          service.updateUser(
            T,
            'u1',
            { role: PlatformRole.FIRM_ADMIN, status: UserStatus.INACTIVE },
            ADMIN,
          ),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);

        expect(userRepo.save).not.toHaveBeenCalled();
        expect(auditEvents.map((e) => e.context?.event)).toEqual([
          'role.change.requested',
          'role.change.not_applied',
        ]);
        expect(auditEvents[1].context).toMatchObject({
          reason: 'audit_unavailable',
        });
      });

      it('a failed ROLE_CHANGED completion write does not fail a role change that happened', async () => {
        const { service, users, auditService } = build();
        seed(users, { id: 'u1', roles: [PlatformRole.STAFF] });
        const realImpl = auditService.logEvent.getMockImplementation()!;
        auditService.logEvent
          .mockImplementationOnce(realImpl)
          .mockRejectedValueOnce(new Error('audit table unavailable'));

        await expect(
          service.updateUser(T, 'u1', { role: PlatformRole.FIRM_ADMIN }, ADMIN),
        ).resolves.toMatchObject({ role: PlatformRole.FIRM_ADMIN });
        expect(users[0].roles).toEqual([PlatformRole.FIRM_ADMIN]);
      });
    });

    it('a status-change audit failure does not block a SEPARATE, later request from succeeding', async () => {
      // Proves the failure is per-call, not a stuck lock on the mock.
      const { service, users, auditEvents, auditService, userRepo } = build();
      seed(users, { id: 'u1', status: UserStatus.ACTIVE });
      auditService.logEvent.mockRejectedValueOnce(
        new Error('audit table unavailable'),
      );

      await expect(
        service.updateUser(T, 'u1', { status: UserStatus.INACTIVE }, ADMIN),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(userRepo.save).not.toHaveBeenCalled();

      await service.updateUser(T, 'u1', { status: UserStatus.INACTIVE }, ADMIN);

      expect(userRepo.save).toHaveBeenCalledTimes(1);
      expect(users[0].status).toBe(UserStatus.INACTIVE);
      expect(
        auditEvents.filter((e) => e.action === AuditAction.STATUS_CHANGED),
      ).toHaveLength(1);
    });
  });

  // ADR 0023 D14 reversed this for invites: an invite is a privilege grant,
  // so its REQUEST row is strict — unwritable means nobody is invited (503).
  // Only the rows after the grant (the outcome, delivery) stay best-effort.
  it('an invite whose request row cannot be written invites nobody (503)', async () => {
    const { service, users, auditService } = build();
    auditService.logEvent.mockRejectedValueOnce(new Error('audit table unavailable'));

    await expect(
      service.inviteUser(
        T,
        { email: 'resilient@acme.test' },
        { id: ADMIN.id, name: ADMIN.email },
        ADMIN.roles,
      ),
    ).rejects.toThrow('Audit log unavailable');
    expect(users.some((u) => u.email === 'resilient@acme.test')).toBe(false);
  });

  it('an outcome-row failure after the grant does not fail the invite — best-effort', async () => {
    const { service, users, auditService } = build();
    auditService.logEvent
      .mockImplementationOnce(async () => ({ id: 'req' }))
      .mockRejectedValueOnce(new Error('audit table unavailable'));

    const result = await service.inviteUser(
      T,
      { email: 'resilient@acme.test' },
      { id: ADMIN.id, name: ADMIN.email },
      ADMIN.roles,
    );

    expect(result.inviteSent).toBe(true);
    expect(users.some((u) => u.email === 'resilient@acme.test')).toBe(true);
  });
});
