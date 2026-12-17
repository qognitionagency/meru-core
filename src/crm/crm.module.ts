import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CrmController } from './crm.controller';
import { CrmService } from './crm.service';
import { UniversalEntity } from './entities/universal-entity.entity';
import { EntityRelation } from './entities/entity-relation.entity';
import { EntityRelationService } from './entity-relation.service';
import { CommentService } from './comment.service';
import { TenantModule } from '../tenant/tenant.module';
import { VerticalPackModule } from '../tenant/vertical-pack.module';
import { CoreModule } from '../core/core.module';
import { SearchModule } from '../search/search.module';
import { DocumentsModule } from '../documents/documents.module';
import { AuditModule } from '../audit/audit.module';
import { BillingModule } from '../billing/billing.module';
import { AcceptanceService } from './acceptance.service';
import { PackRuleModule } from '../rules/pack-rule.module';
import { RuleEvaluatorModule } from '../rules/rule-evaluator.module';
import { CrmAccessService } from './crm-access.service';
import { LeadIntakeKey } from './intake/entities/lead-intake-key.entity';
import { LeadIntakeSubmission } from './intake/entities/lead-intake-submission.entity';
import { LeadIntakeService } from './intake/lead-intake.service';
import {
  LeadIntakeAdminController,
  LeadIntakeReceiverController,
} from './intake/lead-intake.controller';
import { ProfileSectionService } from './profile/profile-section.service';
import { CaseAgingService } from './aging/case-aging.service';
import { Notification } from '../notifications/entities/notification.entity';
import { Document } from '../documents/entities/document.entity';
import { User } from '../iam/entities/user.entity';
import { TasksModule } from '../tasks/tasks.module';
import { VacService } from './vac.service';

// CRM module per CLAUDE.md §2 row 3: polymorphic UniversalEntity.
// All types (person, organization, case, note, tag, asset) live in one table.
// Type-specific fields go in verticalAttributes jsonb.
@Module({
  imports: [
    TypeOrmModule.forFeature([
      UniversalEntity,
      EntityRelation,
      // FR-3.3 website capture. Registered here rather than in a module of
      // their own: a captured lead IS a `universal_entities` row, and
      // `LeadIntakeService` creates it through `CrmService` so it inherits the
      // record-numbering, required-field and search-indexing behaviour every
      // other producer gets.
      LeadIntakeKey,
      LeadIntakeSubmission,
      // FR-5.10 reads delivered messages to answer "days since last client
      // contact". Read-only, and only ever through `CaseAgingService`.
      Notification,
      // ADR 0026 D1a/D2 — `VacService` validates a client- or staff-supplied
      // `evidenceDocumentId` directly against this table before writing it
      // into `vacEvidenceSubmission`/`vacVerification`.
      Document,
      // ADR 0026 D1a — the oldest-active-`firm_admin` fallback when a
      // self-reported case has no assignee.
      User,
    ]),
    TenantModule,
    // `EntityRelationService` reads the pack's `relationships[]`. TenantModule
    // does not export `VerticalPackService`, so without this the app does not
    // boot at all — Nest reports an unresolvable dependency and exits.
    VerticalPackModule,
    CoreModule,
    SearchModule,
    DocumentsModule,
    AuditModule,
    // ADR 0030 — PaymentGateService, for the PATCH stage write.
    // BillingModule imports nothing from CRM, so this closes no cycle.
    BillingModule,
    // `GET /crm/entities/:id/rules` — the pack's `rules[]`, evaluated.
    // PackRuleModule, NOT RulesModule: the latter closes an import cycle
    // through Tasks → Documents → Crm. See its header.
    PackRuleModule,
    // `assertNoLockedFieldChanged` evaluates a pack field's `lockedWhen`.
    // Same module PackRuleService uses; importing it here rather than
    // reaching through PackRuleModule keeps the dependency explicit.
    RuleEvaluatorModule,
    // ADR 0026 D1a — `VacService.openSelfReportTask` calls
    // `TaskService.createTask`, the same method every other task-creating
    // call site uses. `forwardRef`'d because `AiModule` already forwardRefs
    // both `CrmModule` and `TasksModule` (ai.module.ts:39,41), so this edge
    // closes a cycle that already has a `forwardRef` break on its other legs.
    forwardRef(() => TasksModule),
  ],
  controllers: [
    CrmController,
    // Public — see the controller's own header for why it is separate.
    LeadIntakeReceiverController,
    LeadIntakeAdminController,
  ],
  providers: [
    CrmService,
    EntityRelationService,
    CommentService,
    AcceptanceService,
    // Who may see/change which record — see its own header for the model.
    // Not exported: nothing outside CRM currently reaches getEntity/
    // updateEntity/convertEntity/deleteEntity (grep confirmed before adding
    // it here), so widen `exports` only when a caller actually needs it.
    CrmAccessService,
    LeadIntakeService,
    // FR-4.1–4.5 — reports a record against the fields its pack declares, so
    // "not asked" is never rendered as "none".
    ProfileSectionService,
    // FR-5.10 — days in stage, days since last client contact.
    CaseAgingService,
    // ADR 0026 — the three dedicated VAC write routes + card authority + PAN
    // guard on this ADR's own two free-text fields.
    VacService,
  ],
  exports: [CrmService, EntityRelationService, CommentService],
})
export class CrmModule {}
