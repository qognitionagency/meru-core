import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { MeruErrorCode, type UserPayload } from '../../common/types';

/** Methods that change nothing, so a read-only session may use them. */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Handlers an impersonation session may call with a write method, as
 * `[controller, handler name]`. **Empty, deliberately.** The founder's
 * decision is that impersonation is read-only, and the one write that could
 * belong here — ending the session — does not exist as a route: an
 * impersonation token has no session row and no refresh token, and ends by
 * expiring (15 minutes) or by the dashboard discarding it. `POST /auth/logout`
 * is `@Public` and keyed on a refresh token, so this guard never sees an
 * impersonated user there anyway. Adding an entry is a security decision;
 * `impersonation-read-only.spec.ts` pins the list.
 */
export const IMPERSONATION_WRITE_ALLOWLIST: ReadonlyArray<
  readonly [controller: Function, handler: string]
> = Object.freeze([]);

/**
 * Impersonation is read-only: any request that is not GET/HEAD/OPTIONS from
 * an impersonation token is refused with 403 `MER-AUTH-0017` before a route
 * guard or handler runs.
 *
 * Registered as an `APP_GUARD` in `AppModule`, after `GlobalAuthGuard` (which
 * is what authenticates the bearer and sets `req.user`). Global rather than
 * per-route so a new write route cannot forget it. It reads
 * `req.user.impersonatedBy`, which `JwtStrategy.validate` sets only from the
 * signed `imp` claim, never from request input.
 *
 * Why: under an impersonation token every write ran as the impersonated
 * user. A workflow transition wrote that user's id into
 * `history[].triggeredBy`, a record edit landed under their name, and only the
 * IAM audit rows said otherwise. Reading as the user is diagnosis; acting as
 * them is not. (ADR 0023 D13.C7 already refused sign-off; this refuses the
 * rest.)
 *
 * A `@Public` route never authenticates its bearer, so `req.user` is unset
 * and this guard passes it. That is correct: no such route acts as a user.
 */
@Injectable()
export class ImpersonationReadOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      method?: string;
      user?: UserPayload;
    }>();

    if (!req.user?.impersonatedBy) return true;
    if (READ_METHODS.has(String(req.method ?? '').toUpperCase())) return true;

    const handler = context.getHandler();
    const controller = context.getClass();
    if (
      IMPERSONATION_WRITE_ALLOWLIST.some(
        ([c, h]) => c === controller && (c.prototype as any)?.[h] === handler,
      )
    ) {
      return true;
    }

    throw new ForbiddenException({
      code: MeruErrorCode.AUTH_READ_ONLY_SESSION,
      message:
        'Impersonation sessions are read-only: this request would change ' +
        'data. Sign in to your own account to make changes.',
    });
  }
}
