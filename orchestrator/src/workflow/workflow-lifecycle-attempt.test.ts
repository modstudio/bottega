import { expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES, type LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import {
  type WorkflowLifecycleAttemptPorts,
  writeClosedStepLifecycleAttempt,
} from './workflow-lifecycle-attempt.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const change = { id: 'change-1', epoch: 7 } as LifecycleChangeRecord
const artifactId = '00000000-0000-7000-8000-000000000001'

function fixture(existing: LifecycleAttemptRecord[] = [], refusal?: 'throw') {
  const writes: unknown[] = []
  const failures: string[] = []
  const ports: WorkflowLifecycleAttemptPorts = {
    getChange: async () => change,
    attempts: async () => existing,
    write: async (input) => {
      if (refusal === 'throw') throw new Error('record unavailable')
      writes.push(input)
    },
    recordFailure: (_changeId, cause) => failures.push(cause),
  }
  return { ports, writes, failures }
}

const step: CatalogueStep = {
  slug: 'design',
  title: 'Design',
  body: '',
  stage: 'plan',
  lifecycle: 'plan',
  step: 'design',
  floor: [],
  jobs: [],
  actions: [],
  autonomy: 'auto',
  needs: [],
}

test('a change-bound close writes the done lifecycle attempt inputs', async () => {
  const f = fixture()
  expect(
    await writeClosedStepLifecycleAttempt({
      encodedArguments: '{"change":"change-1"}',
      step,
      session: 'owner',
      outputs: ['artifact:a', 'artifact:b'],
      ports: f.ports,
      now: '2026-12-25T00:00:00.000Z',
    }),
  ).toBeNull()
  expect(f.writes).toEqual([
    {
      changeId: 'change-1',
      session: 'owner',
      epoch: 7,
      stage: 'plan',
      step: 'design',
      attempt: 1,
      outputs: ['artifact:a', 'artifact:b'],
      endedAt: '2026-12-25T00:00:00.000Z',
    },
  ])
})

test('a bound close without a lifecycle writes no attempt or warning', async () => {
  const f = fixture()
  expect(
    await writeClosedStepLifecycleAttempt({
      encodedArguments: '{"change":"change-1"}',
      step: { ...step, lifecycle: undefined, step: undefined },
      session: 'owner',
      outputs: [],
      ports: f.ports,
      now: '2026-12-25T00:00:00.000Z',
    }),
  ).toBeNull()
  expect(f.writes).toEqual([])
})

test('malformed stored arguments do not fail a completed close', async () => {
  const f = fixture()
  expect(
    await writeClosedStepLifecycleAttempt({
      encodedArguments: '{broken',
      step,
      session: 'owner',
      outputs: [],
      ports: f.ports,
      now: '2026-12-25T00:00:00.000Z',
    }),
  ).toBeNull()
  expect(f.writes).toEqual([])
})

test('a failed attempt write reports and records without failing the close', async () => {
  const f = fixture([], 'throw')
  expect(
    await writeClosedStepLifecycleAttempt({
      encodedArguments: '{"change":"change-1"}',
      step,
      session: 'owner',
      outputs: [],
      ports: f.ports,
      now: '2026-12-25T00:00:00.000Z',
    }),
  ).toBe(
    'Warning: step closed, but lifecycle attempt measurement failed for change change-1: record unavailable',
  )
  expect(f.failures).toEqual(['record unavailable'])
})

test('engine-owned lifecycle stages do not write workflow attempts', async () => {
  for (const lifecycle of ['provision', 'clean'] as const) {
    const f = fixture()
    expect(
      await writeClosedStepLifecycleAttempt({
        encodedArguments: '{"change":"change-1"}',
        step: { ...step, lifecycle, step: undefined },
        session: 'owner',
        outputs: [],
        ports: f.ports,
        now: '2026-12-25T00:00:00.000Z',
      }),
    ).toBeNull()
    expect(f.writes).toEqual([])
  }
})

test('attempt numbers advance only from prior attempts of the same stage', async () => {
  const prior = (stage: LifecycleAttemptRecord['stage'], attempt: number) =>
    ({ stage, attempt }) as LifecycleAttemptRecord
  const same = fixture([prior('plan', 1), prior('review', 9)])
  await writeClosedStepLifecycleAttempt({
    encodedArguments: '{"change":"change-1"}',
    step,
    session: 'owner',
    outputs: [],
    ports: same.ports,
    now: '2026-12-25T00:00:00.000Z',
  })
  expect(same.writes).toContainEqual(expect.objectContaining({ attempt: 2 }))

  const other = fixture([prior('review', 9)])
  await writeClosedStepLifecycleAttempt({
    encodedArguments: '{"change":"change-1"}',
    step,
    session: 'owner',
    outputs: [],
    ports: other.ports,
    now: '2026-12-25T00:00:00.000Z',
  })
  expect(other.writes).toContainEqual(expect.objectContaining({ attempt: 1 }))
})

const closeDatabase = testDatabaseFixture((database) => {
  seedWorkflows(database)
  database
    .query('INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?)')
    .run(
      'project-id',
      'fixture',
      process.cwd(),
      'bun',
      '{"trunk":"main","docs":{"protocol":"orch-docs"},"tracker":{"protocol":"hub"}}',
    )
  database
    .query(
      `INSERT INTO doc
       (record_id,scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,project_record_id)
       VALUES (?,'project','fixture','artifact','Artifact','Body','inject','["technical"]','2099-12-25','2099-12-25','project-id')`,
    )
    .run(artifactId)
  const current = productionStepCatalogue(database).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        { ...step, slug: 'measured-design', floor: ['recorded-artifact' as const] },
      ],
    },
    'lifecycle close fixture',
    'test',
    database,
  )
  promoteStepCatalogueLocal(catalogue.n, 'lifecycle close fixture', 'test', database)
  const workflow = setWorkflowLocal(
    'lifecycle-close',
    {
      title: 'Lifecycle close fixture',
      description: 'Exercises close-path lifecycle writes.',
      arguments: [{ name: 'change', required: false, description: 'Optional change id.' }],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['measured-design'],
        },
      ],
    },
    'lifecycle close fixture',
    'test',
    database,
  )
  promoteWorkflowLocal('lifecycle-close', workflow.n, 'lifecycle close fixture', 'test', database)
})

const live = {
  resolution: {
    layers: [],
    steps: { 'measured-design': { value: 'auto' as const, scope: 'test' } },
    rulings: { value: 'agent' as const, scope: 'test' },
    shipTo: { value: 'trunk' as const, scope: 'test' },
  },
}

async function closeThroughCursor(
  encodedArguments: Record<string, string>,
  refusal?: 'throw',
  lifecycleStage: LifecycleStage = 'plan',
) {
  const database = closeDatabase()
  if (lifecycleStage !== 'plan') {
    const current = productionStepCatalogue(database).definition
    const catalogue = setStepCatalogueLocal(
      {
        ...current,
        steps: current.steps.map((candidate) =>
          candidate.slug === 'measured-design'
            ? {
                ...candidate,
                lifecycle: lifecycleStage,
                step: lifecycleStage === 'review' ? ('record' as const) : undefined,
              }
            : candidate,
        ),
      },
      `${lifecycleStage} close fixture`,
      'test',
      database,
    )
    promoteStepCatalogueLocal(catalogue.n, `${lifecycleStage} close fixture`, 'test', database)
  }
  const lifecycle = fixture([], refusal)
  const context = { session: 'owner' }
  const composition = await composeWorkflowWithCursor(
    'lifecycle-close',
    'fixture',
    'default',
    encodedArguments,
    context,
    database,
    {},
    live,
    () => 0,
  )
  let result: Awaited<ReturnType<typeof closeCursorResult>>
  try {
    result = await closeCursorResult(
      {
        action: 'next',
        project: 'fixture',
        workflow: 'lifecycle-close',
        mode: 'default',
        cursor: composition.cursor!.id,
        args: encodedArguments,
        context,
        note: 'closed the measured step',
        evidence: { artifacts: [`doc:${artifactId}`] },
        lifecycleAttemptPorts: lifecycle.ports,
        stageExitPorts: {
          read: async ({ stage }) => ({ met: true, description: `${stage} met`, remedy: '' }),
        },
        live,
      },
      database,
    )
  } catch (error) {
    const state = database
      .query<{ state: string }, []>('SELECT state FROM workflow_cursor')
      .get()?.state
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; cursor state ${state}`,
    )
  }
  return { result, writes: lifecycle.writes, failures: lifecycle.failures }
}

test('closeCursorResult writes the closing stage and sub-step for a bound cursor', async () => {
  const closed = await closeThroughCursor({ change: 'change-1' })
  expect(closed.writes).toContainEqual(
    expect.objectContaining({ stage: 'plan', step: 'design', outputs: [`doc:${artifactId}`] }),
  )
})

for (const lifecycle of LIFECYCLE_STAGES) {
  test(`closeCursorResult closes and records a met ${lifecycle} exit`, async () => {
    const closed = await closeThroughCursor({ change: 'change-1' }, undefined, lifecycle)
    expect(closed.result.finished).toBe(true)
    expect(closed.writes).toContainEqual(expect.objectContaining({ stage: lifecycle, attempt: 1 }))
  })
}

test('closeCursorResult writes no lifecycle attempt for an unbound cursor', async () => {
  const closed = await closeThroughCursor({})
  expect(closed.writes).toEqual([])
})

test('closeCursorResult leaves a bound cursor open when the lifecycle write rejects', async () => {
  await expect(closeThroughCursor({ change: 'change-1' }, 'throw')).rejects.toThrow(
    'lifecycle attempt for change change-1 was not written: record unavailable; retry workflow next; if the lease was lost, run change show change-1; cursor state running',
  )
})
