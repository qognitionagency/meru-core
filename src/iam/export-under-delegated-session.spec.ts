import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { of } from 'rxjs';
import { NotUnderGrantGuard } from './guards/not-under-grant.guard';
import { CrmController } from '../crm/crm.controller';
import { PaymentsController } from '../billing/payments.controller';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { TenantContext } from '../core/tenancy/tenant-context';
import { TenantBindingInterceptor } from '../core/tenancy/tenant-binding.interceptor';

/**
 * Anton, staging review 2026-12-17 (HIGH 2): `GET /payments/export` and
 * `GET /crm/entities/export` worked under an impersonation token, and the
 * export audit row named the impersonated user. A bulk read is not support
 * diagnosis. Refused under any delegated session: impersonation today, and a
 * partner grant session (ADR 0028 D5 rides the same `impersonatedBy` claim),
 * with 403 `MER-AUTH-0019`, the code ADR 0028 reserves for `@NotUnderGrant()`.
 *
 * And every audit row written during an impersonated request now carries
 * `context.impersonatedBy`, not only the IAM rows that already added it.
 */
const IMP = { operatorId: 'op-1', operatorTenantId: 'platform-1' };
const ctx = (user: any) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;

describe('exports refuse a delegated session (MER-AUTH-0019)', () => {
  const guard = new NotUnderGrantGuard();

  it('refuses an impersonation token with 403 MER-AUTH-0019', () => {
    let err: any;
    try {
      guard.canActivate(ctx({ id: 'u1', tenantId: 't1', roles: ['staff'], impersonatedBy: IMP }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'MER-AUTH-0019' });
  });

  it('refuses a grant session (the same claim, with a grantId)', () => {
    expect(() =>
      guard.canActivate(ctx({ id: 'u1', roles: ['staff'], impersonatedBy: { ...IMP, grantId: 'g-1' } })),
    ).toThrow(ForbiddenException);
  });

  it('passes the account holder\'s own session', () => {
    expect(guard.canActivate(ctx({ id: 'u1', tenantId: 't1', roles: ['staff'] }))).toBe(true);
  });

  it.each([
    ['GET /crm/entities/export', CrmController.prototype.exportEntities],
    ['GET /payments/export', (PaymentsController.prototype as any).exportLedger],
  ])('%s carries the guard', (_n, handler) => {
    const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, handler) ?? [];
    expect(guards).toContain(NotUnderGrantGuard);
  });
});

describe('every audit row written under impersonation names the operator', () => {
  function repo() {
    const saved: any[] = [];
    const txRepo = {
      findOne: async () => null,
      create: (x: any) => x,
      save: async (x: any) => (saved.push(x), x),
    };
    const em = { query: async () => [], getRepository: () => txRepo };
    return { saved, repo: { manager: { transaction: async (fn: any) => fn(em) } } };
  }
  const event = { tenantId: 't1', userId: 'u1', action: AuditAction.EXPORT, entityType: 'payment', entityId: 'ledger' };

  it('the binding interceptor records the signed impersonation claim for the request', async () => {
    const seen: any[] = [];
    await TenantContext.run({}, async () => {
      new TenantBindingInterceptor()
        .intercept(
          { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't1', impersonatedBy: IMP } }) }) } as any,
          { handle: () => of(seen.push(TenantContext.get()?.impersonatedBy)) },
        )
        .subscribe();
    });
    expect(seen).toEqual([IMP]);
  });

  it('logEvent stamps context.impersonatedBy from the request, keeping what the caller wrote', async () => {
    const { saved, repo: r } = repo();
    const audit = new AuditService(r as any);
    await TenantContext.run({ tenantId: 't1', impersonatedBy: IMP }, async () => {
      await audit.logEvent({ ...event, context: { event: 'payments.exported' } });
      await audit.logEvent({ ...event, context: { impersonatedBy: { operatorId: 'kept', operatorTenantId: 'p' } } });
    });
    expect(saved[0].context).toEqual({ event: 'payments.exported', impersonatedBy: IMP });
    expect(saved[1].context.impersonatedBy.operatorId).toBe('kept');
  });

  // Owen, 2026-12-17: a guard runs before TenantBindingInterceptor, so an
  // audit row a guard wrote had no impersonatedBy. The claim now enters the
  // request's ALS store where the token is read (JwtStrategy.validate, inside
  // the global auth guard, ahead of every other guard).
  it('the token reader puts the imp claim in the store, so a row written by a later guard carries it', async () => {
    const { JwtStrategy } = jest.requireActual('./strategies/jwt.strategy');
    const strategy = new JwtStrategy(
      { getOrThrow: () => 'x'.repeat(40), get: () => 'x'.repeat(40) } as any,
      { findOne: jest.fn() } as any,
      { get: jest.fn(), set: jest.fn() } as any,
    );
    const { saved, repo: r } = repo();
    const audit = new AuditService(r as any);
    await TenantContext.run({}, async () => {
      await strategy.validate({ sub: 'u1', tenantId: 't1', roles: ['staff'], imp: IMP } as any);
      // What a guard does next, before any interceptor has run.
      await audit.logEvent({ ...event, context: { event: 'guard.refused' } });
    });
    expect(saved[0].context).toEqual({ event: 'guard.refused', impersonatedBy: IMP });
  });

  it('an ordinary session gets no impersonatedBy key', async () => {
    const { saved, repo: r } = repo();
    await TenantContext.run({ tenantId: 't1' }, () => new AuditService(r as any).logEvent({ ...event }));
    expect(saved[0].context).toEqual({});
  });
});
