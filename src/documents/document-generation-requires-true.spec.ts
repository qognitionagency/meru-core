import { DocumentGenerationService, substitute, unprintedRequirements, type DocumentTemplate } from './document-generation.service';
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
    expect(r).toMatchObject({ status: 409, body: { code: 'MER-RES-0007', details: { notPrinted: ['tenant.profile.registration.' + SCHEME] } } });
    expect(profileRepo.findOne).not.toHaveBeenCalled();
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
