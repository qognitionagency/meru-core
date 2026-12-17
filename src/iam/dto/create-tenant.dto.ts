import {
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
// Both from the entity on purpose: these two enums define the actual Postgres
// column types. `../enums/vertical.enum` is a wider policy-lookup superset and
// validating against it would let `fintech`/`legal` through to an insert the
// database rejects — a 500 instead of a 400.
import { TenantPlan, VerticalType } from '../entities/tenant.entity';

/** Swagger text for `country`, shared by signup and `POST /tenants` (ADR 0037). */
export const COUNTRY_DOC =
  "ISO 3166-1 alpha-2 code, upper case, of the firm's country pack (ADR 0037). " +
  'Must name an active country pack of the vertical; a 400 lists the ones that ' +
  'exist (immigration today: AU, CA, GB, NZ; GB, not UK). The firm is pinned to ' +
  'that pack in the same transaction as the tenant, and `country:XX` in its ' +
  'modules is derived from the pin. Refused for a vertical with no country ' +
  'packs. Optional while COUNTRY_PACK_ENFORCEMENT is off (the firm is created ' +
  'unpinned, state "missing"); required once it is on.';

/**
 * Body of `POST /tenants/signup`.
 *
 * This must stay a **class**. It was a TypeScript `interface`, which is erased
 * at compile time — `ValidationPipe` had no metatype to reflect on, so neither
 * `whitelist` nor `forbidNonWhitelisted` could apply and a malformed body
 * reached the service unchecked. Signup then either 500'd or half-created a
 * tenant, leaving an orphan row behind.
 */
export class CreateTenantDto {
  @ApiPropertyOptional({
    example: 'Acme Immigration',
    description:
      'Required unless the invitation pins `firmName` (ADR 0037 D1), in which case it may be ' +
      'omitted and the pin is used; a different name is refused.',
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({
    example: 'acme-immigration',
    description:
      'URL-safe workspace identifier. Lowercase letters, digits and single ' +
      'hyphens only — it becomes part of the tenant hostname. Required unless the ' +
      'invitation pins one (`allowedSlug`), in which case omit it and the pin is ' +
      'used; a different value is refused.',
  })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(63)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message:
      'slug must be lowercase alphanumeric with single hyphens between segments',
  })
  slug?: string;

  @ApiProperty({ enum: VerticalType, example: VerticalType.IMMIGRATION })
  @IsEnum(VerticalType, {
    message: `vertical must be one of: ${Object.values(VerticalType).join(', ')}`,
  })
  vertical: VerticalType;

  @ApiPropertyOptional({ enum: TenantPlan, default: TenantPlan.FREE })
  @IsOptional()
  @IsEnum(TenantPlan)
  plan?: TenantPlan;

  @ApiProperty({ example: 'Layla' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  firstName: string;

  @ApiProperty({ example: 'Rashid' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lastName: string;

  @ApiProperty({ example: 'layla@acme-immigration.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'a-strong-password', minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;

  @ApiProperty({
    example: 'k3f8x...',
    description:
      'Signup invite token from POST /tenants/invitations (DEF-1). ' +
      'Required — unauthenticated self-signup with no invite is no longer ' +
      'accepted; see AddTenantSignupInvites migration.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  token: string;

  @ApiPropertyOptional({
    example: 'AU',
    description: COUNTRY_DOC,
  })
  @IsOptional()
  @Matches(/^[A-Z]{2}$/, { message: 'country must be two upper-case letters, e.g. AU' })
  country?: string;
}
