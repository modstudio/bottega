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
import { returnAndServeWorkflowFlow, returnWorkflowFlow } from './workflow-back.ts'
import { awaitWorkflowRuling } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { workflowCursorNumberOption } from './workflow-cursor-format.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { currentStepActivatedAt, lastReturnAt } from './workflow-cursor-trail.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import type { FloorEvidencePorts } from './workflow-floor-evidence.ts'
import { gatherValidatedEvidence } from './workflow-floor-evidence-gather.ts'
import { gatherWorkflowRunChains } from './workflow-run-obligation-evidence.ts'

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
  needs: step.slug === 'optional' ? ['workflow-text'] : [],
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
  fault(table: string, verb: string): () => void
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
  const read = async (id = change.id) => (await store.read(id))!
  const move = (input: Omit<LifecycleFlowMove, 'session' | 'epoch'>) =>
    record.moveLifecycleFlow(change.id, { ...input, session, epoch: change.epoch }, destination)
  return {
    context,
    ask: () =>
      awaitWorkflowRuling(
        slug,
        project,
        'default',
        {},
        'Which direction?',
        context,
        d,
        () => {},
        change.number!,
      ),
    rule: () =>
      ruleWorkflow(
        slug,
        project,
        'default',
        {},
        'Proceed with the reviewed plan.',
        false,
        'cli',
        context,
        d,
        change.number!,
      ),
    abandon: () =>
      closeCursorResult(
        {
          action: 'abandon',
          project,
          workflow: slug,
          cursor: change.number!,
          args: {},
          context,
          reason: 'Stop this flow.',
          surface: 'cli',
        },
        d,
      ),
    read,
    move,
    record,
    change,
    back: async (step: string, reason = 'The plan changed') =>
      (await returnWorkflowFlow(await read(), step, reason, context, d)).event,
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
  body: (fixture: Fixture, d: Database) => Promise<void>,
) {
  test(name, async () => {
    const d = env.local?.() ?? migratedTestDatabase()
    try {
      await body(await setup(env, d, key), d)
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

async function gatherReturnedProof(
  fixture: Fixture,
  d: Database,
  evidence: WorkflowEvidenceInput,
  ports: FloorEvidencePorts = {},
  floors: Parameters<typeof gatherValidatedEvidence>[0]['floors'] = [],
) {
  const row = await fixture.read()
  return gatherValidatedEvidence({
    cursorId: row.record_id,
    cursorState: row.state,
    flow: row,
    stepOrdinal: row.ordinal + 1,
    stepSlug: row.step_slug,
    floors,
    d,
    evidence,
    identity: {
      project,
      workflowKey: row.workflow_key,
      workflowTaskRecordId: fixture.context.taskRecordId,
      branch: 'return-branch',
      worktree: '/fixture/work',
      session,
      createdAt: row.created_at,
      stepActivatedAt: currentStepActivatedAt(row, 'flow'),
      returnedAt: lastReturnAt(row.closed),
    },
    ports: {
      resolveTreeCommit: () => 'tip',
      resolveCheckout: () => ({
        project,
        checkoutPath: '/fixture/work',
        headIsTipOrAncestor: true,
        landingBranch: 'main',
      }),
      ...ports,
    },
  })
}

function recordedRun(fixture: Fixture, d: Database, at: string) {
  const id = newRecordId()
  d.run(
    `INSERT INTO run (record_id,number,started_at,agent,job,repo,project_record_id,prompt_sha,prompt_bytes,prompt_head,
                     status,exit_code,task_record_id,branch,session_id,cursor_record_id,step_slug)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),?,'fixture','implement',?,?,'sha',1,'tip','ok',0,?,'return-branch',?,?,'first')`,
    [
      id,
      at,
      project,
      fixtureProjectRecordId(d),
      fixture.context.taskRecordId,
      session,
      fixture.change.id,
    ],
  )
  return id
}

function recordedGate(d: Database, run: string, at: string) {
  const id = newRecordId()
  d.run(
    `INSERT INTO gate_execution (record_id,run_record_id,requested_at,started_at,finished_at,exit_code,timed_out,head_commit)
     VALUES (?,?,?3,?3,?3,0,0,'tip')`,
    [id, run, at],
  )
  return id
}

async function advanceAfterReturn(fixture: Fixture, at: string) {
  const text = await fixture.attach(at)
  await Bun.sleep(2)
  expect(await fixture.next('continue', `attached-text:${text}`)).toMatchObject({
    stepSlug: 'optional',
  })
  expect(currentStepActivatedAt(await fixture.read(), 'flow') > at).toBe(true)
}

async function timedRunAndGateProof(fixture: Fixture, d: Database) {
  const old = (await fixture.read()).created_at
  const oldRun = recordedRun(fixture, d, old)
  const oldGate = recordedGate(d, oldRun, old)
  await reachPullRequest(fixture)
  const { at } = await fixture.back('first')
  const run = recordedRun(fixture, d, at)
  await advanceAfterReturn(fixture, at)
  await expect(gatherReturnedProof(fixture, d, { run: oldRun })).rejects.toThrow(
    `before the return at ${at}`,
  )
  await expect(gatherReturnedProof(fixture, d, { gate: oldGate })).rejects.toThrow(
    `before the return at ${at}`,
  )
  expect(
    gatherWorkflowRunChains(
      fixture.change.id,
      ['implement'],
      d,
      'binding',
      'optional',
      currentStepActivatedAt(await fixture.read(), 'flow'),
      at,
    ),
  ).toEqual([])
  const floor = {
    kind: 'command-exit',
    commandEvidence: 'gate',
    deferrable: false,
    expectedExitCode: 0,
    expectedStatus: 'done',
    requirePullRequest: false,
    operatorRuling: false,
  } as const
  expect((await gatherReturnedProof(fixture, d, {}, {}, [floor])).passingGateForTree).toBeNull()
  const gate = recordedGate(d, oldRun, at)
  expect((await gatherReturnedProof(fixture, d, {}, {}, [floor])).passingGateForTree).toEqual(
    d
      .query<{ number: number }, [string]>('SELECT number FROM gate_execution WHERE record_id=?')
      .get(gate),
  )
  await expect(gatherReturnedProof(fixture, d, { run, gate })).resolves.toMatchObject({
    run: { id: run, terminal: true },
    gate: { recordId: gate, finished: true },
  })
  expect(
    gatherWorkflowRunChains(
      fixture.change.id,
      ['implement'],
      d,
      'declared-job',
      undefined,
      undefined,
      at,
    ),
  ).toEqual([expect.objectContaining({ job: 'implement', terminal: true })])
}

function timedArtifact(d: Database, kind: 'exec' | 'probe' | 'review-read', at: string) {
  const id = newRecordId()
  if (kind === 'review-read') {
    d.run(
      `INSERT INTO review_read (record_id,project,project_record_id,branch,tip,patch_id,path_set,tier,note,recorded_at)
       VALUES (?,'fixture',?,'return-branch','tip','patch','[]',0,'read the change',?)`,
      [id, fixtureProjectRecordId(d), at],
    )
  } else {
    d.run(
      `INSERT INTO probe (record_id,command,cwd,head_commit,exit_code,output_tail,created_at,kind)
       VALUES (?,'bun test','/fixture/work','tip',0,'pass',?,?)`,
      [id, at, kind],
    )
  }
  return `${kind}:${id}`
}

async function timedCommandAndReadProof(fixture: Fixture, d: Database) {
  const old = (await fixture.read()).created_at
  await reachPullRequest(fixture)
  const { at } = await fixture.back('first')
  const kinds = ['exec', 'probe', 'review-read'] as const
  const fresh = kinds.map((kind) => timedArtifact(d, kind, at))
  await advanceAfterReturn(fixture, at)
  for (const [i, kind] of kinds.entries()) {
    await expect(
      gatherReturnedProof(fixture, d, { artifacts: [timedArtifact(d, kind, old)] }),
    ).rejects.toThrow(`before the return at ${at}`)
    await expect(
      gatherReturnedProof(fixture, d, { artifacts: [fresh[i]!] }),
    ).resolves.toMatchObject({ artifacts: [{ artifact: { exists: true } }] })
  }
}

async function timedRulingProof(fixture: Fixture, d: Database) {
  const previous = await fixture.ask()
  await fixture.rule()
  await reachPullRequest(fixture)
  const { at } = await fixture.back('first')
  await expect(
    gatherReturnedProof(fixture, d, { ruling: previous.questionId }),
  ).resolves.toMatchObject({
    ruling: {
      answered: false,
      returnRefusal: expect.stringContaining(`before the return at ${at}`),
    },
  })
  const fresh = await fixture.ask()
  await fixture.rule()
  await expect(
    gatherReturnedProof(fixture, d, { ruling: fresh.questionId }),
  ).resolves.toMatchObject({
    ruling: { answered: true, boundToStep: true },
  })
}

function timedTriage(d: Database, run: string, at: string) {
  const id = newRecordId()
  d.run(
    `INSERT INTO review (record_id,number,recorded_at,completed_at,project_record_id,patch_id,path_set,tier)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM review),?2,?2,?3,'patch','[]',1)`,
    [id, at, fixtureProjectRecordId(d)],
  )
  d.run(
    `INSERT INTO review_lens
       (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify,
        reproduced,coverage,limits,overlap)
     VALUES (?, ?, ?, 'correctness','fixture','[]','[]','[]','[]','all','adequate','named','unique')`,
    [newRecordId(), id, run],
  )
  return id
}

async function timedReviewAndNoteProof(fixture: Fixture, d: Database) {
  const old = (await fixture.read()).created_at
  const run = recordedRun(fixture, d, old)
  const review = timedTriage(d, run, old)
  await reachPullRequest(fixture)
  const { at: fresh } = await fixture.back('first')
  const freshReview = timedTriage(d, recordedRun(fixture, d, fresh), fresh)
  await advanceAfterReturn(fixture, fresh)
  await expect(gatherReturnedProof(fixture, d, { review })).rejects.toThrow(
    `before the return at ${fresh}`,
  )
  await expect(gatherReturnedProof(fixture, d, { review: freshReview })).resolves.toMatchObject({
    review: { allFindingsDisposed: true, allLensesGraded: true },
  })
  const recordId = newRecordId()
  const note = (writtenAt: string) =>
    gatherReturnedProof(
      fixture,
      d,
      { artifacts: [`note:${recordId}`] },
      {
        readNote: async () => ({
          recordId,
          label: 'fixture#1',
          promotedTask: fixture.context.workflowKey,
          staleAt: null,
          writtenAt,
        }),
      },
      [
        {
          kind: 'task-open-with-notes',
          deferrable: false,
          expectedExitCode: 0,
          expectedStatus: 'open',
          requirePullRequest: false,
          operatorRuling: false,
        },
      ],
    )
  await expect(note(old)).rejects.toThrow(`before the return at ${fresh}`)
  await expect(note(fresh)).resolves.toMatchObject({ notes: [{ recordId, writtenAt: fresh }] })
}

function remainingBackCases(env: Environment) {
  backCase(
    env,
    'DEV-314410',
    'flow back requires fresh explicit triage and promoted note proof',
    timedReviewAndNoteProof,
  )
  backCase(
    env,
    'DEV-314405',
    'flow back requires fresh run and gate proof independently',
    timedRunAndGateProof,
  )
  backCase(
    env,
    'DEV-314406',
    'flow back requires fresh commands and review reads',
    timedCommandAndReadProof,
  )
  backCase(env, 'DEV-314407', 'flow back requires a fresh answer to a ruling', timedRulingProof)
  backCase(
    env,
    'DEV-314408',
    'flow back refuses an abandoned flow without writes',
    async (fixture) => {
      await reachPullRequest(fixture)
      await fixture.abandon()
      const before = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('abandoned')
      expect(await fixture.snapshot()).toEqual(before)
    },
  )
  backCase(
    env,
    'DEV-314409',
    'flow back refuses an open question on a running step without writes',
    async (fixture) => {
      await reachPullRequest(fixture)
      const restore = env.fault('lifecycle_stage_attempt', 'UPDATE')
      try {
        await expect(fixture.ask()).rejects.toThrow()
      } finally {
        restore()
      }
      expect((await fixture.read()).state).toBe('running')
      const before = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('workflow rule')
      expect(await fixture.snapshot()).toEqual(before)
    },
  )
}

export function flowBackContract(env: Environment) {
  remainingBackCases(env)
  backCase(env, 'DEV-315301', 'a flow lands twice on one number', landsTwice)
  backCase(
    env,
    'DEV-315303',
    'flow back names landed residue and its cleanup command',
    roundResidue,
  )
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
      const reopened = await fixture.snapshot()
      await expect(fixture.back('first')).rejects.toThrow('already at that step')
      expect(await fixture.snapshot()).toEqual(reopened)
      await expect(fixture.next('continue', `attached-text:${old}`)).rejects.toThrow(
        'before step activation',
      )
      const fresh = await fixture.attach(event.at)
      const advanced = await fixture.next('continue', `attached-text:${fresh}`)
      expect(advanced.stepSlug).toBe('optional')
      expect(advanced.text).toContain('first=skip (done before the return)')
      expect(advanced.text).toContain('optional=skipped before the return')
      expect(advanced.text).toContain('returned from last to first: The plan changed')
      expect((await fixture.read()).position.change.currentStage).toBe('implement')
      expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
      await fixture.back('optional', 'Recheck implementation')
      expect((await fixture.read()).position.change.currentStage).toBe('implement')
      expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
      expect(await fixture.next()).toMatchObject({ stepSlug: 'merge' })
      expect((await fixture.read()).position.change.currentStage).toBe('land')
      expect(await fixture.next()).toMatchObject({ stepSlug: 'update' })
      expect((await fixture.read()).position.change.currentStage).toBe('update')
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
    refusedReturns,
  )
}

async function refusedReturns(fixture: Fixture, d: Database) {
  await reachPullRequest(fixture)
  const before = await fixture.snapshot()
  const row = await fixture.read()
  await expect(
    returnWorkflowFlow(row, 'first', 'Changed plan', { session: 'another-session' }, d),
  ).rejects.toThrow('held by session')
  const { position: _position, definition: _definition, ...legacy } = row
  await expect(
    returnWorkflowFlow(legacy, 'first', 'Changed plan', fixture.context, d),
  ).rejects.toThrow('old cursor')
  await expect(returnWorkflowFlow(row, 'first', undefined, fixture.context, d)).rejects.toThrow(
    'nonblank reason',
  )
  await expect(fixture.back('first', '  ')).rejects.toThrow('nonblank reason')
  await expect(fixture.back('missing')).rejects.toThrow('outside the pinned plan')
  await expect(fixture.back('last')).rejects.toThrow('already at that step')
  await expect(fixture.back('merge')).rejects.toThrow('later than the active step')
  await expect(fixture.back('optional')).rejects.toThrow('was skipped')
  expect(await fixture.snapshot()).toEqual(before)
  await fixture.next()
  await fixture.next()
  const landed = await fixture.snapshot()
  await expect(fixture.back('optional')).rejects.toThrow('was skipped')
  await expect(fixture.back('missing')).rejects.toThrow('outside the pinned plan')
  expect(await fixture.snapshot()).toEqual(landed)
  await fixture.next()
  const finished = await fixture.snapshot()
  await expect(fixture.back('first')).rejects.toThrow('workflow compose')
  expect(await fixture.snapshot()).toEqual(finished)
}

async function landsTwice(fixture: Fixture, d: Database) {
  const planned = await fixture.attach((await fixture.read()).created_at)
  await fixture.next('continue', `attached-text:${planned}`)
  await fixture.next()
  await fixture.next()
  await fixture.next()
  const prior = await fixture.read()
  const review = timedTriage(d, recordedRun(fixture, d, prior.created_at), prior.created_at)
  const setTemplate = (branch?: string) =>
    d.run('UPDATE project SET settings=? WHERE name=?', [
      JSON.stringify({
        docs: { protocol: 'orch-docs' },
        ...(branch ? { worktree: { branch } } : {}),
      }),
      project,
    ])
  setTemplate('{key}')
  await expect(fixture.back('optional')).rejects.toThrow('project set fixture --settings')
  setTemplate()
  const returned = await returnAndServeWorkflowFlow(
    prior,
    'optional',
    'Finish a second acceptance criterion',
    fixture.context,
    d,
  )
  expect(returned.value.to.slug).toBe('optional')
  expect(returned.value.step.facts).toMatchObject({
    workflowText: [{ stepSlug: 'first', body: 'A plan.' }],
  })
  expect(returned.text).toContain(
    `tree create --name <text>${workflowCursorNumberOption(prior.id)}`,
  )
  const first = await fixture.record.getLifecycleChange(fixture.change.id, destination)
  expect(first.outcome).toBe('done')

  const { items } = await fixture.record.listLifecycleFlows({ session }, destination)
  const rounds = items.filter(({ change }) => change.number === first.number)
  expect(rounds).toHaveLength(1)
  const second = rounds[0]!.change
  expect(second.id).not.toBe(first.id)
  expect(second.attempt).toBeGreaterThan(first.attempt)
  expect(
    (await fixture.record.listLifecycleStepTexts({ changeId: second.id }, destination)).items,
  ).toContainEqual(expect.objectContaining({ id: planned, body: 'A plan.' }))
  const attempts = await fixture.record.listLifecycleAttempts({ changeId: second.id }, destination)
  expect(attempts.items.map(({ stage }) => stage)).toEqual(['implement'])
  await expect(
    gatherReturnedProof({ ...fixture, read: () => fixture.read(second.id) }, d, { review }),
  ).rejects.toThrow('before the return')

  const active = attempts.items[0]!
  await expect(
    fixture.record.moveLifecycleFlow(
      second.id,
      {
        session,
        epoch: second.epoch,
        expect: { attemptId: active.id, updatedAt: active.updatedAt },
        close: { attemptId: active.id, status: 'failed', outputs: [], endedAt: active.updatedAt },
        open: { step: 'optional', stage: 'implement', idempotencyKey: 'round-with-old-landing' },
        round: { id: newRecordId() },
      },
      destination,
    ),
  ).rejects.toThrow('no completed landing')

  expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
  expect(await fixture.next()).toMatchObject({ stepSlug: 'merge' })
  expect(await fixture.next()).toMatchObject({ stepSlug: 'update' })
  expect(await fixture.next()).toMatchObject({ finished: true, cursorNumber: first.number! })
  expect(await fixture.record.getLifecycleChange(second.id, destination)).toMatchObject({
    outcome: 'done',
  })
}

async function roundResidue(fixture: Fixture, d: Database) {
  await reachPullRequest(fixture)
  await fixture.next()
  await fixture.next()
  const row = await fixture.read()
  const run = recordedRun(fixture, d, row.created_at)
  d.run("UPDATE run SET status='running' WHERE record_id=?", [run])
  await expect(fixture.back('first')).rejects.toThrow(/live run.*tree ship-cleanup/)
  d.run("UPDATE run SET status='ok' WHERE record_id=?", [run])

  await fixture.record.writeLifecycleResourceIntent(
    row.record_id,
    {
      session,
      epoch: row.position.change.epoch,
      machine: 'fixture-machine',
      kind: 'tree',
      path: '/fixture/landed-worktree',
      branch: 'fixture-landed',
      desired: 'present',
      observed: 'present',
    },
    destination,
  )
  const before = await fixture.snapshot()
  await expect(fixture.back('first')).rejects.toThrow(
    /landed-worktree.*tree ship-cleanup fixture-landed/,
  )
  expect(await fixture.snapshot()).toEqual(before)
}
