import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { LifecycleFlowMove } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { installRecordApiClient } from '../../test/fixtures/record-api.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordQuestionClient } from '../record/record-api-client-question.ts'
import { seedDefinitions, setupHosted } from './flow-command-contract.fixture.ts'
import type { PinnedFlowDefinition } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { returnWorkflowFlow } from './workflow-back.ts'
import { awaitWorkflowRuling } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { closedStepsFromTrail, currentStepActivatedAt } from './workflow-cursor-trail.ts'

const project = 'fixture'
const session = 'back-contract-owner'
const slug = 'flow-commands'
const destination = { destinationSpaceId: '' }
const steps = [
  { slug: 'first', lifecycle: 'plan' },
  { slug: 'optional', lifecycle: 'implement' },
  { slug: 'last', lifecycle: 'pull request' },
  { slug: 'merge', lifecycle: 'land' },
  { slug: 'update', lifecycle: 'update' },
] satisfies PinnedFlowDefinition['steps']
const catalogue = steps.map((step) => ({
  ...step,
  title: step.slug,
  body: 'Complete the work.',
  stage: 'review',
  step: 'record',
  floor: step.slug === 'first' ? ['recorded-artifact'] : [],
  jobs: [],
  actions: [],
  autonomy: 'auto',
  needs: [],
  ...(step.slug === 'first' ? { outcomes: ['continue', 'skip'] } : {}),
}))
const modeSteps = [
  'first',
  { step: 'optional', when: { step: 'first', outcome: ['continue'] } },
  'last',
  'merge',
  'update',
]
type Environment = {
  client(): RecordLifecycleClient
  projectId(): string
  seed(): { workflowVersionId: string; catalogueVersionId: string }
  local?: () => Database
  questions?: RecordQuestionClient
}

function backDefinitions(d: Database, pin: ReturnType<Environment['seed']>) {
  seedDefinitions(d, pin)
  d.run('UPDATE step_catalogue_version SET definition=? WHERE record_id=?', [
    JSON.stringify({ steps: catalogue }),
    pin.catalogueVersionId,
  ])
  d.run('UPDATE workflow_version SET definition=? WHERE record_id=?', [
    JSON.stringify({
      title: 'Return test',
      description: 'Tests returning to a completed step.',
      arguments: [],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: modeSteps }],
    }),
    pin.workflowVersionId,
  ])
}

async function setup(env: Environment, d: Database, key: string) {
  const record = env.client()
  const projectId = env.projectId()
  const pin = env.seed()
  d.run('UPDATE project SET name=?,stack=?,settings=? WHERE record_id=?', [
    project,
    'bun',
    JSON.stringify({ docs: { protocol: 'orch-docs' } }),
    fixtureProjectRecordId(d),
  ])
  const taskFlowClient = env.local
    ? undefined
    : setupHosted(d, projectId, record, [], [], undefined, env.questions)
  backDefinitions(d, pin)
  const opened = await record.openLifecycleFlow(
    { projectId, session, machine: 'fixture-machine' },
    destination,
  )
  const change = await record.assignLifecycleFlow(
    {
      id: opened.id,
      session,
      epoch: opened.epoch,
      taskKey: key,
      kind: 'fix',
    },
    destination,
  )
  const store = flowCursorStore(record, destination, { project, taskRecordId: null }, () => ({
    workflow: { slug, version: 1 },
    catalogue: { version: 1 },
    mode: { slug: 'default' },
    steps,
  }))
  await store.start(change, { ...pin, arguments: {}, stepPlan: null }, steps[0]!)
  const context = { session, taskFlowClient, workflowKey: key, taskRecordId: newRecordId() }
  return backActions(d, record, change, store, context)
}

function backActions(
  d: Database,
  record: RecordLifecycleClient,
  change: Awaited<ReturnType<RecordLifecycleClient['assignLifecycleFlow']>>,
  store: ReturnType<typeof flowCursorStore>,
  context: {
    session: string
    workflowKey: string
    taskRecordId: string
    taskFlowClient?: ReturnType<typeof setupHosted>
  },
) {
  const read = async () => (await store.read(change.id))!
  const move = (input: Omit<LifecycleFlowMove, 'session' | 'epoch'>) =>
    record.moveLifecycleFlow(change.id, { ...input, session, epoch: change.epoch }, destination)
  return {
    context,
    async refuseAsForeign() {
      return returnWorkflowFlow(
        await read(),
        'first',
        'Try returning',
        { session: 'another-session' },
        d,
      )
    },
    async refuseAsOld() {
      const { position: _position, definition: _definition, ...legacy } = await read()
      return returnWorkflowFlow(legacy, 'first', 'Try returning', context, d)
    },
    async ask() {
      return awaitWorkflowRuling(
        slug,
        project,
        'default',
        {},
        'Which direction?',
        context,
        d,
        () => {},
        change.number!,
      )
    },
    read,
    move,
    record,
    change,
    back: async (step: string, reason = 'The plan changed') =>
      returnWorkflowFlow(await read(), step, reason, context, d),
    next: (outcome?: string, artifact?: string) =>
      closeCursorResult(
        {
          action: 'next',
          project,
          workflow: slug,
          cursor: change.number!,
          args: {},
          context,
          note: 'Completed this attempt.',
          outcome,
          evidence: artifact ? { artifacts: [artifact] } : undefined,
        },
        d,
      ),
    async attach(writtenAt: string) {
      const id = newRecordId()
      await move({
        texts: {
          add: [
            {
              id,
              target: (await read()).attempt_id!,
              stepOrdinal: 1,
              stepSlug: 'first',
              body: 'A plan.',
              createdAt: writtenAt,
            },
          ],
        },
      })
      return id
    },
    snapshot: () =>
      Promise.all([
        record.getLifecycleChange(change.id, destination),
        record.listLifecycleAttempts({ changeId: change.id }, destination),
        record.listLifecycleObligations({ changeId: change.id }, destination),
        record.listLifecycleStepTexts({ changeId: change.id }, destination),
      ]),
  }
}

type Fixture = Awaited<ReturnType<typeof setup>>

function backCase(
  env: Environment,
  key: string,
  name: string,
  body: (fixture: Fixture) => Promise<void>,
) {
  test(name, async () => {
    const d = env.local?.() ?? migratedTestDatabase()
    try {
      await body(await setup(env, d, key))
    } finally {
      if (!env.local) {
        installRecordApiClient(null)
        d.close()
      }
    }
  })
}

async function reachPullRequest(fixture: Fixture) {
  const row = await fixture.read()
  const id = await fixture.attach(row.created_at)
  expect(await fixture.next('skip', `attached-text:${id}`)).toMatchObject({ stepSlug: 'last' })
  return id
}

async function obligationsReopened(fixture: Fixture) {
  const first = await fixture.read()
  const at = first.created_at
  const before = newRecordId()
  const later = newRecordId()
  const child = {
    target: first.attempt_id!,
    floor: 'ruling',
    requirePullRequest: false,
    expectedExitCode: 0,
    expectedStatus: 'done',
    floorDeferrable: true,
    reason: 'Find proof',
    sessionId: session,
    createdAt: at,
    operatorRuling: false,
  }
  await fixture.move({
    obligations: { add: [{ ...child, id: before, stepOrdinal: 1, stepSlug: 'first' }] },
  })
  const id = await fixture.attach(at)
  await fixture.next('continue', `attached-text:${id}`)
  const active = await fixture.read()
  await fixture.move({
    close: {
      status: 'done',
      attemptId: active.attempt_id!,
      endedAt: active.updated_at,
      outputs: [
        { n: 2, slug: 'optional', note: 'Found proof', at: active.updated_at, satisfied: before },
      ],
    },
    open: { stage: 'pull request', step: 'last', idempotencyKey: 'fixture-last' },
    obligations: {
      satisfy: [
        {
          id: before,
          satisfiedAt: active.updated_at,
          satisfiedStepOrdinal: 2,
          satisfiedStepSlug: 'optional',
          satisfiedEvidence: [],
        },
      ],
      add: [{ ...child, target: 'open', id: later, stepOrdinal: 2, stepSlug: 'optional' }],
    },
  })
  await fixture.back('optional')
  const rows = (
    await fixture.record.listLifecycleObligations({ changeId: fixture.change.id }, destination)
  ).items
  expect(rows.find(({ id }) => id === before)?.satisfiedAt).toBe(active.updated_at)
  expect(rows.find(({ id }) => id === later)?.abandonedReason).toBe('The plan changed')
  expect(rows.filter(({ satisfiedAt, abandonedAt }) => !satisfiedAt && !abandonedAt)).toEqual([
    expect.objectContaining({
      stepOrdinal: 1,
      stepSlug: 'first',
      reason: child.reason,
      floor: child.floor,
    }),
  ])
}

export function flowBackContract(env: Environment) {
  backCase(
    env,
    'DEV-314403',
    'flow back abandons or reopens obligations according to their steps',
    obligationsReopened,
  )
  backCase(
    env,
    'DEV-314404',
    'flow back refuses a waiting question without writes',
    async (fixture) => {
      await reachPullRequest(fixture)
      await fixture.ask()
      const before = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('workflow rule')
      expect(await fixture.snapshot()).toEqual(before)
    },
  )
  backCase(
    env,
    'DEV-314401',
    'flow back reopens the plan, drops earlier proof and reconsiders skips',
    async (fixture) => {
      const old = await reachPullRequest(fixture)
      expect((await fixture.read()).position.change.currentStage).toBe('pull request')
      const event = await fixture.back('first')
      const returned = await fixture.read()
      expect(returned.id).toBe(fixture.change.number!)
      expect(returned.position.change.currentStage).toBe('plan')
      expect(closedStepsFromTrail(returned.closed)).toEqual([])
      expect(currentStepActivatedAt(returned, 'flow')).toBe(event.at)
      await expect(fixture.next('continue', `attached-text:${old}`)).rejects.toThrow(
        'before step activation',
      )
      const fresh = await fixture.attach(event.at)
      expect(await fixture.next('continue', `attached-text:${fresh}`)).toMatchObject({
        stepSlug: 'optional',
      })
      expect((await fixture.read()).position.change.currentStage).toBe('implement')
      expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
      await fixture.back('optional', 'Recheck implementation')
      expect((await fixture.read()).position.change.currentStage).toBe('implement')
      expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
      expect(await fixture.next()).toMatchObject({ stepSlug: 'merge' })
      expect(await fixture.next()).toMatchObject({ stepSlug: 'update' })
      expect(await fixture.next()).toMatchObject({
        finished: true,
        cursorNumber: fixture.change.number!,
      })
    },
  )

  backCase(
    env,
    'DEV-314402',
    'flow back refuses invalid targets and landing without writes',
    async (fixture) => {
      await reachPullRequest(fixture)
      const before = await fixture.snapshot()
      await expect(fixture.refuseAsForeign()).rejects.toThrow('held by session')
      await expect(fixture.refuseAsOld()).rejects.toThrow('old cursor')
      await expect(fixture.back('first', '  ')).rejects.toThrow('nonblank reason')
      await expect(fixture.back('missing')).rejects.toThrow('outside the pinned plan')
      await expect(fixture.back('last')).rejects.toThrow('already at that step')
      await expect(fixture.back('merge')).rejects.toThrow('later than the active step')
      await expect(fixture.back('optional')).rejects.toThrow('was skipped')
      expect(await fixture.snapshot()).toEqual(before)
      await fixture.next()
      await fixture.next()
      const landed = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('more work is a new round')
      await expect(fixture.back('merge')).rejects.toThrow('more work is a new round')
      expect(await fixture.snapshot()).toEqual(landed)
      await fixture.next()
      const finished = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('workflow compose')
      expect(await fixture.snapshot()).toEqual(finished)
    },
  )
}
