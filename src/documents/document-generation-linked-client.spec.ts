import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';
import { DocumentGenerationService, type DocumentTemplate } from './document-generation.service';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo } from '../billing/payment-gate-fakes.forspec';
import type { Actor } from '../common/access';

/**
 * Simulation finding 4: `POST /documents/generate/cost_agreement` (and
 * `tax_invoice`) from a MATTER failed 400 "client.fullName … not available".
 * The generator printed the record's own name columns as the client, and a
 * matter carries none: its client is the person named at the pack's
 * `clientAttribute` (`matter.clientId` on the AU visa matter), the same
 * binding the payment gate reads.
 *
 * Now, for a record whose type the pack binds: the name, email and phone
 * come from the linked client record; `client.id`, `client.attributes`,
 * type and status stay the record's own (templates print `client.id` as the
 * matter reference and read `client.attributes.matter.*`). No client linked
 * is a clear coded 400, not a missing-placeholder message. `assertOwnsEntity`
 * still runs before anything is loaded.
 */
describe('DocumentGenerationService: the client of a matter comes from the pack binding', () => {
  const T = 't-immi';
  const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };
  const PERSON = 'person-1';

  const PACK = {
    code: 'au-immigration',
    version: '2.9.0',
    schema: {
      workflows: [
        {
          id: 'wf_visa_matter',
          entityType: 'case',
          stageAttribute: 'matter.stage',
          clientAttribute: 'matter.clientId',
          steps: [],
        },
      ],
    },
  };

  const costAgreement: DocumentTemplate = {
    key: 'cost_agreement',
    label: 'Cost agreement',
    requires: ['client.fullName', 'paymentsTotal'],
    blocks: [
      { type: 'paragraph', text: 'Between {{tenant.name}} and {{client.fullName}}.' },
      { type: 'paragraph', text: 'Matter reference {{client.id}}; total {{paymentsTotal}}' },
    ],
  };

  const person = {
    id: PERSON,
    tenantId: T,
    type: 'person',
    firstName: 'Priya',
    lastName: 'Sharma',
    email: 'priya@example.test',
    phoneNumber: '+61400000000',
    verticalAttributes: { client: { nationality: 'IN' } },
  };
  const matter = (clientId: unknown) => ({
    id: 'matter-1',
    tenantId: T,
    type: 'case',
    status: 'open',
    // A matter carries no name of its own.
    verticalAttributes: { matter: { stage: 'apf', subclass: '482', clientId } },
  });

  function build(entity: Record<string, unknown>, pack: unknown = PACK) {
    const order: string[] = [];
    const records = new Map<string, any>([
      [entity.id as string, entity],
      [PERSON, person],
    ]);
    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        order.push(`load:${where.id}`);
        // Tenant scope, as the service must ask for it.
        return where.tenantId === T ? (records.get(where.id) ?? null) : null;
      }),
    };
    const payments = {
      clientIdsForRead: jest.fn(async (_t: string, id: string) => [id]),
    };
    const packs = {
      sectionWithPack: jest.fn(async () => ({ pack: { code: 'immigration' }, section: [costAgreement] })),
      forVertical: jest.fn(async () => pack),
    };
    const gate = new PaymentGateService({} as any, packs as any, payments as any, {} as any, {} as any);
    const access = {
      assertOwnsEntity: jest.fn(async (_t: string, id: string) => {
        order.push(`access:${id}`);
        if (id === 'foreign') throw new NotFoundException('Not found');
      }),
    };
    const service = new DocumentGenerationService(
      packs as any,
      entityRepo as any,
      fakePaymentRepo([charge({ tenantId: T, entityId: 'matter-1' })]) as any,
      { findOne: async () => ({ name: 'Acme', slug: 'acme' }) } as any,
      { upload: jest.fn() } as any,
      access as any,
      payments as any,
      gate,
    );
    return { service, entityRepo, order };
  }

  it('generates a cost agreement from a matter, naming the linked client', async () => {
    const { service, entityRepo, order } = build(matter(PERSON));
    const doc = await service.generate(T, 'immigration', 'cost_agreement', STAFF, 'matter-1');
    expect(doc.bytes.length).toBeGreaterThan(0);

    const { context } = await (service as any).buildContext(T, STAFF, 'matter-1', 'immigration');
    expect(context.client).toMatchObject({
      id: 'matter-1',
      fullName: 'Priya Sharma',
      firstName: 'Priya',
      lastName: 'Sharma',
      email: 'priya@example.test',
      phoneNumber: '+61400000000',
      type: 'case',
      attributes: { matter: { subclass: '482' } },
    });
    // The client is loaded by id AND tenant, after the matter was cleared.
    expect(entityRepo.findOne).toHaveBeenCalledWith({ where: { id: PERSON, tenantId: T } });
    expect(order.slice(0, 3)).toEqual(['access:matter-1', 'load:matter-1', `load:${PERSON}`]);
  });

  it.each([[null], [''], [undefined], [42]])(
    'a matter with no linked client (%j) is a clear coded 400, nothing rendered',
    async (clientId) => {
      const { service } = build(matter(clientId));
      const err = await service
        .generate(T, 'immigration', 'cost_agreement', STAFF, 'matter-1')
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      const body = (err as HttpException).getResponse() as any;
      expect(body.code).toBe('MER-VAL-0002');
      expect(body.message).toMatch(/no client linked/i);
      expect(body.details).toEqual({ reason: 'client_not_linked', clientAttribute: 'matter.clientId' });
    },
  );

  it('a linked client id that resolves to no record in this tenant is a 400 naming that, not a blank', async () => {
    const { service } = build(matter('ghost-person'));
    const err = await service
      .generate(T, 'immigration', 'cost_agreement', STAFF, 'matter-1')
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(((err as HttpException).getResponse() as any).details).toEqual({
      reason: 'client_not_found',
      clientAttribute: 'matter.clientId',
    });
  });

  it('assertOwnsEntity still runs first: a foreign matter is 404 with nothing loaded', async () => {
    const { service, entityRepo } = build({ ...matter(PERSON), id: 'foreign' });
    await expect(
      service.generate(T, 'immigration', 'cost_agreement', STAFF, 'foreign'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(entityRepo.findOne).not.toHaveBeenCalled();
  });

  it('a person record is its own client, unchanged', async () => {
    const { service } = build(person);
    const { context } = await (service as any).buildContext(T, STAFF, PERSON, 'immigration');
    expect(context.client).toMatchObject({ id: PERSON, fullName: 'Priya Sharma' });
  });

  it('a type the pack does not bind (GRC, or no binding) keeps the record\'s own name, as before', async () => {
    const { service } = build(
      { id: 'ob-1', tenantId: T, type: 'obligation', firstName: 'Quarterly return', verticalAttributes: {} },
      { code: 'grc', version: '2.1.0', schema: { workflows: [] } },
    );
    const { context } = await (service as any).buildContext(T, STAFF, 'ob-1', 'grc');
    expect(context.client).toMatchObject({ id: 'ob-1', fullName: 'Quarterly return' });
  });
});
