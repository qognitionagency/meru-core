import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M-0037a (ADR 0037): one pin row per (tenant, pack).
 *
 * `ConfigPackService.pinToTenant` updates an existing (tenant, pack) row and
 * otherwise inserts, but nothing in the database stopped two concurrent pins
 * inserting twice. The unique index makes the second insert fail instead.
 *
 * **Refuses to run over duplicates** rather than choosing which row to delete:
 * which pin is right is an operator decision. `up()` counts duplicate
 * (tenant, pack) pairs first and throws naming the count, leaving the table
 * untouched. (No database has any pin today, measured on dev 2026-12-17; the
 * check is for the database nobody measured.)
 *
 * Additive: an index only, no column, grant or policy change, so RLS on
 * `tenant_config_pins` is unchanged and neither vertical is affected.
 * `IF NOT EXISTS`, because a database built by `MigrateService`'s empty-database
 * bootstrap gets the index from the entity (`@Index(..., { unique: true })`)
 * and then has this migration marked applied.
 *
 * Rollback: `down()` drops the index. No data is touched either way.
 */
export class AddTenantConfigPinUnique1757600000000 implements MigrationInterface {
  name = 'AddTenantConfigPinUnique1757600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const duplicates: Array<{ pairs: string | number }> = await queryRunner.query(`
      SELECT count(*) AS pairs FROM (
        SELECT 1 FROM "tenant_config_pins"
        GROUP BY "tenantId", "configPackId"
        HAVING count(*) > 1
      ) d
    `);
    const pairs = Number(duplicates[0]?.pairs ?? 0);
    if (pairs > 0) {
      throw new Error(
        `tenant_config_pins has ${pairs} (tenantId, configPackId) pair(s) with ` +
          'more than one row. Remove the extra rows by hand, then re-run (ADR 0037 M-0037a).',
      );
    }
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_tenant_config_pins_tenant_pack"
        ON "tenant_config_pins" ("tenantId", "configPackId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_tenant_config_pins_tenant_pack"`,
    );
  }
}
