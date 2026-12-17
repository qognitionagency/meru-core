import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export const VAC_CARD_BRANDS = ['visa', 'mastercard', 'amex', 'other'] as const;

/**
 * Body for `POST /crm/entities/:id/vac/card-authority` — ADR 0026 §3, exactly
 * as specified there.
 *
 * `last4` anchored to exactly four digits is the first of two independent
 * barriers against a pasted PAN landing here — a card NUMBER simply does not
 * fit this field by shape, before the D4 detector is ever consulted. The
 * second barrier is D4, applied to `purpose` (the one free-text field here).
 *
 * No card number, CVV or expiry field exists on this DTO, and none should
 * ever be added to it — see `immistack/CLAUDE.md` §4.3.
 */
export class RecordCardAuthorityDto {
  @ApiProperty({ enum: VAC_CARD_BRANDS })
  @IsIn(VAC_CARD_BRANDS)
  brand: string;

  @ApiProperty({
    description: 'Exactly four digits. A pasted PAN is rejected by shape alone.',
    example: '1234',
  })
  @Matches(/^[0-9]{4}$/, { message: 'last4 must be exactly four digits' })
  last4: string;

  @ApiProperty({ description: 'Nominated maximum, in minor currency units.' })
  @IsInt()
  @IsPositive()
  maxAmountMinor: number;

  @ApiProperty({ example: 'AUD' })
  @IsString()
  @Length(3, 3)
  currency: string;

  @ApiProperty({
    description:
      'e.g. "Subclass 482 application charge". Scanned by the PAN guard ' +
      '(D4) before this record is written — see the 422 response.',
    maxLength: 200,
  })
  @IsString()
  @MaxLength(200)
  purpose: string;

  @ApiProperty({ format: 'uuid', description: 'The staff member authorised to use this authority.' })
  @IsUUID()
  authorisedUserId: string;

  @ApiProperty({
    description:
      'The SHA-256 (64 hex chars) from the `vac_card_authority` acceptance ' +
      'record this authority rests on. Refused with 409 if no matching ' +
      'acceptance exists on this record.',
  })
  @Matches(/^[a-f0-9]{64}$/, {
    message: 'acceptanceSha256 must be 64 hexadecimal characters (a SHA-256 digest)',
  })
  acceptanceSha256: string;

  @ApiPropertyOptional({
    description:
      'Default: min(lodgement, capturedAt + 30 days), computed server-side ' +
      'when omitted.',
  })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}
