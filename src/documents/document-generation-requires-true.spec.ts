import {
  DocumentGenerationService,
  substitute,
  templatePrintingProblem,
  unprintedRequirements,
  type DocumentTemplate,
} from './document-generation.service';
import type { Actor } from '../common/access';

/**
 * ADR 0035 D4 (A1), §8 row 32 (tax half): a template may declare
 * `requiresTrue`, and generation refuses unless each named path is exactly
 * `true`. The firm profile reaches the context as `tenant.profile.*`, its
 * registrations as `tenant.profile.registration.<scheme>`.
 *
 * `gstRegistered: null` is "not recorded", never "no": a firm that has not
 * said, or has said no, gets a refusal and never a document whose title
 * claims a tax status nobody recorded.
 */
describe('DocumentGenerationService: requiresTrue and tenant.profile (ADR 0035 D4)', () => {
  const T = '00000000-0000-4000-8000-0000000000a1';
  const staff: Actor = { id: 'u-staff', roles: ['staff'] };
  const SCHEME = 'AU-ABN';

  const template: DocumentTemplate = {
    key: 'tax_invoice',
    label: 'Tax invoice',
    requires: ['tenant.profile.registration.' + SCHEME],
    requiresTrue: ['tenant.profile.gstRegistered'],
    blocks: [{ type: 'paragraph', text: '{{tenant.profile.legalName}} {{tenant.profile.registration.' + SCHEME + '}}' }],
  };
  const plain: DocumentTemplate = {
    key: 'letter',
    label: 'Letter',
    blocks: [{ type: 'paragraph', text: 'Hello from {{tenant.name}}.' }],
  };

  // Requires the business number but prints it nowhere (header, footer, blocks, file name).
  const unprinted: DocumentTemplate = {
    key: 'unprinted_invoice',
    label: 'Tax invoice',
    requires: ['tenant.profile.registration.' + SCHEME],
    blocks: [{ type: 'paragraph', text: '{{tenant.profile.legalName}}' }],
  };
  const needsClient: DocumentTemplate = {
    key: 'needs_client',
    label: 'Letter',
    requires: ['client.fullName'],
    blocks: [{ type: 'paragraph', text: '{{client.fullName}}' }],
  };

  function build(profile: Record<string, unknown> | null, extra: DocumentTemplate[] = []) {
    const packs = {
      sectionWithPack: jest.fn(async () => ({
        pack: { code: 'zz', version: '1.0.0' },
        section: [template, plain, ...extra],
      })),
      // The pack's label for the scheme (firmSetup.registrationSchemes).
      section: jest.fn(async () => ({ registrationSchemes: [{ scheme: SCHEME, label: 'Business number', required: true }] })),
    };
    const profileRepo = { findOne: jest.fn(async () => profile) };
    const service = new DocumentGenerationService(
      packs as any,
      { findOne: jest.fn(async () => null) } as any,
      { find: jest.fn(async () => []) } as any,
      { findOne: jest.fn(async () => ({ name: 'Firm', slug: 'firm' })) } as any,
      { upload: jest.fn() } as any,
      { assertOwnsEntity: jest.fn() } as any,
      { clientIdsForRead: async (_t: string, id: string) => [id] } as any,
      { bindingFor: async () => null } as any,
      profileRepo as any,
    );
    return { service, profileRepo };
  }

  /** The refusal's HTTP status and body (`getResponse()`), or null when it generated. */
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e: any) {
      return { status: e.getStatus?.(), body: e.getResponse?.() as any };
    }
  };

  const withNumber = { registrations: [{ scheme: SCHEME, value: '51824753556' }], legalName: 'Firm Pty Ltd' };
  const facts = (r: any) => (r?.body?.details?.facts ?? []).map((f: any) => f.reason);

  it('gstRegistered null: 400 MER-VAL-0007, reason gst_registration_not_answered, neutral words, no raw path', async () => {
    const r = await refusal(build({ ...withNumber, gstRegistered: null }).service.generate(T, 'x', 'tax_invoice', staff));
    expect(r).toMatchObject({ status: 400, body: { code: 'MER-VAL-0007' } });
    expect(facts(r)).toEqual(['gst_registration_not_answered']);
    expect(r!.body.message).not.toMatch(/tenant\.profile|not recorded as true/);
    expect(r!.body.message).toMatch(/has not said whether it is registered for GST/);
  });

  it('gstRegistered false: reason not_gst_registered; says a tax invoice cannot be issued by an unregistered firm, offers nothing to tick', async () => {
    const r = await refusal(build({ ...withNumber, gstRegistered: false }).service.generate(T, 'x', 'tax_invoice', staff));
    expect(r).toMatchObject({ status: 400, body: { code: 'MER-VAL-0007' } });
    expect(facts(r)).toEqual(['not_gst_registered']);
    expect(r!.body.message).toMatch(/cannot be issued by a firm that is not registered for GST/);
    expect(r!.body.message).not.toMatch(/tenant\.profile|record|answer|tick|profile/i);
  });

  it('no profile row at all: not answered, and the number not saved', async () => {
    const r = await refusal(build(null).service.generate(T, 'x', 'tax_invoice', staff));
    expect(r!.body.code).toBe('MER-VAL-0007');
    expect(facts(r).sort()).toEqual(['gst_registration_not_answered', 'registration_not_saved']);
  });

  it('gstRegistered true without the business number: reason registration_not_saved, naming the scheme and the pack label', async () => {
    const r = await refusal(
      build({ legalName: 'Firm Pty Ltd', registrations: [], gstRegistered: true }).service.generate(T, 'x', 'tax_invoice', staff),
    );
    expect(r!.body.code).toBe('MER-VAL-0007');
    expect(r!.body.details.facts).toEqual([{ reason: 'registration_not_saved', scheme: SCHEME, label: 'Business number' }]);
    expect(r!.body.message).toMatch(/Business number/);
    expect(r!.body.message).not.toMatch(/tenant\.profile|GST/);
  });

  it('a template that requires a registration it never prints: 409 MER-RES-0007, before any firm fact is read', async () => {
    const { service, profileRepo } = build({ ...withNumber, gstRegistered: true }, [unprinted]);
    const r = await refusal(service.generate(T, 'x', 'unprinted_invoice', staff));
    expect(r).toMatchObject({
      status: 409,
      body: { code: 'MER-RES-0007', details: { reason: 'registration_not_printed', notPrinted: ['tenant.profile.registration.' + SCHEME] } },
    });
    expect(profileRepo.findOne).not.toHaveBeenCalled();
  });

  it('D4a ruling 2: requiresTrue gstRegistered with no registration required and printed: 409 no_registration_declared, before any firm fact is read', async () => {
    const noReg: DocumentTemplate = {
      key: 'base_invoice',
      label: 'Tax invoice',
      requires: ['client.fullName'],
      requiresTrue: ['tenant.profile.gstRegistered'],
      blocks: [{ type: 'paragraph', text: '{{client.fullName}}' }],
    };
    const { service, profileRepo } = build({ ...withNumber, gstRegistered: true }, [noReg]);
    const r = await refusal(service.generate(T, 'x', 'base_invoice', staff));
    expect(r).toMatchObject({ status: 409, body: { code: 'MER-RES-0007', details: { reason: 'no_registration_declared', notPrinted: [] } } });
    expect(profileRepo.findOne).not.toHaveBeenCalled();
  });

  it('D4a ruling 2: printing a registration without requiring it does not satisfy the gate', () => {
    expect(
      templatePrintingProblem({
        key: 'k', label: 'L', requiresTrue: ['tenant.profile.gstRegistered'],
        header: '{{tenant.profile.registration.AU-ABN}}', blocks: [],
      }),
    ).toEqual({ reason: 'no_registration_declared', notPrinted: [] });
  });

  it('D4a ruling 1: the resolved AU tax_invoice prints the legal name and ABN in the PDF header for a GST-registered firm', async () => {
    const fs = require('fs');
    const path = require('path');
    const zlib = require('zlib');
    const { ConfigPackLoaderService } = require('../tenant/services/config-pack-loader.service');
    const dir = path.resolve(__dirname, '../../packages/config-packs');
    const baseP = JSON.parse(fs.readFileSync(path.join(dir, 'verticals/immigration.json'), 'utf8'));
    const au = JSON.parse(fs.readFileSync(path.join(dir, 'countries/au-immigration.json'), 'utf8'));
    const t = ConfigPackLoaderService.merge(baseP, au).documentTemplates.find((x: any) => x.key === 'tax_invoice');
    expect(templatePrintingProblem(t)).toBeNull();
    // The record-level requires (client, payments) need a matter this harness does not build;
    // they are covered by the record-level refusal case. The firm half is what is under test.
    const firmOnly = { ...t, key: 'au_tax_invoice', requires: t.requires.filter((r: string) => r.startsWith('tenant.profile.')) };
    const { service } = build({ ...withNumber, gstRegistered: true }, [firmOnly]);
    const out = await service.generate(T, 'x', 'au_tax_invoice', staff);
    // Read the text drawn into the PDF: inflate each content stream, decode pdf-lib's hex strings.
    const pdf = out.bytes.toString('latin1');
    const text: string[] = [];
    for (const m of pdf.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      let body: string;
      try {
        body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
      } catch {
        continue;
      }
      for (const h of body.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) text.push(Buffer.from(h[1], 'hex').toString('latin1'));
    }
    expect(text.join('\n')).toMatch(/Firm Pty Ltd .* ABN 51824753556 .* Tax invoice/);
    expect(out.unresolved).not.toContain('tenant.profile.registration.' + SCHEME);
    expect(out.unresolved).not.toContain('tenant.profile.legalName');
  });

  describe('REGISTRATION_DOCUMENTS (per environment; Owen 2026-12-18, operator decision Q11)', () => {
    const KEY = 'REGISTRATION_DOCUMENTS';
    const saved = process.env[KEY];
    afterEach(() => {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
    });

    it('unset (the default): a template declaring a registration requirement generates, as today', async () => {
      delete process.env[KEY];
      const out = await build({ ...withNumber, gstRegistered: true }).service.generate(T, 'x', 'tax_invoice', staff);
      expect(out.bytes.length).toBeGreaterThan(0);
    });

    it('"allowed": generates', async () => {
      process.env[KEY] = 'allowed';
      const out = await build({ ...withNumber, gstRegistered: true }).service.generate(T, 'x', 'tax_invoice', staff);
      expect(out.bytes.length).toBeGreaterThan(0);
    });

    it('"refused": 409 MER-RES-0007, reason registration_documents_off, before any firm fact is read', async () => {
      process.env[KEY] = 'refused';
      const { service, profileRepo } = build({ ...withNumber, gstRegistered: true });
      const r = await refusal(service.generate(T, 'x', 'tax_invoice', staff));
      expect(r).toMatchObject({ status: 409, body: { code: 'MER-RES-0007', details: { reason: 'registration_documents_off' } } });
      expect(r!.body.message).toMatch(/not switched on for this environment/);
      expect(r!.body.message).not.toMatch(/GST|ABN|tenant\.profile/);
      expect(profileRepo.findOne).not.toHaveBeenCalled();
    });

    it('"refused" leaves a template with no registration requirement alone (keyed on the declaration, not on a name)', async () => {
      process.env[KEY] = 'refused';
      const out = await build(null).service.generate(T, 'x', 'letter', staff);
      expect(out.bytes.length).toBeGreaterThan(0);
      const sameName = await refusal(
        build({ ...withNumber, gstRegistered: true }, []).service.generate(T, 'x', 'letter', staff),
      );
      expect(sameName).toBeNull();
    });

    it('an unrecognised value is refused too (fails closed)', async () => {
      process.env[KEY] = 'maybe';
      const r = await refusal(build({ ...withNumber, gstRegistered: true }).service.generate(T, 'x', 'tax_invoice', staff));
      expect(r).toMatchObject({ status: 409, body: { details: { reason: 'registration_documents_off' } } });
    });
  });

  it('record-level requires (not firm facts) keep their existing refusal', async () => {
    const { service } = build({ ...withNumber, gstRegistered: true }, [needsClient]);
    const r = await refusal(service.generate(T, 'x', 'needs_client', staff));
    expect(r!.status).toBe(400);
    expect(r!.body.code).toBeUndefined();
    expect(String(r!.body.message)).toMatch(/client\.fullName/);
  });

  it('gstRegistered true with the number: printed', async () => {
    const { service, profileRepo } = build({ ...withNumber, gstRegistered: true });
    const out = await service.generate(T, 'x', 'tax_invoice', staff);
    expect(out.bytes.length).toBeGreaterThan(0);
    expect(out.unresolved).toEqual([]);
    // Tenant scope: the profile is read by the JWT's tenant id, under RLS.
    expect(profileRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: T } }));
  });

  it('a hyphenated scheme placeholder is substituted, not left as literal braces (it never was before)', () => {
    const unresolved: string[] = [];
    const out = substitute('ABN {{tenant.profile.registration.AU-ABN}}', { tenant: { profile: { registration: { 'AU-ABN': '51824753556' } } } }, unresolved);
    expect(out).toBe('ABN 51824753556');
    expect(unresolved).toEqual([]);
  });

  it('Owen 2026-12-18: a registration only in fileName or label is not printed (only header, footer and blocks reach the page)', () => {
    const reg = 'tenant.profile.registration.' + SCHEME;
    expect(unprintedRequirements({ ...unprinted, fileName: `invoice-{{${reg}}}` })).toEqual([reg]);
    expect(unprintedRequirements({ ...unprinted, label: `Tax invoice {{${reg}}}` })).toEqual([reg]);
    expect(unprintedRequirements({ ...unprinted, footer: `ABN {{${reg}}}` })).toEqual([]);
    expect(
      templatePrintingProblem({ ...unprinted, requiresTrue: ['tenant.profile.gstRegistered'], fileName: `x-{{${reg}}}` }),
    ).toEqual({ reason: 'registration_not_printed', notPrinted: [reg] });
  });

  it('unprintedRequirements: printed in the header counts; required only in requiresTrue counts too', () => {
    expect(unprintedRequirements({ ...unprinted, header: 'ABN {{ tenant.profile.registration.AU-ABN }}' })).toEqual([]);
    expect(unprintedRequirements({ ...unprinted, requires: [], requiresTrue: ['tenant.profile.registration.AU-ACN'] })).toEqual([
      'tenant.profile.registration.AU-ACN',
    ]);
    expect(unprintedRequirements(plain)).toEqual([]);
  });

  it('a template that never mentions tenant.profile does not read the profile (and still generates)', async () => {
    const { service, profileRepo } = build(null);
    await service.generate(T, 'x', 'letter', staff);
    expect(profileRepo.findOne).not.toHaveBeenCalled();
  });
});
