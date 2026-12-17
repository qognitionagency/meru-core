import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '@nestjs/passport';
import request from 'supertest';
import { OperatorController } from './operator.controller';
import { TenantProvisioningController } from './tenant-provisioning.controller';
import { PlatformDocumentsController } from './platform-documents.controller';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { IamService } from './iam.service';
import { TenancyService } from '../core/tenancy/tenancy.service';
import { BrandingService } from '../tenant/services/branding.service';
import { ConnectorsService } from '../integrations/services/connectors.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PolicyGuard } from './guards/policy.guard';
import { NoImpersonationGuard } from './guards/no-impersonation.guard';
import { AllExceptionsFilter } from '../core/filters/http-exception.filter';

/**
 * Partner-journey simulation on dev: `/tenants/undefined/...` answered 500.
 *
 * A non-UUID id reached Postgres, which refuses it with 22P02 ("invalid
 * input syntax for type uuid"), and an unhandled driver error is a 500. A
 * malformed id is the caller's mistake: it must be a 400 in the standard
 * envelope, decided before any service — and so before any `runAsGod`
 * CRITICAL row — is reached.
 *
 * A real Nest HTTP stack over the three controllers that take a tenant id,
 * with the production exception filter. Guards are replaced by a stub that
 * admits a platform_admin, so the only thing under test is the id param.
 * Every service throws the error Postgres would, so a route that still lets
 * the id through answers 500 here exactly as it did on dev.
 */
describe('tenant id params — a malformed id is a 400 in the envelope, not a 500', () => {
  let app: INestApplication;
  const pgUuidError = () => {
    const e: any = new Error('invalid input syntax for type uuid: "undefined"');
    e.code = '22P02';
    return e;
  };
  const reached = jest.fn();
  // Nest probes providers for lifecycle hooks and `then`; those must read as
  // absent, every other method behaves like a service that hit Postgres.
  const notAService = new Set([
    'then', 'onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy',
    'beforeApplicationShutdown', 'onApplicationShutdown', 'constructor',
  ]);
  const failing = new Proxy(
    {},
    {
      get: (_t, prop) =>
        typeof prop !== 'string' || notAService.has(prop)
          ? undefined
          : (...args: unknown[]) => {
          reached(...args);
          throw pgUuidError();
        },
    },
  );
  const tenancy = {
    runAsGod: jest.fn(async (_a: string, _t: string, _r: string, fn: () => unknown) => {
      reached('runAsGod');
      return fn();
    }),
  };

  class AdmitOperator implements CanActivate {
    canActivate(ctx: ExecutionContext) {
      ctx.switchToHttp().getRequest().user = {
        id: 'op-1',
        tenantId: '00000000-0000-4000-8000-000000000001',
        roles: ['platform_admin'],
      };
      return true;
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TenantProvisioningController, OperatorController, PlatformDocumentsController],
      providers: [
        { provide: TenantProvisioningService, useValue: failing },
        { provide: IamService, useValue: failing },
        { provide: BrandingService, useValue: failing },
        { provide: ConnectorsService, useValue: failing },
        { provide: DocumentAccessService, useValue: failing },
        { provide: TenancyService, useValue: tenancy },
      ],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useClass(AdmitOperator)
      .overrideGuard(PolicyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(NoImpersonationGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => reached.mockClear());

  const routes: Array<[string, string, Record<string, unknown>?]> = [
    ['get', '/tenants/undefined/entitlements'],
    ['put', '/tenants/undefined/entitlements', { modules: ['crm'], reason: 'a reason long enough' }],
    ['get', '/tenants/undefined/branding'],
    ['get', '/tenants/undefined/connectors'],
    ['post', '/tenants/undefined/impersonate', { reason: 'a reason long enough' }],
    ['get', '/tenants/undefined/stats'],
    ['patch', '/tenants/undefined/suspend'],
    ['patch', '/tenants/undefined/resume'],
    ['patch', '/tenants/undefined/upgrade', { plan: 'pro' }],
    ['delete', '/tenants/undefined', { confirmSlug: 'x' }],
    ['get', '/platform/tenants/undefined/documents'],
    ['post', '/tenants/not-a-uuid/admin-invite/resend', {}],
  ];

  // Rest parameters, so `fn.length` is 0: with a fixed arity above the row
  // length, jest reads the spare parameter as a `done` callback and waits.
  it.each(routes)('%s %s → 400 envelope, no service or God-View call', async (...row) => {
    const [method, path, body] = row as [string, string, Record<string, unknown>?];
    const call = (request(app.getHttpServer()) as any)[method](path);
    const res = await (body ? call.send(body) : call);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ data: null, error: { code: expect.stringMatching(/^MER-/) } });
    expect(reached).not.toHaveBeenCalled();
  });
});
