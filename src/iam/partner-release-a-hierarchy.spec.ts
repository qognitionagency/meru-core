/**
 * ADR 0028 Release A (D1, D6, D13.1, D13.7-D13.9, §6 M1, §6A row 3, §7 rows
 * 22, 66, 67, 92, 93): the tenancy hierarchy, written FAILING FIRST by Owen
 * before Luke's code.
 *
 * Skipped by default: these assert behaviour that does not exist yet, and the
 * default `npm test` must stay green. Run them with
 *   PARTNER_CONTRACT=A npx jest partner-          (this release)
 *   PARTNER_CONTRACT=all npx jest partner-        (every partner contract spec)
 * When Release A lands, delete the `describeRelease('A')` gates below so the
 * suites run on every build.
 *
 * Every assertion is the contract as ADR 0028 states it (D13 wins where an
 * earlier section disagrees). Nothing here names a path or a class the ADR
 * does not name.
 */
import 'reflect-metadata';
import { getMetadataArgsStorage } from 'typeorm';
import { ValidationPipe } from '@nestjs/common';
import { Tenant } from './entities/tenant.entity';
import { TenantSignupInvite } from './entities/tenant-signup-invite.entity';
import { ProvisionTenantDto } from './dto/provision-tenant.dto';
import { MintTenantSignupInviteDto } from './dto/mint-tenant-signup-invite.dto';
import { TenantProvisioningService } from './tenant-provisioning.service';
import { ALL_MIGRATIONS } from '../config/migrations';

const releases = (process.env.PARTNER_CONTRACT ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const describeRelease = (release: string) =>
  releases.includes(release) || releases.includes('all') ? describe : describe.skip;

/** The app's own global pipe settings (`src/main.ts`). */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
async function validationErrors(metatype: any, body: Record<string, unknown>): Promise<string> {
  try {
    await pipe.transform(body, { type: 'body', metatype });
    return '';
  } catch (err: any) {
    const msg = err?.getResponse?.()?.message ?? err?.message ?? String(err);
    return Array.isArray(msg) ? msg.join(' | ') : String(msg);
  }
}

function columnsOf(target: Function) {
  return getMetadataArgsStorage().columns.filter((c) => c.target === target);
}
function m1Class(): any {
  return (ALL_MIGRATIONS as any[]).find((m) => /AddTenantKindAndPartner/.test(m?.name ?? ''));
}

/**
 * A query runner that answers M1's precondition reads (D13.9) and records
 * every statement. `answers` maps a regex over the SQL to its rows.
 */
function scriptedRunner(answers: Array<[RegExp, unknown[]]>) {
  const sql: string[] = [];
  const answer = async (q: string) => {
    sql.push(q);
    for (const [re, rows] of answers) if (re.test(q)) return rows;
    return [];
  };
  return { sql, runner: { query: jest.fn(answer), manager: { query: jest.fn(answer) } } };
}
const DDL = /\b(ALTER|CREATE|INSERT|UPDATE|DROP|GRANT|REVOKE)\b/i;

const HOUSE = '00000000-0000-4000-8000-00000000aaaa';
const PLATFORM = '00000000-0000-4000-8000-00000000eeee';
const FIRM = '00000000-0000-4000-8000-00000000f001';

describeRelease('A')('ADR 0028 Release A: tenants.kind, partnerId, allowedCountries (D1, D13.1, M1)', () => {
  it('Tenant has `kind` (varchar 16, NOT NULL) and `partnerId` (uuid, nullable)', () => {
    const cols = columnsOf(Tenant);
    const kind = cols.find((c) => c.propertyName === 'kind');
    const partnerId = cols.find((c) => c.propertyName === 'partnerId');
    expect(kind).toBeDefined();
    expect(kind?.options.type).toBe('varchar');
    expect(Number(kind?.options.length)).toBe(16);
    expect(kind?.options.nullable ?? false).toBe(false);
    expect(partnerId).toBeDefined();
    expect(partnerId?.options.type).toBe('uuid');
    expect(partnerId?.options.nullable).toBe(true);
  });

  it('D13.1: Tenant has `allowedCountries` (text[], NOT NULL, default empty)', () => {
    const col = columnsOf(Tenant).find((c) => c.propertyName === 'allowedCountries');
    expect(col).toBeDefined();
    expect(col?.options.type).toBe('text');
    expect(col?.options.array).toBe(true);
    expect(col?.options.nullable ?? false).toBe(false);
    expect(String(col?.options.default)).toMatch(/^('\{\}'|\{\}|)$/);
  });

  it('TenantSignupInvite gains `partnerId` (D6: NULL means the house partner of the vertical)', () => {
    const col = columnsOf(TenantSignupInvite).find((c) => c.propertyName === 'partnerId');
    expect(col).toBeDefined();
    expect(col?.options.nullable).toBe(true);
  });

  it('M1 (<ts>-AddTenantKindAndPartner) is registered in ALL_MIGRATIONS, after 1757600000000, with a down()', () => {
    const m1 = m1Class();
    expect(m1).toBeDefined();
    expect(typeof m1?.prototype?.down).toBe('function');
    // D13.9: the next free timestamp above the newest file, never a reused one.
    const ts = Number(/(\d{13})$/.exec(m1?.name ?? '')?.[1]);
    expect(ts).toBeGreaterThan(1757600000000);
  });

  it('row 67 (C26): M1 refuses, before any change, on a database whose migrations lack the Wave 0 pair', async () => {
    const m1 = m1Class();
    expect(m1).toBeDefined();
    const { sql, runner } = scriptedRunner([]);
    await expect(new m1().up(runner as any)).rejects.toThrow();
    expect(sql.filter((q) => DDL.test(q))).toEqual([]);
  });

  it('row 66 (C25, D13.9): M1 refuses when the platform_admin tenant also holds other roles, naming counts by role only', async () => {
    const m1 = m1Class();
    expect(m1).toBeDefined();
    // The stub's row SHAPES are a guess at Luke's queries; align them with his
    // SQL if needed. The contract is the assertions: the message and no DDL.
    const { sql, runner } = scriptedRunner([
      // The Wave 0 pair is present (C26 passes).
      [
        /FROM\s+"?migrations"?/i,
        [
          { timestamp: '1757400000000', name: 'NullDocumentVersionEncryptionKeys1757400000000' },
          { timestamp: '1757500000000', name: 'AddAuthAttempts1757500000000' },
        ],
      ],
      // P2 (the WITH pt ... GROUP BY query) answers first: it also matches the P1 pattern.
      [/WITH\s+pt\b/i, [{ role: 'staff', users: '2' }, { role: 'client', users: '5' }]],
      // P1: exactly one tenant holds platform_admin.
      [/count\(DISTINCT\s+"tenantId"\)/i, [{ n: '1' }]],
      [/FROM\s+"?tenants"?/i, [{ n: '4', count: '4', exists: true }]],
    ]);
    let message = '';
    try {
      await new m1().up(runner as any);
    } catch (err: any) {
      message = String(err?.message ?? err);
    }
    expect(message).toMatch(/staff=2/);
    expect(message).toMatch(/client=5/);
    expect(message).toMatch(/Q2/);
    // Role names and counts only: never an address.
    expect(message).not.toMatch(/@/);
    expect(sql.filter((q) => DDL.test(q))).toEqual([]);
  });

  it('§6 + D13.9: tenants exist but no tenant holds a platform_admin (P1 = 0): M1 refuses, no DDL', async () => {
    // §6: "exactly one tenant holds platform_admin users ... otherwise it refuses". Only a database with NO tenants
    // takes the schema-only path. Check meru-dev has a platform_admin before the rehearsal, or M1 refuses there.
    const m1 = m1Class();
    expect(m1).toBeDefined();
    const { sql, runner } = scriptedRunner([
      [
        /FROM\s+"?migrations"?/i,
        [
          { timestamp: '1757400000000', name: 'NullDocumentVersionEncryptionKeys1757400000000' },
          { timestamp: '1757500000000', name: 'AddAuthAttempts1757500000000' },
        ],
      ],
      [/WITH\s+pt\b/i, []],
      [/count\(DISTINCT\s+"tenantId"\)/i, [{ n: '0' }]],
      [/FROM\s+"?tenants"?/i, [{ n: '1', count: '1', exists: true }]],
    ]);
    await expect(new m1().up(runner as any)).rejects.toThrow(/platform_admin/);
    expect(sql.filter((q) => DDL.test(q))).toEqual([]);
  });
});

describeRelease('A')('ADR 0028 Release A: provisioning routes gain an OPTIONAL partnerId (D13.7, §6A row 3, row 92)', () => {
  const provision = {
    name: 'Acme Migration',
    slug: 'acme-migration',
    vertical: 'immigration',
    adminEmail: 'owner@acme.example',
    country: 'AU',
  };

  it('POST /tenants with a partnerId uuid passes validation', async () => {
    expect(await validationErrors(ProvisionTenantDto, { ...provision, partnerId: HOUSE })).toBe('');
  });

  it('POST /tenants with a partnerId that is not a uuid is a 400', async () => {
    expect(await validationErrors(ProvisionTenantDto, { ...provision, partnerId: 'house' })).toMatch(/partnerId must be a UUID/i);
  });

  it('POST /tenants WITHOUT partnerId still validates (baseline today; must stay true after A: the dashboard sends none)', async () => {
    expect(await validationErrors(ProvisionTenantDto, provision)).toBe('');
  });

  it('POST /tenants/invitations accepts an optional partnerId', async () => {
    expect(
      await validationErrors(MintTenantSignupInviteDto, { email: 'owner@acme.example', partnerId: HOUSE }),
    ).toBe('');
  });

  it.todo(
    'row 92 at service level: provisionTenant with no partnerId lands under the house partner of the vertical; a ' +
      'vertical with no house partner is 400 MER-VAL-0002. D13.7 names no method that resolves the house partner, ' +
      'so the stub cannot be aimed; DB proof is the meru-dev rehearsal. Does M1 create a house partner for every ' +
      'VerticalType value (labour included)? If so the 400 path is unreachable today',
  );
});

function listService(tenants: any[]) {
  const manager = {
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    query: jest.fn(async () => []),
  };
  return new TenantProvisioningService(
    { find: jest.fn(async () => tenants) } as never,
    {
      createQueryBuilder: () => ({
        select: () => ({ addSelect: () => ({ groupBy: () => ({ getRawMany: async () => [] }) }) }),
      }),
    } as never,
    undefined as never,
    undefined as never,
    { manager, createQueryRunner: () => ({ connect: jest.fn(), release: jest.fn(), manager }) } as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
}
const tenantRows = (): any[] => [
  { id: PLATFORM, slug: 'meru', name: 'Meru', vertical: 'immigration', status: 'active', plan: 'enterprise', settings: {}, kind: 'platform', partnerId: null },
  { id: HOUSE, slug: 'qognition-immistack', name: 'House', vertical: 'immigration', status: 'active', plan: 'free', settings: {}, kind: 'partner', partnerId: null },
  { id: FIRM, slug: 'acme', name: 'Acme', vertical: 'immigration', status: 'trial', plan: 'free', settings: {}, kind: 'firm', partnerId: HOUSE },
];

describeRelease('A')('ADR 0028 Release A: operator list and public resolve (D10, D13.8, rows 22, 93)', () => {
  it('GET /tenants reports kind and partnerId for every tenant', async () => {
    const rows: any[] = await listService(tenantRows()).listAllTenants();
    const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
    expect(bySlug['qognition-immistack']).toMatchObject({ kind: 'partner', partnerId: null });
    expect(bySlug['acme']).toMatchObject({ kind: 'firm', partnerId: HOUSE });
  });

  it('row 93 (D13.8): partner and platform tenants carry countryPack: null; a firm still carries a state', async () => {
    const rows: any[] = await listService(tenantRows()).listAllTenants();
    const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
    expect(bySlug['meru'].countryPack).toBeNull();
    expect(bySlug['qognition-immistack'].countryPack).toBeNull();
    expect(bySlug['acme'].countryPack).toEqual(expect.objectContaining({ state: expect.any(String) }));
  });

  it('GET /tenants/resolve on <slug>.<BASE_DOMAIN> resolves a firm only, never a partner or the platform', async () => {
    const rows: any[] = [
      { slug: 'qognition-immistack', name: 'House', vertical: 'immigration', logoUrl: null, settings: {}, kind: 'partner' },
      { slug: 'meru', name: 'Meru', vertical: 'immigration', logoUrl: null, settings: {}, kind: 'platform' },
      { slug: 'acme', name: 'Acme', vertical: 'immigration', logoUrl: null, settings: {}, kind: 'firm' },
    ];
    // Honours every key of `where`, so a kind filter in the query is respected
    // and a missing one returns the partner row.
    const findOne = jest.fn(async (o: any) =>
      rows.find((r) => Object.entries(o?.where ?? {}).every(([k, v]) => r[k] === v)) ?? null,
    );
    const qb: any = { where: () => qb, andWhere: () => qb, getOne: async () => null };
    const service = new TenantProvisioningService(
      { findOne, createQueryBuilder: () => qb } as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      { get: (k: string) => (k === 'BASE_DOMAIN' ? 'immistack.com' : undefined) } as never,
      undefined as never,
      undefined as never,
    );
    await expect(service.resolveByHost('qognition-immistack.immistack.com')).resolves.toBeNull();
    await expect(service.resolveByHost('meru.immistack.com')).resolves.toBeNull();
    await expect(service.resolveByHost('acme.immistack.com')).resolves.toMatchObject({ slug: 'acme' });
  });

  it.todo(
    'row 93, the other two readers: GET /platform/country-packs/preview omits partner and platform tenants, and ' +
      '/health/capabilities does not count them. Same filter in country-pack.ts; the list case above drives it',
  );
  it.todo(
    'row 94 (DB): UPDATE tenants SET "allowedCountries" as meru_app bound to a firm and to a partner is refused by ' +
      'rule 7; a non-empty list on a firm row under bypass is refused by the CHECK. rls:verify on meru-dev, not jest',
  );
});
