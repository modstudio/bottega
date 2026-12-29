import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { bindCursorArguments } from './workflow-cursor-binding.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import {
  type WorkflowLifecycleAttemptPorts,
  writeClosedStepLifecycleAttempt,
} from './workflow-lifecycle-attempt.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const change = { id: 'change-1', epoch: 7 } as LifecycleChangeRecord
const artifactId = '00000000-0000-7000-8000-000000000001'
const stageExitCode = 'workflow.stage-exit-unmet'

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

for (const lifecycle of ['open', 'review', 'close'] as const) {
  test(`closeCursorResult closes and records a met ${lifecycle} exit`, async () => {
    const closed = await closeThroughCursor({ change: 'change-1' }, undefined, lifecycle)
    expect(closed.result.finished).toBe(true)
    expect(closed.writes).toContainEqual(expect.objectContaining({ stage: lifecycle, attempt: 1 }))
  })
}

test('a bound close checks but does not write an engine-owned lifecycle stage', async () => {
  for (const lifecycle of ['provision', 'clean'] as const) {
    const closed = await closeThroughCursor({ change: 'change-1' }, undefined, lifecycle)
    expect(closed.result.finished).toBe(true)
    expect(closed.writes).toEqual([])
  }
})

test('closeCursorResult writes no lifecycle attempt for an unbound cursor', async () => {
  const closed = await closeThroughCursor({})
  expect(closed.writes).toEqual([])
})

test('closeCursorResult leaves a bound cursor open when the lifecycle write rejects', async () => {
  await expect(closeThroughCursor({ change: 'change-1' }, 'throw')).rejects.toThrow(
    'lifecycle attempt for change change-1 was not written: record unavailable; retry workflow next; if the lease was lost, run change show change-1; cursor state running',
  )
})

type ModeStep = string | { step: string; when: { step: string; outcome: string[] } }

function closePathStep(slug: string, extra: Partial<CatalogueStep> = {}): CatalogueStep {
  return {
    ...step,
    slug,
    title: slug,
    floor: ['recorded-artifact'],
    ...extra,
  }
}

async function closePathFixture(input: {
  slug: string
  steps: CatalogueStep[]
  modeSteps?: ModeStep[]
  bound?: boolean
}) {
  const database = closeDatabase()
  const current = productionStepCatalogue(database).definition
  const catalogue = setStepCatalogueLocal(
    { ...current, steps: [...current.steps, ...input.steps] },
    `${input.slug} close-path fixture`,
    'test',
    database,
  )
  promoteStepCatalogueLocal(catalogue.n, `${input.slug} close-path fixture`, 'test', database)
  const workflow = setWorkflowLocal(
    input.slug,
    {
      title: input.slug,
      description: 'Exercises the change-bound close path.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: input.modeSteps ?? input.steps.map((candidate) => candidate.slug),
        },
      ],
    },
    `${input.slug} close-path fixture`,
    'test',
    database,
  )
  promoteWorkflowLocal(input.slug, workflow.n, `${input.slug} close-path fixture`, 'test', database)
  const resolution = Object.fromEntries(
    input.steps.map((candidate) => [candidate.slug, { value: 'auto' as const, scope: 'test' }]),
  )
  const context = { session: 'owner' }
  const composition = await composeWorkflowWithCursor(
    input.slug,
    'fixture',
    'default',
    {},
    context,
    database,
    {},
    {
      resolution: {
        layers: [],
        steps: resolution,
        rulings: { value: 'agent' as const, scope: 'test' },
        shipTo: { value: 'trunk' as const, scope: 'test' },
      },
    },
    () => 0,
  )
  if (input.bound !== false) {
    const cursorRecordId = database
      .query<{ record_id: string }, [number]>(
        'SELECT record_id FROM workflow_cursor WHERE number=?',
      )
      .get(composition.cursor!.id)!.record_id
    await bindCursorArguments({ cursorRecordId, change: 'change-1' }, database)
  }
  const lifecycle = fixture()
  const close = (
    evidence: WorkflowEvidenceInput = {},
    outcome?: string,
    stageMet = true,
    selfRuling?: { ruling: string; basis: string; channel: 'cli' },
  ) =>
    closeCursorResult(
      {
        action: 'next',
        project: 'fixture',
        workflow: input.slug,
        mode: 'default',
        cursor: composition.cursor!.id,
        args: {},
        context,
        note: 'closed the step',
        evidence,
        outcome,
        selfRuling,
        lifecycleAttemptPorts: lifecycle.ports,
        stageExitPorts: {
          read: async ({ stage }) => ({
            met: stageMet,
            description: `${stage} fact is ${stageMet ? 'met' : 'unmet'}`,
            remedy: 'retry workflow next',
          }),
        },
      },
      database,
    )
  return { database, composition, lifecycle, close }
}

function answeredRuling(database: Database): number {
  const row = database
    .query<{ record_id: string; ordinal: number; step_slug: string }, []>(
      'SELECT record_id,ordinal,step_slug FROM workflow_cursor',
    )
    .get()!
  return database
    .query<{ number: number }, (string | number)[]>(
      `INSERT INTO question
        (number,record_id,workflow_cursor_record_id,asked_at,question,asked_via,answered_at,answer,
         workflow_step_ordinal,workflow_step_slug)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),lower(hex(randomblob(4))) || '-0000-7000-8000-000000000000',?,'2026-12-25','Proceed?','workflow','2026-12-25','yes',?,?)
       RETURNING number`,
    )
    .get(row.record_id, row.ordinal + 1, row.step_slug)!.number
}

test('an unmet leaving fact refuses without an attempt and leaves the bound cursor running', async () => {
  const f = await closePathFixture({
    slug: 'bound-unmet-exit',
    steps: [closePathStep('exit', { lifecycle: 'review', step: 'apply' })],
  })
  await expect(f.close({}, undefined, false)).rejects.toThrow(overrideRemedy(stageExitCode).text)
  expect(f.lifecycle.writes).toEqual([])
  expect(
    f.database.query<{ state: string }, []>('SELECT state FROM workflow_cursor').get(),
  ).toEqual({
    state: 'running',
  })
})

test('an ambient override passes an unmet stage exit and records the workflow-step subject', async () => {
  const f = await closePathFixture({
    slug: 'bound-passed-exit',
    steps: [closePathStep('exit', { lifecycle: 'review', step: 'apply' })],
  })
  try {
    installResolvedOverrideRequest({
      code: stageExitCode,
      reason: 'the stage fact does not apply to this change',
      type: 'bypass',
      rulingId: null,
    })
    expect((await f.close({}, undefined, false)).finished).toBe(true)
  } finally {
    installResolvedOverrideRequest(null)
  }
  const cursor = f.database
    .query<{ record_id: string; step_slug: string }, []>(
      'SELECT record_id,step_slug FROM workflow_cursor',
    )
    .get()!
  expect(
    f.database
      .query<{ code: string; subject_kind: string; subject_id: string }, []>(
        'SELECT code,subject_kind,subject_id FROM refusal_override',
      )
      .get(),
  ).toEqual({
    code: stageExitCode,
    subject_kind: 'workflow-step',
    subject_id: `${cursor.record_id}/${cursor.step_slug}`,
  })
})

test('an intra-stage bound close requires an artifact and does not count only --outcome', async () => {
  const missing = await closePathFixture({
    slug: 'bound-intra-missing',
    steps: [closePathStep('first'), closePathStep('second')],
  })
  await expect(missing.close()).rejects.toThrow('no agent-written output')
  expect((await missing.close({ artifacts: [`doc:${artifactId}`] })).stepSlug).toBe('second')

  const outcomeOnly = await closePathFixture({
    slug: 'bound-intra-outcome-only',
    steps: [closePathStep('choice', { outcomes: ['continue'] }), closePathStep('after-choice')],
  })
  await expect(outcomeOnly.close({}, 'continue')).rejects.toThrow('no agent-written output')
})

for (const [kind, extra] of [
  ['signoff', { step: 'signoff', floor: ['ruling'] }],
  ['operator ruling', { operatorRuling: true, floor: ['ruling'] }],
] as Array<[string, Partial<CatalogueStep>]>) {
  test(`an intra-stage ${kind} step requires an answered ruling even with an artifact`, async () => {
    const f = await closePathFixture({
      slug: `bound-${kind.replace(' ', '-')}`,
      steps: [closePathStep('judgment', extra), closePathStep('after-judgment')],
    })
    const artifact = { artifacts: [`doc:${artifactId}`] }
    await expect(f.close(artifact)).rejects.toThrow(
      `answer the question (${PLATFORM_SLUG} question answer <id> or ${PLATFORM_SLUG} workflow await), then retry workflow next with --ruling <question id>`,
    )
    const ruling = answeredRuling(f.database)
    expect((await f.close({ ...artifact, ruling })).stepSlug).toBe('after-judgment')
  })
}

test('an ambient stage-fact override does not pass a missing ruling', async () => {
  const f = await closePathFixture({
    slug: 'bound-missing-ruling-override',
    steps: [
      closePathStep('judgment', { operatorRuling: true, floor: ['ruling'] }),
      closePathStep('after-judgment'),
    ],
  })
  try {
    installResolvedOverrideRequest({
      code: stageExitCode,
      reason: 'the stage fact does not apply to this change',
      type: 'bypass',
      rulingId: null,
    })
    await expect(f.close({ artifacts: [`doc:${artifactId}`] })).rejects.toThrow(
      `answer the question (${PLATFORM_SLUG} question answer <id> or ${PLATFORM_SLUG} workflow await), then retry workflow next with --ruling <question id>`,
    )
  } finally {
    installResolvedOverrideRequest(null)
  }
  expect(
    f.database.query<{ count: number }, []>('SELECT count(*) count FROM refusal_override').get()!
      .count,
  ).toBe(0)
})

test('--defer is refused on a bound cursor', async () => {
  const f = await closePathFixture({ slug: 'bound-defer', steps: [closePathStep('defer-step')] })
  await expect(f.close({ defer: 'later' })).rejects.toThrow(
    'a change-bound step closes on its stage exit fact; drop --defer',
  )
})

test('a refused bound close does not persist its planned self-ruling', async () => {
  const f = await closePathFixture({
    slug: 'bound-refused-self-ruling',
    steps: [closePathStep('ruling-step', { floor: ['ruling'] })],
  })
  await expect(
    f.close({ defer: 'later' }, undefined, true, {
      ruling: 'proceed',
      basis: 'specification line 1',
      channel: 'cli',
    }),
  ).rejects.toThrow('drop --defer')
  expect(
    f.database.query<{ count: number }, []>('SELECT count(*) count FROM question').get()!.count,
  ).toBe(0)
})

test('--outcome selects the conditional advance and is recorded on a bound attempt', async () => {
  const f = await closePathFixture({
    slug: 'bound-outcome',
    steps: [
      closePathStep('choice', { outcomes: ['needed', 'clear'] }),
      closePathStep('conditional'),
      closePathStep('tail'),
    ],
    modeSteps: [
      'choice',
      { step: 'conditional', when: { step: 'choice', outcome: ['needed'] } },
      'tail',
    ],
  })
  expect((await f.close({ artifacts: [`doc:${artifactId}`] }, 'needed')).stepSlug).toBe(
    'conditional',
  )
  expect(f.lifecycle.writes).toContainEqual(
    expect.objectContaining({ outputs: [`doc:${artifactId}`, 'outcome:needed'] }),
  )
})

test('an unbound close still reports an unmet floor and still records a deferral', async () => {
  const refused = await closePathFixture({
    slug: 'unbound-floor',
    bound: false,
    steps: [closePathStep('floor-step', { floor: ['recorded-artifact'] })],
  })
  await expect(refused.close()).rejects.toThrow('workflow.floor-unmet')

  const deferred = await closePathFixture({
    slug: 'unbound-defer',
    bound: false,
    steps: [
      closePathStep('deferrable', {
        floor: ['recorded-artifact'],
        deferrable: ['recorded-artifact'],
      }),
      closePathStep('after-deferral'),
    ],
  })
  expect((await deferred.close({ defer: 'after landing' })).stepSlug).toBe('after-deferral')
  const closed = JSON.parse(
    deferred.database.query<{ closed: string }, []>('SELECT closed FROM workflow_cursor').get()!
      .closed,
  )
  expect(closed.at(-1)).toMatchObject({
    deferred: { floor: 'recorded-artifact', reason: 'after landing' },
  })
})
