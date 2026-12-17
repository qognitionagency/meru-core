/**
 * Where a record keeps its workflow stage, read from the pack — never from
 * code (§5.5). One reader for every core service that has to ask "what stage
 * is this record at" or "has it been submitted": `PaymentGateService`
 * (ADR 0030 D1) and `VacService` (ADR 0026, Owen's FIX 5b).
 *
 * A pack workflow declares, for its `entityType`:
 *   - `stageAttribute`  — dot path into `verticalAttributes` (`matter.stage`);
 *   - `clientAttribute` — dot path to the record's client reference;
 *   - per step, `atOrAfterSubmission: true` on every step at or after the
 *     record was submitted to its authority.
 *
 * Pure: takes the pack's `workflows` section, reads nothing itself, so the
 * caller decides how a failed pack read is reported.
 */

export interface PackStageBinding {
  stageAttribute: string;
  clientAttribute: string | null;
  /**
   * Step ids flagged `atOrAfterSubmission`, from the workflows for this type
   * that declare `stageAttribute` only (ADR 0030 D1a). Empty = not declared.
   */
  atOrAfterSubmission: string[];
  /**
   * Every step id of those same stage-binding workflows (ADR 0030 D1a). A
   * stage value outside this list names no step and is UNKNOWN — never
   * "before submission".
   */
  knownSteps: string[];
}

/** Thrown when two workflows for one entity type disagree on where the stage is. */
export class StageBindingConflictError extends Error {}

interface PackWorkflowSlice {
  entityType?: string;
  stageAttribute?: string;
  clientAttribute?: string;
  steps?: Array<{ id?: string; atOrAfterSubmission?: boolean }>;
}

/**
 * The binding for `entityType`, or null when no workflow for the type
 * declares a `stageAttribute` (every GRC type today, and every immigration
 * tenant not pinned to its country overlay). The loader refuses a pack whose
 * workflows for one type disagree; if a stored pack disagrees anyway this
 * throws rather than guess.
 */
export function stageBindingOf(
  workflows: unknown,
  entityType: string,
): PackStageBinding | null {
  const all = Array.isArray(workflows) ? (workflows as PackWorkflowSlice[]) : [];
  const forType = all.filter((w) => w.entityType === entityType);
  const declared = forType.filter((w) => typeof w.stageAttribute === 'string');
  if (!declared.length) return null;

  const stage = new Set(declared.map((w) => w.stageAttribute));
  const client = new Set(declared.map((w) => w.clientAttribute ?? null));
  if (stage.size > 1 || client.size > 1) {
    throw new StageBindingConflictError(
      `Pack workflows for '${entityType}' disagree on stageAttribute/clientAttribute`,
    );
  }

  // Only the stage-binding workflows (ADR 0030 D1a): a flag in a workflow
  // that does not say where the stage is kept says nothing about that stage.
  // The loader refuses such a flag, and refuses one step id flagged in one
  // binding workflow and not in another (`stageBindingProblems`).
  const submitted = new Set<string>();
  const known = new Set<string>();
  for (const w of declared) {
    for (const s of w.steps ?? []) {
      if (typeof s.id !== 'string') continue;
      known.add(s.id);
      if (s.atOrAfterSubmission === true) submitted.add(s.id);
    }
  }

  return {
    stageAttribute: declared[0].stageAttribute!,
    clientAttribute: declared[0].clientAttribute ?? null,
    atOrAfterSubmission: Array.from(submitted),
    knownSteps: Array.from(known),
  };
}

/** Read a dot path (`matter.stage`) out of `verticalAttributes`. */
export function readAttributePath(attrs: unknown, path: string): unknown {
  let cur: unknown = attrs;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
