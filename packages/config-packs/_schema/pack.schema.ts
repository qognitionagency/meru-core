import { z } from 'zod';

// ── Primitive reusables ────────────────────────────────────────────────────

const SemVer = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'must be semver x.y.z');

const HttpUrl = z.string().url();

/** A dot path into `verticalAttributes`, e.g. `matter.stage`. ADR 0030 D1. */
const AttributePath = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const LocaleCode = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'must be BCP-47 like en or en-AU');

// ── Form field definition ──────────────────────────────────────────────────

const FormFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum([
    'text', 'email', 'phone', 'date', 'select', 'multiselect',
    'file', 'checkbox', 'textarea', 'number', 'currency', 'country',
  ]),
  required: z.boolean().default(false),
  validation: z.object({
    pattern: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  }).optional(),
  helpText: z.string().optional(),
  dependsOn: z.object({ field: z.string(), value: z.unknown() }).optional(),
});

// ── Workflow step ──────────────────────────────────────────────────────────

const WorkflowStepSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(['form', 'review', 'document', 'payment', 'decision', 'notification', 'api_call']),
  assignedRole: z.string().optional(),
  /**
   * ADR 0027 — a transition leaving this step may only be taken by an actor
   * holding a non-null `practitionerCredential` (checked live at transition
   * time, not via a pack-declared role — see the ADR for why this narrows
   * ADR 0001 §7's original `signOffRole` design). Deliberately just a
   * boolean: ImmiStack has exactly one sign-off-capable practice role today,
   * so there is nothing to *name* yet. See ADR 0027 §10 for when to add a
   * `signOffRole` field back.
   */
  requiresSignOff: z.boolean().default(false),
  /**
   * ADR 0030 D1 — leaving this step is refused (409 `MER-RES-0006`) while an
   * inbound charge on the record, or on its unattached client ledger, is
   * pending or failed. Read by `PaymentGateService` on both stage-write
   * paths. Opt-in policy: a step's `type: "payment"` does NOT arm it.
   * Arming it requires the workflow to declare `stageAttribute` (the loader
   * refuses the pack otherwise, `stageBindingProblems`).
   */
  paymentGate: z.boolean().default(false),
  /**
   * This step is at or after the point the record was submitted to the
   * authority it is filed with (lodged, filed, returned). Read by core
   * through the workflow's `stageAttribute` wherever a rule depends on
   * "has this been submitted yet" — first, the VAC reconciliation-alert
   * dismissal's audit severity (`VacService.dismissAlert`) — so core holds no
   * list of any vertical's stage names (§5.5). Optional: a workflow that marks
   * no step leaves "submitted?" unknown, and callers must treat it as unknown.
   * ADR 0030 D1a: allowed only in a workflow for a type whose workflows
   * declare `stageAttribute`, and one step id must be flagged the same way in
   * every stage-binding workflow (the loader refuses the pack otherwise,
   * `stageBindingProblems`).
   */
  atOrAfterSubmission: z.boolean().optional(),
  slaHours: z.number().positive().optional(),
  formFields: z.array(FormFieldSchema).optional(),
  transitions: z.array(z.object({
    to: z.string(),
    label: z.string(),
    condition: z.string().optional(),
  })).optional(),
  requiredDocuments: z.array(z.string()).optional(),
  apiAction: z.object({
    adapterId: z.string(),
    method: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
});

// ── Regulator / government endpoint ───────────────────────────────────────

const RegulatorSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    country: z.string().length(2),
    baseUrl: HttpUrl.optional(),
    authMethod: z.enum(['api_key', 'oauth2', 'mtls', 'none']).default('none'),
    /**
     * The INT adapter that talks to this regulator. Required only when
     * `availability` is `adapter`; see below.
     */
    adapterId: z.string().optional(),
    /**
     * Whether this regulator can actually be reached today.
     *
     * Added because both packs declared regulators with `adapterId` values that
     * matched no adapter in `src/integrations/adapters/` — `au-vevo`,
     * `uae-cbuae`, `refinitiv-worldcheck`, `dowjones-rnc`, `finacle-core`,
     * `uae-local-sanctions`. Two of those (`uae-cbuae`) were named by live
     * workflow steps, so the step would resolve `undefined` and fail as a
     * missing capability rather than as a broken reference.
     *
     * Most of them were never bugs of intent: WorldCheck, Dow Jones and Finacle
     * are real integrations that cannot exist in code until someone signs a
     * contract. The mistake was expressing "planned" as a pointer to nothing.
     * They are now declared honestly, which also lets a UI say "requires a
     * licence" instead of showing a connector that silently does nothing.
     */
    availability: z
      .enum([
        /** An adapter exists and is registered. */
        'adapter',
        /** Real integration, blocked on a commercial contract or a government licence. */
        'licence_required',
        /** Intended, no adapter and no blocker yet. */
        'planned',
      ])
      .default('adapter'),
    sandboxUrl: HttpUrl.optional(),
    documentation: HttpUrl.optional(),
  })
  .refine((r) => r.availability !== 'adapter' || !!r.adapterId, {
    message:
      "adapterId is required when availability is 'adapter' — a regulator " +
      'claiming an adapter must name one that exists',
    path: ['adapterId'],
  });

// ── KPI definition ────────────────────────────────────────────────────────

/**
 * How a KPI gets its number.
 *
 * Optional, and its absence is meaningful: a KPI with a label, a unit and a
 * target but no `metric` is a *declared* indicator nothing computes. That was
 * every KPI in both packs until now — which is why "KPI & Performance
 * Monitoring" rendered targets against blanks. A KPI with no metric resolves to
 * `value: null` with a reason, never to zero: a zero is a measurement, and
 * showing one for an unmeasured indicator is the same failure mode as a green
 * screening result from an empty watchlist.
 */
const KpiMetricSchema = z.object({
  /** Entity type the figure is computed over. */
  source: z.string().min(1),
  aggregate: z.enum(['count', 'percentage', 'average_days', 'sum']),
  /** Which records count. Absent means every record of `source`. */
  when: z.unknown().optional(),
  /**
   * `percentage` only: the population the numerator is a share of. Absent
   * means every record of `source`.
   */
  of: z.unknown().optional(),
  /** `sum`: the numeric field. `average_days`: the earlier date field. */
  field: z.string().optional(),
  /**
   * `average_days` only: the later date field. Absent means now, which is what
   * "average age of an open case" wants.
   */
  until: z.string().optional(),
});

const KpiSchema = z.object({
  key: z.string(),
  label: z.string(),
  unit: z.enum(['count', 'percentage', 'days', 'hours', 'currency', 'score']),
  target: z.number().optional(),
  alert: z.object({ threshold: z.number(), direction: z.enum(['above', 'below']) }).optional(),
  metric: KpiMetricSchema.optional(),
});

// ── Role definition ───────────────────────────────────────────────────────

const RoleSchema = z.object({
  key: z.string(),
  label: z.string(),
  permissions: z.array(z.string()),
  inherits: z.array(z.string()).optional(),
});

// ── Document type ─────────────────────────────────────────────────────────

const DocumentTypeSchema = z.object({
  key: z.string(),
  label: z.string(),
  required: z.boolean().default(false),
  /**
   * When this requirement applies, as JsonLogic over the record.
   *
   * Absent means always. This is what makes per-subclass checklists possible
   * without core learning what a subclass is: the pack writes
   * `{"==": [{"var": "visaSubclass"}, "482"]}` and the generic evaluator in
   * DOC decides. Both packs previously carried one flat list, so a 485 applicant
   * was asked for an employer nomination and a 482 applicant was not asked for
   * evidence of study.
   *
   * Evaluated against the record's `verticalAttributes` plus its top-level
   * `type` and `status`, so `visaSubclass`, `status` and `type` are all
   * addressable. Name a field the entity type declares (the loader warns on
   * one it does not): `matter.subclass` was read by every subclass condition
   * here and written by nothing, so 13 requirements vanished from every case.
   * A condition the record cannot answer renders "may apply", never dropped.
   *
   * With no `entityId` on the request there is nothing to evaluate against, and
   * every conditional requirement is reported with `appliesWhen` unresolved
   * rather than silently included or excluded — the same "we did not look"
   * distinction `uploaded: null` draws.
   */
  appliesWhen: z.unknown().optional(),
  acceptedFormats: z.array(z.string()),
  maxSizeMb: z.number().positive().default(10),
  aiExtraction: z.object({
    enabled: z.boolean().default(false),
    fields: z.array(z.string()).optional(),
  }).optional(),
  fraudChecks: z.object({
    exifAnalysis: z.boolean().default(false),
    duplicateHash: z.boolean().default(false),
    fontConsistency: z.boolean().default(false),
  }).optional(),
});

// ── Document templates (generation) ───────────────────────────────────────

/**
 * A document the platform *produces*, as opposed to `documentTypes`, which are
 * documents it collects.
 *
 * Layer 4 vocabulary, read by one generic renderer in DOC. A cost agreement, a
 * tax invoice and a grant letter are the same operation — substitute values into
 * a laid-out page and store the result as a versioned document — and none of
 * their wording belongs in `src/` (CLAUDE.md §5.5). The renderer knows about
 * headings, paragraphs, tables and signature blocks; it has never heard of a
 * visa.
 *
 * Deliberately a block list rather than HTML or a template language. HTML would
 * need a browser to paginate, which cannot run in a 60-second serverless
 * function; a template language authored by a non-engineer in a multi-tenant
 * pack is the sandbox-escape risk CLAUDE.md §4.2.3 rules out for `rules[]`, and
 * the same reasoning applies here.
 */
const DocumentBlockSchema = z.object({
  type: z.enum([
    'heading',
    'paragraph',
    'spacer',
    'keyValue',
    'table',
    'list',
    'signature',
    'pageBreak',
  ]),
  /** Heading/paragraph text, or a label for keyValue/signature. Supports `{{path}}`. */
  text: z.string().optional(),
  /** 1–3 for headings. Ignored by other block types. */
  level: z.number().int().min(1).max(3).optional(),
  /** `keyValue` rows: label on the left, resolved value on the right. */
  rows: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .optional(),
  /** `table` header cells. */
  columns: z.array(z.string()).optional(),
  /**
   * `table` body source: a `{{path}}` to an array in the render context. Each
   * item is projected through `cells`.
   */
  from: z.string().optional(),
  /** `table` cell expressions, evaluated per item of `from`. */
  cells: z.array(z.string()).optional(),
  /** `list` items. Supports `{{path}}`. */
  items: z.array(z.string()).optional(),
  /**
   * `table` relative column widths, one per column. Absent means equal columns,
   * which squeezes a description to the width of a date.
   */
  widths: z.array(z.number().positive()).optional(),
  /** `signature`: who signs. Renders a ruled line, a name and a date field. */
  signatories: z.array(z.string()).optional(),
  /** Points. Omitted means the renderer's default for the block type. */
  fontSize: z.number().positive().optional(),
  bold: z.boolean().optional(),
});

const DocumentTemplateSchema = z.object({
  key: z.string(),
  label: z.string(),
  /**
   * Where the generated document is filed. Matches a `documentTypes[].key` when
   * the output also satisfies a checklist requirement — a signed cost agreement
   * is both produced and required.
   */
  documentTypeKey: z.string().optional(),
  /** Filename stem. Supports `{{path}}`; the renderer appends `.pdf`. */
  fileName: z.string().optional(),
  pageSize: z.enum(['A4', 'LETTER']).default('A4'),
  /** Repeated at the top of every page. */
  header: z.string().optional(),
  /** Repeated at the foot, alongside "Page n of m". */
  footer: z.string().optional(),
  /**
   * Context paths that must resolve before rendering. A cost agreement with no
   * fee amount is worse than no cost agreement, so the generator refuses rather
   * than emitting a document with a blank where the number goes.
   */
  requires: z.array(z.string()).optional(),
  /**
   * ADR 0035 D4 (A1): context paths that must be exactly `true` before
   * rendering. `requires` accepts any present value, and `false` is present;
   * a document whose title states a status (a tax invoice: the firm is
   * registered for the tax) must refuse when the firm said no or has not said.
   * Generation names every path that is not `true`, like `requires`.
   */
  requiresTrue: z.array(z.string()).optional(),
  blocks: z.array(DocumentBlockSchema),
});

// ── Firm setup (ADR 0035 D14) ──────────────────────────────────────────────

/**
 * One business registration a firm is asked for in setup step 1. `scheme` is
 * a format code core knows (`src/tenant/services/registration-formats.ts`);
 * the loader refuses a pack naming one it does not. The label is the pack's:
 * core never shows the scheme's local name.
 */
const RegistrationSchemeSchema = z.object({
  scheme: z.string().min(1).max(32),
  label: z.string().min(1),
  required: z.boolean().default(false),
});

/**
 * What the firm setup wizard asks that differs by country or vertical. Only
 * `registrationSchemes` exists so far; bank schemes, account purposes,
 * credential types and step copy arrive with the steps that read them, each
 * as its own three-part schema change.
 */
const FirmSetupSchema = z.object({
  registrationSchemes: z.array(RegistrationSchemeSchema).optional(),
});

// ── Screening configuration ────────────────────────────────────────────────

const ScreeningConfigSchema = z.object({
  enabled: z.boolean().default(false),
  lists: z.array(z.enum(['ofac', 'eu', 'un', 'uk_hmt', 'uae_local', 'custom'])),
  threshold: z.number().min(0).max(1).default(0.85),
  autoEscalate: z.boolean().default(true),
  pepCheck: z.boolean().default(false),
  adverseMedia: z.boolean().default(false),
});

// ── Compliance rules ──────────────────────────────────────────────────────

const ComplianceRulesSchema = z.object({
  dataResidency: z.string().length(2).optional(),
  retentionYears: z.number().positive().optional(),
  encryptionRequired: z.boolean().default(true),
  auditRequired: z.boolean().default(true),
  regulatoryFrameworks: z.array(z.string()).optional(),
  reportingObligations: z.array(z.object({
    trigger: z.string(),
    reportType: z.string(),
    deadline: z.string(),
    regulatorId: z.string(),
  })).optional(),
  /**
   * ADR 0025 — one shared rejection-reason vocabulary for staff reviewing an
   * uploaded document, not one list per `documentTypes[]` entry (authoring
   * burden without a demonstrated need; see the ADR §10 trigger to revisit).
   * `compliance` is already persisted wholesale by the loader's key list, so
   * this is a two-part commit (this schema change + `npm run packs:schema`),
   * not the three-part rule CLAUDE.md §4.2 warns about for a genuinely new
   * top-level array.
   */
  documentReview: z.object({
    rejectionReasons: z.array(z.object({
      key: z.string().min(1),
      label: z.string().min(1),
    })),
  }).optional(),
  /**
   * ADR 0026 §4 (adopted from ADR 0008 §2 D4) — the PAN detector's
   * enforcement mode. Defaults to `off`, which is a true no-op: the five call
   * sites this gates (comments, thread messages, document analysis,
   * card-authority `purpose`, revocation `reason`) do not even run the
   * scanner when this is `off`, so a pack that omits it — every GRC pack
   * today — is byte-identical to before this key existed. `compliance` is
   * already persisted wholesale by the loader's key list
   * (`config-pack-loader.service.ts:439`), so this is a two-part commit (this
   * schema change + `npm run packs:schema`), not the three-part rule
   * workspace CLAUDE.md §6 warns about for a genuinely new top-level array.
   */
  cardDataGuard: z.object({
    mode: z.enum(['off', 'warn', 'block']).default('off'),
    redactExtraction: z.boolean().default(false),
  }).optional(),
});

// ── AI prompt library ─────────────────────────────────────────────────────

/**
 * The vertical's prompt library. This is Layer 4 for the AI gateway.
 *
 * It lives in the pack rather than in `ai_prompts` rows because a per-tenant
 * table has to be seeded per tenant, and it was not: `GET /ai/prompts`
 * returned `[]` on production and `POST /ai/execute` answered every request
 * with `500 Prompt not found`, for every tenant, while the route was recorded
 * as shipped. A pack ships with the vertical, so a new tenant inherits a
 * working library the moment it is pinned — nothing to remember, nothing to
 * seed. `ai_prompts` remains as the per-tenant *override* layer.
 *
 * `requireCitations` defaults true: CLAUDE.md §6.3 makes citation enforcement
 * a condition of shipping AI at all, so an author has to opt a prompt *out*
 * deliberately rather than forget to opt it in.
 */
const PromptSchema = z.object({
  key: z.string().min(1),
  category: z.enum([
    'entity_analysis',
    'document_processing',
    'workflow_decision',
    'data_extraction',
    'validation',
  ]),
  description: z.string().optional(),
  /**
   * Supports `{{INPUT}}`, `{{VERTICAL}}`, `{{TENANT_ID}}` and any
   * `{{UPPERCASED_CONTEXT_KEY}}` the caller passes in `context`.
   */
  prompt: z.string().min(20),
  provider: z.enum(['openai', 'anthropic', 'local']).default('openai'),
  model: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  requireCitations: z.boolean().default(true),
  /**
   * The one to use when a caller names a category but no key. Exactly one per
   * category should set it; the resolver takes the first and is deterministic
   * about which, but two defaults in one category is an authoring error.
   */
  isCategoryDefault: z.boolean().default(false),
});

// ── Messaging: templates and sequences ────────────────────────────────────

/**
 * Outbound message templates, same reasoning as the prompt library above —
 * `notification_templates` was also empty in production, which made every
 * "email template" feature in both specs non-functional regardless of whether
 * a mail transport was configured.
 */
const MessageTemplateSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  channel: z.enum(['email', 'sms', 'push', 'in_app']).default('email'),
  /** Ignored for sms/push; kept required for email so none ships subject-less. */
  subject: z.string().default(''),
  /** Plain-text body. `{{variable}}` placeholders. */
  body: z.string().min(1),
  htmlBody: z.string().optional(),
  /**
   * Declared placeholder names. Used to tell a caller which variables a
   * template expects instead of silently rendering `{{firstName}}` to a client.
   */
  variables: z.array(z.string()).default([]),
});

// ── Declarative rules (json-logic) ────────────────────────────────────────

/**
 * A named predicate over an entity, expressed as JsonLogic.
 *
 * JsonLogic and not an expression string, for one reason that outweighs
 * ergonomics: a config pack is authored by a non-engineer and loaded from disk
 * at boot, so an expression language with host access would be a sandbox escape
 * with a JSON file for a payload. JsonLogic has no host access by construction —
 * it is data, and the worst a malicious rule can do is evaluate to the wrong
 * boolean.
 *
 * Consumed by FORM validation, WF transition conditions, and `alertRules.when`.
 * One evaluator, three call sites — the alternative was three condition
 * languages that disagree about what `null` means.
 */
const RuleSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  description: z.string().optional(),
  /**
   * JsonLogic. `{"<":[{"var":"age"},18]}`. Kept as `unknown` because the shape
   * is recursive and open-ended; the evaluator validates it at load time and
   * refuses to register a rule it cannot compile, rather than failing later on
   * the one record that trips the bad branch.
   */
  when: z.unknown(),
  /** Message shown when the rule matches. Supports `{{field}}` placeholders. */
  message: z.string().optional(),
  severity: z.enum(['info', 'warning', 'error']).default('error'),
});

// ── Alert rules ───────────────────────────────────────────────────────────

/**
 * "Tell someone when X becomes true." The single mechanism behind visa expiry
 * warnings, turnover thresholds, obligation deadlines, overdue payments, SLA
 * breaches and document expiry — nine separately-named features in the two
 * specs that are one loop over entities with a predicate and a notification.
 */
const AlertRuleSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  /** Entity type to scan, e.g. `case`, `obligation`, `turnover_record`. */
  entityType: z.string().min(1),
  /**
   * JsonLogic over the entity, evaluated with these extra variables available:
   * `_now` (ISO date), and for any date field `<field>_daysUntil` /
   * `<field>_daysSince`. Date arithmetic in JsonLogic is otherwise unreadable,
   * and "30 days before expiry" is the single most common rule either product
   * needs.
   */
  when: z.unknown(),
  severity: z.enum(['info', 'warning', 'critical']).default('warning'),
  /** Message template key from `messaging.templates`. */
  templateKey: z.string().optional(),
  /** Roles to notify. Empty means the entity's assignee only. */
  notifyRoles: z.array(z.string()).default([]),
  /** Also open a task, so the alert has an owner rather than just an inbox. */
  createTask: z.boolean().default(false),
  /**
   * Escalate to these roles if still matching after this many hours. Null means
   * no escalation — an alert that escalates forever is worse than one that does
   * not escalate at all.
   */
  escalateAfterHours: z.number().positive().nullable().default(null),
  escalateToRoles: z.array(z.string()).default([]),
  /**
   * Minimum hours between repeat notifications for the same entity+rule.
   * Without this a daily sweep emails the same person about the same case every
   * day until they fix it, which trains people to filter the alerts.
   */
  cooldownHours: z.number().positive().default(24),
});

// ── Fees and payment plans ────────────────────────────────────────────────

/**
 * What something costs. Government fees, firm fees and disbursements are
 * different money with different rules, and `payments` had one undifferentiated
 * `amountMinor` — so a government charge passed through at cost was
 * indistinguishable from the firm's own revenue.
 */
const FeeSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  /**
   * `government` is collected on the regulator's behalf and is usually
   * non-refundable and not revenue; `firm` is the firm's own charge;
   * `disbursement` is a third-party cost passed through.
   *
   * **Do not add a fourth kind, or any sibling field, to express a card
   * surcharge on an AU tenant's fee.** The RBA's ban on merchant card
   * surcharging (eftpos, Mastercard, Visa) is a final decision, in force from
   * **1 October 2026** — see `au-immigration.json`'s own
   * `metadata.statutoryConstraints`. No pack on disk declares one today; keep
   * it that way for `country: "AU"`. A firm's own card terminal is outside
   * this platform (`payments.service.ts` records settlement, it never
   * processes a card), so the obligation is an authoring/product constraint,
   * not a runtime check this schema can enforce.
   */
  kind: z.enum(['government', 'firm', 'disbursement']).default('firm'),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
  /** Per applicant, per case, or per included dependent. */
  basis: z.enum(['per_case', 'per_applicant', 'per_dependent']).default('per_case'),
  refundable: z.boolean().default(false),
  /** Regulatory citation for a government fee, so the amount is defensible. */
  reference: z.string().optional(),
  /** Which workflow step collects it, if it is stage-gated. */
  atStep: z.string().optional(),
});

const PaymentPlanSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  /**
   * `installments` is EMI; `stage_gated` ties each portion to a workflow step;
   * `upfront` is one payment.
   */
  type: z.enum(['upfront', 'installments', 'stage_gated']).default('upfront'),
  /** For `installments`. */
  installmentCount: z.number().int().positive().optional(),
  intervalDays: z.number().int().positive().optional(),
  /**
   * For `stage_gated`: portions in basis points of the total (10000 = 100%), so
   * a split is exact. Percentages as floats do not sum to the total and the
   * remainder lands on whichever line rounds last.
   */
  stages: z
    .array(
      z.object({
        atStep: z.string(),
        portionBps: z.number().int().positive().max(10000),
        label: z.string().optional(),
      }),
    )
    .default([]),
  /**
   * Block workflow progress past `atStep` until that portion is settled. This
   * is the "case freeze on non-payment" requirement; the pack declares it and
   * WF enforces it.
   */
  blockProgressOnArrears: z.boolean().default(false),
});

// ── Scoring models ────────────────────────────────────────────────────────

/**
 * Weighted-factor scoring: lead scoring, visa recommendation, generic risk
 * scoring. All three were separately-named features that are one weighted sum
 * plus banding.
 */
const ScoringModelSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  entityType: z.string().min(1),
  factors: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        /** JsonLogic predicate; the weight is added when it matches. */
        when: z.unknown(),
        weight: z.number(),
      }),
    )
    .min(1),
  /**
   * Bands, evaluated in order; the first whose `minScore` is met wins. Ordered
   * rather than range-based so an author cannot leave a gap between bands that
   * silently produces an unbanded score.
   */
  bands: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        minScore: z.number(),
        color: z.string().optional(),
      }),
    )
    .default([]),
});

// ── Typed relationships ───────────────────────────────────────────────────

/**
 * A declared edge between two entity types: document relationships, task and
 * milestone dependencies, counterparty links. One generic edge table serves all
 * of them.
 */
const RelationshipSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  fromType: z.string().min(1),
  toType: z.string().min(1),
  cardinality: z.enum(['one_to_one', 'one_to_many', 'many_to_many']).default('many_to_many'),
  /** Label for traversing the other way, e.g. "blocks" ↔ "blocked by". */
  inverseLabel: z.string().optional(),
  /**
   * Refuse to close/complete the `from` entity while a `to` entity is open.
   * This is what makes a dependency a dependency rather than a note.
   */
  blocksCompletion: z.boolean().default(false),
});

// ── Navigation and dashboards ─────────────────────────────────────────────

/**
 * The vertical's sidebar. In the pack because a hardcoded nav is why adding an
 * entity type still needed a frontend change — which defeats the point of
 * `entityTypes` being config.
 */
const NavItemSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  /** App-relative path. */
  path: z.string(),
  icon: z.string().optional(),
  /**
   * Entitlement module gating this item, e.g. `payments`. Matched against the
   * tenant's entitlement list, so it must be an entitlement name (`crm`,
   * `cases`, `tasks`, `documents`, `payments`, `communications`, `forms`,
   * `ai_automation`, `advanced_analytics`) — *not* an `entityTypes[].module`,
   * which is the pack's own grouping and gates nothing.
   */
  module: z.string().optional(),
  /**
   * Roles that may see it, matched against the roles the caller's token
   * actually carries — `platform_admin`, `firm_admin`, `staff`, `client`.
   * Authoring a vertical role here (`mlro`, `migration_agent`) hides the item
   * from everyone, which looks exactly like a pack that failed to load.
   * Empty means all.
   */
  roles: z.array(z.string()).default([]),
  /** Which portal it belongs to. */
  portal: z.enum(['admin', 'staff', 'client', 'platform']).default('staff'),
  order: z.number().int().default(0),
});

const DashboardSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  portal: z.enum(['admin', 'staff', 'client', 'platform']).default('staff'),
  roles: z.array(z.string()).default([]),
  widgets: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        /** `kpi` reads a `kpis[]` entry; the others read entities. */
        type: z.enum(['kpi', 'count', 'list', 'chart', 'checklist']),
        /**
         * `kpi`: the kpis[] key. `checklist`: ignored — the checklist is the
         * pack's own `documentTypes`. Otherwise the entity type to query.
         */
        source: z.string(),
        /** JsonLogic filter over the source entities. */
        when: z.unknown().optional(),
        /**
         * `chart` only: the field to group by. Top-level columns (`status`,
         * `assignedTo`, `type`) or a `verticalAttributes` key. Defaults to
         * `status`, which is the dimension every workable entity type has.
         */
        groupBy: z.string().optional(),
        /** `list` only: how many rows. */
        limit: z.number().int().min(1).max(50).default(10),
        /** Grid width in twelfths. */
        span: z.number().int().min(1).max(12).default(4),
      }),
    )
    .default([]),
});

// ── Import mappings ───────────────────────────────────────────────────────

/**
 * Field maps for bringing records in from a spreadsheet or another CRM. In the
 * pack because the target fields are the vertical's own `entityTypes` fields,
 * which core does not know the names of.
 */
const ImportMappingSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  source: z.enum(['csv', 'xlsx', 'hubspot', 'zoho', 'salesforce']),
  targetEntityType: z.string().min(1),
  fields: z
    .array(
      z.object({
        /** Column header or remote field name. */
        from: z.string(),
        /** Entity field key, or `verticalAttributes.<key>`. */
        to: z.string(),
        required: z.boolean().default(false),
        /** Named transform applied on the way in. */
        transform: z
          .enum(['trim', 'lowercase', 'uppercase', 'date_iso', 'phone_e164', 'country_iso2'])
          .optional(),
      }),
    )
    .min(1),
  /**
   * Fields that together identify an existing record, so a re-run updates
   * rather than duplicating. An importer with no dedupe key turns a retry after
   * a partial failure into two copies of every row.
   */
  dedupeOn: z.array(z.string()).default([]),
});

// ── Messaging sequences ───────────────────────────────────────────────────

/**
 * Multi-step outbound messaging: payment reminders, RFI follow-ups, document
 * chasers, onboarding nurture, newsletters. Eight separately-named features in
 * the two specs, one state machine.
 */
const SequenceSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  /** What starts it. */
  trigger: z.object({
    entityType: z.string(),
    /** JsonLogic over the entity; when it becomes true, enrolment happens. */
    when: z.unknown(),
  }),
  steps: z
    .array(
      z.object({
        templateKey: z.string(),
        /** Delay from enrolment, not from the previous step, so a slipped step cannot cascade. */
        afterHours: z.number().nonnegative().default(0),
        /** Optional extra condition checked at send time. */
        when: z.unknown().optional(),
      }),
    )
    .min(1),
  /**
   * Stop conditions. Without at least one of these a sequence keeps emailing
   * someone who has already done the thing it is asking for, which is the
   * single most common way automated messaging damages a client relationship.
   */
  stopWhen: z.unknown().optional(),
  stopOnReply: z.boolean().default(true),
  /** Never send more than this many messages, whatever the steps say. */
  maxMessages: z.number().int().positive().default(5),
});

// ── Top-level config pack schema ──────────────────────────────────────────

export const ConfigPackSchema = z.object({
  // `<iso2>-<vertical>`, e.g. au-immigration. Matches the pattern in
  // config-pack.schema.json and the codes the packs on disk actually declare —
  // a previous slash-separated regex here rejected every pack at boot, leaving
  // config_packs empty. The slash form is the *directory* layout (au/immigration.json),
  // not the pack code.
  code: z
    .string()
    .regex(
      /^[a-z_]+$|^[a-z]{2}-[a-z_]+$/,
      'must be a vertical base code like `grc`, or country-vertical like `au-immigration`',
    ),
  name: z.string().min(3),
  description: z.string().optional(),
  version: SemVer,
  /**
   * Must match `VerticalType` in `src/iam/entities/tenant.entity.ts` — the
   * enum `tenants.vertical` is stored as (`immigration`,`grc`,`labour`), NOT
   * the policy-lookup superset in `src/iam/enums/vertical.enum.ts` — because
   * `VerticalPackService` looks packs up by the tenant's stored vertical. They
   * disagreed once — the banking pack declared `banking` while the tenant
   * carried `grc` — and the result was silent and total: the GovernanceX tenant
   * resolved to no pack, so every Layer 4 feature (prompts, alert rules,
   * messaging, scoring, navigation, dashboards, entity types) was simply
   * absent, with nothing logged. `banking` stays accepted as a legacy alias so
   * an old pack still loads, but it resolves for no tenant.
   */
  vertical: z.enum([
    'immigration',
    'grc',
    'labour',
    'fintech',
    'legal',
    'health',
    'tax',
    'education',
    'banking',
  ]),
  /**
   * Country overlay only. Absent means this is a **vertical base pack** — the
   * shared definition every country in that vertical inherits (CLAUDE.md §4,
   * Layer 4 sitting under Layer 3).
   */
  country: z.string().length(2).optional(),
  /**
   * The pack `code` this one extends. A country overlay names its vertical
   * base (`"grc"`), and the loader deep-merges base then overlay before
   * storing — so `ae-grc` is stored fully resolved and every reader keeps
   * working without knowing inheritance exists.
   *
   * Merging is by identity within arrays: an overlay entry whose `key`/`type`/
   * `id` matches a base entry replaces it, anything new is appended. That is
   * what makes an overlay worth having — the UAE pack adds its regulators and
   * raises its screening threshold without restating nine entity types.
   */
  extends: z.string().optional(),
  locales: z.array(LocaleCode).min(1),

  regulators: z.array(RegulatorSchema).optional(),
  roles: z.array(RoleSchema).optional(),
  documentTypes: z.array(DocumentTypeSchema).optional(),

  /**
   * Documents the platform generates, as opposed to `documentTypes`, which it
   * collects. Read by `DocumentGenerationService` — see DocumentTemplateSchema.
   */
  documentTemplates: z.array(DocumentTemplateSchema).optional(),
  /** ADR 0035 D14: firm setup wizard configuration. Read by `TenantProfileService`. */
  firmSetup: FirmSetupSchema.optional(),
  workflows: z.array(z.object({
    id: z.string(),
    name: z.string(),
    entityType: z.string(),
    /**
     * ADR 0030 D1 — dot path into `verticalAttributes` where records of
     * `entityType` carry their current step id (`matter.stage` on the AU
     * visa matter). Core never names the path itself (§5.5). Every workflow
     * for one entity type must agree, or the loader refuses the pack.
     */
    stageAttribute: z.string().regex(AttributePath).optional(),
    /**
     * ADR 0030 D1 — dot path into `verticalAttributes` holding the record's
     * client reference (a CRM person id or a user id). Optional; absent means
     * the payment gate counts only charges attached to the record itself.
     */
    clientAttribute: z.string().regex(AttributePath).optional(),
    steps: z.array(WorkflowStepSchema),
  })).optional(),
  screening: ScreeningConfigSchema.optional(),
  compliance: ComplianceRulesSchema.optional(),
  kpis: z.array(KpiSchema).optional(),

  /** The vertical's AI prompt library — see PromptSchema. */
  prompts: z.array(PromptSchema).optional(),

  /** Outbound messaging: templates, and the sequences that chain them. */
  messaging: z
    .object({
      templates: z.array(MessageTemplateSchema).default([]),
      sequences: z.array(SequenceSchema).default([]),
    })
    .optional(),

  /**
   * The remaining Layer 4 vocabulary. Each of these exists because the feature
   * it expresses recurs in BOTH verticals, so building it as code in `src/`
   * would violate the 80/20 rule (CLAUDE.md §11.3) — and because without them
   * 32 requirements across the GovX and immigration specs had no home except
   * vertical-specific code. See docs/FEATURE_PARITY_MAP.md §5.
   *
   * All optional and additive: an existing pack keeps loading unchanged.
   */
  rules: z.array(RuleSchema).optional(),
  alertRules: z.array(AlertRuleSchema).optional(),
  fees: z.array(FeeSchema).optional(),
  paymentPlans: z.array(PaymentPlanSchema).optional(),
  scoringModels: z.array(ScoringModelSchema).optional(),
  relationships: z.array(RelationshipSchema).optional(),
  navigation: z.array(NavItemSchema).optional(),
  dashboards: z.array(DashboardSchema).optional(),
  importMappings: z.array(ImportMappingSchema).optional(),

  /**
   * Per-entity-type vocabulary: what core stores as `knowledge_article` is
   * rendered as "Knowledge Base" with these columns, status words and form
   * controls. This is Layer 4 doing its job (CLAUDE.md §4) — the UI reads it
   * instead of hardcoding a field list per page.
   *
   * Fields are intentionally loose: a vertical may need control types this
   * schema has never heard of, and a strict union would mean editing core
   * every time a pack author invents one. The `type` string is validated by
   * the renderer, which falls back to a text input for anything unknown.
   */
  entityTypes: z.array(z.object({
    type: z.string(),
    label: z.string(),
    pluralLabel: z.string().optional(),
    module: z.string().optional(),
    workable: z.boolean().optional(),
    statusLabels: z.record(z.string(), z.string()).optional(),
    fields: z.array(z.object({
      key: z.string(),
      label: z.string(),
      type: z.string(),
      required: z.boolean().optional(),
      options: z.array(z.string()).optional(),
      multiple: z.boolean().optional(),
      default: z.unknown().optional(),
      formula: z.string().optional(),
      /**
       * JsonLogic over the record. While it evaluates true the field is
       * IMMUTABLE — `CrmService.updateEntity` refuses a change with 409.
       *
       * This is the only genuine server-side field lock in the platform. A
       * settlement mode that may be edited after lodgement is not a record of
       * what was agreed, it is a record of what somebody last typed, and the
       * distinction is what a fee dispute turns on.
       *
       * Evaluated against the same flattened view rules see —
       * `verticalAttributes` promoted one level, top-level columns winning.
       * A field with no `lockedWhen` is never locked, so a pack that omits it
       * behaves exactly as before.
       *
       * NOTE: `audited` is deliberately NOT declared alongside this. Declaring
       * a key nothing enforces is how `rules[]` sat inert for months.
       */
      lockedWhen: z.unknown().optional(),
      /**
       * Present ⇒ this field is a **repeating structured set**, not a scalar:
       * its value is an array of flat objects carrying these keys.
       *
       * FR-4.3/FR-4.4 — immigration, education, employment and travel
       * history, previous refusals and prior visas — are repeating sets, and
       * "not free text" is a requirement rather than a preference: a refusal
       * buried in a paragraph cannot be reasoned about, and it changes what
       * may lawfully be advised.
       *
       * Declared here rather than hardcoded in the UI for the usual reason
       * (CLAUDE.md §7.6): a checklist a firm cannot change without a release
       * is a checklist that stops matching the jurisdiction.
       *
       * ENFORCED, not decorative — `CrmService.createEntity`/`updateEntity`
       * refuse a write whose entries are not flat objects with declared keys,
       * and whose pack-required entry fields are absent
       * (`assertDeclaredSetsValid`, `src/crm/profile/profile-section.service.ts`).
       * A field WITHOUT `itemFields` is unaffected, so every pack that
       * predates this key behaves exactly as before.
       *
       * On the record: an empty array means the firm answered "none"; an
       * ABSENT key means nobody has been asked. `GET /crm/entities/:id/profile`
       * reports those as `declared_none` and `not_recorded` and they must not
       * render alike.
       */
      itemFields: z
        .array(
          z.object({
            key: z.string().min(1),
            label: z.string(),
            type: z.string(),
            required: z.boolean().optional(),
            options: z.array(z.string()).optional(),
          }),
        )
        .optional(),
    })).default([]),
  })).optional(),

  defaults: z.record(z.string(), z.unknown()).optional(),
  uiConfig: z.object({
    primaryColor: z.string().optional(),
    logo: HttpUrl.optional(),
    supportEmail: z.string().email().optional(),
    termsUrl: HttpUrl.optional(),
    helpUrl: HttpUrl.optional(),
    /**
     * Where a client uploads the documents their firm has asked for — the
     * `{{uploadUrl}}` in the `document_request` template.
     *
     * A **complete absolute URL**, authored by the pack, never assembled by
     * core. `POST /documents/checklist/request` supplies it verbatim and
     * appends nothing: the path is the vertical UI's (`/client/documents` on
     * ImmiStack), and a core service that knew that path would be core knowing
     * what a visa applicant's portal looks like — the 80/20 rule in reverse
     * (CLAUDE.md §7.1). One key, one string, no templating.
     *
     * Optional, and its absence is safe rather than silent:
     * `DocumentRequestService` renders the template first and **refuses to
     * send** one declaring a variable it cannot fill, naming the variable. A
     * pack that omits this still records the request and reports
     * `notified: false` with `uploadUrl` in the reason. That is the behaviour
     * that was already there; what was missing was any way for a pack to make
     * it succeed.
     */
    clientDocumentUploadUrl: HttpUrl.optional(),
    /**
     * Where a client signs in to their portal — the `{{portalUrl}}` in the
     * `welcome_client` template.
     *
     * Same contract as `clientDocumentUploadUrl` immediately above: a
     * **complete absolute URL**, authored by the pack, never assembled by
     * core. Core has no business knowing the vertical UI's login path (§7.1),
     * and `SequenceRunnerService.variablesFor`'s caller supplies it verbatim —
     * one key, one string, no templating.
     *
     * Optional, and its absence is safe rather than silent: `renderTemplate`
     * leaves `{{portalUrl}}` in place when nothing supplies it, and the
     * sequence runner and the `/messaging/templates/:key/preview` route both
     * report the resulting `unrendered` variable rather than sending a client
     * a literal placeholder. A pack that omits this key keeps that behaviour.
     */
    clientPortalUrl: HttpUrl.optional(),
  }).optional(),
  /**
   * Pack provenance and, critically, its unresolved caveats.
   *
   * This object used to allow three keys, and Zod strips what it does not
   * declare. All four immigration country packs carry
   * `metadata.alertRulesReview` — the warning that no firm may rely on a
   * deadline this product computes until a registered practitioner has signed
   * the rules off for that jurisdiction (dependency D-6, risk R-10). Every one
   * of them was being **silently deleted at load**, so the caveat existed in
   * the source file and was invisible to every runtime reader: the API, the
   * UI, and anyone querying the stored pack.
   *
   * A caveat that does not survive validation is decorative. `alertRulesReview`
   * and `workflowConditions` are declared here so they reach storage and can be
   * rendered next to the alerts they qualify.
   */
  metadata: z.object({
    author: z.string().optional(),
    lastReviewedAt: z.string().datetime().optional(),
    regulatoryReference: z.string().optional(),
    /**
     * Free prose. Present ⇒ the pack's `alertRules[]` are NOT signed off by a
     * practitioner for this jurisdiction, and any deadline derived from them
     * must be rendered as unverified. Remove the key when it is signed.
     */
    alertRulesReview: z.string().optional(),
    /** Free prose on transition conditions the loader cannot yet evaluate. */
    workflowConditions: z.string().optional(),
    /**
     * Free prose on a dated statutory obligation that changes what this pack
     * may contain or must produce, where the deadline has not yet arrived.
     *
     * Same reasoning as `alertRulesReview`: a caveat that lives only in a
     * commit message or a workspace doc is invisible to the next person who
     * edits this file. Two obligations are recorded on the AU overlay today —
     * the RBA's ban on card surcharging (1 Oct 2026, see `FeeSchema.kind`),
     * which the packs already satisfy by declaring no surcharge; and APP 1.8's
     * automated-decision transparency requirement (10 Dec 2026), which is
     * recorded as **NOT met** because no per-tenant ADM disclosure has been
     * built. State the unmet ones as unmet: a constraint block that reads like
     * a compliance claim is worse than no block, because the next author trusts
     * it. Remove or update a sentence once the obligation is superseded or the
     * referenced feature actually ships; do not let this drift the way
     * `alertRulesReview` did.
     */
    statutoryConstraints: z.string().optional(),
  }).optional(),
});

export type ConfigPackDefinition = z.infer<typeof ConfigPackSchema>;

/** Section types the core modules read at runtime. */
export type PackPrompt = z.infer<typeof PromptSchema>;
export type PackMessageTemplate = z.infer<typeof MessageTemplateSchema>;

export function validateConfigPack(raw: unknown): ConfigPackDefinition {
  return ConfigPackSchema.parse(raw);
}

export function safeValidateConfigPack(raw: unknown): {
  success: true; data: ConfigPackDefinition;
} | {
  success: false; error: z.ZodError;
} {
  const result = ConfigPackSchema.safeParse(raw);
  if (result.success) return { success: true, data: result.data };
  return { success: false, error: result.error };
}
