import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';
import {
  Payment,
  PaymentDirection,
  PaymentStatus,
} from './entities/payment.entity';
import {
  CreatePaymentDto,
  ListPaymentsQueryDto,
  SettlePaymentDto,
} from './dto/payment.dto';
import { User } from '../iam/entities/user.entity';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import {
  EntityType,
  UniversalEntity,
} from '../crm/entities/universal-entity.entity';
import { AuditService } from '../audit/audit.service';
import { AuditAction, AuditSeverity } from '../audit/entities/audit-log.entity';
import type { Actor } from '../common/access';
import { MeruErrorCode, type UserPayload } from '../common/types';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import {
  readAttributePath,
  stageBindingOf,
} from '../tenant/services/pack-stage-binding';
import { toCsv } from '../common/csv';

/** The caller as the controller passes it: JWT roles, plus the impersonation marker. */
type PaymentActor = Actor & { impersonatedBy?: UserPayload['impersonatedBy'] };

/** ADR 0036 D3a: the cancel reason, trimmed, 10..500 characters. */
const CANCEL_REASON_MIN = 10;
const CANCEL_REASON_MAX = 500;

/**
 * The firm's receivables ledger — what its clients owe it for services.
 *
 * **No payment processor is involved, by design.** Stripe in this platform is
 * Meru collecting subscription money *from* tenants (that is BILL:
 * `subscriptions`, `invoices`, `/billing/checkout`). A firm collects its own
 * client fees through its own arrangements — bank transfer, card terminal,
 * trust account — and records the settlement here. Wiring client fees through
 * the platform's Stripe key would settle a client's visa fee into Meru's
 * balance, which is a silent financial misroute, and doing it properly would
 * mean Stripe Connect, money-transmission licensing and holding client funds.
 * This table records money; it never moves it.
 *
 * Two rules run through everything here:
 *
 * 1. **Money is integer minor units.** The column is `bigint`, so TypeORM
 *    returns a string; it is converted at the edge and never becomes a float
 *    mid-calculation.
 * 2. **A client sees only their own rows.** RLS separates tenants and nothing
 *    else, so every read path takes an explicit `clientId` restriction — the
 *    same defect class as the CRM leak fixed in 32147ed, where a client token
 *    received every case in the firm.
 * 3. **`clientId` is written, not merely read, as a real `users.id`.** The UI
 *    that raises a charge knows a client only as a CRM entity id, so every
 *    write resolves that to the matching `users` row first — see
 *    {@link resolveClientUserId}. Without it, rule 2 enforces an id nothing
 *    could ever satisfy: the client's ledger was correctly restricted to an
 *    id that never matched, which read as "no charges" rather than "broken".
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    // Not `@InjectRepository(User)` / `@InjectRepository(UniversalEntity)`:
    // both entities are already in the global `ALL_ENTITIES` catalogue
    // (src/config/entities.ts), so a plain `DataSource.getRepository` reaches
    // them without wiring `BillingModule` into `IamModule` and `CrmModule` —
    // same pattern as `TenantProvisioningService` (tenant-provisioning.service.ts:429).
    // Used only by {@link resolveClientUserId} and {@link clientIdsForRead}.
    @InjectDataSource()
    private readonly dataSource: DataSource,
    // Simulation finding 5: raising and settling a charge wrote no audit row.
    private readonly audit: AuditService,
    // ADR 0036: `atStep` on create is checked against the pack's stage
    // binding, and a cancellation's audit severity reads whether the record
    // sits at a gated step. Pack rows are not tenant data; the ambient
    // tenant's pin is resolved by `VerticalPackService`.
    private readonly packs: VerticalPackService,
  ) {}

  /**
   * One audit row for a committed ledger write, best-effort: the row has
   * already been saved, so a failed audit write is logged as an error rather
   * than failing a request the caller would retry into a duplicate charge.
   * Ids, direction, amount in minor units, currency and status only.
   *
   * Tenant scope: written under the caller's own `tenantId` (from the JWT);
   * `audit_logs` is tenant-scoped under RLS.
   */
  private async auditWrite(row: Parameters<AuditService['logEvent']>[0]): Promise<void> {
    try {
      await this.audit.logEvent(row);
    } catch (err) {
      this.logger.error(
        `Audit row failed for payment ${row.entityId} (${String(row.context?.event)}): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /** `bigint` arrives as a string. Expose a number, and never compute on it. */
  private present(p: Payment) {
    return {
      ...p,
      amountMinor: Number(p.amountMinor),
    };
  }

  /**
   * Resolve whatever id staff supplied as `clientId` to a real `users.id`.
   *
   * `Payment.clientId` is documented as `users.id` because it is the
   * authorisation key that keeps one client's ledger from another's — see the
   * doc comment on the column. But the only UI that raises a charge
   * (ImmiStack's `RequestPaymentDialog`, via the `/clients/:id` page) knows a
   * client only as a CRM `universal_entities.id`: a client is a Universal
   * Entity of `type: 'person'`, and their IAM `users` row — created later, by
   * `IamService.inviteUser`, once someone gets around to inviting them — carries
   * no column linking back to it. Email is the only attribute both sides share.
   *
   * Left unresolved, every charge staff raised stored an id that could never
   * equal any real client's `req.user.id`, so `GET /payments` and
   * `/payments/summary` returned empty for every client login — forever, and
   * silently: an honest-looking "nothing here" hiding a broken join
   * (CLAUDE.md §5.2, "unknown is never clear").
   *
   * Resolution order, cheapest and most certain first:
   *
   * 1. `clientId` already names a `users` row in this tenant, *and that row
   *    holds the `client` role* — the documented, correct shape. Used as-is,
   *    so a caller that already gets this right (or a future one that does)
   *    pays no extra query and changes no behaviour. The role check is not
   *    optional: without it, a staff, firm_admin or platform_admin id typed
   *    into the same field resolves too, and a charge raised against a
   *    colleague's id by typo lands in that colleague's own `GET /payments`
   *    — `Payment.clientId` authorises a client's view of their own ledger,
   *    and a non-client holding that id defeats the check by construction.
   *    A matching non-client id is **refused (400)** rather than falling
   *    through to step 2, because it will not also resolve there and a 404
   *    would misreport a real id as unknown.
   * 2. `clientId` names a CRM person entity in this tenant. Resolve to the
   *    `users` row sharing its email, compared case-insensitively: neither
   *    `users.email` nor `universal_entities.email` is normalised on write
   *    anywhere in this codebase (checked `IamService.inviteUser` and
   *    `CrmService.createEntity`), so the comparison has to be, not the
   *    storage — the same reasoning `CrmAccessService.ownsEntity` uses for
   *    the equivalent `subjectEmail` comparison.
   * 3. The person exists but nobody has invited them — there is no `users`
   *    row to authorise against. Storing `clientId: null` would make the
   *    charge invisible to *every* client, which is this exact bug, only
   *    earlier. **Refused (400)** with a message that says what to do,
   *    rather than silently recording a charge nobody can ever be shown.
   * 4. Neither a user nor a person record exists with this id in this tenant —
   *    a bad id, not a timing issue. **404**, matching how every other id
   *    lookup in this controller treats "does not exist here".
   */
  /**
   * Public because `FeeScheduleService.expand` writes `Payment` rows on a
   * second path and must resolve the same way — see the note on
   * `Payment.clientId`. Two writers storing two different id spaces into one
   * authorisation column is how this defect existed at all.
   */
  async resolveClientUserId(
    tenantId: string,
    clientId: string,
  ): Promise<string> {
    const userRepo = this.dataSource.getRepository(User);

    const directUser = await userRepo.findOne({
      where: { id: clientId, tenantId },
    });
    if (directUser) {
      if (!directUser.roles?.includes(PlatformRole.CLIENT)) {
        throw new BadRequestException(
          "That id belongs to a staff account, not a client's — a charge " +
            "cannot be raised against a colleague's ledger. Pass the " +
            'client CRM entity id instead.',
        );
      }
      return directUser.id;
    }

    const person = await this.dataSource.getRepository(UniversalEntity).findOne({
      where: { id: clientId, tenantId, type: EntityType.PERSON },
    });

    if (!person) {
      throw new NotFoundException(
        'No client with that id in this tenant — not a users.id, and not a ' +
          'person record either',
      );
    }

    if (!person.email) {
      throw new BadRequestException(
        `${person.firstName ?? 'This client'}'s record has no email on file, ` +
          'so there is no way to find — or ever notify — the account this ' +
          'charge would belong to. Add an email to the client record first.',
      );
    }

    const user = await this.userByEmail(tenantId, person.email);

    if (!user) {
      throw new BadRequestException(
        `${person.firstName ?? 'This client'} has not been invited yet, so ` +
          'there is no account for this charge to belong to. Invite them ' +
          '(POST /iam/users/invite) before raising a charge — otherwise the ' +
          "charge would be recorded but could never appear in anyone's portal.",
      );
    }

    return user.id;
  }

  /**
   * The `users` row a person record resolves to. One copy, shared by the
   * write path ({@link resolveClientUserId}) and the read path
   * ({@link clientIdsForRead}), so the two can never disagree on which login
   * a person is.
   *
   * Tenant scope: `u."tenantId" = :tenantId` explicitly, on top of RLS on the
   * runtime connection (`meru_app`, `app.current_tenant_id`). Case-insensitive
   * by comparison, not by index — see resolveClientUserId's doc for why.
   */
  private userByEmail(tenantId: string, email: string): Promise<User | null> {
    return this.dataSource
      .getRepository(User)
      .createQueryBuilder('u')
      .where('u."tenantId" = :tenantId', { tenantId })
      .andWhere('LOWER(u.email) = LOWER(:email)', { email })
      .getOne();
  }

  /**
   * Every `payments."clientId"` value that a staff caller's `?clientId=` means.
   *
   * The read-side mirror of {@link resolveClientUserId}. ImmiStack filters the
   * ledger by the CRM person id it has to hand (the matter's `clientId`, the
   * client page's route param), but the write path stores the resolved
   * `users.id`. Filtering on the raw value returned an empty — and, by
   * `hasNext: false`, *complete* — ledger for every charge raised since write
   * resolution shipped: a pending charge read as "Nothing owing", and the
   * matter payment gate opened on it (CLAUDE.md §5.2).
   *
   * Returns the distinct set of the raw id and, when it names a person in
   * this tenant with an invited login, that login's `users.id`. The raw id is
   * always kept: rows written before resolution shipped are stored under the
   * person id itself.
   *
   * **Never throws.** On the write path an id that resolves to nobody is a
   * 404/400, because a charge must belong to someone. On a read it is simply
   * a filter that matches nothing, and the answer is an empty list. Nor does
   * it refuse a staff `users.id` here: a read of rows stored under that id
   * reveals nothing a staff caller cannot already list unfiltered.
   *
   * **Never with a client's query value.** On the ledger read it is called
   * solely when `forceClientId` is null, i.e. the caller has tenant-wide reach
   * (`PaymentsController.clientScope`); a client-scoped caller's filter is
   * their own id and is never resolved or widened from the query. The other
   * callers (`PaymentGateService`, `DocumentGenerationService`) pass the
   * client reference stored on a record the caller was already allowed to
   * reach.
   *
   * Tenant scope: both lookups name `tenantId` explicitly (`users` by
   * `{ id, tenantId }` and by `u."tenantId"`, `universal_entities` by
   * `{ id, tenantId, type: person }`), on top of RLS on the connection. A
   * person id from another tenant therefore resolves to nothing, and the
   * `IN` filter the caller builds stays under `p."tenantId" = :tenantId`.
   *
   * Public (ADR 0030 D2) so the payment gate and document generation resolve
   * a client the same way the ledger the UI shows does. Both pass an id read
   * from a STORED record, never one taken from a request.
   */
  async clientIdsForRead(
    tenantId: string,
    clientId: string,
  ): Promise<string[]> {
    const directUser = await this.dataSource
      .getRepository(User)
      .findOne({ where: { id: clientId, tenantId } });
    if (directUser) return [clientId];

    const person = await this.dataSource
      .getRepository(UniversalEntity)
      .findOne({ where: { id: clientId, tenantId, type: EntityType.PERSON } });
    if (!person?.email) return [clientId];

    const user = await this.userByEmail(tenantId, person.email);
    return user && user.id !== clientId ? [clientId, user.id] : [clientId];
  }

  /**
   * The `clientId` restriction shared by `list` and `summary`.
   *
   * The forced value overwrites rather than combines: a client must not be
   * able to widen their view by passing ?clientId= for somebody else, so
   * their own id is used as-is and the query value is never read.
   */
  private async applyClientFilter(
    qb: SelectQueryBuilder<Payment>,
    tenantId: string,
    queryClientId: string | undefined,
    forceClientId: string | null,
  ): Promise<void> {
    if (forceClientId) {
      qb.andWhere('p."clientId" = :clientId', { clientId: forceClientId });
      return;
    }
    if (!queryClientId) return;
    // Tenant scope: `clientIdsForRead` resolves within `tenantId` only, and
    // the caller's query builder already carries `p."tenantId" = :tenantId`.
    const clientIds = await this.clientIdsForRead(tenantId, queryClientId);
    qb.andWhere('p."clientId" IN (:...clientIds)', { clientIds });
  }

  async list(
    tenantId: string,
    query: ListPaymentsQueryDto,
    /** Non-null forces the result to one client, whatever the query asked. */
    forceClientId: string | null,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    const [items, total] = await (
      await this.ledgerQuery(tenantId, query, forceClientId)
    )
      .orderBy('p."createdAt"', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return { items: items.map((p) => this.present(p)), total, page, limit };
  }

  /**
   * `GET /payments/export`: the same ledger as `list`, same filters and the
   * same forced client scope, as CSV. One row per charge; **no total row**,
   * because inbound and outbound are never summed (CLAUDE.md §5.4b) and a
   * client's file has inbound rows only.
   *
   * Capped at 10,000 rows; `truncated` says the cap was hit (the count query
   * ignores `take`). Audited as an export, strictly, BEFORE the file is
   * produced: an export that cannot be recorded is refused (503), because
   * the file leaves the building and the audit row is the only trace.
   *
   * Tenant scope: `ledgerQuery` (explicit `p."tenantId"` plus RLS on the
   * connection); a client is forced to their own id and inbound.
   */
  async exportCsv(
    tenantId: string,
    query: ListPaymentsQueryDto,
    forceClientId: string | null,
    actor: { id: string; email?: string },
  ): Promise<{ csv: string; rows: number; truncated: boolean }> {
    const MAX_ROWS = 10_000;
    const [items, total] = await (
      await this.ledgerQuery(tenantId, query, forceClientId)
    )
      .orderBy('p."createdAt"', 'DESC')
      .take(MAX_ROWS)
      .getManyAndCount();
    const truncated = total > items.length;

    try {
      await this.audit.logEvent({
        tenantId,
        userId: actor.id,
        userEmail: actor.email,
        action: AuditAction.EXPORT,
        severity: AuditSeverity.INFO,
        entityType: 'payment',
        entityId: 'ledger',
        description:
          `Payment ledger exported as CSV: ${items.length} row(s)` +
          (truncated ? ` of ${total} (capped)` : ''),
        context: {
          event: 'payments.exported',
          scope: forceClientId ? 'own' : 'tenant',
          rows: items.length,
          total,
          truncated,
          filters: {
            direction: forceClientId ? PaymentDirection.INBOUND : query.direction ?? null,
            status: query.status ?? null,
            clientId: forceClientId ?? query.clientId ?? null,
            entityId: query.entityId ?? null,
          },
        },
      });
    } catch (err) {
      this.logger.error(
        `Payment ledger export could not be audited (tenant ${tenantId}); refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException('Audit log unavailable — export refused');
    }

    const headers = [
      'id', 'direction', 'status', 'currency', 'amountMinor', 'description',
      'reference', 'payee', 'clientId', 'entityId', 'feeKind', 'feeKey',
      'atStep', 'dueDate', 'paidAt', 'createdAt',
    ];
    const rows = items.map((p) => [
      p.id, p.direction, p.status, p.currency, Number(p.amountMinor), p.description,
      p.reference, p.payee, p.clientId, p.entityId, p.feeKind, p.feeKey,
      p.atStep, p.dueDate, p.paidAt, p.createdAt,
    ]);
    return { csv: toCsv(headers, rows), rows: items.length, truncated };
  }

  /**
   * The ledger's filtered query, shared by `list` and `exportCsv` so the two
   * can never scope differently. Tenant scope: explicit `p."tenantId"` plus
   * RLS on the connection; `forceClientId` (a client caller) confines it to
   * their own rows and inbound only.
   */
  private async ledgerQuery(
    tenantId: string,
    query: ListPaymentsQueryDto,
    forceClientId: string | null,
  ): Promise<SelectQueryBuilder<Payment>> {
    // Tenant scope: explicit `p."tenantId"` here plus RLS on the connection.
    const qb = this.paymentRepo
      .createQueryBuilder('p')
      .where('p."tenantId" = :tenantId', { tenantId });

    await this.applyClientFilter(qb, tenantId, query.clientId, forceClientId);

    // A client sees receivables only. Outbound rows are the firm's own
    // expenditure — what it paid the Department, what it spent on a police
    // check — and none of that is the client's business even on their own
    // matter. Forced, not defaulted, so `?direction=outbound` cannot widen it.
    const direction = forceClientId
      ? PaymentDirection.INBOUND
      : query.direction;
    if (direction) qb.andWhere('p."direction" = :direction', { direction });

    if (query.status)
      qb.andWhere('p.status = :status', { status: query.status });
    if (query.entityId)
      qb.andWhere('p."entityId" = :entityId', { entityId: query.entityId });

    return qb;
  }

  /**
   * Ledger totals by currency and status.
   *
   * A separate call rather than a field on the list response: the envelope
   * interceptor replaces a paginated payload with its `items` array, so any
   * sibling key is silently discarded — the totals would simply never reach
   * the client, with nothing to indicate they had been dropped.
   *
   * Summed in SQL across the whole filtered ledger, never over the current
   * page. A client portal renders this as "outstanding", and a page-local sum
   * would quietly mean "outstanding on page 1".
   *
   * Grouped by currency because summing mixed currencies produces a number
   * that looks authoritative and means nothing.
   */
  async summary(
    tenantId: string,
    query: ListPaymentsQueryDto,
    forceClientId: string | null,
  ) {
    // Tenant scope: explicit `p."tenantId"` here plus RLS on the connection.
    const qb = this.paymentRepo
      .createQueryBuilder('p')
      .where('p."tenantId" = :tenantId', { tenantId });

    await this.applyClientFilter(qb, tenantId, query.clientId, forceClientId);
    if (query.entityId)
      qb.andWhere('p."entityId" = :entityId', { entityId: query.entityId });

    const direction = forceClientId
      ? PaymentDirection.INBOUND
      : query.direction;
    if (direction) qb.andWhere('p."direction" = :direction', { direction });

    const rows = await qb
      .select('p.currency', 'currency')
      .addSelect('p.status', 'status')
      .addSelect('p.direction', 'direction')
      .addSelect('SUM(p."amountMinor")', 'sum')
      .addSelect('COUNT(*)', 'count')
      .groupBy('p.currency')
      .addGroupBy('p.status')
      .addGroupBy('p.direction')
      .getRawMany<{
        currency: string;
        status: PaymentStatus;
        direction: PaymentDirection;
        sum: string;
        count: string;
      }>();

    // `direction` is part of every group key, never summed across. A total that
    // added forwarded government charges to the firm's fees would overstate
    // revenue by exactly the amount the firm never earned.
    const byStatus = rows.map((r) => ({
      currency: r.currency,
      status: r.status,
      direction: r.direction,
      amountMinor: Number(r.sum),
      count: Number(r.count),
    }));

    const totalFor = (d: PaymentDirection) =>
      byStatus
        .filter((r) => r.direction === d)
        .reduce<Record<string, number>>((acc, r) => {
          acc[r.currency] = (acc[r.currency] ?? 0) + r.amountMinor;
          return acc;
        }, {});

    return {
      byStatus,
      // Per currency, per direction. Kept separate for the same reason the
      // grouping is: these two numbers must never be added together.
      receivableMinor: totalFor(PaymentDirection.INBOUND),
      payableMinor: totalFor(PaymentDirection.OUTBOUND),
    };
  }

  async findOne(tenantId: string, id: string, forceClientId: string | null) {
    const payment = await this.paymentRepo.findOne({ where: { tenantId, id } });
    // A client asking for another client's payment gets 404, not 403. A 403
    // confirms the row exists, which leaks the shape of someone else's ledger
    // to anyone willing to enumerate ids.
    if (
      !payment ||
      (forceClientId &&
        (payment.clientId !== forceClientId ||
          payment.direction !== PaymentDirection.INBOUND))
    ) {
      throw new NotFoundException('Payment not found');
    }
    return this.present(payment);
  }

  /**
   * Record a receivable, or a disbursement the firm owes.
   *
   * An outbound row needs a `payee` and needs no `clientId`: the firm paying the
   * Department for a client's application names the client, but an annual
   * registration fee has no client and must not be attributed to whichever
   * applicant was handy.
   */
  async create(
    tenantId: string,
    dto: CreatePaymentDto,
    actor?: Actor | null,
    vertical: string | null = null,
  ) {
    const direction = dto.direction ?? PaymentDirection.INBOUND;

    if (direction === PaymentDirection.INBOUND && !dto.clientId) {
      throw new BadRequestException(
        'clientId is required for an inbound payment — somebody has to owe it',
      );
    }
    if (direction === PaymentDirection.OUTBOUND && !dto.payee) {
      throw new BadRequestException(
        'payee is required for an outbound payment — a disbursement to nobody is not a record',
      );
    }

    // `dto.clientId` may name a real `users.id` or the CRM person entity the
    // caller actually has to hand — see resolveClientUserId's doc comment.
    // Resolved once, here, so every row this method ever writes stores a real
    // `users.id` or nothing; there is no path that stores an id that can
    // never match a real login.
    // ADR 0036 D3.1 item 7: before anything is resolved or written.
    const atStep =
      dto.atStep === undefined || dto.atStep === null
        ? null
        : await this.assertStepDeclared(tenantId, vertical, dto.entityId ?? null, dto.atStep);

    const clientId = dto.clientId
      ? await this.resolveClientUserId(tenantId, dto.clientId)
      : null;

    const payment = this.paymentRepo.create({
      tenantId,
      clientId,
      entityId: dto.entityId ?? null,
      direction,
      payee: dto.payee ?? null,
      amountMinor: String(dto.amountMinor),
      currency: dto.currency.toUpperCase(),
      description: dto.description,
      reference: dto.reference ?? null,
      dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
      feeKind: dto.feeKind ?? null,
      atStep,
      status: PaymentStatus.PENDING,
    });
    const saved = await this.paymentRepo.save(payment);
    await this.auditWrite({
      tenantId,
      userId: actor?.id ?? 'unknown',
      action: AuditAction.CREATE,
      entityType: 'payment',
      entityId: saved.id,
      severity: AuditSeverity.INFO,
      description: `Raised ${saved.direction} charge`,
      afterState: {
        direction: saved.direction,
        status: saved.status,
        amountMinor: Number(saved.amountMinor),
        currency: saved.currency,
        entityId: saved.entityId ?? null,
        clientId: saved.clientId ?? null,
        atStep: saved.atStep ?? null,
      },
      context: { event: 'payment.raised' },
    });
    return this.present(saved);
  }

  /**
   * Record that a payment settled (or failed, or was refunded) outside Meru.
   *
   * Staff-only, and the transitions are constrained rather than free-form: a
   * ledger that lets anything become anything cannot be reconciled, and
   * "paid → pending" is not a correction, it is a lost audit trail. Reversing
   * a settled payment is a refund, which is its own row-state, not an edit.
   */
  async settle(
    tenantId: string,
    id: string,
    dto: SettlePaymentDto,
    actor?: PaymentActor | null,
    vertical: string | null = null,
  ) {
    // ADR 0036 D3a: who may cancel, and with what reason, is decided before
    // the charge is read, so the answer never depends on its current status.
    const cancelling = dto.status === PaymentStatus.CANCELLED;
    const cancelReason = cancelling ? this.assertMayCancel(actor, dto.reason) : null;

    // Tenant scope: `{ tenantId, id }` with tenantId from the JWT, plus RLS.
    const payment = await this.paymentRepo.findOne({ where: { tenantId, id } });
    if (!payment) throw new NotFoundException('Payment not found');

    const allowed: Record<PaymentStatus, PaymentStatus[]> = {
      [PaymentStatus.PENDING]: [
        PaymentStatus.PAID,
        PaymentStatus.FAILED,
        PaymentStatus.CANCELLED,
      ],
      [PaymentStatus.FAILED]: [
        PaymentStatus.PAID,
        PaymentStatus.PENDING,
        PaymentStatus.CANCELLED,
      ],
      [PaymentStatus.PAID]: [PaymentStatus.REFUNDED],
      [PaymentStatus.REFUNDED]: [],
      [PaymentStatus.CANCELLED]: [],
    };

    if (!allowed[payment.status].includes(dto.status)) {
      throw new BadRequestException(
        `Cannot move a ${payment.status} payment to ${dto.status}` +
          (allowed[payment.status].length
            ? `. Allowed: ${allowed[payment.status].join(', ')}`
            : ' — this is a terminal state'),
      );
    }

    if (cancelling) {
      return this.cancel(tenantId, payment, dto, actor!, cancelReason!, vertical);
    }

    const statusBefore = payment.status;
    const patch: Partial<Payment> = {
      status: dto.status,
      paidAt:
        dto.status === PaymentStatus.PAID
          ? (payment.paidAt ?? new Date())
          : payment.paidAt,
      metadata: {
        ...(payment.metadata ?? {}),
        // How the money actually arrived. Free text on purpose: the set of
        // methods is a firm's business, not something core should enumerate.
        ...(dto.method ? { method: dto.method } : {}),
        ...(dto.note ? { note: dto.note } : {}),
      },
      ...(dto.reference !== undefined ? { reference: dto.reference } : {}),
    };

    // Conditional on the status read above, so a concurrent settle or cancel
    // cannot both pass the transition check and both write (Owen, D3a gate).
    if (!(await this.writeIfStatus(tenantId, id, statusBefore, patch))) {
      await this.auditWrite({
        tenantId,
        userId: actor?.id ?? 'unknown',
        action: AuditAction.UPDATE,
        entityType: 'payment',
        entityId: id,
        severity: AuditSeverity.WARNING,
        description: `Charge not moved from ${statusBefore} to ${dto.status}: it changed concurrently`,
        context: { event: 'payment.settle_not_applied', expectedStatus: statusBefore, requested: dto.status },
      });
      throw this.changedConcurrently(id, statusBefore);
    }
    const saved = { ...payment, ...patch } as Payment;
    await this.auditWrite({
      tenantId,
      userId: actor?.id ?? 'unknown',
      action: AuditAction.UPDATE,
      entityType: 'payment',
      entityId: id,
      severity: AuditSeverity.INFO,
      description: `Charge moved from ${statusBefore} to ${saved.status}`,
      beforeState: { status: statusBefore },
      afterState: { status: saved.status, paidAt: saved.paidAt ?? null },
      // `method` is the firm's own free-text label; the note is not copied.
      context: { event: 'payment.settled', method: dto.method ?? null },
    });
    return this.present(saved);
  }

  /**
   * `UPDATE payments SET … WHERE id AND "tenantId" AND status = :statusBefore`.
   * true when the row matched. The read-then-check in `settle` is only a
   * pre-check; this is what makes the transition atomic. Tenant scope:
   * `tenantId` from the JWT in the WHERE, plus RLS.
   */
  private async writeIfStatus(
    tenantId: string,
    id: string,
    statusBefore: PaymentStatus,
    patch: Partial<Payment>,
  ): Promise<boolean> {
    const result = await this.paymentRepo.update(
      { id, tenantId, status: statusBefore },
      patch as never,
    );
    return (result.affected ?? 0) > 0;
  }

  private changedConcurrently(id: string, expectedStatus: PaymentStatus): ConflictException {
    return new ConflictException({
      code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
      message:
        `This charge changed while the request was in flight (it is no longer ` +
        `${expectedStatus}). Reload it and try again.`,
      details: { paymentId: id, expectedStatus },
    });
  }

  // ── ADR 0036 D3a: cancelling a charge ─────────────────────────────────────

  /**
   * Firm admin only; never from an impersonation session; a bare
   * `platform_admin` is refused too (an operator does not write off a firm's
   * client debt). Then a reason of 10..500 characters. Returns the trimmed
   * reason. The DTO only checks the type, so both refusals carry the code
   * the ADR names rather than the generic pipe code.
   */
  private assertMayCancel(actor: PaymentActor | null | undefined, reason: unknown): string {
    if (
      !actor ||
      actor.impersonatedBy ||
      !(actor.roles ?? []).includes(PlatformRole.FIRM_ADMIN)
    ) {
      throw new ForbiddenException({
        code: MeruErrorCode.AUTH_INSUFFICIENT_ROLE,
        message: 'Only a firm admin may cancel a charge.',
      });
    }
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (trimmed.length < CANCEL_REASON_MIN || trimmed.length > CANCEL_REASON_MAX) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
        message:
          `A reason of ${CANCEL_REASON_MIN} to ${CANCEL_REASON_MAX} characters ` +
          'is required to cancel a charge.',
        details: { field: 'reason', min: CANCEL_REASON_MIN, max: CANCEL_REASON_MAX },
      });
    }
    return trimmed;
  }

  /**
   * Request row (strict, before the change) → save → cancelled row, or a
   * not-applied row if the save fails; one `changeId`. The same shape as the
   * payment-gate override (ADR 0030 D5): if the request cannot be recorded,
   * nothing changes. No `payment.settled` row is written for a cancel.
   */
  private async cancel(
    tenantId: string,
    payment: Payment,
    dto: SettlePaymentDto,
    actor: PaymentActor,
    reason: string,
    vertical: string | null,
  ) {
    const changeId = crypto.randomUUID();
    const statusBefore = payment.status;
    const base = {
      tenantId: payment.tenantId,
      userId: actor.id,
      action: AuditAction.UPDATE,
      entityType: 'payment',
      entityId: payment.id,
    };
    const facts = {
      changeId,
      recordId: payment.entityId ?? null,
      clientId: payment.clientId ?? null,
      amountMinor: Number(payment.amountMinor),
      currency: payment.currency,
      atStep: payment.atStep ?? null,
      statusBefore,
      reason,
    };

    try {
      await this.audit.logEvent({
        ...base,
        severity: AuditSeverity.WARNING,
        description: `Cancellation of a ${statusBefore} charge requested: ${reason}`,
        context: { event: 'payment.cancel_requested', ...facts },
      });
    } catch (err) {
      this.logger.error(
        `Charge cancellation could not be audited (payment ${payment.id}); refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException('Audit log unavailable — change refused');
    }

    const patch: Partial<Payment> = {
      status: PaymentStatus.CANCELLED,
      metadata: {
        ...(payment.metadata ?? {}),
        ...(dto.note ? { note: dto.note } : {}),
        cancelReason: reason,
        cancelledBy: actor.id,
        cancelledAt: new Date().toISOString(),
      },
      ...(dto.reference !== undefined ? { reference: dto.reference } : {}),
    };

    let matched: boolean;
    try {
      // Conditional on the status read, like settle: a cancel that lost a
      // race with a settle (or another cancel) changes nothing.
      matched = await this.writeIfStatus(tenantId, payment.id, statusBefore, patch);
    } catch (err) {
      await this.auditWrite({
        ...base,
        severity: AuditSeverity.WARNING,
        description:
          'Charge cancellation not applied: ' +
          (err instanceof Error ? err.message : String(err)),
        context: { event: 'payment.cancel_not_applied', ...facts },
      });
      throw err;
    }
    if (!matched) {
      await this.auditWrite({
        ...base,
        severity: AuditSeverity.WARNING,
        description: 'Charge cancellation not applied: the charge changed concurrently',
        context: { event: 'payment.cancel_not_applied', ...facts, lostRace: true },
      });
      throw this.changedConcurrently(payment.id, statusBefore);
    }
    const saved = { ...payment, ...patch } as Payment;

    const critical =
      !!payment.atStep || (await this.recordAtGatedStep(tenantId, vertical, payment.entityId ?? null));
    await this.auditWrite({
      ...base,
      severity: critical ? AuditSeverity.CRITICAL : AuditSeverity.WARNING,
      description: `Charge cancelled (was ${statusBefore}): ${reason}`,
      context: { event: 'payment.cancelled', ...facts },
    });
    return this.present(saved);
  }

  /**
   * Whether the charge's record sits at a step the pack gates
   * (`paymentGate: true`). Severity only, so it never refuses: a record or
   * pack that cannot be read answers true, because unknown is not clear.
   * Tenant scope: the record is read by `{ id, tenantId }` with tenantId
   * from the JWT, plus RLS.
   */
  private async recordAtGatedStep(
    tenantId: string,
    vertical: string | null,
    entityId: string | null,
  ): Promise<boolean> {
    if (!entityId) return false;
    try {
      const record = await this.dataSource
        .getRepository(UniversalEntity)
        .findOne({ where: { id: entityId, tenantId } });
      if (!record) return true;
      const workflows = await this.packs.section<unknown[]>(vertical, 'workflows');
      const binding = stageBindingOf(workflows, record.type);
      if (!binding) return false;
      const stage = readAttributePath(record.verticalAttributes, binding.stageAttribute);
      if (typeof stage !== 'string' || stage === '') return false;
      return (Array.isArray(workflows) ? workflows : []).some(
        (w: any) =>
          w?.entityType === record.type &&
          typeof w?.stageAttribute === 'string' &&
          (w.steps ?? []).some((st: any) => st?.id === stage && st?.paymentGate === true),
      );
    } catch (err) {
      this.logger.warn(
        `Could not tell whether record ${entityId} is at a gated step; cancellation logged CRITICAL: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return true;
    }
  }

  // ── ADR 0036 D3.1 item 7: atStep on a raised charge ──────────────────────

  /**
   * `atStep` must be a step the caller's pack declares for the stage
   * binding the charge belongs to:
   *   - with `entityId`: that record, loaded `{ id, tenantId }`, must be of
   *     a type whose stage the pack binds, and the step one of its steps;
   *   - without: an unattached client charge, which the gate counts only for
   *     types that declare a `clientAttribute`; the step must be one of
   *     theirs.
   * Undeclared step: 400 MER-VAL-0006. No binding, or the record not found
   * in this tenant: 400 MER-VAL-0005. A pack that cannot be read: 503.
   */
  private async assertStepDeclared(
    tenantId: string,
    vertical: string | null,
    entityId: string | null,
    atStep: string,
  ): Promise<string> {
    let workflows: unknown[] | null;
    try {
      workflows = await this.packs.section<unknown[]>(vertical, 'workflows');
    } catch (err) {
      this.logger.error(
        'Pack could not be read to check atStep: ' +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException(
        'The pack could not be read, so atStep could not be checked. Try again.',
      );
    }

    let known: string[];
    if (entityId) {
      // Tenant scope: `{ id, tenantId }`, tenantId from the JWT, plus RLS.
      const record = await this.dataSource
        .getRepository(UniversalEntity)
        .findOne({ where: { id: entityId, tenantId } });
      const binding = record ? stageBindingOf(workflows, record.type) : null;
      if (!binding) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_CONSTRAINT,
          message: record
            ? `atStep applies only to a record whose stage the pack tracks; '${record.type}' has none.`
            : 'atStep needs a record in this workspace; entityId names none.',
          details: { field: 'atStep' },
        });
      }
      known = binding.knownSteps;
    } else {
      const types = new Set(
        (Array.isArray(workflows) ? workflows : [])
          .map((w: any) => w?.entityType)
          .filter((t: unknown): t is string => typeof t === 'string'),
      );
      known = [];
      for (const t of types) {
        const b = stageBindingOf(workflows, t);
        if (b?.clientAttribute) known.push(...b.knownSteps);
      }
      if (!known.length) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_CONSTRAINT,
          message:
            'atStep applies only to a record, or to a client of a record type whose stage the pack tracks.',
          details: { field: 'atStep' },
        });
      }
    }

    if (!known.includes(atStep)) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE,
        message: `Stage '${atStep}' is not declared by the pack.`,
        details: { field: 'atStep', value: atStep, allowed: Array.from(new Set(known)) },
      });
    }
    return atStep;
  }
}
