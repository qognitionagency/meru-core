import { MailService, inviteUrlFor } from './mail.service';
import { UNBRANDED_MAIL } from './mail-brand';

/**
 * Partner-journey simulation on dev: invite and reset links built by the DEV
 * API pointed at the PRODUCTION app, because `MailService` fell back to a
 * hard-coded production host whenever `APP_URL` was unset.
 *
 * A missing setting must never silently produce a production link. The
 * builder now reads `APP_URL` only, and fails closed: no link, no email
 * carrying a link, and a configuration error that names the variable.
 */
describe('MailService — emailed links come from APP_URL only, and fail closed', () => {
  const make = (env: Record<string, string | undefined>) => {
    const service = new MailService({ get: (k: string) => env[k] } as never);
    const send = jest
      .spyOn(service, 'send')
      .mockResolvedValue({ delivered: true });
    return { service, send };
  };
  const expiresAt = new Date('2027-01-01T00:00:00Z');

  describe('APP_URL unset', () => {
    it('builds no link — never a production default', () => {
      const { service } = make({});
      expect(service.appUrl).toBeNull();
      expect(service.signupInviteUrl('tok')).toBeNull();
      expect(inviteUrlFor(service.appUrl, 'tok')).toBeNull();
    });

    it('names the variable in the configuration error', () => {
      const { service } = make({});
      expect(service.linkConfigError()).toMatch(/APP_URL/);
    });

    it.each([
      ['sendInvite', (s: MailService) =>
        s.sendInvite({ to: 'a@x.test', inviterName: 'A', tenantName: 'T', brand: UNBRANDED_MAIL, token: 'tok', expiresAt })],
      ['sendPasswordReset', (s: MailService) =>
        s.sendPasswordReset({ to: 'a@x.test', brand: UNBRANDED_MAIL, token: 'tok', expiresAt })],
      ['sendTenantSignupInvite', (s: MailService) =>
        s.sendTenantSignupInvite({ to: 'a@x.test', token: 'tok', expiresAt })],
      ['sendWelcome', (s: MailService) =>
        s.sendWelcome({ to: 'a@x.test', tenantName: 'T', tenantSlug: 't', brand: UNBRANDED_MAIL, plan: 'free' })],
    ])('%s sends nothing and reports why', async (_name, run) => {
      const { service, send } = make({});
      const result = await run(service);
      expect(send).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(result.reason).toMatch(/APP_URL/);
    });
  });

  it('the refusal log line carries no recipient address, only a masked form', async () => {
    const { service } = make({});
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await service.sendPasswordReset({ to: 'jane.citizen@example.test', brand: UNBRANDED_MAIL, token: 'tok', expiresAt });
    const lines = error.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('[mail-link-unconfigured]'))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain('jane.citizen@example.test');
      expect(l).not.toContain('jane.citizen');
      expect(l).not.toContain('tok');
    }
    expect(lines.join(' ')).toContain('j***@example.test');
  });

  describe('APP_URL set', () => {
    it('builds every link on the configured base, trailing slash dropped', async () => {
      const { service, send } = make({ APP_URL: 'https://immistack-dev.onrender.com/' });
      expect(service.appUrl).toBe('https://immistack-dev.onrender.com');
      expect(service.linkConfigError()).toBeNull();
      expect(service.signupInviteUrl('tok')).toBe(
        'https://immistack-dev.onrender.com/onboarding?token=tok',
      );
      await service.sendPasswordReset({ to: 'a@x.test', brand: UNBRANDED_MAIL, token: 'tok', expiresAt });
      const [message] = send.mock.calls[0];
      expect(message.text).toContain('https://immistack-dev.onrender.com/reset-password?token=tok');
      expect(`${message.text}${message.html}`).not.toContain('app.immistack.com');
    });

    it.each(['app.immistack.com', 'ftp://x.test', 'not a url', '   '])(
      'a value that is not an absolute http(s) URL (%j) is treated as unset',
      (value) => {
        const { service } = make({ APP_URL: value });
        expect(service.appUrl).toBeNull();
        expect(service.linkConfigError()).toMatch(/APP_URL/);
      },
    );
  });

  it('no production host is hard-coded in the link builder', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, 'mail.service.ts'), 'utf8');
    expect(src).not.toMatch(/\?\?\s*'https:\/\//);
    expect(src).not.toMatch(/['"`]https:\/\/app\.immistack\.com/);
  });
});
