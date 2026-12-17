import * as fs from 'fs';
import * as path from 'path';
import { REGISTRATION_FORMATS, normaliseRegistration, isKnownRegistrationScheme } from './registration-formats';
import { ConfigPackLoaderService } from './config-pack-loader.service';
import { unprintedRequirements, templatePrintingProblem } from '../../documents/document-generation.service';
import { safeValidateConfigPack } from '../../../packages/config-packs/_schema/pack.schema';

/**
 * ADR 0035 D4/D14: core holds identifier FORMATS by scheme code; the pack says
 * which schemes a firm is asked for, their labels and whether required. An
 * unknown scheme code in a pack fails the pack load.
 */
describe('registration formats (ADR 0035 D4)', () => {
  it('AU-ABN: the documented example passes, a one-digit change fails, spaces are normalised', () => {
    expect(normaliseRegistration('AU-ABN', '51 824 753 556')).toBe('51824753556');
    expect(REGISTRATION_FORMATS['AU-ABN'].isValid('51824753556')).toBe(true);
    expect(REGISTRATION_FORMATS['AU-ABN'].isValid('51824753557')).toBe(false);
    expect(REGISTRATION_FORMATS['AU-ABN'].isValid('5182475355')).toBe(false);
    expect(REGISTRATION_FORMATS['AU-ABN'].isValid('5182475355a')).toBe(false);
  });

  it('AU-ACN: checksum', () => {
    expect(REGISTRATION_FORMATS['AU-ACN'].isValid('000000019')).toBe(true);
    expect(REGISTRATION_FORMATS['AU-ACN'].isValid('000000018')).toBe(false);
  });

  it('an unknown scheme is unknown', () => {
    expect(isKnownRegistrationScheme('AU-ABN')).toBe(true);
    expect(isKnownRegistrationScheme('XX-NOPE')).toBe(false);
    expect(normaliseRegistration('XX-NOPE', '1')).toBeNull();
  });
});

describe('pack load: firmSetup.registrationSchemes (ADR 0035 D14)', () => {
  const base = { code: 'zz-immigration', name: 'Test pack', version: '1.0.0', vertical: 'immigration', country: 'ZZ', locales: ['en'] };

  it('a pack naming a scheme core has no format for is refused at load', () => {
    const r = safeValidateConfigPack({ ...base, firmSetup: { registrationSchemes: [{ scheme: 'XX-NOPE', label: 'Nope', required: true }] } });
    expect(r.success).toBe(true);
    expect(ConfigPackLoaderService.unknownRegistrationSchemes((r as any).data)).toEqual([expect.stringMatching(/XX-NOPE/)]);
  });

  it('a known scheme passes; a pack with no firmSetup passes', () => {
    const r = safeValidateConfigPack({ ...base, firmSetup: { registrationSchemes: [{ scheme: 'AU-ABN', label: 'ABN', required: true }] } });
    expect(ConfigPackLoaderService.unknownRegistrationSchemes((r as any).data)).toEqual([]);
    const none = safeValidateConfigPack(base);
    expect(ConfigPackLoaderService.unknownRegistrationSchemes((none as any).data)).toEqual([]);
  });

  it('the loader calls the check and skips the pack on a problem', () => {
    const src = fs.readFileSync(path.join(__dirname, 'config-pack-loader.service.ts'), 'utf8');
    expect(src).toMatch(/unknownRegistrationSchemes\(\s*result\.data/);
  });
});

/**
 * Stacking (CLAUDE.md §5.5b): the shipped packs, loaded through the real
 * loader. Only the AU overlay declares a scheme and arms requiresTrue on its
 * tax invoice; the base immigration pack and every GRC pack are unchanged.
 */
describe('shipped packs (ADR 0035 D4, §6 row 3)', () => {
  async function load() {
    const rows = new Map<string, any>();
    const repo = {
      findOne: async ({ where }: any) => rows.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (rows.set(x.code, x), x),
    };
    const report = await new ConfigPackLoaderService(repo as any).reload();
    return { rows, report };
  }

  it('every pack loads; AU declares its business-number scheme, required', async () => {
    const { rows, report } = await load();
    expect(report.errors).toEqual([]);
    const au = rows.get('au-immigration');
    expect(au.version).toBe('2.16.0');
    expect(au.schema.firmSetup.registrationSchemes).toEqual([
      expect.objectContaining({ scheme: 'AU-ABN', required: true }),
    ]);
  });

  it('versions (ADR 0035 D4a): base 2.17.0, AU 2.16.0, CA/UK/NZ 2.11.0; GRC unchanged at 2.1.0', async () => {
    const { rows } = await load();
    const v = (c: string) => rows.get(c).version;
    expect([v('immigration'), v('au-immigration'), v('ca-immigration'), v('uk-immigration'), v('nz-immigration')]).toEqual([
      '2.17.0', '2.16.0', '2.11.0', '2.11.0', '2.11.0',
    ]);
    for (const c of ['grc', 'ae-grc', 'sa-grc', 'qa-grc', 'bh-grc']) expect(v(c)).toBe('2.1.0');
  });

  it('AU tax_invoice (D4a ruling 1): header prints legal name and ABN; requires restates the base two plus both; requiresTrue GST', async () => {
    const { rows } = await load();
    const t = rows.get('au-immigration').schema.documentTemplates.find((x: any) => x.key === 'tax_invoice');
    expect(t.header).toBe('{{tenant.profile.legalName}}  ·  ABN {{tenant.profile.registration.AU-ABN}}  ·  Tax invoice');
    expect(t.requires).toEqual(['client.fullName', 'paymentsTotal', 'tenant.profile.legalName', 'tenant.profile.registration.AU-ABN']);
    expect(t.requiresTrue).toEqual(['tenant.profile.gstRegistered']);
    expect(unprintedRequirements(t)).toEqual([]);
    expect(templatePrintingProblem(t)).toBeNull();
  });

  it('AU overlay sends no blocks key on tax_invoice, and the resolved blocks deep-equal the base blocks', async () => {
    const raw = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../packages/config-packs/countries/au-immigration.json'), 'utf8'),
    );
    expect('blocks' in raw.documentTemplates.find((x: any) => x.key === 'tax_invoice')).toBe(false);
    const { rows } = await load();
    const t = rows.get('au-immigration').schema.documentTemplates.find((x: any) => x.key === 'tax_invoice');
    const baseT = rows.get('immigration').schema.documentTemplates.find((x: any) => x.key === 'tax_invoice');
    expect(t.blocks).toEqual(baseT.blocks);
  });

  it('base tax_invoice (D4a ruling 2) arms the GST gate, and base, CA, UK and NZ are refused no_registration_declared', async () => {
    const { rows } = await load();
    for (const code of ['immigration', 'ca-immigration', 'uk-immigration', 'nz-immigration']) {
      const t = rows.get(code).schema.documentTemplates.find((x: any) => x.key === 'tax_invoice');
      expect({ code, requiresTrue: t.requiresTrue }).toEqual({ code, requiresTrue: ['tenant.profile.gstRegistered'] });
      expect({ code, problem: templatePrintingProblem(t) }).toEqual({
        code,
        problem: { reason: 'no_registration_declared', notPrinted: [] },
      });
    }
  });

  it('no shipped template fails the load-time printed-registration check; GRC has no template touching tenant.profile', async () => {
    const { rows, report } = await load();
    expect(report.errors).toEqual([]);
    for (const [code, p] of rows) {
      expect({ code, problems: ConfigPackLoaderService.unprintedRegistrationTemplates(p.schema) }).toEqual({ code, problems: [] });
      if (/grc$/.test(code)) {
        expect(JSON.stringify(p.schema.documentTemplates ?? [])).not.toMatch(/tenant\.profile/);
        for (const t of p.schema.documentTemplates ?? []) expect(templatePrintingProblem(t)).toBeNull();
      }
    }
  });

  it('load-time check (D4a): a template requiring a registration it prints nowhere fails the pack load', () => {
    const r = safeValidateConfigPack({
      code: 'zz-immigration', name: 'Test pack', version: '1.0.0', vertical: 'immigration', country: 'ZZ', locales: ['en'],
      documentTemplates: [
        { key: 'inv', label: 'Invoice', requires: ['tenant.profile.registration.AU-ABN'], blocks: [{ type: 'paragraph', text: 'x' }] },
      ],
    });
    expect(r.success).toBe(true);
    expect(ConfigPackLoaderService.unprintedRegistrationTemplates((r as any).data)).toEqual([
      expect.stringMatching(/documentTemplates\[inv\].*tenant\.profile\.registration\.AU-ABN/),
    ]);
    const src = fs.readFileSync(path.join(__dirname, 'config-pack-loader.service.ts'), 'utf8');
    expect(src).toMatch(/unprintedRegistrationTemplates\(\s*result\.data/);
  });

  it('GRC and the base immigration pack carry no firmSetup; GRC carries no requiresTrue (unchanged)', async () => {
    const { rows } = await load();
    expect(rows.get('immigration').schema.firmSetup ?? null).toBeNull();
    for (const code of ['grc', 'ae-grc', 'sa-grc', 'qa-grc', 'bh-grc']) {
      const p = rows.get(code);
      expect(p).toBeDefined();
      expect(p.schema.firmSetup ?? null).toBeNull();
      expect(JSON.stringify(p.schema.documentTemplates ?? [])).not.toMatch(/requiresTrue/);
    }
  });
});
