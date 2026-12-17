/**
 * Pure rules about what a document template prints (ADR 0035 D4a). No Nest or
 * TypeORM imports, so the pack loader (load-time check) and
 * `DocumentGenerationService` (generation-time check) share one placeholder
 * grammar and one rule without importing each other.
 */

/** The parts of a `documentTemplates[]` entry these rules read. */
export interface PrintableTemplate {
  requires?: string[];
  requiresTrue?: string[];
}

/**
 * `{{ path }}`. `-` is allowed in a segment because registration schemes are
 * keyed `AU-ABN`; without it `{{tenant.profile.registration.AU-ABN}}` matched
 * nothing and was printed as literal braces (found 2026-12-18).
 */
export function placeholderPattern(): RegExp {
  return /\{\{\s*([\w.[\]-]+)\s*\}\}/g;
}

export const PROFILE_PREFIX = 'tenant.profile.';
export const REGISTRATION_PREFIX = 'tenant.profile.registration.';

/** `tenant.profile.gstRegistered`: the GST question ADR 0035 D4 stores on the profile. */
const GST_REGISTERED_PATH = `${PROFILE_PREFIX}gstRegistered`;

export type TemplatePrintingReason =
  | 'registration_not_printed'
  | 'no_registration_declared'
  | 'registration_documents_off';

/**
 * `REGISTRATION_DOCUMENTS` (`allowed` | `refused`), read per environment on
 * every generation. Unset means `allowed` (the behaviour before the setting
 * existed). `refused`, or any value not recognised, refuses every template that
 * declares a registration requirement (`registrationDeclared`) with
 * `MER-RES-0007` reason `registration_documents_off`. The operator's switch for
 * ADR 0035 Q11: whether firms may issue such a document before counsel answers.
 * Keyed on the declaration, never on a template name.
 */
export function registrationDocumentsAllowed(): boolean {
  const v = (process.env.REGISTRATION_DOCUMENTS ?? '').trim().toLowerCase();
  return v === '' || v === 'allowed';
}

/** The template requires (or requires true) a `tenant.profile.registration.*`. */
export function registrationDeclared(template: PrintableTemplate): boolean {
  return [...(template.requires ?? []), ...(template.requiresTrue ?? [])].some((p) =>
    p.startsWith(REGISTRATION_PREFIX),
  );
}

/**
 * ADR 0035 D4a, `MER-RES-0007`. Null when the template is printable:
 * - `registration_not_printed`: it requires a registration it prints nowhere
 *   (`notPrinted` names them);
 * - `no_registration_declared`: its `requiresTrue` names
 *   `tenant.profile.gstRegistered` but it does not both require and print at
 *   least one `tenant.profile.registration.*`. The base pack is legitimately
 *   in this state until a country overlay declares and prints its scheme, so
 *   this is checked at generation, not at load.
 */
export function templatePrintingProblem(
  template: PrintableTemplate,
): { reason: TemplatePrintingReason; notPrinted: string[] } | null {
  const notPrinted = unprintedRequirements(template);
  if (notPrinted.length) return { reason: 'registration_not_printed', notPrinted };
  if ((template.requiresTrue ?? []).includes(GST_REGISTERED_PATH)) {
    const printed = printedPlaceholders(template);
    const declared = [...(template.requires ?? []), ...(template.requiresTrue ?? [])].some(
      (p) => p.startsWith(REGISTRATION_PREFIX) && printed.has(p),
    );
    if (!declared) return { reason: 'no_registration_declared', notPrinted: [] };
  }
  return null;
}

/**
 * Every `{{placeholder}}` path that reaches the page: `header`, `footer` and
 * `blocks`, nothing else. `fileName` names the download and `label` is never
 * drawn, so a registration only there is not on the document (Owen
 * 2026-12-18).
 */
function printedPlaceholders(template: PrintableTemplate): Set<string> {
  const t = template as PrintableTemplate & Record<string, unknown>;
  const printable = [t.header, t.footer, t.blocks];
  const printed = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(placeholderPattern())) printed.add(m[1]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(printable);
  return printed;
}

/**
 * Registrations a template requires (`requires` or `requiresTrue`) but never
 * prints as a `{{placeholder}}` anywhere else in the template (blocks, header,
 * footer or blocks). Refused at generation (ADR 0035 D4a) and at pack load
 * (`ConfigPackLoaderService.unprintedRegistrationTemplates`). Mechanical: those
 * three are walked as JSON, so a placeholder in any string they hold counts.
 */
export function unprintedRequirements(template: PrintableTemplate): string[] {
  const { requires, requiresTrue } = template;
  const printed = printedPlaceholders(template);
  return [...new Set([...(requires ?? []), ...(requiresTrue ?? [])])].filter(
    (p) => p.startsWith(REGISTRATION_PREFIX) && !printed.has(p),
  );
}
