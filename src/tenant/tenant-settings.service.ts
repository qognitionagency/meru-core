import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  TenantSetting,
  VerticalConfig,
} from './entities/tenant-setting.entity';

@Injectable()
export class TenantSettingsService {
  constructor(
    @InjectRepository(TenantSetting)
    private settingsRepo: Repository<TenantSetting>,
  ) {}

  /**
   * The tenant's own stored config, or `null` when it has none.
   *
   * Tenant scope: looked up by the caller's own `tenantId` (never a request
   * body value), under RLS on `tenant_settings`.
   *
   * There used to be a hardcoded "Fintech" fallback here with a required
   * `taxId`. No vertical Meru serves is "fintech", and `CrmService.createEntity`
   * enforces `fields[].required` on every subject record, so every tenant
   * without a row (any tenant seeded outside provisioning) refused a client:
   * "Missing required vertical attribute: Tax ID (taxId)". A tenant with no
   * row has configured no extra required fields; that is `null`, not another
   * vertical's list.
   */
  async getSettings(tenantId: string): Promise<VerticalConfig | null> {
    const setting = await this.settingsRepo.findOne({ where: { tenantId } });
    return setting ? setting.config : null;
  }

  async updateSettings(tenantId: string, config: VerticalConfig) {
    let setting = await this.settingsRepo.findOne({ where: { tenantId } });
    if (!setting) {
      setting = this.settingsRepo.create({ tenantId, config });
    } else {
      setting.config = config;
    }
    return this.settingsRepo.save(setting);
  }
}
