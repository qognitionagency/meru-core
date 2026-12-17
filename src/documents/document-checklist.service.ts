import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import { RuleEvaluatorService } from '../rules/rule-evaluator.service';
import { UniversalEntity } from '../crm/entities/universal-entity.entity';
import { Document } from './entities/document.entity';
import { DocumentAccessService } from './document-access.service';
import type { Actor } from '../common/access';

/** The `documentTypes` shape as authored in a pack. */
interface PackDocumentType {
  key: string;
  label: string;
  required?: boolean;
  /** JsonLogic over the record; absent means the requirement always applies. */
  appliesWhen?: unknown;
  acceptedFormats?: string[];
  maxSizeMb?: number;
  aiExtraction?: { enabled?: boolean; fields?: string[] };
}

/**
 * One entry in the checklist: what the regulator wants, and whether it is in.
 */
export interface ChecklistItem {
  key: string;
  label: string;
  required: boolean;
  acceptedFormats: string[];
  maxSizeMb: number | null;
  /** Whether AI extraction is configured for this type, and what it pulls. */
  extraction: { enabled: boolean; fields: string[] } | null;
  /** Null when the request did not name an entity — "not asked", not "missing". */
  uploaded: boolean | null;
  /** Whether the pack makes this requirement conditional (`appliesWhen`). */
  conditional: boolean;
  /** true / false / null = "may apply": conditional and unknown for this record. */
  applies: boolean | null;
  documents: Array<{
    id: string;
    name: string;
    status: string;
    uploadedAt: Date;
    /** ADR 0025 — the review sub-state, independent of `status` above. */
    reviewStatus: 'uploaded' | 'under_review' | 'approved' | 'rejected';
    rejectionReasonKey: string | null;
    rejectionReasonNote: string | null;
  }>;
}

/**
 * "Which documents does this case still need?" — answered from the tenant's
 * config pack rather than from code.
 *
 * The requirement list is regulatory data: it changes when a regulator changes
 * its mind, and CLAUDE.md §11.3 puts that in a JSON pack, not in `src/`.
 * Hardcoding a visa checklist here would mean a pack update silently stops
 * reaching users — the failure mode the whole four-layer model exists to
 * prevent. This service therefore knows nothing about visas; it reads
 * `schema.documentTypes` from whichever pack serves the caller's vertical.
 */
@Injectable()
export class DocumentChecklistService {
  constructor(
    private readonly packs: VerticalPackService,
    @InjectRepository(Document)
    private readonly documentRepo: Repository<Document>,
    @InjectRepository(UniversalEntity)
    private readonly entityRepo: Repository<UniversalEntity>,
    private readonly rules: RuleEvaluatorService,
    private readonly access: DocumentAccessService,
  ) {}

  async forEntity(
    tenantId: string,
    vertical: string | null,
    actor: Actor,
    entityId?: string,
  ): Promise<{
    vertical: string | null;
    packCode: string;
    packVersion: string;
    items: ChecklistItem[];
    /**
     * Convenience for the "you still need N documents" line. `null` when no
     * entity was named: nothing was checked, so the count is unknown — a `0`
     * here once rendered as "nothing outstanding" beside a full list.
     */
    outstandingRequired: number | null;
  }> {
    if (!vertical) {
      throw new NotFoundException(
        'No vertical resolved for this tenant, so no document pack applies',
      );
    }

    // Resolution — including the highest-version tiebreak, which matters
    // because serving an older pack's checklist looks exactly like serving the
    // right one until a new regulator requirement never appears — is
    // VerticalPackService's job, shared with the AI prompt library and COM
    // templates rather than reimplemented here.
    const { pack, section } = await this.packs.sectionWithPack<
      PackDocumentType[]
    >(vertical, 'documentTypes');

    if (!pack) {
      throw new NotFoundException(
        `No active config pack for vertical '${vertical}'`,
      );
    }

    const allTypes = Array.isArray(section) ? section : [];

    // This route took no actor at all and filtered the entity lookup below
    // on `{ id: entityId, tenantId }` only — any client could pass another
    // applicant's case id and read that applicant's checklist, including
    // document names, ids and upload status. `tenant`/`god` scope is
    // unrestricted, matching `DocumentAccessService` everywhere else; `own`
    // scope must own the named record, checked before it is ever loaded.
    // 404, not 403 — a real-but-foreign entity id is itself a disclosure.
    if (entityId) {
      await this.access.assertOwnsEntity(tenantId, entityId, actor);
    }

    // No entity named → report the requirements without pretending to know
    // what has been supplied. `uploaded: null` is deliberately not `false`:
    // "we did not look" and "it is missing" must not render the same, or a
    // checklist with no entityId shows every item as outstanding.
    // The record the conditional requirements are evaluated against. Loaded
    // once; without an entityId there is nothing to evaluate and every
    // conditional requirement is reported as unresolved rather than guessed at.
    const entity = entityId
      ? await this.entityRepo.findOne({ where: { id: entityId, tenantId } })
      : null;

    const context = entity ? RuleEvaluatorService.recordContext(entity) : null;

    // Three-valued, evaluated once per type. `null` (unknown) keeps the item,
    // as "may apply": a requirement we cannot evaluate must still be visible.
    // Dropping it would quietly shorten the checklist, and a missing
    // requirement costs a refused application. Before 2026-12-17 this used
    // the boolean `matches`, so an unknown was a "no" and the item vanished —
    // 13 subclass requirements on every case, because the pack read a field
    // nothing writes (Owen's gate).
    const applies = new Map<PackDocumentType, boolean | null>();
    for (const t of allTypes) {
      applies.set(
        t,
        t.appliesWhen === undefined || t.appliesWhen === null
          ? true
          : context
            ? this.rules.decide(t.appliesWhen, context)
            : null,
      );
    }
    const types = allTypes.filter((t) => applies.get(t) !== false);

    let byType = new Map<string, Document[]>();
    if (entityId) {
      const docs = await this.documentRepo.find({
        where: { tenantId, linkedEntityId: entityId },
        order: { createdAt: 'DESC' },
      });
      // Matching is on the pack's own vocabulary (`passport`,
      // `skills_assessment`), which core has no column for: `fileType` is the
      // file format (pdf/jpg), not what the document *is*. So an upload
      // declares its type in `metadata.documentTypeKey`, or failing that in
      // `tags`.
      //
      // Consequence worth knowing before wiring an upload UI: a document
      // stored with neither will not match any checklist row, and the item
      // renders as still outstanding even though the file is there. That is
      // the safe direction to fail — telling someone a required document is
      // missing costs them an upload, telling them it is present when the
      // matching failed costs them a refused application — but the uploader
      // must set one of the two.
      byType = docs.reduce((acc, d) => {
        const meta = (d.metadata ?? {}) as { documentTypeKey?: string };
        const keys = meta.documentTypeKey
          ? [meta.documentTypeKey]
          : (d.tags ?? []);
        for (const key of keys) {
          const list = acc.get(key) ?? [];
          list.push(d);
          acc.set(key, list);
        }
        return acc;
      }, new Map<string, Document[]>());
    }

    const items: ChecklistItem[] = types.map((t) => {
      const docs = byType.get(t.key) ?? [];
      return {
        key: t.key,
        label: t.label,
        required: t.required ?? false,
        acceptedFormats: t.acceptedFormats ?? [],
        maxSizeMb: t.maxSizeMb ?? null,
        extraction: t.aiExtraction
          ? {
              enabled: t.aiExtraction.enabled ?? false,
              fields: t.aiExtraction.fields ?? [],
            }
          : null,
        uploaded: entityId ? docs.length > 0 : null,
        /**
         * Whether this requirement is conditional, and whether the condition was
         * actually evaluated. `conditional: true, applies: null` means "this may
         * or may not apply to you and we could not tell" — render it as such
         * rather than as a firm requirement.
         */
        conditional: t.appliesWhen !== undefined && t.appliesWhen !== null,
        applies: applies.get(t) ?? null,
        documents: docs.map((d) => ({
          id: d.id,
          name: d.name,
          status: String(d.status),
          uploadedAt: d.createdAt,
          reviewStatus: d.reviewStatus,
          rejectionReasonKey: d.rejectionReasonKey,
          rejectionReasonNote: d.rejectionReasonNote,
        })),
      };
    });

    return {
      vertical,
      packCode: pack.code,
      packVersion: pack.version,
      items,
      outstandingRequired: entityId
        ? // A "may apply" item (applies: null) is not counted: the line reads
          // "you still need N", which is a firm requirement, not a maybe.
          items.filter((i) => i.required && !i.uploaded && i.applies === true)
            .length
        : null,
    };
  }
}
