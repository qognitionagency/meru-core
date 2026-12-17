import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { authenticator } from 'otplib';
import { IamService, MFA_CHALLENGE_MAX_ATTEMPTS } from './iam.service';

/**
 * Anton, staging review 2026-12-17 (HIGH 4).
 *
 * - A TOTP code could be replayed: nothing stored the last accepted step.
 * - The challenge token (`mfaPending`, 5 minutes) could be reused for any
 *   number of codes and any number of sessions.
 *
 * Now: `login` opens one challenge per sign-in (its `jti`, stored on the
 * user); each code attempt claims one of at most five on that challenge; a
 * correct code closes it and records its time step, and a step at or before
 * the last accepted one is refused. A newer sign-in replaces the challenge.
 *
 * The store here applies the same conditions as the SQL (which is checked
 * against a real Postgres separately); tagged statements keep it honest.
 */
describe('IamService MFA: single-use challenge, attempt cap, no code replay', () => {
  const SECRET = 'jwt-secret-for-spec';
  const TOTP = authenticator.generateSecret();
  const U = {
    id: 'u1',
    email: 'u1@acme.test',
    tenantId: 't1',
    roles: ['staff'],
    mfaEnabled: true,
  };

  function build() {
    const row: { attributes: Record<string, any> } = {
      attributes: { department: 'Ops' },
    };
    const sql: string[] = [];
    const userRepo: any = {
      findOne: jest.fn(async () => ({
        id: U.id,
        email: U.email,
        tenantId: U.tenantId,
        roles: U.roles,
        mfaEnabled: true,
        mfaSecret: TOTP,
      })),
      increment: jest.fn(async () => undefined),
      update: jest.fn(async () => undefined),
      query: jest.fn(async (q: string, p: any[]) => {
        sql.push(q);
        const tag = /mfa:(\w+)/.exec(q)?.[1];
        const [id, tenantId] = p;
        if (id !== U.id || tenantId !== U.tenantId) return [[], 0];
        const a = row.attributes;
        switch (tag) {
          case 'open':
            a.mfaChallenge = { jti: p[2], attempts: 0 };
            return [[], 1];
          case 'attempt':
            if (
              a.mfaChallenge?.jti !== p[2] ||
              (a.mfaChallenge.attempts ?? 0) >= p[3]
            )
              return [[], 0];
            a.mfaChallenge.attempts += 1;
            return [[], 1];
          case 'accept':
            if (a.mfaChallenge?.jti !== p[2] || (a.mfaLastStep ?? -1) >= p[3])
              return [[], 0];
            delete a.mfaChallenge;
            a.mfaLastStep = p[3];
            return [[], 1];
        }
        throw new Error(`unexpected SQL: ${q}`);
      }),
    };
    const jwt = new JwtService({ secret: SECRET });
    const iam = new IamService(
      userRepo,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      jwt,
      {} as any,
      {} as any,
    );
    // The session it mints is not this spec's concern.
    jest
      .spyOn(iam as any, 'issueSession')
      .mockResolvedValue({ access_token: 'a', refresh_token: 'r' });
    jest.spyOn(iam as any, 'buildAuthUser').mockResolvedValue({ id: U.id });
    return { iam, row, sql, jwt };
  }
  const challenge = async (iam: IamService) =>
    ((await iam.login(U as any)) as any).temporaryToken as string;
  const code = () => authenticator.generate(TOTP);
  const wrong = () => (code() === '000000' ? '111111' : '000000');

  it('login opens a challenge with a jti, stored on the user; the rest of attributes is kept', async () => {
    const { iam, row, jwt } = build();
    const t = await challenge(iam);
    const claims: any = jwt.verify(t);
    expect(claims).toMatchObject({
      sub: U.id,
      mfaPending: true,
      jti: expect.any(String),
    });
    expect(row.attributes).toEqual({
      department: 'Ops',
      mfaChallenge: { jti: claims.jti, attempts: 0 },
    });
  });

  it('a correct code signs in once; the same challenge cannot mint a second session', async () => {
    const { iam } = build();
    const t = await challenge(iam);
    await expect(iam.verifyMfaLogin(t, code())).resolves.toMatchObject({
      access_token: 'a',
    });
    const again = await iam.verifyMfaLogin(t, code()).catch((e) => e);
    expect(again).toBeInstanceOf(UnauthorizedException);
  });

  it('a code already accepted is refused on a NEW challenge (replay), with its own message', async () => {
    const { iam } = build();
    const c = code();
    await iam.verifyMfaLogin(await challenge(iam), c);
    const replay = await iam
      .verifyMfaLogin(await challenge(iam), c)
      .catch((e) => e);
    expect(replay).toBeInstanceOf(UnauthorizedException);
    expect(replay.message).toMatch(/already been used/);
  });

  it(`at most ${MFA_CHALLENGE_MAX_ATTEMPTS} attempts per challenge, then even the right code is refused`, async () => {
    expect(MFA_CHALLENGE_MAX_ATTEMPTS).toBe(5);
    const { iam } = build();
    const t = await challenge(iam);
    for (let i = 0; i < 5; i++) {
      await expect(iam.verifyMfaLogin(t, wrong())).rejects.toThrow(
        'Invalid MFA token',
      );
    }
    const sixth = await iam.verifyMfaLogin(t, code()).catch((e) => e);
    expect(sixth).toBeInstanceOf(UnauthorizedException);
    expect(sixth.message).toMatch(/Sign in again/);
  });

  it('a newer sign-in replaces the challenge: the older token is dead', async () => {
    const { iam } = build();
    const older = await challenge(iam);
    await challenge(iam);
    await expect(iam.verifyMfaLogin(older, code())).rejects.toThrow(
      /Sign in again/,
    );
  });

  it('a challenge signed before this change (no jti) is refused like any invalid challenge', async () => {
    const { iam, jwt } = build();
    const legacy = jwt.sign(
      { sub: U.id, mfaPending: true },
      { expiresIn: '5m' },
    );
    await expect(iam.verifyMfaLogin(legacy, code())).rejects.toThrow(
      'MFA challenge is invalid or expired',
    );
  });

  it("every statement names the user AND the user's tenant, and touches only the two MFA keys", async () => {
    const { iam, sql } = build();
    await iam.verifyMfaLogin(await challenge(iam), code());
    expect(sql).toHaveLength(3);
    for (const q of sql) {
      expect(q).toMatch(/WHERE id = \$1 AND "tenantId" = \$2/);
      expect(q).not.toMatch(/attributes\s*=\s*'\{\}'/);
    }
    expect(
      sql
        .join('\n')
        .match(/'\{?mfa\w+/g)
        ?.every((k) => /mfaChallenge|mfaLastStep/.test(k)),
    ).toBe(true);
  });
});
