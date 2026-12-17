import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import * as crypto from 'crypto';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { TenantSignupInvite } from './entities/tenant-signup-invite.entity';
import { Tenant, TenantPlan, VerticalType } from './entities/tenant.entity';
import { MeruErrorCode } from '../common/types';

/**
 * DEF-1 — `POST /tenants/signup` no longer accepts an unauthenticated caller
 * with no invite. Unauthenticated `POST /tenants/signup` with `{}` used to
 * clear auth entirely and reach DTO validation (`MER-VAL-0001`), proving
 * anyone could self-provision a TRIAL tenant and a `firm_admin` login with a
 * caller-supplied password — the same defect class `POST /auth/register` was
 * removed for on 2026-09-04, one controller over.
 *
 * `TenantProvisioningService.createTenant` runs the whole redemption +
 * tenant-creation flow inside one DB transaction via a hand-rolled
 * `QueryRunner`, so these tests fake that runner rather than a repository —
 * the property under test is the atomic
 * `UPDATE ... WHERE "usedAt" IS NULL ... RETURNING *`, which a plain
 * find-then-save mock cannot exercise honestly.
 */
describe('TenantProvisioningService — signup invite gate (DEF-1)', () => {
  const hash = (token: string) =>
    crypto.createHash('sha256').update(token).digest('hex');

  const RAW_TOKEN = 'a-raw-invite-token';

  function makeInviteRow(
    over: Partial<TenantSignupInvite> = {},
  ): TenantSignupInvite {
    return {
      id: 'invite-1',
      email: 'owner@newfirm.example',
      tokenHash: hash(RAW_TOKEN),
      allowedSlug: null,
      allowedVertical: null,
      allowedPlan: null,
      allowedCountry: null,
      firmName: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      usedAt: null,
      issuedBy: 'platform-admin-1',
      createdAt: new Date(),
      ...over,
    };
  }

  /**
   * Fakes `DataSource.createQueryRunner()` closely enough to exercise the
   * real redemption SQL shape: a WHERE/andWhere-accumulated params object
   * matched against one in-memory invite row, mutated in place by `.set()`
   * only when the row still qualifies — the same semantics an atomic
   * `UPDATE ... WHERE usedAt IS NULL ... RETURNING *` has in Postgres.
   */
  function makeDataSource(invite: TenantSignupInvite | null, existingTenant: unknown = null) {
    let params: Record<string, unknown> = {};
    let setPatch: Record<string, unknown> = {};

    const qb: any = {
      update: jest.fn(() => qb),
      set: jest.fn((patch: Record<string, unknown>) => {
        setPatch = patch;
        return qb;
      }),
      where: jest.fn((_sql: string, p: Record<string, unknown> = {}) => {
        Object.assign(params, p);
        return qb;
      }),
      andWhere: jest.fn((_sql: string, p: Record<string, unknown> = {}) => {
        Object.assign(params, p);
        return qb;
      }),
      returning: jest.fn(() => qb),
      execute: jest.fn(async () => {
        if (
          !invite ||
          invite.tokenHash !== params.tokenHash ||
          invite.usedAt ||
          invite.expiresAt <= (params.now as Date)
        ) {
          return { raw: [] };
        }
        Object.assign(invite, setPatch);
        return { raw: [{ ...invite }] };
      }),
    };

    const manager = {
      findOne: jest.fn(async (entity: unknown) =>
        entity === Tenant ? existingTenant : null,
      ),
      create: jest.fn((_entity: unknown, data: unknown) => ({ ...(data as object) })),
      save: jest.fn(async (_entity: unknown) => _entity),
      createQueryBuilder: jest.fn(() => qb),
      // ADR 0037: no country packs in this harness, so no country is chosen.
      find: jest.fn(async () => []),
    };

    const queryRunner = {
      connect: jest.fn(async () => undefined),
      startTransaction: jest.fn(async () => undefined),
      commitTransaction: jest.fn(async () => undefined),
      rollbackTransaction: jest.fn(async () => undefined),
      release: jest.fn(async () => undefined),
      manager,
    };

    return {
      dataSource: { createQueryRunner: jest.fn(() => queryRunner) },
      queryRunner,
    };
  }

  function makeService(opts: {
    invite: TenantSignupInvite | null;
    existingTenant?: unknown;
    inviteRepoSave?: jest.Mock;
  }) {
    const { dataSource, queryRunner } = makeDataSource(
      opts.invite,
      opts.existingTenant,
    );
    const mailService = {
      sendWelcome: jest.fn().mockResolvedValue({ delivered: true }),
      sendTenantSignupInvite: jest.fn().mockResolvedValue({ delivered: true }),
      signupInviteUrl: jest.fn(
        (t: string) => `https://app.immistack.com/onboarding?token=${t}`,
      ),
    };
    const auditService = { logEvent: jest.fn().mockResolvedValue(undefined) };
    const tenantSignupInviteRepo = {
      create: jest.fn((data: unknown) => data),
      save: opts.inviteRepoSave ?? jest.fn().mockResolvedValue(undefined),
      // The preview's read-only lookup by digest (ADR 0037, 2026-12-18).
      findOne: jest.fn(async ({ where }: any) =>
        opts.invite && opts.invite.tokenHash === where?.tokenHash ? { ...opts.invite } : null,
      ),
    };
    (dataSource as any).manager = queryRunner.manager;

    const service = new TenantProvisioningService(
      undefined as never, // tenantRepo — unused; queryRunner.manager stands in
      undefined as never, // userRepo
      undefined as never, // tenantSettingRepo
      tenantSignupInviteRepo as never,
      dataSource as never,
      undefined as never, // configService
      mailService as never,
      auditService as never,
    );

    return { service, queryRunner, mailService, auditService, tenantSignupInviteRepo };
  }

  /** Active overlay rows as `config_packs` holds them (`schema.country` marks an overlay). */
  const overlay = (code: string, vertical: string, country: string, name: string) => ({
    id: `pack-${code}`,
    code,
    name,
    vertical,
    version: '2.16.0',
    isActive: true,
    schema: { country },
  });
  const OVERLAYS = [
    overlay('au-immigration', 'immigration', 'AU', 'Australia: immigration'),
    overlay('ca-immigration', 'immigration', 'CA', 'Canada: immigration'),
    overlay('ae-grc', 'grc', 'AE', 'UAE: banking GRC'),
  ];
  function withOverlays(queryRunner: any) {
    queryRunner.manager.find = jest.fn(async (_e: unknown, opts?: any) =>
      OVERLAYS.filter((o) => !opts?.where?.vertical || o.vertical === opts.where.vertical),
    );
  }

  const baseDto = {
    name: 'New Firm',
    slug: 'newfirm',
    vertical: VerticalType.IMMIGRATION,
    plan: TenantPlan.FREE,
    firstName: 'Owner',
    lastName: 'Person',
    email: 'owner@newfirm.example',
    password: 'a-strong-password',
    token: RAW_TOKEN,
  };

  describe('mintSignupInvite', () => {
    it('stores only the SHA-256 of the token, and emails the raw token', async () => {
      const { service, tenantSignupInviteRepo, mailService } = makeService({
        invite: null,
      });

      await service.mintSignupInvite(
        { email: 'owner@newfirm.example' } as never,
        'platform-admin-1',
      );

      const saved = tenantSignupInviteRepo.create.mock.calls[0][0];
      expect(saved.tokenHash).toHaveLength(64); // hex sha256
      expect(saved.tokenHash).not.toContain(' ');
      expect(saved.issuedBy).toBe('platform-admin-1');

      const mailed = mailService.sendTenantSignupInvite.mock.calls[0][0];
      // The raw token mailed to the invitee must hash to what was stored —
      // proving it is the same token, without the test ever seeing a second
      // raw copy persisted anywhere.
      expect(hash(mailed.token)).toBe(saved.tokenHash);
    });

    it('APP_URL unset: inviteUrl is null and inviteUrlError names the variable', async () => {
      const { service, mailService } = makeService({ invite: null });
      mailService.signupInviteUrl.mockReturnValue(null as any);
      (mailService as any).linkConfigError = () => 'APP_URL is not set on this API';
      const result: any = await service.mintSignupInvite(
        { email: 'owner@newfirm.example' } as never,
        'platform-admin-1',
      );
      expect(result.inviteUrl).toBeNull();
      expect(result.inviteUrlError).toMatch(/APP_URL/);
    });

    it('returns the raw token and its link to the platform_admin caller', async () => {
      // The operator recovery path. Without this the token exists in exactly
      // one place — the body of an email nobody in this system can read back —
      // so a message that is slow, filtered or misrouted leaves the recipient
      // permanently unable to onboard and the operator with nothing to resend.
      // The caller is already platform_admin and already through runAsGod with
      // a CRITICAL audit entry written first; they could simply mint another.
      const { service, tenantSignupInviteRepo } = makeService({ invite: null });

      const result = await service.mintSignupInvite(
        { email: 'owner@newfirm.example' } as never,
        'platform-admin-1',
      );

      const saved = tenantSignupInviteRepo.create.mock.calls[0][0] as {
        tokenHash: string;
      };
      // Same token as the one that was stored, hashed — not a second one.
      expect(hash(result.token)).toBe(saved.tokenHash);
      expect(result.inviteUrl).toContain(result.token);
      // …and the link goes to a route that exists. `/signup` does not exist in
      // the ImmiStack app; the wizard is at `app/(auth)/onboarding`, so every
      // invite built against `/signup` was a 404 the operator saw reported as
      // `delivered: true`.
      expect(result.inviteUrl).toContain('/onboarding?token=');
      expect(result.inviteUrl).not.toContain('/signup?');
    });

    it('reports whether the email actually went out, rather than assuming', async () => {
      const { service, mailService } = makeService({ invite: null });
      mailService.sendTenantSignupInvite.mockResolvedValueOnce({
        delivered: false,
      });

      const result = await service.mintSignupInvite(
        { email: 'owner@newfirm.example' } as never,
        'platform-admin-1',
      );

      // The invite is valid either way; the operator needs to know whether to
      // hand over the link themselves. Same reporting `IamService.inviteUser`
      // already does with `inviteSent`.
      expect(result.delivered).toBe(false);
      expect(result.token).toBeTruthy();
    });
  });

  describe('redemption via createTenant', () => {
    it('refuses an unknown token with one generic code, not a distinguishing message', async () => {
      const { service, queryRunner } = makeService({ invite: null });

      const attempt = service.createTenant({ ...baseDto, token: 'nope' } as never);

      await expect(attempt).rejects.toBeInstanceOf(HttpException);
      await expect(attempt.catch((e) => e)).resolves.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: expect.objectContaining({
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        }),
      });
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunner.manager.save).not.toHaveBeenCalled();
    });

    it('refuses an already-used token — the atomic burn, not a second read', async () => {
      const invite = makeInviteRow({ usedAt: new Date() });
      const { service } = makeService({ invite });

      await expect(service.createTenant({ ...baseDto } as never)).rejects.toMatchObject(
        {
          response: expect.objectContaining({
            code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
          }),
        },
      );
    });

    it('refuses an expired token', async () => {
      const invite = makeInviteRow({ expiresAt: new Date(Date.now() - 1000) });
      const { service } = makeService({ invite });

      await expect(service.createTenant({ ...baseDto } as never)).rejects.toMatchObject(
        {
          response: expect.objectContaining({
            code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
          }),
        },
      );
    });

    it('refuses when the request email does not match the invite — and the burn rolls back', async () => {
      const invite = makeInviteRow({ email: 'someone-else@example.test' });
      const { service, queryRunner } = makeService({ invite });

      await expect(
        service.createTenant({ ...baseDto } as never),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        }),
      });

      // A real Postgres ROLLBACK undoes the UPDATE along with everything
      // else in the transaction, so the token is NOT actually spent by a
      // caller who mistyped the request email — they can retry with the
      // same link. This fake queryRunner does not model rollback undoing an
      // in-memory mutation (there is no real transaction to revert), so the
      // property under test here is only that the service calls
      // `rollbackTransaction` rather than `commitTransaction` on this path.
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
    });

    it('matches the invite email case-insensitively', async () => {
      const invite = makeInviteRow({ email: 'Owner@NewFirm.example' });
      const { service } = makeService({ invite });

      await expect(
        service.createTenant({ ...baseDto } as never),
      ).resolves.toMatchObject({ workspaceUrl: expect.any(String) });
    });

    it('rejects a request slug that disagrees with a pinned allowedSlug', async () => {
      const invite = makeInviteRow({ allowedSlug: 'pinned-slug' });
      const { service } = makeService({ invite });

      await expect(
        service.createTenant({ ...baseDto, slug: 'not-the-pinned-slug' } as never),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        }),
      });
    });

    it('rejects a request vertical that disagrees with a pinned allowedVertical', async () => {
      const invite = makeInviteRow({ allowedVertical: VerticalType.GRC });
      const { service } = makeService({ invite });

      await expect(
        service.createTenant({
          ...baseDto,
          vertical: VerticalType.IMMIGRATION,
        } as never),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        }),
      });
    });

    it('rejects a request plan that disagrees with a pinned allowedPlan', async () => {
      const invite = makeInviteRow({ allowedPlan: TenantPlan.ENTERPRISE });
      const { service } = makeService({ invite });

      await expect(
        service.createTenant({ ...baseDto, plan: TenantPlan.FREE } as never),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        }),
      });
    });

    it('takes the slug/vertical/plan from the invite when pinned, not from the client', async () => {
      const invite = makeInviteRow({
        allowedSlug: 'pinned-slug',
        allowedVertical: VerticalType.GRC,
        allowedPlan: TenantPlan.ENTERPRISE,
      });
      const { service, queryRunner } = makeService({ invite });

      await service.createTenant({
        ...baseDto,
        slug: 'pinned-slug',
        vertical: VerticalType.GRC,
        plan: TenantPlan.ENTERPRISE,
      } as never);

      const savedTenant = queryRunner.manager.save.mock.calls[0][0];
      expect(savedTenant.slug).toBe('pinned-slug');
      expect(savedTenant.vertical).toBe(VerticalType.GRC);
      expect(savedTenant.plan).toBe(TenantPlan.ENTERPRISE);
    });

    it('falls back to the client-chosen slug/vertical/plan when the invite pins none', async () => {
      const invite = makeInviteRow();
      const { service, queryRunner } = makeService({ invite });

      await service.createTenant({ ...baseDto } as never);

      const savedTenant = queryRunner.manager.save.mock.calls[0][0];
      expect(savedTenant.slug).toBe(baseDto.slug);
      expect(savedTenant.vertical).toBe(baseDto.vertical);
      expect(savedTenant.plan).toBe(baseDto.plan);
    });

    it('still refuses a taken slug with the existing (unchanged) message, not the invite-invalid code', async () => {
      const invite = makeInviteRow();
      const { service } = makeService({
        invite,
        existingTenant: { id: 'existing', slug: baseDto.slug },
      });

      const attempt = service.createTenant({ ...baseDto } as never);
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      await expect(attempt.catch((e) => e)).resolves.toMatchObject({
        message: expect.stringContaining('already taken'),
      });
    });

    it('burns the token and commits the tenant in the same transaction', async () => {
      const invite = makeInviteRow();
      const { service, queryRunner } = makeService({ invite });

      await service.createTenant({ ...baseDto } as never);

      expect(invite.usedAt).not.toBeNull();
      expect(queryRunner.commitTransaction).toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('writes a redemption audit entry attributed to the invite issuer, not an anonymous actor', async () => {
      const invite = makeInviteRow({ issuedBy: 'platform-admin-7' });
      const { service, auditService } = makeService({ invite });

      await service.createTenant({ ...baseDto } as never);

      expect(auditService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'platform-admin-7',
          entityType: 'tenant',
          context: expect.objectContaining({ signupInviteId: invite.id }),
        }),
      );
    });
  });

  describe('plan and slug pins behave like country and name (Owen, frontend gate 2026-12-18)', () => {
    it('pinned plan, body omits plan: the pin is used (no longer refused against a "free" default)', async () => {
      const invite = makeInviteRow({ allowedPlan: TenantPlan.ENTERPRISE });
      const { service, queryRunner } = makeService({ invite });
      const { plan: _p, ...noPlan } = baseDto;
      void _p;
      await service.createTenant({ ...noPlan } as never);
      expect(queryRunner.manager.save.mock.calls[0][0].plan).toBe(TenantPlan.ENTERPRISE);
    });

    it('no plan pinned, body omits plan: free, as today', async () => {
      const { service, queryRunner } = makeService({ invite: makeInviteRow() });
      const { plan: _p, ...noPlan } = baseDto;
      void _p;
      await service.createTenant({ ...noPlan } as never);
      expect(queryRunner.manager.save.mock.calls[0][0].plan).toBe(TenantPlan.FREE);
    });

    it('pinned slug, body omits slug: the pin is used', async () => {
      const invite = makeInviteRow({ allowedSlug: 'pinned-slug' });
      const { service, queryRunner } = makeService({ invite });
      const { slug: _s, ...noSlug } = baseDto;
      void _s;
      await service.createTenant({ ...noSlug } as never);
      expect(queryRunner.manager.save.mock.calls[0][0].slug).toBe('pinned-slug');
    });

    it('no slug pinned and none sent: 400 naming the field, and the invite stays usable (rolled back)', async () => {
      const { service, queryRunner } = makeService({ invite: makeInviteRow() });
      const { slug: _s, ...noSlug } = baseDto;
      void _s;
      const e = await service.createTenant({ ...noSlug } as never).catch((x) => x);
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({ code: MeruErrorCode.VALIDATION_REQUIRED_FIELD, details: { field: 'slug' } });
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
    });

    it('a pinned slug taken since minting: 409 MER-RES-0002 naming the invitation, distinct from the open-slug 400; rolled back, so the invite is not spent', async () => {
      const invite = makeInviteRow({ allowedSlug: 'pinned-slug' });
      const { service, queryRunner } = makeService({ invite, existingTenant: { id: 't-other', slug: 'pinned-slug' } });
      const { slug: _s, ...noSlug } = baseDto;
      void _s;
      const e = await service.createTenant({ ...noSlug } as never).catch((x) => x);
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({
        code: MeruErrorCode.RESOURCE_ALREADY_EXISTS,
        details: { field: 'slug', setByInvitation: true },
      });
      expect(e.getResponse().message).toMatch(/invitation/);
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
    });

    it('the slug taken between the check and the insert (unique violation): the same clear refusal, not a 500', async () => {
      const invite = makeInviteRow({ allowedSlug: 'pinned-slug' });
      const { service, queryRunner } = makeService({ invite });
      queryRunner.manager.save.mockImplementationOnce(async () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          driverError: { code: '23505', table: 'tenants' },
        });
      });
      const e = await service.createTenant({ ...baseDto, slug: 'pinned-slug' } as never).catch((x) => x);
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({ code: MeruErrorCode.RESOURCE_ALREADY_EXISTS, details: { field: 'slug' } });
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });
  });

  describe('invitation pins: allowedCountry and firmName (ADR 0037 D1, 2026-12-18)', () => {
    it('mint stores both pins; allowedCountry must name an active overlay of the pinned vertical', async () => {
      const { service, queryRunner, tenantSignupInviteRepo } = makeService({ invite: null });
      withOverlays(queryRunner);
      await service.mintSignupInvite(
        { email: 'o@firm.example', allowedVertical: VerticalType.IMMIGRATION, allowedCountry: 'AU', firmName: '  Acme Migration ' } as never,
        'pa-1',
      );
      expect(tenantSignupInviteRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ allowedCountry: 'AU', firmName: 'Acme Migration' }),
      );
    });

    it('mint refuses allowedCountry with no overlay (400 MER-VAL-0006, listing the countries) and stores nothing', async () => {
      const { service, queryRunner, tenantSignupInviteRepo } = makeService({ invite: null });
      withOverlays(queryRunner);
      const e = await service
        .mintSignupInvite({ email: 'o@firm.example', allowedVertical: VerticalType.IMMIGRATION, allowedCountry: 'NZ' } as never, 'pa-1')
        .catch((x) => x);
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({ code: 'MER-VAL-0006', details: { allowed: ['AU', 'CA'] } });
      expect(tenantSignupInviteRepo.save).not.toHaveBeenCalled();
    });

    it('mint refuses allowedCountry without allowedVertical (400) and stores nothing', async () => {
      const { service, queryRunner, tenantSignupInviteRepo } = makeService({ invite: null });
      withOverlays(queryRunner);
      const e = await service.mintSignupInvite({ email: 'o@firm.example', allowedCountry: 'AU' } as never, 'pa-1').catch((x) => x);
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({ details: { field: 'allowedVertical' } });
      expect(tenantSignupInviteRepo.save).not.toHaveBeenCalled();
    });

    it('signup: a body country that disagrees with the pin is refused with MER-TENANT-0009, and nothing commits', async () => {
      const invite = makeInviteRow({ allowedVertical: 'immigration', allowedCountry: 'AU' });
      const { service, queryRunner } = makeService({ invite });
      withOverlays(queryRunner);
      await expect(service.createTenant({ ...baseDto, country: 'CA' } as never)).rejects.toMatchObject({
        response: expect.objectContaining({ code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID }),
      });
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
    });

    it('signup: an absent body country takes the pin, and the pin row is written in the same transaction', async () => {
      const invite = makeInviteRow({ allowedVertical: 'immigration', allowedCountry: 'AU' });
      const { service, queryRunner } = makeService({ invite });
      withOverlays(queryRunner);
      await service.createTenant({ ...baseDto } as never);
      const saved = queryRunner.manager.save.mock.calls.map((c: any[]) => c[0]);
      expect(saved).toEqual(expect.arrayContaining([expect.objectContaining({ configPackId: 'pack-au-immigration' })]));
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    });

    it('signup: a body name that disagrees with firmName is refused; an absent name takes the pin', async () => {
      const refused = makeService({ invite: makeInviteRow({ firmName: 'Acme Migration' }) });
      await expect(refused.service.createTenant({ ...baseDto, name: 'Other Firm' } as never)).rejects.toMatchObject({
        response: expect.objectContaining({ code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID }),
      });
      const ok = makeService({ invite: makeInviteRow({ firmName: 'Acme Migration' }) });
      const { name: _drop, ...noName } = baseDto;
      void _drop;
      await ok.service.createTenant({ ...noName } as never);
      expect(ok.queryRunner.manager.save.mock.calls[0][0].name).toBe('Acme Migration');
    });

    it('signup: no name in the body and no firmName pin is a 400 naming the field', async () => {
      const { service } = makeService({ invite: makeInviteRow() });
      const { name: _drop, ...noName } = baseDto;
      void _drop;
      const e = await service.createTenant({ ...noName } as never).catch((x) => x);
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({ details: { field: 'name' } });
    });
  });

  describe('POST /tenants/invitations/preview (ADR 0037 D1, 2026-12-18)', () => {
    const KEYS = ['countries', 'country', 'firmName', 'vertical'];

    it('pinned country: exactly the four keys, the one overlay, never the email, slug, plan, expiry, issuer or an id', async () => {
      const invite = makeInviteRow({
        allowedVertical: 'immigration', allowedCountry: 'AU', firmName: 'Acme Migration',
        allowedSlug: 'acme', allowedPlan: TenantPlan.PRO,
      });
      const { service, queryRunner } = makeService({ invite });
      withOverlays(queryRunner);
      const out = await service.previewSignupInvite(RAW_TOKEN);
      expect(Object.keys(out).sort()).toEqual(KEYS);
      expect(out).toEqual({
        vertical: 'immigration', country: 'AU', firmName: 'Acme Migration',
        countries: [{ country: 'AU', name: 'Australia: immigration' }],
      });
      expect(JSON.stringify(out)).not.toMatch(/owner@|acme"|pro|invite-1|platform-admin|expires/i);
      expect(invite.usedAt).toBeNull();
    });

    it('vertical pinned only: that vertical\'s active overlays; nothing pinned: every overlay with its vertical', async () => {
      const a = makeService({ invite: makeInviteRow({ allowedVertical: 'immigration' }) });
      withOverlays(a.queryRunner);
      expect(await a.service.previewSignupInvite(RAW_TOKEN)).toEqual({
        vertical: 'immigration', country: null, firmName: null,
        countries: [{ country: 'AU', name: 'Australia: immigration' }, { country: 'CA', name: 'Canada: immigration' }],
      });
      const b = makeService({ invite: makeInviteRow() });
      withOverlays(b.queryRunner);
      const out = await b.service.previewSignupInvite(RAW_TOKEN);
      expect(out.countries).toEqual([
        { vertical: 'grc', country: 'AE', name: 'UAE: banking GRC' },
        { vertical: 'immigration', country: 'AU', name: 'Australia: immigration' },
        { vertical: 'immigration', country: 'CA', name: 'Canada: immigration' },
      ]);
    });

    it.each([
      ['unknown', () => makeInviteRow({ tokenHash: hash('some-other-token') }), RAW_TOKEN],
      ['spent', () => makeInviteRow({ usedAt: new Date() }), RAW_TOKEN],
      ['expired', () => makeInviteRow({ expiresAt: new Date(Date.now() - 1000) }), RAW_TOKEN],
      ['malformed (not a string)', () => makeInviteRow(), 12345 as unknown as string],
      ['malformed (empty)', () => makeInviteRow(), ''],
    ])('%s token: 404 with the one MER-TENANT-0009 body, after the same lookup', async (_label, row, token) => {
      const { service, tenantSignupInviteRepo, queryRunner } = makeService({ invite: row() });
      withOverlays(queryRunner);
      const e = await service.previewSignupInvite(token).catch((x) => x);
      expect(e.getStatus()).toBe(404);
      expect(e.getResponse()).toEqual({
        code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        message: 'This signup invite is invalid or has expired.',
      });
      // Comparable timing: every outcome does the one digest lookup.
      expect(tenantSignupInviteRepo.findOne).toHaveBeenCalledTimes(1);
    });

    it('signup refuses with the same body the preview gives (400 there, 404 here)', async () => {
      const { service } = makeService({ invite: null });
      const e = await service.createTenant({ ...baseDto } as never).catch((x) => x);
      expect(e.getResponse()).toEqual({
        code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
        message: 'This signup invite is invalid or has expired.',
      });
    });
  });

  describe('preview rate limit: 10 per source IP per 15 minutes', () => {
    const { invitationPreviewRateLimit } = require('./tenant-provisioning.controller');
    const hit = async (mw: any, ip: string) => {
      let status = 200;
      let body: any;
      const res: any = {
        headersSent: false,
        setHeader: jest.fn(),
        getHeader: jest.fn(),
        append: jest.fn(),
        status: jest.fn((s: number) => ((status = s), res)),
        send: jest.fn((b: any) => ((body = b), res)),
        json: jest.fn((b: any) => ((body = b), res)),
        end: jest.fn(),
        on: jest.fn(),
      };
      let passed = false;
      await mw({ ip, method: 'POST', headers: {}, app: { get: () => 1 } }, res, () => (passed = true));
      return { status: passed ? 200 : status, body };
    };

    it('the 11th request from one IP is a 429 MER-RATE-0001; another IP is unaffected', async () => {
      const mw = invitationPreviewRateLimit();
      for (let i = 0; i < 10; i++) expect((await hit(mw, '203.0.113.9')).status).toBe(200);
      const eleventh = await hit(mw, '203.0.113.9');
      expect(eleventh.status).toBe(429);
      expect(JSON.stringify(eleventh.body)).toMatch(/MER-RATE-0001/);
      expect((await hit(mw, '198.51.100.7')).status).toBe(200);
    });

    it('the 429 body carries a timestamp computed per response, not at limiter creation', async () => {
      jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
      try {
        const mw = invitationPreviewRateLimit();
        jest.setSystemTime(new Date('2026-06-01T12:00:00Z'));
        for (let i = 0; i < 10; i++) await hit(mw, '203.0.113.50');
        const r = await hit(mw, '203.0.113.50');
        expect(r.status).toBe(429);
        expect(r.body.meta.timestamp).toBe('2026-06-01T12:00:00.000Z');
      } finally {
        jest.useRealTimers();
      }
    });

    it('is applied to POST tenants/invitations/preview only, in IamModule', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, 'iam.module.ts'), 'utf8');
      expect(src).toMatch(/invitationPreviewRateLimit\(\)\)\s*\.forRoutes\(\{\s*path: 'tenants\/invitations\/preview',\s*method: RequestMethod\.POST/);
    });
  });
});

describe('migration 1757900000000-AddSignupInvitePins (ADR 0037 D1, 2026-12-18)', () => {
  const run = async (dir: 'up' | 'down') => {
    const { AddSignupInvitePins1757900000000: M } = require('../migrations/1757900000000-AddSignupInvitePins');
    const sql: string[] = [];
    await new M()[dir]({ query: async (q: string) => (sql.push(q.replace(/\s+/g, ' ')), []) } as any);
    return sql.join('\n');
  };

  it('up adds two nullable columns, additive only', async () => {
    const up = await run('up');
    expect(up).toMatch(/ALTER TABLE "tenant_signup_invites" ADD COLUMN IF NOT EXISTS "allowedCountry" character varying\(2\)/);
    expect(up).toMatch(/ADD COLUMN IF NOT EXISTS "firmName" character varying\(120\)/);
    expect(up).not.toMatch(/NOT NULL|DROP|RENAME/);
  });

  it('down drops exactly those two columns', async () => {
    const down = await run('down');
    expect(down).toMatch(/DROP COLUMN IF EXISTS "firmName"/);
    expect(down).toMatch(/DROP COLUMN IF EXISTS "allowedCountry"/);
  });

  it('is registered in ALL_MIGRATIONS, after M6', () => {
    const { ALL_MIGRATIONS } = require('../config/migrations');
    const names = ALL_MIGRATIONS.map((m: any) => m.name);
    expect(names.indexOf('AddSignupInvitePins1757900000000')).toBeGreaterThan(names.indexOf('AddFirmSetup1757800000000'));
  });
});
