import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { PolicyGuard } from './guards/policy.guard';
import { VerticalPolicyService } from '../core/verticals/vertical-policy.service';
import { TenantProvisioningController } from './tenant-provisioning.controller';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { TenancyService } from '../core/tenancy/tenancy.service';

/**
 * Owen re-gate (2026-12-17): `GET /tenants/:id/stats` carried no `@Roles`,
 * and `PolicyGuard` admits any signed-in role when none is declared, so a
 * `client` could read their own firm's staff, record and document counts.
 * Own-firm stats are staff and above; another firm still needs
 * platform_admin plus `runAsGod` (checked in the handler, unchanged).
 *
 * Callers in meru-core-fe: only meru-dashboard (the operator console).
 */
describe('GET /tenants/:id/stats — staff and above', () => {
  const OWN = '00000000-0000-4000-8000-0000000000c1';
  const OTHER = '00000000-0000-4000-8000-0000000000c2';

  const guard = () =>
    new PolicyGuard(
      new Reflector(),
      { getPolicy: jest.fn() } as unknown as VerticalPolicyService,
      { query: jest.fn() } as unknown as DataSource,
    );
  const ctx = (user: unknown) =>
    ({
      getHandler: () => TenantProvisioningController.prototype.getStats,
      getClass: () => TenantProvisioningController,
      switchToHttp: () => ({ getRequest: () => ({ user, ip: '203.0.113.30' }) }),
    }) as any;

  it('refuses a client token, even for their own firm', async () => {
    await expect(guard().canActivate(ctx({ id: 'c-1', roles: ['client'] }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it.each([['staff'], ['firm_admin'], ['platform_admin']])('admits %s', async (role) => {
    await expect(guard().canActivate(ctx({ id: 'u-1', roles: [role] }))).resolves.toBe(true);
  });

  it('another firm still needs platform_admin: firm_admin of OWN asking for OTHER is refused, nothing read', async () => {
    const getTenantStats = jest.fn();
    const controller = new TenantProvisioningController(
      { getTenantStats } as unknown as TenantProvisioningService,
      { runAsGod: jest.fn() } as unknown as TenancyService,
      {} as any,
    );
    await expect(
      controller.getStats({ user: { id: 'fa-1', tenantId: OWN, roles: ['firm_admin'] } } as any, OTHER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(getTenantStats).not.toHaveBeenCalled();
  });
});
