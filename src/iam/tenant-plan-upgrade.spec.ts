import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DataSource } from 'typeorm';
import { PolicyGuard } from './guards/policy.guard';
import { NoImpersonationGuard } from './guards/no-impersonation.guard';
import { VerticalPolicyService } from '../core/verticals/vertical-policy.service';
import { TenantProvisioningController } from './tenant-provisioning.controller';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { TenancyService } from '../core/tenancy/tenancy.service';
import { TenantContext } from '../core/tenancy/tenant-context';
import { TenantPlan, TenantStatus, VerticalType } from './entities/tenant.entity';

/**
 * `PATCH /tenants/:id/upgrade` had no `@Roles` and no `runAsGod`: any signed-
 * in member of a firm could set their own firm's plan, unaudited, and an
 * operator could not reach any other firm (RLS on `tenants` hid the row).
 *
 * Operator ruling (2026-12-17): the partner bills the firm and Meru bills the
 * partner; a firm does not set its own plan. platform_admin only, the change
 * inside `runAsGod` with a CRITICAL row under the target written first, and
 * the row records old plan, new plan and actor.
 */
describe('PATCH /tenants/:id/upgrade — platform_admin only, audited God View', () => {
  describe('role gate (real PolicyGuard, real Reflector, the real handler)', () => {
    const guard = () =>
      new PolicyGuard(
        new Reflector(),
        { getPolicy: jest.fn() } as unknown as VerticalPolicyService,
        { query: jest.fn() } as unknown as DataSource,
      );
    const ctx = (user: unknown) =>
      ({
        getHandler: () => TenantProvisioningController.prototype.upgradePlan,
        getClass: () => TenantProvisioningController,
        switchToHttp: () => ({ getRequest: () => ({ user, ip: '203.0.113.20' }) }),
      }) as any;

    it.each([['staff'], ['firm_admin'], ['client']])('refuses a %s token', async (role) => {
      await expect(guard().canActivate(ctx({ id: 'u-1', roles: [role] }))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('admits platform_admin', async () => {
      await expect(guard().canActivate(ctx({ id: 'op-1', roles: ['platform_admin'] }))).resolves.toBe(true);
    });

    it('refuses an impersonation session, like the other God-View writes', () => {
      const guards: unknown[] =
        Reflect.getMetadata(GUARDS_METADATA, TenantProvisioningController.prototype.upgradePlan) ?? [];
      expect(guards).toContain(NoImpersonationGuard);
    });
  });

  describe('the change', () => {
    const OPERATOR_TENANT = '00000000-0000-4000-8000-0000000000aa';
    const TARGET = '00000000-0000-4000-8000-0000000000bb';
    const req = {
      user: { id: 'op-1', tenantId: OPERATOR_TENANT, roles: ['platform_admin'] },
    } as any;
    // The immigration grant frozen at provisioning (§7.2): must survive.
    const FROZEN_MODULES = ['crm', 'cases', 'tasks', 'documents', 'payments', 'communications', 'country:AU'];

    function build() {
      const order: string[] = [];
      const row: any = {
        id: TARGET,
        vertical: VerticalType.IMMIGRATION,
        plan: TenantPlan.STARTER,
        status: TenantStatus.TRIAL,
        settings: { modules: [...FROZEN_MODULES], limits: {}, features: [] },
      };
      // RLS on `tenants`: only the row's own binding or a bypass sees it.
      const visible = () => TenantContext.isBypassed() || TenantContext.getTenantId() === TARGET;
      const tenantRepo = {
        findOne: jest.fn(async ({ where }: any) => {
          order.push(`read:${visible() ? 'visible' : 'hidden'}`);
          return where.id === TARGET && visible() ? JSON.parse(JSON.stringify(row)) : null;
        }),
        save: jest.fn(async (t: any) => {
          order.push(`save:${visible() ? 'visible' : 'hidden'}`);
          Object.assign(row, JSON.parse(JSON.stringify(t)));
          return t;
        }),
      };
      const audit = {
        logEvent: jest.fn(async (r: any) => {
          order.push('audit');
          return r;
        }),
      };
      const service = new TenantProvisioningService(
        tenantRepo as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
      );
      const controller = new TenantProvisioningController(
        service,
        new TenancyService(audit as any),
        {} as any,
      );
      return { controller, row, tenantRepo, audit, order };
    }
    const asOperator = <T>(fn: () => Promise<T>) =>
      TenantContext.run({ tenantId: OPERATOR_TENANT } as any, fn);

    it('a platform admin changes another firm\'s plan; every row CRITICAL under the target, written before any read or save', async () => {
      const { controller, row, audit, order } = build();
      await asOperator(() => controller.upgradePlan(req, TARGET, TenantPlan.PROFESSIONAL));

      expect(row.plan).toBe(TenantPlan.PROFESSIONAL);
      expect(order[0]).toBe('audit');
      expect(order.filter((o) => o !== 'audit').every((o) => o.endsWith(':visible'))).toBe(true);
      for (const [r] of audit.logEvent.mock.calls as any[]) {
        expect(r).toMatchObject({ tenantId: TARGET, userId: 'op-1', severity: 'critical' });
      }
      // The row written before the save states old plan, new plan and actor.
      const saveAt = order.indexOf('save:visible');
      const changeRow = (audit.logEvent.mock.calls as any[])
        .map(([r]) => r)
        .find((r) => /from=starter/.test(r.context.reason) && /to=professional/.test(r.context.reason));
      expect(changeRow).toBeDefined();
      expect(changeRow.context.actorId).toBe('op-1');
      expect(order.lastIndexOf('audit')).toBeLessThan(saveAt);
    });

    it('keeps the frozen module grant exactly as it was (§7.2)', async () => {
      const { controller, row } = build();
      await asOperator(() => controller.upgradePlan(req, TARGET, TenantPlan.ENTERPRISE));
      expect(row.settings.modules).toEqual(FROZEN_MODULES);
    });

    it('an unknown plan is a 400 before any audit row, read or write', async () => {
      const { controller, audit, tenantRepo } = build();
      const err = await asOperator(() =>
        controller.upgradePlan(req, TARGET, 'platinum' as TenantPlan),
      ).catch((e) => e);
      expect(err.getStatus?.()).toBe(400);
      expect(audit.logEvent).not.toHaveBeenCalled();
      expect(tenantRepo.findOne).not.toHaveBeenCalled();
    });

    it('if the audit row cannot be written, the plan does not change', async () => {
      const { controller, row, audit, tenantRepo } = build();
      audit.logEvent.mockRejectedValue(new Error('audit_logs unavailable'));
      await expect(
        asOperator(() => controller.upgradePlan(req, TARGET, TenantPlan.ENTERPRISE)),
      ).rejects.toThrow('audit_logs unavailable');
      expect(row.plan).toBe(TenantPlan.STARTER);
      expect(tenantRepo.save).not.toHaveBeenCalled();
    });
  });
});
