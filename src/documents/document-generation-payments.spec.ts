import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DocumentGenerationService, type DocumentTemplate } from './document-generation.service';
import { PaymentGateService } from '../billing/payment-gate.service';
import { charge, fakePaymentRepo, FakePaymentRow } from '../billing/payment-gate-fakes.forspec';
import type { Actor } from '../common/access';

/**
 * Owen's F-A: which charges a generated cost agreement or tax invoice lists
 * and totals.
 *
 * Before: `buildContext` loaded `{ tenantId, entityId }` OR
 * `{ tenantId, clientId: entityId }`. A charge raised from the client page is
 * stored with `entityId: null` and the client's resolved `users.id`, so on a
 * matter it matched neither branch and never appeared; on a person record
 * the raw person id matched only rows written before write-side resolution.
 * And `paymentsTotal` summed every row — inbound and outbound together, in
 * whatever currencies — under the first row's currency code.
 *
 * Now: the record's client is resolved with `PaymentsService.clientIdsForRead`
 * (the same read the ledger uses), only inbound charges are listed and
 * totalled, and a total over more than one currency is refused with a 400
 * rather than printed.
 */
describe('DocumentGenerationService — which payments a document carries (F-A)', () => {
  const T = 't-immi';
  const STAFF: Actor = { id: 'staff-1', roles: ['staff'] };
  const MATTER = 'matter-1';
  const PERSON = 'person-1';
  const PERSON_USER = 'user-1';

  const PACK_WITH_BINDING = {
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

  const invoice: DocumentTemplate = {
    key: 'tax_invoice',
    label: 'Tax invoice',
    requires: ['paymentsTotal'],
    blocks: [
      {
        type: 'table',
        columns: ['Item', 'Amount'],
        from: '{{payments}}',
        cells: ['{{item.description}}', '{{item.amount}}'],
      },
      { type: 'paragraph', text: 'Total {{paymentsTotal}}' },
    ],
  };
  const letter: DocumentTemplate = {
    key: 'letter',
    label: 'Letter',
    blocks: [{ type: 'paragraph', text: 'Dear {{client.fullName}}' }],
  };

  function build(opts: {
    entity: Record<string, unknown>;
    rows: FakePaymentRow[];
    pack?: unknown;
    templates?: DocumentTemplate[];
    order?: string[];
  }) {
    const order = opts.order ?? [];
    const repo = fakePaymentRepo(opts.rows);
    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        order.push('entity');
        if (where.tenantId !== T) return null;
        if (where.id === opts.entity.id) return opts.entity;
        // A matter's client is now loaded for its name (simulation finding 4,
        // document-generation-linked-client.spec.ts).
        return where.id === PERSON ? person : null;
      }),
    };
    const payments = {
      clientIdsForRead: jest.fn(async (_t: string, id: string) =>
        id === PERSON ? [PERSON, PERSON_USER] : [id],
      ),
    };
    const packs = {
      sectionWithPack: jest.fn(async () => ({
        pack: { code: 'immigration' },
        section: opts.templates ?? [invoice],
      })),
      forVertical: jest.fn(async () => opts.pack ?? PACK_WITH_BINDING),
    };
    const gate = new PaymentGateService(
      {} as any,
      packs as any,
      payments as any,
      {} as any,
      {} as any,
    );
    const access = {
      assertOwnsEntity: jest.fn(async (_t: string, id: string) => {
        order.push('access');
        if (id === 'foreign') throw new NotFoundException('Not found');
      }),
    };
    const service = new DocumentGenerationService(
      packs as any,
      entityRepo as any,
      repo as any,
      { findOne: async () => ({ name: 'Acme', slug: 'acme' }) } as any,
      { upload: jest.fn() } as any,
      access as any,
      payments as any,
      gate,
    );
    return { service, repo, payments, entityRepo, access };
  }

  const matter = (clientId: string | null) => ({
    id: MATTER,
    tenantId: T,
    type: 'case',
    firstName: 'Priya',
    verticalAttributes: { matter: { stage: 'apf', clientId } },
  });
  const person = { id: PERSON, tenantId: T, type: 'person', firstName: 'Priya', verticalAttributes: {} };

  /** The rendered context, read back through the template's `requires`. */
  async function context(service: DocumentGenerationService, entityId: string) {
    return (service as any).buildContext(T, STAFF, entityId, 'immigration');
  }

  it('lists a client-page charge (entityId null, resolved users.id) on the matter\'s invoice', async () => {
    const clientCharge = charge({ tenantId: T, entityId: null, clientId: PERSON_USER, description: 'Engagement fee' });
    const { service } = build({ entity: matter(PERSON), rows: [clientCharge] });
    const ctx = (await context(service, MATTER)).context;
    expect(ctx.payments.map((p: any) => p.description)).toEqual(['Engagement fee']);
    expect(ctx.paymentsTotal).toBe('AUD 330.00');
  });

  it('does not list a charge belonging to another matter of the same client', async () => {
    const { service } = build({
      entity: matter(PERSON),
      rows: [
        charge({ tenantId: T, entityId: MATTER, description: 'This matter' }),
        charge({ tenantId: T, entityId: 'matter-2', clientId: PERSON_USER, description: 'Other matter' }),
      ],
    });
    const ctx = (await context(service, MATTER)).context;
    expect(ctx.payments.map((p: any) => p.description)).toEqual(['This matter']);
  });

  it('on a person record, lists every charge stored under either of the client\'s ids', async () => {
    const { service, payments } = build({
      entity: person,
      rows: [
        charge({ tenantId: T, entityId: null, clientId: PERSON_USER, description: 'resolved' }),
        charge({ tenantId: T, entityId: null, clientId: PERSON, description: 'legacy' }),
        charge({ tenantId: T, entityId: MATTER, clientId: PERSON_USER, description: 'on a matter' }),
      ],
    });
    const ctx = (await context(service, PERSON)).context;
    expect(ctx.payments.map((p: any) => p.description).sort()).toEqual(['legacy', 'on a matter', 'resolved']);
    expect(payments.clientIdsForRead).toHaveBeenCalledWith(T, PERSON);
  });

  it('never lists or totals an outbound row', async () => {
    const { service } = build({
      entity: matter(PERSON),
      rows: [
        charge({ tenantId: T, entityId: MATTER, amountMinor: '10000' }),
        charge({ tenantId: T, entityId: MATTER, amountMinor: '305000', direction: 'outbound' }),
      ],
    });
    const ctx = (await context(service, MATTER)).context;
    expect(ctx.payments).toHaveLength(1);
    expect(ctx.paymentsTotal).toBe('AUD 100.00');
  });

  it('never reads another tenant\'s rows', async () => {
    const { service } = build({
      entity: matter(PERSON),
      rows: [charge({ tenantId: 't-other', entityId: MATTER })],
    });
    expect((await context(service, MATTER)).context.payments).toEqual([]);
  });

  it('refuses with 400, naming the currencies, when a template totals charges in more than one currency', async () => {
    const { service } = build({
      entity: matter(PERSON),
      rows: [
        charge({ tenantId: T, entityId: MATTER, currency: 'AUD' }),
        charge({ tenantId: T, entityId: MATTER, currency: 'NZD' }),
      ],
    });
    const err = await service
      .generate(T, 'immigration', 'tax_invoice', STAFF, MATTER)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.message)).toMatch(/AUD/);
    expect(String(err.message)).toMatch(/NZD/);
  });

  it('still renders a template that does not total, whatever the currencies', async () => {
    const { service } = build({
      entity: matter(PERSON),
      templates: [letter],
      rows: [
        charge({ tenantId: T, entityId: MATTER, currency: 'AUD' }),
        charge({ tenantId: T, entityId: MATTER, currency: 'NZD' }),
      ],
    });
    await expect(service.generate(T, 'immigration', 'letter', STAFF, MATTER)).resolves.toBeDefined();
  });

  it('with no client attribute declared, lists only the record\'s own charges', async () => {
    const { service, payments } = build({
      entity: matter(PERSON),
      pack: { code: 'immigration', version: '2.6.0', schema: { workflows: [] } },
      rows: [
        charge({ tenantId: T, entityId: null, clientId: PERSON_USER }),
        charge({ tenantId: T, entityId: MATTER, description: 'own' }),
      ],
    });
    const ctx = (await context(service, MATTER)).context;
    expect(ctx.payments.map((p: any) => p.description)).toEqual(['own']);
    expect(payments.clientIdsForRead).not.toHaveBeenCalled();
  });

  it('keeps the ownership check first: nothing is loaded for a record the caller may not reach', async () => {
    const order: string[] = [];
    const { service, repo, payments } = build({ entity: matter(PERSON), rows: [], order });
    await expect(
      service.generate(T, 'immigration', 'tax_invoice', STAFF, 'foreign'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(order).toEqual(['access']);
    expect(repo.find).not.toHaveBeenCalled();
    expect(payments.clientIdsForRead).not.toHaveBeenCalled();
  });
});
