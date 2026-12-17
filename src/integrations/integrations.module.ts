import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntegrationAdapter } from './entities/integration-adapter.entity';
import { IamModule } from '../iam/iam.module';
import { AuHomeAffairsAdapter } from './adapters/au-home-affairs.adapter';
import { UaeCentralBankAdapter } from './adapters/uae-central-bank.adapter';
import { SaSamaAdapter } from './adapters/sa-sama.adapter';
import { QaCentralBankAdapter } from './adapters/qa-central-bank.adapter';
import { BhCentralBankAdapter } from './adapters/bh-central-bank.adapter';
import { CaIrccAdapter } from './adapters/ca-ircc.adapter';
import { UkHomeOfficeAdapter } from './adapters/uk-home-office.adapter';
import { NzImmigrationAdapter } from './adapters/nz-immigration.adapter';
import { IntegrationsController } from './integrations.controller';
import { AisIngestController } from './ais-ingest.controller';
import { IntegrationsService } from './integrations.service';
import { VesselService } from './services/vessel.service';
import { TradeService } from './services/trade.service';
import { ImportService } from './services/import.service';
import { SearchModule } from '../search/search.module';
import { AisIngestService } from './services/ais-ingest.service';
import { VesselPosition } from './entities/vessel-position.entity';
import { TenantConnector } from './entities/tenant-connector.entity';
import { ConnectorsController } from './connectors.controller';
import { ConnectorsService } from './services/connectors.service';
import { AdapterAccessService } from './services/adapter-access.service';
import { UniversalEntity } from '../crm/entities/universal-entity.entity';
import { VerticalPackModule } from '../tenant/vertical-pack.module';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';

// INT module per CLAUDE.md §2 row 14.
// Government API adapters — each adapter implements GovernmentAdapter interface.
// Vertical packs reference adapters by ID (e.g. "au-home-affairs", "uae-central-bank")
// in their JSON workflow steps, never by class name.
//
// Adding a new adapter: create adapters/<country>-<regulator>.adapter.ts,
// register as a provider here, export from IntegrationsService.
@Module({
  imports: [
    // Layer 4: the vertical's `importMappings[]`.
    VerticalPackModule,
    // UniversalEntity directly rather than via CrmModule: vessel watchlists and
    // trade instruments are entity rows, but they do not want CRM's
    // create-time vertical-field validation, so they use the repository, not
    // CrmService.
    TypeOrmModule.forFeature([
      IntegrationAdapter,
      UniversalEntity,
      VesselPosition,
      TenantConnector,
    ]),
    IamModule,
    // ImportService indexes imported records through SearchService, the same
    // call CRM create and convert make. SearchModule imports only TypeORM,
    // CoreModule and the ES core module, so this adds no cycle.
    SearchModule,
    // VesselTrackingEngine and ScreeningEngine (CLAUDE.md §3.2, §3.4).
    // forwardRef on BOTH sides: AiModule now imports this module back, because
    // per-tenant AI provider credentials live in the connector registry. A Nest
    // cycle guarded on only one side still resolves to an undefined provider at
    // runtime rather than failing the build.
    forwardRef(() => AiModule),
    // AdapterAccessService audits every regulator call (Anton, 2026-12-17).
    // AuditModule imports only TypeORM and VerticalPackModule: no cycle.
    AuditModule,
  ],
  controllers: [
    IntegrationsController,
    AisIngestController,
    ConnectorsController,
  ],
  providers: [
    ImportService,
    IntegrationsService,
    VesselService,
    TradeService,
    AisIngestService,
    ConnectorsService,
    AdapterAccessService,
    AuHomeAffairsAdapter,
    UaeCentralBankAdapter,
    SaSamaAdapter,
    QaCentralBankAdapter,
    BhCentralBankAdapter,
    CaIrccAdapter,
    UkHomeOfficeAdapter,
    NzImmigrationAdapter,
  ],
  exports: [
    IntegrationsService,
    // Consumed by OperatorModule so the God UI can read another tenant's
    // connector state; the tenant-scoped controller stays the only writer.
    ConnectorsService,
    AuHomeAffairsAdapter,
    UaeCentralBankAdapter,
    SaSamaAdapter,
    QaCentralBankAdapter,
    BhCentralBankAdapter,
    CaIrccAdapter,
    UkHomeOfficeAdapter,
    NzImmigrationAdapter,
  ],
})
export class IntegrationsModule {}
