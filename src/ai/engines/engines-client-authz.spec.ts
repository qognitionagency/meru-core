import 'reflect-metadata';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PolicyGuard } from '../../iam/guards/policy.guard';
import { PlatformRole } from '../../iam/enums/platform-role.enum';
import { EnginesController } from './engines.controller';

/**
 * Anton, staging review 2026-12-17 (HIGH 1): `POST /engines/screening`,
 * `/engines/doc-intel`, `/engines/radar/scan` and `/engines/scoring/:modelKey`
 * had no role decision, so a client token could screen any name, run document
 * extraction, trigger a platform-wide radar scan and score any data. Staff and
 * above now. ImmiStack's and GovernanceX's staff screens keep working (staff
 * and firm_admin pass). Each screening writes an audit row: who, which record
 * (when the request names one), never the name screened or the result.
 *
 * GovernanceX shows meru-core's `client` as its VIEWER: a VIEWER can no longer
 * run a screening. The two read routes (watchlist status, the scoring model
 * list) stay open.
 */
describe('engines — client-role reach (Anton HIGH 1)', () => {
  const guard = new PolicyGuard(new Reflector(), {} as any, {} as any);
  const as = (roles: string[], handler: (...a: any[]) => unknown) =>
    guard.canActivate({
      getHandler: () => handler,
      getClass: () => EnginesController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }),
    } as any);
  const p = EnginesController.prototype as any;

  it.each(['screen', 'processDocument', 'radarScan', 'score'])(
    '%s: a client token gets the standard 403; staff and firm_admin pass',
    async (name) => {
      await expect(as([PlatformRole.CLIENT], p[name])).rejects.toBeInstanceOf(ForbiddenException);
      await expect(as([PlatformRole.STAFF], p[name])).resolves.toBe(true);
      await expect(as([PlatformRole.FIRM_ADMIN], p[name])).resolves.toBe(true);
    },
  );

  it.each(['watchlistStatus', 'listScoringModels'])('%s stays open (a read of configuration)', async (name) => {
    await expect(as([PlatformRole.CLIENT], p[name])).resolves.toBe(true);
  });

  describe('POST /engines/screening is audited before it runs', () => {
    const build = (auditFails = false) => {
      const screen = jest.fn(async () => ({ hits: [{ matchName: 'SECRET HIT' }], listsLoaded: true }));
      const logEvent = jest.fn(async () => {
        if (auditFails) throw new Error('audit down');
        return {};
      });
      const ctrl = new EnginesController(
        { screen } as any, {} as any, {} as any, {} as any, {} as any,
        { record: async () => undefined } as any, {} as any, { logEvent } as any,
      );
      return { ctrl, screen, logEvent };
    };
    const req = { user: { id: 'staff-1', email: 's@firm.test', tenantId: 't1', roles: ['staff'] } } as any;
    const dto = { entityId: 'rec-1', entityName: 'Jane Applicant', entityType: 'individual', screeningTypes: ['sanctions'] } as any;

    it('who and which record; not the name screened, not the result', async () => {
      const { ctrl, logEvent } = build();
      await ctrl.screen(req, dto);
      const row = (logEvent.mock.calls[0] as any[])[0];
      expect(row).toMatchObject({
        tenantId: 't1',
        userId: 'staff-1',
        entityType: 'screening',
        entityId: 'rec-1',
        context: { event: 'screening.run', recordId: 'rec-1', engine: 'screening' },
      });
      expect(JSON.stringify(row)).not.toMatch(/Jane Applicant|SECRET HIT/);
    });

    it('no audit row, no screening: 503', async () => {
      const { ctrl, screen } = build(true);
      await expect(ctrl.screen(req, dto)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(screen).not.toHaveBeenCalled();
    });
  });
});
