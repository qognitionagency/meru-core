import { BadRequestException } from '@nestjs/common';
import { OperatorController } from './operator.controller';
import { TenancyService } from '../core/tenancy/tenancy.service';
import { TenantContext } from '../core/tenancy/tenant-context';

/**
 * Partner-journey simulation on dev: `PUT /tenants/:id/entitlements` answered
 * 400 "Tenant not found" for every real target tenant.
 *
 * Cause: the handler called `getPlanAllowance(id)` BEFORE `runAsGod`, so the
 * read ran on the operator's own RLS binding. `tenants` is FORCE RLS with
 * `id = app.current_tenant_id()` (migration 1753500000000), so another
 * tenant's row is invisible there and `findOne` answers null.
 *
 * The fake provisioning service below behaves like that policy: a tenant row
 * is visible only to its own binding or under a bypass (`runAsGod`). The
 * real `TenancyService` and `TenantContext` run, so the claim under test is
 * that the cross-tenant read happens inside the audited God-View path, with
 * its CRITICAL row written first and filed under the target tenant.
 */
describe('PUT /tenants/:id/entitlements — the plan read runs inside runAsGod', () => {
  const OPERATOR_TENANT = '00000000-0000-4000-8000-000000000001';
  const TARGET = '00000000-0000-4000-8000-000000000002';
  const req = {
    user: { id: 'op-1', tenantId: OPERATOR_TENANT, roles: ['platform_admin'] },
  } as any;

  function build() {
    const order: string[] = [];
    const audit = {
      logEvent: jest.fn(async (row: any) => {
        order.push(`audit:${row.tenantId}`);
        return {};
      }),
    };
    // RLS on `tenants`: own binding or bypass, nothing else.
    const visible = (id: string) =>
      TenantContext.isBypassed() || TenantContext.getTenantId() === id;
    const provisioning = {
      getPlanAllowance: jest.fn(async (id: string) => {
        order.push(`read:${id}:${visible(id) ? 'visible' : 'hidden'}`);
        if (!visible(id)) throw new BadRequestException('Tenant not found');
        return ['crm', 'documents'];
      }),
      updateEntitlementsAsOperator: jest.fn(async (id: string, modules: string[]) => {
        order.push(`write:${id}:${visible(id) ? 'visible' : 'hidden'}`);
        if (!visible(id)) throw new BadRequestException('Tenant not found');
        return {
          overage: modules.filter((m) => !['crm', 'documents'].includes(m)),
          entitlements: { modules },
        };
      }),
    };
    const controller = new OperatorController(
      provisioning as any,
      {} as any,
      {} as any,
      new TenancyService(audit as any),
      {} as any,
    );
    return { controller, audit, provisioning, order };
  }

  // The operator's request is bound to the operator's own tenant, as
  // `TenantBindingInterceptor` binds it in production.
  const asOperator = <T>(fn: () => Promise<T>) =>
    TenantContext.run({ tenantId: OPERATOR_TENANT } as any, fn);

  it('saves: the target tenant is read and written under God View, not the operator binding', async () => {
    const { controller, provisioning } = build();
    const result = await asOperator(() =>
      controller.updateEntitlements(req, TARGET, {
        modules: ['crm', 'sso'],
        reason: 'pilot comp agreed with the partner',
      } as any),
    );
    expect(result).toMatchObject({ overage: ['sso'] });
    expect(provisioning.getPlanAllowance).toHaveBeenCalledWith(TARGET);
  });

  it('no tenant read happens before a CRITICAL row, and every row is filed under the target', async () => {
    const { controller, audit, order } = build();
    await asOperator(() =>
      controller.updateEntitlements(req, TARGET, {
        modules: ['crm', 'sso'],
        reason: 'pilot comp agreed with the partner',
      } as any),
    );
    expect(order[0]).toBe(`audit:${TARGET}`);
    expect(order.filter((o) => o.startsWith('read') || o.startsWith('write'))).toEqual([
      `read:${TARGET}:visible`,
      `write:${TARGET}:visible`,
    ]);
    for (const [row] of audit.logEvent.mock.calls as any[]) {
      expect(row.tenantId).toBe(TARGET);
      expect(row.severity).toBe('critical');
      expect(row.userId).toBe('op-1');
    }
    // ADR 0009 §2.2: the override row still states the overage and reason.
    const last = (audit.logEvent.mock.calls as any[]).at(-1)[0];
    expect(last.context.reason).toMatch(/overage=\[sso\]/);
    expect(last.context.reason).toMatch(/pilot comp agreed with the partner/);
  });

  it('if the audit row cannot be written, the target tenant is never read', async () => {
    const { controller, audit, provisioning } = build();
    audit.logEvent.mockRejectedValueOnce(new Error('audit down'));
    await expect(
      asOperator(() =>
        controller.updateEntitlements(req, TARGET, {
          modules: ['crm'],
          reason: 'pilot comp agreed with the partner',
        } as any),
      ),
    ).rejects.toThrow('audit down');
    expect(provisioning.getPlanAllowance).not.toHaveBeenCalled();
    expect(provisioning.updateEntitlementsAsOperator).not.toHaveBeenCalled();
  });
});
