import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0035 §6 row 1, M6: the firm setup wizard's four tables.
 *
 * Expand-only: four new tables and two backfills into them. No existing
 * column is renamed, dropped or written; `tenants.settings` is read, never
 * updated, so the legacy `settings.branding.onboardingComplete` flag and
 * `settings.branding.timezone` keep meaning what they meant to running code
 * (and to GovernanceX, which reads the branding flag).
 *
 * Decoupled from ADR 0028 (A1): no tenant kind, no partner id, no brand
 * table, no partner role.
 *
 * 1. `tenant_profiles` (D4), one row per firm.
 * 2. `tenant_onboarding` (D3), one row per firm: what data cannot show.
 * 3. `tenant_bank_accounts` (D8), insert-only per version, with partial
 *    unique indexes (one active and one pending per purpose) and a trigger
 *    refusing UPDATE of the identifying and encrypted columns.
 * 4. `import_runs` (D10).
 *
 * Backfills, both `ON CONFLICT DO NOTHING` so a replay is harmless:
 * - every firm whose legacy flag is true (D3, §8 row 21) gets
 *   `completedViaLegacyFlag = true` with `completedAt` and `completedBy`
 *   NULL: complete, date and person not recorded. The old wizard recorded
 *   neither, and the migration time would be an invented date (Owen
 *   2026-12-18). No live firm is sent back into the wizard.
 * - `tenant_profiles.timezone` from `settings.branding.timezone` (§6 row 1).
 * Both run BEFORE row-level security is switched on, so they do not depend
 * on the migrating role bypassing it.
 *
 * Tenancy (D13): every table ENABLE + FORCE row-level security with the
 * standard `tenant_isolation` policy, USING and WITH CHECK on `"tenantId"`
 * (same predicate as 1757000000000-AddLeadIntake). Grants: `meru_app` only,
 * SELECT, INSERT, UPDATE. The schema's default privileges also hand
 * `meru_app` DELETE on a new table (1753500000000); it is revoked here, so a
 * skip, a bank account or an import run is never deleted by the app.
 *
 * Idempotent (IF NOT EXISTS, DROP ... IF EXISTS, CREATE OR REPLACE), because
 * `MigrateService` replays it on an empty database: `synchronize()` builds
 * the tables but not the trigger, the policies or the grants.
 */
export class AddFirmSetup1757800000000 implements MigrationInterface {
  name = 'AddFirmSetup1757800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "tenant_profiles" (
        "tenantId"      uuid PRIMARY KEY,
        "legalName"     character varying(200),
        "tradingName"   character varying(200),
        "registrations" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "address"       jsonb,
        "contactEmail"  character varying(320),
        "contactPhone"  character varying(32),
        "website"       character varying(500),
        "timezone"      character varying(64),
        "gstRegistered" boolean,
        "version"       integer NOT NULL DEFAULT 1,
        "updatedAt"     TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedBy"     uuid
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "tenant_onboarding" (
        "tenantId"                uuid PRIMARY KEY,
        "contractVersion"         integer NOT NULL DEFAULT 1,
        "skips"                   jsonb NOT NULL DEFAULT '{}'::jsonb,
        "modulesConfirmedAt"      TIMESTAMPTZ,
        "modulesConfirmedBy"      uuid,
        "hostingAcknowledgements" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "completedAt"             TIMESTAMPTZ,
        "completedBy"             uuid,
        "completedViaLegacyFlag"  boolean NOT NULL DEFAULT false,
        "createdAt"               TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt"               TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "tenant_bank_accounts" (
        "id"                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId"          uuid NOT NULL,
        "purpose"           character varying(32) NOT NULL,
        "label"             character varying(120),
        "accountName"       character varying(200) NOT NULL,
        "bankName"          character varying(200),
        "country"           character varying(2) NOT NULL,
        "currency"          character varying(3) NOT NULL,
        "scheme"            character varying(32) NOT NULL,
        "displayHint"       character varying(64) NOT NULL,
        "detailsCiphertext" text NOT NULL,
        "keyId"             character varying(32) NOT NULL,
        "status"            character varying(16) NOT NULL DEFAULT 'pending',
        "supersedesId"      uuid,
        "effectiveAt"       TIMESTAMPTZ,
        "createdBy"         uuid,
        "createdAt"         TIMESTAMPTZ NOT NULL DEFAULT now(),
        "createdIp"         character varying(64),
        "activatedAt"       TIMESTAMPTZ,
        "cancelledBy"       uuid,
        "cancelledAt"       TIMESTAMPTZ,
        CONSTRAINT "CHK_tenant_bank_accounts_purpose" CHECK ("purpose" IN ('operating', 'client_money')),
        CONSTRAINT "CHK_tenant_bank_accounts_status" CHECK ("status" IN ('pending', 'active', 'superseded', 'deactivated', 'cancelled'))
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_tenant_bank_accounts_active" ON "tenant_bank_accounts" ("tenantId", "purpose") WHERE "status" = 'active'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_tenant_bank_accounts_pending" ON "tenant_bank_accounts" ("tenantId", "purpose") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION app.tenant_bank_accounts_immutable() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."id" IS DISTINCT FROM OLD."id"
          OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
          OR NEW."purpose" IS DISTINCT FROM OLD."purpose"
          OR NEW."scheme" IS DISTINCT FROM OLD."scheme"
          OR NEW."accountName" IS DISTINCT FROM OLD."accountName"
          OR NEW."detailsCiphertext" IS DISTINCT FROM OLD."detailsCiphertext"
          OR NEW."keyId" IS DISTINCT FROM OLD."keyId"
          OR NEW."displayHint" IS DISTINCT FROM OLD."displayHint"
          OR NEW."supersedesId" IS DISTINCT FROM OLD."supersedesId"
          OR NEW."createdBy" IS DISTINCT FROM OLD."createdBy"
          OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
        THEN
          RAISE EXCEPTION 'tenant_bank_accounts: identifying and encrypted columns are insert-only; add a new version'
            USING ERRCODE = 'integrity_constraint_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "trg_tenant_bank_accounts_immutable" ON "tenant_bank_accounts"`,
    );
    await queryRunner.query(
      `CREATE TRIGGER "trg_tenant_bank_accounts_immutable" BEFORE UPDATE ON "tenant_bank_accounts" ` +
        `FOR EACH ROW EXECUTE FUNCTION app.tenant_bank_accounts_immutable()`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "import_runs" (
        "id"                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId"            uuid NOT NULL,
        "mappingKey"          character varying(120) NOT NULL,
        "packCode"            character varying(120),
        "packVersion"         character varying(32),
        "fileSha256"          character varying(64) NOT NULL,
        "fileName"            character varying(255),
        "rowCount"            integer NOT NULL DEFAULT 0,
        "creates"             integer NOT NULL DEFAULT 0,
        "updates"             integer NOT NULL DEFAULT 0,
        "skips"               integer NOT NULL DEFAULT 0,
        "unmappedColumns"     jsonb NOT NULL DEFAULT '[]'::jsonb,
        "missingColumns"      jsonb NOT NULL DEFAULT '[]'::jsonb,
        "errors"              jsonb NOT NULL DEFAULT '[]'::jsonb,
        "status"              character varying(32) NOT NULL DEFAULT 'planned',
        "committedThroughRow" integer NOT NULL DEFAULT 0,
        "created"             integer NOT NULL DEFAULT 0,
        "updated"             integer NOT NULL DEFAULT 0,
        "failed"              integer NOT NULL DEFAULT 0,
        "createdBy"           uuid,
        "createdAt"           TIMESTAMPTZ NOT NULL DEFAULT now(),
        "expiresAt"           TIMESTAMPTZ NOT NULL,
        "committedAt"         TIMESTAMPTZ,
        CONSTRAINT "CHK_import_runs_status" CHECK ("status" IN ('planned', 'committing', 'committed', 'committed_with_errors'))
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_import_runs_tenant_created" ON "import_runs" ("tenantId", "createdAt")`,
    );

    // Backfills (before RLS; reads tenants, writes only the new tables).
    await queryRunner.query(`
      INSERT INTO "tenant_onboarding" ("tenantId", "contractVersion", "completedAt", "completedBy", "completedViaLegacyFlag")
      SELECT t."id", 1, NULL, NULL, true
      FROM "tenants" t
      WHERE (t."settings" -> 'branding' ->> 'onboardingComplete') = 'true'
      ON CONFLICT ("tenantId") DO NOTHING
    `);
    await queryRunner.query(`
      INSERT INTO "tenant_profiles" ("tenantId", "timezone", "version")
      SELECT t."id", left(t."settings" -> 'branding' ->> 'timezone', 64), 1
      FROM "tenants" t
      WHERE coalesce(t."settings" -> 'branding' ->> 'timezone', '') <> ''
      ON CONFLICT ("tenantId") DO NOTHING
    `);

    for (const table of ['tenant_profiles', 'tenant_onboarding', 'tenant_bank_accounts', 'import_runs']) {
      await queryRunner.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
      await queryRunner.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`);
      await queryRunner.query(`DROP POLICY IF EXISTS tenant_isolation ON "${table}"`);
      await queryRunner.query(`
        CREATE POLICY tenant_isolation ON "${table}" FOR ALL TO public
          USING (app.rls_bypassed() OR "tenantId" = app.current_tenant_id()::uuid)
          WITH CHECK (app.rls_bypassed() OR "tenantId" = app.current_tenant_id()::uuid)
      `);
      await queryRunner.query(`REVOKE ALL ON "${table}" FROM meru_app`);
      await queryRunner.query(`GRANT SELECT, INSERT, UPDATE ON "${table}" TO meru_app`);
    }
  }

  /**
   * Drops the four tables, the trigger and its function. **Loses every firm
   * profile, onboarding state (skips, the modules confirmation, completion),
   * bank account and import-run record written since M6.** Records imported
   * through the importer are `universal_entities` rows and stay. Pre-M6 data
   * in `settings.branding` was never touched, so the legacy completion flag
   * and timezone still hold after a rollback; a firm that completed only
   * through the new route reads as not complete again.
   *
   * ADR 0035 §7: once a real firm has entered bank details, export them for
   * that firm admin or do not roll back (forward-fix only).
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "trg_tenant_bank_accounts_immutable" ON "tenant_bank_accounts"`,
    );
    await queryRunner.query(`DROP FUNCTION IF EXISTS app.tenant_bank_accounts_immutable()`);
    await queryRunner.query(`DROP TABLE IF EXISTS "import_runs"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "tenant_bank_accounts"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "tenant_onboarding"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "tenant_profiles"`);
  }
}
