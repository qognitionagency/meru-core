import { IsString, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Body for `POST /crm/entities/:id/vac/card-authority/revoke` — ADR 0026 §3.
 * `reason` is scanned by the PAN guard (D4) before the revocation is written.
 */
export class RevokeCardAuthorityDto {
  @ApiProperty({ minLength: 10, maxLength: 500 })
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;
}
