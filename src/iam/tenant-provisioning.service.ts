import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, QueryRunner, Not, EntityManager } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import {
  Tenant,
  TenantStatus,
  TenantPlan,
  VerticalType,
} from './entities/tenant.entity';
import { User, UserStatus } from './entities/user.entity';
import { TenantSetting } from '../tenant/entities/tenant-setting.entity';
import { TenantSignupInvite } from './entities/tenant-signup-invite.entity';
import { TenantConfigPin } from './entities/tenant-config-pin.entity';
import { ConfigPack } from '../tenant/entities/config-pack.entity';
import {
  CountryPackDecision,
  CountryPackState,
  NO_COUNTRY_PACKS_REASON,
  activeOverlays,
  countryPackEnforcementOn,
  countryPackStates,
  firmCountryPackState,
  packForCountry,
  stateOfPinned,
  withDerivedCountry,
} from '../tenant/services/country-pack';
import { SYSTEM_ACTOR } from '../common/access';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { TenantContext } from '../core/tenancy/tenant-context';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { MintTenantSignupInviteDto } from './dto/mint-tenant-signup-invite.dto';
import { ModuleCode } from './entitlements/module-code';
import { PlatformRole } from './enums/platform-role.enum';
import { MailService, maskEmail } from '../core/mail/mail.service';
import { resolveMailBrand } from '../core/mail/mail-brand';
import { MeruErrorCode } from '../common/types';
import { AuditService } from '../audit/audit.service';
import { AuditAction, AuditSeverity } from '../audit/entities/audit-log.entity';
import {
  ConnectorMode,
  TenantConnector,
} from '../integrations/entities/tenant-connector.entity';

// Re-exported so existing importers keep working. The definition now lives in
// ./dto/create-tenant.dto.ts as a decorated *class* — see the note there on why
// an interface here meant signup ran with no validation at all.
export { CreateTenantDto };

/** `POST /tenants/invitations/preview` (ADR 0037 D1): exactly these four keys. */
export interface SignupInvitePreview {
  /** The pinned vertical, else null. */
  vertical: string | null;
  /** The pinned country, else null. */
  country: string | null;
  /**
   * Country pinned: that one overlay. Vertical pinned only: its active
   * overlays. Neither: every vertical's active overlays, each with `vertical`.
   * Empty when a pinned overlay is no longer active (signup would refuse).
   */
  countries: Array<{ vertical?: string; country: string; name: string }>;
  /** The pinned firm name, else null. */
  firmName: string | null;
}

export interface TenantWorkspaceResponse {
  tenant: Tenant;
  user: Partial<User>;
  workspaceUrl: string;
  welcomeEmailSent: boolean;
  /** ADR 0037: the firm's country pack as created. */
  countryPack: CountryPackState;
}

/** What provisioning was asked for, about a firm's country (ADR 0037 D1). */
interface CountryPackRequest {
  country?: string;
  /** `POST /tenants` only: the operator's "no country pack" decision. */
  countryPack?: 'none';
  countryPackReason?: string;
}

/** What provisioning decided; written inside the tenant's own transaction. */
interface CountryPackChoice {
  pack: ConfigPack | null;
  decision: CountryPackDecision | null;
  state: CountryPackState;
}

/**
 * Plan → module entitlements. The five core modules are never gated (Immigrow
 * BRD: "always enabled"); paid tiers add capability modules. Country modules
 * arrive as `country:AU`-style entries chosen at provisioning, not from the
 * plan. Stored on tenant.settings.modules so a tenant's grant survives plan
 * math changes; the plan list is the DEFAULT at provisioning time, not a
 * live computation.
 */
/** Subdomains that can never be a tenant. */
const RESERVED_SUBDOMAINS = new Set([
  'www',
  'app',
  'api',
  'admin',
  'mail',
  'static',
  'cdn',
  'docs',
  'help',
]);

const CORE_MODULES = [
  'crm',
  'cases',
  'tasks',
  'documents',
  'payments',
  'communications',
];
/**
 * Vertical-specific additions, applied at provisioning only. Existing grants
 * are never rewritten (§7.2). A GRC tenant provisioned from here on carries
 * the GRC codes, which is what makes `ModuleEntitlementGuard` enforce for it.
 */
const GRC_PLAN_MODULES: Partial<
  Record<VerticalType, Partial<Record<TenantPlan, string[]>>>
> = {
  [VerticalType.GRC]: {
    [TenantPlan.FREE]: [ModuleCode.SCREENING],
    [TenantPlan.STARTER]: [ModuleCode.SCREENING],
    [TenantPlan.PROFESSIONAL]: [
      ModuleCode.SCREENING,
      ModuleCode.TRADE_FINANCE,
      ModuleCode.VESSEL_TRACKING,
    ],
    [TenantPlan.ENTERPRISE]: [
      ModuleCode.SCREENING,
      ModuleCode.TRADE_FINANCE,
      ModuleCode.VESSEL_TRACKING,
    ],
  },
};
const PLAN_MODULES: Record<TenantPlan, string[]> = {
  [TenantPlan.FREE]: [...CORE_MODULES],
  [TenantPlan.STARTER]: [...CORE_MODULES, 'forms'],
  [TenantPlan.PROFESSIONAL]: [
    ...CORE_MODULES,
    'forms',
    'ai_automation',
    'advanced_analytics',
    'marketing',
  ],
  [TenantPlan.ENTERPRISE]: [
    ...CORE_MODULES,
    'forms',
    'ai_automation',
    'advanced_analytics',
    'marketing',
    'branding',
    'api_access',
    'sso',
  ],
};

@Injectable()
export class TenantProvisioningService {
  private readonly logger = new Logger(TenantProvisioningService.name);
  /** DEF-1: how long a signup invite stays redeemable. */
  private readonly SIGNUP_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  constructor(
    @InjectRepository(Tenant)
    private tenantRepo: Repository<Tenant>,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    @InjectRepository(TenantSetting)
    private tenantSettingRepo: Repository<TenantSetting>,
    @InjectRepository(TenantSignupInvite)
    private tenantSignupInviteRepo: Repository<TenantSignupInvite>,
    private dataSource: DataSource,
    private configService: ConfigService,
    private mailService: MailService,
    private auditService: AuditService,
  ) {}

  private hashInviteToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Mint a signup invite (DEF-1). `platform_admin` only, called from
   * `TenancyService.runAsGod` so minting is audited before it runs
   * (CLAUDE.md §6.4) — the invite row itself only ever exists on a bypassed
   * connection (see the migration's RLS comment), so this must run inside
   * that same bypass or the insert would be silently filtered by RLS's
   * `WITH CHECK`.
   *
   * **The raw token is returned to the authenticated `platform_admin` caller**
   * as well as emailed, and is never persisted — only its SHA-256, matching
   * `AuthToken`.
   *
   * Returning it is deliberate, not a leak. Without it the token exists in
   * exactly one place — the body of an email nobody in this system can read
   * back — so a message that is slow, filtered or misrouted leaves the
   * operator with no recovery path at all and the recipient permanently
   * unable to onboard. That is ADR 0006's "copy invite link" in substance.
   * The caller is already `platform_admin`, already through `runAsGod`, and
   * already has a CRITICAL audit entry written before this runs; the response
   * travels over TLS to a party who could simply mint another one. `delivered`
   * is reported alongside so the operator knows whether they need the fallback
   * rather than having to guess (the same "say what actually happened"
   * reporting `IamService.inviteUser` does).
   */
  async mintSignupInvite(
    dto: MintTenantSignupInviteDto,
    issuedBy: string,
  ): Promise<{
    email: string;
    expiresAt: Date;
    token: string;
    /** Null when `APP_URL` is not configured; `inviteUrlError` says so. */
    inviteUrl: string | null;
    inviteUrlError?: string;
    delivered: boolean;
  }> {
    // ADR 0037 D1: a country pin must name an active overlay of the pinned
    // vertical, checked before anything is stored. Tenant scope: none;
    // `config_packs` is platform data, read on the caller's context (the
    // controller runs this under `runAsGod`).
    if (dto.allowedCountry) {
      if (!dto.allowedVertical) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
          message: 'allowedCountry needs allowedVertical: a country pack belongs to a vertical.',
          details: { field: 'allowedVertical' },
        });
      }
      await packForCountry(this.dataSource.manager, dto.allowedVertical, dto.allowedCountry);
    }
    const firmName = dto.firmName?.trim() || null;

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.SIGNUP_INVITE_TTL_MS);
    const email = dto.email.trim();

    const invite = this.tenantSignupInviteRepo.create({
      email,
      tokenHash: this.hashInviteToken(token),
      allowedSlug: dto.allowedSlug ?? null,
      allowedVertical: dto.allowedVertical ?? null,
      allowedPlan: dto.allowedPlan ?? null,
      allowedCountry: dto.allowedCountry ?? null,
      firmName,
      expiresAt,
      usedAt: null,
      issuedBy,
    });
    await this.tenantSignupInviteRepo.save(invite);

    const { delivered } = await this.mailService.sendTenantSignupInvite({
      to: email,
      token,
      expiresAt,
    });
    if (!delivered) {
      this.logger.warn(`Signup invite for ${maskEmail(email)} minted but not delivered`);
    }

    this.logger.log(
      `Signup invite minted for ${email} by ${issuedBy} (email delivered: ${delivered})`,
    );

    const inviteUrl = this.mailService.signupInviteUrl(token);

    // Built from the same helper the email uses, so the operator's copied link
    // and the emailed one can never drift apart — two independently-assembled
    // URLs is how one of them ends up pointing at a route that does not exist.
    return {
      email,
      expiresAt,
      token,
      // Null when `APP_URL` is not configured (MailService fails closed — no
      // default host), with the reason beside it for the operator.
      inviteUrl,
      ...(inviteUrl
        ? {}
        : {
            inviteUrlError:
              this.mailService.linkConfigError?.() ??
              'APP_URL is not configured on this API; no link can be built.',
          }),
      delivered,
    };
  }

  /**
   * `POST /tenants/invitations/preview` (ADR 0037 D1, 2026-12-18): what an
   * invitation pins, for the signup form to show. Read-only: never marks the
   * invite used, writes no audit row, and logs the outcome only (never the
   * token or the email).
   *
   * The answer is the fixed four-key projection and nothing else. Unknown,
   * spent, expired and malformed tokens all get one 404 with the body signup
   * gives, after the same single lookup by digest, so the route says nothing
   * about which invites exist.
   *
   * Tenant scope: none. `tenant_signup_invites` is pre-tenant (bypass-only
   * RLS), read as a named `runAsSystem` lookup of one row by SHA-256 digest;
   * `config_packs` is platform data.
   */
  async previewSignupInvite(token: unknown): Promise<SignupInvitePreview> {
    const refused = () =>
      new HttpException(
        {
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
          message: 'This signup invite is invalid or has expired.',
        },
        HttpStatus.NOT_FOUND,
      );
    const wellFormed = typeof token === 'string' && token.length > 0 && token.length <= 512;
    const tokenHash = this.hashInviteToken(wellFormed ? (token as string) : '');

    return TenantContext.runAsSystem('preview signup invitation', async () => {
      const invite = await this.tenantSignupInviteRepo.findOne({ where: { tokenHash } });
      if (!wellFormed || !invite || invite.usedAt || !(new Date(invite.expiresAt) > new Date())) {
        this.logger.log('Signup invitation preview: refused (404)');
        throw refused();
      }

      const manager = this.dataSource.manager;
      const countryOf = (p: ConfigPack) => {
        const c = (p.schema as { country?: unknown } | null)?.country;
        return typeof c === 'string' && c ? c : null;
      };
      const vertical = invite.allowedVertical ?? null;
      const country = invite.allowedCountry ?? null;
      const overlays = vertical
        ? await activeOverlays(manager, vertical)
        : (await manager.find(ConfigPack, { where: { isActive: true } })).filter((p) => countryOf(p) !== null);

      let countries: SignupInvitePreview['countries'];
      if (country) {
        countries = overlays
          .filter((p) => countryOf(p) === country)
          .map((p) => ({ country: countryOf(p)!, name: p.name }));
      } else if (vertical) {
        countries = overlays
          .map((p) => ({ country: countryOf(p)!, name: p.name }))
          .sort((a, b) => a.country.localeCompare(b.country));
      } else {
        countries = overlays
          .map((p) => ({ vertical: p.vertical as string, country: countryOf(p)!, name: p.name }))
          .sort((a, b) => a.vertical.localeCompare(b.vertical) || a.country.localeCompare(b.country));
      }

      this.logger.log('Signup invitation preview: shown (200)');
      return { vertical, country, countries, firmName: invite.firmName ?? null };
    });
  }

  async createTenant(dto: CreateTenantDto): Promise<TenantWorkspaceResponse> {
    // Signup is the one operation that *creates* the tenant it would otherwise
    // need to be scoped to. With no tenant bound, the WITH CHECK on `tenants`
    // (and on users/roles/tenant_settings) correctly rejects every insert:
    //   "new row violates row-level security policy for table tenants"
    // So the whole transaction runs in a system context, exactly like the other
    // identity-establishing paths in IamService. The bypass ends when this
    // callback returns — it does not leak to the rest of the request.
    return TenantContext.runAsSystem(
      `provision tenant workspace ${dto.slug ?? '(slug from invitation)'}`,
      () => this.createTenantInternal(dto),
    );
  }

  private async createTenantInternal(
    dto: CreateTenantDto,
  ): Promise<TenantWorkspaceResponse> {
    this.logger.log(`Creating new tenant workspace: ${dto.slug ?? '(slug from invitation)'}`);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    // One message for missing/expired/used/mismatched, matching
    // `IamService.resetPassword`'s anti-enumeration posture — distinguishing
    // them would tell a caller probing tokens which guesses were once real.
    const inviteInvalid = () =>
      new HttpException(
        {
          code: MeruErrorCode.TENANT_SIGNUP_INVITE_INVALID,
          message: 'This signup invite is invalid or has expired.',
        },
        HttpStatus.BAD_REQUEST,
      );

    try {
      // 0. Redeem the invite (DEF-1) — atomically, inside this transaction.
      //
      // `UPDATE ... WHERE "usedAt" IS NULL ... RETURNING *`, not a read then a
      // separate write: two concurrent redemptions of the same token must not
      // both see it as live. Postgres row-level locking on the UPDATE means at
      // most one of them affects a row; the other gets nothing back and is
      // refused. Burning the token here, before any validation of its
      // contents, is deliberate too — every check below throws on failure,
      // which rolls back this whole transaction (the burn included), so a
      // rejected redemption never leaves the token half-spent.
      const tokenHash = this.hashInviteToken(dto.token);
      const now = new Date();
      const redeemed = await queryRunner.manager
        .createQueryBuilder()
        .update(TenantSignupInvite)
        .set({ usedAt: now })
        .where('"tokenHash" = :tokenHash', { tokenHash })
        .andWhere('"usedAt" IS NULL')
        .andWhere('"expiresAt" > :now', { now })
        .returning('*')
        .execute();

      const redeemedRows = redeemed.raw as unknown[];
      const invite = redeemedRows[0] as TenantSignupInvite | undefined;
      if (!invite) {
        throw inviteInvalid();
      }

      // Bound to the invited address server-side — never trust the client's
      // say-so on which invite a request is redeeming.
      const normalise = (email: string) => email.trim().toLowerCase();
      if (normalise(invite.email) !== normalise(dto.email)) {
        throw inviteInvalid();
      }

      // Every pin behaves the same way (Owen, 2026-12-18): a body value that
      // disagrees with a pin is refused; an omitted one takes the pin; with no
      // pin, today's default (plan `free`; slug has none and is required).
      if (invite.allowedSlug && dto.slug && invite.allowedSlug !== dto.slug) {
        throw inviteInvalid();
      }
      // Compared as strings: `allowedVertical`/`allowedPlan` are stored as
      // plain text (see the entity comment on why), not the enum type, so
      // this is a real cross-type comparison, not an accidental one.
      if (
        invite.allowedVertical &&
        invite.allowedVertical !== (dto.vertical as string)
      ) {
        throw inviteInvalid();
      }
      if (
        invite.allowedPlan &&
        dto.plan &&
        invite.allowedPlan !== (dto.plan as string)
      ) {
        throw inviteInvalid();
      }

      // ADR 0037 D1 (2026-12-18): the country and firm-name pins, refused with
      // the same code as every other invite disagreement.
      if (invite.allowedCountry && dto.country && dto.country !== invite.allowedCountry) {
        throw inviteInvalid();
      }
      const bodyName = dto.name?.trim() || null;
      if (invite.firmName && bodyName && bodyName !== invite.firmName) {
        throw inviteInvalid();
      }
      const effectiveName = invite.firmName ?? dto.name ?? null;
      if (!effectiveName || !effectiveName.trim()) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
          message: 'name is required: this invitation does not set the firm name.',
          details: { field: 'name' },
        });
      }
      const effectiveCountry = invite.allowedCountry ?? dto.country;

      // Where the issuer pinned a value, it is authoritative — the checks
      // above only prove the client did not disagree with it.
      const effectiveSlug = invite.allowedSlug ?? dto.slug;
      if (!effectiveSlug) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
          message: 'slug is required: this invitation does not set the web address.',
          details: { field: 'slug' },
        });
      }
      const effectiveVertical =
        (invite.allowedVertical as VerticalType | null) ?? dto.vertical;
      const effectivePlan =
        (invite.allowedPlan as TenantPlan | null) ?? dto.plan ?? TenantPlan.FREE;

      // A slug the invitation reserved, taken since it was minted: the firm
      // cannot fix that by editing the form, so it gets its own answer. Every
      // refusal in this transaction rolls back the burn above, so the invite
      // is NOT spent; but with this pin it can never succeed, and the issuer
      // has to mint a new one.
      const pinnedSlugTaken = () =>
        new ConflictException({
          code: MeruErrorCode.RESOURCE_ALREADY_EXISTS,
          message:
            'The web address this invitation reserved is already in use. Ask whoever invited you ' +
            'for a new invitation.',
          details: { field: 'slug', setByInvitation: true },
        });
      const slugTakenAtInsert = () =>
        invite.allowedSlug
          ? pinnedSlugTaken()
          : new ConflictException({
              code: MeruErrorCode.RESOURCE_ALREADY_EXISTS,
              message: `Slug ${effectiveSlug} is already taken`,
              details: { field: 'slug', setByInvitation: false },
            });

      // 1. Validate slug uniqueness
      const existingTenant = await queryRunner.manager.findOne(Tenant, {
        where: { slug: effectiveSlug },
      });

      if (existingTenant) {
        if (invite.allowedSlug) throw pinnedSlugTaken();
        throw new BadRequestException(`Slug ${effectiveSlug} is already taken`);
      }

      // 1b. The country pack (ADR 0037 D1), validated inside this transaction
      // before any insert. Signup cannot choose "no country pack"; that is an
      // operator decision (`POST /tenants`) and the DTO does not carry it.
      const countryChoice = await this.chooseCountryPack(
        queryRunner.manager,
        effectiveVertical,
        { country: effectiveCountry },
        null,
        false,
      );

      // 2. Create tenant (workspace)
      const tenant = queryRunner.manager.create(Tenant, {
        id: randomUUID(),
        name: effectiveName,
        slug: effectiveSlug,
        vertical: effectiveVertical,
        status: TenantStatus.TRIAL,
        plan: effectivePlan,
        // A pinned firm gets its derived `country:XX` (ADR 0037). The list
        // carries no GRC code, so `ModuleEntitlementGuard` treats it exactly
        // as it treated "no list" before: ungated, logged. Unpinned: no list,
        // as before, and entitlements fall back to the plan.
        settings: countryChoice.pack
          ? {
              ...this.getDefaultSettings(effectivePlan),
              modules: withDerivedCountry(
                PLAN_MODULES[effectivePlan] ?? CORE_MODULES,
                countryChoice.state.country,
              ),
            }
          : this.getDefaultSettings(effectivePlan),
        metadata: {
          source: 'signup',
          signupInviteId: invite.id,
        },
        trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000), // 14 days trial
        createdAt: new Date(),
      });

      try {
        await queryRunner.manager.save(tenant);
      } catch (err) {
        // Taken between the check above and this insert (`tenants.slug` is
        // unique): the same refusal, not a 500.
        const code = (err as { code?: string; driverError?: { code?: string } })?.driverError?.code ??
          (err as { code?: string })?.code;
        if (code === '23505') throw slugTakenAtInsert();
        throw err;
      }

      // 3. Create admin user
      const hashedPassword = await this.hashPassword(dto.password);

      // `firm_admin`, not `['admin','user']`. Neither of those is a real role:
      // PolicyGuard matches role strings literally and the portals switch on
      // the `role` JWT claim, whose only recognised values are the four in
      // PlatformRole. A workspace owner created with 'admin' resolved to a role
      // no portal could route on and satisfied no @Roles guard — they were
      // locked out of their own workspace's admin surfaces.
      //
      // firstName/lastName go in their real columns too. They were written only
      // into `attributes`, so the owner showed up nameless in their own user
      // directory (see IamService.toDirectoryUser, which reads the columns).
      const user = queryRunner.manager.create(User, {
        id: randomUUID(),
        email: dto.email,
        password: hashedPassword,
        tenantId: tenant.id,
        tenant,
        firstName: dto.firstName,
        lastName: dto.lastName,
        roles: [PlatformRole.FIRM_ADMIN],
        attributes: {
          isWorkspaceOwner: true,
        },
        createdAt: new Date(),
      });

      await queryRunner.manager.save(user);

      // 4. Create default tenant settings
      const defaultSettings = queryRunner.manager.create(TenantSetting, {
        id: randomUUID(),
        tenantId: tenant.id,
        tenant,
        settings: {
          currency: 'USD',
          timezone: 'UTC',
          dateFormat: 'MM/DD/YYYY',
          language: 'en',
          notifications: {
            email: true,
            push: true,
            digest: 'daily',
          },
          security: {
            twoFactorEnabled: false,
            ipWhitelist: [],
            sessionTimeout: 30, // minutes
          },
          ai: {
            enabled: true,
            model: 'gpt-4o-mini',
            maxTokens: 1000,
          },
        },
      });

      await queryRunner.manager.save(defaultSettings);

      // 5. The pin, in this transaction: if it fails, the tenant, the owner
      // and the redeemed invite all roll back with it. No session exists at
      // signup, so `pinnedBy` is null; the audit row below names the issuer.
      await this.writePin(queryRunner.manager, tenant.id, countryChoice.pack, null);

      // (Removed: `SELECT app.set_tenant_context($1)` — that function was never
      // created by any migration, so this call threw and rolled the signup
      // transaction back. Tenant binding is handled by applyRlsToDataSource.)

      await queryRunner.commitTransaction();

      this.logger.log(`Tenant workspace created successfully: ${tenant.slug}`);

      // 5. Audit the redemption. `createTenant` runs the rest of this method
      // under `TenantContext.runAsSystem`, which is documented as unaudited —
      // there is no session at signup, so nothing else records that this
      // tenant came into existence. Attributed to the invite's `issuedBy`,
      // not to any caller-supplied identity: the redeeming request has no
      // authenticated actor, but the platform_admin who minted the invite is
      // exactly who authorised this tenant to exist, so that is the correct
      // "who" for this row. Best-effort: the tenant is already committed by
      // this point, so a failure here is logged rather than unwound — there
      // is nothing left to roll back.
      try {
        await this.auditService.logEvent({
          tenantId: tenant.id,
          userId: invite.issuedBy,
          action: AuditAction.CREATE,
          entityType: 'tenant',
          entityId: tenant.id,
          description: `Tenant '${tenant.slug}' created via signup invite ${invite.id} (DEF-1)`,
          severity: AuditSeverity.INFO,
          context: {
            signupInviteId: invite.id,
            redeemedAt: now.toISOString(),
          },
        });
      } catch (auditError) {
        this.logger.error(
          `Failed to write signup-invite redemption audit entry for tenant ${tenant.id}: ${auditError.message}`,
        );
      }

      // 6. Send welcome email (async, outside transaction)
      // Reported, not assumed. This was hardcoded `true`, so a workspace
      // whose welcome email never left the building still told the caller it
      // had — the same claim-success-without-checking pattern that made mail
      // failures invisible everywhere else.
      const { delivered } = await this.mailService.sendWelcome({
        to: user.email,
        firstName: user.firstName,
        tenantName: tenant.name,
        tenantSlug: tenant.slug,
        // The tenant created moments ago in this transaction — the recipient's
        // own firm, and the only tenant in scope here.
        brand: resolveMailBrand(tenant),
        plan: tenant.plan,
        trialEndsAt: tenant.trialEndsAt,
      });

      return {
        tenant,
        user: this.sanitizeUser(user),
        workspaceUrl: `${tenant.slug}.meru.com`,
        welcomeEmailSent: delivered,
        countryPack: countryChoice.state,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Failed to create tenant: ${error.message}`);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * A tenant's current plan, for the audit row of a plan change (the caller
   * wraps this in `runAsGod`; under any other binding RLS hides another
   * tenant's row and this is a 404).
   */
  async getTenantPlan(tenantId: string): Promise<TenantPlan> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    return tenant.plan;
  }

  async upgradeTenantPlan(
    tenantId: string,
    newPlan: TenantPlan,
  ): Promise<Tenant> {
    this.logger.log(`Upgrading tenant ${tenantId} to plan: ${newPlan}`);

    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    tenant.plan = newPlan;
    tenant.status = TenantStatus.ACTIVE;
    tenant.subscriptionRenewsAt = this.calculateRenewalDate(newPlan);
    tenant.settings = {
      ...tenant.settings,
      limits: this.getPlanLimits(newPlan),
      features: this.getPlanFeatures(newPlan),
    };

    return this.tenantRepo.save(tenant);
  }

  async suspendTenant(tenantId: string, reason: string): Promise<Tenant> {
    this.logger.log(`Suspending tenant ${tenantId}: ${reason}`);

    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    // A deleted tenant must not be suspendable. `deleted` is the terminal
    // state, and this method writes `status` unconditionally — so suspending
    // one would move it `deleted` -> `suspended` and silently RESURRECT it,
    // putting a tenant nobody believes exists back into every operator list
    // and every status-filtered query. The operator console offered exactly
    // this: its row action is a binary (`suspended` -> Reactivate, anything
    // else -> Suspend), so a deleted tenant was shown a Suspend button.
    // Fixed there too, but the guard belongs here — the UI is not the
    // access control (CLAUDE.md §7.6).
    if (tenant.status === TenantStatus.DELETED) {
      throw new BadRequestException(
        'A deleted tenant cannot be suspended. Deletion is terminal; ' +
          'reinstating a tenant is a provisioning decision, not a status flip.',
      );
    }

    tenant.status = TenantStatus.SUSPENDED;
    tenant.metadata = {
      ...tenant.metadata,
      suspensionReason: reason,
      suspendedAt: new Date().toISOString(),
    };

    return this.tenantRepo.save(tenant);
  }

  /**
   * Soft-delete only (ADR 0009 §2.1, adopting ADR 0007 D2). Retires the old
   * `deleteTenant`'s unwired `permanent: true` hard-purge branch rather than
   * repairing it — no controller ever called either branch (confirmed by
   * grep before this change), and a real hard purge cannot exist as
   * application code while `audit_logs` is WORM-enforced by a database
   * trigger (`1755200000000-AddAuditWormEnforcement.ts`) that `RAISE
   * EXCEPTION`s on any `DELETE`, including from the migration/owner
   * connection. The record of what happened to a tenant's data is exactly
   * what must outlive the tenant's own — or an operator's — decision to
   * delete it.
   *
   * "Type the slug to confirm" — `confirmSlug` must equal the tenant's
   * CURRENT slug, the same irreversible-action pattern this product already
   * uses (`ImpersonateDto.reason`, `OperatorUpdateEntitlementsDto.reason`).
   *
   * Checked in this order, deliberately not the order the ADR's prose lists
   * them in: **already-DELETED first, then confirmSlug.** Deletion rewrites
   * `slug` to release it for reuse (below), so on a REPEAT call against an
   * already-deleted tenant, `confirmSlug` — whatever the operator typed —
   * can never equal the already-rewritten slug, and checking confirmSlug
   * first would report every repeat call as "confirmation mismatch" rather
   * than the true, more useful "already deleted". This is an
   * operator-only, `runAsGod`-wrapped route, so there is no information a
   * strict-order check would protect against disclosing (unlike, say, the
   * document 404-not-403 pattern) — checking the more informative condition
   * first is strictly better here, not a security trade-off.
   *
   * `BadRequestException('Tenant not found')` for a missing tenant matches
   * this service's existing convention (`getEntitlements`,
   * `updateOwnEntitlements` and both use the same shape) rather than
   * introducing a differently-shaped 404 here.
   */
  async softDeleteTenant(
    tenantId: string,
    confirmSlug: string,
  ): Promise<{
    id: string;
    slug: string;
    status: TenantStatus;
    deletedAt: Date;
    releasedSlug: string;
  }> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');

    if (tenant.status === TenantStatus.DELETED) {
      throw new HttpException(
        {
          code: MeruErrorCode.TENANT_ALREADY_DELETED,
          message: `Tenant '${tenant.slug}' is already deleted.`,
        },
        HttpStatus.CONFLICT,
      );
    }

    if (confirmSlug !== tenant.slug) {
      throw new BadRequestException(
        `confirmSlug must equal the tenant's current slug ('${tenant.slug}').`,
      );
    }

    // Releases the name for reuse — Tenant.slug is @Column({ unique: true }),
    // so without this a deleted tenant would block re-signup under the same
    // slug forever.
    const releasedSlug = `${tenant.slug}--deleted--${tenantId.slice(0, 8)}`;

    tenant.status = TenantStatus.DELETED;
    tenant.deletedAt = new Date();
    tenant.slug = releasedSlug;
    await this.tenantRepo.save(tenant);

    this.logger.log(`Soft-deleted tenant ${tenantId}, slug released to ${releasedSlug}`);

    return {
      id: tenant.id,
      slug: releasedSlug,
      status: tenant.status,
      deletedAt: tenant.deletedAt,
      releasedSlug,
    };
  }

  /**
   * Every tenant on the platform — the God View list (CLAUDE.md §5).
   *
   * Inherently cross-tenant, so the caller must already be inside a `runAsGod`
   * context; the RLS policy on `tenants` restricts a bound connection to the
   * single row matching `app.current_tenant_id`, and this would otherwise
   * return exactly one tenant (or none) rather than failing loudly.
   */
  /**
   * Admin-provisioned tenant creation (the Meru-dashboard "create GovX /
   * ImmiStack account" flow). Unlike signup, no password is taken: the
   * workspace admin gets an invite (single-use link, 7-day expiry, via the
   * existing inviteUser flow) and sets their own credentials. Requested
   * connectors are pre-enabled in sandbox. Caller must be platform_admin —
   * the controller wraps this in runAsGod.
   */
  async provisionTenant(
    dto: {
      name: string;
      slug: string;
      vertical: VerticalType;
      plan?: TenantPlan;
      adminEmail: string;
      adminFirstName?: string;
      adminLastName?: string;
      modules?: string[];
      connectors?: string[];
      country?: string;
      countryPack?: 'none';
      countryPackReason?: string;
    },
    inviteUser: (
      tenantId: string,
      invite: { email: string; role: string; firstName?: string; lastName?: string },
    ) => Promise<{
      inviteSent: boolean;
      inviteUrl?: string | null;
      inviteUrlError?: string;
    }>,
    /** The operator provisioning the firm: recorded as `pinnedBy` (ADR 0037). */
    actorId?: string,
  ): Promise<{
    tenant: Pick<Tenant, 'id' | 'slug' | 'name' | 'vertical' | 'plan' | 'status'>;
    inviteSent: boolean;
    /**
     * The admin's accept-invite link, returned to the provisioning operator.
     *
     * Without it a failed send leaves a tenant nobody can enter: the token is
     * hashed in `auth_tokens`, and `POST /iam/users/:id/resend-invite` reads
     * `req.user.tenantId`, so the operator — who is not a member of the tenant
     * they just created — cannot reach it. This is the only route back.
     */
    inviteUrl?: string | null;
    /** Why `inviteUrl` is null: `APP_URL` is not configured on this API. */
    inviteUrlError?: string;
    connectorsEnabled: string[];
    /** ADR 0037: the firm's country pack as created. */
    countryPack: CountryPackState;
  }> {
    const plan = dto.plan ?? TenantPlan.FREE;
    const requestedModules = Array.from(
      new Set([
        ...(PLAN_MODULES[plan] ?? CORE_MODULES),
        ...(GRC_PLAN_MODULES[dto.vertical]?.[plan] ?? []),
        ...(dto.modules ?? []),
      ]),
    );

    // One transaction for the tenant, its country pin and its connectors
    // (ADR 0037 D1). It had none: a connector insert failing after the tenant
    // insert left a tenant behind. Everything below either commits together
    // or not at all, and the admin is invited only after the commit.
    //
    // Tenant scope: runs under `runAsSystem` (no tenant exists yet to bind),
    // and every write names the new tenant's id explicitly. The controller
    // wraps the whole call in `runAsGod`, which has already written the
    // CRITICAL row for this provisioning.
    const { tenant, countryChoice } = await TenantContext.runAsSystem(
      `admin-provision tenant ${dto.slug}`,
      async () => {
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();
        try {
          const manager = queryRunner.manager;
          const existing = await manager.findOne(Tenant, {
            where: { slug: dto.slug },
          });
          if (existing) {
            throw new BadRequestException(`Slug ${dto.slug} is already taken`);
          }

          const choice = await this.chooseCountryPack(
            manager,
            dto.vertical,
            dto,
            actorId ?? null,
            true,
          );
          const modules = choice.pack
            ? this.derivedModulesForNewTenant(requestedModules, choice.state.country)
            : requestedModules;

          const created = manager.create(Tenant, {
            id: randomUUID(),
            name: dto.name,
            slug: dto.slug,
            vertical: dto.vertical,
            status: TenantStatus.TRIAL,
            plan,
            settings: {
              ...this.getDefaultSettings(plan),
              modules,
              ...(choice.decision ? { countryPack: choice.decision } : {}),
            },
            metadata: { source: 'admin-provisioned' },
            trialEndsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
            createdAt: new Date(),
          });
          await manager.save(created);

          await this.writePin(manager, created.id, choice.pack, actorId ?? null);

          if (dto.connectors?.length) {
            await manager.save(
              dto.connectors.map((adapterCode) =>
                manager.create(TenantConnector, {
                  tenantId: created.id,
                  adapterCode,
                  enabled: true,
                  mode: ConnectorMode.SANDBOX,
                }),
              ),
            );
          }

          await queryRunner.commitTransaction();
          return { tenant: created, countryChoice: choice };
        } catch (error) {
          await queryRunner.rollbackTransaction();
          throw error;
        } finally {
          await queryRunner.release();
        }
      },
    );

    if (countryChoice.decision) {
      await this.auditNoCountryPack(tenant.id, countryChoice.decision);
    }

    // Outside the system block on purpose: inviteUser manages its own scoped
    // bypasses and sends the Resend mail.
    const invite = await inviteUser(tenant.id, {
      email: dto.adminEmail,
      role: PlatformRole.FIRM_ADMIN,
      firstName: dto.adminFirstName,
      lastName: dto.adminLastName,
    });

    return {
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        vertical: tenant.vertical,
        plan: tenant.plan,
        status: tenant.status,
      },
      inviteSent: invite.inviteSent,
      inviteUrl: invite.inviteUrl,
      ...(invite.inviteUrlError ? { inviteUrlError: invite.inviteUrlError } : {}),
      connectorsEnabled: dto.connectors ?? [],
      countryPack: countryChoice.state,
    };
  }

  /**
   * ADR 0037 D1: decide a new firm's country pack, inside the caller's
   * transaction and before any insert.
   *
   * - `country` given: the one active overlay of the vertical for it, or a
   *   400 naming the countries that exist (a vertical with no overlays has
   *   none, so any country is refused there).
   * - `countryPack: "none"` (operator only, `allowNone`): the base pack by
   *   decision, with a 10 to 500 character reason. Not with a country.
   * - Neither, in a vertical with overlays: refused while
   *   `COUNTRY_PACK_ENFORCEMENT=on`; otherwise created unpinned ("missing")
   *   with a warning, so callers that do not send a country yet keep working.
   * - Neither, in a vertical with no overlays: the base pack, state "none".
   *
   * Tenant scope: reads `config_packs` only (platform rows, not tenant data).
   */
  private async chooseCountryPack(
    manager: EntityManager,
    vertical: string,
    input: CountryPackRequest,
    actorId: string | null,
    allowNone: boolean,
  ): Promise<CountryPackChoice> {
    const empty = { code: null, country: null, pinnedVersion: null, servedVersion: null };

    if (input.countryPack !== undefined) {
      if (!allowNone || input.countryPack !== 'none') {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE,
          message: 'countryPack may only be "none", and only on POST /tenants.',
          details: { field: 'countryPack' },
        });
      }
      if (input.country) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_CONSTRAINT,
          message: 'Send either country or countryPack "none", not both.',
          details: { field: 'countryPack' },
        });
      }
      const reason = (input.countryPackReason ?? '').trim();
      if (reason.length < 10 || reason.length > 500) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
          message: 'countryPackReason (10 to 500 characters) is required with countryPack "none".',
          details: { field: 'countryPackReason' },
        });
      }
      const decision: CountryPackDecision = {
        state: 'none',
        reason,
        decidedBy: actorId ?? SYSTEM_ACTOR.id,
        decidedAt: new Date().toISOString(),
      };
      return { pack: null, decision, state: { state: 'none', ...empty, reason } };
    }
    if (input.countryPackReason !== undefined) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message: 'countryPackReason is only accepted with countryPack "none".',
        details: { field: 'countryPackReason' },
      });
    }

    if (input.country) {
      const pack = await packForCountry(manager, vertical, input.country);
      return { pack, decision: null, state: stateOfPinned(pack, pack.version) };
    }

    const overlays = await activeOverlays(manager, vertical);
    if (!overlays.length) {
      return {
        pack: null,
        decision: null,
        state: { state: 'none', ...empty, reason: NO_COUNTRY_PACKS_REASON },
      };
    }
    const allowed = Array.from(
      new Set(overlays.map((p) => (p.schema as { country?: string }).country!)),
    ).sort();
    if (countryPackEnforcementOn()) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_REQUIRED_FIELD,
        message: `country is required for this vertical. Available: ${allowed.join(', ')}.`,
        details: { field: 'country', allowed },
      });
    }
    this.logger.warn(
      `Tenant created with no country pack in vertical ${vertical} ` +
        `(available: ${allowed.join(', ')}). Its state is "missing" (ADR 0037).`,
    );
    return { pack: null, decision: null, state: { state: 'missing', ...empty } };
  }

  /**
   * `country:XX` is derived from the pin (ADR 0037). A request may repeat the
   * derived entry; any other country entry is a 400, not a silent drop.
   */
  private derivedModulesForNewTenant(modules: string[], country: string | null): string[] {
    const derived = country ? `country:${country}` : null;
    const other = modules.filter((m) => m.startsWith('country:') && m !== derived);
    if (other.length) {
      throw new BadRequestException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message:
          `The country is set by the country pack, not by modules. ` +
          `Remove ${other.join(', ')} or change country.`,
        details: { field: 'modules', refused: other },
      });
    }
    return withDerivedCountry(modules, country);
  }

  /**
   * The pin row, written on the caller's manager so it joins the tenant's
   * transaction. `pinnedVersion` is the label of the version pinned today
   * (ADR 0037 D4: a label, not a lock). Tenant scope: names `tenantId`.
   */
  private async writePin(
    manager: EntityManager,
    tenantId: string,
    pack: ConfigPack | null,
    pinnedBy: string | null,
  ): Promise<void> {
    if (!pack) return;
    await manager.save(
      manager.create(TenantConfigPin, {
        tenantId,
        configPackId: pack.id,
        pinnedVersion: pack.version,
        pinnedBy: pinnedBy as string,
        overrides: {},
      }),
    );
  }

  /**
   * The operator's "no country pack" decision, as a CRITICAL row filed under
   * the new tenant. Written after the commit (the tenant must exist first);
   * the decision itself is also on `settings.countryPack`, committed with the
   * tenant, so a failure here is logged and does not unwind the firm.
   */
  private async auditNoCountryPack(
    tenantId: string,
    decision: CountryPackDecision,
  ): Promise<void> {
    try {
      await this.auditService.logEvent({
        tenantId,
        userId: decision.decidedBy,
        action: AuditAction.CREATE,
        entityType: 'tenant',
        entityId: tenantId,
        description: `Firm created with no country pack, by operator decision: ${decision.reason}`,
        severity: AuditSeverity.CRITICAL,
        context: { event: 'tenant.country_pack_none', reason: decision.reason },
      });
    } catch (error) {
      this.logger.error(
        `Failed to audit the "no country pack" decision for tenant ${tenantId}: ` +
          `${(error as Error).message}`,
      );
    }
  }

  /**
   * Resolve which invited firm admin `POST /tenants/:tenantId/admin-invite/resend`
   * targets. Caller wraps the whole route in `runAsGod` — this only decides
   * WHO, not whether the caller may act; that gate is `@Roles(PLATFORM_ADMIN)`
   * on the controller.
   *
   * The operator recovery path `provisionTenant`'s own `inviteUrl` doc comment
   * describes: a provisioning invite gets lost or expires, and
   * `POST /iam/users/:id/resend-invite` cannot reach it because that route is
   * scoped to the CALLER's own tenant (`req.user.tenantId`) and the operator
   * who provisioned the tenant is not a member of it.
   *
   * Deliberately narrow to `firm_admin` — this is "resend the admin invite",
   * not a general per-user resend for every role a tenant might carry.
   */
  async resolveAdminInviteTarget(
    tenantId: string,
    userId?: string,
  ): Promise<User> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant not found');

    if (userId) {
      const user = await this.userRepo.findOne({
        where: { id: userId, tenantId },
      });
      if (!user) throw new NotFoundException('No such user on this tenant');
      if (!(user.roles ?? []).includes(PlatformRole.FIRM_ADMIN)) {
        throw new BadRequestException(
          'That user is not a firm admin on this tenant',
        );
      }
      if (user.status !== UserStatus.INVITED) {
        throw new ConflictException(
          'That user has already accepted their invitation. Use password reset instead.',
        );
      }
      return user;
    }

    const pendingAdmins = (
      await this.userRepo.find({
        where: { tenantId, status: UserStatus.INVITED },
        order: { createdAt: 'DESC' },
      })
    ).filter((u) => (u.roles ?? []).includes(PlatformRole.FIRM_ADMIN));

    if (pendingAdmins.length === 0) {
      // Distinct from "unknown tenant" above: the tenant is real, but there is
      // nobody in `invited` status to resend to — either nobody was ever
      // invited as firm_admin, or they already accepted.
      throw new NotFoundException(
        'No pending firm admin invite on this tenant',
      );
    }
    if (pendingAdmins.length > 1) {
      throw new BadRequestException({
        message:
          'More than one pending firm admin invite on this tenant — pass userId',
        details: { userIds: pendingAdmins.map((u) => u.id) },
      });
    }
    return pendingAdmins[0];
  }

  /**
   * Suspend or reactivate a tenant. Caller wraps in runAsGod.
   *
   * This — not `suspendTenant` below — is what `PATCH :id/suspend` and
   * `PATCH :id/resume` actually call (confirmed by grep: `suspendTenant` has
   * no caller anywhere in `src/`). `suspendTenant` already carries a guard
   * refusing to act on a `DELETED` tenant, added against ADR 0009 §2.1's
   * soft-delete work landing in this same file — but the guard landed on
   * the method nothing calls. Without the identical guard *here*, deletion
   * was not actually terminal: `PATCH :id/resume` writes `status`
   * unconditionally, so it would silently resurrect a soft-deleted tenant
   * — `deleted` -> `active` — putting one back into every default-filtered
   * list (`listAllTenants`, `getPlatformStats`) with no trace of having
   * been deleted at all. Same failure shape `suspendTenant`'s own comment
   * already names for `deleted` -> `suspended`; it applies identically to
   * `deleted` -> `active`, and `setTenantStatus` is the one of these two
   * methods actually reachable from an HTTP route today.
   */
  async setTenantStatus(
    tenantId: string,
    status: TenantStatus.ACTIVE | TenantStatus.SUSPENDED,
  ): Promise<Pick<Tenant, 'id' | 'slug' | 'status'>> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');

    if (tenant.status === TenantStatus.DELETED) {
      throw new BadRequestException(
        'A deleted tenant cannot be suspended or reactivated. Deletion is ' +
          'terminal; reinstating a tenant is a provisioning decision, not a ' +
          'status flip.',
      );
    }

    tenant.status = status;
    await this.tenantRepo.save(tenant);
    return { id: tenant.id, slug: tenant.slug, status: tenant.status };
  }

  /**
   * The caller tenant's own entitlements — what the three portals gate their
   * nav and module screens on. Modules were frozen onto settings.modules at
   * provisioning; tenants created before that carry no list and fall back to
   * their plan's defaults.
   */
  async getEntitlements(tenantId: string): Promise<{
    vertical: VerticalType;
    plan: TenantPlan;
    status: TenantStatus;
    trialEndsAt: Date | null;
    modules: string[];
    connectors: { adapterCode: string; mode: string }[];
  }> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');

    const stored = (tenant.settings as { modules?: string[] } | null)?.modules;
    const connectors = await this.dataSource
      .getRepository(TenantConnector)
      .find({ where: { tenantId, enabled: true } });

    // ADR 0037: a pinned firm's `country:XX` is derived from its pin here, at
    // read time, so a firm pinned through POST /config-packs/pin reads the
    // same as one provisioned with a country, whatever its stored list holds.
    // Tenant scope: `firmCountryPackState` names `tenantId`; it runs on the
    // caller's binding (own tenant, or the operator route's runAsGod).
    // Narrow reads, no pack row; cached per firm (see country-pack.ts).
    const firm = await firmCountryPackState(this.dataSource.manager, tenantId);
    const base = stored ?? PLAN_MODULES[tenant.plan] ?? CORE_MODULES;

    return {
      vertical: tenant.vertical,
      plan: tenant.plan,
      status: tenant.status,
      trialEndsAt: tenant.trialEndsAt ?? null,
      modules:
        firm?.state === 'pinned' && firm.country
          ? withDerivedCountry(base, firm.country)
          : base,
      connectors: connectors.map((c) => ({
        adapterCode: c.adapterCode,
        mode: c.mode,
      })),
    };
  }

  /**
   * Let a tenant admin choose which of their *entitled* modules are switched
   * on, and which countries they operate in.
   *
   * The onboarding wizard needs somewhere to persist steps 2 and 7; without
   * this the pickers recorded a preference nothing ever read. But "write your
   * own entitlements" cannot mean what it says: entitlements are the billing
   * grant, so an unchecked PUT here is a free self-service upgrade — a FREE
   * tenant could award itself `sso` and `api_access` by editing a request
   * body.
   *
   * So the plan allowance is the ceiling. A caller may deselect anything and
   * may select anything their plan already includes; asking for a module the
   * plan does not carry is a 400 that names the module, not a silent drop
   * (which would leave the UI showing a feature the backend never granted).
   *
   * Country entries (`country:AU`) are exempt from the ceiling by design —
   * they are a deployment choice made at provisioning, not a priced
   * capability. Core modules are re-added unconditionally because they are
   * never gated, so unchecking one in the UI must not be able to strand a
   * tenant without `crm` or `documents`.
   *
   * Plan changes still go through /tenants/:id/upgrade. This route cannot
   * change a plan, only what is enabled inside one.
   */
  async updateOwnEntitlements(
    tenantId: string,
    modules: string[],
  ): Promise<Awaited<ReturnType<TenantProvisioningService['getEntitlements']>>> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');

    const allowance = PLAN_MODULES[tenant.plan] ?? CORE_MODULES;
    const isCountry = (m: string) => m.startsWith('country:');

    const refused = modules.filter(
      (m) => !isCountry(m) && !allowance.includes(m),
    );
    if (refused.length) {
      throw new BadRequestException(
        `Plan '${tenant.plan}' does not include: ${refused.join(', ')}. ` +
          `Upgrade the plan to enable them.`,
      );
    }

    // Set, so a caller repeating a module cannot inflate the stored list.
    // Country entries follow the pin (ADR 0037), not the request.
    const next = await this.withCountryFromPin(
      tenant,
      Array.from(new Set([...CORE_MODULES, ...modules])),
    );

    tenant.settings = { ...(tenant.settings ?? {}), modules: next } as never;
    await this.tenantRepo.save(tenant);

    return this.getEntitlements(tenantId);
  }

  /**
   * ADR 0037: a firm's country is its pin, and `country:XX` is derived from
   * it. A pinned firm's request may repeat its derived entry or omit it (the
   * stored list always carries exactly that entry); naming any other country
   * is a 400. An unpinned firm keeps the old behaviour while
   * `COUNTRY_PACK_ENFORCEMENT` is off, because ImmiStack's onboarding still
   * saves its countries this way; once it is on, any change is refused.
   *
   * Tenant scope: the pin read names `tenantId`. On the self-service route it
   * runs on the caller's own RLS binding; on the operator route, inside the
   * caller's `runAsGod`.
   */
  private async withCountryFromPin(
    tenant: Tenant,
    modules: string[],
  ): Promise<string[]> {
    const state = (await countryPackStates(this.dataSource.manager, [tenant])).get(
      tenant.id,
    )!;
    const isCountry = (m: string) => m.startsWith('country:');
    const refuse = (entries: string[]) =>
      new BadRequestException({
        code: MeruErrorCode.VALIDATION_CONSTRAINT,
        message:
          'country is set by the country pack, not by entitlements. ' +
          `Refused: ${entries.join(', ')}.`,
        details: { field: 'modules', refused: entries, countryPack: state },
      });

    if (state.state === 'pinned') {
      const derived = `country:${state.country}`;
      const other = modules.filter((m) => isCountry(m) && m !== derived);
      if (other.length) throw refuse(other);
      return withDerivedCountry(modules, state.country);
    }

    const stored = (
      (tenant.settings as { modules?: string[] } | null)?.modules ?? []
    ).filter(isCountry);
    const requested = modules.filter(isCountry);
    const changed =
      requested.some((m) => !stored.includes(m)) ||
      stored.some((m) => !requested.includes(m));
    if (changed && countryPackEnforcementOn()) {
      throw refuse(
        [...requested.filter((m) => !stored.includes(m)), ...stored.filter((m) => !requested.includes(m))],
      );
    }
    if (changed) {
      this.logger.warn(
        `Tenant ${tenant.id} (${state.state}) changed its country entries through ` +
          `entitlements; accepted while COUNTRY_PACK_ENFORCEMENT is off (ADR 0037).`,
      );
    }
    return modules;
  }

  /**
   * The plan's full module allowance for a tenant — the ceiling
   * `updateOwnEntitlements` enforces, and the value `updateEntitlementsAsOperator`
   * diffs `modules` against to compute `overage`.
   *
   * Exposed as its own method so a caller can compute that same overage
   * *before* dispatching `TenancyService.runAsGod` — whose audit entry is
   * written before the wrapped work runs (CLAUDE.md §6.4), and so cannot
   * embed a value only known after `updateEntitlementsAsOperator` itself
   * executes. Both call sites read the identical `PLAN_MODULES` map, so this
   * is one source of truth computed twice, not a second stored list.
   */
  async getPlanAllowance(tenantId: string): Promise<string[]> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');
    return PLAN_MODULES[tenant.plan] ?? CORE_MODULES;
  }

  /**
   * The operator twin of `updateOwnEntitlements` (ADR 0009 §2.2) — same
   * complete-desired-state write, but with no plan ceiling.
   *
   * The self-service ceiling exists to stop a tenant awarding itself
   * capability it has not paid for; that reasoning does not apply to the
   * party that defines what a plan means in the first place. Entitlements
   * are already, deliberately, frozen data independent of the live plan
   * definition (CLAUDE.md §5.5b) — this is precisely the "one-off grant that
   * should not move when the plan changes" case that data model was built
   * for (comping a pilot module, a support workaround, a negotiated custom
   * deal).
   *
   * `reason` is not optional at the DTO layer, and it is not decoration here
   * either — the caller (`OperatorController`) folds it into the audit
   * entry's `reason` string alongside the computed `overage`, because that
   * audit row is the only record of why a customer has a module its plan
   * does not include.
   *
   * No new storage for "this exceeds the plan": the overage is always
   * computable at call time as `modules \ (PLAN_MODULES[tenant.plan] ??
   * CORE_MODULES)` — a set difference against data that already exists — so
   * nothing here persists a second, parallel list that could drift from the
   * first. The caller reads `overage` off this method's return value to put
   * in the audit context.
   *
   * Core modules are re-added unconditionally, exactly as
   * `updateOwnEntitlements` does, so an operator cannot strand a tenant
   * without `crm`/`documents` either. This still cannot change `plan` —
   * `PATCH /tenants/:id/upgrade` stays the only route that does.
   */
  async updateEntitlementsAsOperator(
    tenantId: string,
    modules: string[],
  ): Promise<{
    overage: string[];
    entitlements: Awaited<ReturnType<TenantProvisioningService['getEntitlements']>>;
  }> {
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('Tenant not found');

    const allowance = PLAN_MODULES[tenant.plan] ?? CORE_MODULES;
    const isCountry = (m: string) => m.startsWith('country:');
    const overage = modules.filter(
      (m) => !isCountry(m) && !allowance.includes(m),
    );

    // Set, so a caller repeating a module cannot inflate the stored list —
    // same reasoning as updateOwnEntitlements. Country entries follow the
    // pin (ADR 0037), not the request; an operator cannot change them here.
    const next = await this.withCountryFromPin(
      tenant,
      Array.from(new Set([...CORE_MODULES, ...modules])),
    );

    tenant.settings = { ...(tenant.settings ?? {}), modules: next } as never;
    await this.tenantRepo.save(tenant);

    return { overage, entitlements: await this.getEntitlements(tenantId) };
  }

  /**
   * Cross-tenant aggregates for the God UI (`GET /platform/stats`). Caller
   * must wrap in runAsGod — this reads every tenant row.
   *
   * Excludes `deleted` tenants unconditionally (ADR 0009 §2.1) — this
   * describes the live platform, and a soft-deleted tenant re-appearing in
   * "total tenants" or "by status" would misstate it. Unlike
   * `listAllTenants`, there is no `includeDeleted` override here: an
   * aggregate that silently starts including deleted tenants again on a
   * flag nobody remembers passing is worse than the audit/legal lookup use
   * case (which `GET /tenants?includeDeleted=true` already covers) losing
   * access to the count via this route specifically.
   */
  async getPlatformStats(): Promise<{
    totalTenants: number;
    newTenants30d: number;
    totalUsers: number;
    byVertical: Record<string, number>;
    byStatus: Record<string, number>;
    byPlan: Record<string, number>;
  }> {
    const [tenants, totalUsers] = await Promise.all([
      this.tenantRepo.find({ where: { status: Not(TenantStatus.DELETED) } }),
      this.userRepo.count(),
    ]);

    const bucket = (key: (t: (typeof tenants)[number]) => string) =>
      tenants.reduce<Record<string, number>>((acc, t) => {
        const k = key(t) ?? 'unknown';
        acc[k] = (acc[k] ?? 0) + 1;
        return acc;
      }, {});

    const cutoff30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    return {
      totalTenants: tenants.length,
      newTenants30d: tenants.filter((t) => t.createdAt > cutoff30d).length,
      totalUsers,
      byVertical: bucket((t) => t.vertical),
      byStatus: bucket((t) => t.status),
      byPlan: bucket((t) => t.plan),
    };
  }

  /**
   * The God View tenant list. Excludes `deleted` tenants by default (ADR
   * 0009 §2.1) — a deleted tenant reappearing in the default operator list
   * would contradict "deletion is terminal" the first time someone browses
   * this screen. `includeDeleted` is the escape hatch for the audit/legal
   * lookup case (`GET /tenants?includeDeleted=true`), not a default.
   */
  async listAllTenants(includeDeleted = false): Promise<
    Array<{
      id: string;
      slug: string;
      name: string;
      vertical: VerticalType;
      status: TenantStatus;
      plan: TenantPlan;
      userCount: number;
      createdAt: Date;
      trialEndsAt: Date | null;
      /** ADR 0037 D2. */
      countryPack: CountryPackState;
    }>
  > {
    const tenants = await this.tenantRepo.find({
      where: includeDeleted
        ? {}
        : { status: Not(TenantStatus.DELETED) },
      order: { createdAt: 'DESC' },
    });

    if (tenants.length === 0) return [];

    // One grouped count rather than a query per tenant.
    const counts = await this.userRepo
      .createQueryBuilder('u')
      .select('u."tenantId"', 'tenantId')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('u."tenantId"')
      .getRawMany<{ tenantId: string; count: number }>();

    const countByTenant = new Map(counts.map((c) => [c.tenantId, c.count]));

    // ADR 0037 D2. Tenant scope: the caller's `runAsGod` (this is the God View
    // list); the pin read names every listed tenant id.
    const states = await countryPackStates(this.dataSource.manager, tenants);

    return tenants.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      vertical: t.vertical,
      status: t.status,
      plan: t.plan,
      userCount: countByTenant.get(t.id) ?? 0,
      createdAt: t.createdAt,
      trialEndsAt: t.trialEndsAt ?? null,
      countryPack: states.get(t.id)!,
    }));
  }

  /**
   * ADR 0037 D2, the read-only preview: every live firm whose country pack is
   * `missing`, i.e. the firms `COUNTRY_PACK_ENFORCEMENT=on` would refuse
   * writes for, with the countries each could be pinned to; and the count of
   * firms in each state. Reads only.
   *
   * Tenant scope: cross-tenant by design; the caller wraps it in `runAsGod`
   * (platform_admin, CRITICAL audit row first). Every pin read names the
   * listed tenant ids.
   */
  async countryPackPreview(): Promise<{
    enforcement: 'on' | 'off';
    missing: Array<{
      id: string;
      slug: string;
      name: string;
      vertical: VerticalType;
      status: TenantStatus;
      availableCountries: string[];
    }>;
    counts: Record<CountryPackState['state'], number>;
  }> {
    const tenants = await this.tenantRepo.find({
      where: { status: Not(TenantStatus.DELETED) },
      order: { createdAt: 'DESC' },
    });
    const states = await countryPackStates(this.dataSource.manager, tenants);
    const counts = { pinned: 0, none: 0, missing: 0 };
    for (const s of states.values()) counts[s.state]++;

    const countriesByVertical = new Map<string, string[]>();
    const missing: Array<{
      id: string;
      slug: string;
      name: string;
      vertical: VerticalType;
      status: TenantStatus;
      availableCountries: string[];
    }> = [];
    for (const t of tenants) {
      if (states.get(t.id)?.state !== 'missing') continue;
      if (!countriesByVertical.has(t.vertical)) {
        const overlays = await activeOverlays(this.dataSource.manager, t.vertical);
        countriesByVertical.set(
          t.vertical,
          Array.from(
            new Set(overlays.map((p) => (p.schema as { country?: string }).country!)),
          ).sort(),
        );
      }
      missing.push({
        id: t.id,
        slug: t.slug,
        name: t.name,
        vertical: t.vertical,
        status: t.status,
        availableCountries: countriesByVertical.get(t.vertical)!,
      });
    }
    return {
      enforcement: countryPackEnforcementOn() ? 'on' : 'off',
      missing,
      counts,
    };
  }

  /**
   * `includeCountryPack` (ADR 0037 D2) is set by the controller for a
   * platform_admin caller only. Tenant scope: the caller's own binding, or
   * the controller's `runAsGod` for another tenant; every query names
   * `tenantId`.
   */
  async getTenantStats(
    tenantId: string,
    opts: { includeCountryPack?: boolean } = {},
  ): Promise<any> {
    const queryRunner = this.dataSource.createQueryRunner();

    try {
      await queryRunner.connect();

      // No manual tenant-context call here. This used to be
      // `SELECT app.set_tenant_context($1)` — a function no migration ever
      // created, so every request to this endpoint died with a 500. The
      // connection is now bound to the caller's tenant automatically by
      // applyRlsToDataSource (core/tenancy), which covers query runners too.

      // Columns are camelCase ("tenantId"); the previous snake_case `tenant_id`
      // predicates would have thrown even once the function call was fixed.
      const [userCount, entityCount, documentCount] = await Promise.all([
        queryRunner.manager.count(User, { where: { tenantId } }),
        queryRunner.manager.query(
          `SELECT COUNT(*) FROM universal_entities WHERE "tenantId" = $1`,
          [tenantId],
        ),
        queryRunner.manager.query(
          `SELECT COUNT(*) FROM documents WHERE "tenantId" = $1`,
          [tenantId],
        ),
      ]);

      const stats: Record<string, unknown> = {
        users: userCount,
        entities: parseInt(entityCount[0].count),
        documents: parseInt(documentCount[0].count),
        storageUsed: await this.calculateStorageUsage(tenantId, queryRunner),
      };
      if (opts.includeCountryPack) {
        const tenant = await queryRunner.manager.findOne(Tenant, {
          where: { id: tenantId },
        });
        if (tenant) {
          stats.countryPack = (
            await countryPackStates(queryRunner.manager, [tenant])
          ).get(tenantId);
        }
      }
      return stats;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Which tenant does a hostname belong to? Unauthenticated by necessity — the
   * caller is a login page that has not signed anyone in yet and wants to show
   * the right logo and colours. Returns only what a public login page may
   * show: no settings, no plan, no limits, no status.
   *
   * Two shapes resolve:
   *   - `<slug>.<BASE_DOMAIN>` (BASE_DOMAIN from the environment, e.g.
   *     `govx.com`), by slug;
   *   - anything else, by exact match on `settings.branding.customDomain`.
   *
   * Before this there was no tenant-domain resolution at all — `domain`
   * appeared zero times in the spec — so every portal showed the platform's
   * branding until after login.
   */
  async resolveByHost(host: string): Promise<{
    slug: string;
    name: string;
    vertical: VerticalType;
    logoUrl: string | null;
    branding: { colors?: { primary?: string; secondary?: string } } | null;
    matchedBy: 'subdomain' | 'custom_domain';
  } | null> {
    const hostname = host.trim().toLowerCase().split(':')[0];
    if (!hostname || hostname.length > 253) return null;

    const baseDomain = (this.configService.get<string>('BASE_DOMAIN') ?? '')
      .trim()
      .toLowerCase();

    let tenant: Tenant | null = null;
    let matchedBy: 'subdomain' | 'custom_domain' = 'custom_domain';

    if (baseDomain && hostname.endsWith('.' + baseDomain)) {
      const slug = hostname.slice(0, -(baseDomain.length + 1));
      // Only one label: `a.b.govx.com` is not a tenant.
      if (slug && !slug.includes('.') && !RESERVED_SUBDOMAINS.has(slug)) {
        tenant = await TenantContext.runAsSystem(
          'resolve tenant by subdomain',
          () => this.tenantRepo.findOne({ where: { slug } }),
        );
        matchedBy = 'subdomain';
      }
    }

    if (!tenant) {
      tenant = await TenantContext.runAsSystem(
        'resolve tenant by custom domain',
        () =>
          this.tenantRepo
            .createQueryBuilder('t')
            .where(
              `lower(t.settings->'branding'->>'customDomain') = :hostname`,
              { hostname },
            )
            .getOne(),
      );
      matchedBy = 'custom_domain';
    }

    if (!tenant) return null;
    const branding = tenant.settings?.branding ?? null;
    return {
      slug: tenant.slug,
      name: tenant.name,
      vertical: tenant.vertical,
      logoUrl: tenant.logoUrl ?? branding?.logo ?? null,
      branding: branding?.colors ? { colors: branding.colors } : null,
      matchedBy,
    };
  }

  async checkSlugAvailability(slug: string): Promise<{ available: boolean }> {
    // Runs unauthenticated, so no tenant is bound and RLS would hide every row
    // in `tenants` — making this report "available" for slugs that are already
    // taken, then failing at signup. It fails silently rather than loudly,
    // which is why it needs the system context even though it only reads.
    const existing = await TenantContext.runAsSystem(
      'check tenant slug availability',
      () => this.tenantRepo.findOne({ where: { slug } }),
    );
    return { available: !existing };
  }

  private getDefaultSettings(plan: TenantPlan) {
    return {
      limits: this.getPlanLimits(plan),
      features: this.getPlanFeatures(plan),
    };
  }

  private getPlanLimits(plan: TenantPlan) {
    const limits = {
      [TenantPlan.FREE]: {
        users: 3,
        storageGB: 1,
        documents: 100,
        apiCallsPerMonth: 1000,
      },
      [TenantPlan.STARTER]: {
        users: 10,
        storageGB: 10,
        documents: 1000,
        apiCallsPerMonth: 10000,
      },
      [TenantPlan.PROFESSIONAL]: {
        users: 50,
        storageGB: 100,
        documents: 10000,
        apiCallsPerMonth: 100000,
      },
      [TenantPlan.ENTERPRISE]: {
        users: -1, // unlimited
        storageGB: -1,
        documents: -1,
        apiCallsPerMonth: -1,
      },
    };

    return limits[plan];
  }

  private getPlanFeatures(plan: TenantPlan) {
    const features = {
      [TenantPlan.FREE]: {
        aiAnalysis: true,
        advancedSearch: false,
        customWorkflows: false,
        sso: false,
        apiAccess: false,
      },
      [TenantPlan.STARTER]: {
        aiAnalysis: true,
        advancedSearch: true,
        customWorkflows: false,
        sso: false,
        apiAccess: true,
      },
      [TenantPlan.PROFESSIONAL]: {
        aiAnalysis: true,
        advancedSearch: true,
        customWorkflows: true,
        sso: true,
        apiAccess: true,
      },
      [TenantPlan.ENTERPRISE]: {
        aiAnalysis: true,
        advancedSearch: true,
        customWorkflows: true,
        sso: true,
        apiAccess: true,
        dedicatedSupport: true,
      },
    };

    return features[plan];
  }

  private calculateRenewalDate(plan: TenantPlan): Date {
    const now = new Date();
    const durations = {
      [TenantPlan.FREE]: 30,
      [TenantPlan.STARTER]: 30,
      [TenantPlan.PROFESSIONAL]: 30,
      [TenantPlan.ENTERPRISE]: 365,
    };

    return new Date(now.getTime() + durations[plan] * 24 * 60 * 60 * 1000);
  }

  private async calculateStorageUsage(
    tenantId: string,
    queryRunner: QueryRunner,
  ): Promise<number> {
    const result = await queryRunner.manager.query(
      `SELECT COALESCE(SUM("fileSize"), 0) as total FROM documents WHERE "tenantId" = $1`,
      [tenantId],
    );

    return parseInt(result[0].total) / (1024 * 1024 * 1024); // Convert to GB
  }

  private async hashPassword(password: string): Promise<string> {
    const bcrypt = require('bcrypt');
    return bcrypt.hash(password, 10);
  }

  private sanitizeUser(user: User): Partial<User> {
    const { password, ...sanitized } = user;
    return sanitized;
  }
}
