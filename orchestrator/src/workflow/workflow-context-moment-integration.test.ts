import { afterEach, expect, test } from 'bun:test'
import { passEveryFloor } from '../../test/workflow-floor-pass.ts'
import { db } from '../database/db.ts'
import type { ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import {
  workflowCommandPresentation as presentation,
  publishCursorWorkflowFixture as publishCursorWorkflow,
  registerCurrentWorkflowProject as registerCurrentProject,
  runWorkflowCommand as workflowCommand,
} from './workflow-store.fixture.ts'

afterEach(() => installOverrideRequest(null))

test('rule and self-ruling write durable decisions through command seams', async () => {
  const slug = 'cursor-context-moments'
  const project = 'cursor-context-moments-project'
  const key = 'DEV-2267'
  const currentCatalogue = productionStepCatalogue().definition
  const blastRadius = currentCatalogue.steps.find(({ slug }) => slug === 'blast-radius')!
  const selfRulingStep = {
    ...blastRadius,
    slug: 'context-self-rule',
    title: 'Record the self-ruling',
    floor: ['ruling' as const],
    autonomy: 'auto' as const,
  }
  const draft = setStepCatalogueLocal(
    { ...currentCatalogue, steps: [...currentCatalogue.steps, selfRulingStep] },
    'add context self-ruling fixture',
    'test',
  )
  promoteStepCatalogueLocal(draft.n, 'publish context self-ruling fixture', 'test')
  const catalogue = productionStepCatalogue().definition.steps
  const steps = [
    catalogue.find(({ slug }) => slug === 'blast-radius')!.slug,
    selfRulingStep.slug,
    catalogue.find(({ slug }) => slug === 'fix-defect-triage')!.slug,
  ]
  registerCurrentProject(project)
  publishCursorWorkflow(slug, [{ slug: 'report', title: 'Report', default: true, steps }])
  const composed = await composeWorkflowWithCursor(
    slug,
    project,
    'report',
    { key },
    {},
    undefined,
    {},
    {},
  )
  const cursor = composed.cursor!.id
  passEveryFloor()
  const items = new Map<string, { kind: string; body: string }>()
  const ports = {
    revision: async () => undefined,
    set: async (input) => {
      items.set(input.id, { kind: input.kind, body: input.body })
      return {
        ...input,
        holder: `task:${input.task}`,
        revision: 'revision',
        task: input.task ?? null,
      }
    },
  } as ContextMomentPorts
  const lines: string[] = []
  const command = (verb: string, ...tail: string[]) =>
    workflowCommand(
      ['workflow', verb, slug, '--cursor', String(cursor), ...tail],
      presentation(lines),
      { contextMomentPorts: ports },
    )

  await command('await', '--question', 'May this proceed?')
  const question = db()
    .query<{ number: number }, [number]>(
      'SELECT number FROM question WHERE workflow_cursor_record_id=(SELECT record_id FROM workflow_cursor WHERE number=?)',
    )
    .get(cursor)!.number
  await command('rule', '--ruling', 'Proceed.', '--from-operator')
  expect(items.get(`ruling-q${question}`)).toEqual({ kind: 'ruling', body: 'Proceed.' })

  await command('next', '--note', 'closed after the operator ruling')
  expect(items.size).toBe(1)

  await command(
    'next',
    '--note',
    'accepted by the specification',
    '--self-ruling',
    '  The acceptance criteria are met.  ',
    '--basis',
    'DEV-2267 acceptance criteria',
  )
  const selfRulingPosition = [...items.entries()].find(
    ([id, item]) => id.startsWith('position-q') && item.body === 'The acceptance criteria are met.',
  )
  expect(selfRulingPosition).toBeDefined()
  expect(items.size).toBe(2)

  await workflowCommand(
    ['workflow', 'next', slug, '--cursor', String(cursor), '--note', 'finished triage'],
    presentation(lines),
    {
      contextMomentPorts: ports,
      contextMomentGather: () => {
        throw new Error('injected gather failure')
      },
    },
  )
  expect(
    db()
      .query<{ state: string }, [number]>('SELECT state FROM workflow_cursor WHERE number=?')
      .get(cursor),
  ).toEqual({ state: 'done' })
  expect(lines).toContain(
    'context: could not gather workflow-next on DEV-2267: injected gather failure',
  )
})
