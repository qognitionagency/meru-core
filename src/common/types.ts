import type { Request } from 'express';
import {
  EntityStatus,
  EntityType,
} from '../crm/entities/universal-entity.entity';

// ============================================================
// API Response Envelope (per ARCHITECTURE.md & DESIGN_GUIDELINES.md)
// All responses MUST follow: { data, meta, error }
// ============================================================

export interface ApiResponse<T = any> {
  /** Response payload — null on error */
  data: T | null;
  /** Metadata: pagination, timing, request ID, etc. */
  meta: ApiMeta;
  /** Error details — null on success */
  error: MeruError | null;
}

export interface ApiMeta {
  /** Unique request identifier (UUID) for tracing */
  requestId: string;
  /** ISO 8601 timestamp of response */
  timestamp: string;
  /** API version (e.g. "v1") */
  version: string;
  /** Pagination info (present for list endpoints) */
  pagination?: PaginationMeta;
  /** Rate limit info */
  rateLimit?: RateLimitMeta;
  /** Vertical context */
  vertical?: string;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

export interface RateLimitMeta {
  limit: number;
  remaining: number;
  resetAt: string; // ISO 8601
}

// ============================================================
// Meru Error Codes (per DESIGN_GUIDELINES.md)
// ============================================================

export enum MeruErrorCode {
  // Auth (MER-AUTH-xxxx)
  AUTH_INVALID_CREDENTIALS = 'MER-AUTH-0001',
  AUTH_TOKEN_EXPIRED = 'MER-AUTH-0002',
  AUTH_TOKEN_INVALID = 'MER-AUTH-0003',
  AUTH_MFA_REQUIRED = 'MER-AUTH-0004',
  AUTH_MFA_INVALID = 'MER-AUTH-0005',
  AUTH_API_KEY_INVALID = 'MER-AUTH-0006',
  AUTH_API_KEY_EXPIRED = 'MER-AUTH-0007',
  AUTH_FORBIDDEN = 'MER-AUTH-0008',
  AUTH_INSUFFICIENT_ROLE = 'MER-AUTH-0009',
  /**
   * A read-only session (an impersonation token) attempted a write. The
   * number is the one ADR 0028 reserves for its read-only grant sessions
   * ("non-GET/HEAD with ro → 403 MER-AUTH-0017"); impersonation is the first
   * such session. `ImpersonationReadOnlyGuard`.
   */
  AUTH_READ_ONLY_SESSION = 'MER-AUTH-0017',
  /**
   * HTTP 403 — a bulk read (an export) attempted in a delegated session: an
   * impersonation token, or (ADR 0028 D5) a partner grant session. The number
   * ADR 0028 reserves for `@NotUnderGrant()`. `NotUnderGrantGuard`.
   */
  AUTH_BULK_READ_DELEGATED_SESSION = 'MER-AUTH-0019',

  // Tenant (MER-TENANT-xxxx)
  TENANT_NOT_FOUND = 'MER-TENANT-0001',
  TENANT_SLUG_TAKEN = 'MER-TENANT-0002',
  TENANT_SUSPENDED = 'MER-TENANT-0003',
  TENANT_QUOTA_EXCEEDED = 'MER-TENANT-0004',
  TENANT_INVALID_VERTICAL = 'MER-TENANT-0005',
  /** HTTP 402 — the plan does not include a required module. */
  TENANT_MODULE_NOT_ENTITLED = 'MER-TENANT-0006',
  /**
   * HTTP 409 — a `tenant_connectors` row exists for this adapter and is
   * `enabled: false`. Deliberately not 503/502: this is a configuration
   * state a retry cannot fix, unlike an adapter that ran and failed.
   */
  TENANT_CONNECTOR_NOT_ENABLED = 'MER-TENANT-0007',
  /**
   * HTTP 409 — `DELETE /tenants/:id` (ADR 0009 §2.1) called against a
   * tenant whose status is already `deleted`. Deletion is soft and terminal
   * (CLAUDE.md §7.2's WORM audit trail means there is no hard-purge path to
   * fall back to), so a repeat call is a real conflict, not a no-op to
   * swallow — swallowing it would let a caller believe a second delete
   * request did something.
   */
  TENANT_ALREADY_DELETED = 'MER-TENANT-0008',
  /**
   * HTTP 400 — `POST /tenants/signup`'s `token` is missing, unknown, expired,
   * already used, or bound to a different email/slug/vertical/plan than the
   * request declares. One code and one message for all of those on purpose,
   * mirroring `IamService.resetPassword`'s anti-enumeration posture:
   * distinguishing "used" from "expired" from "wrong email" would turn the
   * endpoint into an oracle for which invites are live.
   */
  TENANT_SIGNUP_INVITE_INVALID = 'MER-TENANT-0009',
  /**
   * ADR 0035 D12: HTTP 409 from `POST /tenant/onboarding/complete` while a
   * step completion requires is not `saved`; `details.steps` names them, read
   * from `OnboardingService.statusFor`.
   */
  TENANT_ONBOARDING_INCOMPLETE = 'MER-TENANT-0014',
  /**
   * ADR 0037 D3: the firm has no country pack and no operator decision, in a
   * vertical that has country packs, so its record writes are refused while
   * `COUNTRY_PACK_ENFORCEMENT=on`. Reads still work. 0010 to 0015 are claimed
   * by ADRs 0017, 0028 and 0035.
   */
  TENANT_COUNTRY_PACK_REQUIRED = 'MER-TENANT-0016',

  // Validation (MER-VAL-xxxx)
  VALIDATION_ERROR = 'MER-VAL-0001',
  VALIDATION_REQUIRED_FIELD = 'MER-VAL-0002',
  VALIDATION_INVALID_FORMAT = 'MER-VAL-0003',
  VALIDATION_DUPLICATE = 'MER-VAL-0004',
  VALIDATION_CONSTRAINT = 'MER-VAL-0005',
  /**
   * HTTP 400 — `POST /documents/:id/review/decision` (ADR 0025) with
   * `decision === 'reject'` and no `rejectionReasonKey`, or a key not in the
   * tenant's resolved `compliance.documentReview.rejectionReasons[]`. The
   * message names the valid keys and the pack code/version.
   */
  VALIDATION_INVALID_ENUM_VALUE = 'MER-VAL-0006',
  /**
   * ADR 0035 D4 (Owen 2026-12-18): a document template needs a fact about the
   * firm itself (a saved registration, a yes to a `requiresTrue` question)
   * that the firm has not given. `details.facts[]` names each one by a
   * neutral `reason`. `DocumentGenerationService.generate`.
   */
  DOCUMENT_FIRM_FACTS_MISSING = 'MER-VAL-0007',

  // Resource (MER-RES-xxxx)
  RESOURCE_NOT_FOUND = 'MER-RES-0001',
  RESOURCE_ALREADY_EXISTS = 'MER-RES-0002',
  RESOURCE_DELETED = 'MER-RES-0003',
  RESOURCE_LOCKED = 'MER-RES-0004',
  RESOURCE_VERSION_CONFLICT = 'MER-RES-0005',
  /**
   * ADR 0030 — a record may not leave a payment-gated stage while charges
   * are outstanding (or its client is not linked). `PaymentGateService`.
   */
  PAYMENT_GATE_BLOCKED = 'MER-RES-0006',
  /**
   * A document template requires a firm registration that it never prints, so
   * the document would claim a status it cannot show (Owen 2026-12-18, interim
   * until Kyle rules how a registration is printed). An authoring fault in the
   * pack, not something the firm can fix. `DocumentGenerationService.generate`.
   */
  DOCUMENT_TEMPLATE_NOT_PRINTED = 'MER-RES-0007',

  // Rate Limiting (MER-RATE-xxxx)
  RATE_LIMIT_EXCEEDED = 'MER-RATE-0001',
  RATE_LIMIT_VERTICAL_EXCEEDED = 'MER-RATE-0002',

  // Server (MER-SRV-xxxx)
  SERVER_INTERNAL = 'MER-SRV-0001',
  SERVER_UNAVAILABLE = 'MER-SRV-0002',
  SERVER_TIMEOUT = 'MER-SRV-0003',
  SERVER_DATABASE = 'MER-SRV-0004',
  /**
   * ADR 0030 — the payment gate could not be evaluated (pack, record, client
   * ids or payments unreadable), so the stage change was not made. Never
   * waived by an override.
   */
  PAYMENT_GATE_UNAVAILABLE = 'MER-SRV-0005',

  // External Services (MER-EXT-xxxx)
  EXTERNAL_SERVICE_ERROR = 'MER-EXT-0001',
  EXTERNAL_AI_ENGINE_ERROR = 'MER-EXT-0002',
  EXTERNAL_STORAGE_ERROR = 'MER-EXT-0003',
  EXTERNAL_SEARCH_ERROR = 'MER-EXT-0004',
  EXTERNAL_NOTIFICATION_ERROR = 'MER-EXT-0005',
}

export interface MeruError {
  /** Machine-readable error code (e.g. "MER-AUTH-0001") */
  code: MeruErrorCode;
  /** Human-readable error message */
  message: string;
  /**
   * Optional details: field-level validation errors, or a structured object a
   * thrower attached explicitly as `details` (e.g. candidate ids on an
   * ambiguous request).
   */
  details?: ValidationErrorDetail[] | Record<string, unknown>;
  /** Optional troubleshooting link */
  helpUrl?: string;
}

export interface ValidationErrorDetail {
  field: string;
  message: string;
  code: string;
  receivedValue?: any;
}

// ============================================================
// JWT / Auth Types
// ============================================================

export interface JwtPayload {
  sub: string;
  email: string;
  tenantId: string;
  roles: string[];
  /** Primary role, for portal routing. See IamService.resolvePrimaryRole. */
  role?: string;
  /** Session id this token was issued against. See IamService.issueSession. */
  sid?: string;
  /**
   * Set only on impersonation tokens: the platform operator acting as this
   * user. Carried in the token so that every downstream audit entry can name
   * the human behind the action — an impersonated session that looks
   * identical to a real one makes the audit log actively misleading, which is
   * worse than not having impersonation at all (CLAUDE.md §6.5).
   */
  imp?: { operatorId: string; operatorTenantId: string };
}

export interface UserPayload {
  id: string;
  email: string;
  tenantId: string;
  roles: string[];
  mfaEnabled?: boolean;
  apiKeyId?: string;
  /**
   * Present when the caller is a platform operator acting as this user. Read
   * from the token's `imp` claim so audit entries can record who really acted;
   * never set from request input.
   */
  impersonatedBy?: { operatorId: string; operatorTenantId: string };
}

export interface TenantInfo {
  id: string;
  slug: string;
  vertical: string;
}

export interface AuthenticatedUser extends UserPayload {
  tenant: TenantInfo;
}

/**
 * Express request after the JWT/API-key guard has populated `req.user`.
 * Use in controllers handling authenticated routes so `req.user` is typed.
 */
export interface AuthenticatedRequest extends Request {
  user: UserPayload;
  /**
   * The tenant's vertical, attached by `PolicyGuard` (policy.guard.ts:53).
   *
   * Optional because the guard is what sets it: a route without PolicyGuard
   * has a `req.user` but no vertical, and a handler that assumes otherwise
   * would read `undefined` and resolve Layer 4 against the wrong pack — or
   * against none.
   */
  tenantVertical?: string;
}

/**
 * A user as rendered in a tenant's user directory.
 *
 * Deliberately not the `User` entity: it never carries `password`, `mfaSecret`
 * or the raw `attributes` bag, and it collapses `roles` into the single
 * `role` the portals switch on while still exposing the full list.
 */
export interface DirectoryUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  /** Display name — full name when known, otherwise the email. */
  name: string;
  /** Primary role, by precedence. See IamService.resolvePrimaryRole. */
  role: string;
  roles: string[];
  department: string | null;
  /**
   * FR-1.2 — the practitioner's registration number, or null when they hold
   * none. Paired with `practitionerCredentialType`; never one without the
   * other.
   */
  practitionerCredential: string | null;
  /** Which register the number is on — `marn`, `oisc`, `rcic`. */
  practitionerCredentialType: string | null;
  /**
   * Always `false` today, and sent explicitly rather than omitted.
   *
   * The credential is self-asserted by the firm; nothing checks it against
   * OMARA, OISC or CICC, and no adapter could — every regulator adapter is
   * sandbox (CLAUDE.md §13). A UI forced to read `false` cannot accidentally
   * render a verified tick; an absent field invites one. When a real registry
   * check exists it carries its own provenance and its own timestamp — it does
   * not retro-fit meaning onto this flag.
   */
  practitionerCredentialVerified: boolean;
  status: string;
  lastActiveAt: Date | null;
  createdAt: Date;
  avatarUrl: string | null;
}

export interface CreateEntityInput {
  type: EntityType;
  firstName?: string;
  lastName?: string;
  email?: string;
  /**
   * Email of the person this record is ABOUT — distinct from `email`, which
   * identifies a person record itself. This is what confines a `client`-role
   * caller to their own records, so a record created without it is invisible
   * to the person it concerns. See `UniversalEntity.subjectEmail`.
   */
  subjectEmail?: string;
  phoneNumber?: string;
  verticalAttributes?: Record<string, any>;
  /** Lifecycle. Defaults to `open` for workable types, null for the rest. */
  status?: EntityStatus;
  dueDate?: string;
  assignedTo?: string;
}

// ============================================================
// Tenant Vertical Types
// ============================================================

export type MeruVertical =
  | 'immigration'
  | 'banking'
  | 'health'
  | 'tax'
  | 'labour'
  | 'education';

export interface VerticalRateLimit {
  requestsPerMinute: number;
  requestsPerHour: number;
  burstMultiplier: number;
}

