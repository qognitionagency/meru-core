import { InitialSchema1738470000000 } from '../migrations/1738470000000-InitialSchema';
import { AddSearchAndAiTables1738479999998 } from '../migrations/1738479999998-AddSearchAndAiTables';
import { FixVerticalsAndColumns1738479999999 } from '../migrations/1738479999999-FixVerticalsAndColumns';
import { AddDocumentHubTables1743859200000 } from '../migrations/1743859200000-AddDocumentHubTables';
import { AddRowLevelSecurity1743860000000 } from '../migrations/1743860000000-AddRowLevelSecurity';
import { AddVerticalAndEnvironmentRLS1743870000000 } from '../migrations/1743870000000-AddVerticalAndEnvironmentRLS';
import { AddWorkflowFormsTasksModules1743900000000 } from '../migrations/1743900000000-AddWorkflowFormsTasksModules';
import { AddBillingAnalyticsAuditModules1743910000000 } from '../migrations/1743910000000-AddBillingAnalyticsAuditModules';
import { AddStorageQueueElasticsearch1743930000000 } from '../migrations/1743930000000-AddStorageQueueElasticsearch';
import { AlignAllTablesToSchema1744000000000 } from '../migrations/1744000000000-AlignAllTablesToSchema';
import { AddRlsAndTriggers1744010000000 } from '../migrations/1744010000000-AddRlsAndTriggers';
import { AddTenantRowLevelSecurity1753500000000 } from '../migrations/1753500000000-AddTenantRowLevelSecurity';
import { FixAuditLogNullableState1753600000000 } from '../migrations/1753600000000-FixAuditLogNullableState';
import { AddEntityLifecycleColumns1753700000000 } from '../migrations/1753700000000-AddEntityLifecycleColumns';
import { AddSessionClient1753800000000 } from '../migrations/1753800000000-AddSessionClient';
import { AddAgentRuns1753900000000 } from '../migrations/1753900000000-AddAgentRuns';
import { AddTradeInstrumentType1754000000000 } from '../migrations/1754000000000-AddTradeInstrumentType';
import { AddAuthTokens1754100000000 } from '../migrations/1754100000000-AddAuthTokens';
import { AddVesselPositions1754200000000 } from '../migrations/1754200000000-AddVesselPositions';
import { AddLeadEntityType1754600000000 } from '../migrations/1754600000000-AddLeadEntityType';
import { AddTenantConnectors1754700000000 } from '../migrations/1754700000000-AddTenantConnectors';
import { AddGovxEntityTypes1754800000000 } from '../migrations/1754800000000-AddGovxEntityTypes';
import { AddWatchlistEntries1754900000000 } from '../migrations/1754900000000-AddWatchlistEntries';
import { AddPayments1755000000000 } from '../migrations/1755000000000-AddPayments';
import { AddJobRuns1755100000000 } from '../migrations/1755100000000-AddJobRuns';
import { AddAuditWormEnforcement1755200000000 } from '../migrations/1755200000000-AddAuditWormEnforcement';
import { AddScreeningResults1755300000000 } from '../migrations/1755300000000-AddScreeningResults';
import { AddAlertFirings1755400000000 } from '../migrations/1755400000000-AddAlertFirings';
import { AddSequenceEnrolments1755500000000 } from '../migrations/1755500000000-AddSequenceEnrolments';
import { AddPaymentFeeProvenance1755600000000 } from '../migrations/1755600000000-AddPaymentFeeProvenance';
import { AddEntityRelations1755700000000 } from '../migrations/1755700000000-AddEntityRelations';
import { AddNotificationThreads1755800000000 } from '../migrations/1755800000000-AddNotificationThreads';
import { AddPaymentDirection1755900000000 } from '../migrations/1755900000000-AddPaymentDirection';
import { AddWhatsappChannel1756000000000 } from '../migrations/1756000000000-AddWhatsappChannel';
import { AddDocumentVersionStorageProvider1756100000000 } from '../migrations/1756100000000-AddDocumentVersionStorageProvider';
import { AddSarEntityType1756200000000 } from '../migrations/1756200000000-AddSarEntityType';
import { AddInboundWebhooks1756300000000 } from '../migrations/1756300000000-AddInboundWebhooks';
import { AddSearchableTaskTypes1756400000000 } from '../migrations/1756400000000-AddSearchableTaskTypes';
import { RelaxDocumentCurrentVersionIdNotNull1756410000000 } from '../migrations/1756410000000-RelaxDocumentCurrentVersionIdNotNull';
import { AddSubjectEmailToEntities1756500000000 } from '../migrations/1756500000000-AddSubjectEmailToEntities';
import { BackfillVacStatus1756600000000 } from '../migrations/1756600000000-BackfillVacStatus';
import { AddTenantFeeOverrides1756700000000 } from '../migrations/1756700000000-AddTenantFeeOverrides';
import { AddTenantSignupInvites1756800000000 } from '../migrations/1756800000000-AddTenantSignupInvites';
import { AddRecordNumbering1756900000000 } from '../migrations/1756900000000-AddRecordNumbering';
import { BackfillRecordNumbers1756910000000 } from '../migrations/1756910000000-BackfillRecordNumbers';
import { AddLeadIntake1757000000000 } from '../migrations/1757000000000-AddLeadIntake';
import { AddUserPractitionerCredential1756920000000 } from '../migrations/1756920000000-AddUserPractitionerCredential';
import { AddIamAuditActions1757100000000 } from '../migrations/1757100000000-AddIamAuditActions';
import { AddJobRunScope1757200000000 } from '../migrations/1757200000000-AddJobRunScope';
import { AddDocumentReviewStatus1757300000000 } from '../migrations/1757300000000-AddDocumentReviewStatus';
import { NullDocumentVersionEncryptionKeys1757400000000 } from '../migrations/1757400000000-NullDocumentVersionEncryptionKeys';
import { AddAuthAttempts1757500000000 } from '../migrations/1757500000000-AddAuthAttempts';
import { AddTenantConfigPinUnique1757600000000 } from '../migrations/1757600000000-AddTenantConfigPinUnique';
import { ExpandLeadIntakeReferredBy1757700000000 } from '../migrations/1757700000000-ExpandLeadIntakeReferredBy';
import { AddFirmSetup1757800000000 } from '../migrations/1757800000000-AddFirmSetup';
import { AddSignupInvitePins1757900000000 } from '../migrations/1757900000000-AddSignupInvitePins';

/**
 * Every migration, bundled. The Vercel serverless bundle cannot glob the
 * filesystem the way the local CLI does, and the vertical databases (govx /
 * immistack) are migrated from a deployed endpoint (jobs/migrate) precisely
 * because deploy infrastructure has the fast disks. One list, in timestamp
 * order — TypeORM re-sorts by timestamp anyway.
 */
export const ALL_MIGRATIONS = [
  InitialSchema1738470000000,
  AddSearchAndAiTables1738479999998,
  FixVerticalsAndColumns1738479999999,
  AddDocumentHubTables1743859200000,
  AddRowLevelSecurity1743860000000,
  AddVerticalAndEnvironmentRLS1743870000000,
  AddWorkflowFormsTasksModules1743900000000,
  AddBillingAnalyticsAuditModules1743910000000,
  AddStorageQueueElasticsearch1743930000000,
  AlignAllTablesToSchema1744000000000,
  AddRlsAndTriggers1744010000000,
  AddTenantRowLevelSecurity1753500000000,
  FixAuditLogNullableState1753600000000,
  AddEntityLifecycleColumns1753700000000,
  AddSessionClient1753800000000,
  AddAgentRuns1753900000000,
  AddTradeInstrumentType1754000000000,
  AddAuthTokens1754100000000,
  AddVesselPositions1754200000000,
  AddLeadEntityType1754600000000,
  AddTenantConnectors1754700000000,
  AddGovxEntityTypes1754800000000,
  AddWatchlistEntries1754900000000,
  AddPayments1755000000000,
  AddJobRuns1755100000000,
  AddAuditWormEnforcement1755200000000,
  AddScreeningResults1755300000000,
  AddAlertFirings1755400000000,
  AddSequenceEnrolments1755500000000,
  AddPaymentFeeProvenance1755600000000,
  AddEntityRelations1755700000000,
  // The three below were on disk but missing from this list, so the deployed
  // `/jobs/migrate/:target` route — which uses this array, unlike the CLI's
  // glob — would have skipped them. A migration that is not in this list does
  // not exist as far as production is concerned; add every new one here.
  AddNotificationThreads1755800000000,
  AddPaymentDirection1755900000000,
  AddWhatsappChannel1756000000000,
  AddDocumentVersionStorageProvider1756100000000,
  AddSarEntityType1756200000000,
  // Found missing from this list while adding AddSearchableTaskTypes below —
  // same trap the comment above already describes. On disk since 2026-08-22
  // (AGENTS.md §3.0b, inbound webhooks) but never registered here, so
  // `/jobs/migrate/:target` against a fresh database would never have created
  // `webhook_endpoints` / `webhook_deliveries`.
  AddInboundWebhooks1756300000000,
  AddSearchableTaskTypes1756400000000,
  RelaxDocumentCurrentVersionIdNotNull1756410000000,
  AddSubjectEmailToEntities1756500000000,
  BackfillVacStatus1756600000000,
  AddTenantFeeOverrides1756700000000,
  // DEF-1 — POST /tenants/signup gate. Registered in the same commit as the
  // migration itself, unlike the four prior recurrences of "migration on
  // disk, missing here" this file's own comments record.
  AddTenantSignupInvites1756800000000,
  // ADR 0010 — client/case numbering. Schema first, then the backfill: the
  // backfill writes into a column the previous entry creates, so the order in
  // this list is load-bearing and not merely tidy.
  AddRecordNumbering1756900000000,
  BackfillRecordNumbers1756910000000,
  // FR-1.2 — the practitioner credential the onboarding wizard has been
  // collecting with nowhere to store it.
  AddUserPractitionerCredential1756920000000,
  // FR-3.3 — the website capture key and its submission log. Registered in
  // the same commit as the migration file, per the comment at the top of this
  // array: "migration on disk, missing from ALL_MIGRATIONS" has been a real
  // production bug four times in this repo.
  AddLeadIntake1757000000000,
  // IAM audit coverage: invite issue/resend, password-reset request, token
  // redemption, session revocation, role change, status change. Registered
  // in the same commit as the migration file — see the comment at the top of
  // this array.
  AddIamAuditActions1757100000000,
  // ADR 0018 — scope evidence on job_runs, so a sweep blocked by an unbound
  // TenantContext stops reading as "ok" with zero rows scanned. Registered in
  // the same commit as the migration file, per this array's own standing
  // instruction. 1757200000000, not the ADR's originally-cited
  // 1757100000000 — that slot was already taken by AddIamAuditActions above
  // by the time this landed.
  AddJobRunScope1757200000000,
  // ADR 0025 — the document review sub-state machine (E19). Registered in
  // the same commit as the migration file, per this array's own standing
  // instruction.
  AddDocumentReviewStatus1757300000000,
  // Anton's sign-off, HIGH — erase the platform document key that was stored
  // in clear on every encrypted version. One-way: down() restores nothing.
  // Registered in the same change as the migration file, per this array's
  // standing instruction.
  NullDocumentVersionEncryptionKeys1757400000000,
  // Owen's gate — sign-in attempt counting moved out of the audit hash chain
  // so an unauthenticated burst cannot queue on the tenant's chain lock.
  // Registered in the same change as the migration file, per this array's
  // standing instruction. NOT YET APPLIED anywhere.
  AddAuthAttempts1757500000000,
  // ADR 0037 M-0037a: one pin row per (tenant, pack). Index only; the entity
  // carries the same index for the empty-database bootstrap. Registered in the
  // same change as the migration file. NOT YET APPLIED anywhere.
  AddTenantConfigPinUnique1757600000000,
  ExpandLeadIntakeReferredBy1757700000000,
  // ADR 0035 M6: the firm setup wizard's four tables, decoupled from ADR 0028.
  // Registered in the same change as the migration file and ALL_ENTITIES.
  // NOT YET APPLIED anywhere.
  AddFirmSetup1757800000000,
  // ADR 0037 D1 (2026-12-18): invite pins `allowedCountry` and `firmName`.
  // Additive; the entity carries both, so the empty-database bootstrap gets
  // them from synchronize(). NOT YET APPLIED anywhere.
  AddSignupInvitePins1757900000000,
];
