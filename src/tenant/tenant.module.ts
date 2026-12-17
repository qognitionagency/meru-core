import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TenantSetting } from './entities/tenant-setting.entity';
import { ConfigPack } from './entities/config-pack.entity';
import { FeatureFlag } from './entities/feature-flag.entity';
import { TenantConfigPin } from '../iam/entities/tenant-config-pin.entity';
import { TenantSettingsService } from './tenant-settings.service';
import { ConfigPackService } from './services/config-pack.service';
import { ConfigPackLoaderService } from './services/config-pack-loader.service';
import { TenantController } from './tenant.controller';
import { ConfigPackController } from './controllers/config-pack.controller';
import { FeatureFlagController } from './controllers/feature-flag.controller';
import { FeatureFlagService } from './services/feature-flag.service';
import { BrandingController } from './controllers/branding.controller';
import { BrandingService } from './services/branding.service';
import { Tenant } from '../iam/entities/tenant.entity';
import { CoreModule } from '../core/core.module';
import { BillingModule } from '../billing/billing.module';
import { AuditModule } from '../audit/audit.module';
import { IamModule } from '../iam/iam.module';
import { VerticalPackModule } from './vertical-pack.module';
import { PackUiService } from './services/pack-ui.service';
import { TenantProfile } from './entities/tenant-profile.entity';
import { TenantOnboarding } from './entities/tenant-onboarding.entity';
import { TenantProfileService } from './services/tenant-profile.service';
import { TenantProfileController } from './controllers/tenant-profile.controller';
import { OnboardingController } from './controllers/onboarding.controller';
import { OnboardingService } from './onboarding/onboarding.service';
import { ONBOARDING_STEP_READERS } from './onboarding/onboarding-policy';
import { ONBOARDING_STEP_READER_CLASSES } from './onboarding/onboarding-step-readers';

// TCM (Tenant Config Management) — CLAUDE.md §2 row 2.
// Owns: tenant settings, config packs (vertical/country JSON), feature flags,
// and pin records that bind a tenant to a specific pack version.
// App-boot configuration (env vars, DB connection, AWS secrets) lives in src/config/.
@Module({
  imports: [
    TypeOrmModule.forFeature([
      TenantSetting,
      ConfigPack,
      FeatureFlag,
      TenantConfigPin,
      Tenant,
      // ADR 0035 (M6): firm profile and setup state.
      TenantProfile,
      TenantOnboarding,
    ]),
    CoreModule,
    BillingModule,
    AuditModule,
    VerticalPackModule,
    // The mirror of IamModule's own `forwardRef(() => TenantModule)`. Nav
    // filtering needs the entitlement list, and that computation
    // (`settings.modules ?? plan defaults`) belongs to IAM — a second copy
    // here would diverge the first time a plan gains a module.
    forwardRef(() => IamModule),
  ],
  controllers: [
    TenantController,
    ConfigPackController,
    FeatureFlagController,
    BrandingController,
    TenantProfileController,
    OnboardingController,
  ],
  providers: [
    TenantSettingsService,
    ConfigPackService,
    ConfigPackLoaderService,
    FeatureFlagService,
    BrandingService,
    PackUiService,
    // ADR 0035 D3/D4: the firm setup wizard. One reader per step key, handed
    // to OnboardingService as a list.
    TenantProfileService,
    ...ONBOARDING_STEP_READER_CLASSES,
    {
      provide: ONBOARDING_STEP_READERS,
      useFactory: (...readers: unknown[]) => readers,
      inject: ONBOARDING_STEP_READER_CLASSES,
    },
    OnboardingService,
  ],
  exports: [
    TenantSettingsService,
    ConfigPackService,
    // Exported so `POST /jobs/packs/reload` can run the same load pass as boot
    // and report what it did — see the loader's note on silent failure modes.
    ConfigPackLoaderService,
    FeatureFlagService,
    BrandingService,
    // Exported for BI, which resolves the same dashboard definitions and then
    // computes their numbers.
    PackUiService,
  ],
})
export class TenantModule {}
