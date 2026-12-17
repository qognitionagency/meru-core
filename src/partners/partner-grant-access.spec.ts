/**
 * ADR 0028 Release B2 (D3, D5, D7, D13.2, D13.3, §7 rows 4, 10, 11, 13, 14,
 * 36, 61, 101): a partner principal against firm routes, with and without a
 * firm-granted access, written FAILING FIRST by Owen.
 *
 * Skipped by default so `npm test` stays green. Run with
 *   PARTNER_CONTRACT=B2 npx jest partner-
 *   PARTNER_CONTRACT=all npx jest partner-
 * When Release B2 lands, delete the `describeRelease('B2')` gates.
 *
 * Classes are found by the names the ADR gives them (`PartnerPrincipalGuard`,
 * `GrantAuditInterceptor`, `@PartnerSelfService()`, `@NotUnderGrant()`),
 * searched for across src, never by an invented file path.
 *
 * Status codes are D13.2's: a partner on a firm route with no grant is 404
 * MER-RES-0001 (uniformity, not disclosure); a dead grant is 404; an expired
 * grant token is 401 from JwtStrategy. Where the grant sits is D13.3: guards
 * read `request.user.impersonatedBy.grantId`; after the binding, everything
 * reads `TenantStore.grant`.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { lastValueFrom, of } from 'rxjs';
import { CrmController } from '../crm/crm.controller';
import { IamController } from '../iam/iam.controller';
import { ImpersonationReadOnlyGuard } from '../iam/guards/impersonation-read-only.guard';
import { AuditService } from '../audit/audit.service';
import { AllExceptionsFilter } from '../core/filters/http-exception.filter';
import { TenantContext } from '../core/tenancy/tenant-context';
import { StorageService } from '../storage/storage.service';

const releases = (process.env.PARTNER_CONTRACT ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const describeRelease = (release: string) =>
  releases.includes(release) || releases.includes('all') ? describe : describe.skip;

const SRC = path.resolve(__dirname, '..');
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}
/** The export the ADR names, wherever Luke puts it; undefined when it does not exist yet. */
function findExport(name: string): any {
  const re = new RegExp(`export\\s+(?:abstract\\s+)?(?:class|function|const)\\s+${name}\\b`);
  for (const file of sourceFiles(SRC)) {
    if (re.test(fs.readFileSync(file, 'utf8'))) return require(file)[name];
  }
  return undefined;
}
/** A handler found by its route, so no handler name is assumed. */
function handlerFor(controller: Function, method: number, routePath: string): Function {
  const proto = (controller as any).prototype;
  const name = Object.getOwnPropertyNames(proto).find(
    (n) =>
      typeof proto[n] === 'function' &&
      Reflect.getMetadata('method', proto[n]) === method &&
      Reflect.getMetadata('path', proto[n]) === routePath,
  );
  if (!name) throw new Error(`no handler for ${routePath} on ${controller.name}`);
  return proto[name];
}
const GET = 0;
const POST = 1;

function ctx(controller: Function, handler: Function, req: Record<string, unknown>): any {
  return {
    getClass: () => controller,
    getHandler: () => handler,
    getType: () => 'http',
    getArgs: () => [req, {}],
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
  };
}
/** Refused = the guard returned false (Nest answers 403) or threw an HttpException with that status. */
async function statusOf(run: () => unknown): Promise<number> {
  return (await outcome(run)).status;
}
async function outcome(run: () => unknown): Promise<{ status: number; code?: string }> {
  try {
    const ok = await run();
    return ok === false ? { status: 403, code: '(guard returned false, no code)' } : { status: 200 };
  } catch (err) {
    if (err instanceof HttpException) {
      const body: any = err.getResponse();
      return { status: err.getStatus(), code: body?.code ?? body?.error?.code };
    }
    throw err;
  }
}

const P1 = '00000000-0000-4000-8000-0000000000a1';
const F1 = '00000000-0000-4000-8000-0000000000f1';
const GRANT = '00000000-0000-4000-8000-00000000c0de';

const partnerSupport = { id: 'u-p1t', tenantId: P1, email: 'support@partner.example', roles: ['partner_support'] };
const firmStaff = { id: 'u-f1s', tenantId: F1, email: 'staff@firm.example', roles: ['staff'] };
const platformAdmin = { id: 'u-a', tenantId: 'platform', email: 'ops@meru.example', roles: ['platform_admin'] };

async function principalGuard(): Promise<any> {
  const Guard = findExport('PartnerPrincipalGuard');
  expect(Guard).toBeDefined();
  const moduleRef = await Test.createTestingModule({ providers: [Guard, Reflector] })
    .useMocker(() => ({}))
    .compile();
  return moduleRef.get(Guard);
}

describeRelease('B2')('ADR 0028 D7: PartnerPrincipalGuard denies a partner principal by default', () => {
  const getEntity = () => handlerFor(CrmController, GET, 'entities/:id');

  it('is registered as an APP_GUARD after GlobalAuthGuard (D7)', () => {
    const appModule = fs.readFileSync(path.join(SRC, 'app.module.ts'), 'utf8');
    const auth = appModule.indexOf('useClass: GlobalAuthGuard');
    const partner = appModule.indexOf('useClass: PartnerPrincipalGuard');
    expect(auth).toBeGreaterThan(-1);
    expect(partner).toBeGreaterThan(auth);
  });

  it('row 4 (D13.2): a partner principal with no grant on GET /crm/entities/:id is 404 MER-RES-0001, before any lookup', async () => {
    const guard = await principalGuard();
    const req = { method: 'GET', params: { id: F1 }, user: partnerSupport };
    expect(await outcome(() => guard.canActivate(ctx(CrmController, getEntity(), req)))).toEqual({
      status: 404,
      code: 'MER-RES-0001',
    });
  });

  it('row 4 (D13.2): a route with no id (GET /crm/entities/export) answers the same 404', async () => {
    const guard = await principalGuard();
    const req = { method: 'GET', params: {}, user: partnerSupport };
    const exportHandler = handlerFor(CrmController, GET, 'entities/export');
    expect(await outcome(() => guard.canActivate(ctx(CrmController, exportHandler, req)))).toEqual({
      status: 404,
      code: 'MER-RES-0001',
    });
  });

  it('a firm user and a Meru admin on the same route are not this guard\'s concern (allowed through)', async () => {
    const guard = await principalGuard();
    for (const user of [firmStaff, platformAdmin]) {
      const req = { method: 'GET', params: { id: F1 }, user };
      expect(await statusOf(() => guard.canActivate(ctx(CrmController, getEntity(), req)))).toBe(200);
    }
  });

  it('C21: a partner principal may call a @PartnerSelfService() handler (GET /auth/profile)', async () => {
    const guard = await principalGuard();
    const req = { method: 'GET', user: partnerSupport };
    expect(
      await statusOf(() => guard.canActivate(ctx(IamController, handlerFor(IamController, GET, 'profile'), req))),
    ).toBe(200);
  });

  it('row 61 (C21): @PartnerSelfService() marks exactly the seven handlers D7 lists', () => {
    const count = (rel: string) =>
      (fs.readFileSync(path.join(SRC, rel), 'utf8').match(/@PartnerSelfService\(\)/g) ?? []).length;
    // GET /auth/profile, GET /auth/sessions, DELETE /auth/sessions/:id, POST /auth/logout-all,
    // POST /auth/mfa/setup, POST /auth/mfa/setup/verify; and PATCH /iam/users/:id (self branch).
    expect(count('iam/iam.controller.ts')).toBe(6);
    expect(count('iam/users.controller.ts')).toBe(1);
    const elsewhere = sourceFiles(SRC)
      .filter((f) => !/iam[\\/](iam|users)\.controller\.ts$/.test(f))
      .filter((f) => /@PartnerSelfService\(\)/.test(fs.readFileSync(f, 'utf8')));
    expect(elsewhere.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it.todo(
    'D13.2: "the same status, code and message the route gives for an unknown id". Bodies cannot be byte-identical ' +
      '(requestId, timestamp differ); compare status, code and message in the e2e, never the whole body',
  );
});

/** A request made with a grant session, as D5 describes the token. */
function grantRequest(method: string, routePath: string) {
  return {
    method,
    route: { path: routePath },
    url: routePath,
    params: { id: F1 },
    query: {},
    headers: { 'user-agent': 'jest' },
    ip: '203.0.113.7',
    user: {
      id: 'u-f1s', // `sub` = the subject (D5 "Use")
      tenantId: F1,
      roles: ['staff'],
      // D13.3: JwtStrategy.validate maps `ro` to readOnly and `gid`/`imp` into impersonatedBy.
      readOnly: true,
      impersonatedBy: { operatorId: 'u-p1t', operatorTenantId: P1, operatorKind: 'partner', grantId: GRANT },
    },
  };
}

/** D13.3: what TenantBindingInterceptor puts in the store after assert_live_grant(). */
const liveGrant = (scopes: string[] = ['records']) => ({
  tenantId: F1,
  grant: {
    id: GRANT,
    scopes,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    subjectUserId: 'u-f1s',
    granteeUserId: 'u-p1t',
  },
});
const underGrant = <T>(fn: () => T, scopes?: string[]): T => TenantContext.run(liveGrant(scopes) as any, fn);

async function grantInterceptor(logEvent: jest.Mock): Promise<any> {
  const Interceptor = findExport('GrantAuditInterceptor');
  expect(Interceptor).toBeDefined();
  const moduleRef = await Test.createTestingModule({
    providers: [Interceptor, Reflector, { provide: AuditService, useValue: { logEvent } }],
  })
    .useMocker(() => ({}))
    .compile();
  return moduleRef.get(Interceptor);
}

describeRelease('B2')('ADR 0028 D5: reads under a live grant are allowed and logged, fail closed', () => {
  const getEntity = () => handlerFor(CrmController, GET, 'entities/:id');

  it('rows 10, 15: access_grant.used is written BEFORE the handler runs, then access_grant.result', async () => {
    const order: string[] = [];
    const logEvent = jest.fn(async (e: unknown) => {
      order.push(JSON.stringify(e).includes('access_grant.result') ? 'result' : JSON.stringify(e).includes('access_grant.used') ? 'used' : 'other');
    });
    const interceptor = await grantInterceptor(logEvent);
    const next = {
      handle: jest.fn(() => {
        order.push('handler');
        return of({ id: 'rec-1' });
      }),
    };
    const out = await underGrant(async () =>
      lastValueFrom(await interceptor.intercept(ctx(CrmController, getEntity(), grantRequest('GET', '/crm/entities/:id')), next)),
    );
    expect(out).toBeDefined();
    expect(order.filter((o) => o !== 'other')).toEqual(['used', 'handler', 'result']);
  });

  it('row 14: if access_grant.used cannot be written, 503 and the handler never runs', async () => {
    const logEvent = jest.fn(async () => {
      throw new Error('audit unavailable');
    });
    const interceptor = await grantInterceptor(logEvent);
    const next = { handle: jest.fn(() => of({ id: 'rec-1' })) };
    const status = await statusOf(() =>
      underGrant(async () =>
        lastValueFrom(await interceptor.intercept(ctx(CrmController, getEntity(), grantRequest('GET', '/crm/entities/:id')), next)),
      ),
    );
    expect(status).toBe(503);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('row 62: if access_grant.result cannot be written, 503 and the body is discarded', async () => {
    let calls = 0;
    const logEvent = jest.fn(async () => {
      calls += 1;
      if (calls > 1) throw new Error('audit unavailable');
    });
    const interceptor = await grantInterceptor(logEvent);
    const next = { handle: jest.fn(() => of({ id: 'rec-1', name: 'Applicant' })) };
    const status = await statusOf(() =>
      underGrant(async () =>
        lastValueFrom(await interceptor.intercept(ctx(CrmController, getEntity(), grantRequest('GET', '/crm/entities/:id')), next)),
      ),
    );
    expect(status).toBe(503);
  });

  it.todo(
    'row 13b (D13.2): a revoked or swept grant whose token is still alive is 404 MER-RES-0001 on every route, mapped ' +
      'by TenantBindingInterceptor from an app.assert_live_grant() failure. Needs M3\'s function: a DB-backed case ' +
      '(rls:verify on meru-dev), not jest. Row 13a (401 MER-AUTH-0002 on token expiry) is passport-jwt behaviour today',
  );
  it.todo(
    'D13.3: TenantStore.grant.id differing from the token\'s grantId is 401 MER-AUTH-0003 from the binding. Needs the ' +
      'binding\'s grant-pool read to be stubbable; name its seam and this becomes a test',
  );
});

describeRelease('B2')('ADR 0028 D5: a grant session cannot write or bulk-read', () => {
  it('row 11: POST under a grant is 403 MER-AUTH-0017 before the handler (passes today through ImpersonationReadOnlyGuard)', async () => {
    const guard = new ImpersonationReadOnlyGuard();
    const create = handlerFor(CrmController, POST, 'entities');
    let code: unknown;
    try {
      guard.canActivate(ctx(CrmController, create, grantRequest('POST', '/crm/entities')));
    } catch (err: any) {
      code = err?.getResponse?.()?.code;
      expect(err.getStatus()).toBe(403);
    }
    expect(code).toBe('MER-AUTH-0017');
  });

  it('rows 36, C22: every export route carries @NotUnderGrant() (payments export included: it postdates the ADR)', () => {
    const marked = (rel: string, decorator: RegExp) => {
      const text = fs.readFileSync(path.join(SRC, rel), 'utf8');
      const at = text.search(decorator);
      expect(at).toBeGreaterThan(-1);
      // The marker sits in the same decorator block, above the route decorator.
      const block = text.slice(Math.max(0, text.lastIndexOf('\n\n', at)), at);
      return /@NotUnderGrant\(\)/.test(block) || /@NotUnderGrant\(\)/.test(text.slice(at, text.indexOf('async ', at)));
    };
    expect(marked('crm/crm.controller.ts', /@Get\('entities\/export'\)/)).toBe(true);
    expect(marked('audit/audit.controller.ts', /@Post\('logs\/export'\)/)).toBe(true);
    expect(marked('analytics/analytics.controller.ts', /@Post\('reports\/:id\/export'\)/)).toBe(true);
    expect(marked('billing/payments.controller.ts', /@Get\('export'\)/)).toBe(true);
  });

  it('D13.3: StorageService.signedReadUrl refuses while TenantStore.grant is set, even with the documents scope', async () => {
    const storage: any = Object.create(StorageService.prototype);
    storage.drivers = {
      forFile: () => ({ getPresignedUrl: async () => 'https://signed.example/object' }),
      forTenant: async () => ({ getPresignedUrl: async () => 'https://signed.example/object' }),
    };
    const key = `tenants/${F1}/documents/passport.pdf`;
    await expect(underGrant(() => storage.signedReadUrl(F1, key, 's3'), ['records', 'documents'])).rejects.toBeDefined();
    // Outside a grant the same call still works (the refusal is the grant, not the key).
    await expect(storage.signedReadUrl(F1, key, 's3')).resolves.toMatch(/^https:/);
  });
});

/** D13.2: the global exception filter is the one writer of access_grant.refused. */
async function filterWith(logEvent: jest.Mock): Promise<any> {
  const moduleRef = await Test.createTestingModule({
    providers: [AllExceptionsFilter, { provide: AuditService, useValue: { logEvent } }],
  })
    .useMocker(() => ({}))
    .compile();
  return moduleRef.get(AllExceptionsFilter);
}
function httpHost(req: any) {
  const sent: Array<{ status: number; body: any; at: number }> = [];
  let clock = 0;
  const res: any = {
    status: jest.fn((s: number) => ({ json: jest.fn((b: any) => sent.push({ status: s, body: b, at: ++clock })) })),
    setHeader: jest.fn(),
    header: jest.fn(),
  };
  const host: any = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }), getType: () => 'http', getArgs: () => [req, res] };
  return { host, sent, tick: () => ++clock };
}

describeRelease('B2')('ADR 0028 D13.2: refusals under a grant are recorded by the exception filter (row 101)', () => {
  const { ForbiddenException } = require('@nestjs/common');
  const refusal = () => new ForbiddenException({ code: 'MER-AUTH-0017', message: 'This session is read-only.' });

  it('a 4xx under a grant writes access_grant.refused, bound to the firm, BEFORE the response is written', async () => {
    let wroteAt = 0;
    let tick = () => 0;
    const logEvent = jest.fn(async () => {
      wroteAt = tick();
    });
    const filter = await filterWith(logEvent);
    const h = httpHost(grantRequest('POST', '/crm/entities'));
    tick = h.tick;
    await underGrant(async () => filter.catch(refusal(), h.host));
    expect(JSON.stringify(logEvent.mock.calls)).toContain('access_grant.refused');
    expect(JSON.stringify(logEvent.mock.calls)).toContain(F1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].status).toBe(403);
    expect(wroteAt).toBeGreaterThan(0);
    expect(wroteAt).toBeLessThan(h.sent[0].at);
  });

  it('row 101: if that audit write fails, 503 MER-SRV-0002 and the refusal body is not sent', async () => {
    const logEvent = jest.fn(async () => {
      throw new Error('audit unavailable');
    });
    const filter = await filterWith(logEvent);
    const h = httpHost(grantRequest('POST', '/crm/entities'));
    await underGrant(async () => filter.catch(refusal(), h.host));
    expect(logEvent).toHaveBeenCalled();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].status).toBe(503);
    expect(JSON.stringify(h.sent[0].body)).toContain('MER-SRV-0002');
    expect(JSON.stringify(h.sent[0].body)).not.toContain('MER-AUTH-0017');
  });

  it('a 4xx WITHOUT a grant writes no access_grant entry (baseline today; must stay true)', async () => {
    const logEvent = jest.fn(async () => undefined);
    const filter = await filterWith(logEvent);
    const req = { ...grantRequest('GET', '/crm/entities/:id'), user: { id: 'u-f1s', tenantId: F1, roles: ['staff'] } };
    const h = httpHost(req);
    await filter.catch(refusal(), h.host);
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain('access_grant');
  });

  it.todo(
    'D13.2 wiring: main.ts registers the filter with `new AllExceptionsFilter()`, outside DI, so it cannot reach ' +
      'AuditService today. It must move to APP_FILTER (or app.get) and catch() must become async; api/index.js mirrors ' +
      'main.ts by hand. Assert the registration once Luke picks one',
  );
});
