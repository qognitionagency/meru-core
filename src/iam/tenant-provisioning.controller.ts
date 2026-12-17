import {
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  Query,
  Controller,
  Post,
  Body,
  Get,
  Param,
  Patch,
  Put,
  Delete,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
  ParseUUIDPipe,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiParam,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { PolicyGuard } from './guards/policy.guard';
import { NoImpersonationGuard } from './guards/no-impersonation.guard';
import { TenantProvisioningService } from './tenant-provisioning.service';
// Value import, deliberately not `import type`. `emitDecoratorMetadata` records
// the parameter's runtime constructor for ValidationPipe to reflect on; a type-only
// import is erased, `design:paramtypes` degrades to `Object`, and validation is
// skipped entirely — the same silent no-op that made this an interface a bug.
import { CreateTenantDto } from './dto/create-tenant.dto';
import {
  MintTenantSignupInviteDto,
  PreviewTenantSignupInviteDto,
} from './dto/mint-tenant-signup-invite.dto';
import { ResendAdminInviteDto } from './dto/resend-admin-invite.dto';
import { CheckSlugDto } from './dto/check-slug.dto';
import { DeleteTenantDto } from './dto/delete-tenant.dto';
import { TenantPlan, TenantStatus } from './entities/tenant.entity';
import { ProvisionTenantDto } from './dto/provision-tenant.dto';
import { UpdateEntitlementsDto } from './dto/update-entitlements.dto';
import { IamService } from './iam.service';
import { Roles } from './decorators/roles.decorator';
import { Public } from './decorators/public.decorator';
import { PlatformRole } from './enums/platform-role.enum';
import { TenancyService } from '../core/tenancy/tenancy.service';
import type { AuthenticatedRequest } from '../common/types';
import rateLimit from 'express-rate-limit';

/**
 * ADR 0037 D1: `POST /tenants/invitations/preview` is public and answers a
 * token guess, so it gets its own limit: 10 requests per source IP per 15
 * minutes, then 429 `MER-RATE-0001`. Keyed on `req.ip` only (behind
 * `trust proxy`, `TRUST_PROXY_HOPS`), the same keying as the global limiter in
 * `src/main.ts`, never on the token: a guesser rotates tokens. Applied as Nest
 * middleware in `IamModule`, so both entrypoints (`src/main.ts` and Vercel's
 * `api/index.js`, which boot the same AppModule) carry it. In-memory per
 * process, like the global limiter.
 */
export function invitationPreviewRateLimit() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip || req.socket?.remoteAddress || 'unknown',
    // The key is req.ip by design; the library's own trust-proxy and IPv6
    // advice is logged, not enforced, and the keying above is deliberate.
    validate: false,
    // A function, so `timestamp` is the time of each refusal, not of boot.
    message: () => ({
      data: null,
      meta: { requestId: 'rate-limited', timestamp: new Date().toISOString(), version: 'v1' },
      error: {
        code: 'MER-RATE-0001',
        message: 'Too many requests. Please try again later.',
        helpUrl: 'https://docs.meru.dev/errors#mer-rate-0001',
      },
    }),
  });
}

@ApiTags('tenant-provisioning')
@Controller('tenants')
export class TenantProvisioningController {
  constructor(
    private readonly tenantProvisioningService: TenantProvisioningService,
    private readonly tenancyService: TenancyService,
    private readonly iamService: IamService,
  ) {}

  // ── God View ──────────────────────────────────────────────────────────────

  @Get()
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'List every tenant on the platform (God View)',
    description:
      'Platform operators only. This is a deliberate cross-tenant read, so it ' +
      'runs through `TenancyService.runAsGod` and writes a CRITICAL audit ' +
      'entry before the query executes (CLAUDE.md §6.4). Excludes deleted ' +
      'tenants by default (ADR 0009 §2.1) — pass `includeDeleted=true` for ' +
      'the audit/legal lookup case.',
  })
  @ApiQuery({
    name: 'includeDeleted',
    required: false,
    type: Boolean,
    description: 'Include soft-deleted tenants. Default false.',
  })
  @ApiResponse({ status: 200, description: 'Tenants retrieved' })
  @ApiResponse({ status: 403, description: 'Requires platform_admin' })
  async listTenants(
    @Request() req: AuthenticatedRequest,
    @Query('includeDeleted') includeDeleted?: string,
  ) {
    // Left under the operator's own tenant, deliberately: this reads every
    // tenant on the platform, so there is no single target tenant for the
    // audit row. Same reasoning as `PlatformController.stats`.
    return this.tenancyService.runAsGod(
      req.user.id,
      req.user.tenantId,
      'List all platform tenants (God View)',
      () =>
        this.tenantProvisioningService.listAllTenants(
          includeDeleted === 'true',
        ),
    );
  }

  @Get('me/entitlements')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: "The caller tenant's plan, modules and enabled connectors",
    description:
      'What the portals gate nav/module screens on. Modules were frozen at ' +
      'provisioning; pre-existing tenants fall back to their plan defaults.',
  })
  @ApiResponse({ status: 200, description: 'Entitlements retrieved' })
  async myEntitlements(@Request() req: AuthenticatedRequest) {
    return this.tenantProvisioningService.getEntitlements(req.user.tenantId);
  }

  @Put('me/entitlements')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN, PlatformRole.FIRM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Choose which entitled modules and countries are enabled',
    description:
      'Admin-only. The plan is the ceiling: you may enable anything your ' +
      'plan already includes and disable anything you like, but asking for a ' +
      'module outside the plan is a 400 rather than a silent drop. Core ' +
      'modules stay on regardless. This cannot change the plan itself — use ' +
      'PATCH /tenants/:id/upgrade for that.',
  })
  @ApiResponse({ status: 200, description: 'Entitlements updated' })
  @ApiResponse({
    status: 400,
    description: 'A requested module is outside the current plan',
  })
  @ApiResponse({ status: 403, description: 'Requires an admin role' })
  async updateMyEntitlements(
    @Request() req: AuthenticatedRequest,
    @Body() dto: UpdateEntitlementsDto,
  ) {
    return this.tenantProvisioningService.updateOwnEntitlements(
      req.user.tenantId,
      dto.modules,
    );
  }

  @Post()
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Provision a tenant (God View) — invite flow, no password',
    description:
      'Creates the workspace, freezes plan+module entitlements, pre-enables ' +
      'requested connectors in sandbox, and emails the admin a single-use ' +
      'invite link. Cross-tenant write → runAsGod + CRITICAL audit entry.',
  })
  @ApiResponse({
    status: 201,
    description:
      'Tenant provisioned, invite sent. `countryPack` reports the firm\'s ' +
      'country pack as created (ADR 0037): {state: pinned|none|missing, code, ' +
      'country, pinnedVersion, servedVersion, reason?}.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Slug taken or invalid input; or (ADR 0037) a country with no pack for ' +
      'the vertical (MER-VAL-0006, details.allowed), no country while ' +
      'COUNTRY_PACK_ENFORCEMENT=on (MER-VAL-0002), or a modules country entry ' +
      'that disagrees with country (MER-VAL-0005).',
  })
  async provision(
    @Request() req: AuthenticatedRequest,
    @Body() dto: ProvisionTenantDto,
  ) {
    // Left under the operator's own tenant, deliberately: `runAsGod` writes
    // its audit entry BEFORE `work` runs, and the tenant being provisioned
    // does not have an id yet at that point — `provisionTenant` mints it.
    // There is no real target to attribute to until after the work, and
    // rewriting the write-before-work ordering to accommodate that is a
    // change to `TenancyService.runAsGod`'s contract, not this call site —
    // Kyle's call, not made here.
    return this.tenancyService.runAsGod(
      req.user.id,
      req.user.tenantId,
      `Provision tenant ${dto.slug} (God View)`,
      () =>
        this.tenantProvisioningService.provisionTenant(dto, (tenantId, invite) =>
          this.iamService.inviteUser(
            tenantId,
            invite,
            { id: req.user.id, name: 'Meru Platform' },
            // This route is `@Roles(PLATFORM_ADMIN)`-gated above, so the
            // caller's own roles always clear the ceiling for the
            // `firm_admin` this always provisions with (see
            // `tenant-provisioning.service.ts`).
            req.user.roles,
          ),
          // ADR 0037: the pin's `pinnedBy`, and the "no country pack"
          // decision's `decidedBy`, come from the token, never the body.
          req.user.id,
        ),
    );
  }

  @Post(':tenantId/admin-invite/resend')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Re-send a tenant's firm-admin provisioning invite (God View)",
    description:
      'The operator recovery path when `POST /tenants` returned `inviteSent: ' +
      'false`, or the original link was lost, or it has expired. ' +
      '`POST /iam/users/:id/resend-invite` cannot reach this: it is scoped to ' +
      "the caller's own tenant, and a platform operator is not a member of a " +
      'tenant they just provisioned. platform_admin only, cross-tenant write ' +
      '→ `runAsGod` + CRITICAL audit entry, same convention as `POST /tenants` ' +
      'and `POST /tenants/invitations`. Reuses `IamService.resendInvite` — ' +
      'issues a fresh token (invalidating the previous one) and re-sends the ' +
      'same invite mail; the underlying `INVITE_RESENT` audit row is filed ' +
      'under the target tenant, unchanged from the same-tenant route. ' +
      'Body `userId` is only needed when the tenant has more than one ' +
      'pending firm-admin invite; with none supplied it targets the tenant\'s ' +
      'single still-`invited` firm admin.',
  })
  @ApiParam({ name: 'tenantId', description: 'Tenant id', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Invitation re-sent' })
  @ApiResponse({ status: 403, description: 'Requires platform_admin' })
  @ApiResponse({
    status: 404,
    description:
      'Unknown tenant, no matching user on that tenant, or no pending ' +
      'firm-admin invite to resend',
  })
  @ApiResponse({
    status: 400,
    description:
      'Malformed tenantId; or more than one pending firm-admin invite and ' +
      'no userId was given to disambiguate; or the named user is not a ' +
      'firm admin',
  })
  @ApiResponse({
    status: 409,
    description: 'That user has already accepted their invitation',
  })
  async resendAdminInvite(
    @Request() req: AuthenticatedRequest,
    // `ParseUUIDPipe` only on this route: a malformed id would otherwise
    // reach `resolveAdminInviteTarget`'s raw query and come back as a
    // Postgres `22P02` (invalid input syntax for type uuid), a 500 that
    // looks like a database fault rather than the client error it is.
    // Not added to the older routes on this controller (`:id/suspend` etc.)
    // — out of scope for this change; they take a plain string today.
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ResendAdminInviteDto,
  ) {
    // Audited under `tenantId` (the tenant whose admin invite is being
    // resent), not the operator's own tenant — same convention as
    // suspend/resume/getStats above.
    return this.tenancyService.runAsGod(
      req.user.id,
      tenantId,
      `Resend admin invite for tenant ${tenantId} (God View)`,
      async () => {
        const target = await this.tenantProvisioningService.resolveAdminInviteTarget(
          tenantId,
          dto?.userId,
        );
        const result = await this.iamService.resendInvite(
          tenantId,
          target.id,
          {
            id: req.user.id,
            // Matches `provisionTenant`'s own invite call: the recipient has
            // never heard of the individual operator, only of Meru.
            name: 'Meru Platform',
            // But the audit trail must still name the real operator, not the
            // mail's display name — see `IamService.resendInvite`'s doc
            // comment. `req.user.email` is server-derived from the JWT, never
            // client input.
            auditEmail: req.user.email,
          },
          // platform_admin-only route: a missing link carries the
          // configuration detail (APP_URL) that tenant routes do not get.
          { operatorDetail: true },
        );
        return { tenantId, userId: target.id, ...result };
      },
    );
  }

  @Patch(':id/suspend')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Suspend a tenant (God View)' })
  @ApiParam({ name: 'id', description: 'Tenant id' })
  async suspend(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    // Audited under `id` (the tenant being suspended), not the operator's
    // own tenant — the correct target was right there in the parameter list.
    return this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Suspend tenant ${id} (God View)`,
      () =>
        this.tenantProvisioningService.setTenantStatus(
          id,
          TenantStatus.SUSPENDED,
        ),
    );
  }

  @Patch(':id/resume')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Reactivate a suspended tenant (God View)' })
  @ApiParam({ name: 'id', description: 'Tenant id' })
  async resume(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    // Audited under `id` (the tenant being resumed), not the operator's own
    // tenant — the correct target was right there in the parameter list.
    return this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Resume tenant ${id} (God View)`,
      () =>
        this.tenantProvisioningService.setTenantStatus(id, TenantStatus.ACTIVE),
    );
  }

  @Delete(':id')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Soft-delete a tenant (God View) — terminal, not reversible here',
    description:
      'platform_admin only, audited via runAsGod. Soft-delete only — there ' +
      'is no hard purge (ADR 0009 §2.1): `audit_logs` is WORM-enforced by a ' +
      'database trigger that refuses DELETE/UPDATE/TRUNCATE even for the ' +
      'migration/owner connection, so a tenant\'s record cannot be purged ' +
      'without deliberately defeating that control, which this route does ' +
      'not do. `confirmSlug` must equal the tenant\'s CURRENT slug — the ' +
      'same "type the name to confirm" pattern this product already uses ' +
      'for irreversible-looking actions. On success the slug is rewritten ' +
      'to release it for reuse; the tenant then only appears in ' +
      'GET /tenants?includeDeleted=true.',
  })
  @ApiParam({ name: 'id', description: 'Tenant id' })
  @ApiResponse({ status: 200, description: 'Tenant soft-deleted' })
  @ApiResponse({ status: 403, description: 'Requires platform_admin' })
  @ApiResponse({
    status: 400,
    description: 'Tenant not found, or confirmSlug does not match',
  })
  @ApiResponse({ status: 409, description: 'Tenant is already deleted' })
  async remove(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeleteTenantDto,
  ) {
    // Audited under `id` (the tenant being deleted), not the operator's own
    // tenant — same convention as suspend/resume above.
    return this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Soft-delete tenant ${id} (God View)`,
      () =>
        this.tenantProvisioningService.softDeleteTenant(id, dto.confirmSlug),
    );
  }

  @Post('invitations')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Mint a single-use invitation to self-provision a workspace (DEF-1)',
    description:
      'platform_admin only. Emails the recipient a token that ' +
      '`POST /tenants/signup` now requires — unauthenticated self-signup ' +
      'with no invite is no longer accepted. `allowedSlug`/' +
      '`allowedVertical`/`allowedPlan` pin those choices at redemption when ' +
      'set; a redemption request that disagrees with a pinned value is ' +
      'refused. Cross-tenant write (no target tenant exists yet) → ' +
      'runAsGod + CRITICAL audit entry, same convention as `POST /tenants`.',
  })
  @ApiResponse({ status: 201, description: 'Invitation minted and emailed' })
  @ApiResponse({ status: 403, description: 'Requires platform_admin' })
  async mintInvitation(
    @Request() req: AuthenticatedRequest,
    @Body() dto: MintTenantSignupInviteDto,
  ) {
    // Left under the operator's own tenant, deliberately — same reasoning as
    // `provision` above: there is no target tenant yet to attribute to.
    return this.tenancyService.runAsGod(
      req.user.id,
      req.user.tenantId,
      `Mint signup invite for ${dto.email} (DEF-1)`,
      () => this.tenantProvisioningService.mintSignupInvite(dto, req.user.id),
    );
  }

  @Post('invitations/preview')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What a signup invitation pins, for the signup form (ADR 0037 D1)',
    description:
      'Public. Token in the body, never the URL. Returns exactly ' +
      '`{vertical, country, countries, firmName}`: the pins (null when not ' +
      'pinned) and the countries the form may offer. Never the email, slug, ' +
      'plan, expiry, issuer or any id. Read-only: the invitation is not used. ' +
      'Unknown, used, expired and malformed tokens all get one 404 ' +
      '`MER-TENANT-0009`. Limited to 10 requests per IP per 15 minutes (429 ' +
      '`MER-RATE-0001`). Signup still enforces every pin itself.',
  })
  @ApiResponse({ status: 200, description: 'The invitation\'s pins and the countries on offer' })
  @ApiResponse({ status: 404, description: 'MER-TENANT-0009: no live invitation for that token' })
  @ApiResponse({ status: 429, description: 'MER-RATE-0001: rate limited' })
  async previewInvitation(@Body() dto: PreviewTenantSignupInviteDto) {
    return this.tenantProvisioningService.previewSignupInvite(dto?.token);
  }

  @Post('signup')
  @Public()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a new workspace (tenant)',
    description:
      'Requires `token` from a `POST /tenants/invitations` invite (DEF-1) — ' +
      'unauthenticated self-signup with no invite is no longer accepted.',
  })
  @ApiResponse({ status: 201, description: 'Workspace created successfully' })
  @ApiResponse({
    status: 400,
    description:
      'Invalid input, slug taken, or the invite token is missing, expired, ' +
      'already used, or bound to a different email/slug/vertical/plan',
  })
  async signup(@Body() dto: CreateTenantDto) {
    const result = await this.tenantProvisioningService.createTenant(dto);

    return result;
  }

  @Get('resolve')
  @Public()
  @ApiOperation({
    summary: 'Which tenant a hostname belongs to — public branding only',
    description:
      'For a login page to brand itself before anyone is signed in. ' +
      'Resolves `<slug>.<BASE_DOMAIN>` by slug, otherwise by exact match on ' +
      'the tenant\'s `settings.branding.customDomain`. Returns slug, name, ' +
      'vertical, logo and colours — nothing else. 404 when no tenant owns ' +
      'the host; the UI should then show platform branding, not an error.',
  })
  @ApiQuery({ name: 'host', example: 'acme.govx.com' })
  @ApiResponse({ status: 200, description: 'Tenant resolved' })
  @ApiResponse({ status: 404, description: 'No tenant owns this host' })
  async resolve(@Query('host') host?: string) {
    if (!host || typeof host !== 'string') {
      throw new BadRequestException('host is required');
    }
    const tenant = await this.tenantProvisioningService.resolveByHost(host);
    if (!tenant) throw new NotFoundException('No tenant owns this host');
    return tenant;
  }

  @Post('check-slug')
  @Public()
  @ApiOperation({ summary: 'Check if a workspace slug is available' })
  @ApiResponse({ status: 200, description: 'Slug availability checked' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        slug: { type: 'string', example: 'my-workspace' },
      },
      required: ['slug'],
    },
  })
  async checkSlug(@Body() dto: CheckSlugDto) {
    const result = await this.tenantProvisioningService.checkSlugAvailability(
      dto.slug,
    );

    return result;
  }

  // A God-View write, platform_admin only (operator ruling 2026-12-17: the
  // partner bills the firm, Meru bills the partner, and a firm does not set
  // its own plan). Before this it carried no `@Roles` — `PolicyGuard` admits
  // any signed-in role when none is declared — and no `runAsGod`, so any
  // member of a firm could change their own firm's plan, unaudited, while an
  // operator could reach no other firm (RLS on `tenants` hid the row).
  // `NoImpersonationGuard`, as on the other God-View writes: the CRITICAL
  // row names `req.user.id`, which under impersonation is not the operator.
  @Patch(':id/upgrade')
  @UseGuards(AuthGuard('jwt'), PolicyGuard, NoImpersonationGuard)
  @Roles(PlatformRole.PLATFORM_ADMIN)
  @ApiBearerAuth('JWT-auth')
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiOperation({
    summary: "Change a tenant's plan (God View)",
    description:
      'platform_admin only, audited via runAsGod: a CRITICAL row under the ' +
      'target tenant records the old plan, the new plan and the actor before ' +
      'the change, and the change does not happen if it cannot be written. ' +
      "Rewrites `settings.limits`/`settings.features`; never the frozen " +
      '`settings.modules` grant — use PUT /tenants/:id/entitlements for that.',
  })
  @ApiResponse({ status: 200, description: 'Plan changed' })
  @ApiResponse({ status: 400, description: 'Malformed id or unknown plan' })
  @ApiResponse({ status: 403, description: 'Requires platform_admin' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  @ApiParam({ name: 'id', description: 'Tenant ID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        plan: { type: 'enum', enum: Object.values(TenantPlan) },
      },
      required: ['plan'],
    },
  })
  async upgradePlan(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('plan') plan: TenantPlan,
  ) {
    // Refused before any audit row: an unknown value would otherwise reach
    // the Postgres enum and come back as a 500.
    if (!Object.values(TenantPlan).includes(plan)) {
      throw new BadRequestException(
        `Unknown plan '${plan}'. Expected one of: ${Object.values(TenantPlan).join(', ')}`,
      );
    }

    // Tenant scope: both the read and the write are `tenants` by `{ id }`
    // under the God-View bypass `runAsGod` sets, each preceded by a CRITICAL
    // row filed under the TARGET tenant (`id`), naming the operator. The old
    // plan is read in its own audited step because the change row must state
    // it, and `runAsGod` writes that row before its work runs — the same
    // shape as `PUT /tenants/:id/entitlements`.
    const from = await this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Read current plan for tenant ${id} before a plan change (God View)`,
      () => this.tenantProvisioningService.getTenantPlan(id),
    );

    return this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Change plan for tenant ${id} (God View) — from=${from}, to=${plan}, ` +
        `actor=${req.user.id}`,
      () => this.tenantProvisioningService.upgradeTenantPlan(id, plan),
    );
  }

  @Get(':id/stats')
  @UseGuards(AuthGuard('jwt'), PolicyGuard)
  // Staff and above (Owen, 2026-12-17). With no `@Roles`, `PolicyGuard`
  // admitted any signed-in role, so a `client` could read their own firm's
  // staff, record and document counts. Another firm still needs
  // platform_admin plus `runAsGod`, checked in the handler below.
  @Roles(PlatformRole.PLATFORM_ADMIN, PlatformRole.FIRM_ADMIN, PlatformRole.STAFF)
  @ApiBearerAuth('JWT-auth')
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiOperation({
    summary: 'Get tenant statistics',
    description:
      'Own tenant: staff and above. Another tenant: platform_admin only, and the ' +
      'read runs through runAsGod so it is audited like every other ' +
      'cross-tenant access.',
  })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  @ApiResponse({
    status: 403,
    description: "Requires platform_admin to read another tenant's stats",
  })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  @ApiParam({ name: 'id', description: 'Tenant ID' })
  async getStats(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    // This route accepted any id and ran on the caller's RLS-bound
    // connection, so asking for someone else's tenant returned ZEROS rather
    // than an error — silently wrong counts in the God UI, which is worse
    // than a failure because nobody investigates a number that renders.
    const roles = req.user.roles ?? [];
    // ADR 0037 D2: the firm's country pack state, for the operator only.
    const includeCountryPack = roles.includes(PlatformRole.PLATFORM_ADMIN);
    if (id === req.user.tenantId) {
      return this.tenantProvisioningService.getTenantStats(id, {
        includeCountryPack,
      });
    }

    if (!roles.includes(PlatformRole.PLATFORM_ADMIN)) {
      throw new ForbiddenException(
        "Reading another tenant's statistics requires platform_admin",
      );
    }

    // Audited under `id` (the tenant whose stats are being read), not the
    // operator's own tenant — the correct target was right there in the
    // parameter list.
    return this.tenancyService.runAsGod(
      req.user.id,
      id,
      `Read statistics for tenant ${id} (God View)`,
      () =>
        this.tenantProvisioningService.getTenantStats(id, {
          includeCountryPack,
        }),
    );
  }
}
