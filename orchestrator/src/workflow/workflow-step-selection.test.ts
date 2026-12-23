import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { WorkflowFactSource } from '../project/project-injection.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { cursorComposition, getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'
import { renderWorkflowComposition } from './workflow-render.ts'
import { repinWorkflowCursor } from './workflow-repin.ts'
import {
  composeWorkflow,
  getWorkflowStep,
  productionWorkflows,
  promoteWorkflowLocal,
  setWorkflowLocal,
} from './workflows.ts'

const OPTIONAL_POSITION = 1

function markOptional(d: Database, needs: WorkflowFactSource[] = []): string {
  const slug = composeWorkflow('flow', 'fixture', 'default', args, d).steps[OPTIONAL_POSITION]!.slug
  const production = productionStepCatalogue(d).definition
  const draft = setStepCatalogueLocal(
    {
      ...production,
      steps: production.steps.map((step) =>
        step.slug === slug
          ? { ...step, needs: [...step.needs, ...needs], projectDefault: 'off' as const }
          : step,
      ),
    },
    'optional step fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(draft.n, 'optional step fixture', 'test', d)
  return slug
}

const setSteps = (d: Database, steps: Record<string, 'on' | 'off'>) =>
  d
    .query("UPDATE project SET settings=json_set(settings,'$.steps',json(?)) WHERE name='fixture'")
    .run(JSON.stringify(steps))

test('an unmarked composition carries no step selection output', () => {
  const composed = composeWorkflow('flow', 'fixture', 'default', args, database())

  expect(composed).not.toHaveProperty('offSteps')
  expect(composed).not.toHaveProperty('stepNotices')
})

test('a step turned on without its fact is refused and default-off is listed', () => {
  const d = database()
  const optional = markOptional(d, ['screen-users'])
  const composed = composeWorkflow('flow', 'fixture', 'default', args, d)

  expect(renderWorkflowComposition({ ...composed, cursor: undefined })).toContain(
    'off for this project',
  )
  setSteps(d, { [optional]: 'on' })
  expect(() => composeWorkflow('flow', 'fixture', 'default', args, d)).toThrow(
    'screen-users; set with:',
  )
})

test('step lookups refuse a default-off step with the setting command', async () => {
  const d = database()
  const optional = markOptional(d, ['screen-users'])

  expect(() => getWorkflowStep('flow', 'fixture', optional, args, d)).toThrow(
    `workflow step "${optional}" is off for this project (fixture); turn it on with: ${PLATFORM_SLUG} project set fixture`,
  )
  await expect(
    getWorkflowStepWithCursor('flow', 'fixture', optional, args, 'default', context, d, {}),
  ).rejects.toThrow(
    `workflow step "${optional}" is off for this project (fixture); turn it on with: ${PLATFORM_SLUG} project set fixture`,
  )
})

test('a repin rewrites a stored plan when no optional step is left', async () => {
  const d = database()
  const optional = markOptional(d)
  const composed = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    context,
    d,
    {},
    {},
  )
  const stored = async () =>
    (await taskFlowReadStore(d).stageByHandle('fixture', composed.cursor!.id))!
  const { definition } = productionWorkflows(d, null).find(({ slug }) => slug === 'flow')!
  const draft = setWorkflowLocal(
    'flow',
    {
      ...definition,
      modes: definition.modes.map((mode) => ({
        ...mode,
        steps: mode.steps.filter((entry) => entry !== optional),
      })),
    },
    'drop the optional step',
    'test',
    d,
  )
  promoteWorkflowLocal('flow', draft.n, 'drop the optional step', 'test', d)

  await repinWorkflowCursor({ row: await stored(), reason: 'adopt', context, database: d })

  expect(JSON.parse((await stored()).step_plan!)).not.toHaveProperty(optional)
})

test('an open cursor keeps its step list across a setting change and a repin', async () => {
  const d = database()
  const optional = markOptional(d)
  const composed = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    context,
    d,
    {},
    {},
  )
  const slugs = composed.steps.map((step) => step.slug)
  expect(slugs).not.toContain(optional)
  expect(composed.steps.map((step) => step.n)).toEqual(slugs.map((_, index) => index + 1))
  const stored = async () =>
    (await taskFlowReadStore(d).stageByHandle('fixture', composed.cursor!.id))!
  expect(JSON.parse((await stored()).step_plan!)[optional]).toBe('off')

  setSteps(d, { [optional]: 'on' })

  expect(composeWorkflow('flow', 'fixture', 'default', args, d).steps.map((s) => s.slug)).toContain(
    optional,
  )
  const served = await cursorComposition(await stored(), d)
  expect(served.steps.map((step) => step.slug)).toEqual(slugs)

  const production = productionStepCatalogue(d).definition
  const draft = setStepCatalogueLocal(production, 'repin fixture', 'test', d)
  promoteStepCatalogueLocal(draft.n, 'repin fixture', 'test', d)
  await repinWorkflowCursor({ row: await stored(), reason: 'adopt', context, database: d })

  expect((await stored()).total_steps).toBe(slugs.length)
  expect(JSON.parse((await stored()).step_plan!)[optional]).toBe('off')
})
