import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M4 (ADR 0028 D8, §6; Release C), built as EXPAND rather than the ADR's
 * in-place rename, so code and migration are safe in either order (staging
 * deploys on push; migrations run by hand). Lead intake stops calling a
 * referring party a "partner", which now names a tier of the platform.
 *
 * Adds, and changes nothing that exists:
 * - `lead_intake_keys."defaultReferredBy"` beside `"defaultPartner"`;
 * - `lead_intake_submissions."referredBy"` beside `"partner"`;
 * - a one-off backfill of each new column from the old one;
 * - a BEFORE INSERT OR UPDATE trigger per table keeping the pair equal:
 *   on insert each is filled from the other; on update the one that changed
 *   is copied to the other. So code writing either name keeps both right.
 *
 * Release C's code reads and writes the OLD columns (its entities map the new
 * property names onto them), so it runs before or after this. A later release
 * moves the code to the new columns (only once this has run), and a third
 * drops the old columns and these triggers.
 *
 * Same type (`varchar(120)`, nullable) and no policy or grant names either
 * column: RLS on both tables is unchanged, and `meru_app`'s table-level
 * grants cover the new columns. Idempotent (`IF NOT EXISTS`, `OR REPLACE`,
 * `DROP TRIGGER IF EXISTS`), because `MigrateService` replays it on an empty
 * database, where `synchronize()` creates only the old columns.
 *
 * Rollback: `down()` drops the two triggers, their functions and the two new
 * columns. Nothing is lost: the old columns hold every value throughout.
 */
const PAIRS = [
  { table: 'lead_intake_keys', old: 'defaultPartner', neu: 'defaultReferredBy', fn: 'lead_intake_keys_referred_by' },
  { table: 'lead_intake_submissions', old: 'partner', neu: 'referredBy', fn: 'lead_intake_submissions_referred_by' },
];

export class ExpandLeadIntakeReferredBy1757700000000 implements MigrationInterface {
  name = 'ExpandLeadIntakeReferredBy1757700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const p of PAIRS) {
      await queryRunner.query(
        `ALTER TABLE "${p.table}" ADD COLUMN IF NOT EXISTS "${p.neu}" character varying(120)`,
      );
      await queryRunner.query(
        `UPDATE "${p.table}" SET "${p.neu}" = "${p.old}" WHERE "${p.neu}" IS NULL AND "${p.old}" IS NOT NULL`,
      );
      await queryRunner.query(`
        CREATE OR REPLACE FUNCTION app.${p.fn}() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_OP = 'INSERT' THEN
            NEW."${p.neu}" := COALESCE(NEW."${p.neu}", NEW."${p.old}");
            NEW."${p.old}" := COALESCE(NEW."${p.old}", NEW."${p.neu}");
          ELSIF NEW."${p.neu}" IS DISTINCT FROM OLD."${p.neu}" THEN
            NEW."${p.old}" := NEW."${p.neu}";
          ELSIF NEW."${p.old}" IS DISTINCT FROM OLD."${p.old}" THEN
            NEW."${p.neu}" := NEW."${p.old}";
          END IF;
          RETURN NEW;
        END
        $$`);
      await queryRunner.query(`DROP TRIGGER IF EXISTS "trg_${p.fn}" ON "${p.table}"`);
      await queryRunner.query(
        `CREATE TRIGGER "trg_${p.fn}" BEFORE INSERT OR UPDATE ON "${p.table}" ` +
          `FOR EACH ROW EXECUTE FUNCTION app.${p.fn}()`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const p of PAIRS) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS "trg_${p.fn}" ON "${p.table}"`);
      await queryRunner.query(`DROP FUNCTION IF EXISTS app.${p.fn}()`);
      await queryRunner.query(`ALTER TABLE "${p.table}" DROP COLUMN IF EXISTS "${p.neu}"`);
    }
  }
}
