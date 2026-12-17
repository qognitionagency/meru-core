import { stageBindingOf } from './pack-stage-binding';

/**
 * Kyle, ADR 0030 D1a change 2 — `atOrAfterSubmission` flags count only from
 * workflows that declare where the stage is kept (`stageAttribute`). A flag
 * in a workflow that binds no stage says nothing about the bound stage, and
 * unioning it in would mark that step id as submitted for every record of
 * the type. `knownSteps` (change 1) is every step id of those same
 * workflows, so a reader can tell "before submission" from "names no step".
 */
describe('stageBindingOf — flags and steps from stage-binding workflows only', () => {
  const bound = {
    id: 'wf_visa_matter',
    entityType: 'case',
    stageAttribute: 'matter.stage',
    steps: [{ id: 'drafting' }, { id: 'lodged', atOrAfterSubmission: true }],
  };

  it('ignores a flag in a workflow for the same type that binds no stage', () => {
    const b = stageBindingOf(
      [
        bound,
        { id: 'wf_sub', entityType: 'case', steps: [{ id: 'decision', atOrAfterSubmission: true }] },
      ],
      'case',
    )!;
    expect(b.atOrAfterSubmission).toEqual(['lodged']);
  });

  it('knownSteps lists every step of the stage-binding workflows, and only those', () => {
    const b = stageBindingOf(
      [bound, { id: 'wf_sub', entityType: 'case', steps: [{ id: 'other' }] }],
      'case',
    )!;
    expect(b.knownSteps.sort()).toEqual(['drafting', 'lodged']);
  });

  it('no stage-binding workflow for the type: null, as before', () => {
    expect(stageBindingOf([{ ...bound, stageAttribute: undefined }], 'case')).toBeNull();
    expect(stageBindingOf([bound], 'obligation')).toBeNull();
  });
});
