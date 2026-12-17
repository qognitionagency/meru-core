import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** `immistack/CLAUDE.md` §4.4's four evidence kinds, strongest first. */
export const VAC_EVIDENCE_KINDS = [
  'immiaccount_receipt',
  'lodgement_confirmation_trn',
  'outbound_payment_plus_receipt',
  'bank_statement_line',
] as const;

/**
 * Body for `POST /crm/entities/:id/vac/verify` — ADR 0026 §2 D2.
 *
 * The either/or on `evidenceDocumentId`/`trn` is deliberately NOT a DTO-level
 * cross-field validator — see `VacService.verify`'s own comment for why.
 * `verifiedBy`/`verifiedAt` are never accepted here; both come from the
 * request.
 */
export class VerifyVacDto {
  @ApiProperty({ enum: VAC_EVIDENCE_KINDS })
  @IsIn(VAC_EVIDENCE_KINDS)
  evidenceKind: string;

  @ApiPropertyOptional({
    description: 'Must exist in this tenant. Either this or `trn` is required.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  evidenceDocumentId?: string;

  @ApiPropertyOptional({
    description:
      'The Transaction Reference Number from the lodgement confirmation. ' +
      'Either this or `evidenceDocumentId` is required.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  trn?: string;
}
