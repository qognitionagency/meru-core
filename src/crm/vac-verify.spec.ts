import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { VacService } from './vac.service';
import { fakePacks, sameRepoTransactions } from './vac-fakes.forspec';
import { CrmAccessService } from './crm-access.service';
import { DocumentAccessService } from '../documents/document-access.service';
import { PlatformRole } from '../iam/enums/platform-role.enum';
import type { Actor } from '../common/access';

const VALID_VISA_PAN = '4111111111111111'; // published test PAN, never real

/** ADR 0026 §2 D2 — `POST /crm/entities/:id/vac/verify`, staff-only. */
describe('VacService.verify — ADR 0026 D2', () => {
  const T = 'tenant-1';
  const CASE_ID = 'case-1';
  const OTHER_TENANT_DOC = 'doc-other-tenant';
  const IN_TENANT_DOC = 'doc-in-tenant';

  const staff: Actor = { id: 'staff-1', roles: [PlatformRole.STAFF] };

  function build(cardDataGuardMode: 'off' | 'warn' | 'block' = 'off') {
    const entity: any = {
      id: CASE_ID,
      tenantId: T,
      type: 'case',
      assignedTo: null,
      subjectEmail: null,
      verticalAttributes: {},
    };

    const entityRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        where.id === CASE_ID && where.tenantId === T ? entity : null,
      ),
      save: jest.fn(async (e: any) => e),
    };

    const documentRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where.id === IN_TENANT_DOC && where.tenantId === T) {
          return { id: IN_TENANT_DOC, tenantId: T };
        }
        return null; // OTHER_TENANT_DOC never matches {id, tenantId: T}
      }),
    };

    const access = new CrmAccessService();
    const documentAccess = new DocumentAccessService({} as any, {} as any, {} as any);
    const tasks = { createTask: jest.fn() };
    const audit = { logUpdate: jest.fn(async () => undefined), logEvent: jest.fn(async () => undefined) };
    const cardDataGuard = {
      resolve: jest.fn(async () => ({ mode: cardDataGuardMode, redactExtraction: false })),
    };
    const users = { find: jest.fn(async () => []) };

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

    return { service, entity, entityRepo, audit };
  }

  it('neither evidenceDocumentId nor trn supplied → 400', async () => {
    const { service } = build();
    await expect(
      service.verify(
        T,
        CASE_ID,
        staff,
        { evidenceKind: 'bank_statement_line' } as any,
        'immigration',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('trn alone → accepted', async () => {
    const { service } = build();
    const result = await service.verify(
      T,
      CASE_ID,
      staff,
      { evidenceKind: 'lodgement_confirmation_trn', trn: 'TRN-123' },
      'immigration',
    );
    expect(result.vacStatus).toBe('verified');
    expect(result.vacVerification.trn).toBe('TRN-123');
    expect(result.vacVerification.evidenceDocumentId).toBeNull();
  });

  it('evidenceDocumentId alone → accepted', async () => {
    const { service } = build();
    const result = await service.verify(
      T,
      CASE_ID,
      staff,
      { evidenceKind: 'immiaccount_receipt', evidenceDocumentId: IN_TENANT_DOC },
      'immigration',
    );
    expect(result.vacStatus).toBe('verified');
    expect(result.vacVerification.evidenceDocumentId).toBe(IN_TENANT_DOC);
  });

  it('both evidenceDocumentId and trn → accepted, both stored', async () => {
    const { service } = build();
    const result = await service.verify(
      T,
      CASE_ID,
      staff,
      {
        evidenceKind: 'immiaccount_receipt',
        evidenceDocumentId: IN_TENANT_DOC,
        trn: 'TRN-456',
      },
      'immigration',
    );
    expect(result.vacVerification.evidenceDocumentId).toBe(IN_TENANT_DOC);
    expect(result.vacVerification.trn).toBe('TRN-456');
  });

  it('a cross-tenant evidenceDocumentId is refused, 404', async () => {
    const { service } = build();
    await expect(
      service.verify(
        T,
        CASE_ID,
        staff,
        { evidenceKind: 'immiaccount_receipt', evidenceDocumentId: OTHER_TENANT_DOC },
        'immigration',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('re-verifying an already-verified record overwrites, not refuses — no force flag', async () => {
    const { service, entity, audit } = build();
    entity.verticalAttributes = {
      vacStatus: 'verified',
      vacVerification: { verifiedBy: 'staff-old', verifiedAt: '2026-01-01T00:00:00Z', evidenceKind: 'bank_statement_line', trn: 'WRONG-TRN', evidenceDocumentId: null },
    };

    const result = await service.verify(
      T,
      CASE_ID,
      staff,
      { evidenceKind: 'lodgement_confirmation_trn', trn: 'CORRECTED-TRN' },
      'immigration',
    );

    expect(result.vacVerification.trn).toBe('CORRECTED-TRN');
    expect(result.vacVerification.verifiedBy).toBe('staff-1');
    // The correction is traceable via the audit before-state.
    expect(audit.logUpdate).toHaveBeenCalledWith(
      T,
      'staff-1',
      'case',
      CASE_ID,
      expect.objectContaining({
        vacStatus: 'verified',
        vacVerification: expect.objectContaining({ trn: 'WRONG-TRN' }),
      }),
      expect.any(Object),
      expect.objectContaining({ event: 'vac.status.verified' }),
    );
  });

  it('a stale field from a prior verification does not survive a correction that omits it', async () => {
    const { service, entity } = build();
    entity.verticalAttributes = {
      vacStatus: 'verified',
      vacVerification: { verifiedBy: 'staff-old', verifiedAt: '2026-01-01T00:00:00Z', evidenceKind: 'bank_statement_line', trn: 'STALE-TRN', evidenceDocumentId: null },
    };

    const result = await service.verify(
      T,
      CASE_ID,
      staff,
      { evidenceKind: 'immiaccount_receipt', evidenceDocumentId: IN_TENANT_DOC },
      'immigration',
    );

    // The full-replace behaviour: `trn` is not carried forward from the prior
    // verification just because this call didn't mention it.
    expect(result.vacVerification.trn).toBeNull();
  });

  // 2026-09-17 Anton pass — `trn` is staff-typed free text and is scanned
  // exactly like `note`/`reason` elsewhere in this file family.
  describe('the PAN guard on trn', () => {
    it('mode: block — a PAN-shaped trn is refused with 422, and writes ZERO audit rows', async () => {
      const { service, audit } = build('block');

      await expect(
        service.verify(
          T,
          CASE_ID,
          staff,
          { evidenceKind: 'lodgement_confirmation_trn', trn: VALID_VISA_PAN },
          'immigration',
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(audit.logUpdate).not.toHaveBeenCalled();
      expect(audit.logEvent).not.toHaveBeenCalled();
    });

    it('mode: warn — a PAN-shaped trn is stored REDACTED, never raw, in both the record and the audit afterState', async () => {
      const { service, audit } = build('warn');

      const result = await service.verify(
        T,
        CASE_ID,
        staff,
        { evidenceKind: 'lodgement_confirmation_trn', trn: VALID_VISA_PAN },
        'immigration',
      );

      expect(result.vacVerification.trn).not.toContain(VALID_VISA_PAN);
      expect(result.vacVerification.trn).toBe('[REDACTED-CARD-NUMBER]');

      const [, , , , , afterState] = audit.logUpdate.mock.calls[0];
      expect(JSON.stringify(afterState)).not.toContain(VALID_VISA_PAN);
    });

    it('mode: off — an ordinary trn is stored unchanged, no scan at all', async () => {
      const { service } = build('off');

      const result = await service.verify(
        T,
        CASE_ID,
        staff,
        { evidenceKind: 'lodgement_confirmation_trn', trn: 'TRN-ORDINARY' },
        'immigration',
      );

      expect(result.vacVerification.trn).toBe('TRN-ORDINARY');
    });
  });
});
