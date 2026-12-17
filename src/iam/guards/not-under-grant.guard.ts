import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UseGuards,
} from '@nestjs/common';
import { MeruErrorCode, type UserPayload } from '../../common/types';

/**
 * Refuses a bulk read (an export) to any DELEGATED session: an operator's
 * impersonation token today, and a partner grant session when ADR 0028 D5
 * lands (its token carries the same signed `imp` claim, read here as
 * `impersonatedBy`). 403 `MER-AUTH-0019`, the code ADR 0028 reserves for
 * `@NotUnderGrant()`.
 *
 * Why (Anton, staging review 2026-12-17): an export under impersonation ran
 * and was audited as the impersonated user. Reading one record as a user is
 * support diagnosis; carrying a firm's whole ledger or record list out of the
 * building is not, and it must never look like the account holder did it.
 *
 * `impersonatedBy` is set by `JwtStrategy.validate` only from the signed
 * token, never from request input. Runs after `GlobalAuthGuard` (an
 * `APP_GUARD`), so `req.user` is populated.
 */
@Injectable()
export class NotUnderGrantGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context
      .switchToHttp()
      .getRequest<{ user?: UserPayload }>().user;
    if (user?.impersonatedBy) {
      throw new ForbiddenException({
        code: MeruErrorCode.AUTH_BULK_READ_DELEGATED_SESSION,
        message:
          'Exports are not available in a support or delegated session. ' +
          'The account holder must run the export from their own sign-in.',
      });
    }
    return true;
  }
}

/** Marks a bulk-read route (ADR 0028 D5, C22): refused under a delegated session. */
export function NotUnderGrant() {
  return applyDecorators(UseGuards(NotUnderGrantGuard));
}
