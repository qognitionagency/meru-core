import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/** ADR 0035 D3: `POST /tenant/onboarding/steps/:key/skip`. A skip is stored with its reason. */
export class SkipOnboardingStepDto {
  @ApiProperty({ example: 'I work alone', maxLength: 500 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}
