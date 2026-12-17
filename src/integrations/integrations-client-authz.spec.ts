import 'reflect-metadata';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { IntegrationsController } from './integrations.controller';
import { AdapterAccessService } from './services/adapter-access.service';

/**
 * Anton, second gate: routes with no `@Roles` let any token through, a
 * `client`'s included.
 *
 * - Filing a Suspicious Transaction Report with a regulator, booking or
 *   editing a trade instrument, and changing the vessel watchlist are staff
 *   work: staff and above. A tenant whose module grant predates the GRC
 *   vocabulary passes `ModuleEntitlementGuard` ungated (by design), so the
 *   role is the only thing that kept an ImmiStack client out of these writes.
 * - The READS stay open, deliberately, for now: GovernanceX shows meru-core's
 *   `client` role as its `VIEWER` user (governancex/lib/api/services/
 *   users.service.ts), so gating them would cut every GovX viewer off the
 *   vessel and trade screens. An open product decision, recorded in
 *   AGENTS.md §8.1 — this spec pins today's answer so a change is deliberate.
 */
describe('integrations — client-role reach', () => {
  const guard = new PolicyGuard(new Reflector(), {} as any, {} as any);
  const as = (roles: string[], handler: (...a: any[]) => unknown) =>
    guard.canActivate({
      getHandler: () => handler,
      getClass: () => IntegrationsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }),
    } as any);
  const p = IntegrationsController.prototype;

  it.each([
    ['POST /integrations/ae/str', p.aeFileSTR],
    ['POST /integrations/sa/str', p.saFileSTR],
    ['POST /integrations/qa/str', p.qaFileSTR],
    ['POST /integrations/bh/str', p.bhFileSTR],
    ['POST /integrations/trade', p.createTrade],
    ['PATCH /integrations/trade/:id', p.updateTrade],
    ['PUT /integrations/trade/:id', p.replaceTrade],
    ['POST /integrations/vessel/watchlist', p.addVessel],
    ['DELETE /integrations/vessel/watchlist/:id', p.removeVessel],
  ])('%s refuses a client token and admits staff and firm_admin', async (_n, h) => {
    await expect(as([PlatformRole.CLIENT], h)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(as([PlatformRole.STAFF], h)).resolves.toBe(true);
    await expect(as([PlatformRole.FIRM_ADMIN], h)).resolves.toBe(true);
  });

  it.each([
    ['GET /integrations/vessel', p.listVessels],
    ['GET /integrations/vessel/alerts', p.listVesselAlerts],
    ['GET /integrations/trade', p.listTrade],
    ['GET /integrations/trade/:id', p.getTrade],
  ])('%s stays open to a client token (GovX VIEWER) — open product decision', async (_n, h) => {
    await expect(as([PlatformRole.CLIENT], h)).resolves.toBe(true);
  });
});

/**
 * Anton, staging review 2026-12-17 (HIGH 1): every regulator call route had no
 * `@Roles`, and `AdapterAccessService.require` said "the role guard upstream is
 * their gate" when there was none. A client token could run a visa-status or
 * an entitlement check on anyone. Staff and above now, at the guard AND in
 * `require` (one place every regulator call passes), and each call writes an
 * audit row naming who, which adapter and which route, never the identifiers
 * sent or the regulator's answer.
 *
 * The four GRC regulatory-update FEEDS stay open to a client token (GovX shows
 * meru-core's `client` as its VIEWER, as for the vessel and trade reads above):
 * they send no subject to the regulator. They are still audited.
 */
describe('integrations — regulator calls are staff-and-above (Anton HIGH 1)', () => {
  const guard = new PolicyGuard(new Reflector(), {} as any, {} as any);
  const as = (roles: string[], handler: (...a: any[]) => unknown) =>
    guard.canActivate({
      getHandler: () => handler,
      getClass: () => IntegrationsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }),
    } as any);
  const p = IntegrationsController.prototype as any;

  const SUBJECT_CALLS = [
    'auVisaStatus', 'auApplicationStatus', 'auSponsorValidation', 'auVevoCheck',
    'caVisaStatus', 'caApplicationStatus', 'caEmployerValidation',
    'ukVisaStatus', 'ukApplicationStatus', 'ukSponsorValidation', 'ukRightToWork',
    'nzVisaStatus', 'nzApplicationStatus', 'nzEmployerValidation', 'nzVisaView',
    'aeScreening', 'aeVerifyEntity', 'saScreening', 'saVerifyEntity',
    'qaScreening', 'qaVerifyEntity', 'bhScreening', 'bhVerifyEntity',
  ];

  it.each(SUBJECT_CALLS)('%s: a client token gets the standard 403; staff and firm_admin pass', async (name) => {
    await expect(as([PlatformRole.CLIENT], p[name])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(as([PlatformRole.STAFF], p[name])).resolves.toBe(true);
    await expect(as([PlatformRole.FIRM_ADMIN], p[name])).resolves.toBe(true);
  });

  it.each(['aeRegulatoryUpdates', 'saRegulatoryUpdates', 'qaRegulatoryUpdates', 'bhRegulatoryUpdates'])(
    '%s (a feed, no subject) stays open to a client token (GovX VIEWER)',
    async (name) => {
      await expect(as([PlatformRole.CLIENT], p[name])).resolves.toBe(true);
    },
  );

  describe('AdapterAccessService.require', () => {
    const build = (auditFails = false) => {
      const logEvent = jest.fn(async () => {
        if (auditFails) throw new Error('audit down');
        return {};
      });
      const getAdapter = jest.fn(() => ({ adapterId: 'au-home-affairs' }));
      const svc = new AdapterAccessService(
        { findOne: async () => ({ enabled: true }) } as any,
        { getAdapter } as any,
        { logEvent } as any,
      );
      return { svc, logEvent, getAdapter };
    };
    const req = (roles: string[]) =>
      ({
        user: { id: 'u1', email: 'u1@firm.test', tenantId: 't1', roles },
        tenantVertical: 'immigration',
        method: 'POST',
        route: { path: '/integrations/au/vevo-check' },
        url: '/integrations/au/vevo-check?passportNumber=PA1234567',
      }) as any;

    it('refuses a client even if a route forgets @Roles, before any adapter or audit', async () => {
      const { svc, logEvent, getAdapter } = build();
      await expect(svc.require(req([PlatformRole.CLIENT]), 'au-home-affairs')).rejects.toBeInstanceOf(ForbiddenException);
      expect(getAdapter).not.toHaveBeenCalled();
      expect(logEvent).not.toHaveBeenCalled();
    });

    it('audits each staff call: who, adapter, route pattern; no identifiers, no result', async () => {
      const { svc, logEvent } = build();
      await svc.require(req([PlatformRole.STAFF]), 'au-home-affairs');
      expect(logEvent).toHaveBeenCalledTimes(1);
      const row = (logEvent.mock.calls[0] as any[])[0];
      expect(row).toMatchObject({
        tenantId: 't1',
        userId: 'u1',
        entityType: 'regulator_adapter',
        entityId: 'au-home-affairs',
        context: { event: 'regulator.call', adapterId: 'au-home-affairs', route: 'POST /integrations/au/vevo-check' },
      });
      expect(JSON.stringify(row)).not.toContain('PA1234567');
    });

    it('no audit row, no regulator call: 503', async () => {
      const { svc, getAdapter } = build(true);
      await expect(svc.require(req([PlatformRole.STAFF]), 'au-home-affairs')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(getAdapter).not.toHaveBeenCalled();
    });

    it('a feed admits a client reader, and is audited', async () => {
      const { svc, logEvent } = build();
      await svc.require(req([PlatformRole.CLIENT]), 'au-home-affairs', { feed: true });
      expect(logEvent).toHaveBeenCalledTimes(1);
    });
  });
});
