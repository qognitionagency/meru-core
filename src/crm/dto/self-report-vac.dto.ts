import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Body for `POST /crm/entities/:id/vac/self-report` — ADR 0026 §2 D1.
 *
 * No `submittedBy`/`submittedAt`: both come from the request, matching
 * `RecordAcceptanceDto`'s reasoning — a caller-supplied "I submitted this at
 * time Y" is an assertion, not evidence.
 */
export class SelfReportVacDto {
  @ApiPropertyOptional({
    description:
      'A document the client already uploaded as evidence of payment. ' +
      'Must exist in this tenant, be readable by the caller, and be linked ' +
      "to THIS case — all three failures answer the same 404 (ADR 0026 D1a).",
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  evidenceDocumentId?: string;

  @ApiPropertyOptional({
    description: 'Free text, e.g. "paid by bank transfer on Tuesday".',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
