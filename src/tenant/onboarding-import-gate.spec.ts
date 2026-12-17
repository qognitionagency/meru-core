/**
 * ADR 0035 D5, D10 and D12: the hosting-acknowledgement gate on imports and
 * the completion refusal, written FAILING FIRST by Owen (2026-12-18).
 *
 * Skipped by default so `npm test` stays green. Run with
 *   ONBOARDING_CONTRACT=1 npx jest onboarding-
 *
 * Operator requirement: real client data only after the safety and legal
 * blockers close. D5 makes exactly one of those code: an import COMMIT is
 * refused (409 MER-TENANT-0015) until the firm has acknowledged the hosting
 * disclosure version currently served. A dry run stays allowed.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { MeruErrorCode } from '../common/types';

const describeContract = process.env.ONBOARDING_CONTRACT === '1' ? describe : describe.skip;

const SRC = path.resolve(__dirname, '..');

describeContract('ADR 0035 D5/D12: the two new error codes', () => {
  const values = Object.values(MeruErrorCode) as string[];

  it('D5: MER-TENANT-0015 exists (import before the hosting acknowledgement)', () => {
    expect(values).toContain('MER-TENANT-0015');
  });

  it('D12: MER-TENANT-0014 exists (completion with a required step not saved)', () => {
    expect(values).toContain('MER-TENANT-0014');
  });
});

describeContract('ADR 0035 D5/D10: the import commit is gated on the acknowledgement', () => {
  const controller = fs.readFileSync(path.join(SRC, 'integrations/integrations.controller.ts'), 'utf8');
  const importService = fs.readFileSync(path.join(SRC, 'integrations/services/import.service.ts'), 'utf8');

  it('the import path consults the hosting acknowledgement before a commit', () => {
    // Structural until the gate's seam is named (see the todo): either file
    // names the acknowledgement service, a guard, or the error code.
    const gated = [controller, importService].some((t) =>
      /HostingAcknowledgement|TENANT_HOSTING_NOT_ACKNOWLEDGED|MER-TENANT-0015|hostingAcknowledg/.test(t),
    );
    expect(gated).toBe(true);
  });

  it('D10: a commit names the planned run (importRunId) it commits', () => {
    expect(/importRunId/.test(controller)).toBe(true);
  });

  it('D10 rule 7: row errors no longer copy raw database error text to the browser', () => {
    // import.service.ts:435-437 (2026-12-18) pushes the driver's message into
    // the row errors returned to the caller; a value can ride in it.
    expect(importService).not.toMatch(/errors\.push\(\s*err\s+instanceof\s+Error\s*\?\s*err\.message/);
  });

});

/* ---- A1: the seam is named (D5) and the error mapping is specified (D10 item 7) ---- */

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
const anyDep = (): any =>
  new Proxy(function () {}, {
    get: (_t, p) => (typeof p === 'symbol' || p === 'then' ? undefined : anyDep()),
    apply: () => Promise.resolve(null),
  });

const T1 = '00000000-0000-4000-8000-0000000000f1';
const mapping = {
  key: 'leads_csv',
  label: 'Leads',
  source: 'csv' as const,
  targetEntityType: 'lead',
  fields: [
    { from: 'First Name', to: 'firstName', required: true },
    { from: 'Email', to: 'email', required: true, transform: 'lowercase' as const },
  ],
  dedupeOn: ['email'],
};
const csv = ['First Name,Email', 'Ada,ada@example.com'].join('\n');
const dupe = () =>
  new QueryFailedError('INSERT INTO "universal_entities"', [], Object.assign(
    new Error('duplicate key value violates unique constraint "uq_email" Key (email)=(ada@example.com) already exists.'),
    { code: '23505', detail: 'Key (email)=(ada@example.com) already exists.', constraint: 'uq_email' },
  ));

/**
 * Builds ImportService from its own design:paramtypes: VerticalPackService gets
 * the mapping, HostingAcknowledgementService the stub, CrmService and the
 * entity repository throw a unique violation on write, anything else a no-op.
 */
function buildImport(acknowledged: boolean) {
  const { ImportService } = require('../integrations/services/import.service');
  const gate = {
    isCurrentAcknowledged: jest.fn(async () =>
      acknowledged ? { acknowledged: true, reason: null } : { acknowledged: false, reason: 'disclosure_not_served' },
    ),
  };
  const writes: string[] = [];
  const entities = {
    createQueryBuilder: () => {
      const qb: any = { where: () => qb, andWhere: () => qb, getOne: async () => null };
      return qb;
    },
    findOne: async () => null,
    create: (x: unknown) => x,
    save: jest.fn(async () => {
      writes.push('save');
      throw dupe();
    }),
    update: jest.fn(async () => {
      writes.push('update');
      throw dupe();
    }),
  };
  const crm = new Proxy({}, {
    get: (_t, p) => (p === 'then' ? undefined : async () => {
      writes.push(`crm.${String(p)}`);
      throw dupe();
    }),
  });
  const packs = { list: jest.fn(async () => [mapping]) };
  const params: any[] = Reflect.getMetadata('design:paramtypes', ImportService) ?? [];
  let repoGiven = false;
  const args = params.map((t) => {
    const n = t?.name ?? '';
    if (n === 'VerticalPackService') return packs;
    if (n === 'HostingAcknowledgementService') return gate;
    if (n === 'CrmService') return crm;
    if (n === 'Repository' && !repoGiven) {
      repoGiven = true;
      return entities;
    }
    if (n === 'SearchService') return { indexEntityData: async () => undefined };
    return anyDep();
  });
  return { service: new ImportService(...args), gate, writes };
}
async function outcome(p: Promise<unknown>): Promise<{ status?: number; body: any; value?: any }> {
  try {
    return { body: null, value: await p };
  } catch (err: any) {
    return { status: err?.getStatus?.(), body: err?.getResponse?.() ?? err };
  }
}

describeContract('ADR 0035 D5 (A1): HostingAcknowledgementService.isCurrentAcknowledged gates every commit, §8 rows 28-29', () => {
  const saved = process.env.IMPORT_HOSTING_GATE;
  beforeEach(() => delete process.env.IMPORT_HOSTING_GATE);
  afterAll(() => {
    if (saved === undefined) delete process.env.IMPORT_HOSTING_GATE;
    else process.env.IMPORT_HOSTING_GATE = saved;
  });

  it('HostingAcknowledgementService.isCurrentAcknowledged exists', () => {
    const S = findExport('HostingAcknowledgementService');
    expect(S).toBeDefined();
    expect(typeof S?.prototype?.isCurrentAcknowledged).toBe('function');
  });

  it('row 28 + row 29: with IMPORT_HOSTING_GATE unset (default on) and no acknowledgement, a commit is 409 MER-TENANT-0015 and writes nothing', async () => {
    const { service, gate, writes } = buildImport(false);
    const res = await outcome(service.run(T1, 'immigration', 'leads_csv', csv, { commit: true, importRunId: 'run-1' }));
    expect(res.status).toBe(409);
    expect(res.body?.code).toBe('MER-TENANT-0015');
    expect(res.body?.details?.reason).toBe('disclosure_not_served');
    expect(gate.isCurrentAcknowledged).toHaveBeenCalledWith(T1);
    expect(writes).toEqual([]);
  });

  it('row 28: the legacy one-call commit (no importRunId, D10.3) is gated too', async () => {
    const { service, writes } = buildImport(false);
    const res = await outcome(service.run(T1, 'immigration', 'leads_csv', csv, { commit: true }));
    expect(res.body?.code).toBe('MER-TENANT-0015');
    expect(writes).toEqual([]);
  });

  it('row 28: a DRY RUN before the acknowledgement is not refused by the gate', async () => {
    const { service } = buildImport(false);
    const res = await outcome(service.run(T1, 'immigration', 'leads_csv', csv));
    expect(res.body?.code).not.toBe('MER-TENANT-0015');
  });

  it.todo(
    'row 28, the run binding: after S2 with a different file -> 409; another tenant\'s importRunId -> 404; expired -> 409. ' +
      'Needs the ImportRun repository seam; bind to Luke\'s constructor in his PR',
  );
});

describeContract('ADR 0035 D10 item 7 (A1): database errors become codes, never values, §8 row 11', () => {
  const codeOf = (c: any) => (typeof c === 'string' ? c : c?.code);
  const pg = (code: string) =>
    new QueryFailedError('q', [], Object.assign(new Error(`boom (email)=(ada@example.com)`), { code }));

  it.each([
    ['23505', 'duplicate'],
    ['23502', 'missing_value'],
    ['22001', 'value_too_long'],
    ['22P02', 'invalid_value'],
    ['22007', 'invalid_value'],
    ['22008', 'invalid_value'],
    ['23514', 'rejected_by_rule'],
    ['XX000', 'write_failed'],
  ])('importErrorCode maps SQLSTATE %s to %s, and carries no value', (state, expected) => {
    const f = findExport('importErrorCode');
    expect(typeof f).toBe('function');
    const out = f(pg(state));
    expect(codeOf(out)).toBe(expected);
    expect(JSON.stringify(out)).not.toContain('@');
  });

  it('importErrorCode maps a plain Error to write_failed', () => {
    const f = findExport('importErrorCode');
    expect(typeof f).toBe('function');
    expect(codeOf(f(new Error('ada@example.com')))).toBe('write_failed');
  });

  it('a commit whose write hits a duplicate email: no "@" in the row errors or any log line', async () => {
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((lvl) =>
      jest.spyOn(Logger.prototype, lvl).mockImplementation((...a: unknown[]) => {
        logs.push(JSON.stringify(a));
      }),
    );
    try {
      const { service } = buildImport(true);
      const res = await outcome(service.run(T1, 'immigration', 'leads_csv', csv, { commit: true }));
      const rows = res.value?.rows ?? [];
      expect(rows.length).toBeGreaterThan(0);
      const errs = JSON.stringify(rows.map((r: any) => r.errors));
      expect(errs).toContain('duplicate');
      expect(errs).not.toContain('@');
      expect(logs.filter((l) => l.includes('ada@example.com'))).toEqual([]);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
