import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { VacService } from './vac.service';
import { fakePacks, sameRepoTransactions } from './vac-fakes.forspec';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { UserStatus } from '../iam/entities/user.entity';
import type { Actor } from '../common/access';

const ACCEPTED_SHA = 'a'.repeat(64);
const VALID_VISA_PAN = '4111111111111111'; // published test PAN, never real

describe('VacService.recordCardAuthority / revokeCardAuthority — ADR 0026 §3/§4', () => {
  const T = 'tenant-1';
  const CASE_ID = 'case-1';
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };

  function build(opts: {
    cardDataGuardMode?: 'off' | 'warn' | 'block';
    acceptances?: Array<Record<string, unknown>>;
    vacCardAuthority?: Record<string, unknown> | null;
    users?: Array<{ id: string; tenantId: string; status: UserStatus }>;
  } = {}) {
    const entity: any = {
      id: CASE_ID,
      tenantId: T,
      type: 'case',
      assignedTo: null,
      subjectEmail: null,
      verticalAttributes: {
        acceptances: opts.acceptances ?? [
          { subject: 'vac_card_authority', documentSha256: ACCEPTED_SHA },
        ],
        ...(opts.vacCardAuthority !== undefined
          ? { vacCardAuthority: opts.vacCardAuthority }
          : {}),
      },
    };

    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        where.id === CASE_ID && where.tenantId === T ? entity : null,
      ),
      save: jest.fn(async (e: any) => e),
    };

    const access = new CrmAccessService();
    const documentAccess = new DocumentAccessService({} as any, {} as any, {} as any);
    const tasks = { createTask: jest.fn() };
    const audit = { logUpdate: jest.fn(async () => undefined), logEvent: jest.fn(async () => undefined) };
    const documentRepo = { findOne: jest.fn() };
    // `recordCardAuthority` resolves `authorisedUserId` to an ACTIVE user in
    // THIS tenant (2026-09-17 Anton pass). The mock honours all three `where`
    // keys, so a lookup that dropped the tenant or status filter would find
    // nobody here rather than be waved through.
    const seededUsers = opts.users ?? [
      { id: 'staff-1', tenantId: T, status: UserStatus.ACTIVE },
    ];
    const users = {
      find: jest.fn(async () => []),
      findOne: jest.fn(async ({ where }: any) =>
        seededUsers.find(
          (u) =>
            u.id === where.id &&
            u.tenantId === where.tenantId &&
            u.status === where.status,
        ) ?? null,
      ),
    };

    const mode = opts.cardDataGuardMode ?? 'off';
    // `VacService` takes `CardDataGuardService` (ADR 0026 §4/§15), not the
    // pack service — same mock shape as the sibling VAC specs.
    const cardDataGuard = {
      resolve: jest.fn(async () => ({ mode, redactExtraction: false })),
    };

    Object.assign(entityRepo, sameRepoTransactions(entityRepo));
    const service = new VacService(
      entityRepo as any,
      documentRepo as any,
      users as any,
      access,
      documentAccess,
      tasks as any,
      audit as any,
      cardDataGuard as any,
      fakePacks() as any,
    );

    return { service, entity, audit, entityRepo };
  }

  const validDto = {
    brand: 'visa',
    last4: '1234',
    maxAmountMinor: 145000,
    currency: 'AUD',
    purpose: 'Subclass 482 application charge',
    authorisedUserId: 'staff-1',
    acceptanceSha256: ACCEPTED_SHA,
  };

  describe('recordCardAuthority', () => {
    it('refuses when no acceptance record matches — 409', async () => {
      const { service, audit } = build({ acceptances: [] });

      await expect(
        service.recordCardAuthority(T, CASE_ID, staff, validDto as any, 'immigration'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(audit.logUpdate).not.toHaveBeenCalled();
    });

    it('refuses when the acceptance is for a different subject', async () => {
      const { service } = build({
        acceptances: [{ subject: 'cost_agreement', documentSha256: ACCEPTED_SHA }],
      });
      await expect(
        service.recordCardAuthority(T, CASE_ID, staff, validDto as any, 'immigration'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('records the authority when a matching acceptance exists', async () => {
      const { service } = build();
      const result = await service.recordCardAuthority(T, CASE_ID, staff, validDto as any, 'immigration');
      expect(result.vacCardAuthority.brand).toBe('visa');
      expect(result.vacCardAuthority.last4).toBe('1234');
      expect(result.vacCardAuthority.revokedAt).toBeNull();
    });

    it.each([
      ['does not exist', []],
      ['is in another tenant', [{ id: 'staff-1', tenantId: 'tenant-2', status: UserStatus.ACTIVE }]],
      ['is not active', [{ id: 'staff-1', tenantId: T, status: UserStatus.INACTIVE }]],
    ])(
      'refuses with 404 when authorisedUserId %s — nothing saved, nothing audited',
      async (_label, seeded) => {
        const { service, audit, entityRepo } = build({ users: seeded as any });

        await expect(
          service.recordCardAuthority(T, CASE_ID, staff, validDto as any, 'immigration'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(entityRepo.save).not.toHaveBeenCalled();
        expect(audit.logUpdate).not.toHaveBeenCalled();
        expect(audit.logEvent).not.toHaveBeenCalled();
      },
    );

    it('mode: block — a PAN-shaped purpose is refused with 422 and writes ZERO audit rows', async () => {
      const { service, audit } = build({ cardDataGuardMode: 'block' });

      await expect(
        service.recordCardAuthority(
          T,
          CASE_ID,
          staff,
          { ...validDto, purpose: `Charge to ${VALID_VISA_PAN}` } as any,
          'immigration',
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(audit.logUpdate).not.toHaveBeenCalled();
      expect(audit.logEvent).not.toHaveBeenCalled();
    });

    it('mode: block — the acceptance precondition is never reached when the scan already refused (scan runs first)', async () => {
      // No matching acceptance AND a PAN-shaped purpose — if the acceptance
      // check ran first it would throw ConflictException (409); the scan
      // must run first per §4's ordering rule, so this is 422.
      const { service } = build({ cardDataGuardMode: 'block', acceptances: [] });

      await expect(
        service.recordCardAuthority(
          T,
          CASE_ID,
          staff,
          { ...validDto, purpose: `Charge to ${VALID_VISA_PAN}` } as any,
          'immigration',
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });

    it('mode: warn — a PAN-shaped purpose is accepted (write proceeds, not redacted) and the hit is flagged in the audit context', async () => {
      const { service, audit } = build({ cardDataGuardMode: 'warn' });

      const result = await service.recordCardAuthority(
        T,
        CASE_ID,
        staff,
        { ...validDto, purpose: `Charge to ${VALID_VISA_PAN}` } as any,
        'immigration',
      );

      // "warn" means save AND flag — attachment points 4/5 are never
      // redacted, only comment/message bodies and document extraction are
      // (§4's attachment-point table).
      expect(result.vacCardAuthority.purpose).toBe(`Charge to ${VALID_VISA_PAN}`);
      expect(audit.logUpdate).toHaveBeenCalledWith(
        T,
        'staff-1',
        'case',
        CASE_ID,
        expect.any(Object),
        expect.any(Object),
        expect.objectContaining({
          event: 'vac.card_authority.recorded',
          cardGuardScan: expect.objectContaining({ hit: true }),
        }),
      );
    });

    it('mode: off — the scanner never runs at all', async () => {
      const { service } = build({ cardDataGuardMode: 'off' });
      // Even a PAN-shaped purpose sails through when the pack has not opted in.
      const result = await service.recordCardAuthority(
        T,
        CASE_ID,
        staff,
        { ...validDto, purpose: `Charge to ${VALID_VISA_PAN}` } as any,
        'immigration',
      );
      expect(result.vacCardAuthority.purpose).toBe(`Charge to ${VALID_VISA_PAN}`);
    });

    it('default expiry is min(lodgement, capturedAt + 30 days)', async () => {
      const { service, entity } = build();
      entity.verticalAttributes.matter = { lodgedAt: new Date(Date.now() + 5 * 86400_000).toISOString() };

      const result = await service.recordCardAuthority(T, CASE_ID, staff, validDto as any, 'immigration');
      const expiresAt = new Date(result.vacCardAuthority.expiresAt as string);
      const fiveDaysOut = new Date(Date.now() + 5 * 86400_000);
      expect(Math.abs(expiresAt.getTime() - fiveDaysOut.getTime())).toBeLessThan(5000);
    });
  });

  describe('revokeCardAuthority', () => {
    it('refuses when no authority is recorded — 409', async () => {
      const { service } = build({ vacCardAuthority: null });
      await expect(
        service.revokeCardAuthority(T, CASE_ID, staff, { reason: 'Client no longer wants card payment' }, 'immigration'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses when already revoked — 409', async () => {
      const { service } = build({
        vacCardAuthority: { brand: 'visa', last4: '1234', revokedAt: '2026-01-01T00:00:00Z', revokedBy: 'staff-0', revocationReason: 'prior reason here' },
      });
      await expect(
        service.revokeCardAuthority(T, CASE_ID, staff, { reason: 'Client no longer wants card payment' }, 'immigration'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('revokes an active authority, preserving the reference fields', async () => {
      const { service } = build({
        vacCardAuthority: { brand: 'visa', last4: '1234', maxAmountMinor: 100, currency: 'AUD', revokedAt: null, revokedBy: null, revocationReason: null },
      });

      const result = await service.revokeCardAuthority(
        T,
        CASE_ID,
        staff,
        { reason: 'Client requested cancellation of card authority' },
        'immigration',
      );

      expect(result.vacCardAuthority.revokedAt).not.toBeNull();
      expect(result.vacCardAuthority.revokedBy).toBe('staff-1');
      expect(result.vacCardAuthority.brand).toBe('visa'); // not deleted, evidence the firm acted correctly
    });

    it('mode: block — a PAN-shaped reason is refused with 422 and writes ZERO audit rows', async () => {
      const { service, audit } = build({
        cardDataGuardMode: 'block',
        vacCardAuthority: { brand: 'visa', last4: '1234', revokedAt: null, revokedBy: null, revocationReason: null },
      });

      await expect(
        service.revokeCardAuthority(
          T,
          CASE_ID,
          staff,
          { reason: `Client asked us to stop using ${VALID_VISA_PAN}` },
          'immigration',
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(audit.logUpdate).not.toHaveBeenCalled();
      expect(audit.logEvent).not.toHaveBeenCalled();
    });
  });
});
