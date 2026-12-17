/**
 * ADR 0035 D8 (S5 banking) with Anton's rulings of 2026-12-17, written
 * FAILING FIRST by Owen (2026-12-18):
 * - BSB (exactly 6 digits) and account number (5 to 10 digits) are SEPARATE
 *   typed fields; a combined string is refused;
 * - no exemption from the card-data guard (each field is scanned on its own,
 *   and on its own neither can be a 13-19 digit card number);
 * - the digits never reach an audit row, a log line, a validation error, the
 *   search index or an export;
 * - a fresh second-factor code before reveal (A1: no reveal route in this
 *   release; the wizard spec asserts it is unmapped, §8 row 25).
 *
 * Skipped by default so `npm test` stays green. Run with
 *   ONBOARDING_CONTRACT=1 npx jest onboarding-
 *
 * The first cases find the fields by BEHAVIOUR (whichever property accepts
 * exactly 6 digits is the BSB). A1 then named them: CreateBankAccountDto with
 * a nested AuBsbAccountDto { bsb, accountNumber } (D8, §8 row 23); those cases
 * use the names.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { getMetadataStorage, validate } from 'class-validator';
import { getMetadataArgsStorage } from 'typeorm';
import { scanForCardData } from '../common/card-data-detector';
import { AuditService } from '../audit/audit.service';

const describeContract = process.env.ONBOARDING_CONTRACT === '1' ? describe : describe.skip;

const SRC = path.resolve(__dirname, '..');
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

/** POST /tenant/bank-accounts: its controller, handler name and body DTO class. */
function addRoute(): { controller: Function; name: string; dto: any } | undefined {
  for (const file of sourceFiles(SRC)) {
    if (!/@Controller\(\s*['"`]\/?tenant\/bank-accounts/.test(fs.readFileSync(file, 'utf8'))) continue;
    for (const exp of Object.values(require(file))) {
      if (typeof exp !== 'function') continue;
      const proto = (exp as any).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const h = proto[name];
        if (typeof h !== 'function' || name === 'constructor') continue;
        // RequestMethod.POST = 1; the add route has no sub-path.
        if (Reflect.getMetadata('method', h) !== 1) continue;
        const sub = Reflect.getMetadata('path', h);
        if (sub && sub !== '/' && sub !== '') continue;
        const args = Reflect.getMetadata('__routeArguments__', exp, name) ?? {};
        const key = Object.keys(args).find((k) => k.split(':')[0] === '3');
        const dto = key ? Reflect.getMetadata('design:paramtypes', proto, name)[args[key].index] : undefined;
        return { controller: exp as Function, name, dto };
      }
    }
  }
  return undefined;
}

type FieldPath = string[];
/** Every validated property, top level and one level nested (via its design type). */
function candidatePaths(dto: any): FieldPath[] {
  const props = new Set(getMetadataStorage().getTargetValidationMetadatas(dto, '', true, false).map((m) => m.propertyName));
  const out: FieldPath[] = [];
  for (const p of props) {
    out.push([p]);
    const t = Reflect.getMetadata('design:type', dto.prototype, p);
    if (typeof t === 'function' && ![String, Number, Boolean, Date, Object, Array].includes(t)) {
      const inner = new Set(getMetadataStorage().getTargetValidationMetadatas(t, '', true, false).map((m) => m.propertyName));
      for (const q of inner) out.push([p, q]);
    }
  }
  return out;
}
const setAt = (fp: FieldPath, value: unknown): Record<string, unknown> =>
  fp.length === 1 ? { [fp[0]]: value } : { [fp[0]]: { [fp[1]]: value } };

/** True when `value` at `fp` produces no validation error AT THAT PATH (other fields may be missing). */
async function accepts(dto: any, fp: FieldPath, value: unknown): Promise<boolean> {
  const errors = await validate(plainToInstance(dto, setAt(fp, value)) as object);
  const top = errors.find((e) => e.property === fp[0]);
  if (!top) return true;
  if (fp.length === 1) return false;
  const child = (top.children ?? []).find((c) => c.property === fp[1]);
  return !child && !!top.children?.length;
}
async function findField(dto: any, ok: string[], bad: string[]): Promise<FieldPath | undefined> {
  for (const fp of candidatePaths(dto)) {
    let good = true;
    for (const v of ok) if (!(await accepts(dto, fp, v))) good = false;
    for (const v of bad) if (good && (await accepts(dto, fp, v))) good = false;
    if (good) return fp;
  }
  return undefined;
}
const BSB_OK = ['062000', '732012'];
const BSB_BAD = ['06200', '0620000', '06200a', '062000 12345678', '06200012345678'];
const ACCT_OK = ['12345', '123456789', '1234567890'];
const ACCT_BAD = ['1234', '12345678901', '12345a', '062000 12345678', '06200012345678'];

describeContract('ADR 0035 D8 + Anton 2026-12-17: BSB and account number are separate typed fields', () => {
  const route = () => {
    const r = addRoute();
    expect(r).toBeDefined();
    expect(r!.dto).toBeDefined();
    return r!;
  };

  it('a field accepts exactly 6 digits (the BSB) and refuses 5, 7, letters and a combined string', async () => {
    expect(await findField(route().dto, BSB_OK, BSB_BAD)).toBeDefined();
  });

  it('a different field accepts 5 to 10 digits (the account number) and refuses 4, 11, letters and a combined string', async () => {
    const dto = route().dto;
    const bsb = await findField(dto, BSB_OK, BSB_BAD);
    const acct = await findField(dto, ACCT_OK, ACCT_BAD);
    expect(acct).toBeDefined();
    expect(acct?.join('.')).not.toBe(bsb?.join('.'));
  });

  it('a validation error never echoes the digits sent', async () => {
    const dto = route().dto;
    const bsb = await findField(dto, BSB_OK, BSB_BAD);
    const acct = await findField(dto, ACCT_OK, ACCT_BAD);
    expect(bsb && acct).toBeTruthy();
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const body = { ...setAt(bsb!, '06201'), ...setAt(acct!, '98765432101') };
    let message = '';
    try {
      await pipe.transform(body, { type: 'body', metatype: dto });
    } catch (err: any) {
      message = JSON.stringify(err?.getResponse?.() ?? err?.message);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('06201');
    expect(message).not.toContain('98765432101');
  });

  it('the entity keeps no clear-text BSB or account number column (encrypted, with a masked hint)', () => {
    const E = findExport('TenantBankAccount');
    expect(E).toBeDefined();
    const cols = getMetadataArgsStorage().columns.filter((c) => c.target === E).map((c) => c.propertyName);
    expect(cols).toEqual(expect.arrayContaining(['displayHint', 'keyId']));
    expect(cols.some((c) => /ciphertext/i.test(c))).toBe(true);
    expect(cols.filter((c) => /bsb|accountnumber|account_number|iban/i.test(c) && !/ciphertext/i.test(c))).toEqual([]);
  });

  it('baseline (passes today): the card-data guard never flags a BSB or an account number scanned on its own', () => {
    // Anton: no exemption. Scanned field by field, neither can be a 13-19 digit
    // card number, so the 9.9% false hit on a combined string cannot occur.
    for (const v of ['062000', '000000', '999999', '12345', '1234567890', '9999999999']) {
      expect(scanForCardData(v).hit).toBe(false);
    }
  });

  it('baseline (passes today): a real test PAN is still caught', () => {
    expect(scanForCardData('4111 1111 1111 1111').hit).toBe(true);
  });
});

/** A stand-in for every dependency the ADR does not name; records each call path. */
const LIFECYCLE = new Set(['then', 'constructor', 'onModuleInit', 'onModuleDestroy', 'onApplicationBootstrap', 'onApplicationShutdown', 'beforeApplicationShutdown']);
function recorder() {
  const calls: Array<{ label: string; args: unknown[] }> = [];
  const make = (label: string): any =>
    new Proxy(function () {}, {
      get: (_t, prop) => (typeof prop === 'symbol' || LIFECYCLE.has(prop) ? undefined : make(`${label}.${prop}`)),
      apply: (_t, _this, args) => {
        calls.push({ label, args });
        return make(`${label}()`);
      },
    });
  return { calls, make };
}
const safeJson = (v: unknown) => {
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === 'function' ? '[fn]' : x));
  } catch {
    return String(v);
  }
};

describeContract('ADR 0035 D8 + Anton: the digits never leave the encrypted column', () => {
  it('adding an account writes an audit row FIRST, and no audit row, log line or other dependency call carries the digits', async () => {
    const r = addRoute();
    expect(r).toBeDefined();
    const Service = findExport('TenantBankAccountService');
    expect(Service).toBeDefined();
    const bsb = await findField(r!.dto, BSB_OK, BSB_BAD);
    const acct = await findField(r!.dto, ACCT_OK, ACCT_BAD);
    expect(bsb && acct).toBeTruthy();

    const audit: unknown[] = [];
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((lvl) =>
      jest.spyOn(Logger.prototype, lvl).mockImplementation((...a: unknown[]) => {
        logs.push(safeJson(a));
      }),
    );
    const rec = recorder();
    try {
      const moduleRef = await Test.createTestingModule({
        controllers: [r!.controller as any],
        providers: [Service, { provide: AuditService, useValue: { logEvent: jest.fn(async (e: unknown) => audit.push(e)) } }],
      })
        .useMocker((t) => rec.make(String((t as any)?.name ?? t)))
        .compile();
      const controller: any = moduleRef.get(r!.controller as any);
      const body = {
        purpose: 'operating',
        label: 'Operating account',
        accountName: 'Acme Migration Pty Ltd',
        bankName: 'Test Bank',
        country: 'AU',
        currency: 'AUD',
        scheme: 'AU-BSB',
        ...setAt(bsb!, '062000'),
        ...setAt(acct!, '12345678'),
      };
      const req = {
        method: 'POST',
        ip: '203.0.113.9',
        headers: { 'user-agent': 'jest' },
        body,
        user: { id: 'u-fa', tenantId: '00000000-0000-4000-8000-0000000000f1', email: 'admin@firm.example', roles: ['firm_admin'] },
      };
      // Arguments in the handler's own order: body, request, or the user.
      const meta = Reflect.getMetadata('__routeArguments__', r!.controller, r!.name) ?? {};
      const args: unknown[] = [];
      for (const [k, a] of Object.entries<any>(meta)) {
        const type = k.split(':')[0];
        if (k.includes('__customRouteArgs__')) args[a.index] = a.factory(a.data, { switchToHttp: () => ({ getRequest: () => req }) });
        else if (type === '0') args[a.index] = req;
        else if (type === '3') args[a.index] = a.data ? (body as any)[a.data] : body;
        else if (type === '11') args[a.index] = req.ip;
      }
      await controller[r!.name](...args).catch(() => undefined);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(audit.length).toBeGreaterThan(0);
    const leaked = [safeJson(audit), ...logs, safeJson(rec.calls.map((c) => ({ l: c.label, a: c.args })))].filter(
      (s) => s.includes('12345678') || /062-?000/.test(s),
    );
    // The cipher (when it is a dependency) is the one place the digits may go.
    const outsideCipher = leaked.filter((s) => !/cipher|encrypt/i.test(s));
    expect(outsideCipher).toEqual([]);
    expect(rec.calls.filter((c) => /SearchService|ElasticsearchService/.test(c.label))).toEqual([]);
  });

  it.todo(
    '§8 row 34 (generation): print an invoice with bank details, then search for the account number (no hit); the ' +
      'filed document has metadata.printsBankDetails: true and no digits in name, metadata or its audit entry',
  );
});

describeContract('ADR 0035 D8 (A1): the named DTOs, §8 row 23', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  async function errorsOf(metatype: any, body: unknown): Promise<string> {
    try {
      await pipe.transform(body, { type: 'body', metatype });
      return '';
    } catch (err: any) {
      return JSON.stringify(err?.getResponse?.() ?? err?.message);
    }
  }
  const Au = () => {
    const D = findExport('AuBsbAccountDto');
    expect(D).toBeDefined();
    return D;
  };

  it.each([
    ['bsb 5 digits', { bsb: '06200', accountNumber: '12345678' }, 'bsb'],
    ['bsb 7 digits', { bsb: '0620001', accountNumber: '12345678' }, 'bsb'],
    ['bsb with a hyphen', { bsb: '062-000', accountNumber: '12345678' }, 'bsb'],
    ['bsb as a JSON number', { bsb: 62000, accountNumber: '12345678' }, 'bsb'],
    ['account 4 digits', { bsb: '062000', accountNumber: '1234' }, 'accountNumber'],
    ['account 11 digits', { bsb: '062000', accountNumber: '12345678901' }, 'accountNumber'],
    ['account as a JSON number', { bsb: '062000', accountNumber: 12345678 }, 'accountNumber'],
    ['combined in bsb', { bsb: '06200012345678', accountNumber: '12345678' }, 'bsb'],
    ['combined in accountNumber', { bsb: '062000', accountNumber: '06200012345678' }, 'accountNumber'],
  ])('AuBsbAccountDto refuses %s, naming the field and never the value', async (_l, body, field) => {
    const msg = await errorsOf(Au(), body);
    expect(msg).toContain(field);
    for (const v of Object.values(body)) if (String(v).length >= 4) expect(msg).not.toContain(String(v));
  });

  it('AuBsbAccountDto accepts a valid pair', async () => {
    expect(await errorsOf(Au(), { bsb: '062000', accountNumber: '12345678' })).toBe('');
  });

  it('CreateBankAccountDto nests auBsb and refuses an extra combined key (details, account, bsbAccount)', async () => {
    const D = findExport('CreateBankAccountDto');
    expect(D).toBeDefined();
    const base = {
      purpose: 'operating',
      label: 'Main account',
      accountName: 'Acme Migration Pty Ltd',
      currency: 'AUD',
      scheme: 'AU-BSB',
      auBsb: { bsb: '062000', accountNumber: '12345678' },
    };
    expect(await errorsOf(D, base)).toBe('');
    for (const k of ['details', 'account', 'bsbAccount']) {
      const msg = await errorsOf(D, { ...base, [k]: '06200012345678' });
      expect(msg).toContain(k);
      expect(msg).not.toContain('06200012345678');
    }
  });

  it('D8 "never reach" table: only TenantBankAccountService and DocumentGenerationService touch the TenantBankAccount repository', () => {
    const touching: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const t = fs.readFileSync(file, 'utf8');
      if (/InjectRepository\(\s*TenantBankAccount\s*\)|getRepository\(\s*TenantBankAccount\s*\)/.test(t)) {
        touching.push(path.relative(SRC, file));
      }
    }
    expect(touching.length).toBeGreaterThan(0);
    const allowed = touching.filter((f) =>
      /export class (TenantBankAccountService|DocumentGenerationService)\b/.test(fs.readFileSync(path.join(SRC, f), 'utf8')),
    );
    expect(touching).toEqual(allowed);
  });
});
