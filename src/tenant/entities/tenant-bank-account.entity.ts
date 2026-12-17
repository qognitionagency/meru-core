import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * ADR 0035 D8: a firm's receiving bank account, insert-only per version.
 *
 * The table exists from M6; **no route writes it yet** (the banking step is a
 * later slice: the cipher change, ADR 0035 §6 row 2, ships first). Until then
 * the banking step reads `not_started` for every firm, which is true.
 *
 * Never a clear-text account number or branch code column: the full scheme
 * fields live only in `detailsCiphertext`; lists show `displayHint`, masked.
 * A trigger refuses UPDATE of the identifying and encrypted columns; a change
 * is a new row. `meru_app` holds no DELETE.
 *
 * Tenancy: ENABLE + FORCE row-level security, policy `tenant_isolation`
 * (USING and WITH CHECK on `"tenantId"`), migration 1757800000000. No grant to
 * any other runtime role (D13).
 */
@Entity('tenant_bank_accounts')
@Index('UQ_tenant_bank_accounts_active', ['tenantId', 'purpose'], { unique: true, where: `"status" = 'active'` })
@Index('UQ_tenant_bank_accounts_pending', ['tenantId', 'purpose'], { unique: true, where: `"status" = 'pending'` })
export class TenantBankAccount {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  tenantId: string;

  /** `operating` | `client_money`. The pack labels them. */
  @Column({ type: 'varchar', length: 32 })
  purpose: string;

  @Column({ type: 'varchar', length: 120, nullable: true })
  label: string | null;

  @Column({ type: 'varchar', length: 200 })
  accountName: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  bankName: string | null;

  /** ISO 3166-1 alpha-2. */
  @Column({ type: 'varchar', length: 2 })
  country: string;

  /** ISO 4217. */
  @Column({ type: 'varchar', length: 3 })
  currency: string;

  /** A core format code; the pack says which are offered. */
  @Column({ type: 'varchar', length: 32 })
  scheme: string;

  /** Masked, for lists. Never the full number. */
  @Column({ type: 'varchar', length: 64 })
  displayHint: string;

  /** The full scheme fields, encrypted (D8). Never returned by a list or a GET. */
  @Column({ type: 'text' })
  detailsCiphertext: string;

  /** Which key encrypted it. */
  @Column({ type: 'varchar', length: 32 })
  keyId: string;

  /** `pending` -> `active` -> `superseded` | `deactivated`; `pending` -> `cancelled`. */
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: string;

  @Column({ type: 'uuid', nullable: true })
  supersedesId: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  effectiveAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'varchar', length: 64, nullable: true })
  createdIp: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  activatedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  cancelledBy: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;
}
