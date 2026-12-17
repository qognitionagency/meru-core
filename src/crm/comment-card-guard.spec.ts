import { UnprocessableEntityException } from '@nestjs/common';
import { CommentService } from './comment.service';
import { CrmAccessService } from './crm-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import type { Actor } from '../common/access';

const VALID_VISA_PAN = '4111111111111111'; // published test PAN, never real

/**
 * ADR 0026 §4 attachment point 1 — `CommentService.add`, gated on
 * `compliance.cardDataGuard.mode`. Scan runs BEFORE save.
 */
describe('CommentService.add — PAN guard (ADR 0026 §4 attachment point 1)', () => {
  const T = 'tenant-1';
  const PARENT_ID = 'case-1';
  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };

  function build(mode: 'off' | 'warn' | 'block') {
    const parent = { id: PARENT_ID, tenantId: T, type: 'case', vertical: 'immigration' };
    const saved: any[] = [];
    const entities = {
      findOne: jest.fn(async ({ where }: any) =>
        where.id === PARENT_ID && where.tenantId === T ? parent : null,
      ),
      create: jest.fn((x: any) => x),
      save: jest.fn(async (x: any) => {
        const row = { ...x, id: 'comment-1', createdAt: new Date(), updatedAt: new Date() };
        saved.push(row);
        return row;
      }),
    };
    const access = new CrmAccessService();
    const cardDataGuard = { resolve: jest.fn(async () => ({ mode, redactExtraction: false })) };

    const service = new CommentService(entities as any, access, cardDataGuard as any);
    return { service, saved, entities };
  }

  it('mode: off — the scanner never runs, no cardGuardScan is written', async () => {
    const { service, saved } = build('off');

    const comment = await service.add(
      T,
      'record',
      PARENT_ID,
      { body: `Card on file: ${VALID_VISA_PAN}`, authorId: staff.id },
      staff,
      'immigration',
    );

    expect(comment.body).toContain(VALID_VISA_PAN);
    expect(saved[0].verticalAttributes.cardGuardScan).toBeUndefined();
  });

  it('mode: warn — the comment saves, flagged, body unredacted', async () => {
    const { service, saved } = build('warn');

    const comment = await service.add(
      T,
      'record',
      PARENT_ID,
      { body: `Card on file: ${VALID_VISA_PAN}`, authorId: staff.id },
      staff,
      'immigration',
    );

    expect(comment.body).toContain(VALID_VISA_PAN);
    expect(saved[0].verticalAttributes.cardGuardScan).toMatchObject({ hit: true });
  });

  it('mode: block — the write is refused with 422 and nothing is saved', async () => {
    const { service, entities } = build('block');

    await expect(
      service.add(
        T,
        'record',
        PARENT_ID,
        { body: `Card on file: ${VALID_VISA_PAN}`, authorId: staff.id },
        staff,
        'immigration',
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);

    expect(entities.save).not.toHaveBeenCalled();
  });

  it('mode: block — a comment with no card-shaped text saves normally', async () => {
    const { service, saved } = build('block');

    const comment = await service.add(
      T,
      'record',
      PARENT_ID,
      { body: 'Client confirmed the sponsor letter is on the way.', authorId: staff.id },
      staff,
      'immigration',
    );

    expect(comment.body).toBe('Client confirmed the sponsor letter is on the way.');
    expect(saved[0].verticalAttributes.cardGuardScan).toMatchObject({ hit: false });
  });
});
