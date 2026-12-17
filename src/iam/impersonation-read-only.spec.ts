import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtStrategy } from './strategies/jwt.strategy';
import {
  IMPERSONATION_WRITE_ALLOWLIST,
  ImpersonationReadOnlyGuard,
} from './guards/impersonation-read-only.guard';
import { GlobalAuthGuard } from '../core/auth/global-auth.guard';
import { IamController } from './iam.controller';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { MeruErrorCode } from '../common/types';
import { PlatformRole } from './enums/platform-role.enum';

/**
 * Impersonation is read-only (founder's decision, Anton's review,
 * 2026-11-18).
 *
 * An impersonation token (`imp` claim) acts as one of the firm's users so an
 * operator can see what that user sees. Before this, it could also do what
 * that user can do: every write went through as the user, and
 * `history[].triggeredBy` on a workflow transition named a practitioner for
 * an operator's action. Two changes, each in one place:
 *
 *  (a) `JwtStrategy.validate` drops `platform_admin` from `roles` whenever the
 *      token carries `imp`. Every role decision downstream — PolicyGuard,
 *      `@Roles`, the in-handler checks in `TenantProvisioningController.getStats`
 *      and `ConfigPackController.forTenant`, and therefore every `runAsGod`
 *      call site behind them — reads `req.user.roles`, so none of them can see
 *      the role under impersonation.
 *  (b) `ImpersonationReadOnlyGuard`, registered globally, refuses any request
 *      that is not GET/HEAD/OPTIONS from an impersonation token, with 403
 *      `MER-AUTH-0017`, before any route guard or handler.
 */
describe('impersonation is read-only', () => {
  const IMP = { operatorId: 'op-1', operatorTenantId: 'platform-1' };

  describe('(a) JwtStrategy never yields platform_admin under impersonation', () => {
    const strategy = new JwtStrategy(
      { getOrThrow: () => 'spec-secret-at-least-32-characters-long!!' } as any,
      { findOne: jest.fn() } as any,
      { get: jest.fn(), set: jest.fn() } as any,
    );

    it('strips platform_admin when the token carries imp', async () => {
      const user = await strategy.validate({
        sub: 'u1',
        email: 'u1@firm.test',
        tenantId: 't1',
        roles: [PlatformRole.PLATFORM_ADMIN, PlatformRole.FIRM_ADMIN],
        imp: IMP,
      } as any);
      expect(user.roles).toEqual([PlatformRole.FIRM_ADMIN]);
      expect(user.impersonatedBy).toEqual(IMP);
    });

    it('leaves an ordinary session\'s roles untouched', async () => {
      const live = new JwtStrategy(
        { getOrThrow: () => 'spec-secret-at-least-32-characters-long!!' } as any,
        {
          findOne: jest.fn(async () => ({
            id: 'sid-1',
            expiresAt: new Date(Date.now() + 60_000),
          })),
        } as any,
        { get: jest.fn(async () => undefined), set: jest.fn() } as any,
      );
      const user = await live.validate({
        sub: 'op-1',
        email: 'op@meru.test',
        tenantId: 'platform-1',
        roles: [PlatformRole.PLATFORM_ADMIN],
        sid: 'sid-1',
      } as any);
      expect(user.roles).toEqual([PlatformRole.PLATFORM_ADMIN]);
    });

    it('copes with a token whose roles claim is missing', async () => {
      const user = await strategy.validate({
        sub: 'u1',
        tenantId: 't1',
        imp: IMP,
      } as any);
      expect(user.roles).toEqual([]);
    });
  });

  describe('(b) ImpersonationReadOnlyGuard', () => {
    const guard = new ImpersonationReadOnlyGuard();
    const ctx = (method: string, user: unknown, handler = () => undefined, cls: any = class X {}) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ method, user }) }),
        getHandler: () => handler,
        getClass: () => cls,
      }) as unknown as ExecutionContext;

    const impersonated = { id: 'u1', tenantId: 't1', roles: ['staff'], impersonatedBy: IMP };
    const ordinary = { id: 'u1', tenantId: 't1', roles: ['staff'] };

    it.each(['GET', 'HEAD', 'OPTIONS', 'get'])('lets an impersonation session %s', (m) => {
      expect(guard.canActivate(ctx(m, impersonated))).toBe(true);
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post'])(
      'refuses an impersonation session %s with 403 MER-AUTH-0017',
      (m) => {
        let thrown: unknown;
        try {
          guard.canActivate(ctx(m, impersonated));
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(ForbiddenException);
        const body = (thrown as ForbiddenException).getResponse() as Record<string, unknown>;
        expect(body.code).toBe(MeruErrorCode.AUTH_READ_ONLY_SESSION);
        expect(body.code).toBe('MER-AUTH-0017');
        expect(String(body.message)).toMatch(/read-only/i);
      },
    );

    it('does not touch an ordinary session\'s writes', () => {
      expect(guard.canActivate(ctx('POST', ordinary))).toBe(true);
      expect(guard.canActivate(ctx('DELETE', ordinary))).toBe(true);
    });

    it('does not touch a request with no authenticated user (a @Public route)', () => {
      expect(guard.canActivate(ctx('POST', undefined))).toBe(true);
    });

    it('refuses a workflow transition, so history[] cannot name a practitioner for an operator', () => {
      // POST /workflows/instances/:id/transition — sign-off or not.
      expect(() => guard.canActivate(ctx('POST', impersonated))).toThrow(ForbiddenException);
    });
  });

  describe('reflection: global, ordered, and the allowlist is exact', () => {
    function appProviders(): any[] {
      // Importing AppModule runs the Joi config validation, which needs a
      // JWT_SECRET to be present. A spec-only placeholder, never a real secret.
      process.env.JWT_SECRET ??= 'spec-only-placeholder-not-a-secret-000000';
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { AppModule } = require('../app.module');
      return Reflect.getMetadata('providers', AppModule) ?? [];
    }

    it('is registered as APP_GUARD on AppModule', () => {
      const guards = appProviders().filter((p) => p?.provide === APP_GUARD);
      expect(guards.map((g) => g.useClass)).toContain(ImpersonationReadOnlyGuard);
    });

    it('runs after GlobalAuthGuard, which is what puts req.user there', () => {
      const guards = appProviders()
        .filter((p) => p?.provide === APP_GUARD)
        .map((g) => g.useClass);
      expect(guards.indexOf(GlobalAuthGuard)).toBeGreaterThanOrEqual(0);
      expect(guards.indexOf(ImpersonationReadOnlyGuard)).toBeGreaterThan(
        guards.indexOf(GlobalAuthGuard),
      );
    });

    it('allows no write at all: there is no end-impersonation route', () => {
      // Searched 2026-11-17: the only impersonation route is
      // POST /tenants/:id/impersonate (issue). An impersonation token has no
      // refresh token and no session row; it ends by expiring (15 min) or by
      // the dashboard discarding it. Nothing to allow.
      expect(IMPERSONATION_WRITE_ALLOWLIST).toEqual([]);
      expect(Object.isFrozen(IMPERSONATION_WRITE_ALLOWLIST)).toBe(true);
    });

    it('needs no allowlist entry for sign-out: POST /auth/logout is @Public', () => {
      // A @Public route never authenticates the bearer, so req.user is unset
      // and the guard passes it whatever token the caller holds.
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, IamController.prototype.logout),
      ).toBe(true);
    });
  });
});
