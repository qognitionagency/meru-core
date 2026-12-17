import { IsString, Length } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/** ADR 0030 D5 — a firm_admin's waiver of the payment gate for one change. */
export class PaymentGateOverrideDto {
  @ApiProperty({
    description:
      'Why the gate is being waived. Audited in two steps: a WARNING ' +
      '"override requested" entry before the change, then a CRITICAL ' +
      '"overridden" entry once the change has saved (or a WARNING "not ' +
      'applied" entry if it did not). Never stored on the record.',
    minLength: 10,
    maxLength: 500,
  })
  @IsString()
  @Length(10, 500)
  reason: string;
}
