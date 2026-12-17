import { MailService } from './mail.service';

/**
 * The recipient address is personal data and never goes into a log line in
 * full (persona rule; the `[mail-link-unconfigured]` line was masked in the
 * previous round). Every remaining `send()` line — not configured, rejected
 * by Resend, sent, and thrown — now carries `maskEmail(to)` only.
 */
describe('MailService.send masks the recipient in every log line', () => {
  const TO = 'jane.citizen@example.test';
  const message = { to: TO, subject: 'Reset your password', text: 'body' };

  function make(resend: unknown) {
    const service = new MailService({ get: () => undefined } as never);
    (service as any).resend = resend;
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn((service as any).logger, level).mockImplementation(() => undefined),
    );
    const lines = () => spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' ')));
    return { service, lines };
  }

  function expectMasked(lines: string[]) {
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).not.toContain(TO);
      expect(l).not.toContain('jane.citizen');
    }
    expect(lines.join(' ')).toContain('j***@example.test');
  }

  it('not configured', async () => {
    const { service, lines } = make(null);
    expect((await service.send(message)).delivered).toBe(false);
    expectMasked(lines());
  });

  it('rejected by Resend', async () => {
    const { service, lines } = make({
      emails: { send: async () => ({ data: null, error: { name: 'validation_error', message: 'refused' } }) },
    });
    expect((await service.send(message)).delivered).toBe(false);
    expectMasked(lines());
  });

  it('sent', async () => {
    const { service, lines } = make({
      emails: { send: async () => ({ data: { id: 'm-1' }, error: null }) },
    });
    expect((await service.send(message)).delivered).toBe(true);
    expectMasked(lines());
  });

  it('thrown', async () => {
    const { service, lines } = make({
      emails: { send: async () => { throw new Error('ECONNRESET'); } },
    });
    expect((await service.send(message)).delivered).toBe(false);
    expectMasked(lines());
  });
});
