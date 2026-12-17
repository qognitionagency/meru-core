/**
 * ADR 0035 (firm setup wizard): the route table, roles, tenant scoping and
 * M6's row-level security, written FAILING FIRST by Owen (2026-12-18).
 *
 * Skipped by default so `npm test` stays green. Run with
 *   ONBOARDING_CONTRACT=1 npx jest onboarding-
 * When the wizard's backend lands, delete the `describeContract` gate.
 *
 * Routes, roles and table names are the ADR's (D2, D3, D4, D5, D8, D10, D12,
 * D13, §6 row 1). Controllers are found by their `@Controller` path and
 * classes by the names the ADR gives them, never by an invented file path.
 * Where the ADR does not fix a seam, the case is an `it.todo` carrying the
 * question.
 *
 * Re-gated against amendment A1 (Kyle, 2026-12-18): the platform routes (D2),
 * the modules confirmation (D9), the run-route roles (D10 item 9), no reveal
 * route (D8, §8 row 25), `OnboardingService.statusFor` with stubbed readers
 * (D3, §8 row 27), the `gstRegistered` and `requiresTrue` fields (D4), and
 * M6's independence from ADR 0028 (§6 row 1) are now failing tests.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ValidationPipe } from '@nestjs/common';
import { getMetadataArgsStorage } from 'typeorm';
import { ALL_MIGRATIONS } from '../config/migrations';

const describeContract = process.env.ONBOARDING_CONTRACT === '1' ? describe : describe.skip;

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
function findExport(name: string): any {
  const re = new RegExp(`export\\s+(?:abstract\\s+)?(?:class|function|const)\\s+${name}\\b`);
  for (const file of sourceFiles(SRC)) {
    if (re.test(fs.readFileSync(file, 'utf8'))) return require(file)[name];
  }
  return undefined;
}

interface Route {
  method: string;
  path: string;
  handler: Function;
  controller: Function;
  name: string;
}
const norm = (p: string) =>
  p
    .split('/')
    .filter(Boolean)
    .map((seg) => (seg.startsWith(':') ? ':' : seg))
    .join('/');

let cache: Route[] | null = null;
/** Every route under /tenant, /integrations and /platform, from any controller in src. */
function routes(): Route[] {
  if (cache) return cache;
  const out: Route[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/@Controller\(\s*['"`]\/?(tenant|integrations|platform)\b/.test(text)) continue;
    for (const exp of Object.values(require(file))) {
      if (typeof exp !== 'function') continue;
      const base = Reflect.getMetadata('path', exp);
      if (typeof base !== 'string') continue;
      const proto = (exp as any).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const m = Reflect.getMetadata('method', handler);
        if (m === undefined) continue;
        const sub = Reflect.getMetadata('path', handler);
        for (const s of Array.isArray(sub) ? sub : [sub ?? '']) {
          out.push({ method: METHODS[m], path: norm(`${base}/${s}`), handler, controller: exp as Function, name });
        }
      }
    }
  }
  return (cache = out);
}
const find = (m: string, p: string) => routes().find((r) => r.method === m && r.path === p);
const rolesOf = (r: Route): string[] =>
  Reflect.getMetadata('roles', r.handler) ?? Reflect.getMetadata('roles', r.controller) ?? [];

const FA = 'firm_admin';

/** D2/D3/D4/D5/D8/D12: every write is firm_admin only (platform_admin only through runAsGod, D2). */
const WRITES: Array<[string, string]> = [
  ['PUT', 'tenant/profile'],
  ['POST', 'tenant/hosting/acknowledgements'],
  ['POST', 'tenant/bank-accounts'],
  ['POST', 'tenant/bank-accounts/:/replace'],
  ['POST', 'tenant/bank-accounts/:/deactivate'],
  ['POST', 'tenant/bank-accounts/:/cancel'],
  ['POST', 'tenant/onboarding/steps/modules/confirm'],
  ['POST', 'tenant/onboarding/steps/:/skip'],
  ['POST', 'tenant/onboarding/steps/:/unskip'],
  ['POST', 'tenant/onboarding/complete'],
];

describeContract('ADR 0035 D2-D12: the wizard routes and their roles (§8 row 2)', () => {
  it.each(WRITES)('%s /%s exists, admits firm_admin, and refuses staff and client', (m, p) => {
    const r = find(m, p);
    expect(r).toBeDefined();
    const roles = rolesOf(r!);
    expect(roles).toContain(FA);
    expect(roles).not.toContain('staff');
    expect(roles).not.toContain('client');
  });

  it('D3: GET /tenant/onboarding (the resume read) is firm_admin only', () => {
    const r = find('GET', 'tenant/onboarding');
    expect(r).toBeDefined();
    expect(rolesOf(r!)).toContain(FA);
    expect(rolesOf(r!)).not.toContain('staff');
    expect(rolesOf(r!)).not.toContain('client');
  });

  it('D4: GET /tenant/profile is readable by any member (it prints on documents they generate)', () => {
    const r = find('GET', 'tenant/profile');
    expect(r).toBeDefined();
    const roles = rolesOf(r!);
    expect(roles.length === 0 || (roles.includes('staff') && roles.includes('client') && roles.includes(FA))).toBe(true);
  });

  it('D8: GET /tenant/bank-accounts is firm_admin and staff (masked); never client', () => {
    const r = find('GET', 'tenant/bank-accounts');
    expect(r).toBeDefined();
    const roles = rolesOf(r!);
    expect(roles).toEqual(expect.arrayContaining([FA, 'staff']));
    expect(roles).not.toContain('client');
  });

  it('D8 (A1), §8 row 25: no reveal route is mapped in this release, and the only GET is the masked list', () => {
    const bank = routes().filter((r) => /^tenant\/bank-accounts/.test(r.path));
    expect(bank.length).toBeGreaterThan(0);
    expect(bank.filter((r) => /reveal/.test(r.path)).map((r) => `${r.method} /${r.path}`)).toEqual([]);
    expect(bank.filter((r) => r.method === 'GET').map((r) => r.path)).toEqual(['tenant/bank-accounts']);
  });

  it.each(['integrations/import/runs', 'integrations/import/runs/:', 'integrations/import/runs/:/errors.csv'])(
    'D10 item 9 (A1), §8 row 30: GET /%s exists and is firm_admin only',
    (p) => {
      const r = find('GET', p);
      expect(r).toBeDefined();
      const roles = rolesOf(r!);
      expect(roles).toContain(FA);
      expect(roles).not.toContain('staff');
      expect(roles).not.toContain('client');
      expect(roles).not.toContain('platform_admin');
    },
  );

  it('no wizard route takes a tenant id from the path (the firm is the JWT\'s)', () => {
    const wizard = routes().filter((r) => /^tenant\/(onboarding|profile|bank-accounts|hosting)/.test(r.path));
    expect(wizard.length).toBeGreaterThan(0);
    const named = wizard.filter((r) => {
      const raw = `${Reflect.getMetadata('path', r.controller)}/${Reflect.getMetadata('path', r.handler)}`;
      return /:tenantId\b|:firmId\b/.test(raw);
    });
    expect(named.map((r) => `${r.method} /${r.path}`)).toEqual([]);
  });

  it.each([
    ['GET', 'platform/tenants/:/onboarding'],
    ['PUT', 'platform/tenants/:/profile'],
  ])('D2 (A1), §8 row 33: %s /%s is platform_admin only, behind NoImpersonationGuard', (m, p) => {
    const r = find(m, p);
    expect(r).toBeDefined();
    const roles = rolesOf(r!);
    expect(roles).toContain('platform_admin');
    expect(roles).not.toContain(FA);
    const guards = [
      ...(Reflect.getMetadata('__guards__', r!.handler) ?? []),
      ...(Reflect.getMetadata('__guards__', r!.controller) ?? []),
    ].map((g: any) => g?.name ?? g?.constructor?.name);
    expect(guards).toContain('NoImpersonationGuard');
  });

  it('D2 (A1): an operator has no route to acknowledge, bank, import, skip or complete for a firm', () => {
    const op = routes().filter((r) => /^platform\/tenants\/:\/(hosting|bank-accounts|import|onboarding\/)/.test(r.path));
    expect(op.map((r) => `${r.method} /${r.path}`)).toEqual([]);
  });
});

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
async function bodyErrors(r: Route | undefined, body: Record<string, unknown>): Promise<string> {
  if (!r) throw new Error('route not found');
  const args = Reflect.getMetadata('__routeArguments__', r.controller, r.name) ?? {};
  const key = Object.keys(args).find((k) => k.split(':')[0] === '3');
  if (!key) throw new Error(`${r.method} /${r.path} takes no body`);
  const metatype = Reflect.getMetadata('design:paramtypes', (r.controller as any).prototype, r.name)[args[key].index];
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return '';
  } catch (err: any) {
    const msg = err?.getResponse?.()?.message ?? err?.message ?? String(err);
    return Array.isArray(msg) ? msg.join(' | ') : String(msg);
  }
}

describeContract('ADR 0035 D13: a firm cannot name another firm in a wizard body', () => {
  const OTHER = '00000000-0000-4000-8000-0000000000f2';
  it.each([
    ['PUT', 'tenant/profile'],
    ['POST', 'tenant/hosting/acknowledgements'],
    ['POST', 'tenant/bank-accounts'],
    ['POST', 'tenant/onboarding/steps/:/skip'],
  ])('%s /%s refuses a tenantId in the body (400, forbidNonWhitelisted)', async (m, p) => {
    expect(await bodyErrors(find(m, p), { tenantId: OTHER })).toMatch(/tenantId/);
  });

  it('D4: PUT /tenant/profile requires `version` (stale writes are 409 MER-RES-0005, D3)', async () => {
    expect(await bodyErrors(find('PUT', 'tenant/profile'), { legalName: 'Acme Migration Pty Ltd' })).toMatch(/version/);
  });

  it('D5: POST /tenant/hosting/acknowledgements requires disclosureVersion and sha256', async () => {
    const msg = await bodyErrors(find('POST', 'tenant/hosting/acknowledgements'), {});
    expect(msg).toMatch(/disclosureVersion/);
    expect(msg).toMatch(/sha256/);
  });

  it('D4 (A1): gstRegistered is optional and boolean (null = not recorded); a string is refused', async () => {
    const r = find('PUT', 'tenant/profile');
    expect(await bodyErrors(r, { gstRegistered: 'yes' })).toMatch(/gstRegistered/);
    expect(await bodyErrors(r, { gstRegistered: true })).not.toMatch(/gstRegistered/);
  });

  it('D9 (A1): the modules confirmation takes no body; a country is never accepted there', async () => {
    const r = find('POST', 'tenant/onboarding/steps/modules/confirm');
    expect(r).toBeDefined();
    const args = Reflect.getMetadata('__routeArguments__', r!.controller, r!.name) ?? {};
    expect(Object.keys(args).filter((k) => k.split(':')[0] === '3')).toEqual([]);
  });

  it('D3: a skip requires a reason', async () => {
    expect(await bodyErrors(find('POST', 'tenant/onboarding/steps/:/skip'), {})).toMatch(/reason/);
  });
});

/** A query runner that records every statement and answers nothing. */
function recordingRunner() {
  const sql: string[] = [];
  const query = jest.fn(async (q: string) => {
    sql.push(q.replace(/\s+/g, ' '));
    return [];
  });
  return { sql, runner: { query, manager: { query } } };
}
const TABLES = ['tenant_profiles', 'tenant_onboarding', 'tenant_bank_accounts', 'import_runs'];

describeContract('ADR 0035 §6 row 1 and D13: M6 AddFirmSetup and its row-level security', () => {
  const m6 = () => (ALL_MIGRATIONS as any[]).find((m) => /AddFirmSetup/.test(m?.name ?? ''));

  it('M6 is registered in ALL_MIGRATIONS with a down()', () => {
    expect(m6()).toBeDefined();
    expect(typeof m6()?.prototype?.down).toBe('function');
  });

  it.each(TABLES)('%s: ENABLE and FORCE row-level security and a tenant_isolation policy on "tenantId"', async (table) => {
    const M6 = m6();
    expect(M6).toBeDefined();
    const { sql, runner } = recordingRunner();
    await new M6().up(runner as any);
    const on = sql.filter((q) => q.includes(`"${table}"`) || q.includes(` ${table} `));
    expect(on.some((q) => /ENABLE ROW LEVEL SECURITY/i.test(q))).toBe(true);
    expect(on.some((q) => /FORCE ROW LEVEL SECURITY/i.test(q))).toBe(true);
    expect(on.some((q) => /CREATE POLICY\s+"?tenant_isolation/i.test(q) && /"tenantId"/.test(q) && /WITH CHECK/i.test(q))).toBe(true);
  });

  it('D13: no grant on tenant_bank_accounts to meru_partner or meru_grant_reader', async () => {
    const M6 = m6();
    expect(M6).toBeDefined();
    const { sql, runner } = recordingRunner();
    await new M6().up(runner as any);
    const grants = sql.filter((q) => /GRANT/i.test(q) && /tenant_bank_accounts/.test(q));
    expect(grants.filter((q) => /meru_partner|meru_grant_reader/.test(q))).toEqual([]);
  });

  it('D8: a trigger refuses UPDATE of the encrypted and identifying columns', async () => {
    const M6 = m6();
    expect(M6).toBeDefined();
    const { sql, runner } = recordingRunner();
    await new M6().up(runner as any);
    expect(sql.some((q) => /CREATE TRIGGER/i.test(q) && /tenant_bank_accounts/.test(q) && /UPDATE/i.test(q))).toBe(true);
  });

  it('§6: the four entities are registered (TenantProfile, TenantOnboarding, TenantBankAccount, ImportRun)', () => {
    const { ALL_ENTITIES } = require('../config/entities');
    const names = (ALL_ENTITIES as Function[]).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['TenantProfile', 'TenantOnboarding', 'TenantBankAccount', 'ImportRun']));
  });

  it('each entity has a "tenantId" column', () => {
    for (const name of ['TenantProfile', 'TenantOnboarding', 'TenantBankAccount', 'ImportRun']) {
      const E = findExport(name);
      expect(E).toBeDefined();
      const cols = getMetadataArgsStorage().columns.filter((c) => c.target === E).map((c) => c.propertyName);
      expect(cols).toContain('tenantId');
    }
  });

  it('§6 row 1 (A1): M6 depends on nothing in ADR 0028 (no kind, partnerId or D12 brand table)', async () => {
    const M6 = m6();
    expect(M6).toBeDefined();
    const { sql, runner } = recordingRunner();
    await new M6().up(runner as any);
    expect(sql.filter((q) => /"kind"|"partnerId"|tenant_brands|partner_/.test(q))).toEqual([]);
  });

  it('D3, §8 row 21: M6 backfills completedAt from the legacy onboardingComplete flag, and writes no settings', async () => {
    const M6 = m6();
    const { sql, runner } = recordingRunner();
    await new M6().up(runner as any);
    expect(sql.some((q) => /onboardingComplete/.test(q) && /completedAt/.test(q))).toBe(true);
    expect(sql.filter((q) => /UPDATE\s+"?tenants"?\s/i.test(q))).toEqual([]);
  });

  it('§7: M6 down() drops the four tables', async () => {
    const M6 = m6();
    const { sql, runner } = recordingRunner();
    await new M6().down(runner as any);
    for (const t of TABLES) expect(sql.some((q) => /DROP TABLE/i.test(q) && q.includes(t))).toBe(true);
  });

  it('D4 (A1): TenantProfile carries gstRegistered as a NULLABLE column (null = not recorded, never "no")', () => {
    const E = findExport('TenantProfile');
    expect(E).toBeDefined();
    const col = getMetadataArgsStorage().columns.find((c) => c.target === E && c.propertyName === 'gstRegistered');
    expect(col).toBeDefined();
    expect(col!.options.nullable).toBe(true);
    expect(col!.options.default).toBeUndefined();
  });

  it('D3: TenantOnboarding stores only what data cannot show', () => {
    const E = findExport('TenantOnboarding');
    expect(E).toBeDefined();
    const cols = getMetadataArgsStorage().columns.filter((c) => c.target === E).map((c) => c.propertyName);
    expect(cols).toEqual(
      expect.arrayContaining(['contractVersion', 'skips', 'modulesConfirmedAt', 'modulesConfirmedBy', 'hostingAcknowledgements', 'completedAt', 'completedBy']),
    );
  });

  it.todo(
    '§8 rows 2, 19, 22 (DB): as meru_app bound to F2, read and write F1\'s four tables: zero rows / refused. ' +
      'meru_partner and meru_grant_reader: permission denied on tenant_bank_accounts. rls:verify on meru-dev and ' +
      'cross-tenant.sh, not jest (A1 confirms, D13)',
  );
});

/** D4/D14 (A1): the pack schema half the profile step depends on. */
function unwrap(t: any): any {
  // Zod 4 public API: optional/default -> unwrap(), array -> element, object -> shape.
  for (let i = 0; t && i < 10; i++) {
    if (t.shape && typeof t.shape === 'object') return t;
    if (typeof t.unwrap === 'function') t = t.unwrap();
    else if (t.element) t = t.element;
    else if (t._def?.innerType) t = t._def.innerType;
    else if (t._def?.in) t = t._def.in;
    else return t;
  }
  return t;
}
describeContract('ADR 0035 D4/D14 (A1): firmSetup and requiresTrue in the pack schema', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ConfigPackSchema } = require('../../packages/config-packs/_schema/pack.schema');

  it('firmSetup.registrationSchemes[] is {scheme, label, required}', () => {
    const fs_ = unwrap(ConfigPackSchema.shape.firmSetup);
    expect(fs_?.shape).toBeDefined();
    const reg = unwrap(fs_.shape.registrationSchemes);
    expect(Object.keys(reg?.shape ?? {})).toEqual(expect.arrayContaining(['scheme', 'label', 'required']));
  });

  it('documentTemplates[].requiresTrue survives the schema (Zod strips unknown keys)', () => {
    const tpl = unwrap(ConfigPackSchema.shape.documentTemplates);
    expect(Object.keys(tpl?.shape ?? {})).toContain('requires'); // the helper reaches the template today
    expect(Object.keys(tpl?.shape ?? {})).toContain('requiresTrue');
  });

  it('§4.2 rule 1: the loader persists firmSetup (key list in upsertPack)', () => {
    const loader = fs.readFileSync(path.join(SRC, 'tenant/services/config-pack-loader.service.ts'), 'utf8');
    expect(loader).toMatch(/['"]firmSetup['"]/);
  });
});

/**
 * D3 (A1): `OnboardingService.statusFor(tenantId, manager)` holds one
 * OnboardingStepReader per key. The ADR does not say how the readers reach
 * the service, so the service is built from its own design:paramtypes: an
 * Array parameter gets the stub readers (a multi-provider token); a parameter
 * whose class has `read` gets one stub reader each; anything else a recorder.
 */
const STEP_KEYS = ['profile', 'hosting', 'team', 'brand', 'banking', 'modules', 'import', 'capture', 'finish'];
// Per D2 + A1 (and Q1/Q8 as proposed: banking skippable, hosting neither required nor skippable).
const EXPECTED: Record<string, { required: boolean; skippable: boolean }> = {
  profile: { required: true, skippable: false },
  hosting: { required: false, skippable: false },
  team: { required: false, skippable: true },
  brand: { required: false, skippable: true },
  banking: { required: false, skippable: true },
  modules: { required: true, skippable: false },
  import: { required: false, skippable: true },
  capture: { required: false, skippable: true },
};
// 'asymmetricMatch': a proxy answering it looks like a Jest matcher, so expect.anything() could never match it.
const LIFECYCLE = new Set(['then', 'constructor', 'onModuleInit', 'onModuleDestroy', 'asymmetricMatch']);
const anyDep = (): any =>
  new Proxy(function () {}, {
    get: (_t, p) => (typeof p === 'symbol' || LIFECYCLE.has(p as string) ? undefined : anyDep()),
    apply: () => Promise.resolve(null),
  });
const T1 = '00000000-0000-4000-8000-0000000000f1';
const AT = new Date('2026-12-18T01:00:00Z');

function stubReader(key: string, saved: boolean) {
  const e = EXPECTED[key] ?? { required: false, skippable: false };
  return {
    key,
    required: e.required,
    skippable: e.skippable,
    read: jest.fn(async () => ({ saved, savedAt: saved ? AT : null, savedBy: saved ? 'u-fa' : null, blockedReason: null })),
  };
}
function buildService(savedKeys: string[]): any {
  const Svc = findExport('OnboardingService');
  if (!Svc) throw new Error('OnboardingService not found');
  const readers = STEP_KEYS.map((k) => stubReader(k, savedKeys.includes(k)));
  let next = 0;
  const params: any[] = Reflect.getMetadata('design:paramtypes', Svc) ?? [];
  const args = params.map((t) => {
    if (t === Array) return readers;
    if (t?.prototype && typeof t.prototype.read === 'function') return readers[next++];
    return anyDep();
  });
  return { svc: new Svc(...args), readers };
}
const manager = () => anyDep();
async function refusal(p: Promise<unknown>): Promise<{ status?: number; body: any }> {
  try {
    await p;
    return { body: null };
  } catch (err: any) {
    return { status: err?.getStatus?.(), body: err?.getResponse?.() ?? err };
  }
}

describeContract('ADR 0035 D3 (A1): resume and completion through OnboardingService.statusFor (§8 row 27)', () => {
  it('the step readers declare required/skippable as D2 + A1 say', () => {
    const found: Record<string, { required: boolean; skippable: boolean }> = {};
    for (const file of sourceFiles(SRC)) {
      if (!/implements\s+OnboardingStepReader\b/.test(fs.readFileSync(file, 'utf8'))) continue;
      for (const C of Object.values<any>(require(file))) {
        if (typeof C !== 'function' || typeof C.prototype?.read !== 'function') continue;
        const n = (Reflect.getMetadata('design:paramtypes', C) ?? []).length;
        const r = new C(...Array.from({ length: n }, anyDep));
        found[r.key] = { required: r.required, skippable: r.skippable };
      }
    }
    for (const [k, v] of Object.entries(EXPECTED)) expect([k, found[k]]).toEqual([k, v]);
  });

  it('statusFor: nine steps in order, status from the readers, nextStep = first required step not saved', async () => {
    const { svc, readers } = buildService(['profile', 'hosting']);
    const body = await svc.statusFor(T1, manager());
    expect(body.contractVersion).toBe(1);
    expect(body.completedAt).toBeNull();
    expect(body.steps.map((s: any) => s.key)).toEqual(STEP_KEYS);
    const profile = body.steps.find((s: any) => s.key === 'profile');
    expect(profile).toMatchObject({ required: true, status: 'saved', savedBy: 'u-fa' });
    expect(new Date(profile.savedAt).toISOString()).toBe(AT.toISOString());
    expect(body.steps.find((s: any) => s.key === 'team')).toMatchObject({ status: 'not_started', savedAt: null, savedBy: null, skip: null });
    expect(body.nextStep).toBe('modules');
    for (const r of readers.filter((x) => x.key !== 'finish')) expect(r.read).toHaveBeenCalledWith(T1, expect.anything());
  });

  it('a step with no data is never reported saved (resume reads data, not a flag the browser sent)', async () => {
    const { svc } = buildService([]);
    const body = await svc.statusFor(T1, manager());
    expect(body.steps.filter((s: any) => s.status === 'saved')).toEqual([]);
    expect(body.nextStep).toBe('profile');
  });

  it('D12, §8 row 27: complete with modules unsaved is 409 MER-TENANT-0014 with details.steps ["modules"]', async () => {
    const { svc } = buildService(['profile', 'hosting']);
    const complete = Object.getOwnPropertyNames(Object.getPrototypeOf(svc)).find((n) => /^complete/.test(n));
    expect(complete).toBeDefined();
    const res = await refusal(svc[complete!](T1, { id: 'u-fa', tenantId: T1, roles: ['firm_admin'] }, manager()));
    expect(res.status).toBe(409);
    expect(res.body?.code).toBe('MER-TENANT-0014');
    expect(res.body?.details?.steps).toEqual(['modules']);
  });

  it.each(['profile', 'modules', 'hosting'])('D3, §8 rows 3 and 27: skipping %s is 400', async (key) => {
    const { svc } = buildService([]);
    const skip = Object.getOwnPropertyNames(Object.getPrototypeOf(svc)).find((n) => /^skip/.test(n));
    expect(skip).toBeDefined();
    const res = await refusal(svc[skip!](T1, key, { reason: 'not needed' }, { id: 'u-fa', tenantId: T1, roles: ['firm_admin'] }, manager()));
    expect(res.status).toBe(400);
  });

  it.todo(
    '§8 row 1 with the REAL readers: GET /tenant/onboarding after PUT /tenant/profile, read by a new session, says ' +
      '`saved`; after a failed PUT, still `not_started`. e2e on meru-dev (D3: "the e2e proves the real ones")',
  );
  it.todo(
    'D7 (A1), §8 row 31: brand.unavailable [{part:"logo", reason:"storage_not_configured"}] when no storage driver. ' +
      'StepFacts (D3) has no `unavailable` field, so who computes it (the brand reader or statusFor) is unstated',
  );
  it.todo(
    'D3: skip, unskip and complete argument order is not fixed by the ADR; the two cases above guess ' +
      '(tenantId, key?, body?, actor, manager). Rebind to Luke\'s signature in his PR, keep the assertions',
  );
});
