import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { WorkflowFactSource } from '../project/project-injection.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'
import { renderWorkflowComposition } from './workflow-render.ts'
import { repinWorkflowCursor } from './workflow-repin.ts'
import { composeWorkflow } from './workflows.ts'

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
