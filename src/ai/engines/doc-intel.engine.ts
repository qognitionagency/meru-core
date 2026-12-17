import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';
import { OpenAI } from 'openai';
import { AiService, type AiProvenance } from '../ai.service';

// ── Types ─────────────────────────────────────────────────────────────────

export type DocumentKind =
  | 'passport'
  | 'national_id'
  | 'payslip'
  | 'bank_statement'
  | 'employment_contract'
  | 'skills_assessment'
  | 'trade_invoice'
  | 'bill_of_lading'
  | 'police_clearance'
  | 'health_assessment'
  | 'unknown';

export interface DocIntelRequest {
  tenantId: string;
  documentId: string;
  kind: DocumentKind;
  fileBuffer?: Buffer;
  base64Image?: string;
  fileUrl?: string;
  mimeType: string;
}

export interface ExtractedField {
  key: string;
  value: string | null;
  confidence: number;
}

export interface FraudSignal {
  type:
    | 'exif_anomaly'
    | 'font_inconsistency'
    | 'duplicate_document'
    | 'metadata_mismatch'
    | 'ai_confidence_low';
  severity: 'low' | 'medium' | 'high';
  details: string;
}

export interface DocIntelResult {
  documentId: string;
  kind: DocumentKind;
  extractedFields: ExtractedField[];
  rawText?: string;
  fraudSignals: FraudSignal[];
  overallConfidence: number;
  fraudRisk: 'none' | 'low' | 'medium' | 'high';
  contentHash: string;
  processedAt: Date;
  modelUsed: string;
  /**
   * Which AI credential answered this extraction — the same evidence
   * `AiResponse.provenance` carries. `null` when `modelUsed` is `stub` or
   * `heuristic`: no document content left this process at all, which is its
   * own, stronger residency answer and is not conflated with either
   * provenance value here.
   */
  provenance: AiProvenance | null;
}

// ── Field specs per kind ──────────────────────────────────────────────────

const EXTRACTION_SPECS: Record<DocumentKind, string[]> = {
  passport: [
    'passportNumber',
    'firstName',
    'lastName',
    'dateOfBirth',
    'nationality',
    'issueDate',
    'expiryDate',
    'placeOfBirth',
    'sex',
    'mrz1',
    'mrz2',
  ],
  national_id: [
    'idNumber',
    'firstName',
    'lastName',
    'dateOfBirth',
    'nationality',
    'issueDate',
    'expiryDate',
    'address',
  ],
  payslip: [
    'employeeName',
    'employerId',
    'periodStart',
    'periodEnd',
    'grossPay',
    'netPay',
    'taxWithheld',
    'currency',
  ],
  bank_statement: [
    'accountName',
    'accountNumber',
    'bsb',
    'institution',
    'statementPeriod',
    'openingBalance',
    'closingBalance',
    'currency',
  ],
  employment_contract: [
    'employerName',
    'employerAbn',
    'employeeName',
    'positionTitle',
    'anzscoCode',
    'startDate',
    'salary',
    'employmentType',
  ],
  skills_assessment: [
    'assessingBody',
    'applicantName',
    'occupation',
    'anzscoCode',
    'assessmentDate',
    'outcome',
    'referenceNumber',
  ],
  trade_invoice: [
    'invoiceNumber',
    'seller',
    'buyer',
    'invoiceDate',
    'goods',
    'hsCode',
    'value',
    'currency',
    'shipmentOrigin',
    'shipmentDestination',
    'incoterms',
  ],
  bill_of_lading: [
    'blNumber',
    'vesselName',
    'voyageNumber',
    'portOfLoading',
    'portOfDischarge',
    'shipper',
    'consignee',
    'cargoDescription',
    'containerNumbers',
    'shipmentDate',
  ],
  police_clearance: [
    'issueCountry',
    'issueDate',
    'applicantName',
    'dateOfBirth',
    'referenceNumber',
    'outcome',
    'issuingAuthority',
  ],
  health_assessment: [
    'hapId',
    'applicantName',
    'examDate',
    'outcome',
    'conditions',
    'examinationCenter',
  ],
  unknown: ['text'],
};

// ── DocIntelEngine ─────────────────────────────────────────────────────────

@Injectable()
export class DocIntelEngine {
  private readonly logger = new Logger(DocIntelEngine.name);

  /**
   * Data residency, not just wiring.
   *
   * This engine used to build its own `OpenAI` client at constructor time off
   * a bare `OPENAI_API_KEY` — a process-lifetime singleton with no idea which
   * tenant's request it was serving. A tenant that connected its own provider
   * specifically so passports, payslips and health assessments never left for
   * OpenAI (`PUT /integrations/connectors/openai` — self-hosted, DeepSeek,
   * whatever the corridor's residency rule requires) still had every document
   * sent to the platform's own account regardless. `AiService.clientFor`
   * resolves the tenant's connector first and never falls through to the
   * platform key once one is found; this engine now asks it per-request
   * instead of holding a client of its own.
   */
  constructor(private readonly ai: AiService) {}

  async process(request: DocIntelRequest): Promise<DocIntelResult> {
    const startMs = Date.now();
    const fraudSignals: FraudSignal[] = [];

    // 1. Content hash, returned to the caller for their own records only.
    //
    // There is deliberately no "seen before" check here. A process-wide set
    // of every hash used to raise `duplicate_document` ("cross-tenant
    // duplicate detected") when a hash came round again, which told one firm
    // that another firm on the platform held the same passport — a
    // cross-tenant oracle (ADR 0028 C11, §7 row 42). It was not a real
    // duplicate check either: empty after every restart and different on
    // every instance. A per-firm duplicate check, if wanted, needs a
    // persisted tenant-keyed store and its own decision about whether one
    // client may learn of another's upload. Spec:
    // doc-intel-cross-tenant.spec.ts.
    const contentHash = this.hashContent(request);

    // 2. EXIF / format checks
    fraudSignals.push(...this.checkExifAnomalies(request));

    // 3. AI extraction — resolved per request, per tenant. Tenant scope:
    // `request.tenantId` comes from the caller's JWT
    // (`EnginesController.processDocument`), never the request body.
    let extractedFields: ExtractedField[] = [];
    let rawText = '';
    let overallConfidence = 0;
    let modelUsed = 'stub';
    let provenance: AiProvenance | null = null;

    let client: OpenAI | null = null;
    if (request.base64Image || request.fileUrl) {
      try {
        const resolved = await this.ai.clientFor(request.tenantId);
        client = resolved.client;
        provenance = { source: resolved.source };
      } catch (err: unknown) {
        // Only ONE signal legitimately degrades to the heuristic path:
        // `clientFor` throwing its own `ServiceUnavailableException` means
        // nothing is configured anywhere — no tenant connector, no platform
        // key — the same state `!this.openai` used to represent, and the
        // 0.45-confidence heuristic result (routed to human review by
        // `overallConfidence`'s own cap) is the honest answer to that.
        //
        // Any OTHER error — `AiTenantContextUnboundError` (the connection is
        // not actually bound to this tenant, so a real connector's presence
        // or absence could not be trusted either way), an undecryptable
        // connector row, a network failure resolving one — means a real
        // client might exist and simply could not be reached or trusted.
        // §7.3: silently substituting the heuristic path there would render
        // "this tenant's document pipeline is broken" as an ordinary
        // low-confidence extraction, indistinguishable from a genuinely
        // unconfigured tenant. Fail the request instead of guessing.
        if (err instanceof ServiceUnavailableException) {
          this.logger.warn(
            `No AI client available for tenant ${request.tenantId}: ` +
              err.message,
          );
        } else {
          this.logger.error(
            `AI client resolution failed for tenant ${request.tenantId} — ` +
              `refusing to fall back to the heuristic path for this: ` +
              (err instanceof Error ? err.message : String(err)),
          );
          throw err;
        }
      }
    }

    if (client) {
      try {
        const result = await this.extractWithVision(request, client);
        extractedFields = result.fields;
        rawText = result.rawText;
        overallConfidence = result.confidence;
        modelUsed = result.model;

        if (overallConfidence < 0.5) {
          fraudSignals.push({
            type: 'ai_confidence_low',
            severity: 'medium',
            details: `AI confidence ${(overallConfidence * 100).toFixed(0)}% — document may be illegible or tampered`,
          });
        }

        fraudSignals.push(
          ...this.checkFieldConsistency(extractedFields, request.kind),
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Vision extraction via ${provenance?.source} failed for ${request.documentId}: ${msg}`,
        );
        modelUsed = 'error';
        // A failed call against a resolved tenant connector must not retry
        // against the platform key — that is exactly the residency bypass
        // this pass closes. The extraction is reported failed, not silently
        // re-routed; provenance stays set so the failure is attributable.
      }
    } else {
      // No vision API or no image — apply heuristic regex extraction.
      // Confidence is capped at 0.45 to ensure human review of every result.
      const rawTextBuffer = request.fileBuffer?.toString('utf8') ?? '';
      extractedFields = this.heuristicExtraction(request.kind, rawTextBuffer);
      overallConfidence =
        (extractedFields.filter((f) => f.value !== null).length /
          Math.max(extractedFields.length, 1)) *
        0.45;
      modelUsed = 'heuristic';
      provenance = null;
    }

    const fraudRisk = this.computeFraudRisk(fraudSignals);

    this.logger.log(
      `DocIntel ${request.documentId} kind=${request.kind} conf=${overallConfidence.toFixed(2)} risk=${fraudRisk} provenance=${provenance?.source ?? 'none'} ${Date.now() - startMs}ms`,
    );

    return {
      documentId: request.documentId,
      kind: request.kind,
      extractedFields,
      rawText: rawText || undefined,
      fraudSignals,
      overallConfidence,
      fraudRisk,
      contentHash,
      processedAt: new Date(),
      modelUsed,
      provenance,
    };
  }

  // ── Vision extraction ─────────────────────────────────────────────────────

  private async extractWithVision(
    request: DocIntelRequest,
    client: OpenAI,
  ): Promise<{
    fields: ExtractedField[];
    rawText: string;
    confidence: number;
    model: string;
  }> {
    const fieldKeys =
      EXTRACTION_SPECS[request.kind] ?? EXTRACTION_SPECS.unknown;
    const model = 'gpt-4o';

    const systemPrompt = `You are a document intelligence system for regulatory compliance.
Extract the following fields precisely. Return ONLY valid JSON:
{
  "rawText": "<full text from document>",
  "confidence": <0.0-1.0>,
  "fields": { ${fieldKeys.map((f) => `"${f}": "<value or null>"`).join(', ')} }
}
Never invent values. Set null if a field is absent. If you suspect tampering, set confidence below 0.5.`;

    const imageContent: OpenAI.Chat.ChatCompletionContentPart =
      request.base64Image
        ? {
            type: 'image_url',
            image_url: {
              url: `data:${request.mimeType};base64,${request.base64Image}`,
              detail: 'high',
            },
          }
        : {
            type: 'image_url',
            image_url: { url: request.fileUrl!, detail: 'high' },
          };

    const response = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            imageContent,
            { type: 'text', text: `Document kind: ${request.kind}` },
          ],
        },
      ],
      max_tokens: 1500,
      temperature: 0,
    });

    const raw = response.choices[0]?.message?.content ?? '{}';
    let parsed: {
      rawText?: string;
      confidence?: number;
      fields?: Record<string, string | null>;
    };

    try {
      parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
    } catch {
      parsed = { rawText: raw, confidence: 0.3, fields: {} };
    }

    return {
      fields: fieldKeys.map((key) => ({
        key,
        value: parsed.fields?.[key] ?? null,
        confidence:
          parsed.fields?.[key] != null ? (parsed.confidence ?? 0.7) : 0,
      })),
      rawText: parsed.rawText ?? '',
      confidence: parsed.confidence ?? 0.5,
      model,
    };
  }

  // ── Fraud checks ──────────────────────────────────────────────────────────

  private checkExifAnomalies(request: DocIntelRequest): FraudSignal[] {
    const signals: FraudSignal[] = [];

    if (request.kind === 'passport' && request.mimeType === 'image/gif') {
      signals.push({
        type: 'exif_anomaly',
        severity: 'high',
        details: 'Passport submitted as GIF — unexpected format',
      });
    }

    if (
      request.base64Image &&
      request.kind === 'passport' &&
      request.base64Image.length < 68000
    ) {
      signals.push({
        type: 'exif_anomaly',
        severity: 'low',
        details: 'Image unusually small for a passport scan',
      });
    }

    return signals;
  }

  private checkFieldConsistency(
    fields: ExtractedField[],
    kind: DocumentKind,
  ): FraudSignal[] {
    const signals: FraudSignal[] = [];
    const get = (key: string) =>
      fields.find((f) => f.key === key)?.value ?? null;

    if (kind === 'passport') {
      const issueDate = get('issueDate');
      const expiryDate = get('expiryDate');
      if (issueDate && expiryDate) {
        const issue = new Date(issueDate);
        const expiry = new Date(expiryDate);
        if (expiry <= issue) {
          signals.push({
            type: 'font_inconsistency',
            severity: 'high',
            details:
              'Passport expiry is not after issue date — likely tampered',
          });
        }
        const yearsValid =
          (expiry.getTime() - issue.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
        if (yearsValid > 12 || yearsValid < 1) {
          signals.push({
            type: 'font_inconsistency',
            severity: 'medium',
            details: `Validity period ${yearsValid.toFixed(1)} years is outside normal range`,
          });
        }
      }

      const dob = get('dateOfBirth');
      if (dob) {
        const age =
          (Date.now() - new Date(dob).getTime()) /
          (365.25 * 24 * 60 * 60 * 1000);
        if (age < 0 || age > 120) {
          signals.push({
            type: 'metadata_mismatch',
            severity: 'high',
            details: `Date of birth implies implausible age ${age.toFixed(0)}`,
          });
        }
      }
    }

    if (kind === 'employment_contract') {
      const salary = get('salary');
      if (salary) {
        const num = parseFloat(salary.replace(/[^0-9.]/g, ''));
        if (num < 10_000 || num > 10_000_000) {
          signals.push({
            type: 'metadata_mismatch',
            severity: 'medium',
            details: `Salary ${salary} outside plausible range`,
          });
        }
      }
    }

    return signals;
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private computeFraudRisk(
    signals: FraudSignal[],
  ): DocIntelResult['fraudRisk'] {
    const high = signals.filter((s) => s.severity === 'high').length;
    const med = signals.filter((s) => s.severity === 'medium').length;
    if (high >= 1) return 'high';
    if (med >= 2) return 'medium';
    if (med >= 1 || signals.length > 0) return 'low';
    return 'none';
  }

  private hashContent(request: DocIntelRequest): string {
    const input =
      request.base64Image ??
      request.fileUrl ??
      request.fileBuffer?.toString('base64') ??
      '';
    return crypto.createHash('sha256').update(input).digest('hex');
  }

  // Heuristic extraction from raw text when vision API is unavailable.
  // Confidence is capped at 0.45 to flag every result for human review.
  private heuristicExtraction(
    kind: DocumentKind,
    rawText: string,
  ): ExtractedField[] {
    const keys = EXTRACTION_SPECS[kind] ?? [];
    if (!rawText) {
      return keys.map((key) => ({ key, value: null, confidence: 0 }));
    }

    return keys.map((key) => {
      const value = this.extractFieldByHeuristic(key, rawText);
      return { key, value, confidence: value !== null ? 0.45 : 0 };
    });
  }

  private extractFieldByHeuristic(key: string, text: string): string | null {
    const t = text.replace(/\s+/g, ' ');

    // Date fields — ISO and dd/mm/yyyy and dd MMM yyyy
    if (
      key.toLowerCase().includes('date') ||
      key === 'statementPeriod' ||
      key === 'assessmentDate' ||
      key === 'examDate'
    ) {
      const iso = t.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
      if (iso) return iso;
      const dmy = t.match(/\b(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})\b/)?.[1];
      if (dmy) return dmy;
      const textDate = t.match(
        /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i,
      )?.[1];
      return textDate ?? null;
    }

    // Passport / document numbers
    if (key === 'passportNumber') {
      return t.match(/\b([A-Z]{1,2}[0-9]{6,9})\b/)?.[1] ?? null;
    }
    if (key === 'idNumber') {
      return t.match(/\b([A-Z0-9]{6,15})\b/)?.[1] ?? null;
    }
    if (key === 'referenceNumber' || key === 'hapId' || key === 'blNumber') {
      return (
        t.match(/\b(?:ref|no\.?|number|#)\s*:?\s*([A-Z0-9/-]{4,20})\b/i)?.[1] ??
        null
      );
    }

    // Name fields — two adjacent capitalised tokens
    if (
      key === 'firstName' ||
      key === 'lastName' ||
      key === 'employeeName' ||
      key === 'applicantName' ||
      key === 'accountName'
    ) {
      const names = t.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/);
      if (!names) return null;
      const parts = names[1].split(' ');
      if (key === 'firstName') return parts[0] ?? null;
      if (key === 'lastName') return parts[parts.length - 1] ?? null;
      return names[1];
    }

    // Monetary values
    if (
      key === 'grossPay' ||
      key === 'netPay' ||
      key === 'salary' ||
      key === 'openingBalance' ||
      key === 'closingBalance' ||
      key === 'value'
    ) {
      return (
        t
          .match(
            /\b(?:USD|AUD|GBP|CAD|AED|SAR|EUR|QAR|BHD)?\s*[\d,]+(?:\.\d{1,2})?\b/,
          )?.[0]
          ?.trim() ?? null
      );
    }

    // Currency codes
    if (key === 'currency') {
      return (
        t.match(/\b(USD|AUD|GBP|CAD|AED|SAR|EUR|QAR|BHD|NZD)\b/)?.[1] ?? null
      );
    }

    // Account / IBAN / BSB numbers
    if (key === 'accountNumber') {
      return t.match(/\b(\d{6,18})\b/)?.[1] ?? null;
    }
    if (key === 'bsb') {
      return t.match(/\b(\d{3}-?\d{3})\b/)?.[1] ?? null;
    }

    // MRZ lines (88-char lines of capital letters, digits, chevrons)
    if (key === 'mrz1') {
      return t.match(/([A-Z0-9<]{44})/)?.[1] ?? null;
    }
    if (key === 'mrz2') {
      const all = t.match(/([A-Z0-9<]{44})/g);
      return all?.[1] ?? null;
    }

    // Nationality / country codes
    if (key === 'nationality' || key === 'flag' || key === 'issueCountry') {
      return t.match(/\b([A-Z]{3})\b/)?.[1] ?? null;
    }

    // Outcome fields
    if (key === 'outcome') {
      const m = t.match(
        /\b(approved|denied|refused|granted|failed|passed|unsuitable|suitable)\b/i,
      );
      return m?.[1]?.toLowerCase() ?? null;
    }

    // Generic: look for value after the field name
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nearby = t.match(
      new RegExp(`${escaped}[\\s:]*([^\\n,.;]{3,60})`, 'i'),
    );
    return nearby?.[1]?.trim() ?? null;
  }

  computeContentHash(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
  }
}
