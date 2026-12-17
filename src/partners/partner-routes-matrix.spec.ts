/**
 * ADR 0028 Releases B0 and B2 (D6, D7, C3, D13.1, D13.4, D13.10, D13.11, §7
 * rows 1-3, 16, 27, 31, 97-99): the partner route table, its four-level role
 * matrix and the MFA gate, written FAILING FIRST by Owen.
 *
 * Skipped by default so `npm test` stays green. Run with
 *   PARTNER_CONTRACT=B0 npx jest partner-   (the MFA guard)
 *   PARTNER_CONTRACT=B2 npx jest partner-   (routes, gateways)
 *   PARTNER_CONTRACT=all npx jest partner-
 * When a release lands, delete its `describeRelease(...)` gates.
 *
 * Routes and roles below are copied from D6's tables (A4 included: PUT
 * /partner/logo became part of PUT /partner/brand). Nothing here names a
 * file or class the ADR does not: controllers are found by their
 * `@Controller` path, not by file name.
 *
 * The isolation itself (partner A cannot see partner B's firms) is enforced
 * by the database (W2, W6 on the partner login) and is proven by §7's DB rows
 * through `rls:verify` and `cross-partner.sh`, not here. These specs prove
 * the HTTP half: the right roles on the right routes, and bodies that cannot
 * carry what the contract forbids.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { HttpException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';

const releases = (process.env.PARTNER_CONTRACT ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const describeRelease = (release: string) =>
  releases.includes(release) || releases.includes('all') ? describe : describe.skip;

const SRC = path.resolve(__dirname, '..');
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

interface Route {
  method: string;
  path: string; // normalised: no leading slash, params as ':'
  handler: Function;
  controller: Function;
  file: string;
}

const norm = (p: string) =>
  p
    .split('/')
    .filter(Boolean)
    .map((seg) => (seg.startsWith(':') ? ':' : seg))
    .join('/');

/** Every route whose full path starts with `partner/`, from any controller in src. Read once, lazily. */
let routeCache: Route[] | null = null;
function partnerRoutes(): Route[] {
  return (routeCache ??= scanPartnerRoutes());
}
function scanPartnerRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/@Controller\(\s*['"`]\/?partner\b/.test(text)) continue;
    const mod = require(file);
    for (const exp of Object.values(mod)) {
      if (typeof exp !== 'function') continue;
      const base = Reflect.getMetadata('path', exp);
      if (typeof base !== 'string' || !/^\/?partner\b/.test(base)) continue;
      const proto = (exp as any).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const m = Reflect.getMetadata('method', handler);
        if (m === undefined) continue;
        const sub = Reflect.getMetadata('path', handler);
        for (const s of Array.isArray(sub) ? sub : [sub ?? '']) {
          routes.push({ method: METHODS[m], path: norm(`${base}/${s}`), handler, controller: exp as Function, file });
        }
      }
    }
  }
  return routes;
}

/** The export the ADR names, wherever Luke puts it; undefined when it does not exist yet. */
function findExport(name: string): any {
  const re = new RegExp(`export\\s+(?:abstract\\s+)?(?:class|function|const)\\s+${name}\\b`);
  for (const file of sourceFiles(SRC)) {
    if (re.test(fs.readFileSync(file, 'utf8'))) return require(file)[name];
  }
  return undefined;
}

/**
 * A stand-in for every dependency the ADR does not name. Any property is a
 * callable that records its path in `calls`; awaiting one yields another.
 */
const LIFECYCLE = new Set(['then', 'constructor', 'onModuleInit', 'onModuleDestroy', 'onApplicationBootstrap', 'onApplicationShutdown', 'beforeApplicationShutdown']);
function recorder() {
  const calls: string[] = [];
  const make = (label: string): any =>
    new Proxy(function () {}, {
      get: (_t, prop) => (typeof prop === 'symbol' || LIFECYCLE.has(prop) ? undefined : make(`${label}.${prop}`)),
      apply: (_t, _this, args) => {
        calls.push(`${label}(${args.map((a) => (typeof a === 'function' ? a.name : typeof a)).join(',')})`);
        return make(`${label}()`);
      },
    });
  return { calls, make };
}

/** Status and Meru error code of whatever a call throws (200 / undefined when it does not). */
async function outcome(run: () => unknown): Promise<{ status: number; code?: string }> {
  try {
    await run();
    return { status: 200 };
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
const F2 = '00000000-0000-4000-8000-0000000000f2';
const p1Admin = { id: 'u-p1a', tenantId: P1, email: 'admin@partner-one.example', roles: ['partner_admin'], mfaVerified: true };

/** Calls a route's handler the way Nest would, filling each parameter from `req`. */
async function invoke(route: Route, req: any, mocks: Map<unknown, unknown>) {
  const rec = recorder();
  const moduleRef = await Test.createTestingModule({ controllers: [route.controller as any] })
    .useMocker((token) => (mocks.has(token) ? mocks.get(token) : rec.make(String((token as any)?.name ?? token))))
    .compile();
  const instance: any = moduleRef.get(route.controller as any);
  const proto = (route.controller as any).prototype;
  const name = Object.getOwnPropertyNames(proto).find((n) => proto[n] === route.handler)!;
  const meta = Reflect.getMetadata('__routeArguments__', route.controller, name) ?? {};
  const ctx = {
    getClass: () => route.controller,
    getHandler: () => route.handler,
    getType: () => 'http',
    getArgs: () => [req, {}],
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
  };
  const args: unknown[] = [];
  for (const [key, a] of Object.entries<any>(meta)) {
    const type = key.split(':')[0];
    const pick = (src: any) => (a.data ? src?.[a.data] : src);
    if (key.includes('__customRouteArgs__')) args[a.index] = a.factory(a.data, ctx);
    else if (type === '0') args[a.index] = req;
    else if (type === '3') args[a.index] = pick(req.body);
    else if (type === '4') args[a.index] = pick(req.query);
    else if (type === '5') args[a.index] = pick(req.params);
    else if (type === '6') args[a.index] = pick(req.headers);
    else if (type === '11') args[a.index] = req.ip;
  }
  return instance[name](...args);
}

const rolesOf = (r: Route): string[] =>
  Reflect.getMetadata('roles', r.handler) ?? Reflect.getMetadata('roles', r.controller) ?? [];
const guardsOf = (r: Route): Function[] => [
  ...(Reflect.getMetadata('__guards__', r.controller) ?? []),
  ...(Reflect.getMetadata('__guards__', r.handler) ?? []),
];

const SA = 'partner_superadmin';
const PA = 'partner_admin';
const PS = 'partner_support';
const ALL = [SA, PA, PS];

/** D6 "Partner → firm", with A4's brand and domain routes. */
const D6: Array<[string, string, string[]]> = [
  ['GET', 'partner/firms', ALL],
  ['GET', 'partner/firms/:', ALL],
  ['GET', 'partner/usage', ALL],
  ['POST', 'partner/firms', [SA, PA]],
  ['POST', 'partner/firms/:/admin-invite', [SA, PA]],
  ['PATCH', 'partner/firms/:/suspend', [SA, PA]],
  ['PATCH', 'partner/firms/:/resume', [SA, PA]],
  ['GET', 'partner/users', [SA]],
  ['POST', 'partner/users', [SA]],
  ['PATCH', 'partner/users/:', [SA]],
  ['GET', 'partner/brand', ALL],
  ['PUT', 'partner/brand', [SA]],
  ['POST', 'partner/brand/assets', [SA]],
  ['GET', 'partner/domains', ALL],
  ['POST', 'partner/domains', [SA]],
  ['POST', 'partner/domains/:/verify', [SA]],
  ['POST', 'partner/firms/:/access-requests', ALL],
  ['GET', 'partner/access-grants', ALL],
  ['POST', 'partner/access-grants/:/session', ALL],
  // D13.1: the two roles that may create firms; partner_support is 403 (row 99).
  ['GET', 'partner/countries', [SA, PA]],
];

describeRelease('B2')('ADR 0028 D6/D7: the /partner/* route table and its roles', () => {
  const find = (method: string, p: string) => partnerRoutes().find((r) => r.method === method && r.path === p);

  it.each(D6)('%s /%s exists and names exactly the D6 partner roles', (method, p, roles) => {
    const r = find(method, p);
    expect(r).toBeDefined();
    expect([...rolesOf(r!)].sort()).toEqual([...roles].sort());
  });

  it('row 3: no /partner/* route admits a Meru admin, firm admin, staff or client', () => {
    const routes = partnerRoutes();
    expect(routes.length).toBeGreaterThan(0);
    const leaks = routes.filter((r) =>
      rolesOf(r).some((role) => ['platform_admin', 'firm_admin', 'staff', 'client'].includes(role)),
    );
    expect(leaks.map((r) => `${r.method} /${r.path}`)).toEqual([]);
  });

  it('every /partner/* route has a role decision enforced by PolicyGuard (no route open to any signed-in user)', () => {
    const routes = partnerRoutes();
    expect(routes.length).toBeGreaterThan(0);
    const { PolicyGuard } = require('../iam/guards/policy.guard');
    const open = routes.filter((r) => rolesOf(r).length === 0 || !guardsOf(r).includes(PolicyGuard));
    expect(open.map((r) => `${r.method} /${r.path}`)).toEqual([]);
  });

  it('row 27: every /partner/* route lives under src/partners (D8: the directory belongs to this ADR)', () => {
    const routes = partnerRoutes();
    expect(routes.length).toBeGreaterThan(0);
    const outside = routes.filter((r) => !r.file.startsWith(path.join(SRC, 'partners') + path.sep));
    expect(outside.map((r) => `${r.method} /${r.path} in ${path.relative(SRC, r.file)}`)).toEqual([]);
  });

  it('no route outside the D6 table is exposed under /partner (route inventory)', () => {
    const routes = partnerRoutes();
    expect(routes.length).toBeGreaterThan(0);
    const known = new Set(D6.map(([m, p]) => `${m} ${p}`));
    const extra = routes.filter((r) => !known.has(`${r.method} ${r.path}`));
    expect(extra.map((r) => `${r.method} /${r.path}`)).toEqual([]);
  });

  it('D13.10: every controller under partner/ carries @RequiresMfa() at class level', () => {
    const files = [...new Set(partnerRoutes().map((r) => r.file))];
    expect(files.length).toBeGreaterThan(0);
    const missing = files.filter((f) => {
      const text = fs.readFileSync(f, 'utf8');
      const at = text.search(/@Controller\(\s*['"`]\/?partner\b/);
      // Class-level: the decorator sits in the block above @Controller or between it and `export class`.
      const block = text.slice(Math.max(0, text.lastIndexOf('\n\n', at)), text.indexOf('export class', at));
      return !/@RequiresMfa\(\)/.test(block);
    });
    expect(missing.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it('row 1 (D13.11): GET /partner/firms asks G1.listFirms with the caller\'s own principal and returns what it gives', async () => {
    const route = partnerRoutes().find((r) => r.method === 'GET' && r.path === 'partner/firms');
    expect(route).toBeDefined();
    const Directory = findExport('PartnerDirectoryService');
    expect(Directory).toBeDefined();
    const firms = [{ id: F1, name: 'Firm One' }];
    const dir = { listFirms: jest.fn(async () => firms), getFirm: jest.fn(), allowedCountries: jest.fn() };
    const out: any = await invoke(route!, { method: 'GET', params: {}, query: {}, body: {}, headers: {}, user: p1Admin }, new Map([[Directory, dir]]));
    expect(dir.listFirms).toHaveBeenCalledTimes(1);
    expect((dir.listFirms.mock.calls[0] as any[])[0]).toMatchObject({ tenantId: P1 });
    expect(JSON.stringify(out)).toContain(F1);
  });

  it('row 2 (D13.11): GET /partner/firms/:id for a foreign or unknown firm (getFirm null) is 404 MER-RES-0001', async () => {
    const route = partnerRoutes().find((r) => r.method === 'GET' && r.path === 'partner/firms/:');
    expect(route).toBeDefined();
    const Directory = findExport('PartnerDirectoryService');
    expect(Directory).toBeDefined();
    const dir = { listFirms: jest.fn(), getFirm: jest.fn(async () => null), allowedCountries: jest.fn() };
    const req = { method: 'GET', params: { id: F2 }, query: {}, body: {}, headers: {}, user: p1Admin };
    expect(await outcome(() => invoke(route!, req, new Map([[Directory, dir]])))).toEqual({ status: 404, code: 'MER-RES-0001' });
    expect(dir.getFirm).toHaveBeenCalledWith(expect.objectContaining({ tenantId: P1 }), F2);
  });

  it.todo(
    'rows 1 and 2 in the DATABASE: P1\'s partner pool sees only P1\'s firms; F2 by id is no row. rls:verify with a ' +
      'second partner on meru-dev and cross-partner.sh in CI (D13.11); not expressible in jest',
  );
});

describeRelease('B0')('ADR 0028 D13.10: MfaVerifiedGuard and @RequiresMfa() (row 97)', () => {
  async function guardAndProbe() {
    const Guard = findExport('MfaVerifiedGuard');
    const RequiresMfa = findExport('RequiresMfa');
    expect(Guard).toBeDefined();
    expect(RequiresMfa).toBeDefined();
    class MfaProbeController {
      firms() {
        return [];
      }
    }
    RequiresMfa()(MfaProbeController);
    const rec = recorder();
    const { Reflector } = require('@nestjs/core');
    const moduleRef = await Test.createTestingModule({ providers: [Guard, Reflector] })
      .useMocker((t) => rec.make(String((t as any)?.name ?? t)))
      .compile();
    const guard: any = moduleRef.get(Guard);
    const ctx = (user: any) => ({
      getClass: () => MfaProbeController,
      getHandler: () => MfaProbeController.prototype.firms,
      getType: () => 'http',
      getArgs: () => [{ method: 'GET', user }, {}],
      switchToHttp: () => ({ getRequest: () => ({ method: 'GET', user }), getResponse: () => ({}) }),
    });
    const check = (user: any) =>
      outcome(async () => {
        if ((await guard.canActivate(ctx(user))) === false) throw new Error('guard returned false: the contract wants a coded 403');
      });
    return { check };
  }

  it('a token with amr ["pwd"] (mfaVerified false) is 403 MER-AUTH-0004', async () => {
    const { check } = await guardAndProbe();
    expect(await check({ ...p1Admin, mfaVerified: false })).toEqual({ status: 403, code: 'MER-AUTH-0004' });
  });

  it('a session verified by verifyMfaLogin (mfaVerified true) passes', async () => {
    const { check } = await guardAndProbe();
    expect(await check({ ...p1Admin, mfaVerified: true })).toEqual({ status: 200 });
  });

  it('a grant or impersonation token is never MFA-verified, even if it claims to be', async () => {
    const { check } = await guardAndProbe();
    const user = { ...p1Admin, mfaVerified: true, impersonatedBy: { operatorId: 'u-x', operatorTenantId: P1, operatorKind: 'partner', grantId: 'g' } };
    expect((await check(user)).status).toBe(403);
  });

  it.todo(
    'row 97 end to end: after a refresh of a verified session, 200; after enrolment without signing in again, 403. ' +
      'Needs IamService.issueSession and the sessions column (B0 migration AddSessionMfaVerifiedAt); a DB-backed or ' +
      'e2e case, not this guard spec',
  );
});

/** The app's global ValidationPipe settings (`src/main.ts`). */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
async function bodyErrors(route: { handler: Function; controller: Function } | undefined, body: Record<string, unknown>) {
  if (!route) throw new Error('route not found');
  const proto = (route.controller as any).prototype;
  const name = Object.getOwnPropertyNames(proto).find((n) => proto[n] === route.handler)!;
  const args = Reflect.getMetadata('__routeArguments__', route.controller, name) ?? {};
  // RouteParamtypes.BODY = 3; the key is "<type>:<index>".
  const bodyKey = Object.keys(args).find((k) => k.split(':')[0] === '3');
  expect(bodyKey).toBeDefined();
  const index = args[bodyKey!].index;
  const metatype = Reflect.getMetadata('design:paramtypes', proto, name)[index];
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return '';
  } catch (err: any) {
    const msg = err?.getResponse?.()?.message ?? err?.message ?? String(err);
    return Array.isArray(msg) ? msg.join(' | ') : String(msg);
  }
}

describeRelease('B2')('ADR 0028 D6 + ADR 0037 D1: POST /partner/firms body', () => {
  const create = () => partnerRoutes().find((r) => r.method === 'POST' && r.path === 'partner/firms');
  const valid = {
    name: 'Acme Migration',
    slug: 'acme-migration',
    plan: 'starter',
    firmAdminEmail: 'owner@acme.example',
    country: 'AU',
  };

  it('accepts {name, slug, plan, firmAdminEmail, country}', async () => {
    expect(await bodyErrors(create(), valid)).toBe('');
  });

  it('row 16: a partnerId in the body is a 400 (the firm lands under the caller\'s partner, never a chosen one)', async () => {
    expect(await bodyErrors(create(), { ...valid, partnerId: '00000000-0000-4000-8000-00000000bbbb' })).toMatch(/partnerId/);
  });

  it('ADR 0037: country is required', async () => {
    const { country: _omit, ...noCountry } = valid;
    expect(await bodyErrors(create(), noCountry)).toMatch(/country/);
  });

  it('ADR 0037: the "no country pack" exception is operator-only; a partner cannot send countryPack', async () => {
    expect(
      await bodyErrors(create(), { ...valid, country: undefined, countryPack: 'none', countryPackReason: 'Selling into NZ later' }),
    ).toMatch(/countryPack/);
  });

  it('row 98 (D13.1): createFirm with a country outside the agreement is 403 MER-TENANT-0017 and opens no transaction', async () => {
    const Gateway = findExport('PartnerProvisioningGateway');
    const Directory = findExport('PartnerDirectoryService');
    expect(Gateway).toBeDefined();
    expect(Directory).toBeDefined();
    const dir = { allowedCountries: jest.fn(async () => ['AU']), listFirms: jest.fn(), getFirm: jest.fn() };
    const rec = recorder();
    const moduleRef = await Test.createTestingModule({ providers: [Gateway] })
      .useMocker((t) => (t === Directory ? dir : rec.make(String((t as any)?.name ?? t))))
      .compile();
    const gateway: any = moduleRef.get(Gateway);
    const res = await outcome(() =>
      gateway.createFirm({ ...p1Admin, roles: ['partner_superadmin'] }, { ...valid, country: 'NZ' }),
    );
    expect(res).toEqual({ status: 403, code: 'MER-TENANT-0017' });
    expect(dir.allowedCountries).toHaveBeenCalled();
    expect(rec.calls.filter((c) => /createQueryRunner|transaction|startTransaction|insert|save/i.test(c))).toEqual([]);
  });

  it('D13.1: the error code exists as TENANT_COUNTRY_NOT_IN_AGREEMENT = MER-TENANT-0017', () => {
    const { MeruErrorCode } = require('../common/types');
    expect(MeruErrorCode?.TENANT_COUNTRY_NOT_IN_AGREEMENT).toBe('MER-TENANT-0017');
  });

  it.todo(
    'row 98, overlay and rollback: an allowed country with no active overlay is 400 MER-VAL-0006; a failing pin insert ' +
      'leaves no tenant, no invitation and an outcome entry `rolled_back`. D13.1 does not say which reader answers ' +
      '"an active overlay exists" inside createFirm (ConfigPack repository? country-pack.ts?), so a stub cannot answer ' +
      'yes and reach the transaction. Kyle or Luke: name it, and this becomes a test',
  );
});

/** Swagger response types declared on a handler, for the key-level checks. */
function responseTypes(handler: Function): Function[] {
  const meta = Reflect.getMetadata('swagger/apiResponse', handler) ?? {};
  return Object.values(meta)
    .map((m: any) => (Array.isArray(m?.type) ? m.type[0] : m?.type))
    .filter((t: unknown): t is Function => typeof t === 'function');
}
function propertyPaths(type: Function, seen = new Set<Function>(), prefix = ''): string[] {
  if (seen.has(type)) return [];
  seen.add(type);
  const names: string[] = (Reflect.getMetadata('swagger/apiModelPropertiesArray', type.prototype) ?? []).map(
    (n: string) => n.replace(/^:/, ''),
  );
  const out: string[] = [];
  for (const n of names) {
    out.push(prefix + n);
    const meta = Reflect.getMetadata('swagger/apiModelProperties', type.prototype, n) ?? {};
    const t = Array.isArray(meta.type) ? meta.type[0] : meta.type;
    if (typeof t === 'function' && ![String, Number, Boolean, Date, Object].includes(t as any)) {
      out.push(...propertyPaths(t, seen, `${prefix}${n}.`));
    }
  }
  return out;
}

describeRelease('B2')('ADR 0028 C3 and D4: what a partner response may carry', () => {
  const route = (m: string, p: string) => partnerRoutes().find((r) => r.method === m && r.path === p);

  it.each([
    ['POST', 'partner/firms'],
    ['POST', 'partner/firms/:/admin-invite'],
  ])('row 31 (C3): %s /%s declares its response type and no field can carry a link or a token', (m, p) => {
    const r = route(m, p);
    expect(r).toBeDefined();
    const types = responseTypes(r!.handler);
    expect(types.length).toBeGreaterThan(0);
    const bad = types.flatMap((t) => propertyPaths(t)).filter((k) => /url|link|token|secret|code$/i.test(k));
    expect(bad).toEqual([]);
  });

  it('D4 + operator 2026-12-17: GET /partner/firms/:id carries counts, never a person\'s name or email', () => {
    const r = route('GET', 'partner/firms/:');
    expect(r).toBeDefined();
    const keys = responseTypes(r!.handler).flatMap((t) => propertyPaths(t));
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((k) => /email|firstName|lastName|fullName|phone|users$/i.test(k))).toEqual([]);
  });

  it('D13.4: the firm detail carries counts as { staff, clients } and no per-role breakdown', () => {
    const r = route('GET', 'partner/firms/:');
    expect(r).toBeDefined();
    const keys = responseTypes(r!.handler).flatMap((t) => propertyPaths(t));
    expect(keys.some((k) => /(^|\.)staff$/.test(k))).toBe(true);
    expect(keys.some((k) => /(^|\.)clients$/.test(k))).toBe(true);
    expect(keys.filter((k) => /(^|\.)(firm_admin|platform_admin|partner_\w+)$/.test(k))).toEqual([]);
  });

  it.todo(
    'row 100 (D13.4): the partner-log mirror writes only event, grant id, firm id and name, grantee, subject ROLE, ' +
      'scopes, status, timestamps. D13.4 says "a spec asserts the mirror writer\'s field list" but names no writer; ' +
      'name the method and this becomes a field-list assertion',
  );
});
