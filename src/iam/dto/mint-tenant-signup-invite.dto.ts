import {
  Allow,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { TenantPlan, VerticalType } from '../entities/tenant.entity';

/**
 * Body of `POST /tenants/invitations` — platform_admin only.
 *
 * `allowedSlug`/`allowedVertical`/`allowedPlan` are optional pins: leave one
 * unset and the signer chooses it at redemption; set it and redemption must
 * agree or is refused (DEF-1).
 */
export class MintTenantSignupInviteDto {
  @ApiProperty({
    example: 'owner@newfirm.example',
    description: 'The only address that can redeem this invite.',
  })
  @IsEmail()
  email: string;

  @ApiPropertyOptional({ example: 'newfirm' })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(63)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message:
      'allowedSlug must be lowercase alphanumeric with single hyphens between segments',
  })
  allowedSlug?: string;

  @ApiPropertyOptional({ enum: VerticalType })
  @IsOptional()
  @IsEnum(VerticalType)
  allowedVertical?: VerticalType;

  @ApiPropertyOptional({ enum: TenantPlan })
  @IsOptional()
  @IsEnum(TenantPlan)
  allowedPlan?: TenantPlan;

  @ApiPropertyOptional({
    example: 'AU',
    description:
      'ADR 0037 D1: pins the firm\'s country (two upper-case letters). Requires allowedVertical, ' +
      'and must name an active country pack of it; a 400 MER-VAL-0006 lists the ones that exist.',
  })
  @IsOptional()
  @Matches(/^[A-Z]{2}$/, { message: 'allowedCountry must be two upper-case letters, e.g. AU' })
  allowedCountry?: string;

  @ApiPropertyOptional({
    example: 'Acme Migration',
    description: 'ADR 0037 D1: pins the firm\'s display name. Signup with a different name is refused.',
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  firmName?: string;
}

/**
 * Body of `POST /tenants/invitations/preview` (ADR 0037 D1). `token` is not
 * type-validated here on purpose: a missing, non-string or unknown token must
 * get the same 404 as a spent one, not a 400 that says it was malformed.
 */
export class PreviewTenantSignupInviteDto {
  @ApiProperty({ description: 'The invitation token from the invite link. Sent in the body, never the URL.' })
  @Allow()
  token?: unknown;
}
