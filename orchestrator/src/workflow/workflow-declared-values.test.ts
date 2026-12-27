import { expect, test } from 'bun:test'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { importableStepCatalogueErrors, promoteStepCatalogueLocal } from './step-catalogue.ts'
import { DECLARED_VALUES, type DeclaredField } from './workflow-declared-values.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import type { WorkflowTreeStore } from './workflow-tree.ts'
import {
  importWorkflowTree,
  newestDraftWorkflowTree,
  productionWorkflowTree,
  promoteMatchingWorkflowTreeDrafts,
} from './workflow-tree-store.ts'
import { selectCatalogueVersion } from './workflow-version-selection.ts'
import { promoteWorkflowLocal, workflowModeStepLists } from './workflows.ts'

const database = testDatabaseFixture((d) => seedWorkflows(d))

type Step = Record<string, unknown> & { jobs: string[]; floor: string[]; needs: string[] }
type Case =
  | { owner: 'step'; value: string; edit: (step: Step, value: unknown) => void }
  | { owner: 'workflow'; value: string; edit: (definition: object, value: unknown) => void }

const step = (value: string, edit: (step: Step, value: unknown) => void): Case => ({
  owner: 'step',
  value,
  edit,
})

/** A field added to the registry does not typecheck here until it has a case. */
const CASES: Record<DeclaredField, Case> = {
  autonomy: step('next-autonomy', (s, v) => Object.assign(s, { autonomy: v })),
  stage: step('next-stage', (s, v) => Object.assign(s, { stage: v })),
  jobs: step('next-job', (s, v) => Object.assign(s, { jobs: [...s.jobs, v] })),
  judges: step('next-job', (s, v) => Object.assign(s, { judges: [v] })),
  actions: step('next-action', (s, v) => Object.assign(s, { actions: [v] })),
  floor: step('next-floor', (s, v) => Object.assign(s, { floor: [...s.floor, v] })),
  outcomeFloors: step('next-floor', (s, v) =>
    Object.assign(s, { outcomes: ['done'], outcomeFloors: { done: [v] } }),
  ),
  dispatch: step('next-dispatch', (s, v) => Object.assign(s, { dispatch: v })),
  dispatchWaivedBy: step('next-waiver', (s, v) =>
    Object.assign(s, { dispatch: 'required', dispatchWaivedBy: [v] }),
  ),
  commandEvidence: step('next-evidence', (s, v) => Object.assign(s, { commandEvidence: v })),
  needs: step('next-source', (s, v) => Object.assign(s, { needs: [...s.needs, v] })),
  projectDefault: step('next-toggle', (s, v) => Object.assign(s, { projectDefault: v })),
  defaultPreset: {
    owner: 'workflow',
    value: 'next-preset',
    edit: (definition, v) => Object.assign(definition, { defaultPreset: v }),
  },
}

/** Refusals that name the field rather than the value. */
const REFUSED_BY_FIELD: Partial<Record<DeclaredField, string>> = {
  outcomeFloors: 'outcomeFloors.done',
  dispatch: 'dispatch must be',
  commandEvidence: 'commandEvidence must be',
  projectDefault: 'projectDefault must be',
  defaultPreset: 'defaultPreset must be',
}

function edited(tree: WorkflowTreeStore, entry: Case, value: unknown) {
  const changed = structuredClone(tree)
  if (entry.owner === 'step') {
    const target = changed.steps.find(({ slug }) => slug === 'blast-radius')!
    entry.edit(target as unknown as Step, value)
    return { tree: changed, slug: target.slug }
  }
  const target = changed.workflows[0]!
  entry.edit(target.definition, value)
  return { tree: changed, slug: target.slug }
}

test.each(Object.keys(DECLARED_VALUES) as DeclaredField[])(
  'an undeclared %s value imports as a draft, reads back and is refused at promotion',
  async (field) => {
    const d = database()
    const entry = CASES[field]
    const { tree, slug } = edited(productionWorkflowTree({ database: d }), entry, entry.value)

    const result = await importWorkflowTree(tree, 'branch value', 'worker', d)

    expect(result.warnings).toEqual([{ owner: entry.owner, slug, field, value: entry.value }])
    const again = await importWorkflowTree(tree, 'branch value', 'worker', d)
    expect(again.catalogue.status).toBe('no change')
    expect(again.workflowOutcomes.filter(({ status }) => status === 'created')).toEqual([])
    expect(newestDraftWorkflowTree({ database: d })).toEqual(tree)
    const promote = () =>
      entry.owner === 'step'
        ? promoteStepCatalogueLocal(2, 'publish', 'worker', d)
        : promoteWorkflowLocal(slug, 2, 'publish', 'worker', d)
    expect(promote).toThrow(REFUSED_BY_FIELD[field] ?? entry.value)
    await expect(
      promoteMatchingWorkflowTreeDrafts({ tree, reason: 'publish', database: d }),
    ).rejects.toThrow()
  },
)

test.each(Object.keys(DECLARED_VALUES) as DeclaredField[])(
  'a %s value of the wrong type still refuses the import',
  (field) => {
    const d = database()
    const { tree } = edited(productionWorkflowTree({ database: d }), CASES[field], 7)
    expect(() => importWorkflowTree(tree, 'wrong type', 'worker', d)).toThrow(
      'invalid workflow tree',
    )
  },
)

test('an undeclared floor kind does not excuse a declared value used wrongly', () => {
  const base = {
    slug: 'work',
    lifecycle: 'implement',
    title: 'Work',
    body: '',
    stage: 'build',
    autonomy: 'auto',
    jobs: [],
    actions: [],
    needs: [],
  }
  const errors = (extra: object) =>
    importableStepCatalogueErrors({ steps: [{ ...base, ...extra }] }).errors

  // An undeclared kind may be the floor these settings need, so they are not judged.
  expect(
    errors({
      floor: ['next-floor'],
      operatorRuling: true,
      commandEvidence: 'gate',
      outcomes: ['done'],
      expectedExitCodes: { done: 0 },
    }),
  ).toEqual([])
  expect(errors({ floor: ['ruling'], commandEvidence: 'gate' })).toEqual([
    'step "work" commandEvidence requires a command-exit floor',
  ])
  expect(errors({ floor: ['next-floor'], deferrable: ['ruling'] })).toEqual([
    'step "work" deferrable kind "ruling" is not on the floor',
  ])
})

test.each([
  ['autonomy', 'manual', (v: string) => step(v, (s) => Object.assign(s, { autonomy: v }))],
  [
    'floor',
    'human-ruling',
    (v: string) => step(v, (s) => Object.assign(s, { floor: [...s.floor, v] })),
  ],
  [
    'outcomeFloors',
    'human-ruling',
    (v: string) =>
      step(v, (s) => Object.assign(s, { outcomes: ['done'], outcomeFloors: { done: [v] } })),
  ],
] as const)('a retired %s spelling refuses the import', (_field, value, entry) => {
  const d = database()
  const { tree } = edited(productionWorkflowTree({ database: d }), entry(value), value)
  expect(() => importWorkflowTree(tree, 'retired spelling', 'worker', d)).toThrow(
    'invalid workflow tree',
  )
})

test.each(['floor', 'outcomeFloors'] as const)(
  'composing from a selected draft with an undeclared %s value refuses; production and pins do not',
  async (field) => {
    const d = database()
    const tree = productionWorkflowTree({ database: d })
    const { value } = CASES[field]
    await importWorkflowTree(edited(tree, CASES[field], value).tree, 'branch value', 'worker', d)
    const workflow = tree.workflows[0]!.slug
    const compose = (catalogueVersion?: number) =>
      workflowModeStepLists(workflow, 'none', d, { catalogueVersion })

    expect(() => compose(2)).toThrow(`step "blast-radius" ${field} names "${value}"`)
    expect(compose().length).toBeGreaterThan(0)
    expect(compose(1).length).toBeGreaterThan(0)
    const pinned = d.query('SELECT record_id FROM step_catalogue_version WHERE n=2').get() as {
      record_id: string
    }
    expect(selectCatalogueVersion({ catalogueVersionRecordId: pinned.record_id }, d, null).n).toBe(
      2,
    )
  },
)
