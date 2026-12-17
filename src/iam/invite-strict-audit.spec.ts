import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { IamService, INVITE_EMAIL_TAKEN } from './iam.service';
import { PlatformRole } from './enums/platform-role.enum';
import { UserStatus } from './entities/user.entity';
import { AuditAction } from '../audit/entities/audit-log.entity';

/**
 * ADR 0023 D14 — an invite is a privilege grant, so it goes through the
 * strict request → change → outcome audit path (D15):
 *
 *  1. checks first — role ceiling, credential pair, the per-actor rate limit
 *     (C3), the global-uniqueness lookup — and none of them writes a row;
 *  2. `invite.issue.requested`, strict: if it cannot be written, 503 and
 *     nobody is invited;
 *  3. the change in one transaction: `insert()` (never `save()`) with an id
 *     assigned up front, then the invite token;
 *  4. `INVITE_ISSUED` (the fact, with afterState) — or
 *     `invite.issue.not_applied` with `no_row_updated` for a lost unique-index
 *     race (a ConflictException, D15 item 1) or `write_failed` otherwise;
 *  5. `invite.delivery` after the mail attempt, best-effort.
 */
describe('IamService.inviteUser — strict audit path (ADR 0023 D14)', () => {
  const T = 'tenant-1';
  const ADMIN = { id: 'admin-1', name: 'admin@acme.test' };
  const ADMIN_ROLES = [PlatformRole.FIRM_ADMIN];
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  function build(opts: {
    existing?: Array<Record<string, any>>;
    insertError?: unknown;
    tokenError?: unknown;
    auditFailsOn?: (dto: any) => boolean;
    invitesThisHour?: number;
    mail?: { configured: boolean; delivered: boolean; appUrl: string | null };
  } = {}) {
    const log: string[] = [];
    const users: Array<Record<string, any>> = [...(opts.existing ?? [])];
    const audit: Array<Record<string, any>> = [];

    const userRepo: any = {
      findOne: jest.fn(async ({ where }: any) => {
        const m = users.find((u) =>
          where.email !== undefined ? u.email === where.email : u.id === where.id,
        );
        return m ? { ...m } : null;
      }),
      insert: jest.fn(async (row: any) => {
        log.push('insert');
        if (opts.insertError) throw opts.insertError;
        // As the database does: `createdAt` comes back from the insert.
        row.createdAt = new Date();
        users.push({ ...row });
        return { identifiers: [{ id: row.id }] };
      }),
      save: jest.fn(async () => {
        throw new Error('inviteUser must not use save()');
      }),
      create: jest.fn((x: any) => ({ ...x })),
    };
    const authTokenRepo: any = {
      count: jest.fn(async () => opts.invitesThisHour ?? 0),
      update: jest.fn(async () => ({ affected: 0 })),
      create: jest.fn((x: any) => ({ ...x })),
      save: jest.fn(async (t: any) => {
        log.push('token');
        if (opts.tokenError) throw opts.tokenError;
        return t;
      }),
    };
    const em = {
      getRepository: (e: { name: string }) =>
        e.name === 'User' ? userRepo : authTokenRepo,
    };
    userRepo.manager = {
      transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => {
        log.push('tx:begin');
        const out = await cb(em);
        log.push('tx:commit');
        return out;
      }),
    };

    const m = opts.mail ?? { configured: false, delivered: false, appUrl: 'https://app.example.test' };
    const mail = {
      appUrl: m.appUrl,
      isConfigured: () => m.configured,
      sendInvite: jest.fn(async () => {
        log.push('mail');
        return { delivered: m.appUrl ? m.delivered : false };
      }),
    };
    const auditService = {
      logEvent: jest.fn(async (dto: any) => {
        log.push(`audit:${dto.context?.event ?? dto.action}`);
        if (opts.auditFailsOn?.(dto)) throw new Error('audit_logs unavailable');
        audit.push(dto);
        return {};
      }),
    };

    const service = new IamService(
      userRepo,
      { findOne: async () => ({ id: T, name: 'Acme' }) } as any,
      {} as any,
      {} as any,
      {} as any,
      authTokenRepo,
      {} as any,
      mail as any,
      auditService as any,
    );
    return { service, users, audit, log, userRepo, authTokenRepo, mail, auditService };
  }

  const invite = (service: IamService, email = 'new@acme.test', role = PlatformRole.STAFF) =>
    service.inviteUser(T, { email, role }, ADMIN, ADMIN_ROLES);

  const events = (audit: Array<Record<string, any>>) => audit.map((a) => a.context?.event ?? a.action);

  it('writes requested → (insert, token in one transaction) → INVITE_ISSUED → mail → delivery, in that order', async () => {
    const { service, log } = build();
    await invite(service);
    expect(log).toEqual([
      'audit:invite.issue.requested',
      'tx:begin',
      'insert',
      'token',
      'tx:commit',
      'audit:invite.issued', // action INVITE_ISSUED, context.event invite.issued
      'mail',
      'audit:invite.delivery',
    ]);
  });

  it('the request row is worded as a request: UPDATE, no before/after state, the target in context.requested', async () => {
    const { service, audit } = build();
    await invite(service);
    const req = audit[0];
    expect(req.action).toBe(AuditAction.UPDATE);
    expect(req.beforeState).toBeUndefined();
    expect(req.afterState).toBeUndefined();
    expect(req.context.requested).toEqual({
      email: 'new@acme.test',
      role: PlatformRole.STAFF,
      status: UserStatus.INVITED,
    });
    expect(req.context.changeId).toMatch(UUID);
  });

  it('inserts with an id assigned up front, and that is the id every row names', async () => {
    const { service, audit, userRepo } = build();
    const out = await invite(service);
    const inserted = userRepo.insert.mock.calls[0][0];
    expect(inserted.id).toMatch(UUID);
    expect(audit.map((a) => a.entityId)).toEqual([inserted.id, inserted.id, inserted.id]);
    expect(out.id).toBe(inserted.id);
    expect(userRepo.save).not.toHaveBeenCalled();
  });

  it('INVITE_ISSUED states the fact, with afterState, under the same changeId', async () => {
    const { service, audit } = build();
    await invite(service);
    const applied = audit.find((a) => a.action === AuditAction.INVITE_ISSUED)!;
    expect(applied.afterState).toEqual({
      email: 'new@acme.test',
      role: PlatformRole.STAFF,
      status: UserStatus.INVITED,
    });
    expect(applied.context.changeId).toBe(audit[0].context.changeId);
    const delivery = audit.find((a) => a.context?.event === 'invite.delivery')!;
    expect(delivery.context).toMatchObject({ inviteSent: false, changeId: audit[0].context.changeId });
  });

  it('503, nobody invited and nothing mailed, when the request row cannot be written', async () => {
    const { service, users, mail, userRepo } = build({
      auditFailsOn: (d) => d.context?.event === 'invite.issue.requested',
    });
    const err = await invite(service).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(userRepo.insert).not.toHaveBeenCalled();
    expect(mail.sendInvite).not.toHaveBeenCalled();
    expect(users).toHaveLength(0);
  });

  it('a lost unique-index race is the one 409 and is recorded not_applied / no_row_updated', async () => {
    const race = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const { service, audit, mail } = build({ insertError: race });
    const err = (await invite(service).catch((e) => e)) as HttpException;
    expect(err).toBeInstanceOf(ConflictException);
    expect((err.getResponse() as any).message).toBe(INVITE_EMAIL_TAKEN);
    expect(events(audit)).toEqual(['invite.issue.requested', 'invite.issue.not_applied']);
    expect(audit[1].context.reason).toBe('no_row_updated');
    expect(audit[1].afterState).toBeUndefined();
    expect(mail.sendInvite).not.toHaveBeenCalled();
  });

  it('any other failure in the change is not_applied / write_failed, and never INVITE_ISSUED', async () => {
    const { service, audit } = build({ tokenError: new Error('auth_tokens unavailable') });
    await expect(invite(service)).rejects.toThrow('auth_tokens unavailable');
    expect(events(audit)).toEqual(['invite.issue.requested', 'invite.issue.not_applied']);
    expect(audit[1].context.reason).toBe('write_failed');
  });

  describe('checks run before the request row, so they write nothing (D14.C2)', () => {
    it("an address already registered IN THE CALLER'S FIRM: the one 409, no audit row", async () => {
      const { service, audit, userRepo } = build({
        existing: [{ id: 'x', tenantId: T, email: 'taken@acme.test' }],
      });
      const err = (await invite(service, 'taken@acme.test').catch((e) => e)) as HttpException;
      expect(err).toBeInstanceOf(ConflictException);
      expect((err.getResponse() as any).message).toBe(INVITE_EMAIL_TAKEN);
      expect(audit).toHaveLength(0);
      expect(userRepo.insert).not.toHaveBeenCalled();
    });

    // Anton, staging review 2026-12-17 (MEDIUM 7), and Owen's FIX the same
    // day: an address held only by ANOTHER firm is answered as a new invite,
    // and that answer must not differ from a real one in the same call.
    describe('an address held only by ANOTHER firm (firm_admin caller)', () => {
      const OTHER = [{ id: 'x', tenantId: 'tenant-2', email: 'taken@else.test' }];
      const norm = (r: any) => ({
        ...r,
        id: typeof r.id === 'string' && UUID.test(r.id) ? '<uuid>' : r.id,
        email: '<email>',
        createdAt: r.createdAt instanceof Date ? '<date>' : r.createdAt,
        inviteUrl: typeof r.inviteUrl === 'string' ? r.inviteUrl.replace(/token=[^&]+/, 'token=<t>') : r.inviteUrl,
      });
      const pair = async (mail?: { configured: boolean; delivered: boolean; appUrl: string | null }) => {
        const real = await build({ mail }).service.inviteUser(T, { email: 'new@acme.test', role: PlatformRole.STAFF, firstName: 'A' }, ADMIN, ADMIN_ROLES);
        const w = build({ mail, existing: OTHER });
        const decoy = await w.service.inviteUser(T, { email: 'taken@else.test', role: PlatformRole.STAFF, firstName: 'A' }, ADMIN, ADMIN_ROLES);
        return { real, decoy, w };
      };

      it.each([
        ['mail configured and delivering, APP_URL set', { configured: true, delivered: true, appUrl: 'https://app.example.test' }],
        ['mail not configured, APP_URL set', { configured: false, delivered: false, appUrl: 'https://app.example.test' }],
        ['APP_URL unset (no link, a reason code)', { configured: true, delivered: true, appUrl: null }],
      ])('%s: same keys and every non-identifier value equal to a real invite', async (_l, mail) => {
        const { real, decoy } = await pair(mail as any);
        expect(Object.keys(decoy).sort()).toEqual(Object.keys(real).sort());
        expect(decoy.createdAt).toBeInstanceOf(Date);
        expect(norm(decoy)).toEqual(norm(real));
      });

      it('counts against the hourly invite limit: one spent invite token by this actor in this firm, never redeemable', async () => {
        const { w } = await pair();
        expect(w.authTokenRepo.save).toHaveBeenCalledTimes(1);
        expect(w.authTokenRepo.save.mock.calls[0][0]).toMatchObject({
          tenantId: T, issuedBy: ADMIN.id, type: 'invite', usedAt: expect.any(Date),
        });
      });

      it("creates no user, sends no mail and touches nothing of the other firm's", async () => {
        const { decoy, w } = await pair();
        expect(w.userRepo.insert).not.toHaveBeenCalled();
        expect(w.mail.sendInvite).not.toHaveBeenCalled();
        expect(decoy.id).not.toBe('x');
        expect(JSON.stringify(decoy)).not.toContain('tenant-2');
      });
    });

    it('a platform_admin, who may know, gets the truthful 409 for an address in another firm', async () => {
      const { service, userRepo } = build({ existing: [{ id: 'x', tenantId: 'tenant-2', email: 'taken@else.test' }] });
      const err = await service
        .inviteUser(T, { email: 'taken@else.test', role: PlatformRole.STAFF }, ADMIN, [PlatformRole.PLATFORM_ADMIN])
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(userRepo.insert).not.toHaveBeenCalled();
    });

    it('a role above the caller: 403, no audit row', async () => {
      const { service, audit } = build();
      await expect(invite(service, 'a@acme.test', PlatformRole.PLATFORM_ADMIN)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(audit).toHaveLength(0);
    });

    it('past the per-actor rate limit: 429 MER-RATE-0001, no audit row, no lookup', async () => {
      const { service, audit, userRepo, authTokenRepo } = build({ invitesThisHour: 20 });
      const err = (await invite(service).catch((e) => e)) as HttpException;
      expect(err.getStatus()).toBe(429);
      expect((err.getResponse() as any).code).toBe('MER-RATE-0001');
      expect(audit).toHaveLength(0);
      expect(userRepo.findOne).not.toHaveBeenCalled();
      // Counted from the invite tokens this actor issued in this tenant.
      const where = authTokenRepo.count.mock.calls[0][0].where;
      expect(where).toMatchObject({ tenantId: T, issuedBy: ADMIN.id, type: 'invite' });
    });

    it('under the limit: proceeds', async () => {
      const { service } = build({ invitesThisHour: 19 });
      await expect(invite(service)).resolves.toBeDefined();
    });
  });

  it('the same rate limit covers resendInvite', async () => {
    const { service } = build({
      invitesThisHour: 20,
      existing: [{ id: 'u1', tenantId: T, email: 'p@acme.test', status: UserStatus.INVITED }],
    });
    const err = (await service.resendInvite(T, 'u1', ADMIN).catch((e) => e)) as HttpException;
    expect(err.getStatus()).toBe(429);
  });

  // Partner-journey simulation on dev, 2026-12-17: with APP_URL unset the
  // returned link pointed at PRODUCTION. It is now null, and the operator is
  // told why in the same response (MailService fails closed on APP_URL).
  describe('APP_URL unset: no link, and the reason beside it', () => {
    const unlinked = (svc: ReturnType<typeof build>) => {
      svc.mail.appUrl = null as any;
      (svc.mail as any).linkConfigError = () => 'APP_URL is not set on this API';
      return svc;
    };

    // Owen re-gate (2026-12-17): a firm_admin gets a generic reason and a
    // stable code; the variable name and how to set it are operator detail.
    const GENERIC = 'The invite link could not be created. Contact support.';

    it('inviteUser by a firm_admin: null link, generic reason and code, no configuration detail', async () => {
      const { service } = unlinked(build());
      const result: any = await invite(service);
      expect(result.inviteUrl).toBeNull();
      expect(result.inviteUrlErrorCode).toBe('INVITE_LINK_UNAVAILABLE');
      expect(result.inviteUrlError).toBe(GENERIC);
      expect(JSON.stringify(result)).not.toMatch(/APP_URL/);
    });

    it('inviteUser by a platform_admin keeps the configuration detail', async () => {
      const { service } = unlinked(build());
      const result: any = await service.inviteUser(
        T, { email: 'op-invite@acme.test', role: PlatformRole.STAFF }, ADMIN, [PlatformRole.PLATFORM_ADMIN],
      );
      expect(result.inviteUrlErrorCode).toBe('INVITE_LINK_UNAVAILABLE');
      expect(result.inviteUrlError).toMatch(/APP_URL/);
    });

    it('resendInvite on the tenant route: generic reason and code', async () => {
      const { service } = unlinked(
        build({ existing: [{ id: 'u1', tenantId: T, email: 'p@acme.test', status: UserStatus.INVITED }] }),
      );
      const result: any = await service.resendInvite(T, 'u1', ADMIN);
      expect(result.inviteUrl).toBeNull();
      expect(result.inviteUrlErrorCode).toBe('INVITE_LINK_UNAVAILABLE');
      expect(result.inviteUrlError).toBe(GENERIC);
      expect(JSON.stringify(result)).not.toMatch(/APP_URL/);
    });

    it('resendInvite asked for operator detail keeps it', async () => {
      const { service } = unlinked(
        build({ existing: [{ id: 'u1', tenantId: T, email: 'p@acme.test', status: UserStatus.INVITED }] }),
      );
      const result: any = await service.resendInvite(T, 'u1', ADMIN, { operatorDetail: true });
      expect(result.inviteUrlError).toMatch(/APP_URL/);
    });

    it('with APP_URL set there is a link and no error field', async () => {
      const { service } = build();
      const result: any = await invite(service);
      expect(result.inviteUrl).toMatch(/^https:\/\/app\.example\.test\/reset-password\?token=/);
      expect(result).not.toHaveProperty('inviteUrlError');
    });
  });
});
