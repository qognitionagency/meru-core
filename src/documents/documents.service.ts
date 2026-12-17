import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, Brackets } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { StorageService } from '../storage/storage.service';
import { randomUUID } from 'node:crypto';
import * as crypto from 'crypto';
import * as path from 'path';
import {
  Document,
  DocumentStatus,
  DocumentEncryption,
  DocumentType,
  DocumentReviewHistoryEntry,
} from './entities/document.entity';
import {
  DocumentVersion,
  VersionStatus,
} from './entities/document-version.entity';
import {
  DocumentMetadata,
  MetadataType,
} from './entities/document-metadata.entity';
import { User } from '../iam/entities/user.entity';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { UploadDocumentDto } from './dto/upload-document.dto';
import {
  DOCUMENT_SORT_COLUMNS,
  SearchDocumentsDto,
} from './dto/search-documents.dto';
import { RequestDocumentUploadUrlDto } from './dto/request-upload-url.dto';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { DocumentAccessService } from './document-access.service';
import { DocumentRequestService } from './document-request.service';
import { ReviewDecisionDto } from './dto/review-decision.dto';
import { VerticalPackService } from '../tenant/services/vertical-pack.service';
import { AuditService } from '../audit/audit.service';
import { MeruErrorCode } from '../common/types';
import type { Actor } from '../common/access';

// Exported because the controller now returns it directly (it used to be
// re-boxed into an inline `{ success, data }` literal, which hid the type).
export interface UploadResult {
  document: Document;
  version: DocumentVersion;
  url?: string;
}

/** A version as it leaves this service: never carries `encryptionKey`. */
export type DocumentVersionView = Omit<DocumentVersion, 'encryptionKey'>;

/** A document as `findOne` returns it: its versions mapped the same way. */
export type DocumentWithVersionViews = Omit<Document, 'versions'> & {
  versions?: DocumentVersionView[];
};

/**
 * The explicit response mapping for every version read.
 *
 * The second of two controls. `select: false` on the column keeps the value
 * out of every query; this keeps it out of every response even if a row
 * arrives carrying it anyway — one read before migration 1757400000000 ran,
 * or a future `addSelect` somebody adds for a good reason. The property is
 * removed, not set to undefined, so no serialiser can ever emit it.
 */
export function toVersionView(version: DocumentVersion): DocumentVersionView {
  const view: Partial<DocumentVersion> = { ...version };
  delete view.encryptionKey;
  return view as DocumentVersionView;
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    @InjectRepository(Document)
    private documentRepo: Repository<Document>,
    @InjectRepository(DocumentVersion)
    private versionRepo: Repository<DocumentVersion>,
    @InjectRepository(DocumentMetadata)
    private metadataRepo: Repository<DocumentMetadata>,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    private configService: ConfigService,
    private dataSource: DataSource,
    private orchestrationService: OrchestrationService,
    private access: DocumentAccessService,
    // All bytes go through StorageService: it resolves the tenant's driver
    // (S3 or Supabase) and asserts the tenants/<tenantId>/ prefix on every
    // key. This service used to construct its own aws-sdk S3 client, which
    // bypassed both and meant the provider abstraction bought nothing.
    private storage: StorageService,
    // Bookkeeping only: whether a document arriving satisfies the pack
    // checklist, and therefore whether a document chase should stop.
    private documentRequests: DocumentRequestService,
    // ADR 0025 — the tenant's resolved rejection-reason vocabulary lives in
    // the pack, never hardcoded (CLAUDE.md §5.5).
    private readonly packs: VerticalPackService,
    private readonly auditService: AuditService,
  ) {}

  async upload(
    file: Express.Multer.File,
    dto: UploadDocumentDto,
    tenantId: string,
    actor: Actor,
    /**
     * The caller's tenant vertical (`PolicyGuard` puts it on the request), so
     * a document arriving can be checked against the pack's checklist. Absent
     * means the checklist cannot be resolved, and nothing is stamped — never
     * that the checklist is complete.
     */
    vertical?: string | null,
  ): Promise<UploadResult> {
    const userId = actor.id;
    this.logger.log(`Uploading document: ${dto.name} for tenant: ${tenantId}`);

    // `dto.linkedEntityId` used to be written into the row unchecked, so a
    // client could plant a document onto another applicant's case simply by
    // naming its id — `DocumentAccessService` only ever gated EXISTING
    // documents, it had no hook on creation. `tenant`/`god` scope is
    // unrestricted, matching every other write on this service; `own` scope
    // must own the record it is attaching to.
    if (dto.linkedEntityId) {
      await this.access.assertOwnsEntity(tenantId, dto.linkedEntityId, actor);
    }

    // The user lookup and the storage write happen BEFORE any transaction
    // opens. The serverless pg pool is `{ max: 1 }` (app.module.ts): once a
    // transaction has checked out the only connection, any second acquire —
    // another repository read, or StorageDriverRegistry.forTenant()'s
    // tenant-pin lookup inside `storage.putObject` — blocks for the full
    // `connectionTimeoutMillis` (10s) and surfaces as a raw pool-timeout 500
    // ten seconds after the real answer (success, or a clean 503 when
    // storage is unconfigured) could have been known in under a second. This
    // also matches `/documents/upload-url`, which never opens a transaction
    // and answers in ~0.3s.
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const fileType =
      dto.fileType ||
      this.detectFileType(dto.originalFileName || file.originalname);
    const fileSize = file.size;

    const encryptionLevel = dto.requiredEncryption || DocumentEncryption.NONE;
    const encrypted = await this.encryptFile(file.buffer, encryptionLevel);

    const documentSlug = this.generateSlug(dto.name, tenantId);

    const s3Key = this.generateObjectKey(tenantId, documentSlug, 1, fileType);
    const stored = await this.storage.putObject(tenantId, s3Key, encrypted, {
      contentType: file.mimetype,
    });

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let result: UploadResult;

    try {
      const document = queryRunner.manager.create(Document, {
        id: randomUUID(),
        tenantId,
        name: dto.name,
        slug: documentSlug,
        fileType,
        originalFileName: dto.originalFileName || file.originalname,
        fileSize,
        mimeType: file.mimetype,
        status: DocumentStatus.ACTIVE,
        encryption: encryptionLevel,
        requiredEncryption: encryptionLevel,
        linkedEntityType: dto.linkedEntityType,
        linkedEntityId: dto.linkedEntityId,
        tags: dto.tags || [],
        metadata: dto.metadata || {},
        rbac: {
          owner: userId,
        },
        versionNumber: 1,
        uploadedById: userId,
        uploadedBy: user,
      });

      const version = queryRunner.manager.create(DocumentVersion, {
        id: randomUUID(),
        documentId: document.id,
        versionNumber: 1,
        status: VersionStatus.ACTIVE,
        s3Key,
        s3Bucket: stored.bucket,
        storageProvider: stored.provider,
        fileSize: encrypted.length,
        checksum: this.calculateChecksum(encrypted),
        // No `encryptionKey`: the key is never persisted (see the entity).
        encryptionAlgorithm:
          encryptionLevel !== DocumentEncryption.NONE
            ? 'aes-256-gcm'
            : undefined,
        changeDescription: dto.changeDescription || 'Initial upload',
        changeMetadata: {
          changedBy: userId,
          changeReason: 'Initial upload',
        },
        uploadedById: userId,
        uploadedBy: user,
      });

      document.currentVersionId = version.id;

      await queryRunner.manager.save(document);
      await queryRunner.manager.save(version);

      await queryRunner.commitTransaction();

      if (dto.triggerAI) {
        // `null`, not the uploader: this runs after the response, on a document
        // that was just created in this transaction. There is no read to scope
        // and no user waiting, so passing an Actor here would imply an
        // authorisation decision that is not being made.
        this.triggerAIAnalysis(document.id, tenantId, null);
      }

      result = {
        document,
        version,
        url: await this.storage.signedReadUrl(tenantId, s3Key, stored.provider),
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Upload failed: ${error.message}`);
      throw error;
    } finally {
      await queryRunner.release();
    }

    // After the connection is back in the pool, never inside the transaction:
    // the serverless pool is `{ max: 1 }`, so a second acquire while this
    // request still holds the only connection blocks for the full
    // connectionTimeoutMillis. Awaited rather than fired and forgotten,
    // because a serverless function may freeze the moment it responds, and a
    // chase that never stops is worse than a slightly slower upload.
    await this.recordDocumentIntake(
      dto.linkedEntityId,
      tenantId,
      actor,
      vertical,
    );

    return result;
  }

  /**
   * A document has been filed against a record — re-check the pack checklist
   * and, if nothing required is outstanding any more, stamp
   * `documentsReceivedAt` so the pack's chase sequence stops.
   *
   * Swallows everything. The document is already stored and the caller is
   * holding a successful upload; failing it here over bookkeeping would turn
   * a filed passport into a 500.
   */
  private async recordDocumentIntake(
    linkedEntityId: string | undefined,
    tenantId: string,
    actor: Actor,
    vertical?: string | null,
  ): Promise<void> {
    if (!linkedEntityId) return;

    try {
      const result = await this.documentRequests.recordIntake({
        tenantId,
        vertical: vertical ?? null,
        actor,
        entityId: linkedEntityId,
      });
      this.logger.debug(
        `Document intake on ${linkedEntityId}: ${result.outcome}`,
      );
    } catch (error) {
      this.logger.error(
        `Document intake bookkeeping failed for ${linkedEntityId}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /**
   * Step one of the presigned-upload path: a short-TTL signed PUT URL and the
   * key it targets, so the browser can send the bytes straight to the bucket
   * instead of through `POST /documents/upload` — which routes through the
   * single Vercel function fronting this API and its own body-size ceiling
   * (CLAUDE.md §10). Scanned passports and multi-page PDFs routinely exceed
   * that ceiling; this route does not.
   *
   * Returns the storage key up front rather than requiring the caller to
   * recompute it: the browser echoes `storageKey`/`storageProvider`/
   * `storageBucket` back on the follow-up `POST /documents` call, which is
   * what finalises the document with a real, readable version. Until that
   * second call happens, the bytes sit in the bucket with no `Document`/
   * `DocumentVersion` row pointing at them — an orphaned object, not a
   * document, and never rendered as one.
   */
  async requestUploadUrl(
    dto: RequestDocumentUploadUrlDto,
    tenantId: string,
  ): Promise<{
    uploadUrl: string;
    storageKey: string;
    storageProvider: string;
    storageBucket: string;
    expiresInSeconds: number;
  }> {
    const fileType = dto.fileType || this.detectFileType(dto.originalFileName);
    const slug = this.generateSlug(dto.name, tenantId);
    const storageKey = this.generateObjectKey(tenantId, slug, 1, fileType);
    const expiresInSeconds = 300;

    const { uploadUrl, provider, bucket } =
      await this.storage.getUploadPresignedUrl(tenantId, storageKey, expiresInSeconds);

    return {
      uploadUrl,
      storageKey,
      storageProvider: provider,
      storageBucket: bucket,
      expiresInSeconds,
    };
  }

  async create(
    dto: CreateDocumentDto,
    tenantId: string,
    actor: Actor,
    /** As `upload()` — the vertical whose checklist a receipt is judged against. */
    vertical?: string | null,
  ): Promise<Document> {
    const userId = actor.id;
    this.logger.log(`Creating document: ${dto.name} for tenant: ${tenantId}`);

    // Same hole as `upload()`, on the metadata-only and direct-to-bucket
    // finalise paths: `dto.linkedEntityId` written verbatim let a client
    // attach a record to a case that was not theirs.
    if (dto.linkedEntityId) {
      await this.access.assertOwnsEntity(tenantId, dto.linkedEntityId, actor);
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const documentSlug = this.generateSlug(dto.name, tenantId);

    // A direct-to-bucket upload finalising here (see `requestUploadUrl`)
    // supplies all three; every other caller of this route supplies none.
    const directUpload =
      dto.storageKey && dto.storageProvider && dto.storageBucket
        ? {
            key: dto.storageKey,
            provider: dto.storageProvider,
            bucket: dto.storageBucket,
          }
        : null;
    if (!directUpload && (dto.storageKey || dto.storageProvider || dto.storageBucket)) {
      throw new BadRequestException(
        'storageKey, storageProvider and storageBucket must all be present ' +
          'together, or all absent.',
      );
    }

    // A client-supplied key must not be trusted just because it round-tripped
    // through this tenant's own token — assert it before it is ever written
    // into a row, the same discipline `StorageService` applies on every read
    // and write. `POST /documents/upload-url` only ever hands back a key
    // already under this prefix, so this only fires on a forged or stale one.
    if (directUpload) {
      this.storage.assertKeyBelongsToTenant(tenantId, directUpload.key);
    }

    const document = this.documentRepo.create({
      id: randomUUID(),
      tenantId,
      name: dto.name,
      slug: documentSlug,
      fileType: dto.fileType,
      originalFileName: dto.originalFileName,
      fileSize: dto.fileSize,
      mimeType: dto.mimeType,
      status: DocumentStatus.ACTIVE,
      encryption: DocumentEncryption.NONE,
      requiredEncryption: dto.requiredEncryption || DocumentEncryption.NONE,
      linkedEntityType: dto.linkedEntityType,
      linkedEntityId: dto.linkedEntityId,
      tags: dto.tags || [],
      metadata: dto.metadata || {},
      rbac: {
        owner: userId,
      },
      versionNumber: directUpload ? 1 : 0,
      // No version row exists yet at this insert — even on the directUpload
      // path, the version below is created and back-filled onto `saved`
      // only after this row is written. `''` is not a valid uuid; Postgres
      // rejected it at parse time before the NOT NULL check ever ran
      // (`invalid input syntax for type uuid: ""`), 500ing every
      // POST /documents call unconditionally. `null` matches the column's
      // declared nullable state — see migration 1756410000000, which drops
      // the NOT NULL the column was created with.
      currentVersionId: null,
      uploadedById: userId,
      uploadedBy: user,
    });

    const saved = await this.documentRepo.save(document);

    if (directUpload) {
      const versionId = randomUUID();
      const version = this.versionRepo.create({
        id: versionId,
        documentId: saved.id,
        versionNumber: 1,
        status: VersionStatus.ACTIVE,
        s3Key: directUpload.key,
        s3Bucket: directUpload.bucket,
        storageProvider: directUpload.provider,
        fileSize: dto.fileSize,
        // The server never touched the bytes for a direct-to-bucket upload —
        // a checksum here would be a fabricated claim, not a computed one
        // (CLAUDE.md §5.2: unknown is never clear). Left unset, same as
        // `encryptionKey`/`encryptionAlgorithm` above for a non-encrypted
        // version, rather than a value nobody calculated.
        checksum: undefined,
        changeDescription: dto.changeDescription || 'Direct upload',
        changeMetadata: {
          changedBy: userId,
          changeReason: 'Direct upload via POST /documents/upload-url',
        },
        uploadedById: userId,
        uploadedBy: user,
      });
      await this.versionRepo.save(version);

      saved.currentVersionId = versionId;
      await this.documentRepo.save(saved);
    }

    // The direct-to-bucket path finalises here rather than in `upload()`, so
    // the same intake bookkeeping has to run on both or half the uploads in
    // the product would never stop a chase.
    await this.recordDocumentIntake(
      dto.linkedEntityId,
      tenantId,
      actor,
      vertical,
    );

    return saved;
  }

  async createNewVersion(
    documentId: string,
    file: Express.Multer.File,
    changeDescription: string,
    tenantId: string,
    actor: Actor,
  ): Promise<UploadResult> {
    const userId = actor.id;
    this.logger.log(`Creating new version for document: ${documentId}`);

    const document = await this.documentRepo.findOne({
      where: { id: documentId, tenantId },
    });
    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'write');

    // See upload() for why: the user lookup and the storage write happen
    // before any transaction opens, because the serverless pool is
    // `{ max: 1 }` and a second acquire while a transaction holds the only
    // connection blocks for the full connectionTimeoutMillis (10s).
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const newVersionNumber = document.versionNumber + 1;
    const encryptionLevel = document.requiredEncryption;
    const encrypted = await this.encryptFile(file.buffer, encryptionLevel);

    const s3Key = this.generateObjectKey(
      tenantId,
      document.slug,
      newVersionNumber,
      document.fileType,
    );
    const stored = await this.storage.putObject(tenantId, s3Key, encrypted, {
      contentType: file.mimetype,
    });

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const version = queryRunner.manager.create(DocumentVersion, {
        id: randomUUID(),
        documentId: document.id,
        versionNumber: newVersionNumber,
        status: VersionStatus.ACTIVE,
        s3Key,
        s3Bucket: stored.bucket,
        storageProvider: stored.provider,
        fileSize: encrypted.length,
        checksum: this.calculateChecksum(encrypted),
        // No `encryptionKey`: the key is never persisted (see the entity).
        encryptionAlgorithm:
          encryptionLevel !== DocumentEncryption.NONE
            ? 'aes-256-gcm'
            : undefined,
        changeDescription,
        changeMetadata: {
          changedBy: userId,
          changeReason: changeDescription,
        },
        uploadedById: userId,
        uploadedBy: user,
      });

      await queryRunner.manager.save(version);

      document.versionNumber = newVersionNumber;
      document.currentVersionId = version.id;
      document.fileSize = file.size;
      document.updatedAt = new Date();

      // ADR 0025 D3 — "request re-upload" (FR-6.6) means something only if a
      // rejected document re-enters review rather than sitting `rejected`
      // forever with a newer file nobody has looked at attached to it. The
      // prior decision (if any) is preserved in `reviewHistory`, in the same
      // transaction as the version insert — a partial write here would leave
      // a document showing a stale approved/rejected status against a file
      // nobody has actually seen.
      if (document.reviewStatus !== 'uploaded') {
        const entry: DocumentReviewHistoryEntry = {
          status: document.reviewStatus as 'under_review' | 'approved' | 'rejected',
          byId: document.reviewedById ?? 'unknown',
          at: (document.reviewedAt ?? new Date()).toISOString(),
          versionNumber: document.versionNumber - 1,
          ...(document.rejectionReasonKey
            ? { rejectionReasonKey: document.rejectionReasonKey }
            : {}),
          ...(document.rejectionReasonNote
            ? { rejectionReasonNote: document.rejectionReasonNote }
            : {}),
        };
        document.reviewHistory = [...(document.reviewHistory ?? []), entry];
        document.reviewStatus = 'uploaded';
        document.reviewedById = null;
        document.reviewedAt = null;
        document.rejectionReasonKey = null;
        document.rejectionReasonNote = null;
      }

      await queryRunner.manager.save(document);

      await queryRunner.commitTransaction();

      return {
        document,
        version,
        url: await this.storage.signedReadUrl(tenantId, s3Key, stored.provider),
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Create version failed: ${error.message}`);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async findAll(
    tenantId: string,
    searchDto: SearchDocumentsDto,
    actor: Actor,
  ): Promise<{
    documents: Document[];
    total: number;
    page: number;
    limit: number;
  }> {
    const {
      query,
      fileTypes,
      status,
      encryption,
      linkedEntityType,
      linkedEntityId,
      tags,
      includeAI,
      page = 1,
      limit = 20,
      sortBy = 'createdAt',
      sortOrder = 'DESC',
    } = searchDto;

    // Never caller input into ORDER BY: TypeORM writes an orderBy column
    // string into the SQL unquoted and unchecked, only the direction is
    // validated. Mapped through the allow-list here as well as `@IsIn` on the
    // DTO, so a non-HTTP caller cannot reach the sink either. Refused before
    // any query is built.
    const sortColumn = Object.prototype.hasOwnProperty.call(
      DOCUMENT_SORT_COLUMNS,
      sortBy,
    )
      ? DOCUMENT_SORT_COLUMNS[sortBy as keyof typeof DOCUMENT_SORT_COLUMNS]
      : undefined;
    const sortDirection = String(sortOrder).toUpperCase() as 'ASC' | 'DESC';
    if (!sortColumn || (sortDirection !== 'ASC' && sortDirection !== 'DESC')) {
      throw new BadRequestException('Unsupported sort');
    }

    const queryBuilder = this.documentRepo.createQueryBuilder('document');

    queryBuilder.where('document.tenantId = :tenantId', { tenantId });

    if (status) {
      queryBuilder.andWhere('document.status = :status', { status });
    }

    if (encryption) {
      queryBuilder.andWhere('document.encryption = :encryption', {
        encryption,
      });
    }

    if (linkedEntityType) {
      queryBuilder.andWhere('document.linkedEntityType = :linkedEntityType', {
        linkedEntityType,
      });
    }

    if (linkedEntityId) {
      queryBuilder.andWhere('document.linkedEntityId = :linkedEntityId', {
        linkedEntityId,
      });
    }

    if (fileTypes && fileTypes.length > 0) {
      queryBuilder.andWhere('document.fileType IN (:...fileTypes)', {
        fileTypes,
      });
    }

    if (tags && tags.length > 0) {
      queryBuilder.andWhere('document.tags @> :tags', { tags });
    }

    // One bracketed group, ANDed with everything else. The AI branch used to
    // be a flat `orWhere`, and TypeORM adds no brackets, so the statement read
    // `(tenant AND … AND name ILIKE q) OR (aiAnalysis ILIKE q AND own-scope)`:
    // the first branch had no user scope and a client listed every matching
    // document in the firm (Anton, 2026-11-17, #3). `applyScope` below must
    // always land as a top-level AND; do not add a flat `orWhere` here.
    if (query) {
      queryBuilder.andWhere(
        new Brackets((qb) => {
          qb.where('document.name ILIKE :query', { query: `%${query}%` })
            .orWhere('document.originalFileName ILIKE :query')
            .orWhere('document.slug ILIKE :query');
          if (includeAI === true) {
            qb.orWhere('document.aiAnalysis::text ILIKE :query');
          }
        }),
      );
    }

    // User scoping, not just tenant scoping. RLS stops tenant A reading tenant
    // B; nothing but this stops one of tenant A's clients listing the whole
    // firm's document table. Applied to the query rather than filtered after,
    // so `total` is also the caller's total and paging does not walk documents
    // they cannot open.
    await this.access.applyScope(queryBuilder, tenantId, actor);

    queryBuilder
      .orderBy(`document.${sortColumn}`, sortDirection)
      .skip((page - 1) * limit)
      .take(limit);

    const [documents, total] = await queryBuilder.getManyAndCount();

    return {
      documents,
      total,
      page,
      limit,
    };
  }

  async findOne(
    id: string,
    tenantId: string,
    actor: Actor,
  ): Promise<DocumentWithVersionViews> {
    const document = await this.documentRepo.findOne({
      where: { id, tenantId },
      relations: ['versions', 'uploadedBy'],
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'read');

    return {
      ...document,
      versions: document.versions?.map(toVersionView),
    };
  }

  async getVersions(
    documentId: string,
    tenantId: string,
    actor: Actor,
  ): Promise<DocumentVersionView[]> {
    const document = await this.documentRepo.findOne({
      where: { id: documentId, tenantId },
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'read');

    // Tenant scope: `document_versions` has no tenantId of its own. RLS
    // inherits through `documentId → documents` (AddTenantRowLevelSecurity),
    // and the parent was loaded with `{ id, tenantId }` just above.
    const versions = await this.versionRepo.find({
      where: { documentId },
      order: { versionNumber: 'DESC' },
    });
    return versions.map(toVersionView);
  }

  async getVersion(
    documentId: string,
    versionId: string,
    tenantId: string,
    actor: Actor,
  ): Promise<DocumentVersionView> {
    const document = await this.documentRepo.findOne({
      where: { id: documentId, tenantId },
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'read');

    // Tenant scope: as getVersions — RLS via the parent document, and the
    // parent was loaded with `{ id, tenantId }` above.
    const version = await this.versionRepo.findOne({
      where: { id: versionId, documentId },
    });

    if (!version) {
      throw new NotFoundException('Document version not found');
    }

    return toVersionView(version);
  }

  /**
   * A signed URL for the bytes.
   *
   * `tenantId` and `actor` are required, and that is a fix rather than
   * tidiness: they used to be optional, and when either was absent the whole
   * access check was skipped *and* the fallback lookup dropped the tenant
   * filter — so the one route that hands out the actual file content was the
   * one with the weakest guard.
   */
  async downloadUrl(
    documentId: string,
    versionId: string | undefined,
    tenantId: string,
    actor: Actor,
  ): Promise<string> {
    let version: DocumentVersion | null = null;

    const document = await this.documentRepo.findOne({
      where: { id: documentId, tenantId },
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'read');

    if (versionId) {
      version = await this.versionRepo.findOne({
        where: { id: versionId, documentId },
      });
    } else if (document.currentVersionId) {
      version = await this.versionRepo.findOne({
        where: { id: document.currentVersionId },
      });
    }

    if (!version) {
      throw new NotFoundException('Document version not found');
    }

    return this.storage.signedReadUrl(
      tenantId,
      version.s3Key,
      version.storageProvider,
    );
  }

  async update(
    id: string,
    dto: UpdateDocumentDto,
    tenantId: string,
    actor: Actor,
  ): Promise<Document> {
    const document = await this.documentRepo.findOne({
      where: { id, tenantId },
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'write');

    Object.assign(document, dto);

    return this.documentRepo.save(document);
  }

  async remove(id: string, tenantId: string, actor: Actor): Promise<void> {
    const document = await this.documentRepo.findOne({
      where: { id, tenantId },
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'delete');

    document.status = DocumentStatus.DELETED;
    document.deletedAt = new Date();

    await this.documentRepo.save(document);
  }

  /**
   * Run document intelligence over a stored document.
   *
   * `actor` is checked before anything is read, because an analysis result is a
   * derived read of the file: summarising a document the caller may not open
   * discloses it just as surely as downloading it would.
   *
   * The check is skipped only for the internal call from `upload`, where the
   * caller has just supplied the bytes — passed as `null` explicitly so that
   * omitting an actor can never be mistaken for "no check needed".
   */
  /**
   * "Analyse this document" — which the platform cannot yet do.
   *
   * The previous body called `performIntelligentSearch('')`, discarded the
   * answer, and wrote `summary: 'Document analyzed successfully', riskLevel:
   * 'low'` onto the record. Nothing had been read. A document that looked
   * assessed and unremarkable is exactly the §5.2 failure: unknown reported
   * as a positive. `DocIntelEngine` (POST /engines/doc-intel) does real
   * extraction and fraud signalling; wiring it here — download, hand the
   * bytes to the engine, store `extractedFields` and `fraudSignals` — is the
   * real implementation, and it is not done yet.
   *
   * Until then this performs the access check, writes nothing, and reports
   * `analyzed: false` with the reason. The route turns that into a 503.
   *
   * TODO(ADR 0026 §4, attachment point 3): once this actually extracts text
   * and writes `Document.aiAnalysis`, run `scanForCardData` on the extracted
   * text BEFORE persistence and store the redacted text, never the raw
   * extraction — redact-and-flag, never reject (unlike comment/thread bodies,
   * which reject under `mode: 'block'`; extraction has no such distinction,
   * per ADR 0026 §4). Not wired today because there is nothing real to wire
   * it into — do not add the scan call without the real extraction landing
   * first, or it will scan nothing and look done.
   */
  async triggerAIAnalysis(
    documentId: string,
    tenantId: string,
    actor: Actor | null,
  ): Promise<{ analyzed: false; unavailableReason: string }> {
    // Outside any try: an authorisation failure swallowed into a success is a
    // denial reported as a success.
    const document = await this.documentRepo.findOne({
      where: { id: documentId, tenantId },
      relations: ['uploadedBy'],
    });

    if (!document) {
      throw new NotFoundException('Document not found');
    }

    if (actor) {
      await this.checkAccess(document, actor, 'read');
    }

    const unavailableReason =
      'Document analysis is not implemented: DocIntelEngine is not wired to ' +
      'stored documents, so nothing was read and nothing was written to ' +
      'aiAnalysis. Use POST /engines/doc-intel with the file contents.';
    this.logger.warn(`AI analysis requested for ${documentId}: ${unavailableReason}`);
    return { analyzed: false, unavailableReason };
  }

  private async encryptFile(
    buffer: Buffer,
    level: DocumentEncryption,
  ): Promise<Buffer> {
    if (level === DocumentEncryption.NONE) {
      return buffer;
    }

    const algorithm = 'aes-256-gcm';
    const key = crypto.scryptSync(this.getEncryptionKey(), 'salt', 32);
    const iv = crypto.randomBytes(16);

    const cipher = crypto.createCipheriv(algorithm, key, iv);
    const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return Buffer.concat([iv, authTag, encrypted]);
  }

  private async decryptFile(
    buffer: Buffer,
    key: string,
    algorithm: string,
  ): Promise<Buffer> {
    const iv = buffer.slice(0, 16);
    const authTag = buffer.slice(16, 32);
    const encrypted = buffer.slice(32);

    const decipher = crypto.createDecipheriv(
      algorithm,
      Buffer.from(key, 'base64'),
      iv,
    ) as crypto.DecipherGCM;
    decipher.setAuthTag(authTag);

    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  }

  /**
   * Object key for a version. The `tenants/<tenantId>/` prefix is not a
   * naming convention: on Supabase it is the only thing separating tenants,
   * and StorageService refuses any key that lacks it.
   */
  private generateObjectKey(
    tenantId: string,
    slug: string,
    version: number,
    fileType: DocumentType,
  ): string {
    return `tenants/${tenantId}/documents/${slug}/v${version}.${fileType}`;
  }

  private generateSlug(name: string, tenantId: string): string {
    const base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const timestamp = Date.now();
    return `${base}-${timestamp}`;
  }

  private detectFileType(fileName: string): DocumentType {
    const ext = path.extname(fileName).toLowerCase().replace('.', '');
    const typeMap: Record<string, DocumentType> = {
      pdf: DocumentType.PDF,
      jpg: DocumentType.JPG,
      jpeg: DocumentType.JPEG,
      png: DocumentType.PNG,
      docx: DocumentType.DOCX,
      xlsx: DocumentType.XLSX,
      txt: DocumentType.TXT,
    };
    return typeMap[ext] || DocumentType.TXT;
  }

  private calculateChecksum(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * `getOrThrow`, not a literal fallback. Production cannot boot without
   * `DOCUMENT_ENCRYPTION_KEY` (Joi `.required()` under NODE_ENV=production)
   * and elsewhere Joi supplies its own default, which `ConfigService.get`
   * reads before any argument default — so the literal that stood here was
   * unreachable through ConfigModule. Had it ever been reached, documents
   * would have been "encrypted" under a key published in this repository.
   */
  private getEncryptionKey(): string {
    return this.configService.getOrThrow<string>('DOCUMENT_ENCRYPTION_KEY');
  }

  /**
   * ADR 0025 D3 — `POST /documents/:id/review/start`. `uploaded → under_review`
   * only; a courtesy state so a client portal can honestly render "we're
   * looking at it" rather than only ever "uploaded" then suddenly "approved".
   * Not a required gate: `decideReview` may be called directly from
   * `uploaded`.
   */
  async startReview(
    id: string,
    tenantId: string,
    actor: Actor,
  ): Promise<Document> {
    const document = await this.documentRepo.findOne({
      where: { id, tenantId },
    });
    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'write');

    if (document.reviewStatus === 'approved' || document.reviewStatus === 'rejected') {
      throw new ConflictException({
        code: MeruErrorCode.RESOURCE_VERSION_CONFLICT,
        message:
          `Document is already '${document.reviewStatus}'. Call ` +
          `review/decision again to change the outcome.`,
      });
    }

    if (document.reviewStatus === 'uploaded') {
      document.reviewStatus = 'under_review';
      await this.documentRepo.save(document);
    }

    // No-op on an already under_review document, 200 either way — see D3.
    return document;
  }

  /**
   * ADR 0025 D3 — `POST /documents/:id/review/decision`. Any `reviewStatus`
   * except the target itself may move to `approved` or `rejected`, including
   * re-deciding an already-decided document (a staff member correcting their
   * own mistake) and deciding directly from `uploaded` (skipping `start`).
   */
  async decideReview(
    id: string,
    tenantId: string,
    actor: Actor,
    dto: ReviewDecisionDto,
    vertical: string | null,
  ): Promise<Document> {
    const document = await this.documentRepo.findOne({
      where: { id, tenantId },
    });
    if (!document) {
      throw new NotFoundException('Document not found');
    }

    await this.checkAccess(document, actor, 'write');

    if (dto.decision === 'reject') {
      const { pack, section } = await this.packs.sectionWithPack<{
        documentReview?: { rejectionReasons?: Array<{ key: string; label: string }> };
      }>(vertical, 'compliance');
      const reasons = section?.documentReview?.rejectionReasons ?? [];
      const validKeys: string[] = Array.isArray(reasons)
        ? reasons.map((r) => r.key)
        : [];

      if (!dto.rejectionReasonKey || !validKeys.includes(dto.rejectionReasonKey)) {
        throw new BadRequestException({
          code: MeruErrorCode.VALIDATION_INVALID_ENUM_VALUE,
          message:
            `rejectionReasonKey must be one of [${validKeys.join(', ')}] from ` +
            `${pack ? `${pack.code}@${pack.version}` : 'the pack'}'s ` +
            `compliance.documentReview.rejectionReasons[]; got ` +
            `${JSON.stringify(dto.rejectionReasonKey ?? null)}.`,
        });
      }
    }

    // Captured before mutation: the history entry describes the transition
    // being committed, same discipline `crm.service.ts`'s
    // `assertNoLockedFieldChanged` uses for its own before/after comparison.
    const before = { reviewStatus: document.reviewStatus };
    const now = new Date();

    const newStatus: DocumentReviewHistoryEntry['status'] =
      dto.decision === 'approve' ? 'approved' : 'rejected';

    document.reviewStatus = newStatus;
    document.reviewedById = actor.id;
    document.reviewedAt = now;
    if (dto.decision === 'approve') {
      // An approved document must not carry a stale rejection reason from a
      // prior decision.
      document.rejectionReasonKey = null;
      document.rejectionReasonNote = null;
    } else {
      document.rejectionReasonKey = dto.rejectionReasonKey!;
      document.rejectionReasonNote = dto.rejectionReasonNote ?? null;
    }

    const entry: DocumentReviewHistoryEntry = {
      status: newStatus,
      byId: actor.id,
      at: now.toISOString(),
      versionNumber: document.versionNumber,
      ...(newStatus === 'rejected'
        ? {
            rejectionReasonKey: document.rejectionReasonKey!,
            ...(document.rejectionReasonNote
              ? { rejectionReasonNote: document.rejectionReasonNote }
              : {}),
          }
        : {}),
    };
    document.reviewHistory = [...(document.reviewHistory ?? []), entry];

    const saved = await this.documentRepo.save(document);

    await this.auditService.logUpdate(
      tenantId,
      actor.id,
      'document',
      document.id,
      before,
      { reviewStatus: saved.reviewStatus, rejectionReasonKey: saved.rejectionReasonKey ?? null },
      { linkedEntityId: document.linkedEntityId, versionNumber: document.versionNumber },
    );

    return saved;
  }

  /**
   * Authorisation for one document.
   *
   * Delegates to `DocumentAccessService` so documents, the document hub and any
   * future caller cannot disagree about who may see what. This method used to
   * grant access to the uploader alone, which denied a caseworker the documents
   * on their own cases; `DocumentHubService.canAccessDocument` meanwhile
   * returned `true` unconditionally. One rule now answers both.
   */
  private async checkAccess(
    document: Document,
    actor: Actor,
    action: 'read' | 'write' | 'delete' | 'share',
  ): Promise<void> {
    await this.access.assert(document, actor, action);
  }
}
