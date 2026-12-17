import { ServiceUnavailableException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { PaymentDirection, PaymentStatus } from './entities/payment.entity';
import { AuditAction } from '../audit/entities/audit-log.entity';

/**
 * Dev browser run (2026-12-17): `GET /payments/export`, the firm's ledger as
 * CSV. Same scoping as `GET /payments` (staff: the firm's rows and its
 * filters; a client: only their own inbound rows, forced). Capped, and a
 * capped file says so (`X-Export-Truncated`). Audited as an export before
 * the file is produced. Inbound and outbound are never summed: the file has
 * no total row.
 */
describe('PaymentsService.exportCsv / GET /payments/export', () => {
  const T = 'tenant-1';
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'p1', tenantId: T, direction: PaymentDirection.INBOUND, status: PaymentStatus.PENDING,
    currency: 'AUD', amountMinor: '150000', description: 'Professional fees, stage 1', reference: 'INV-1',
    payee: null, clientId: 'client-user-1', entityId: 'case-1', feeKind: 'firm', feeKey: 'prof', atStep: 'signup_payment',
    dueDate: new Date('2026-12-20T00:00:00Z'), paidAt: null, createdAt: new Date('2026-12-17T00:00:00Z'), ...over,
  });

  function build(opts: { items?: any[]; total?: number; auditFails?: boolean } = {}) {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    let take: number | undefined;
    const qb: any = {
      where: (c: string, p?: object) => (where.push(c), Object.assign(params, p ?? {}), qb),
      andWhere: (c: string, p?: object) => (where.push(c), Object.assign(params, p ?? {}), qb),
      orderBy: () => qb,
      skip: () => qb,
      take: (n: number) => ((take = n), qb),
      getManyAndCount: async () => [opts.items ?? [row()], opts.total ?? (opts.items ?? [row()]).length],
    };
    const audit = {
      logEvent: jest.fn(async () => {
        if (opts.auditFails) throw new Error('audit down');
        return {};
      }),
    };
    const service = new PaymentsService({ createQueryBuilder: () => qb } as any, {} as any, audit as any, {} as any);
    return { service, where, params, audit, take: () => take };
  }
  const staff = { id: 'staff-1', email: 's@firm.test' };

  it('staff: the firm ledger, both directions as rows, the query filters honoured, no total row', async () => {
    const w = build({
      items: [row(), row({ id: 'p2', direction: PaymentDirection.OUTBOUND, amountMinor: '49000', payee: 'Dept of Home Affairs' })],
    });
    const out = await w.service.exportCsv(T, { status: PaymentStatus.PENDING } as any, null, staff);
    expect(w.where[0]).toBe('p."tenantId" = :tenantId');
    expect(w.params).toMatchObject({ tenantId: T, status: PaymentStatus.PENDING });
    expect(w.where.some((c) => c.includes('clientId'))).toBe(false);
    const lines = out.csv.trim().split(/\r?\n/); // RFC 4180 line endings
    expect(lines[0]).toBe(
      'id,direction,status,currency,amountMinor,description,reference,payee,clientId,entityId,feeKind,feeKey,atStep,dueDate,paidAt,createdAt',
    );
    expect(lines).toHaveLength(3);
    expect(out.csv).not.toMatch(/total/i);
    expect(out).toMatchObject({ rows: 2, truncated: false });
  });

  it('a client: forced to their own INBOUND rows, whatever the query asks', async () => {
    const w = build();
    await w.service.exportCsv(T, { direction: PaymentDirection.OUTBOUND, clientId: 'someone-else' } as any, 'client-user-1', {
      id: 'client-user-1',
    });
    expect(w.params).toMatchObject({ clientId: 'client-user-1', direction: PaymentDirection.INBOUND });
  });

  it('capped at 10,000 rows, and says so when the cap was hit', async () => {
    const w = build({ total: 10_001 });
    const out = await w.service.exportCsv(T, {} as any, null, staff);
    expect(w.take()).toBe(10_000);
    expect(out.truncated).toBe(true);
  });

  it('audited as an export before the file exists; no audit row, no file (503)', async () => {
    const ok = build({ total: 10_001 });
    await ok.service.exportCsv(T, { direction: PaymentDirection.INBOUND } as any, null, staff);
    expect(ok.audit.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: T,
        userId: 'staff-1',
        action: AuditAction.EXPORT,
        entityType: 'payment',
        context: expect.objectContaining({
          event: 'payments.exported',
          scope: 'tenant',
          rows: 1,
          truncated: true,
          filters: expect.objectContaining({ direction: PaymentDirection.INBOUND }),
        }),
      }),
    );
    const bad = build({ auditFails: true });
    await expect(bad.service.exportCsv(T, {} as any, null, staff)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  describe('the route', () => {
    const res = () => {
      const headers: Record<string, string> = {};
      return { headers, setHeader: (k: string, v: string) => (headers[k] = v), send: jest.fn() };
    };
    const controller = (exportCsv: jest.Mock) =>
      new PaymentsController({ exportCsv } as any, {} as any, {} as any);

    it('a client is scoped to themselves; CSV headers set; X-Export-Truncated when capped', async () => {
      const exportCsv = jest.fn(async () => ({ csv: 'id\n', rows: 0, truncated: true }));
      const r = res();
      await controller(exportCsv).exportLedger(
        { user: { id: 'client-user-1', tenantId: T, roles: ['client'] } } as any,
        r as any,
        {} as any,
      );
      expect(exportCsv).toHaveBeenCalledWith(T, {}, 'client-user-1', expect.objectContaining({ id: 'client-user-1' }));
      expect(r.headers['Content-Type']).toBe('text/csv; charset=utf-8');
      expect(r.headers['X-Export-Truncated']).toBe('true');
      expect(r.send).toHaveBeenCalledWith('id\n');
    });

    it('staff reach the whole firm; no truncation header when not capped', async () => {
      const exportCsv = jest.fn(async () => ({ csv: 'id\n', rows: 0, truncated: false }));
      const r = res();
      await controller(exportCsv).exportLedger({ user: { id: 'staff-1', tenantId: T, roles: ['staff'] } } as any, r as any, {} as any);
      expect(exportCsv).toHaveBeenCalledWith(T, {}, null, expect.objectContaining({ id: 'staff-1' }));
      expect(r.headers['X-Export-Truncated']).toBeUndefined();
    });

    it('is declared before GET /payments/:id, so "export" is never read as an id', () => {
      const names = Object.getOwnPropertyNames(PaymentsController.prototype);
      expect(names.indexOf('exportLedger')).toBeGreaterThan(-1);
      expect(names.indexOf('exportLedger')).toBeLessThan(names.indexOf('findOne'));
    });
  });
});
