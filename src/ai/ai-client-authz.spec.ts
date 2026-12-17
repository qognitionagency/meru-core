import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PolicyGuard } from '../iam/guards/policy.guard';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import { AiController } from './ai.controller';

/**
 * Anton, second gate (HIGH, both):
 *
 * - `GET /ai/search` ranks EVERY embedding in the tenant
 *   (`AiService.semanticSearch` reads `{ tenantId }` alone) and returns the
 *   rows — so a `client` token could pull text derived from any applicant's
 *   records.
 * - `POST /ai/embeddings` lets the caller write rows into that same store,
 *   with a caller-chosen `resourceId`, which then surface in staff searches.
 *
 * Both are staff and above. No frontend calls either (meru-core-fe grepped).
 * `POST /ai/execute` stays open: the ImmiStack client portal's assistant
 * (`app/client/assistant`) calls it.
 */
describe('AI routes — client-role reach', () => {
  const guard = new PolicyGuard(new Reflector(), {} as any, {} as any);
  const as = (roles: string[], handler: (...a: any[]) => unknown) =>
    guard.canActivate({
      getHandler: () => handler,
      getClass: () => AiController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }),
    } as any);
  const p = AiController.prototype;

  it.each([
    ['GET /ai/search', p.semanticSearch],
    ['POST /ai/embeddings', p.createEmbedding],
  ])('%s refuses a client token and admits staff and firm_admin', async (_n, h) => {
    await expect(as([PlatformRole.CLIENT], h)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(as([PlatformRole.STAFF], h)).resolves.toBe(true);
    await expect(as([PlatformRole.FIRM_ADMIN], h)).resolves.toBe(true);
  });

  it('POST /ai/execute stays open to a client — the client-portal assistant uses it', async () => {
    await expect(as([PlatformRole.CLIENT], p.execute)).resolves.toBe(true);
  });
});

/**
 * Anton, staging review 2026-12-17 (MEDIUM 8): a body `vertical` used to win
 * over the tenant's, so any caller could run another vertical's prompts (and
 * `analyze-entity` defaulted to one named vertical). The vertical is the
 * tenant's, as PolicyGuard resolved it; the body's is ignored.
 */
describe('AI routes — the vertical is the tenant\'s, never the body\'s', () => {
  const build = () => {
    const ai = { execute: jest.fn(async (x: any) => x), analyzeEntity: jest.fn(async (...a: any[]) => a) };
    return { ai, ctl: new AiController(ai as any) };
  };
  const req = (tenantVertical: string | undefined) =>
    ({ user: { id: 'u', tenantId: 't1', roles: [PlatformRole.STAFF] }, tenantVertical }) as any;

  it('POST /ai/execute: body vertical ignored, tenant vertical used', async () => {
    const { ai, ctl } = build();
    await ctl.execute(req('grc'), { category: 'x', vertical: 'immigration' } as any);
    expect(ai.execute.mock.calls[0][0].vertical).toBe('grc');
  });

  it('POST /ai/analyze-entity/:id: body vertical ignored, no default vertical when the tenant has none', async () => {
    const { ai, ctl } = build();
    await ctl.analyzeEntity(req('grc'), { vertical: 'immigration', name: 'n' } as any);
    expect(ai.analyzeEntity.mock.calls[0][2]).toBe('grc');
    // The tenant's vertical is the only source; nothing named stands in for it.
    expect(ai.analyzeEntity.mock.calls[0][1]).not.toHaveProperty('vertical');
    await ctl.analyzeEntity(req(undefined), { vertical: 'immigration' } as any);
    expect(ai.analyzeEntity.mock.calls[1][2]).toBeUndefined();
  });
});
