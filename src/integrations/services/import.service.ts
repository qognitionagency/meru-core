import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as ExcelJS from 'exceljs';
import {
  EntityType,
  UniversalEntity,
} from '../../crm/entities/universal-entity.entity';
import { VerticalPackService } from '../../tenant/services/vertical-pack.service';
import { claimRecordNumber, seriesFor } from '../../crm/record-identity';
import {
  PackEntityTypeFields,
  RouteOwnedField,
  firstRouteOwnedIn,
  routeOwnedFields,
  routeOwnedRefusal,
  routeOwnedViolationOnCreate,
  withRouteOwnedDefaults,
} from '../../crm/pack-field-locks';
import { toCountryIso2 } from './country-iso2';
import { SearchService } from '../../search/search.service';

/** One `importMappings[]` entry, as the pack declares it. */
export interface ImportMappingDefinition {
  key: string;
  label: string;
  source: 'csv' | 'xlsx' | 'hubspot' | 'zoho' | 'salesforce';
  targetEntityType: string;
  fields: Array<{
    from: string;
    to: string;
    required?: boolean;
    transform?:
      | 'trim'
      | 'lowercase'
      | 'uppercase'
      | 'date_iso'
      | 'phone_e164'
      | 'country_iso2';
  }>;
  dedupeOn?: string[];
}

export type RowAction = 'create' | 'update' | 'skip';

export interface RowPlan {
  /** 1-based row number in the source file, so an error names what a human sees. */
  row: number;
  action: RowAction;
  /** The existing record this row matched, when it matched one. */
  matchedId?: string;
  values: Record<string, unknown>;
  errors: string[];
}

export interface ImportPlan {
  mappingKey: string;
  targetEntityType: string;
  totalRows: number;
  creates: number;
  updates: number;
  skipped: number;
  /** True when nothing was written — the default. */
  dryRun: boolean;
  /** Columns in the file that the mapping does not mention. */
  unmappedColumns: string[];
  /** Mapped columns that the file does not contain. */
  missingColumns: string[];
  rows: RowPlan[];
  committed?: {
    created: number;
    updated: number;
    failed: number;
    /** Rows written but not indexed for search; the records exist. */
    indexFailed: number;
    indexFailedRows: number[];
  };
}

/** What `run()` accepts: CSV text, or a typed file with its bytes. */
export type ImportFile =
  | string
  | { format: 'csv'; content: string }
  | { format: 'xlsx'; content: Buffer };

/**
 * Bring records in from a spreadsheet, driven by the pack's `importMappings[]`.
 *
 * The ninth and last Layer 4 array. Field names belong to the vertical, not to
 * core — core has no idea what `visaSubclass` is — so the map lives in the pack
 * and this service is the generic engine that applies it.
 *
 * **Dry run is the default and the point.** An import is the single easiest way
 * for a firm to destroy its own data, and the failure is discovered days later
 * when someone notices two of every client. So the pipeline is
 * parse → map → *diff* → commit, and the diff is a first-class result a human
 * reads before anything is written: how many creates, how many updates, which
 * rows are broken and why, which columns nobody mapped.
 */
@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);

  /** Rows one import may carry. Beyond this, split the file. */
  private static readonly MAX_ROWS = 5_000;

  constructor(
    @InjectRepository(UniversalEntity)
    private readonly entities: Repository<UniversalEntity>,
    private readonly packs: VerticalPackService,
    // Owen, before `main`: create and convert index for search, import did
    // not. The same `indexEntityData` call, not a second implementation.
    private readonly search: SearchService,
  ) {}

  /** Every mapping the caller's vertical declares, for a UI that offers a choice. */
  async listMappings(vertical: string | null): Promise<ImportMappingDefinition[]> {
    return this.packs.list<ImportMappingDefinition>(vertical, 'importMappings');
  }

  /**
   * Plan an import, and optionally commit it.
   *
   * `commit: false` (the default) writes nothing and returns the same plan the
   * commit would act on — so what a reviewer approves is exactly what runs.
   */
  async run(
    tenantId: string,
    vertical: string | null,
    mappingKey: string,
    file: ImportFile,
    options: { commit?: boolean } = {},
  ): Promise<ImportPlan> {
    const mappings = await this.listMappings(vertical);
    const mapping = mappings.find((m) => m.key === mappingKey);

    if (!mapping) {
      throw new BadRequestException(
        mappings.length
          ? `No import mapping '${mappingKey}'. This vertical declares: ${mappings
              .map((m) => m.key)
              .join(', ')}`
          : `No import mapping '${mappingKey}' — this vertical's config pack declares none`,
      );
    }

    // Owen's re-gate, item 2, amended by the coordinator's item 4
    // (2026-12-17): keys the pack reserves for a dedicated route
    // (`lockedWhen: true` — on the immigration `case`, the VAC keys). A row
    // that CREATES may carry one only at the pack's declared `default`, and
    // gets the default when it leaves the key out; a row that UPDATES may
    // not carry one at all, since even the default would undo what the route
    // wrote. Decided per row in `planRow`, so a dry run shows exactly what a
    // commit would refuse. Same declaration and wording as PATCH and create;
    // GRC types declare none and are untouched. Reads only the caller's pack
    // section — no tenant data.
    const owned = routeOwnedFields(
      await this.packs.list<PackEntityTypeFields>(vertical, 'entityTypes'),
      mapping.targetEntityType,
    );

    // One pipeline. The parser is the only thing a file format changes; the
    // map → dry-run diff → commit below never learns which it was.
    const table = await ImportService.parse(file);
    if (table.length === 0) {
      throw new BadRequestException('The file has no header row');
    }

    const header = table[0].map((h) => h.trim());
    const dataRows = table.slice(1).filter((r) => r.some((c) => c.trim()));

    if (dataRows.length > ImportService.MAX_ROWS) {
      throw new BadRequestException(
        `${dataRows.length} rows exceeds the ${ImportService.MAX_ROWS}-row limit for one import`,
      );
    }

    const mappedColumns = new Set(mapping.fields.map((f) => f.from));
    const plan: ImportPlan = {
      mappingKey: mapping.key,
      targetEntityType: mapping.targetEntityType,
      totalRows: dataRows.length,
      creates: 0,
      updates: 0,
      skipped: 0,
      dryRun: !options.commit,
      // Surfaced rather than ignored: an unmapped column is usually a column
      // somebody expected to be imported, and finding out afterwards means
      // re-importing.
      unmappedColumns: header.filter((h) => h && !mappedColumns.has(h)),
      missingColumns: [...mappedColumns].filter((c) => !header.includes(c)),
      rows: [],
    };

    // Simulation finding 3: hand entry refuses an email the tenant already
    // holds, but two rows of ONE file carrying the same email were both
    // imported (both planned as creates against an empty match). The first
    // occurrence stands; every later one is a skip with an error, in the dry
    // run as well as the commit. Compared case-insensitively, after the
    // mapping's own transform. In-memory over the caller's own file only.
    const firstRowForEmail = new Map<string, number>();

    for (const [index, cells] of dataRows.entries()) {
      const rowPlan = await this.planRow(
        tenantId,
        mapping,
        header,
        cells,
        index + 2, // +1 for zero-index, +1 for the header line
        owned,
      );
      const email =
        typeof rowPlan.values.email === 'string'
          ? rowPlan.values.email.trim().toLowerCase()
          : '';
      if (email && rowPlan.action !== 'skip') {
        const first = firstRowForEmail.get(email);
        if (first !== undefined) {
          rowPlan.action = 'skip';
          delete rowPlan.matchedId;
          rowPlan.errors.push(
            `This email already appears on row ${first} of this file; only the first occurrence is imported.`,
          );
        } else {
          firstRowForEmail.set(email, rowPlan.row);
        }
      }
      plan.rows.push(rowPlan);
      if (rowPlan.action === 'create') plan.creates++;
      else if (rowPlan.action === 'update') plan.updates++;
      else plan.skipped++;
    }

    if (!options.commit) return plan;

    plan.committed = await this.commit(tenantId, mapping, plan, owned);
    return plan;
  }

  private async planRow(
    tenantId: string,
    mapping: ImportMappingDefinition,
    header: string[],
    cells: string[],
    rowNumber: number,
    owned: RouteOwnedField[] = [],
  ): Promise<RowPlan> {
    const values: Record<string, unknown> = {};
    const errors: string[] = [];

    for (const field of mapping.fields) {
      const columnIndex = header.indexOf(field.from);
      const raw = columnIndex >= 0 ? (cells[columnIndex] ?? '') : '';
      const value = ImportService.applyTransform(raw.trim(), field.transform);

      if (field.required && (value === '' || value === null)) {
        errors.push(`'${field.from}' is required and empty`);
        continue;
      }
      if (value === '' || value === null) continue;

      values[field.to] = value;
    }

    if (errors.length > 0) {
      return { row: rowNumber, action: 'skip', values, errors };
    }

    const match = await this.findExisting(tenantId, mapping, values);

    if (owned.length) {
      const { attributes } = ImportService.split(values);
      const refused = match
        ? firstRouteOwnedIn(owned, attributes)
        : routeOwnedViolationOnCreate(owned, attributes);
      if (refused) {
        return {
          row: rowNumber,
          action: 'skip',
          matchedId: match?.id,
          values,
          errors: [routeOwnedRefusal(refused.label)],
        };
      }
    }

    return {
      row: rowNumber,
      action: match ? 'update' : 'create',
      matchedId: match?.id,
      values,
      errors,
    };
  }

  /**
   * Find the record this row updates, by the mapping's `dedupeOn` fields.
   *
   * A mapping with no `dedupeOn` creates every time — stated in the plan as a
   * row of creates rather than hidden, because a re-run after a partial failure
   * then produces two copies of everything, and the reviewer should see that
   * before approving rather than after.
   */
  private async findExisting(
    tenantId: string,
    mapping: ImportMappingDefinition,
    values: Record<string, unknown>,
  ): Promise<UniversalEntity | null> {
    const keys = (mapping.dedupeOn ?? []).filter((k) => values[k] != null);
    if (keys.length === 0) return null;

    const qb = this.entities
      .createQueryBuilder('e')
      .where('e."tenantId" = :tenantId', { tenantId })
      .andWhere('e.type = :type', { type: mapping.targetEntityType })
      .andWhere('e."deletedAt" IS NULL');

    for (const [i, key] of keys.entries()) {
      const value = String(values[key]);
      if (ImportService.TOP_LEVEL_FIELDS.has(key)) {
        qb.andWhere(`e."${key}" = :v${i}`, { [`v${i}`]: value });
      } else {
        const attribute = key.replace(/^verticalAttributes\./, '');
        qb.andWhere(`e."verticalAttributes"->>:k${i} = :v${i}`, {
          [`k${i}`]: attribute,
          [`v${i}`]: value,
        });
      }
    }

    return qb.getOne();
  }

  private async commit(
    tenantId: string,
    mapping: ImportMappingDefinition,
    plan: ImportPlan,
    owned: RouteOwnedField[] = [],
  ): Promise<NonNullable<ImportPlan['committed']>> {
    let created = 0;
    let updated = 0;
    let failed = 0;
    const indexFailedRows: number[] = [];

    // Same call `CrmService.createEntity` and `convertEntity` make. Awaited
    // here, unlike there, so a failure can be counted and reported; it never
    // fails the row, because the record is already written.
    //
    // Tenant scope: the indexed row is the one just written under the
    // caller's own `tenantId` (JWT, never the file), and `indexEntityData`
    // writes `search_index` under that `tenantId`; its RLS policy's WITH
    // CHECK refuses any other tenant.
    const index = async (rowNumber: number, entity: Partial<UniversalEntity>) => {
      try {
        await this.search.indexEntityData(entity);
      } catch (err) {
        indexFailedRows.push(rowNumber);
        this.logger.error(
          `Import row ${rowNumber} written but not indexed for search: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    };

    for (const row of plan.rows) {
      if (row.action === 'skip') continue;

      try {
        const { columns, attributes } = ImportService.split(row.values);

        if (row.action === 'update' && row.matchedId) {
          const existing = await this.entities.findOne({
            where: { id: row.matchedId, tenantId },
          });
          if (!existing) {
            failed++;
            continue;
          }
          const merged = {
            ...columns,
            // Merge, never replace: an import that carries three columns must
            // not erase the twenty fields it says nothing about.
            verticalAttributes: {
              ...(existing.verticalAttributes ?? {}),
              ...attributes,
            },
          };
          await this.entities.update({ id: row.matchedId, tenantId }, merged);
          updated++;
          await index(row.row, { ...existing, ...merged, id: row.matchedId, tenantId });
        } else {
          // ADR 0010. Import is the THIRD producer of person/organization
          // rows, alongside `CrmService.createEntity` and `convertEntity`,
          // and the ADR names only the other two. Numbering here as well is
          // additive and deliberate: ADR 0011 §2.2 states a client record's
          // number is the one thing about its identity the server can always
          // promise, and a firm's whole client base arriving unnumbered
          // through the importer would make that promise false for exactly
          // the records most likely to be looked up against a paper file.
          // Flagged for Kyle in review rather than assumed.
          //
          // NOT in a transaction with the insert, unlike `createEntity`: this
          // loop already saves each row on its own, and wrapping the whole
          // commit would hold one counter row lock across up to 5,000 rows.
          // The cost is that a row which fails to insert burns its number —
          // an accepted gap (ADR §2.2 forbids reuse, not gaps), where holding
          // that lock is not.
          //
          // Tenant scope: `tenantId` is the caller's own, passed down from
          // `req.user.tenantId`; `tenant_record_counters` is FORCE RLS and
          // its policy's WITH CHECK refuses any other tenant's insert.
          const series = seriesFor(mapping.targetEntityType as EntityType);
          const recordNumber = series
            ? await claimRecordNumber(this.entities.manager, tenantId, series)
            : null;

          const saved = await this.entities.save(
            this.entities.create({
              tenantId,
              type: mapping.targetEntityType as EntityType,
              ...columns,
              recordNumber,
              // A created record starts at the pack's declared default for
              // each route-owned key the file left out (item 4); `planRow`
              // has already refused any other value.
              verticalAttributes: owned.length
                ? withRouteOwnedDefaults(owned, attributes)
                : attributes,
            }),
          );
          created++;
          await index(row.row, saved);
        }
      } catch (err) {
        row.errors.push(
          err instanceof Error ? err.message : String(err),
        );
        failed++;
      }
    }

    this.logger.log(
      `Import '${mapping.key}' committed for tenant ${tenantId}: ` +
        `${created} created, ${updated} updated, ${failed} failed`,
    );
    return {
      created,
      updated,
      failed,
      indexFailed: indexFailedRows.length,
      indexFailedRows,
    };
  }

  /** Entity columns a mapping may target directly; everything else is jsonb. */
  private static readonly TOP_LEVEL_FIELDS = new Set([
    'firstName',
    'lastName',
    'email',
    'phoneNumber',
    'status',
    'dueDate',
    'assignedTo',
  ]);

  private static split(values: Record<string, unknown>): {
    columns: Record<string, unknown>;
    attributes: Record<string, unknown>;
  } {
    const columns: Record<string, unknown> = {};
    const attributes: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(values)) {
      if (ImportService.TOP_LEVEL_FIELDS.has(key)) columns[key] = value;
      else attributes[key.replace(/^verticalAttributes\./, '')] = value;
    }

    return { columns, attributes };
  }

  private static applyTransform(
    value: string,
    transform?: ImportMappingDefinition['fields'][number]['transform'],
  ): string {
    if (!transform) return value;

    switch (transform) {
      case 'trim':
        return value.trim();
      case 'lowercase':
        return value.toLowerCase();
      case 'uppercase':
        return value.toUpperCase();
      case 'country_iso2':
        // Mapped, or kept as written. Never cut to two letters (simulation
        // finding 3): see `country-iso2.ts`.
        return toCountryIso2(value);
      case 'phone_e164': {
        const digits = value.replace(/[^\d+]/g, '');
        return digits.startsWith('+') ? digits : `+${digits}`;
      }
      case 'date_iso': {
        // Day-first before month-first: a firm exporting from a UK or AU system
        // writes 03/06/2026 meaning 3 June, and `new Date()` reads it as
        // 6 March — a nine-week error in a visa expiry, silently.
        const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value.trim());
        if (dmy) {
          const [, d, m, y] = dmy;
          return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
        }
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime())
          ? value
          : parsed.toISOString().slice(0, 10);
      }
      default:
        return value;
    }
  }

  /**
   * RFC-4180 CSV, including quoted fields containing commas and newlines.
   *
   * Written out rather than split on `\n` because an address field with a line
   * break inside quotes silently shifts every subsequent row by one, and the
   * result is an import that looks like it worked.
   */
  /**
   * A file to a table of strings. CSV text, or an XLSX workbook as a Buffer
   * (the first worksheet). A bare string is CSV, which keeps the original
   * call shape working.
   */
  static async parse(file: ImportFile): Promise<string[][]> {
    if (typeof file === 'string') return ImportService.parseCsv(file);
    if (file.format === 'csv') return ImportService.parseCsv(file.content);
    return ImportService.parseXlsx(file.content);
  }

  /**
   * First worksheet of an XLSX workbook, every cell as the string a human
   * sees. Dates become ISO dates rather than Excel serials, formulas their
   * cached result, rich text its plain text. Empty leading columns are kept
   * so the header and the data rows line up.
   */
  static async parseXlsx(content: Buffer): Promise<string[][]> {
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(content as unknown as ArrayBuffer);
    } catch (err) {
      throw new BadRequestException(
        `Not a readable .xlsx workbook: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const sheet = workbook.worksheets[0];
    if (!sheet) return [];

    const rows: string[][] = [];
    // `includeEmpty` so a blank row inside the data keeps its 1-based number
    // — the plan reports row numbers a human can find in Excel.
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const cells: string[] = [];
      const values = row.values as ExcelJS.CellValue[]; // 1-based; [0] is unused
      for (let c = 1; c < values.length; c++) {
        cells.push(ImportService.cellText(values[c]));
      }
      rows.push(cells);
    });
    return rows;
  }

  private static cellText(v: ExcelJS.CellValue): string {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
      if ('richText' in v) return v.richText.map((t) => t.text).join('');
      if ('result' in v) return ImportService.cellText(v.result as ExcelJS.CellValue);
      if ('text' in v) return String(v.text);
      if ('error' in v) return '';
    }
    return String(v);
  }

  static parseCsv(input: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let inQuotes = false;

    const text = input.replace(/^﻿/, '').replace(/\r\n/g, '\n');

    for (let i = 0; i < text.length; i++) {
      const char = text[i];

      if (inQuotes) {
        if (char === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i++;
          } else inQuotes = false;
        } else cell += char;
        continue;
      }

      if (char === '"') inQuotes = true;
      else if (char === ',') {
        row.push(cell);
        cell = '';
      } else if (char === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += char;
    }

    if (cell !== '' || row.length > 0) {
      row.push(cell);
      rows.push(row);
    }

    return rows;
  }
}
