import {
  Controller,
  Post,
  Body,
  UseGuards,
  Request,
  Get,
  Patch,
  Put,
  Param,
  Query,
  Delete,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiBody,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Request as ExpressRequest } from 'express';
import { CrmService } from './crm.service';
import { CreateEntityDto } from './dto/create-entity.dto';
import {
  ConvertEntityDto,
  ListEntitiesQueryDto,
  UpdateEntityDto,
} from './dto/update-entity.dto';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { Roles } from '../iam/decorators/roles.decorator';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { UserPayload, type AuthenticatedRequest } from '../common/types';
import { EntityRelationService } from './entity-relation.service';
import { CommentService } from './comment.service';
import { AcceptanceService } from './acceptance.service';
import { PackRuleService } from '../rules/pack-rule.service';
import { RecordAcceptanceDto } from './dto/record-acceptance.dto';
import { AddCommentDto } from './dto/add-comment.dto';
import { LinkEntitiesDto } from './dto/link-entities.dto';
import { paginated } from '../common/paginated';
import type { Response } from 'express';
import { Actor, hasTenantWideReach } from '../common/access';
import { ProfileSectionService } from './profile/profile-section.service';
import { CaseAgingService } from './aging/case-aging.service';
import { VacService } from './vac.service';
import { SelfReportVacDto } from './dto/self-report-vac.dto';
import { VerifyVacDto } from './dto/verify-vac.dto';
import { DismissVacAlertDto } from './dto/dismiss-vac-alert.dto';
import { RecordCardAuthorityDto } from './dto/record-card-authority.dto';
import { RevokeCardAuthorityDto } from './dto/revoke-card-authority.dto';
import { CountryPackGuard, CountryPackRecordType } from '../tenant/guards/country-pack.guard';
import { NotUnderGrant } from '../iam/guards/not-under-grant.guard';

@Controller('crm')
@ApiTags('crm')
export class CrmController {
  constructor(
    private crmService: CrmService,
    private relations: EntityRelationService,
    private readonly comments: CommentService,
    private readonly acceptance: AcceptanceService,
    private readonly packRules: PackRuleService,
    private readonly profile: ProfileSectionService,
    private readonly aging: CaseAgingService,
    private readonly vac: VacService,
  ) {}

  /**
   * A `client` is an applicant, not staff: they may see only the records they
   * are the SUBJECT of. RLS isolates one tenant from another, it does NOT
   * isolate users inside a tenant — so without this a client token received
   * every case in the firm. ImmiStack filtered in the browser, which is
   * presentation, not authorisation.
   *
   * Forced rather than defaulted: a client cannot widen it by passing
   * `?subjectEmail=` for somebody else. Shared by the list and the export, so
   * an export can never be broader than the list it mirrors.
   *
   * **One deliberate behaviour change**, shared with `PaymentsController` and
   * `CommunicationsController`: the deny-list this replaced counted
   * `platform_admin` as staff and handed a bare operator token the firm-wide
   * list. `hasTenantWideReach` does not, and that is the model `common/access.ts`
   * has documented since it was written — an operator's reach into a tenant's
   * records is granted by `TenancyService.runAsGod`, which writes the CRITICAL
   * audit entry that makes the reach legal (CLAUDE.md §7.7), not by the role
   * string on a token. This can only ever narrow, never widen, and the operator
   * console does not call `/crm/entities`, `/payments` or
   * `/communications/threads` at all — it reads `/platform/*` and `/tenants/*`.
   */
  private clientScoped(
    user: UserPayload,
    query: ListEntitiesQueryDto,
  ): ListEntitiesQueryDto {
    // Scoped by SUBJECT, not by assignee.
    //
    // This forced `assignedTo: user.id`, and `assignedTo` is the *staff*
    // owner of a record — so a client's query matched nothing, always, and
    // the entire client portal rendered "no case yet" to every real
    // applicant. It read as correct because the intent was right and the only
    // filter the DTO offered was the wrong one; `subjectEmail` exists now to
    // give it a correct one.
    //
    // Spreading `query` first is deliberate: the client's own `subjectEmail`
    // is overwritten, never merged, so a client cannot widen their own scope
    // by supplying one. Email rather than user id because a record is created
    // by staff against an applicant's address, often before that applicant
    // has a login at all.
    //
    // **Allow-list, not deny-list.** This asked "is the caller a client, and
    // not one of these three staff roles?" and widened to the firm-wide view
    // for everyone else. That is the wrong question: a role this controller
    // has never heard of — a partner, an agent, a referrer — was neither
    // `client` nor staff, so it fell through to `query` unchanged and received
    // every matter in the firm, `verticalAttributes` and all, plus the CSV
    // export that shares this helper. Asking instead "does this caller reach
    // the whole caseload?" puts an unrecognised role in the confined branch by
    // construction. See `common/access.ts`.
    return hasTenantWideReach(this.actorFrom(user))
      ? query
      : { ...query, subjectEmail: user.email };
  }

  /**
   * `Actor` is deliberately not `UserPayload` — see its own doc comment.
   * Every by-id route builds one from `req.user` and passes it down so
   * `CrmAccessService` can decide, in the service, whether this caller may
   * reach this particular record.
   */
  private actorFrom(user: UserPayload): Actor {
    // `email` carries because `own` scope resolves ownership by SUBJECT for a
    // client — they are never the assignee of their own record. Dropping it
    // here silently reverts every by-id read for a client to 404.
    return { id: user.id, roles: user.roles ?? [], email: user.email };
  }

  // ==================== COMMENTS ====================
  //
  // Any record, not just tasks. Document annotations, case file notes and
  // breach investigation notes are one feature wearing three names.

  @Post('entities/:id/comments')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Comment on a record' })
  @ApiResponse({ status: 201, description: 'Comment added' })
  @ApiResponse({
    status: 400,
    description: 'Empty body, or no such record here',
  })
  addComment(
    @Request() req: ExpressRequest,
    @Param('id') id: string,
    @Body() dto: AddCommentDto,
  ) {
    const user = req.user as UserPayload;
    return this.comments.add(
      user.tenantId,
      'record',
      id,
      {
        body: dto.body,
        authorId: user.id,
        internal: dto.internal,
      },
      this.actorFrom(user),
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Get('entities/:id/comments')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Comments on a record, oldest first',
    description:
      'Internal notes are withheld unless `includeInternal=true` is asked for ' +
      'explicitly — the client portal reads this route too, and a default ' +
      'that leaks is a default that will leak.',
  })
  @ApiQuery({ name: 'includeInternal', required: false, type: Boolean })
  listComments(
    @Request() req: ExpressRequest,
    @Param('id') id: string,
    @Query('includeInternal') includeInternal?: string,
  ) {
    const user = req.user as UserPayload;
    return this.comments.list(user.tenantId, id, this.actorFrom(user), {
      includeInternal: includeInternal === 'true',
    });
  }

  @Delete('entities/comments/:id')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Remove a comment',
    description: 'Soft delete — a file note is part of the record.',
  })
  removeComment(@Request() req: ExpressRequest, @Param('id') id: string) {
    const user = req.user as UserPayload;
    return this.comments.remove(user.tenantId, id, this.actorFrom(user));
  }

  @Post('entities')
  // ADR 0037 D3: refused for a firm with no country pack when
  // COUNTRY_PACK_ENFORCEMENT=on, for record types a pack binds; off by default.
  @UseGuards(AuthGuard('jwt'), PolicyGuard, CountryPackGuard)
  @CountryPackRecordType('body')
  // Staff only, matching `POST /payments` — a client cannot invoice
  // themselves and cannot open a case on themselves either. Every other
  // route on `own` scope in this controller is read-only by design (see
  // `CrmAccessService`'s own doc comment); creation was the door left open.
  // `CreateEntityDto` accepts `subjectEmail` (whose email confines a
  // `client`-role caller to a record) and `assignedTo` (a staff user id): an
  // unrestricted `client` token could plant a fabricated case into another
  // applicant's portal by naming their email, or assign work to an
  // arbitrary staff id.
  @Roles(PlatformRole.PLATFORM_ADMIN, PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Create a new CRM entity',
    description:
      'Staff only — a client cannot open a case on themselves.\n\n' +
      'The response carries a server-assigned `recordNumber` (ADR 0010): ' +
      '`CL-000001` for a `person`/`organization`, `CS-000001` for a `case`, ' +
      'unique per tenant and never reused. It is **null** for every other ' +
      'type, including `lead` — a lead is given a number only when it ' +
      'converts, via `POST /crm/entities/:id/convert`. `recordNumber` is not ' +
      'accepted in the request body; sending it is a 400.',
  })
  @ApiBody({ type: CreateEntityDto })
  @ApiResponse({
    status: 201,
    description: 'Entity created successfully',
    schema: {
      example: {
        data: {
          id: '6f1c...',
          type: 'person',
          recordNumber: 'CL-000001',
          firstName: 'Layla',
          lastName: 'Rashid',
          status: null,
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Requires a staff role' })
  createEntity(@Request() req: ExpressRequest, @Body() dto: CreateEntityDto) {
    // req.user comes from JWT (has tenantId and vertical)
    const user = req.user as UserPayload;
    return this.crmService.createEntity(
      user.tenantId,
      dto,
      // Selects the pack whose `entityTypes[]` declare the repeating profile
      // sets, so a malformed set is refused on create as well as on PATCH.
      // PolicyGuard has already resolved it.
      (req as AuthenticatedRequest).tenantVertical ?? null,
      // For the audit row (simulation finding 5). Server-derived from the JWT.
      this.actorFrom(user),
    );
  }

  @Get('entities')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'List CRM entities for the tenant',
    description:
      'Filterable by type, status, assignee and due-date window. This one ' +
      'endpoint backs the obligation and breach registers and the case ' +
      'kanban — they are all records with a state, an owner and a deadline, ' +
      'distinguished only by `type`. Vertical labels come from the config pack.',
  })
  @ApiResponse({ status: 200, description: 'Entities retrieved successfully' })
  @ApiResponse({ status: 400, description: 'Unknown or malformed filter' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getEntities(
    @Request() req: ExpressRequest,
    @Query() query: ListEntitiesQueryDto,
  ) {
    const user = req.user as UserPayload;
    const scoped = this.clientScoped(user, query);

    const { items, total, page, limit } = await this.crmService.listEntities(
      user.tenantId,
      scoped,
    );

    // FR-5.10 — aging on the list, opt-in. One extra query for the whole page
    // rather than one per row: this runs on a function with a pool of `max: 1`.
    if (query.withAging === 'true') {
      const aging = await this.aging.forEntities(user.tenantId, items);
      return paginated(
        items.map((item) => ({ ...item, aging: aging.get(item.id) ?? null })),
        total,
        page,
        limit,
      );
    }

    return paginated(items, total, page, limit);
  }

  @NotUnderGrant()
  @Get('entities/export')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Export records as CSV',
    description:
      'Same filters as `GET /crm/entities`, returned as `text/csv`. The ' +
      'frontend was exporting client-side from whatever rows happened to be ' +
      'loaded, so an export of a filtered list silently gave you page one.\n\n' +
      'Capped at 10,000 rows. `X-Export-Truncated: true` says the cap was hit ' +
      'and the file is a prefix, not the whole set — a truncated export that ' +
      'does not say so is the same class of lie as a truncated count.\n\n' +
      'A `client`-role caller exports only their own records, exactly as on the ' +
      'list route.',
  })
  @ApiResponse({ status: 200, description: 'CSV document' })
  async exportEntities(
    @Request() req: ExpressRequest,
    @Res() res: Response,
    @Query() query: ListEntitiesQueryDto,
  ) {
    const user = req.user as UserPayload;
    const scoped = this.clientScoped(user, query);

    const { csv, truncated, rows } = await this.crmService.exportEntitiesCsv(
      user.tenantId,
      scoped,
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="records-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.setHeader('X-Export-Rows', String(rows));
    if (truncated) res.setHeader('X-Export-Truncated', 'true');
    res.send(csv);
  }

  @Get('entities/:id')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get a single CRM entity' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Entity retrieved' })
  @ApiResponse({ status: 404, description: 'No such entity on this tenant' })
  async getEntity(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    return this.crmService.getEntity(id, user.tenantId, this.actorFrom(user));
  }

  @Patch('entities/:id')
  // ADR 0037 D3 (see POST above); the record's stored type decides.
  @UseGuards(AuthGuard('jwt'), PolicyGuard, CountryPackGuard)
  @CountryPackRecordType('entityParam')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Update a CRM entity (partial)',
    description:
      'The write half of the registers and the kanban: status transitions, ' +
      'reassignment, due-date changes.\n\n`verticalAttributes` is **deep**-merged: ' +
      'send only the branch that changed and nested siblings survive. Send ' +
      '`null` for a key to remove it. Tenant is immutable here; to change ' +
      '`type` use `POST /crm/entities/:id/convert`, which keeps the id.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Entity updated' })
  @ApiResponse({ status: 404, description: 'No such entity on this tenant' })
  async updateEntity(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEntityDto,
  ) {
    const user = req.user as UserPayload;
    const { dueDate, ...rest } = dto;

    // `dueDate` arrives as an ISO string (that is what IsDateString validates)
    // and the column is a Date. Converting here rather than letting TypeORM
    // coerce keeps an unparseable value from reaching Postgres as a literal.
    return this.crmService.updateEntity(
      id,
      user.tenantId,
      this.actorFrom(user),
      {
        ...rest,
        ...(dueDate !== undefined ? { dueDate: new Date(dueDate) } : {}),
      },
      // Selects the pack whose `relationships[]` say what blocks completion.
      // PolicyGuard has already resolved it.
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Post('entities/:id/acceptance')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Record that someone accepted something',
    description:
      '**This is not an electronic signature and the response says so** ' +
      '(`isSignature: false`). It is an audited record of assent: who, when, ' +
      'from where, and — when `documentSha256` is supplied — a hash anchoring ' +
      'exactly which bytes they were shown.\n\n' +
      'For an immigration engagement letter, "the client ticked a box" and "the ' +
      'client signed" are not equivalent, and only one is enforceable the way a ' +
      'firm will assume. A UI collecting this must say which it is. Real ' +
      'e-signature needs a provider or a certificate authority — a commercial ' +
      'decision, on the same list as the regulator licences.\n\n' +
      'Supply the hash. Without it the record shows that somebody clicked ' +
      'something, not what they agreed to, and the wording can change afterwards ' +
      'with nothing to detect it. `POST /documents/generate/:key` gives you the ' +
      'bytes to hash.\n\n' +
      'Acceptances append. Accepting revised terms does not erase the version ' +
      'agreed to first, which is the one that governs what happened before.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Acceptance recorded' })
  @ApiResponse({ status: 404, description: 'No such record on this tenant' })
  async recordAcceptance(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordAcceptanceDto,
  ) {
    const user = req.user as UserPayload;
    return this.acceptance.record(
      user.tenantId,
      id,
      {
        subject: dto.subject,
        userId: user.id,
        email: user.email,
        // From the request, never the body: a client-supplied "I accepted
        // from this address" is not evidence of anything.
        ip: req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        documentSha256: dto.documentSha256,
      },
      this.actorFrom(user),
    );
  }

  @Get('entities/:id/acceptance')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Every acceptance on a record, oldest first',
    description:
      'Each carries `isSignature: false`. Render them as a history — the ' +
      'earliest acceptance is what governed the period before any later one.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  async listAcceptances(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    return this.acceptance.list(user.tenantId, id, this.actorFrom(user));
  }

  @Post('entities/:id/convert')
  @UseGuards(AuthGuard('jwt'), PolicyGuard, CountryPackGuard)
  @CountryPackRecordType('entityParam')
  @ApiBearerAuth('JWT-auth')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Change a record's type, keeping its id and its history",
    description:
      'What lead conversion needs. `PATCH` refuses `type` so a stray key in a ' +
      'form payload cannot reinterpret a record; this does it explicitly and ' +
      '**keeps the same id**, so the comments, documents, tasks, payments and ' +
      'messages already filed against the lead stay attached to the client. ' +
      'Creating a new record instead leaves all of that hanging off a row the ' +
      'UI no longer shows.\n\n' +
      'Permitted transitions are constrained — `lead` → `person`/`organization`, ' +
      'and `person` ↔ `organization`. Anything else is a 400 naming what is ' +
      'allowed. The previous type is recorded under ' +
      '`verticalAttributes.conversion`.\n\n' +
      '`lead` → `person`/`organization` is the one transition that ASSIGNS a ' +
      '`recordNumber` (ADR 0010): a lead has none, and the moment it becomes ' +
      'a client it gets one. A record that already has a number keeps it — ' +
      '`person` → `organization` → `person` never claims a second.\n\n' +
      'This route does **not** promote a name out of `verticalAttributes`. ' +
      'Core cannot know where a vertical stored one, so `firstName`/' +
      '`lastName` pass through exactly as they were (ADR 0011 §2.2); the ' +
      'producer that created the lead is responsible for populating them.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Entity converted' })
  @ApiResponse({
    status: 400,
    description: 'Already that type, or the transition is not permitted',
  })
  @ApiResponse({ status: 404, description: 'No such entity on this tenant' })
  async convertEntity(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConvertEntityDto,
  ) {
    const user = req.user as UserPayload;
    return this.crmService.convertEntity(
      id,
      user.tenantId,
      this.actorFrom(user),
      dto.toType,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  // PUT alias for PATCH. Separate handler on purpose — stacking `@Put()` and
  // `@Patch()` on one method registers only one verb, because both write the
  // same metadata key.
  @Put('entities/:id')
  // Same guard as PATCH (Anton, 2026-12-17): this handler calls
  // `updateEntity` directly, so PATCH's route guards never ran for it.
  @UseGuards(AuthGuard('jwt'), PolicyGuard, CountryPackGuard)
  @CountryPackRecordType('entityParam')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Update a CRM entity (alias of PATCH)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Entity updated' })
  async replaceEntity(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEntityDto,
  ) {
    return this.updateEntity(req, id, dto);
  }

  // ── Typed relationships ───────────────────────────────────────────────────

  @Post('entities/:id/relations')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Link two entities with a relation the pack defines',
    description:
      'Document relationships, task and milestone dependencies and ' +
      'counterparty links are all this route. The relation key must exist in ' +
      "the vertical's `relationships[]`, and the two entity types must match " +
      'what it declares — an edge that matches no definition is invisible ' +
      'until someone asks why a dependency is not blocking anything.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'The "from" entity' })
  @ApiResponse({ status: 201, description: 'Relation created (idempotent)' })
  @ApiResponse({
    status: 400,
    description: 'Unknown relation key, wrong types, or cardinality violated',
  })
  async link(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkEntitiesDto,
  ) {
    const user = req.user as UserPayload;
    return this.relations.link(
      user.tenantId,
      this.actorFrom(user),
      (req as AuthenticatedRequest).tenantVertical ?? null,
      dto.relationKey,
      id,
      dto.toId,
      user.id,
    );
  }

  @Get('entities/:id/relations')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Everything linked to this entity, both directions',
    description:
      "Incoming edges are labelled with the relation's `inverseLabel`, so " +
      '"blocks" one way and "blocked by" the other come from one definition ' +
      'rather than two mirrored ones.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Outgoing and incoming relations' })
  async relationsFor(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    return this.relations.traverse(
      user.tenantId,
      this.actorFrom(user),
      (req as AuthenticatedRequest).tenantVertical ?? null,
      id,
    );
  }

  @Get('entities/:id/blockers')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Related records that must finish before this one may close',
    description:
      'The same check the update route enforces, exposed so a UI can grey ' +
      'out the close button instead of letting someone press it and read an ' +
      'error.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  async blockers(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    return this.relations.completionBlockers(
      user.tenantId,
      this.actorFrom(user),
      (req as AuthenticatedRequest).tenantVertical ?? null,
      id,
    );
  }

  @Get('entities/:id/profile')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'What this record does and does not carry (FR-4.1–FR-4.5)',
    description:
      'The record read back against the fields its config pack declares for ' +
      'its type — scalar fields, and the **repeating structured sets** ' +
      '(immigration history, education, employment, travel, previous ' +
      'refusals, prior visas, dependants’ details).\n\n' +
      '**Three states, and the middle one is why this route exists.** ' +
      '`recorded` — something is there. `declared_none` — the firm saved an ' +
      'EMPTY set, i.e. asked and the answer was none. `not_recorded` — ' +
      'nobody has answered.\n\n' +
      '**`not_recorded` must never render as "none", "0" or a clean result.** ' +
      'On a refusal history that is the difference between "no previous ' +
      'refusals" and "we never asked", and the two change what may lawfully ' +
      'be advised (FR-4.4).\n\n' +
      'To move a set back to `not_recorded`, PATCH the key to `null`; an ' +
      'empty array means "none", not "unknown". `completeness.percentRecorded` ' +
      'is `null` — never 0 — when the pack declares nothing for this type, ' +
      'and `declared: false` says so.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Profile report' })
  @ApiResponse({ status: 404, description: 'No such record here, or not yours' })
  async getEntityProfile(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    // Actor-scoped through the same by-id path as every other read: a client
    // asking for another applicant's profile gets 404, not a redacted answer.
    const entity = await this.crmService.getEntity(
      id,
      user.tenantId,
      this.actorFrom(user),
    );
    return this.profile.report(
      entity,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Get('entities/:id/aging')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Days in stage, days since last client contact (FR-5.10)',
    description:
      'Three clocks, reported separately because they measure different ' +
      'things and one is often unknown:\n\n' +
      '- `recordAge` — always knowable.\n' +
      '- `stage` — `days` is **null** unless a transition into the current ' +
      'stage was actually recorded, with `basis: "unknown"` and a reason. ' +
      'There is no fallback to the record’s age: a number that measures ' +
      'something else looks exactly like a real one.\n' +
      '- `lastClientContact` — the most recent message to the record’s ' +
      '`subjectEmail` that was **actually sent** (`sentAt`/`deliveredAt`) or ' +
      'received. A queued or failed message is not contact. **No recorded ' +
      'contact is `null`, never 0 days.**\n\n' +
      '`stage.history` is the recorded transitions, newest first. It is ' +
      'written by the server on `PATCH /crm/entities/:id`; a record last ' +
      'moved before this shipped has an empty history and therefore an ' +
      'honest `unknown`.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Aging report' })
  @ApiResponse({ status: 404, description: 'No such record here, or not yours' })
  async getEntityAging(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    const entity = await this.crmService.getEntity(
      id,
      user.tenantId,
      this.actorFrom(user),
    );
    return this.aging.forEntity(user.tenantId, entity);
  }

  @Get('entities/:id/rules')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: "The pack's declarative rules, evaluated against this record",
    description:
      'Evaluates `rules[]` from the tenant\'s config pack over the record. ' +
      'Read-only: nothing here blocks a write. `violations` lists the rules ' +
      'that matched; `skipped` lists rules the evaluator refused because the ' +
      'record lacks a compared field — those are unknown, not passed, and a ' +
      'UI must not render them as clean. `blocked` is true when an ' +
      '`error`-severity rule matched.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Rule evaluation report' })
  @ApiResponse({ status: 404, description: 'No such entity on this tenant' })
  async rulesFor(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const user = req.user as UserPayload;
    const entity = await this.crmService.getEntity(
      id,
      user.tenantId,
      this.actorFrom(user),
    );
    return this.packRules.evaluate(
      (req as AuthenticatedRequest).tenantVertical ?? null,
      entity as unknown as Record<string, unknown>,
    );
  }

  @Delete('entities/:id/relations/:relationKey/:toId')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Remove a relation' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'toId', format: 'uuid' })
  async unlink(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('relationKey') relationKey: string,
    @Param('toId', ParseUUIDPipe) toId: string,
  ) {
    const user = req.user as UserPayload;
    await this.relations.unlink(
      user.tenantId,
      this.actorFrom(user),
      relationKey,
      id,
      toId,
    );
    return { removed: true };
  }

  // ==================== VAC — ADR 0026 ====================
  //
  // Government-charge (VAC) money integrity: client self-report, staff
  // verify, reconciliation-alert dismissal, and the card-authority record.
  // Extends ADR 0008; see `docs/adr/0026-vac-card-authority-and-self-report.md`.

  @Post('entities/:id/vac/self-report')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.CLIENT)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Client self-report: "I have paid the government charge"',
    description:
      'ADR 0026 §2 D1. **`@Roles(PlatformRole.CLIENT)` — a firm_admin/staff ' +
      'token gets 403 before this handler runs.** A staff attestation must ' +
      'never be recorded as a client one; staff use `POST .../vac/verify`.\n\n' +
      'Writes `vacStatus: "evidence_pending"` unless the record is already ' +
      '`"verified"` — a client can never un-verify. Records ' +
      '`vacEvidenceSubmission` and opens a staff task on the case\'s own ' +
      'assignee, or the tenant\'s oldest active `firm_admin` when the case ' +
      'is unassigned; if neither exists, no task is created and the write ' +
      'still succeeds regardless. `staffNotified` in the response is `true` ' +
      'iff a task was created — render "your firm has been notified" only then.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Self-report recorded' })
  @ApiResponse({ status: 403, description: 'Not a client token' })
  @ApiResponse({
    status: 404,
    description: 'No such record here, not yours, or the evidence document is not eligible',
  })
  async selfReportVac(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SelfReportVacDto,
  ) {
    const user = req.user as UserPayload;
    return this.vac.selfReport(
      user.tenantId,
      id,
      this.actorFrom(user),
      dto,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Post('entities/:id/vac/verify')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Staff verify: confirm the government-charge evidence',
    description:
      'ADR 0026 §2 D2. Sets `vacStatus: "verified"` with the full ' +
      '`vacVerification` object. Requires `evidenceKind` and EITHER ' +
      '`evidenceDocumentId` OR `trn` — neither supplied is a 400; both ' +
      'supplied is accepted (both are stored). No `force` flag: re-verifying ' +
      'an already-`verified` record is a legitimate correction (a staff ' +
      'member fixing a wrong TRN), not refused — it is idempotent-overwrite, ' +
      'and the before-state in the audit entry is what makes the correction traceable.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Verification recorded' })
  @ApiResponse({ status: 400, description: 'Neither evidenceDocumentId nor trn supplied' })
  @ApiResponse({ status: 404, description: 'No such record on this tenant' })
  async verifyVac(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyVacDto,
  ) {
    const user = req.user as UserPayload;
    return this.vac.verify(
      user.tenantId,
      id,
      this.actorFrom(user),
      dto,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Post('entities/:id/vac/alerts/dismiss')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Dismiss the VAC reconciliation alert, with a reason',
    description:
      'ADR 0026 §2 D3 / ADR 0008 §2 D2. Appends to `vacAlertDismissals[]` ' +
      '(never rewritten) and writes its own audit entry directly — this does ' +
      'NOT go through `CommentService`, which writes no audit entry at all. ' +
      '`reason` must be at least 20 characters. The audit entry is WARNING, ' +
      'not INFO, when the case is still at or beyond lodgement after this ' +
      'dismissal — a dismissed-but-still-unpaid matter is the most damaging ' +
      'state this product can create.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Dismissal recorded' })
  @ApiResponse({ status: 400, description: 'reason is under 20 characters' })
  @ApiResponse({ status: 404, description: 'No such record on this tenant' })
  async dismissVacAlert(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DismissVacAlertDto,
  ) {
    const user = req.user as UserPayload;
    return this.vac.dismissAlert(
      user.tenantId,
      id,
      this.actorFrom(user),
      dto,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Post('entities/:id/vac/card-authority')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Record a card authority — never a card number',
    description:
      'ADR 0026 §3 (ADR 0008 D3, unchanged). `last4` is exactly four digits ' +
      'and `brand` is an enum — a pasted PAN is rejected by shape before the ' +
      'PAN guard is even consulted. `purpose` IS scanned by the PAN guard ' +
      '(D4): under the pack\'s `compliance.cardDataGuard.mode: "block"`, a ' +
      'PAN-shaped candidate in `purpose` is refused with **422** and NOTHING ' +
      'is written or audited. Refuses with **409** if no acceptance record ' +
      "with `subject: 'vac_card_authority'` and a matching `documentSha256` " +
      'exists on this record — record the client\'s acceptance first.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Card authority recorded' })
  @ApiResponse({ status: 404, description: 'No such record on this tenant' })
  @ApiResponse({ status: 409, description: 'No matching acceptance record' })
  @ApiResponse({ status: 422, description: 'A card-number-like sequence was detected in purpose' })
  async recordVacCardAuthority(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordCardAuthorityDto,
  ) {
    const user = req.user as UserPayload;
    return this.vac.recordCardAuthority(
      user.tenantId,
      id,
      this.actorFrom(user),
      dto,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }

  @Post('entities/:id/vac/card-authority/revoke')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Revoke a card authority',
    description:
      'ADR 0026 §3. Sets `revokedAt`/`revokedBy`/`revocationReason` — the ' +
      'authority object is NOT deleted; a revoked authority is evidence the ' +
      'firm acted correctly. Refuses with **409** if already revoked or if ' +
      'none is recorded. `reason` IS scanned by the PAN guard (D4), same ' +
      '422/audit-skip behaviour as `purpose` above.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 201, description: 'Revocation recorded' })
  @ApiResponse({ status: 404, description: 'No such record on this tenant' })
  @ApiResponse({ status: 409, description: 'Already revoked, or none recorded' })
  @ApiResponse({ status: 422, description: 'A card-number-like sequence was detected in reason' })
  async revokeVacCardAuthority(
    @Request() req: ExpressRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeCardAuthorityDto,
  ) {
    const user = req.user as UserPayload;
    return this.vac.revokeCardAuthority(
      user.tenantId,
      id,
      this.actorFrom(user),
      dto,
      (req as AuthenticatedRequest).tenantVertical ?? null,
    );
  }
}
