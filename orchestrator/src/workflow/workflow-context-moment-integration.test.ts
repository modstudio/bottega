import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { passEveryFloor } from '../../test/workflow-floor-pass.ts'
import { db, sessionId } from '../database/db.ts'
import type { ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import { getContext } from '../doc/context-service.ts'
import { projectByName } from '../project/project-read.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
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
import { promoteWorkflowLocal, setWorkflowLocal, showResolvedWorkflow } from './workflows.ts'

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

describe('taskless flow positions', () => {
  const previousSession = process.env.CLAUDE_CODE_SESSION_ID
  beforeEach(() => {
    process.env.CLAUDE_CODE_SESSION_ID = newRecordId()
  })
  afterEach(() => {
    if (previousSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = previousSession
  })
  test('workflow rule and next record positions in the flow project', async () => {
    const project = 'flow-context-moments-project'
    const workflowSlug = 'flow-context-moments'
    const mode = {
      slug: 'report',
      title: 'Report',
      default: true,
      steps: ['flow-position', 'fix-defect-triage'],
    }
    const d = db()
    registerCurrentProject(project)
    const catalogue = productionStepCatalogue()
    const original = catalogue.definition.steps.find(({ slug }) => slug === 'blast-radius')!
    const step = {
      ...original,
      slug: 'flow-position',
      title: 'Record the position',
      floor: ['ruling' as const],
      operatorRuling: false,
      autonomy: 'auto' as const,
    }
    const draft = setStepCatalogueLocal(
      { ...catalogue.definition, steps: [...catalogue.definition.steps, step] },
      'add taskless flow position step',
      'test',
    )
    promoteStepCatalogueLocal(draft.n, 'publish taskless flow position step', 'test')
    const workflowDraft = setWorkflowLocal(
      workflowSlug,
      {
        title: 'Flow positions',
        description: 'Records positions on a taskless flow.',
        arguments: [],
        modes: [mode],
      },
      'add taskless flow position workflow',
      'test',
    )
    promoteWorkflowLocal(
      workflowSlug,
      workflowDraft.n,
      'publish taskless flow position workflow',
      'test',
    )
    const session = sessionId(d)!
    const destination = { destinationSpaceId: '' }
    const client = localLifecycleClient(d)
    const opened = await client.openLifecycleFlow(
      {
        projectId: projectByName(project, d)!.recordId,
        session,
        machine: 'fixture-machine',
      },
      destination,
    )
    const pinned = showResolvedWorkflow(workflowSlug, undefined, project, d)
    const pinnedCatalogue = productionStepCatalogue(d)
    await flowCursorStore(client, destination, { project, taskRecordId: null }, () => ({
      workflow: { slug: workflowSlug, version: pinned.n },
      catalogue: { version: pinnedCatalogue.n },
      mode,
      steps: [step],
    })).start(
      opened,
      {
        mode: mode.slug,
        workflowVersionId: pinned.record_id,
        catalogueVersionId: pinnedCatalogue.record_id,
        arguments: {},
        stepPlan: null,
      },
      step,
    )
    const lines: string[] = []
    const command = (verb: string, ...tail: string[]) =>
      workflowCommand(
        [
          'workflow',
          verb,
          workflowSlug,
          '--project',
          project,
          '--cursor',
          String(opened.number),
          ...tail,
        ],
        presentation(lines),
      )
    passEveryFloor()
    await command('await', '--question', 'Which position should be recorded?')
    await command('rule', '--ruling', 'The first option meets the requirements.')
    await command(
      'next',
      '--note',
      'Recorded the position and continued.',
      '--self-ruling',
      'The evidence supports proceeding.',
      '--basis',
      'The reviewed acceptance criteria.',
    )
    const positions = (await getContext({ cursor: opened.id })).items
    expect(positions.map(({ kind, body }) => [kind, body])).toEqual(
      expect.arrayContaining([
        ['position', 'The first option meets the requirements.'],
        ['position', 'The evidence supports proceeding.'],
      ]),
    )
    expect(lines.filter((line) => line.startsWith('context: could not'))).toEqual([])
  })
})
