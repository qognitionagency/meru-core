import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { Roles } from '../iam/decorators/roles.decorator';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { hasTenantWideReach } from '../common/access';
import { PaymentsService } from './payments.service';
import { FeeScheduleService } from './fee-schedule.service';
import {
  CreatePaymentDto,
  ListPaymentsQueryDto,
  ScheduleFeesDto,
  SetFeeOverridesDto,
  SettlePaymentDto,
} from './dto/payment.dto';
import { paginated } from '../common/paginated';
import type { AuthenticatedRequest } from '../common/types';
import { CountryPackGuard } from '../tenant/guards/country-pack.guard';
import { NotUnderGrant } from '../iam/guards/not-under-grant.guard';

/**
 * The firm's receivables — what its clients owe it.
 *
 * Distinct resource from `/billing`, which is Meru charging the firm. They
 * were conflated before, which is how the ImmiStack client portal ended up
 * with no ledger at all: `/billing/checkout` is admin-only and buys the
 * firm's Meru tier, so it could never have served a client.
 */
@ApiTags('payments')
@Controller('payments')
@UseGuards(AuthGuard('jwt'), PolicyGuard)
@ApiBearerAuth('JWT-auth')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly feeSchedule: FeeScheduleService,
  ) {}

  /**
   * A `client` is the person being billed, not staff: they see only their own
   * rows. RLS isolates one tenant from another and does NOT isolate users
   * within a tenant, so this restriction is the only thing separating two
   * applicants of the same firm. Forced rather than defaulted — a client
   * cannot widen it by passing `?clientId=` for somebody else.
   *
   * Mirrors the CRM fix in 32147ed deliberately: the same shape of bug, in a
   * resource where the leak would be someone's finances.
   */
  private clientScope(req: AuthenticatedRequest): string | null {
    // **Allow-list, not deny-list.** This asked "is the caller a client, and
    // not one of these three staff roles?", so `null` — the whole firm's
    // ledger, receivable and payable — was the answer for every role this
    // controller did not recognise. A partner, an agent, a referrer: none of
    // them are `client`, none of them were staff, and all of them would have
    // read the firm's entire finances. Asking "does this caller reach the
    // whole caseload?" instead confines an unrecognised role by construction.
    //
    // `hasTenantWideReach` excludes `platform_admin` where the deny-list
    // included it; that narrowing is deliberate and is explained on
    // `CrmController.clientScoped`. See `common/access.ts`.
    return hasTenantWideReach({
      id: req.user.id,
      roles: req.user.roles ?? [],
      email: req.user.email,
    })
      ? null
      : req.user.id;
  }

  @Get()
  @ApiOperation({
    summary: "The caller's payment ledger",
    description:
      'Staff see the whole firm and may filter by ?clientId= and ' +
      '?direction=. A client-role caller is forced to their own **inbound** ' +
      "rows: the firm's disbursements are its own expenditure and are not " +
      'visible to the client even on their own matter.\n\n' +
      '`?clientId=` accepts either a `users.id` or a CRM person entity id. A ' +
      'person id matches rows stored under the `users.id` it resolves to ' +
      '(the id `POST /payments` stores) and any older rows stored under the ' +
      'person id itself. An id that names nobody returns an empty page, not ' +
      'an error. A client-role caller cannot use it to widen their view.\n\n' +
      'Amounts are integer minor units. Totals are a separate call — see ' +
      '`GET /payments/summary`.',
  })
  @ApiResponse({ status: 200, description: 'Payments retrieved' })
  async list(
    @Request() req: AuthenticatedRequest,
    @Query() query: ListPaymentsQueryDto,
  ) {
    const { items, total, page, limit } = await this.paymentsService.list(
      req.user.tenantId,
      query,
      this.clientScope(req),
    );
    return paginated(items, total, page, limit);
  }

  @NotUnderGrant()
  @Get('export')
  @ApiOperation({
    summary: "The caller's payment ledger as CSV",
    description:
      'Same filters and the same scoping as `GET /payments`: staff export the ' +
      "firm's rows (both directions, as separate rows); a client-role caller " +
      'is forced to their own inbound rows. One row per charge, amounts in ' +
      'integer minor units, and no total row: inbound and outbound are never ' +
      'summed. Capped at 10,000 rows; `X-Export-Truncated: true` says the cap ' +
      'was hit and the file is a prefix. `X-Export-Rows` gives the row count. ' +
      'Audited as an export (`context.event: payments.exported`) before the ' +
      'file is produced; 503 if that row cannot be written.',
  })
  @ApiResponse({ status: 200, description: 'CSV document' })
  @ApiResponse({ status: 503, description: 'The export could not be audited; no file' })
  async exportLedger(
    @Request() req: AuthenticatedRequest,
    @Res() res: Response,
    @Query() query: ListPaymentsQueryDto,
  ) {
    const { csv, rows, truncated } = await this.paymentsService.exportCsv(
      req.user.tenantId,
      query,
      this.clientScope(req),
      { id: req.user.id, email: req.user.email },
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="payments-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.setHeader('X-Export-Rows', String(rows));
    if (truncated) res.setHeader('X-Export-Truncated', 'true');
    res.send(csv);
  }

  @Get('plans')
  @Roles(
    PlatformRole.PLATFORM_ADMIN,
    PlatformRole.FIRM_ADMIN,
    PlatformRole.STAFF,
  )
  @ApiOperation({
    summary: 'The fees and payment plans this vertical declares',
    description:
      "From the config pack's `fees[]` and `paymentPlans[]`. Render the " +
      'instalment options from this response — the amounts, the number of ' +
      'instalments and the interval are all per vertical and per country, and a ' +
      'hardcoded plan list stops reflecting a pack update silently.\n\n' +
      '`fees[].basis` matters when quoting: `per_applicant` and `per_dependent` ' +
      'are multiplied by the counts passed to the schedule call, so a family ' +
      'application costs more than the raw `amountMinor` suggests.',
  })
  @ApiResponse({ status: 200, description: 'Fees and plans retrieved' })
  async listPlans(@Request() req: AuthenticatedRequest) {
    return this.feeSchedule.catalogue(
      req.tenantVertical ?? null,
      req.user.tenantId,
    );
  }

  @Put('fee-overrides')
  @Roles(PlatformRole.FIRM_ADMIN)
  @ApiOperation({
    summary: "Set this firm's own professional-fee amounts",
    description:
      "ADR 0009 §2.4. Overrides a `kind: 'firm'` fee's `amountMinor`/" +
      '`currency` for this tenant only — `government` and `disbursement` ' +
      'amounts, and all `paymentPlans[]` structure, stay pack-owned and are ' +
      'not writable here.\n\n' +
      '**Complete desired state.** `overrides` replaces every override this ' +
      'tenant has; omitting a `feeKey` already overridden reverts it to the ' +
      "pack default. `platform_admin` is deliberately excluded — a platform " +
      "operator setting one firm's price is a separate, unreviewed " +
      'capability this route does not extend to.',
  })
  @ApiResponse({ status: 200, description: 'Overrides applied' })
  @ApiResponse({
    status: 400,
    description:
      "A feeKey the pack doesn't define, or a non-'firm' fee (government or " +
      'disbursement amounts cannot be overridden)',
  })
  @ApiResponse({ status: 403, description: 'Requires firm_admin' })
  async setFeeOverrides(
    @Request() req: AuthenticatedRequest,
    @Body() dto: SetFeeOverridesDto,
  ) {
    const rows = await this.feeSchedule.setOverrides(
      req.user.tenantId,
      req.tenantVertical ?? null,
      dto.overrides,
      req.user.id,
    );
    return rows.map((r) => ({ ...r, amountMinor: Number(r.amountMinor) }));
  }

  @Post('schedule')
  // ADR 0037 D3: refused for a firm with no country pack when
  // COUNTRY_PACK_ENFORCEMENT=on; off by default.
  @UseGuards(CountryPackGuard)
  @Roles(
    PlatformRole.PLATFORM_ADMIN,
    PlatformRole.FIRM_ADMIN,
    PlatformRole.STAFF,
  )
  @ApiOperation({
    summary: 'Expand pack fees into payable rows for a matter',
    description:
      'What the signup-payment and lodgement-fee steps need. Given fee keys ' +
      'and an optional plan, this writes the real `payments` rows — one per ' +
      'instalment for an `installments` plan, one per stage for a ' +
      '`stage_gated` one.\n\n' +
      '**Idempotent per (matter, fee).** Re-running returns the rows that ' +
      'already exist rather than charging the client a second time; a retry ' +
      'after a partial failure is the normal way this gets called twice, and ' +
      'double-charging is not a recoverable class of bug.\n\n' +
      'Instalment arithmetic is exact in minor units: the remainder from an ' +
      'uneven split lands on the final instalment, so the parts always sum to ' +
      'the total.',
  })
  @ApiResponse({
    status: 201,
    description: 'Rows created, or the existing ones',
  })
  @ApiResponse({
    status: 400,
    description: 'Unknown fee or plan key, or fees in mixed currencies',
  })
  async schedule(
    @Request() req: AuthenticatedRequest,
    @Body() dto: ScheduleFeesDto,
  ) {
    const rows = await this.feeSchedule.expand({
      tenantId: req.user.tenantId,
      vertical: req.tenantVertical ?? null,
      entityId: dto.entityId,
      clientId: dto.clientId,
      feeKeys: dto.feeKeys,
      planKey: dto.planKey,
      applicants: dto.applicants,
      dependents: dto.dependents,
      startDate: dto.startDate ? new Date(dto.startDate) : undefined,
      reference: dto.reference,
    });
    return rows.map((r) => ({ ...r, amountMinor: Number(r.amountMinor) }));
  }

  /**
   * Declared before `:id` on purpose. Express matches in registration order,
   * so a `:id` route placed first would capture "summary" and answer 400 from
   * ParseUUIDPipe — a confusing failure for a route that plainly exists.
   */
  @Get('summary')
  @ApiOperation({
    summary: 'Ledger totals by currency and status',
    description:
      'Summed in SQL over the whole filtered ledger, not the current page — ' +
      'a client portal shows this as "outstanding". Grouped by currency ' +
      'because a total across mixed currencies means nothing. Client-role ' +
      'callers are scoped to their own rows, same as the list.\n\n' +
      '`?clientId=` accepts a `users.id` or a CRM person entity id and ' +
      'matches exactly the rows `GET /payments` returns for the same value.',
  })
  @ApiResponse({ status: 200, description: 'Totals retrieved' })
  async summary(
    @Request() req: AuthenticatedRequest,
    @Query() query: ListPaymentsQueryDto,
  ) {
    return this.paymentsService.summary(
      req.user.tenantId,
      query,
      this.clientScope(req),
    );
  }

  @Get(':id')
  @ApiOperation({
    summary: 'One payment',
    description:
      "A client requesting another client's payment gets 404, not 403 — a " +
      '403 would confirm the row exists.',
  })
  @ApiParam({ name: 'id', description: 'Payment id' })
  @ApiResponse({ status: 200, description: 'Payment retrieved' })
  @ApiResponse({ status: 404, description: 'Not found, or not yours' })
  async findOne(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.paymentsService.findOne(
      req.user.tenantId,
      id,
      this.clientScope(req),
    );
  }

  @Post()
  // ADR 0037 D3: refused for a firm with no country pack when
  // COUNTRY_PACK_ENFORCEMENT=on; off by default.
  @UseGuards(CountryPackGuard)
  @Roles(
    PlatformRole.PLATFORM_ADMIN,
    PlatformRole.FIRM_ADMIN,
    PlatformRole.STAFF,
  )
  @ApiOperation({
    summary: 'Raise a charge against a client',
    description:
      'Staff only — a client cannot invoice themselves. Amount is in MINOR ' +
      'units (cents/fils/pence) and must be a positive integer; a decimal is ' +
      'rejected rather than rounded.\n\n' +
      '`clientId` accepts either a `users.id` or a CRM person entity id — the ' +
      'client-detail page only ever has the latter. It is resolved to a real ' +
      "`users.id` by email before the row is saved; if the person hasn't been " +
      'invited yet, the write is refused rather than silently recorded under ' +
      'an id no client login could ever match.',
  })
  @ApiResponse({ status: 201, description: 'Payment created' })
  @ApiResponse({
    status: 400,
    description:
      'Invalid amount or currency, or the named client has no linked user ' +
      'account yet (invite them first)',
  })
  @ApiResponse({
    status: 404,
    description: 'clientId matches neither a user nor a person record',
  })
  @ApiResponse({ status: 403, description: 'Requires a staff role' })
  async create(
    @Request() req: AuthenticatedRequest,
    @Body() dto: CreatePaymentDto,
  ) {
    // Actor for the audit row (simulation finding 5), from the JWT.
    return this.paymentsService.create(
      req.user.tenantId,
      dto,
      { id: req.user.id, roles: req.user.roles ?? [] },
      // ADR 0036 D3.1 item 7: `atStep` is checked against this vertical's pack.
      req.tenantVertical ?? null,
    );
  }

  @Patch(':id/settle')
  @Roles(
    PlatformRole.PLATFORM_ADMIN,
    PlatformRole.FIRM_ADMIN,
    PlatformRole.STAFF,
  )
  @ApiOperation({
    summary: 'Record that a payment settled outside Meru',
    description:
      'Bank transfer, card terminal, trust account. No processor is called: ' +
      'Stripe in this platform is Meru billing the firm, not the firm ' +
      'billing its clients. Transitions are constrained — paid → refunded ' +
      'only, and refunded/cancelled are terminal, so the ledger stays ' +
      'reconcilable.',
  })
  @ApiParam({ name: 'id', description: 'Payment id' })
  @ApiResponse({ status: 200, description: 'Payment updated' })
  @ApiResponse({
    status: 400,
    description:
      'Illegal status transition; or MER-VAL-0002, a cancellation without a ' +
      '`reason` of 10 to 500 characters',
  })
  @ApiResponse({
    status: 403,
    description:
      'Requires a staff role; cancelling requires firm_admin and is refused ' +
      'from an impersonation session (MER-AUTH-0009)',
  })
  @ApiResponse({ status: 404, description: 'Payment not found' })
  @ApiResponse({
    status: 503,
    description: 'A cancellation could not be audited, so nothing changed',
  })
  async settle(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SettlePaymentDto,
  ) {
    // ADR 0036 D3a: cancelling is firm-admin only and never from an
    // impersonation session, so the marker travels with the roles.
    return this.paymentsService.settle(
      req.user.tenantId,
      id,
      dto,
      {
        id: req.user.id,
        roles: req.user.roles ?? [],
        impersonatedBy: req.user.impersonatedBy,
      },
      req.tenantVertical ?? null,
    );
  }
}
