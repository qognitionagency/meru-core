import { IsString, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Body for `POST /crm/entities/:id/vac/alerts/dismiss` — ADR 0026 §2 D3 /
 * ADR 0008 §2 D2. `reason` matches `immistack/CLAUDE.md` §4.4's
 * "un-dismissable without a reason string" — 20 characters is enforced here
 * so a one-word dismissal ("ok") cannot pass.
 */
export class DismissVacAlertDto {
  @ApiProperty({
    description:
      'Why the reconciliation alert is being dismissed. Minimum 20 characters.',
    minLength: 20,
    maxLength: 1000,
  })
  @IsString()
  @MinLength(20)
  @MaxLength(1000)
  reason: string;
}
