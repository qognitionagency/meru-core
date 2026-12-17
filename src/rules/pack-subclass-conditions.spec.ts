import { ConfigPackLoaderService } from '../tenant/services/config-pack-loader.service';
import { RuleEvaluatorService } from './rule-evaluator.service';
import { DocumentChecklistService } from '../documents/document-checklist.service';
import { compileCondition } from '../workflow/services/pack-condition';
import { WorkflowEngineService } from '../workflow/workflow.service';

/**
 * Owen's gate, 2026-12-17: every subclass condition in the immigration packs
 * read `matter.subclass`, which nothing writes. ImmiStack's new-matter dialog
 * writes `verticalAttributes.visaSubclass` (the field the pack's `case` entity
 * type declares) and `matter.visaSubclass`. So, on every case:
 *  - 13 conditional checklist items were dropped (`in` over a missing var is
 *    false) and health/police were asked of 600s (`!in` was true);
 *  - wf_visa_matter routed document_request -> drafting and client_approval ->
 *    apf whatever the subclass;
 *  - au_485_lodgement_window could never fire.
 *
 * These run the REAL packs through the REAL loader and evaluate them the way
 * each consumer does, against a record shaped like the one the app writes.
 */
describe('Immigration packs: subclass conditions read the field the app writes', () => {
  let packs: Map<string, any>;
  const rules = new RuleEvaluatorService();

  beforeAll(async () => {
    packs = new Map();
    await new ConfigPackLoaderService({
      findOne: async ({ where }: any) => packs.get(where.code) ?? null,
      create: (x: any) => x,
      save: async (x: any) => (packs.set(x.code, x), x),
    } as any).reload();
  });

  /** What `matters.service.ts createMatter` writes, per subclass. */
  const caseRecord = (subclass: string | null, extra: Record<string, unknown> = {}) => ({
    id: 'case-1',
    tenantId: 't1',
    type: 'case',
    status: 'active',
    verticalAttributes: {
      ...(subclass ? { visaSubclass: subclass } : {}),
      matter: { stage: 'document_request', ...(subclass ? { visaSubclass: subclass } : {}), ...extra },
    },
  });

  async function checklist(code: string, record: any) {
    const svc = new DocumentChecklistService(
      {
        sectionWithPack: async () => ({
          pack: { code, version: packs.get(code).version },
          section: packs.get(code).schema.documentTypes,
        }),
      } as any,
      { find: async () => [] } as any,
      { findOne: async () => record } as any,
      rules,
      { assertOwnsEntity: async () => undefined } as any,
    );
    const out = await svc.forEntity('t1', 'immigration', { id: 'staff', roles: ['staff'] } as any, 'case-1');
    return new Map(out.items.map((i: any) => [i.key, i.applies]));
  }

  const CONDITIONAL_BY_SUBCLASS: Record<string, string[]> = {
    '482': ['skills_assessment', 'employment_contract', 'nomination_approval', 'english_test', 'ovhc', 'health_assessment', 'police_clearance'],
    '500': ['coe', 'gs_statement', 'financial_capacity', 'oshc', 'health_assessment', 'police_clearance'],
    '189': ['english_test', 'afp_check', 'health_assessment', 'police_clearance'],
    '485': ['english_test', 'financial_capacity', 'completion_letter', 'academic_transcript', 'afp_check', 'ovhc', 'health_assessment', 'police_clearance'],
    '600': [],
  };
  const SUBCLASS_KEYED = [
    'skills_assessment', 'employment_contract', 'nomination_approval', 'english_test', 'coe',
    'gs_statement', 'financial_capacity', 'oshc', 'completion_letter', 'academic_transcript',
    'afp_check', 'ovhc', 'health_assessment', 'police_clearance',
  ];

  describe.each(['immigration', 'au-immigration'])('%s checklist', (code) => {
    it.each(Object.keys(CONDITIONAL_BY_SUBCLASS))('subclass %s is asked exactly what the pack authors for it', async (sc) => {
      const items = await checklist(code, caseRecord(sc));
      const expected = CONDITIONAL_BY_SUBCLASS[sc];
      for (const key of SUBCLASS_KEYED) {
        if (expected.includes(key)) expect([key, items.get(key)]).toEqual([key, true]);
        else expect([key, items.has(key)]).toEqual([key, false]);
      }
      // A 500 under 18 needs guardian consent, and the record states no age:
      // shown as "may apply", never dropped. Not a 500: definitely not.
      if (sc === '500') expect(items.get('guardian_consent')).toBeNull();
      else expect(items.has('guardian_consent')).toBe(false);
    });

    it('a case with no subclass yet keeps every subclass item, as "may apply"', async () => {
      const items = await checklist(code, caseRecord(null));
      for (const key of SUBCLASS_KEYED) expect([key, items.get(key)]).toEqual([key, null]);
    });

    it('health_assessment is declared once', () => {
      const keys = packs.get(code).schema.documentTypes.map((d: any) => d.key);
      expect(keys.filter((k: string) => k === 'health_assessment')).toHaveLength(1);
    });
  });

  describe('au-immigration wf_visa_matter routes as authored', () => {
    const steps = () =>
      packs.get('au-immigration').schema.workflows.find((w: any) => w.id === 'wf_visa_matter').steps;

    /** The transitions WorkflowEngineService offers from `stepId` for this record. */
    async function routesFrom(stepId: string, record: any): Promise<string[]> {
      const step = steps().find((s: any) => s.id === stepId);
      const transitions = step.transitions.map((t: any) => {
        const c = compileCondition(t.condition);
        if (!c.ok) throw new Error(c.reason);
        return { toState: { name: t.to }, conditions: { operator: 'AND', rules: [], jsonLogic: c.compiled.jsonLogic } };
      });
      const svc = Object.create(WorkflowEngineService.prototype);
      Object.assign(svc, {
        rules,
        logger: { warn: () => undefined, debug: () => undefined },
        transitionRepo: { find: async () => transitions },
        entityRepo: { findOne: async ({ where }: any) => (where.id === record.id && where.tenantId === record.tenantId ? record : null) },
      });
      const open = await svc.computeAvailableTransitions({
        id: 'i1', tenantId: record.tenantId, entityId: record.id, workflowId: 'w', currentStateId: 's', context: {},
      });
      return open.map((t: any) => t.toState.name).sort();
    }

    it.each([
      ['482', 'drafting', 'apf'],
      ['500', 'health_insurance', 'lodgement_fee'],
      ['189', 'drafting', 'apf'],
      ['485', 'health_insurance', 'apf'],
      ['600', 'drafting', 'lodgement_fee'],
    ])('subclass %s: document_request -> %s, client_approval -> %s', async (sc, afterDocs, afterApproval) => {
      expect(await routesFrom('document_request', caseRecord(sc))).toEqual([afterDocs]);
      expect(await routesFrom('client_approval', caseRecord(sc))).toEqual([afterApproval]);
    });

    it('no subclass on the record: neither conditional branch opens (unknown, not passed)', async () => {
      expect(await routesFrom('document_request', caseRecord(null))).toEqual([]);
      expect(await routesFrom('client_approval', caseRecord(null))).toEqual([]);
    });
  });

  describe('GRC unaffected: aml-customer-onboarding routes on the instance context exactly as before', () => {
    async function grcRoutes(instanceContext: any, record: any): Promise<string[]> {
      const wf = packs.get('grc').schema.workflows.find((w: any) => w.id === 'aml-customer-onboarding');
      const step = wf.steps.find((st: any) => st.id === 'initial_screening');
      const transitions = step.transitions.map((t: any) => {
        const c = compileCondition(t.condition);
        if (!c.ok) throw new Error(c.reason);
        return { toState: { name: t.to }, conditions: { operator: 'AND', rules: [], jsonLogic: c.compiled.jsonLogic } };
      });
      const svc = Object.create(WorkflowEngineService.prototype);
      Object.assign(svc, {
        rules,
        transitionRepo: { find: async () => transitions },
        entityRepo: { findOne: async () => record },
      });
      const open = await svc.computeAvailableTransitions({
        id: 'i', tenantId: 't', entityId: 'cp-1', workflowId: 'w', currentStateId: 's', context: instanceContext,
      });
      return open.map((t: any) => t.toState.name).sort();
    }
    const cp = (attrs: any) => ({ id: 'cp-1', tenantId: 't', type: 'case', status: 'open', verticalAttributes: attrs });

    it('the instance context wins over the record on a clash', async () => {
      expect(await grcRoutes({ screening: { riskLevel: 'critical' } }, cp({ screening: { riskLevel: 'low' } }))).toEqual(['enhanced_due_diligence']);
      expect(await grcRoutes({ screening: { riskLevel: 'low' } }, cp({ screening: { riskLevel: 'critical' } }))).toEqual(['document_collection']);
    });

    it('neither side carries screening: the same answer as before this change (`!==` over absent is true)', async () => {
      expect(await grcRoutes({}, cp({}))).toEqual(['document_collection']);
    });
  });

  describe('au_485_lodgement_window', () => {
    const rule = () => packs.get('au-immigration').schema.alertRules.find((r: any) => r.key === 'au_485_lodgement_window');
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

    it('fires for a 485 whose course completed more than 120 days ago, as the alert sweep evaluates it', () => {
      expect(rules.matches(rule().when, caseRecord('485', { courseCompletion: daysAgo(130) }) as any)).toBe(true);
    });

    it('does not fire for another subclass, inside the window, or with no completion date', () => {
      expect(rules.matches(rule().when, caseRecord('482', { courseCompletion: daysAgo(130) }) as any)).toBe(false);
      expect(rules.matches(rule().when, caseRecord('485', { courseCompletion: daysAgo(60) }) as any)).toBe(false);
      expect(rules.matches(rule().when, caseRecord('485') as any)).toBe(false);
    });
  });

  it('no shipped pack reads matter.subclass any more', () => {
    for (const [code, row] of packs) {
      // Metadata prose may name the old path to explain the correction; no
      // condition, template or rule may read it.
      const { metadata: _prose, ...readable } = row.schema;
      void _prose;
      expect([code, JSON.stringify(readable).includes('matter.subclass')]).toEqual([code, false]);
    }
  });
});
