import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsISO31661Alpha2,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsTimeZone,
  IsUrl,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class TenantRegistrationDto {
  @ApiProperty({ description: 'A scheme code the firm\'s pack offers (GET /tenant/profile `registrationSchemes`).' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  scheme: string;

  @ApiProperty({ description: 'The number; spaces are removed before it is checked and stored.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  value: string;
}

export class TenantAddressDto {
  @ApiProperty({ type: [String], example: ['Level 2, 1 Example Street'] })
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  lines: string[];

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120)
  locality?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120)
  region?: string | null;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20)
  postcode?: string | null;

  @ApiProperty({ example: 'AU', description: 'ISO 3166-1 alpha-2' })
  @IsISO31661Alpha2()
  country: string;
}

/**
 * ADR 0035 D4: `PUT /tenant/profile`. A full replace: an optional field left
 * out is stored as null (for `gstRegistered`, "not recorded"). No tenant id:
 * the firm is the caller's (the global pipe refuses unknown keys).
 */
export class UpdateTenantProfileDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  legalName: string;

  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  tradingName?: string | null;

  @ApiPropertyOptional({ type: [TenantRegistrationDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => TenantRegistrationDto)
  registrations?: TenantRegistrationDto[];

  @ApiPropertyOptional({ type: TenantAddressDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => TenantAddressDto)
  address?: TenantAddressDto | null;

  @ApiPropertyOptional({ description: 'Also the Reply-To of client mail, once that ships.' })
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  contactEmail?: string | null;

  @ApiPropertyOptional({ example: '+61290000000', description: 'E.164' })
  @IsOptional()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: 'contactPhone must be E.164, for example +61290000000' })
  contactPhone?: string | null;

  @ApiPropertyOptional({ example: 'https://example.com' })
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  website?: string | null;

  @ApiPropertyOptional({ example: 'Australia/Sydney', description: 'IANA time zone' })
  @IsOptional()
  @IsTimeZone()
  timezone?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Registered for the goods and services tax. Omit or send null for "not recorded"; never read as "no".',
  })
  @IsOptional()
  @IsBoolean()
  gstRegistered?: boolean | null;

  @ApiProperty({ description: 'The `version` from GET /tenant/profile; 0 when no profile exists yet. A stale one is 409 MER-RES-0005.' })
  @IsInt()
  @Min(0)
  version: number;
}
