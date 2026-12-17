import { ConflictException } from '@nestjs/common';
import { IamService } from './iam.service';
import { PlatformRole } from './enums/platform-role.enum';
import { UserStatus } from './entities/user.entity';

/**
 * ADR 0028 C11, Release 0, §7 row 43 — "F1 admin invites an email that
 * exists only in F2: the response does not reveal it". Also ADR 0023
 * D14.C3 (one 409 message).
 *
 * `inviteUser` answered "already exists in this tenant" for an address in
 * the caller's own firm and "already registered on the platform" for one in
 * any other. A `firm_admin` could therefore test, one address at a time,
 * whether a person was a user of some other firm on the platform. The
 * residual both ADRs accepted (one 409 still said "registered somewhere") was
 * closed on 2026-12-17: another firm's address now gets a new-invite answer.
 */
describe('IamService.inviteUser — no cross-tenant membership oracle (ADR 0028 row 43)', () => {
  const F1 = 'tenant-f1';
  const F2 = 'tenant-f2';
  const F1_ADMIN = { id: 'f1-admin', name: 'admin@f1.test' };

  function build() {
    const users: Array<Record<string, any>> = [
      {
        id: 'in-f1',
        tenantId: F1,
        email: 'colleague@f1.test',
        roles: [PlatformRole.STAFF],
        status: UserStatus.ACTIVE,
      },
      {
        id: 'in-f2',
        tenantId: F2,
        email: 'someone@f2.test',
        roles: [PlatformRole.CLIENT],
        status: UserStatus.ACTIVE,
      },
    ];
    const userRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const match = users.find((u) =>
          where.email !== undefined
            ? u.email === where.email
            : u.id === where.id,
        );
        return match ? { ...match } : null;
      }),
      insert: jest.fn(),
      save: jest.fn(),
      create: jest.fn((x: any) => x),
    };
    const service = new IamService(
      userRepo as any,
      { findOne: jest.fn(async () => ({ id: F1, name: 'F1' })) } as any,
      {} as any,
      {} as any,
      {} as any,
      // Invite rate limit: under it. The cross-firm answer writes one spent token (counted).
      { count: jest.fn(async () => 0), create: (x: any) => x, save: jest.fn(async (x: any) => x) } as any,
      {} as any,
      { sendInvite: jest.fn(), appUrl: 'https://app.example.test' } as any,
      { logEvent: jest.fn(async () => ({})) } as any,
    );
    return { service, userRepo };
  }

  const inviteAs = (service: IamService, email: string) =>
    service.inviteUser(F1, { email, role: PlatformRole.STAFF }, F1_ADMIN, [PlatformRole.FIRM_ADMIN]);

  // Anton, staging review 2026-12-17: the single 409 still said "registered
  // somewhere". An address held only by another firm is now answered as a new
  // invite; only the caller's own firm gets the 409.
  it("an address held only in another firm is answered as a new invite, not refused", async () => {
    const { service, userRepo } = build();
    const out = await inviteAs(service, 'someone@f2.test');
    expect(out).toMatchObject({ email: 'someone@f2.test', status: UserStatus.INVITED });
    expect(out.id).not.toBe('in-f2');
    expect(userRepo.insert).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toMatch(/tenant-f2|in-f2/);
  });

  it("an address in the caller's own firm is still the one 409, naming no tenant or platform", async () => {
    const { service } = build();
    const own = await inviteAs(service, 'colleague@f1.test').catch((e) => e);
    expect(own).toBeInstanceOf(ConflictException);
    expect(JSON.stringify((own as ConflictException).getResponse())).not.toMatch(/tenant|platform|f2|another/i);
  });
});
