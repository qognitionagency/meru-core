import { Type } from 'class-transformer';
import {
  IsObject,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentGateOverrideDto } from '../../billing/dto/payment-gate-override.dto';

/**
 * Body for `POST /workflows/instances/:id/transition`.
 *
 * Every field carries a validator. It used to carry none, and under the
 * global `ValidationPipe` (`whitelist` + `forbidNonWhitelisted`, main.ts)
 * that made every body property "should not exist": any call naming a
 * `transitionId` was a 400, and only the bodiless auto-transition worked.
 */
export class TransitionDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The transition to take. Omitted: the first available automatic one.',
  })
  @IsOptional()
  @IsUUID()
  transitionId?: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: "Merged into the instance's context.",
  })
  @IsOptional()
  @IsObject()
  context?: Record<string, any>;

  @ApiPropertyOptional({
    type: PaymentGateOverrideDto,
    description:
      'ADR 0030. firm_admin only (403 MER-AUTH-0009 otherwise, whether or ' +
      'not the gate would block). Waives a 409 MER-RES-0006, never a 503.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentGateOverrideDto)
  paymentGateOverride?: PaymentGateOverrideDto;
}
