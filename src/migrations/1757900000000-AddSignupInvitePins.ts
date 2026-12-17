import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0037 D1 (2026-12-18): a signup invitation may pin the firm's country and
 * its display name, beside `allowedSlug`/`allowedVertical`/`allowedPlan`.
 *
 * Additive only: two nullable columns, no default, no backfill. Existing
 * invites read null for both and behave exactly as before (no pin). No RLS
 * change: the table keeps its bypass-only policy from 1756800000000.
 *
 * Rollback: `down()` drops both columns. Unused invites then lose their pins
 * and accept any country or name at signup, so revoke unused invites that
 * carry either pin before rolling back, or accept that.
 */
export class AddSignupInvitePins1757900000000 implements MigrationInterface {
  name = 'AddSignupInvitePins1757900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "tenant_signup_invites" ADD COLUMN IF NOT EXISTS "allowedCountry" character varying(2)`,
    );
    await queryRunner.query(
      `ALTER TABLE "tenant_signup_invites" ADD COLUMN IF NOT EXISTS "firmName" character varying(120)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tenant_signup_invites" DROP COLUMN IF EXISTS "firmName"`);
    await queryRunner.query(`ALTER TABLE "tenant_signup_invites" DROP COLUMN IF EXISTS "allowedCountry"`);
  }
}
