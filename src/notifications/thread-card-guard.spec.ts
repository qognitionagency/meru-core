import { UnprocessableEntityException } from '@nestjs/common';
import { ThreadService } from './thread.service';
import { NotificationType } from './entities/notification.entity';

const VALID_VISA_PAN = '4111111111111111'; // published test PAN, never real

/**
 * ADR 0026 §4 attachment point 2 — `ThreadService.send`, gated on
 * `compliance.cardDataGuard.mode`. Scan runs BEFORE the row is created/saved.
 */
describe('ThreadService.send — PAN guard (ADR 0026 §4 attachment point 2)', () => {
  function build(mode: 'off' | 'warn' | 'block') {
    const saved: any[] = [];
    const repo = {
      create: (x: Record<string, any>) => x,
      save: (x: Record<string, any>) => {
        saved.push(x);
        return Promise.resolve({ ...x, id: 'n1' });
      },
      query: jest.fn(),
      findAndCount: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
    const cardDataGuard = {
      resolve: jest.fn(async () => ({ mode, redactExtraction: false })),
    };
    const service = new ThreadService(repo as any, cardDataGuard as any);
    return { service, saved };
  }

  it('mode: off — the scanner never runs, no cardGuardScan is written', async () => {
    const { service, saved } = build('off');

    const message = await service.send({
      tenantId: 't1',
      senderId: 'staff-1',
      channel: NotificationType.EMAIL,
      to: 'client@example.com',
      subject: 'Re: your matter',
      content: `Please note the card ${VALID_VISA_PAN}`,
      vertical: 'immigration',
    });

    expect(message.content).toContain(VALID_VISA_PAN);
    expect(saved[0].metadata.cardGuardScan).toBeUndefined();
  });

  it('mode: warn — the message saves, flagged, content unredacted', async () => {
    const { service, saved } = build('warn');

    const message = await service.send({
      tenantId: 't1',
      senderId: 'staff-1',
      channel: NotificationType.EMAIL,
      to: 'client@example.com',
      subject: 'Re: your matter',
      content: `Please note the card ${VALID_VISA_PAN}`,
      vertical: 'immigration',
    });

    expect(message.content).toContain(VALID_VISA_PAN);
    expect(saved[0].metadata.cardGuardScan).toMatchObject({ hit: true });
  });

  it('mode: block — the send is refused with 422 and nothing is saved', async () => {
    const { service, saved } = build('block');

    await expect(
      service.send({
        tenantId: 't1',
        senderId: 'staff-1',
        channel: NotificationType.EMAIL,
        to: 'client@example.com',
        subject: 'Re: your matter',
        content: `Please note the card ${VALID_VISA_PAN}`,
        vertical: 'immigration',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);

    expect(saved).toHaveLength(0);
  });

  it('mode: block — an ordinary message with no card-shaped text sends normally', async () => {
    const { service, saved } = build('block');

    const message = await service.send({
      tenantId: 't1',
      senderId: 'staff-1',
      channel: NotificationType.EMAIL,
      to: 'client@example.com',
      subject: 'Re: your matter',
      content: 'Your documents have been received, thank you.',
      vertical: 'immigration',
    });

    expect(message.content).toBe('Your documents have been received, thank you.');
    expect(saved[0].metadata.cardGuardScan).toMatchObject({ hit: false });
  });

  // Owen's FIX (2026-12-17): `metadata` is spread from the caller, and the
  // server's own scan was only written over it when the mode was not `off`.
  // Under `off` a caller-forged `cardGuardScan: { hit: false }` was stored as
  // if the guard had run and found nothing — §7.3's failure in one key.
  it.each(['off', 'warn', 'block'] as const)(
    'mode: %s — a caller-supplied metadata.cardGuardScan is never stored as-is',
    async (mode) => {
      const { service, saved } = build(mode);
      const forged = { version: 'forged', ranAt: '2000-01-01T00:00:00.000Z', hit: false };

      await service.send({
        tenantId: 't1',
        senderId: 'staff-1',
        channel: NotificationType.EMAIL,
        to: 'client@example.com',
        subject: 'Re: your matter',
        content: 'Your documents have been received, thank you.',
        vertical: 'immigration',
        metadata: { cardGuardScan: forged, recipientId: 'person-1' },
      });

      expect(saved[0].metadata.cardGuardScan).not.toEqual(forged);
      if (mode === 'off') expect(saved[0].metadata.cardGuardScan).toBeUndefined();
      else expect(saved[0].metadata.cardGuardScan.version).not.toBe('forged');
      // Every other caller metadata key still passes through.
      expect(saved[0].metadata.recipientId).toBe('person-1');
    },
  );
});
