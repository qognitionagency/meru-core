import 'reflect-metadata';
import type { ConflictException } from '@nestjs/common';
import type { Actor } from '../../common/access';

/**
 * ADR 0035 D3, D9, D12 (A1): the resume read, skip and unskip, the modules
 * confirmation and completion, through `OnboardingService.statusFor`.
 *
 * Owen's contract cases (onboarding-wizard-contract.spec.ts) stub the readers.
 * These add: the operator decision Q8 as ONE constant, proven for both
 * values; each real reader's one query and its tenant scope; and the writes.
 */
const T = '00000000-0000-4000-8000-0000000000a1';
const admin: Actor = { id: '00000000-0000-4000-8000-00000000ad01', roles: ['firm_admin'], email: 'fa@example.test' };
const KEYS = ['profile', 'hosting', 'team', 'brand', 'banking', 'modules', 'import', 'capture', 'finish'];
const AT = new Date('2026-12-18T02:00:00Z');

function stub(key: string, saved: boolean, required = false, skippable = false) {
  return {
    key,
    required,
    skippable,
    read: jest.fn(async () => ({ saved, savedAt: saved ? AT : null, savedBy: saved ? admin.id : null, blockedReason: null })),
  };
}

/** A manager whose `query` records SQL and answers by marker comment. */
function recordingManager(answers: Record<string, unknown[]> = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const marker = /\/\*\s*([a-z_:]+)\s*\*\//.exec(sql)?.[1] ?? '';
    return answers[marker] ?? [];
  });
  return { calls, manager: { query } as any };
}

function load(hostingRequired?: boolean) {
  let mod: any;
  let readers: any;
  jest.isolateModules(() => {
    // Always re-registered: a doMock outlives isolateModules, so an earlier
    // `true` would otherwise leak into a later default load.
    const actual = jest.requireActual('./onboarding-policy');
    jest.doMock('./onboarding-policy', () => ({
      ...actual,
      HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION:
        hostingRequired === undefined ? actual.HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION : hostingRequired,
    }));
    mod = require('./onboarding.service');
    readers = require('./onboarding-step-readers');
  });
  return { OnboardingService: mod.OnboardingService, readers };
}

function service(saved: string[], opts: { hostingRequired?: boolean; audit?: any } = {}) {
  const { OnboardingService, readers } = load(opts.hostingRequired);
  const hosting = new readers.HostingStepReader();
  const all = KEYS.map((k) => {
    if (k === 'hosting') return hosting;
    const req = k === 'profile' || k === 'modules';
    const skippable = ['team', 'brand', 'banking', 'import', 'capture'].includes(k);
    return stub(k, saved.includes(k), req, skippable);
  });
  const audit = opts.audit ?? { logEvent: jest.fn(async () => ({})) };
  const svc = new OnboardingService(all, audit as any, {} as any);
  return { svc, audit };
}

describe('ADR 0035 Q8: which steps completion requires is ONE constant', () => {
  it('the shipped default is the ADR\'s current proposal: hosting NOT required for completion', () => {
    const policy = jest.requireActual('./onboarding-policy');
    expect(policy.HOSTING_ACKNOWLEDGEMENT_REQUIRED_FOR_COMPLETION).toBe(false);
  });

  it('value false: profile and modules saved, hosting not acknowledged (blocked) -> complete succeeds', async () => {
    const { svc } = service(['profile', 'modules'], { hostingRequired: false });
    const { manager, calls } = recordingManager();
    await svc.complete(T, admin, manager);
    expect(calls.some((c) => /onboarding:complete/.test(c.sql))).toBe(true);
  });

  it('value true: the same firm is refused 409 MER-TENANT-0014 with details.steps ["hosting"], and the status says hosting is required', async () => {
    const { svc } = service(['profile', 'modules'], { hostingRequired: true });
    const { manager, calls } = recordingManager();
    const err = await svc.complete(T, admin, manager).catch((e: unknown) => e);
    // Status, not instanceof: isolateModules loads a second @nestjs/common.
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'MER-TENANT-0014', details: { steps: ['hosting'] } });
    expect(calls.some((c) => /onboarding:complete/.test(c.sql))).toBe(false);
    const status = await svc.statusFor(T, recordingManager().manager);
    expect(status.steps.find((s: any) => s.key === 'hosting')).toMatchObject({ required: true, skippable: false });
  });
});

describe('OnboardingService.statusFor: derived, not stored', () => {
  it('hosting is blocked (no disclosure is served yet); import is blocked behind it; skips come from tenant_onboarding', async () => {
    const { svc } = service(['profile']);
    const { manager, calls } = recordingManager({
      'onboarding:state': [{ skips: { team: { reason: 'I work alone', by: admin.id, at: AT.toISOString() } } }],
    });
    const body = await svc.statusFor(T, manager);
    expect(body.steps.find((s: any) => s.key === 'hosting')).toMatchObject({ status: 'blocked', blockedReason: 'hosting_disclosure_incomplete' });
    expect(body.steps.find((s: any) => s.key === 'import')).toMatchObject({ status: 'blocked', blockedReason: 'requires:hosting' });
    expect(body.steps.find((s: any) => s.key === 'team')).toMatchObject({ status: 'skipped', skip: { reason: 'I work alone' } });
    // `unavailable` is null ("not assessed") unless a reader assesses it; never [] by default.
    expect(body.steps.find((s: any) => s.key === 'brand').unavailable).toBeNull();
    // Tenant scope: the one state read names the tenant as $1 (and RLS binds it).
    const state = calls.find((c) => /onboarding:state/.test(c.sql))!;
    expect(state.sql).toMatch(/"tenantId" = \$1/);
    expect(state.params).toEqual([T]);
  });

  it('a skip stored for a step that is not skippable is ignored, and saved data wins over a skip', async () => {
    const { svc } = service(['team']);
    const { manager } = recordingManager({
      'onboarding:state': [{ skips: { profile: { reason: 'x', by: 'u', at: 'y' }, team: { reason: 'y', by: 'u', at: 'z' } } }],
    });
    const body = await svc.statusFor(T, manager);
    expect(body.steps.find((s: any) => s.key === 'profile').status).toBe('not_started');
    expect(body.steps.find((s: any) => s.key === 'team').status).toBe('saved');
  });
});

describe('legacy completion: one answer everywhere (Owen 2026-12-18 items 3, 4)', () => {
  function legacyService() {
    const { OnboardingService } = load();
    const all = KEYS.map((k) =>
      k === 'finish'
        ? { key: 'finish', required: false, skippable: false, read: jest.fn(async () => ({ saved: true, savedAt: null, savedBy: null, blockedReason: null })) }
        : stub(k, false, k === 'profile' || k === 'modules', false),
    );
    return new OnboardingService(all, { logEvent: jest.fn(async () => ({})) } as any, {} as any);
  }

  it('a firm completed with no recorded date reads completed: true, completedAt: null (never an invented time)', async () => {
    const body = await legacyService().statusFor(T, recordingManager().manager);
    expect(body).toMatchObject({ completed: true, completedAt: null });
    expect(body.steps.find((s: any) => s.key === 'finish')).toMatchObject({ status: 'saved', savedAt: null });
  });

  it('complete on such a firm is a no-op returning the status, even with required steps unsaved (it is already complete)', async () => {
    const { manager, calls } = recordingManager();
    const body = await legacyService().complete(T, admin, manager);
    expect(body.completed).toBe(true);
    expect(calls.some((c) => /onboarding:complete/.test(c.sql))).toBe(false);
  });

  it('the finish reader reads the live legacy flag in the same statement as the row', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, 'onboarding-step-readers.ts'), 'utf8');
    const finish = src.slice(src.indexOf('class FinishStepReader'));
    expect(finish).toMatch(/onboardingComplete/);
    expect(finish).toMatch(/completedViaLegacyFlag/);
  });
});

describe('skip, unskip, confirm, complete: writes', () => {
  it('skip writes {reason, by, at} into skips for the caller\'s tenant only, after a strict audit row', async () => {
    const { svc, audit } = service([]);
    const { manager, calls } = recordingManager();
    await svc.skip(T, 'banking', { reason: '  Not yet  ' }, admin, manager);
    const w = calls.find((c) => /onboarding:skip/.test(c.sql))!;
    expect(w.params[0]).toBe(T);
    expect(w.params[1]).toBe('banking');
    expect(JSON.parse(String(w.params[2]))).toMatchObject({ reason: 'Not yet', by: admin.id });
    expect(w.sql).toMatch(/ON CONFLICT \("tenantId"\)/);
    expect(audit.logEvent.mock.calls[0][0]).toMatchObject({ tenantId: T, context: { event: 'tenant.onboarding.skip.requested', step: 'banking' } });
  });

  it('skip of an unknown step key: 400, nothing written', async () => {
    const { svc } = service([]);
    const { manager, calls } = recordingManager();
    await expect(svc.skip(T, 'payments', { reason: 'x' }, admin, manager)).rejects.toMatchObject({ status: 400 });
    expect(calls.some((c) => /onboarding:skip/.test(c.sql))).toBe(false);
  });

  it('a strict audit failure refuses the skip (503) before anything is written', async () => {
    const { svc } = service([], { audit: { logEvent: jest.fn(async () => { throw new Error('down'); }) } });
    const { manager, calls } = recordingManager();
    await expect(svc.skip(T, 'banking', { reason: 'x' }, admin, manager)).rejects.toMatchObject({ status: 503 });
    expect(calls.some((c) => /onboarding:skip/.test(c.sql))).toBe(false);
  });

  it('unskip removes the key for the caller\'s tenant', async () => {
    const { svc } = service([]);
    const { manager, calls } = recordingManager();
    await svc.unskip(T, 'banking', admin, manager);
    const w = calls.find((c) => /onboarding:unskip/.test(c.sql))!;
    expect(w.sql).toMatch(/"tenantId" = \$1/);
    expect(w.params).toEqual([T, 'banking']);
  });

  it('confirmModules sets modulesConfirmedAt/By for the caller\'s tenant (no body; the country is never an input)', async () => {
    const { svc, audit } = service([]);
    const { manager, calls } = recordingManager();
    await svc.confirmModules(T, admin, manager);
    const w = calls.find((c) => /onboarding:modules_confirm/.test(c.sql))!;
    expect(w.params).toEqual([T, admin.id]);
    expect(w.sql).toMatch(/"modulesConfirmedAt"/);
    expect(audit.logEvent).toHaveBeenCalled();
  });

  it('complete when every required step is saved: sets completedAt once (COALESCE keeps the first), audited', async () => {
    const { svc, audit } = service(['profile', 'modules']);
    const { manager, calls } = recordingManager();
    await svc.complete(T, admin, manager);
    const w = calls.find((c) => /onboarding:complete/.test(c.sql))!;
    expect(w.params).toEqual([T, admin.id]);
    expect(w.sql).toMatch(/COALESCE/);
    const events = (audit.logEvent.mock.calls as any[]).map((c) => c[0].context.event);
    expect(events).toEqual(['tenant.onboarding.complete.requested', 'tenant.onboarding.completed']);
  });
});

describe('the real step readers: one query each, scoped to the tenant', () => {
  const { readers } = load();
  const packs = { section: jest.fn(async () => ({ registrationSchemes: [{ scheme: 'AU-ABN', label: 'ABN', required: true }] })) };
  const cases: Array<[string, any, Record<string, unknown[]>, Record<string, unknown>]> = [
    ['profile', new readers.ProfileStepReader(packs), {
      'onboarding:profile': [{ vertical: 'immigration', hasProfile: true, legalName: 'Acme', address: { lines: ['1 St'], country: 'AU' }, contactEmail: 'o@example.test', registrations: [{ scheme: 'AU-ABN', value: '51824753556' }], updatedAt: AT, updatedBy: admin.id }],
    }, { saved: true, savedBy: admin.id }],
    ['team', new readers.TeamStepReader(), { 'onboarding:team': [{ newestInvitee: AT, adminCredential: false }] }, { saved: true, savedBy: null }],
    ['brand', new readers.BrandStepReader(), { 'onboarding:brand': [{ branding: { colors: { primary: '#123456' } } }] }, { saved: true, savedAt: null, savedBy: null }],
    ['banking', new readers.BankingStepReader(), { 'onboarding:banking': [] }, { saved: false }],
    ['modules', new readers.ModulesStepReader(), { 'onboarding:modules': [{ at: AT, by: admin.id }] }, { saved: true, savedBy: admin.id }],
    ['import', new readers.ImportStepReader(), { 'onboarding:import': [] }, { saved: false }],
    ['capture', new readers.CaptureStepReader(), { 'onboarding:capture': [{ at: AT, by: admin.id }] }, { saved: true }],
    ['finish', new readers.FinishStepReader(), { 'onboarding:finish': [{ at: null, by: null, viaLegacyMarker: false, legacyFlag: false }] }, { saved: false }],
    // Owen 2026-12-18 item 3: completed through the OLD wizard after M6 (live legacy flag): saved, date not recorded.
    ['finish', new readers.FinishStepReader(), { 'onboarding:finish': [{ at: null, by: null, viaLegacyMarker: false, legacyFlag: true }] }, { saved: true, savedAt: null, savedBy: null }],
    // Item 4: M6's backfill marker, no invented date.
    ['finish', new readers.FinishStepReader(), { 'onboarding:finish': [{ at: null, by: null, viaLegacyMarker: true, legacyFlag: false }] }, { saved: true, savedAt: null, savedBy: null }],
  ];

  it.each(cases)('%s: exactly one query, "tenantId" or id bound to $1 = the caller tenant', async (_key, reader, answers, expected) => {
    const { manager, calls } = recordingManager(answers);
    const facts = await reader.read(T, manager);
    expect(facts).toMatchObject(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0].params[0]).toBe(T);
    expect(calls[0].sql).toMatch(/("tenantId"|"id") = \$1/);
  });

  it('profile: a required registration missing means not saved', async () => {
    const r = new readers.ProfileStepReader(packs);
    const { manager } = recordingManager({
      'onboarding:profile': [{ vertical: 'immigration', hasProfile: true, legalName: 'Acme', address: { lines: ['1 St'], country: 'AU' }, contactEmail: 'o@example.test', registrations: [] }],
    });
    expect((await r.read(T, manager)).saved).toBe(false);
  });

  it('hosting runs no query until ADR 0029 serves a disclosure', async () => {
    const { manager, calls } = recordingManager();
    const facts = await new readers.HostingStepReader().read(T, manager);
    expect(facts).toMatchObject({ saved: false, blockedReason: 'hosting_disclosure_incomplete' });
    expect(calls).toHaveLength(0);
  });
});

describe('no vertical vocabulary in the onboarding core (CLAUDE.md §5.5)', () => {
  it.each(['onboarding.service.ts', 'onboarding-step-readers.ts', 'onboarding-policy.ts', '../services/tenant-profile.service.ts'])(
    '%s names no visa, subclass, regulator or immigration term',
    (f) => {
      const src = require('fs').readFileSync(require('path').join(__dirname, f), 'utf8');
      expect(src).not.toMatch(/visa|subclass|immigration|\bmarn\b|omara|home affairs|migration agent/i);
    },
  );
});
