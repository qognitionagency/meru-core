import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * ADR 0035 D10: one planned, and later committed, import. Codes and column
 * names only, never a cell value.
 *
 * The table exists from M6; **nothing writes it yet** (the import slice, with
 * the hosting gate, comes later). Until then the import step reads
 * `not_started` (or `blocked` behind hosting) for every firm, which is true.
 *
 * Tenancy: ENABLE + FORCE row-level security, policy `tenant_isolation`
 * (USING and WITH CHECK on `"tenantId"`), migration 1757800000000.
 */
@Entity('import_runs')
@Index('IDX_import_runs_tenant_created', ['tenantId', 'createdAt'])
export class ImportRun {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  tenantId: string;

  @Column({ type: 'varchar', length: 120 })
  mappingKey: string;

  @Column({ type: 'varchar', length: 120, nullable: true })
  packCode: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  packVersion: string | null;

  @Column({ type: 'varchar', length: 64 })
  fileSha256: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  fileName: string | null;

  @Column({ type: 'integer', default: 0 })
  rowCount: number;

  @Column({ type: 'integer', default: 0 })
  creates: number;

  @Column({ type: 'integer', default: 0 })
  updates: number;

  @Column({ type: 'integer', default: 0 })
  skips: number;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  unmappedColumns: string[];

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  missingColumns: string[];

  /** `[{row, code, column}]`: never a value. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  errors: Array<{ row: number; code: string; column: string | null }>;

  /** `planned` | `committing` | `committed` | `committed_with_errors`. */
  @Column({ type: 'varchar', length: 32, default: 'planned' })
  status: string;

  @Column({ type: 'integer', default: 0 })
  committedThroughRow: number;

  @Column({ type: 'integer', default: 0 })
  created: number;

  @Column({ type: 'integer', default: 0 })
  updated: number;

  @Column({ type: 'integer', default: 0 })
  failed: number;

  @Column({ type: 'uuid', nullable: true })
  createdBy: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  committedAt: Date | null;
}
