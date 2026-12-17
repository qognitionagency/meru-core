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
 * whether a person was a user of some other firm on the platform. What
 * stays, accepted by both ADRs: a 409 still says the address is registered
 * somewhere, because `users.email` is globally unique.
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
      { count: jest.fn(async () => 0) } as any, // invite rate limit: under it
      {} as any,
      { sendInvite: jest.fn() } as any,
      { logEvent: jest.fn(async () => ({})) } as any,
    );
    return { service, userRepo };
  }

  async function refusal(service: IamService, email: string) {
    try {
      await service.inviteUser(
        F1,
        { email, role: PlatformRole.STAFF },
        F1_ADMIN,
        [PlatformRole.FIRM_ADMIN],
      );
    } catch (err) {
      return err;
    }
    throw new Error(`expected inviting ${email} to be refused`);
  }

  it('refuses an address held only in another firm exactly as one held in the caller\'s own', async () => {
    const { service } = build();

    const foreign = await refusal(service, 'someone@f2.test');
    const own = await refusal(service, 'colleague@f1.test');

    expect(foreign).toBeInstanceOf(ConflictException);
    expect(own).toBeInstanceOf(ConflictException);
    expect((foreign as ConflictException).getResponse()).toEqual(
      (own as ConflictException).getResponse(),
    );
  });

  it('never names "tenant", "platform" or another firm in the refusal', async () => {
    const { service } = build();
    const foreign = (await refusal(service, 'someone@f2.test')) as ConflictException;
    expect(JSON.stringify(foreign.getResponse())).not.toMatch(
      /tenant|platform|f2|another/i,
    );
  });
});
