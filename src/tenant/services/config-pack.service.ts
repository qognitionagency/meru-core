import { isUUID } from 'class-validator';
import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigPack } from '../entities/config-pack.entity';
import { TenantConfigPin } from '../../iam/entities/tenant-config-pin.entity';
import { Tenant } from '../../iam/entities/tenant.entity';
import {
  forgetFirmCountryPack,
  forgetVerticalPackSummaries,
  withDerivedCountry,
} from './country-pack';
import { AuditService } from '../../audit/audit.service';
import { AuditAction, AuditSeverity } from '../../audit/entities/audit-log.entity';
import { MeruErrorCode } from '../../common/types';

// Re-exported from dto/, which holds the decorated classes. These were
// interfaces declared here, and a controller importing them as types got no
// validation at all — see dto/config-pack.dto.ts. One definition, so the two
// cannot drift.
export {
  CreateConfigPackDto,
  PinConfigPackDto,
} from '../dto/config-pack.dto';
import type {
  CreateConfigPackDto,
  PinConfigPackDto,
} from '../dto/config-pack.dto';

@Injectable()
export class ConfigPackService {
  private readonly logger = new Logger(ConfigPackService.name);

  constructor(
    @InjectRepository(ConfigPack)
    private configPackRepo: Repository<ConfigPack>,
    @InjectRepository(TenantConfigPin)
    private pinRepo: Repository<TenantConfigPin>,
    private auditService: AuditService,
  ) {}

  // ========== CRUD ==========

  async create(dto: CreateConfigPackDto): Promise<ConfigPack> {
    const existing = await this.configPackRepo.findOne({
      where: { code: dto.code },
    });

    if (existing) {
      throw new ConflictException(
        `Config pack with code '${dto.code}' already exists`,
      );
    }

    const pack = this.configPackRepo.create({
      code: dto.code,
      name: dto.name,
      description: dto.description,
      version: dto.version,
      vertical: dto.vertical,
      schema: dto.schema || {},
      defaults: dto.defaults || {},
      uiConfig: dto.uiConfig || {},
      isActive: true,
    });

    const saved = await this.configPackRepo.save(pack);
    forgetVerticalPackSummaries(); // ADR 0037 D3 guard cache
    this.logger.log(`Config pack created: ${saved.code} v${saved.version}`);
    return saved;
  }

  async findAll(vertical?: string): Promise<ConfigPack[]> {
    const where: any = {};
    if (vertical) {
      where.vertical = vertical;
    }
    return this.configPackRepo.find({ where, order: { createdAt: 'DESC' } });
  }

  async findById(id: string): Promise<ConfigPack> {
    // `id` is a uuid column. A non-uuid (`GET /config-packs/me`, `/pins`:
    // routes that do not exist and fall into `@Get(':id')`) reached Postgres
    // as 22P02 and answered 500. No pack has such an id, so it is a 404.
    if (!isUUID(id)) {
      throw new NotFoundException(`Config pack '${id}' not found`);
    }
    const pack = await this.configPackRepo.findOne({ where: { id } });
    if (!pack) {
      throw new NotFoundException(`Config pack '${id}' not found`);
    }
    return pack;
  }

  async findByCode(code: string): Promise<ConfigPack> {
    const pack = await this.configPackRepo.findOne({ where: { code } });
    if (!pack) {
      throw new NotFoundException(`Config pack '${code}' not found`);
    }
    return pack;
  }

  // ========== VERSION MANAGEMENT ==========

  async promoteVersion(
    id: string,
    newVersion: string,
    userId: string,
  ): Promise<ConfigPack> {
    const pack = await this.findById(id);

    if (newVersion === pack.version) {
      throw new BadRequestException(
        `Config pack is already at version ${newVersion}`,
      );
    }

    const previousVersion = pack.version;
    pack.version = newVersion;

    const updated = await this.configPackRepo.save(pack);

    await this.auditService.logEvent({
      tenantId: 'system',
      userId,
      action: 'config_pack.version_promoted' as any,
      entityType: 'config_pack',
      entityId: id,
      description: `Version promoted from ${previousVersion} to ${newVersion}`,
      context: { previousVersion, newVersion },
    });

    this.logger.log(
      `Config pack '${pack.code}' promoted: v${previousVersion} → v${newVersion}`,
    );

    return updated;
  }

  async update(id: string, updates: Partial<ConfigPack>): Promise<ConfigPack> {
    const pack = await this.findById(id);
    Object.assign(pack, updates);
    const saved = await this.configPackRepo.save(pack);
    forgetVerticalPackSummaries(); // ADR 0037 D3 guard cache
    return saved;
  }

  async deactivate(id: string): Promise<ConfigPack> {
    const pack = await this.findById(id);
    pack.isActive = false;
    const saved = await this.configPackRepo.save(pack);
    forgetVerticalPackSummaries(); // ADR 0037 D3 guard cache
    return saved;
  }

  async delete(id: string): Promise<void> {
    const pack = await this.findById(id);

    // Check if any tenants have this pinned
    const pins = await this.pinRepo.count({
      where: { configPackId: id },
    });

    if (pins > 0) {
      throw new ConflictException(
        `Cannot delete config pack with ${pins} active tenant pins. Unpin all tenants first.`,
      );
    }

    await this.configPackRepo.remove(pack);
    forgetVerticalPackSummaries(); // ADR 0037 D3 guard cache
    this.logger.log(`Config pack deleted: ${pack.code}`);
  }

  // ========== TENANT PINNING ==========

  /**
   * Pin a pack to a firm (ADR 0037). Its country is the single record of the
   * firm's country.
   *
   * - `pinnedBy` is the acting user from the token (`actorId`). A body
   *   `pinnedBy` is accepted for compatibility and ignored: it was whatever
   *   the caller typed.
   * - One pin per vertical: a pin to a different pack of the same vertical
   *   is 409 `MER-RES-0002`. Changing a firm's country is unpin, then pin.
   * - `pinnedVersion` is a label (ADR 0037 D4): the pack row is upgraded in
   *   place by the loader and the firm is served the current version.
   * - `country:XX` in a stored module list is re-derived from the pin, in
   *   the same transaction as the pin.
   *
   * Tenant scope: every read and write names `tenantId`. The controller runs
   * this on the caller's own binding, or for another tenant inside
   * `runAsGod` (platform_admin), which writes the CRITICAL row first.
   */
  async pinToTenant(
    tenantId: string,
    dto: PinConfigPackDto,
    actorId?: string,
  ): Promise<TenantConfigPin> {
    const pack = await this.findById(dto.configPackId);
    const pinnedBy = (actorId ?? null) as string;

    const saved = await this.pinRepo.manager.transaction(async (manager) => {
      // Lock the firm's row first (SELECT ... FOR UPDATE). Two pins of
      // different packs for one firm at the same moment would otherwise both
      // read "no pin" and both insert: the unique index is per (tenant, pack),
      // not per vertical. The second now waits for the first to commit, then
      // reads its pin and is refused below (Owen's gate, 2026-12-17).
      const tenant = await manager
        .createQueryBuilder(Tenant, 't')
        .setLock('pessimistic_write')
        .where('t.id = :tenantId', { tenantId })
        .getOne();
      // A pack serves one vertical; pinning it to a firm of another would serve
      // that firm a vocabulary it is not (Anton, 2026-12-17). Before any write.
      if (tenant && tenant.vertical && pack.vertical !== tenant.vertical) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_CONSTRAINT,
          message:
            `Pack ${pack.code} is for the ${pack.vertical} vertical; this firm is ` +
            `${tenant.vertical}. Pin a pack of the firm's own vertical.`,
          details: { tenantId, configPackId: pack.id, packVertical: pack.vertical, tenantVertical: tenant.vertical },
        });
      }
      const pins = manager.getRepository(TenantConfigPin);
      const current = await pins.find({
        where: { tenantId },
        relations: ['configPack'],
      });
      const conflicting = current.filter(
        (p) =>
          p.configPackId !== pack.id && p.configPack?.vertical === pack.vertical,
      );
      if (conflicting.length) {
        throw new ConflictException({
          code: MeruErrorCode.RESOURCE_ALREADY_EXISTS,
          message:
            `This firm is already pinned to ${conflicting.map((p) => p.configPack.code).join(', ')}. ` +
            'Remove that pin first; a firm has one country pack per vertical.',
          details: {
            tenantId,
            requested: pack.code,
            pinned: conflicting.map((p) => ({
              configPackId: p.configPackId,
              code: p.configPack.code,
            })),
          },
        });
      }

      const existing = current.find((p) => p.configPackId === pack.id);
      const pin = existing
        ? Object.assign(existing, {
            pinnedVersion: dto.pinnedVersion,
            overrides: dto.overrides || existing.overrides,
            pinnedBy,
            pinnedAt: new Date(),
          })
        : pins.create({
            tenantId,
            configPackId: pack.id,
            pinnedVersion: dto.pinnedVersion,
            pinnedBy,
            overrides: dto.overrides || {},
          });
      if (existing) delete (pin as Partial<TenantConfigPin>).configPack;
      const saved = await pins.save(pin);

      const country = (pack.schema as { country?: unknown } | null)?.country;
      if (typeof country === 'string' && country) {
        const modules = (tenant?.settings as { modules?: unknown } | null)?.modules;
        if (tenant && Array.isArray(modules)) {
          tenant.settings = {
            ...(tenant.settings ?? {}),
            modules: withDerivedCountry(modules as string[], country),
          } as never;
          await manager.save(Tenant, tenant);
        }
      }

      // Inside the transaction: if the row cannot be written the pin rolls
      // back. Own tenant and God View alike; the God View CRITICAL row says
      // who crossed the boundary, this one says what was pinned.
      await this.auditPin(tenantId, actorId, 'config_pack.pinned', pack, {
        pinnedVersion: dto.pinnedVersion,
        country: typeof country === 'string' && country ? country : null,
        replaced: !!existing,
      });

      this.logger.log(
        `Config pack ${pack.code} pinned to tenant ${tenantId} (label v${dto.pinnedVersion})`,
      );
      return saved;
    });
    // The guard's cached state for this firm, in this process (ADR 0037 D3).
    forgetFirmCountryPack(tenantId);
    return saved;
  }

  /**
   * Tenant scope: `{ tenantId, configPackId }` on the pin; the pack row is
   * platform data (no tenant). Own binding, or `runAsGod` from the controller.
   */
  async unpinFromTenant(
    tenantId: string,
    configPackId: string,
    actorId?: string,
  ): Promise<void> {
    const pin = await this.pinRepo.findOne({
      where: { tenantId, configPackId },
    });

    if (!pin) {
      throw new NotFoundException('Config pack is not pinned to this tenant');
    }
    const pack = isUUID(configPackId)
      ? await this.configPackRepo.findOne({ where: { id: configPackId } })
      : null;

    // Before the removal: an unpin that cannot be recorded does not happen.
    await this.auditPin(tenantId, actorId, 'config_pack.unpinned', pack, {
      configPackId,
      pinnedVersion: pin.pinnedVersion ?? null,
    });
    await this.pinRepo.remove(pin);
    // The guard's cached "pinned" for this firm ends now in this process; in
    // another process within FIRM_STATE_TTL_MS (ADR 0037 D3).
    forgetFirmCountryPack(tenantId);
    this.logger.log(`Config pack unpinned from tenant ${tenantId}`);
  }

  /** One audit row per pin change, naming the pack; 503 if it cannot be written. */
  private async auditPin(
    tenantId: string,
    actorId: string | undefined,
    event: 'config_pack.pinned' | 'config_pack.unpinned',
    pack: ConfigPack | null,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const code = pack?.code ?? null;
    try {
      await this.auditService.logEvent({
        tenantId,
        userId: actorId ?? 'system',
        action: event === 'config_pack.pinned' ? AuditAction.UPDATE : AuditAction.DELETE,
        severity: AuditSeverity.WARNING,
        entityType: 'tenant_config_pin',
        entityId: tenantId,
        description:
          event === 'config_pack.pinned'
            ? `Config pack ${code} pinned to this firm`
            : `Config pack ${code ?? extra.configPackId} unpinned from this firm`,
        context: {
          event,
          configPackId: pack?.id ?? extra.configPackId ?? null,
          configPackCode: code,
          vertical: pack?.vertical ?? null,
          ...extra,
        },
      });
    } catch (err) {
      this.logger.error(
        `Pin audit for tenant ${tenantId} could not be written; refused: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      throw new ServiceUnavailableException(
        'Audit log unavailable — the country pack was not changed. Try again shortly.',
      );
    }
  }

  async getTenantPins(tenantId: string): Promise<TenantConfigPin[]> {
    return this.pinRepo.find({
      where: { tenantId },
      relations: ['configPack'],
      order: { pinnedAt: 'DESC' },
    });
  }

  async getTenantEffectiveConfig(
    tenantId: string,
    configPackCode: string,
  ): Promise<ConfigPack & { overrides: Record<string, any> }> {
    const pack = await this.findByCode(configPackCode);

    const pin = await this.pinRepo.findOne({
      where: { tenantId, configPackId: pack.id },
    });

    if (!pin) {
      throw new NotFoundException(
        `Config pack '${configPackCode}' is not pinned to this tenant`,
      );
    }

    // Resolve the pinned version
    const pinnedPack = await this.configPackRepo.findOne({
      where: { id: pin.configPackId },
    });

    if (!pinnedPack) {
      return { ...pack, overrides: pin.overrides || {} };
    }

    return {
      ...pinnedPack,
      ...pin.overrides, // Tenant overrides take precedence
      overrides: pin.overrides || {},
    };
  }

  // ========== PROMOTE ACROSS ENVIRONMENTS ==========

  async promoteToAllTenants(
    configPackId: string,
    newVersion: string,
    promotedBy: string,
  ): Promise<{ updated: number; version: string }> {
    const pack = await this.findById(configPackId);

    // Update all pinned tenants to new version
    const pins = await this.pinRepo.find({
      where: { configPackId },
    });

    let updated = 0;
    for (const pin of pins) {
      pin.pinnedVersion = newVersion;
      pin.pinnedBy = promotedBy;
      pin.pinnedAt = new Date();
      await this.pinRepo.save(pin);
      updated++;
    }

    // Also promote the pack itself
    pack.version = newVersion;
    await this.configPackRepo.save(pack);

    this.logger.log(
      `Config pack '${pack.code}' promoted to v${newVersion} for ${updated} tenants`,
    );

    return { updated, version: newVersion };
  }
}
