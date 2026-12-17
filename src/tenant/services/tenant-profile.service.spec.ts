import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { TenantProfileService } from './tenant-profile.service';
import type { Actor } from '../../common/access';

/**
 * ADR 0035 D4 (A1): S1, the firm profile. `GET /tenant/profile` and
 * `PUT /tenant/profile` (firm_admin), with `version` (D3: a stale write is
 * 409 MER-RES-0005), registrations by scheme code from the pack, and a
 * nullable `gstRegistered` (null = not recorded).
 *
 * The first PUT, when no row exists, sends `version: 0` (the GET reports 0).
 */
describe('TenantProfileService (ADR 0035 D4)', () => {
  const T = '00000000-0000-4000-8000-0000000000a1';
  const admin: Actor = { id: '00000000-0000-4000-8000-00000000ad01', roles: ['firm_admin'], email: 'fa@example.test' };
  const SCHEMES = [{ scheme: 'AU-ABN', label: 'ABN', required: true }];

  type Row = Record<string, any> | null;
  function build(opts: { row?: Row; schemes?: unknown; auditFails?: boolean; updateMatches?: boolean } = {}) {
    let row: Row = opts.row ?? null;
    const calls: Array<{ sql: string; params: any[] }> = [];
    const query = jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/tenant_profile:read/.test(sql)) {
        return [{ vertical: 'immigration', brandingTimezone: 'Australia/Sydney', ...(row ? { hasProfile: true, ...row } : { hasProfile: false }) }];
      }
      if (/tenant_profile:insert/.test(sql)) {
        if (row) return [];
        row = { version: 1, updatedAt: new Date(), updatedBy: params[params.length - 1] };
        return [{ version: 1 }];
      }
      if (/tenant_profile:update/.test(sql)) {
        if (opts.updateMatches === false) return [[], 0];
        row = { ...row, version: (row?.version ?? 0) + 1 };
        return [[{ version: row.version }], 1];
      }
      throw new Error('unexpected SQL ' + sql);
    });
    const audit = {
      logEvent: jest.fn(async () => {
        if (opts.auditFails) throw new Error('chain lock timeout');
        return {};
      }),
    };
    const packs = { section: jest.fn(async () => (opts.schemes === undefined ? { registrationSchemes: SCHEMES } : opts.schemes)) };
    const service = new TenantProfileService({ query } as any, packs as any, audit as any);
    return { service, calls, audit, query };
  }

  const body = (over: Record<string, unknown> = {}) => ({
    legalName: 'Acme Advisers Pty Ltd',
    registrations: [{ scheme: 'AU-ABN', value: '51 824 753 556' }],
    address: { lines: ['1 Example St'], locality: 'Sydney', region: 'NSW', postcode: '2000', country: 'AU' },
    contactEmail: 'office@example.test',
    gstRegistered: true,
    version: 0,
    ...over,
  });

  it('GET with no row: version 0, nothing recorded (gstRegistered null, not false), the pack\'s schemes, and what is missing', async () => {
    const { service, calls } = build();
    const view = await service.get(T);
    expect(view).toMatchObject({
      legalName: null,
      gstRegistered: null,
      version: 0,
      registrations: [],
      registrationSchemes: SCHEMES,
      complete: false,
      // timezone falls back to the legacy branding value (D4)
      timezone: 'Australia/Sydney',
    });
    expect(view.missing).toEqual(['legalName', 'address', 'contactEmail', 'registration:AU-ABN']);
    // Tenant scope: the JWT's tenant id is $1 of the one read.
    expect(calls[0].params[0]).toBe(T);
  });

  it('first PUT with version 0 inserts (tenant id from the caller, never the body); registration normalised; returns version 1', async () => {
    const { service, calls } = build();
    const view = await service.put(T, body() as any, admin);
    const insert = calls.find((c) => /tenant_profile:insert/.test(c.sql))!;
    expect(insert.params[0]).toBe(T);
    expect(JSON.stringify(insert.params)).toContain('51824753556');
    expect(view.version).toBeGreaterThanOrEqual(1);
  });

  it('PUT version 0 when a row already exists: 409 MER-RES-0005, nothing written', async () => {
    const { service, calls } = build({ row: { version: 3, legalName: 'Old' } });
    await expect(service.put(T, body({ version: 0 }) as any, admin)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'MER-RES-0005' }),
    });
    expect(calls.some((c) => /tenant_profile:(insert|update)/.test(c.sql))).toBe(false);
  });

  it('a stale version (the conditional UPDATE matches no row): 409 MER-RES-0005', async () => {
    const { service } = build({ row: { version: 3, legalName: 'Old' }, updateMatches: false });
    const err = await service.put(T, body({ version: 3 }) as any, admin).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().code).toBe('MER-RES-0005');
  });

  it('the UPDATE is conditional on tenant AND version, and bumps the version', async () => {
    const { service, calls } = build({ row: { version: 3, legalName: 'Old' } });
    await service.put(T, body({ version: 3 }) as any, admin);
    const upd = calls.find((c) => /tenant_profile:update/.test(c.sql))!;
    expect(upd.sql).toMatch(/"tenantId" = \$1/);
    expect(upd.sql).toMatch(/"version" = \$2/);
    expect(upd.sql).toMatch(/"version" = "version" \+ 1/);
    expect(upd.params.slice(0, 2)).toEqual([T, 3]);
  });

  it('an invalid business number: 400 naming the scheme, nothing written', async () => {
    const { service, calls } = build();
    const err = await service.put(T, body({ registrations: [{ scheme: 'AU-ABN', value: '51824753557' }] }) as any, admin).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(err.getResponse())).toMatch(/AU-ABN/);
    expect(calls.some((c) => /tenant_profile:(insert|update)/.test(c.sql))).toBe(false);
  });

  it('a scheme the firm\'s pack does not offer: 400 (a base-pack or GRC firm is asked for none)', async () => {
    const { service } = build({ schemes: null });
    const err = await service.put(T, body() as any, admin).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(err.getResponse())).toMatch(/AU-ABN/);
  });

  it('a profile with no registrations saves for a firm whose pack asks for none (GRC stacking)', async () => {
    const { service } = build({ schemes: null });
    const view = await service.put(T, body({ registrations: [] }) as any, admin);
    expect(view.registrationSchemes).toEqual([]);
  });

  it('two entries for one scheme: 400', async () => {
    const { service } = build();
    const err = await service
      .put(T, body({ registrations: [{ scheme: 'AU-ABN', value: '51824753556' }, { scheme: 'AU-ABN', value: '51824753556' }] }) as any, admin)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it('strict audit: the request row is written BEFORE the write; if it cannot be, 503 and nothing changes', async () => {
    const { service, calls } = build({ auditFails: true });
    await expect(service.put(T, body() as any, admin)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(calls.some((c) => /tenant_profile:(insert|update)/.test(c.sql))).toBe(false);
  });

  it('the outcome row carries before and after values; gstRegistered omitted from the body is stored as null (PUT replaces)', async () => {
    const { service, audit, calls } = build({ row: { version: 2, legalName: 'Old', gstRegistered: true } });
    const b = body({ version: 2 }) as any;
    delete b.gstRegistered;
    await service.put(T, b, admin);
    const upd = calls.find((c) => /tenant_profile:update/.test(c.sql))!;
    expect(upd.params).toContain(null);
    const rows = (audit.logEvent.mock.calls as any[]).map((c) => c[0]);
    expect(rows[0].context.event).toBe('tenant.profile.update.requested');
    const outcome = rows.find((r) => r.context.event === 'tenant.profile.updated');
    expect(outcome.tenantId).toBe(T);
    expect(outcome.beforeState.legalName).toBe('Old');
    expect(outcome.afterState.legalName).toBe('Acme Advisers Pty Ltd');
    expect(outcome.afterState.gstRegistered).toBeNull();
  });
});
