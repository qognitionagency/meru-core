/**
 * Test-only helpers for the payment-gate specs: an in-memory `payments`
 * repository that evaluates the TypeORM find options the gate builds, so the
 * specs assert on which rows block rather than on the shape of a query.
 *
 * Understands exactly the FindOperators `PaymentGateService` uses — `In`,
 * `IsNull`, `Equal`, `Or` — and throws on anything else, so a change to the
 * query that this matcher cannot read fails loudly instead of matching all.
 */
import { FindOperator } from 'typeorm';

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond instanceof FindOperator) {
    const op = cond as FindOperator<unknown>;
    switch (op.type) {
      case 'in':
        return (op.value as unknown as unknown[]).includes(value);
      case 'isNull':
        return value === null || value === undefined;
      case 'equal':
        return value === op.value;
      case 'or':
        return (op.value as unknown as unknown[]).some((c) => matchValue(value, c));
      default:
        throw new Error(`payment-gate spec matcher: unsupported operator '${op.type}'`);
    }
  }
  return value === cond;
}

export function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, cond]) => matchValue(row[k], cond));
}

export interface FakePaymentRow {
  id: string;
  tenantId: string;
  direction: 'inbound' | 'outbound';
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'cancelled';
  entityId: string | null;
  clientId: string | null;
  atStep: string | null;
  planKey: string | null;
  amountMinor: string;
  currency: string;
  description: string;
  dueDate: Date | null;
  createdAt: Date;
}

let seq = 0;
export function charge(over: Partial<FakePaymentRow>): FakePaymentRow {
  seq += 1;
  return {
    id: `pay-${seq}`,
    tenantId: 't-immi',
    direction: 'inbound',
    status: 'pending',
    entityId: null,
    clientId: null,
    atStep: null,
    planKey: null,
    amountMinor: '33000',
    currency: 'AUD',
    description: 'Engagement fee',
    dueDate: null,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, seq)),
    ...over,
  };
}

/** A `payments` repository over `rows`, recording every query it answers. */
export function fakePaymentRepo(rows: FakePaymentRow[]) {
  const calls: unknown[] = [];
  return {
    calls,
    find: jest.fn(async (opts: { where: Record<string, unknown> | Record<string, unknown>[]; take?: number; order?: Record<string, string> }) => {
      calls.push(opts);
      const wheres = Array.isArray(opts.where) ? opts.where : [opts.where];
      const hit = rows
        .filter((r) => wheres.some((w) => matchesWhere(r as unknown as Record<string, unknown>, w)))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return opts.take ? hit.slice(0, opts.take) : hit;
    }),
  };
}
