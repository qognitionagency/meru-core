import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { MailBrand, UNBRANDED_MAIL, withDisplayName } from './mail-brand';

export interface MailMessage {
  to: string;
  subject: string;
  /** Plain-text body. Always required — never ship HTML-only mail. */
  text: string;
  html?: string;
  /**
   * Overrides the display name on `RESEND_FROM` for this message only — the
   * address is never changed (see `withDisplayName`). Absent means the
   * configured sender goes out as-is.
   */
  from?: string;
}

/**
 * Outbound transactional email, via Resend.
 *
 * One mail path for the whole platform. It was previously AWS SES, and the
 * only SES client lived privately inside `TenantProvisioningService` — so
 * invites and password resets had nowhere to send from, and the welcome email
 * worked while everything else silently did not.
 *
 * When Resend is not configured the service does **not** pretend to send: it
 * logs the full message, including any action link, and reports
 * `delivered: false`. A no-op that returns success is what makes "the invite
 * never arrived" take a day to diagnose, and the logged link is what lets an
 * operator unblock a user before credentials are sorted out.
 */
/**
 * The one place an invite URL is built.
 *
 * Exported because `IamService.resendInvite` now returns this link to the
 * authenticated operator as well as emailing it, and two independently
 * constructed URLs is how a working email and a broken operator fallback end
 * up differing by a path segment nobody notices until onboarding fails.
 */
export function inviteUrlFor(
  appUrl: string | null,
  token: string,
): string | null {
  // No configured base, no link (see `readAppUrl`).
  if (!appUrl) return null;
  // `/reset-password`, NOT `/accept-invite`.
  //
  // `/accept-invite` was never built. Every invitation this product has ever
  // sent linked to it, and the app 307s it to `/login?from=/accept-invite` —
  // so an invited user landed on a sign-in form for an account whose password
  // they had come to set. Verified against production on 2026-09-10 while
  // running the acceptance script: no route directory, no reference anywhere
  // in the app, and no backend endpoint redeeming an INVITE token either.
  //
  // The route that does the job already exists and was written for exactly
  // this. `app/(auth)/reset-password/page.tsx`'s own header: "the same route
  // and the same POST /auth/reset-password { token, password } … single-use
  // and expires (60 minutes for a reset, 7 days for an invite)". The backend
  // agrees — `resetPassword` looks a token up by hash with no type filter, so
  // an INVITE token redeems there. The page was built for invitations; the
  // link pointed somewhere else.
  //
  // This is the second time invitation mail has pointed at a route that does
  // not exist — `/signup` was the first, corrected days ago. Both were found
  // by clicking the link rather than by reading the code.
  return `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;
}

/**
 * What an undelivered message may say in a log line — never the body.
 *
 * These three log sites used to print `message.text` verbatim, "so an operator
 * can still recover an action link". The intent was right; the mechanism made
 * a live credential permanently readable by anyone with project or log-drain
 * access. An invite body contains `Set your password to get started: <url>`
 * with the plaintext token in the query string. Invite and signup tokens live
 * 7 days; a signup token provisions an entire tenant. Password-reset links are
 * worse still — they target **already-active** accounts including
 * `platform_admin`, which is exactly the takeover the `INVITED`-only guard on
 * `resendInvite` exists to prevent, reached through a different door.
 *
 * It was not a rare path. With a valid Resend key and no verified sender
 * domain, Resend rejects every non-owner recipient in the response body, so
 * the `error` branch above ran on **every** message to a real customer.
 *
 * The recovery route is a first-class API response, not a log grep:
 * `POST /tenants` and `resendInvite` both return `inviteUrl` to an
 * authenticated caller over TLS. That is the same audience with a far smaller
 * blast radius.
 */
/**
 * The one environment variable every emailed link is built from.
 *
 * `APP_URL` — the absolute http(s) origin of the product app THIS API serves
 * (dev: the dev app's host; production: the production app's host). Read once
 * at construction. Nothing else feeds a link: no fallback host, no derivation
 * from the request, no second variable.
 */
export const APP_URL_KEY = 'APP_URL';

const APP_URL_UNSET =
  `${APP_URL_KEY} is not set to an absolute http(s) URL on this API, so no ` +
  `link can be built and no email carrying one is sent. Set ${APP_URL_KEY} to ` +
  `the origin of the product app this environment serves.`;

/**
 * `APP_URL`, validated, trailing slash dropped — or null.
 *
 * There used to be a fallback host (`app.immistack.com`, before that the
 * NXDOMAIN `app.meru.com`). On dev, with `APP_URL` unset, that sent invite and
 * reset links pointing at PRODUCTION (partner-journey simulation,
 * 2026-12-17): a dev token on a production page, and a production page
 * telling the user the link is invalid. A missing setting must fail closed,
 * not pick an environment. A value that is not an absolute http(s) URL —
 * `app.immistack.com` with no scheme, say — is a broken link too, so it is
 * treated as unset.
 */
function readAppUrl(config: ConfigService): string | null {
  const raw = config.get<string>(APP_URL_KEY)?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * `jane.citizen@example.test` → `j***@example.test`: enough for support to
 * match a complaint to a line, not enough to read the address back.
 */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${address[0]}***${address.slice(at)}`;
}

function describeUndelivered(message: MailMessage): string {
  return `to=${maskEmail(message.to)} subject="${message.subject}" (body withheld — contains a credential; use the inviteUrl returned by the API to recover)`;
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly resend: Resend | null;
  private readonly from: string;
  /** The validated `APP_URL`, or null when unset or malformed (fail closed). */
  readonly appUrl: string | null;

  constructor(private readonly config: ConfigService) {
    const apiKey = config.get<string>('RESEND_API_KEY');

    // Resend requires the sender to be on a domain verified in the account.
    // `onboarding@resend.dev` is Resend's own sandbox sender, which works
    // without domain verification but only delivers to the account owner —
    // fine for a first smoke test, useless in production, hence the warning.
    this.from =
      config.get<string>('RESEND_FROM') ?? 'Meru <onboarding@resend.dev>';
    // No fallback host, deliberately — see `readAppUrl`.
    this.appUrl = readAppUrl(config);
    if (!this.appUrl) {
      this.logger.error(
        `${APP_URL_UNSET} Invites, signup invites, welcome mail and password ` +
          `resets will not be sent, and operator-facing link fields ` +
          `will be null with the reason alongside.`,
      );
    }

    if (apiKey) {
      this.resend = new Resend(apiKey);
      this.logger.log(`Mail enabled via Resend — from: ${this.from}`);

      if (this.from.includes('onboarding@resend.dev')) {
        this.logger.warn(
          'RESEND_FROM is unset, using Resend’s sandbox sender. It only ' +
            'delivers to the Resend account owner — set RESEND_FROM to an ' +
            'address on a verified domain before relying on this.',
        );
      }
    } else {
      this.resend = null;
      this.logger.warn(
        'Mail disabled — set RESEND_API_KEY to send. Messages will be logged ' +
          'in full (including action links) instead of delivered.',
      );
    }
  }

  isConfigured(): boolean {
    return this.resend !== null;
  }

  /**
   * Why no link can be built, naming the variable — or null when `APP_URL`
   * is configured. Callers that hand a link to an operator return this
   * alongside a null link, so the operator sees the configuration error
   * rather than an empty field.
   */
  linkConfigError(): string | null {
    return this.appUrl ? null : APP_URL_UNSET;
  }

  /**
   * The single refusal for a link-carrying message when `APP_URL` is not
   * configured. Never throws (same contract as `send`); never logs the token.
   */
  private refuseUnlinked(to: string, kind: string): { delivered: false; reason: string } {
    // Masked (Owen, 2026-12-17): a log line is read by more people than the
    // mailbox's owner, and the address is personal data.
    this.logger.error(
      `[mail-link-unconfigured] ${kind} to=${maskEmail(to)} not sent: ${APP_URL_UNSET}`,
    );
    return { delivered: false, reason: APP_URL_UNSET };
  }

  /**
   * Send a message. Never throws.
   *
   * Mail is a side effect of flows that must complete regardless — a user has
   * still been invited even if Resend is down, and a password-reset request must
   * not leak "this address exists" through a 500. Failures are logged and
   * reported in the return value.
   */
  async send(
    message: MailMessage,
  ): Promise<{ delivered: boolean; reason?: string }> {
    if (!this.resend) {
      this.logger.warn(
        `[mail-not-configured] ${describeUndelivered(message)}`,
      );
      return { delivered: false };
    }

    try {
      const { data, error } = await this.resend.emails.send({
        from: message.from ?? this.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      });

      // Resend reports failures in the response body rather than by throwing.
      // Treating a populated `error` as success is exactly the 200-with-error
      // trap the government adapters had — the send would look fine and the
      // mail would never arrive.
      if (error) {
        this.logger.error(
          `Mail to ${maskEmail(message.to)} rejected by Resend: ${error.name} — ${error.message}`,
        );
        this.logger.warn(`[mail-undelivered] ${describeUndelivered(message)}`);
        return { delivered: false };
      }

      this.logger.log(
        `Mail sent to ${maskEmail(message.to)}: ${message.subject} (id: ${data?.id})`,
      );
      return { delivered: true };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.error(`Mail to ${maskEmail(message.to)} failed: ${detail}`);
      this.logger.warn(`[mail-undelivered] ${describeUndelivered(message)}`);
      return { delivered: false };
    }
  }

  /** Escape interpolated values for the HTML bodies below. */
  escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Shared chrome, signed by the tenant rather than by the platform.
   *
   * The footer used to read "Meru Regulatory OS — meru.com" on every email
   * including the ones sent to a firm's own clients. An applicant has no
   * relationship with Meru, so the footer now carries the brand the recipient
   * recognises, and carries nothing at all when there is no tenant to name.
   */
  private layout(heading: string, bodyHtml: string, brand: MailBrand): string {
    const footer = brand.name
      ? `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">
        <p style="color:#6b7280;font-size:12px">${this.escapeHtml(brand.name)}</p>`
      : '';

    return `
      <html><body style="font-family:sans-serif;max-width:600px;margin:auto;color:#111">
        <h2>${this.escapeHtml(heading)}</h2>
        ${bodyHtml}
        ${footer}
      </body></html>
    `;
  }

  /**
   * The plain-text sign-off lines, or none.
   *
   * `— The Meru Team` was on every invitation, welcome and reset. Nothing is
   * better than a wrong name: an unbranded email simply ends after its last
   * sentence.
   */
  private signOff(brand: MailBrand): string[] {
    return brand.name ? ['', `— ${brand.name}`] : [];
  }

  /**
   * The `From` header for a branded message. The verified address from
   * `RESEND_FROM` is preserved; only the display name becomes the tenant's.
   */
  private fromFor(brand: MailBrand): string | undefined {
    return brand.name ? withDisplayName(this.from, brand.name) : undefined;
  }

  private actionButton(url: string, label: string): string {
    return `<p><a href="${url}" style="background:#0f172a;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">${this.escapeHtml(label)}</a></p>`;
  }

  /**
   * Invitation to join a tenant.
   *
   * Carries a set-password link rather than a temporary password. The invite
   * used to return a generated plaintext password to whoever called the API,
   * which meant anyone who could invite could immediately authenticate as the
   * invitee. A single-use token the invitee alone receives closes that.
   */
  async sendInvite(params: {
    to: string;
    inviterName: string;
    tenantName: string;
    /** The recipient's own tenant, resolved by the caller. */
    brand: MailBrand;
    token: string;
    expiresAt: Date;
  }): Promise<{ delivered: boolean; reason?: string }> {
    const url = inviteUrlFor(this.appUrl, params.token);
    if (!url) return this.refuseUnlinked(params.to, 'invite');
    const expiry = params.expiresAt.toUTCString();

    return this.send({
      to: params.to,
      from: this.fromFor(params.brand),
      subject: `${params.inviterName} invited you to join ${params.tenantName}`,
      text: [
        `${params.inviterName} has invited you to join ${params.tenantName}.`,
        '',
        `Set your password to get started: ${url}`,
        '',
        `This link can be used once and expires on ${expiry}.`,
        'If you were not expecting this invitation you can ignore this email.',
        ...this.signOff(params.brand),
      ].join('\n'),
      html: this.layout(
        `You have been invited to ${params.tenantName}`,
        `<p><strong>${this.escapeHtml(params.inviterName)}</strong> has invited you to join
           <strong>${this.escapeHtml(params.tenantName)}</strong>.</p>
         ${this.actionButton(url, 'Set your password')}
         <p style="color:#6b7280;font-size:13px">This link can be used once and expires on ${expiry}.
            If you were not expecting this invitation you can ignore this email.</p>`,
        params.brand,
      ),
    });
  }

  /** Welcome email for a freshly provisioned workspace. */
  async sendWelcome(params: {
    to: string;
    firstName?: string | null;
    tenantName: string;
    tenantSlug: string;
    /** The newly provisioned tenant's own brand. */
    brand: MailBrand;
    plan: string;
    trialEndsAt?: Date | null;
  }): Promise<{ delivered: boolean; reason?: string }> {
    if (!this.appUrl) return this.refuseUnlinked(params.to, 'welcome');
    const loginUrl = `${this.appUrl}/login?tenant=${params.tenantSlug}`;
    const trial = params.trialEndsAt
      ? `Trial ends: ${params.trialEndsAt.toDateString()}`
      : '';

    return this.send({
      to: params.to,
      from: this.fromFor(params.brand),
      subject: `Welcome — your ${params.tenantName} workspace is ready`,
      text: [
        `Hi${params.firstName ? ` ${params.firstName}` : ''},`,
        '',
        `Your workspace for ${params.tenantName} has been created.`,
        '',
        `Log in here: ${loginUrl}`,
        '',
        `Workspace: ${params.tenantSlug}`,
        `Plan: ${params.plan}`,
        trial,
        '',
        'If you have questions, reply to this email.',
        ...this.signOff(params.brand),
      ]
        .filter(Boolean)
        .join('\n'),
      html: this.layout(
        `Welcome to ${params.tenantName}`,
        `<p>Your workspace for <strong>${this.escapeHtml(params.tenantName)}</strong> is ready.</p>
         ${this.actionButton(loginUrl, 'Log in to your workspace')}
         <p style="color:#6b7280;font-size:13px">
           Workspace: ${this.escapeHtml(params.tenantSlug)}<br>
           Plan: ${this.escapeHtml(params.plan)}${trial ? `<br>${trial}` : ''}
         </p>`,
        params.brand,
      ),
    });
  }

  /**
   * Where a DEF-1 signup invite actually lands.
   *
   * `/signup` — what this used to build — **does not exist in the ImmiStack
   * app.** The provisioning wizard lives at `app/(auth)/onboarding`, and it
   * reads `?token=` from its own query string. Every invite email sent before
   * this was a 404 for the recipient: a dead link is worse than no email,
   * because the operator's side reports `delivered: true`.
   *
   * Public so `TenantProvisioningService` can hand the operator the identical
   * URL it emailed (H3's recovery path) instead of assembling a second one
   * that could drift from this.
   */
  signupInviteUrl(token: string): string | null {
    if (!this.appUrl) return null;
    return `${this.appUrl}/onboarding?token=${encodeURIComponent(token)}`;
  }

  /**
   * Invitation to self-provision a new workspace via `POST /tenants/signup`
   * (DEF-1). Distinct from `sendInvite` above, which invites a user *into* an
   * existing tenant — this invites someone to *create* one, and the link goes
   * to the onboarding wizard rather than accept-invite.
   */
  async sendTenantSignupInvite(params: {
    to: string;
    token: string;
    expiresAt: Date;
  }): Promise<{ delivered: boolean; reason?: string }> {
    const url = this.signupInviteUrl(params.token);
    if (!url) return this.refuseUnlinked(params.to, 'signup invite');
    const expiry = params.expiresAt.toUTCString();

    // The one genuinely unbranded email in the product: the recipient has no
    // tenant yet — they are being invited to create one — so there is no firm
    // to sign it for, and naming the platform to someone who was sold a
    // vertical product would be as wrong as it is on the other three.
    return this.send({
      to: params.to,
      subject: 'You are invited to create a workspace',
      text: [
        'You have been invited to create a workspace.',
        '',
        `Get started here: ${url}`,
        '',
        `This link can be used once and expires on ${expiry}.`,
        'If you were not expecting this invitation you can ignore this email.',
      ].join('\n'),
      html: this.layout(
        'You are invited to create a workspace',
        `<p>You have been invited to create a workspace.</p>
         ${this.actionButton(url, 'Create your workspace')}
         <p style="color:#6b7280;font-size:13px">This link can be used once and expires on ${expiry}.
            If you were not expecting this invitation you can ignore this email.</p>`,
        UNBRANDED_MAIL,
      ),
    });
  }

  /** Password-reset link. Same single-use token machinery as the invite. */
  async sendPasswordReset(params: {
    to: string;
    firstName?: string | null;
    /** The account holder's own tenant, resolved by the caller. */
    brand: MailBrand;
    token: string;
    expiresAt: Date;
  }): Promise<{ delivered: boolean; reason?: string }> {
    if (!this.appUrl) return this.refuseUnlinked(params.to, 'password reset');
    const url = `${this.appUrl}/reset-password?token=${params.token}`;
    const expiry = params.expiresAt.toUTCString();
    // "Reset your <firm> password" when the firm is known; a bare "Reset your
    // password" otherwise. The account is the firm's, not the platform's.
    const account = params.brand.name ? `${params.brand.name} ` : '';

    return this.send({
      to: params.to,
      from: this.fromFor(params.brand),
      subject: `Reset your ${account}password`,
      text: [
        `Hi${params.firstName ? ` ${params.firstName}` : ''},`,
        '',
        `We received a request to reset your ${account}password.`,
        '',
        `Reset it here: ${url}`,
        '',
        `This link can be used once and expires on ${expiry}.`,
        'If you did not request this, you can ignore this email — your password will not change.',
        ...this.signOff(params.brand),
      ].join('\n'),
      html: this.layout(
        'Reset your password',
        `<p>We received a request to reset your ${this.escapeHtml(account)}password.</p>
         ${this.actionButton(url, 'Reset password')}
         <p style="color:#6b7280;font-size:13px">This link can be used once and expires on ${expiry}.
            If you did not request this, ignore this email — your password will not change.</p>`,
        params.brand,
      ),
    });
  }
}
