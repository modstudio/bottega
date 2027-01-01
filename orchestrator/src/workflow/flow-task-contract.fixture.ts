import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  LIFECYCLE_FLOW_KINDS,
  type LifecycleChangeRecord,
  type LifecycleFlowAssign,
} from '../../../shared/lifecycle-contract.ts'
import { machineId } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import {
  clearSessionPrompt,
  markSessionPrompt,
  sessionPromptMarkerPath,
} from '../session/session-prompt-marker.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import { assignFlowTask } from './flow-task.ts'
import { flowWorkContract } from './flow-work-contract.fixture.ts'
import { hostedStage } from './task-flow-store-record.fixture.ts'
import { returnWorkflowFlow } from './workflow-back.ts'
import { composeNumberedFlow } from './workflow-compose-flow.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { renderWorkflowStep } from './workflow-render.ts'
import { composeWorkflow } from './workflows.ts'

type Fixture = {
  database: Database
  record: RecordLifecycleClient
  projectId: string
  pin: { workflowVersionId: string; catalogueVersionId: string }
  expire(id: string): void
  open(owner: string): Promise<LifecycleChangeRecord>
  hosted: boolean
  setHostedCursor(cursor: ReturnType<typeof hostedStage>): void
}
type WithFixture = (use: (fixture: Fixture) => Promise<void>) => Promise<void>
const destination = { destinationSpaceId: '' }

function command(project: string, database: Database, taskId = newRecordId()) {
  const session = newRecordId()
  return {
    project,
    database,
    session,
    key: `DEV-${session}`,
    kind: 'fix' as const,
    lookup: async (_project: string, key: string) => ({
      record_id: taskId,
      key,
      project,
      status_category: 'open',
    }),
  }
}

function changeReader(record: RecordLifecycleClient, id: string) {
  return () => record.getLifecycleChange(id, destination)
}

function seedCursor(fixture: Fixture, project: string, taskId: string | null, key: string) {
  const { database, projectId, pin } = fixture
  const cursor = hostedStage({
    number: 998,
    stageId: newRecordId(),
    flowId: newRecordId(),
    projectId,
    projectName: project,
    ...(taskId ? { taskId } : { taskless: true }),
  })
  const { stage, flow } = cursor
  stage.workflowKey = key
  flow.taskKey = key || null
  if (fixture.hosted) {
    fixture.setHostedCursor(cursor)
    return stage.number
  }
  database.run(
    `INSERT INTO task_flow
      (record_id,task_record_id,project_record_id,state,created_at,updated_at,revision)
      VALUES (?,?,?,'open',?,?,1)`,
    [flow.id, taskId, projectId, flow.createdAt, flow.updatedAt],
  )
  database.run(
    `INSERT INTO workflow_cursor
      (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,
       task_record_id,task_flow_record_id,instance_id,session_id,workflow_version_record_id,
       catalogue_version_record_id,args,ordinal,step_slug,state,closed,total_steps,
       created_at,updated_at,enforcement,revision)
      VALUES (?,?,?,?,?,'default',?,?,?,'',?,?,?,'{}',0,'plan','running','[]',2,?,?,'floors',1)`,
    [
      stage.id,
      stage.number,
      project,
      projectId,
      stage.workflow,
      key,
      taskId,
      flow.id,
      stage.sessionId ?? null,
      pin.workflowVersionId,
      pin.catalogueVersionId,
      stage.createdAt,
      stage.updatedAt,
    ],
  )
  database.run('UPDATE task_flow SET open_stage_cursor_record_id=? WHERE record_id=?', [
    stage.id,
    flow.id,
  ])
  return stage.number
}

async function checkRefusal(
  fixture: Fixture,
  opened: LifecycleChangeRecord,
  input: Parameters<typeof assignFlowTask>[0],
  message: string,
) {
  const read = changeReader(fixture.record, opened.id)
  const before = await read()
  const claims = () => fixture.database.query('SELECT * FROM board_claim ORDER BY record_id').all()
  const claimsBefore = claims()
  await expect(assignFlowTask(input)).rejects.toThrow(message)
  expect(await read()).toEqual(before)
  expect(claims()).toEqual(claimsBefore)
}

function assignmentCases(project: string, withFixture: WithFixture) {
  test('assigns the held flow, keeps its identity and open step, and takes the claim', () =>
    withFixture(async ({ database, open, record }) => {
      const input = command(project, database)
      const opened = await open(input.session)
      const read = changeReader(record, opened.id)
      const before = await read()
      const attempts = () => record.listLifecycleAttempts({ changeId: opened.id }, destination)
      const {
        items: [attempt],
      } = await attempts()
      const fence = { session: input.session, epoch: opened.epoch }
      const tree = await record.writeLifecycleResourceIntent(
        opened.id,
        {
          ...fence,
          machine: 'fixture-machine',
          kind: 'tree',
          path: '/fixture/worktree',
          desired: 'present',
          observed: 'present',
        },
        destination,
      )
      await record.moveLifecycleFlow(
        opened.id,
        {
          ...fence,
          texts: {
            add: [
              {
                id: newRecordId(),
                target: attempt!.id,
                stepOrdinal: 0,
                stepSlug: 'first',
                body: 'Keep this note.',
                createdAt: new Date().toISOString(),
              },
            ],
          },
        },
        destination,
      )
      const texts = () => record.listLifecycleStepTexts({ changeId: opened.id }, destination)
      const prior = await attempts()
      const priorTexts = await texts()
      expect(priorTexts.items).toHaveLength(1)
      expect(await assignFlowTask(input)).toMatchObject({
        cursor: opened.number,
        key: input.key,
        alreadyAssigned: false,
        warning: null,
      })
      expect(await read()).toMatchObject({
        number: before.number,
        id: before.id,
        arguments: before.arguments,
        taskKey: input.key,
        kind: 'fix',
        currentStage: 'open',
      })
      expect(await attempts()).toEqual(prior)
      expect(await texts()).toEqual(priorTexts)
      expect(
        (await record.listLifecycleResources({ changeId: opened.id }, destination)).items,
      ).toEqual([tree])
      expect(database.query('SELECT subject_value,holder_session FROM board_claim').get()).toEqual({
        subject_value: input.key,
        holder_session: input.session,
      })
    }))

  test('preserves assignment on claim failure and retakes the claim through the same handle', () =>
    withFixture(async ({ database, open, record }) => {
      const input = command(project, database)
      const opened = await open(input.session)
      const commandInput = { ...input, cursor: opened.number! }
      database.exec(`CREATE TEMP TRIGGER refuse_claim BEFORE INSERT ON board_claim
                     BEGIN SELECT RAISE(ABORT, 'claim unavailable'); END`)
      const result = await assignFlowTask(commandInput)
      expect(result.warning).toContain(
        `workflow task ${input.key}${workflowCursorReference(opened.number!, project).cli}`,
      )
      const read = changeReader(record, opened.id)
      expect((await read()).taskKey).toBe(input.key)
      database.exec('DROP TRIGGER IF EXISTS refuse_claim')
      expect(await assignFlowTask(commandInput)).toMatchObject({
        alreadyAssigned: true,
        warning: null,
      })
      expect(database.query('SELECT subject_value FROM board_claim').get()).toEqual({
        subject_value: input.key,
      })
    }))
}

function leaseCase(project: string, withFixture: WithFixture) {
  test('takes an expired lease and assigns under its new owner and epoch', () =>
    withFixture(async ({ database, open, record, expire }) => {
      machineId()
      const input = command(project, database)
      const opened = await open(input.session)
      expire(opened.id)
      const expired = await changeReader(record, opened.id)()
      await expect(
        assignFlowTask({ ...input, session: 'new-holder', cursor: opened.number! }),
      ).resolves.toMatchObject({
        warning: null,
        notice: `Took over flow ${opened.number} from session ${input.session}, whose hold ended at ${expired.leaseUntil}.`,
      })
      expect(await changeReader(record, opened.id)()).toMatchObject({
        ownerSession: 'new-holder',
        taskKey: input.key,
        epoch: opened.epoch + 1,
      })
    }))
}

function selectionRefusals(project: string, withFixture: WithFixture) {
  test('refuses missing, foreign and ambiguous flows without a write', () =>
    withFixture(async (fixture) => {
      const input = command(project, fixture.database)
      const opened = await fixture.open(input.session)
      await checkRefusal(fixture, opened, { ...input, session: null }, 'needs a session')
      await checkRefusal(fixture, opened, { ...input, session: 'different' }, 'holds no open flow')
      await checkRefusal(fixture, opened, { ...input, cursor: 99999 }, 'no open flow 99999')
      await checkRefusal(
        fixture,
        opened,
        { ...input, session: 'different', cursor: opened.number! },
        `held by session ${input.session} until ${opened.leaseUntil}`,
      )
      const other = await fixture.open(input.session)
      const message = `${opened.number}, ${other.number}`
      await checkRefusal(fixture, opened, input, message)
    }))

  test('refuses to bind a different task or use a legacy cursor handle', () =>
    withFixture(async (fixture) => {
      const input = command(project, fixture.database)
      const opened = await fixture.open(input.session)
      await assignFlowTask(input)
      await checkRefusal(
        fixture,
        opened,
        { ...input, key: 'DEV-OTHER', cursor: opened.number! },
        `already has task ${input.key}`,
      )
      const cursor = seedCursor(fixture, project, null, '')
      await checkRefusal(fixture, opened, { ...input, cursor }, 'workflow compose flow')
    }))
}

function taskRefusals(project: string, withFixture: WithFixture) {
  test('refuses unknown, done and dropped tasks without a write', () =>
    withFixture(async (fixture) => {
      const input = command(project, fixture.database)
      const opened = await fixture.open(input.session)
      await checkRefusal(fixture, opened, { ...input, lookup: async () => null }, 'no task')
      for (const [category, status] of [
        ['done', 'Completed'],
        ['dropped', 'Cancelled'],
      ]) {
        const lookup = async () => ({
          ...(await input.lookup(project, input.key)),
          status_category: category,
          status,
        })
        await checkRefusal(fixture, opened, { ...input, lookup }, status!)
      }
    }))

  test('refuses a task with an open pinned flow, an unpinned flow or a legacy cursor', () =>
    withFixture(async (fixture) => {
      const taskId = newRecordId()
      const input = command(project, fixture.database, taskId)
      const opened = await fixture.open(input.session)
      const foreign = command(project, fixture.database)
      const other = await fixture.open(foreign.session)
      await assignFlowTask(foreign)
      await checkRefusal(
        fixture,
        opened,
        { ...input, key: foreign.key },
        `open flow ${other.number}`,
      )
      const { record, projectId } = fixture
      const unpinned = await record.openLifecycleFlow(
        { projectId, session: foreign.session, machine: 'fixture-machine' },
        destination,
      )
      const key = `${input.key}-unpinned`
      await record.assignLifecycleFlow(
        {
          id: unpinned.id,
          epoch: unpinned.epoch,
          session: foreign.session,
          taskKey: key,
          kind: 'feature',
        },
        destination,
      )
      await checkRefusal(
        fixture,
        opened,
        { ...input, key },
        `already has flow ${unpinned.number} (session`,
      )
      const cursor = seedCursor(fixture, project, taskId, input.key)
      await checkRefusal(
        fixture,
        opened,
        input,
        `open cursor ${cursor} (workflow flow, session session-a)`,
      )
    }))
}

function keyCases(project: string, withFixture: WithFixture) {
  test('stores the key the task has when it is typed in another case', () =>
    withFixture(async ({ database, open, record }) => {
      const input = command(project, database)
      const typed = {
        ...input,
        key: input.key.toLowerCase(),
        lookup: () => input.lookup(project, input.key),
      }
      const opened = await open(input.session)
      expect(await assignFlowTask(typed)).toMatchObject({ key: input.key, alreadyAssigned: false })
      expect((await changeReader(record, opened.id)()).taskKey).toBe(input.key)
      expect(await assignFlowTask({ ...typed, cursor: opened.number! })).toMatchObject({
        alreadyAssigned: true,
      })
      expect(database.query('SELECT subject_value FROM board_claim').get()).toEqual({
        subject_value: input.key,
      })
    }))

  test('refuses a task whose open cursor carries its id under an earlier key', () =>
    withFixture(async (fixture) => {
      const taskId = newRecordId()
      const input = command(project, fixture.database, taskId)
      const opened = await fixture.open(input.session)
      const cursor = seedCursor(fixture, project, taskId, 'DEV-EARLIER')
      await checkRefusal(fixture, opened, input, `open cursor ${cursor} (workflow flow`)
    }))

  test('refuses a task whose open cursor carries its key but no task id', () =>
    withFixture(async (fixture) => {
      const input = command(project, fixture.database)
      const opened = await fixture.open(input.session)
      const cursor = seedCursor(fixture, project, null, input.key)
      await checkRefusal(fixture, opened, input, `open cursor ${cursor} (workflow flow`)
    }))
}

export function flowTaskContract(project: string, withFixture: WithFixture) {
  kindAssignmentCases(project, withFixture)
  refusedAssignmentCases(project, withFixture)
  waitingAssignmentCase(project, withFixture)
  kindComposeCases(project, withFixture)
  conditionalEntryCases(project, withFixture)
  earlyEndingCase(project, withFixture)
  flowWorkContract(project, withFixture)
  keyCases(project, withFixture)
  assignmentCases(project, withFixture)
  leaseCase(project, withFixture)
  selectionRefusals(project, withFixture)
  taskRefusals(project, withFixture)
  test('two sessions racing to assign the same task get one winner, and the other is told its flow', () =>
    withFixture(async ({ database, open, record }) => {
      const first = command(project, database)
      const second = { ...first, session: newRecordId() }
      const opened = [await open(first.session), await open(second.session)]
      const commands = [first, second]
      const results = await Promise.allSettled(commands.map(assignFlowTask))
      const winner = results.findIndex(({ status }) => status === 'fulfilled')
      expect(winner).toBeGreaterThanOrEqual(0)
      // The loser is refused by the command's read or by the store, whichever comes first.
      await expect(
        Promise.reject((results[1 - winner] as PromiseRejectedResult).reason),
      ).rejects.toThrow(new RegExp(`has (open )?flow ${opened[winner]!.number}\\b`))
      expect((await changeReader(record, opened[winner]!.id)()).taskKey).toBe(first.key)
      expect((await changeReader(record, opened[1 - winner]!.id)()).taskKey).toBeNull()
    }))
}

const trialSlug = 'flow-commands'
const sharedSteps = ['frame', 'investigate', 'discuss']
type LifecycleFlowKind = LifecycleFlowAssign['kind']
const kindStart = (kind: LifecycleFlowKind) => `plan-${kind}`

function seedKindModes(
  fixture: Fixture,
  options: {
    noExplore?: boolean
    noOwnStep?: boolean
    noSharedSteps?: boolean
    exploreOff?: boolean
  } = {},
) {
  const modes = [
    ...(options.noExplore
      ? []
      : [
          {
            slug: 'explore',
            steps: options.exploreOff
              ? ['optional-explore']
              : options.noOwnStep
                ? [...sharedSteps, 'close']
                : ['frame', 'optional-explore', 'investigate', 'discuss', 'close'],
          },
        ]),
    ...LIFECYCLE_FLOW_KINDS.map((slug) => ({
      slug,
      steps: [
        ...(options.noSharedSteps ? [] : sharedSteps),
        ...(options.noOwnStep ? ['optional-plan'] : [kindStart(slug)]),
      ],
    })),
  ]
  const steps = [
    ...sharedSteps,
    'close',
    'optional-explore',
    'optional-plan',
    ...LIFECYCLE_FLOW_KINDS.map(kindStart),
  ].map((slug) => ({
    slug,
    title: slug,
    body: slug,
    floor: [],
    jobs: [],
    actions: [],
    autonomy: 'auto',
    needs: [],
    lifecycle: slug.startsWith('plan-') ? 'plan' : 'explore',
    ...(slug.startsWith('optional-') ? { projectDefault: 'off' } : {}),
  }))
  seedTrialDefinitions(fixture, modes, steps)
}

function seedTrialDefinitions(
  { database, pin, projectId }: Fixture,
  modes: { slug: string; steps: unknown[] }[],
  steps: unknown[],
  declaresKey = true,
) {
  database.run('UPDATE project SET settings=json_patch(settings, ?) WHERE record_id=?', [
    JSON.stringify({ docs: { protocol: 'orch-docs' } }),
    projectId,
  ])
  database.run('UPDATE workflow_version SET definition=? WHERE record_id=?', [
    JSON.stringify({
      title: 'Trial flow',
      description: 'Exercise trial flow transitions.',
      modes: modes.map((mode) => ({ ...mode, title: mode.slug })),
      arguments: declaresKey ? [{ name: 'key', description: 'Task key.' }] : [],
    }),
    pin.workflowVersionId,
  ])
  database.run('UPDATE step_catalogue_version SET definition=? WHERE record_id=?', [
    JSON.stringify({ steps }),
    pin.catalogueVersionId,
  ])
}

function trialStore(fixture: Fixture, project: string, taskRecordId: string | null = null) {
  return flowCursorStore(
    fixture.record,
    destination,
    { project, taskRecordId },
    (change) => listedPinnedDefinition(change, project, fixture.database)!,
  )
}

async function openExplore(
  fixture: Fixture,
  owner: string,
  until: string,
  stepPlan: Record<string, string> | null = { 'optional-explore': 'off' },
) {
  const { record, projectId, pin } = fixture
  const change = await record.openLifecycleFlow(
    { projectId, session: owner, machine: 'fixture-machine' },
    destination,
  )
  const fence = { session: owner, epoch: change.epoch }
  let position = await record.moveLifecycleFlow(
    change.id,
    {
      ...fence,
      pin: { ...pin, mode: 'explore', arguments: {}, stepPlan },
      open: { step: 'frame', stage: 'explore', idempotencyKey: 'frame' },
    },
    destination,
  )
  for (const [index, slug] of [...sharedSteps.slice(1), 'close'].entries()) {
    const prior = position.attempt!
    if (prior.step === until) break
    position = await record.moveLifecycleFlow(
      change.id,
      {
        ...fence,
        expect: { attemptId: prior.id, updatedAt: prior.updatedAt },
        close: {
          attemptId: prior.id,
          status: 'done',
          endedAt: prior.updatedAt,
          outputs: [{ n: index + 1, slug: prior.step, note: 'Explored.', at: prior.updatedAt }],
        },
        open: { step: slug, stage: 'explore', idempotencyKey: slug },
      },
      destination,
    )
  }
  return position
}

async function checkKindAssignment(
  fixture: Fixture,
  project: string,
  kind: LifecycleFlowKind,
  from: string,
) {
  seedKindModes(fixture)
  const taskId = newRecordId()
  const input = { ...command(project, fixture.database, taskId), kind }
  const before = await openExplore(fixture, input.session, from)
  markSessionPrompt(input.session)
  const result = await assignFlowTask(input)
    .then(async (assigned) => {
      expect(await Bun.file(sessionPromptMarkerPath(input.session)).exists()).toBeTrue()
      return assigned
    })
    .finally(() => clearSessionPrompt(input.session))
  expect(result).toMatchObject({
    cursor: before.change.number,
    key: input.key,
    step: kindStart(kind),
  })
  const store = trialStore(fixture, project, taskId)
  const after = (await store.read(before.change.id))!
  expect(after).toMatchObject({
    id: before.change.number,
    ordinal: 3,
    step_slug: kindStart(kind),
    position: {
      change: {
        workflowVersionId: fixture.pin.workflowVersionId,
        catalogueVersionId: fixture.pin.catalogueVersionId,
        stepPlan: { frame: 'on', investigate: 'on', discuss: 'on', [kindStart(kind)]: 'on' },
        taskKey: input.key,
        kind,
        mode: kind,
        currentStage: 'plan',
        arguments: { key: input.key },
      },
    },
  })
  const trail = JSON.parse(after.closed)
  expect(trail.map(({ slug }: { slug: string }) => slug)).toEqual(
    from === 'close' ? [...sharedSteps, 'close'] : sharedSteps,
  )
  expect(trail[0]).not.toHaveProperty('skipped')
  const skipped = { because: `task ${input.key} was given to the flow` }
  if (from === 'investigate') {
    expect(trail.slice(1)).toMatchObject([
      { n: 2, skipped },
      { n: 3, skipped },
    ])
    await expect(
      returnWorkflowFlow(after, 'investigate', 'Review the evidence', input, fixture.database),
    ).rejects.toThrow('was skipped')
    await returnWorkflowFlow(after, 'frame', 'Review the evidence', input, fixture.database)
    expect(await store.read(before.change.id)).toMatchObject({
      step_slug: 'frame',
      mode_slug: kind,
      workflow_key: input.key,
      position: { change: { currentStage: 'explore' } },
    })
  } else {
    expect(trail.slice(0, 3).every((step: { skipped?: unknown }) => !step.skipped)).toBe(true)
    expect(trail[3]).toMatchObject({ n: 4, skipped })
  }
}

function waitingAssignmentCase(project: string, withFixture: WithFixture) {
  test('a flow waiting for a ruling cannot move to its kind', () =>
    withFixture(async (fixture) => {
      seedKindModes(fixture)
      const input = command(project, fixture.database)
      const { change, attempt } = await openExplore(fixture, input.session, 'frame')
      const waiting = await fixture.record.moveLifecycleFlow(
        change.id,
        {
          session: input.session,
          epoch: change.epoch,
          wait: { attemptId: attempt!.id, name: 'ruling', payload: { question: '9' } },
        },
        destination,
      )
      await expect(assignFlowTask(input)).rejects.toThrow('waits for question 9')
      expect(await fixture.record.getLifecycleChange(change.id, destination)).toEqual(
        waiting.change,
      )
    }))
}

function refusedAssignmentCases(project: string, withFixture: WithFixture) {
  const refusals = [
    ['stale attempt', 'does not match the recorded flow'],
    ['different workflow version', 'does not match the recorded flow'],
    ['different catalogue version', 'does not match the recorded flow'],
    ['different mode', 'invalid lifecycle flow assignment body'],
  ] as const
  test.each(refusals)(
    'a refused assignment move rolls back the task and keeps the open attempt (%s)',
    (cause, error) =>
      withFixture(async (fixture) => {
        seedKindModes(fixture)
        const { database, record } = fixture
        const input = command(project, database)
        const { change, attempt } = await openExplore(fixture, input.session, 'frame')
        await expect(
          record.assignLifecycleFlow(
            {
              session: input.session,
              taskKey: input.key,
              kind: input.kind,
              id: change.id,
              epoch: change.epoch,
              move: {
                expect: {
                  attemptId: attempt!.id,
                  updatedAt:
                    cause === 'stale attempt' ? '2000-01-01T00:00:00.000Z' : attempt!.updatedAt,
                },
                pin: {
                  ...fixture.pin,
                  mode: cause === 'different mode' ? 'feature' : input.kind,
                  workflowVersionId:
                    cause === 'different workflow version'
                      ? newRecordId()
                      : fixture.pin.workflowVersionId,
                  catalogueVersionId:
                    cause === 'different catalogue version'
                      ? newRecordId()
                      : fixture.pin.catalogueVersionId,
                  arguments: { key: input.key },
                  stepPlan: null,
                },
                close: {
                  attemptId: attempt!.id,
                  status: 'done',
                  outputs: [],
                  endedAt: new Date().toISOString(),
                },
                open: { step: 'plan-fix', stage: 'plan', idempotencyKey: 'refused' },
              },
            },
            destination,
          ),
        ).rejects.toThrow(error)
        expect(await record.getLifecycleChange(change.id, destination)).toMatchObject({
          taskKey: null,
          kind: null,
          mode: 'explore',
          currentStage: 'explore',
        })
        expect(
          (await record.listLifecycleAttempts({ changeId: change.id }, destination)).items,
        ).toEqual([attempt!])
      }),
  )
}

function kindAssignmentCases(project: string, withFixture: WithFixture) {
  for (const kind of LIFECYCLE_FLOW_KINDS) {
    for (const from of ['investigate', 'close']) {
      test(`assigns ${kind} from explore's ${from} on the same number`, () =>
        withFixture((fixture) => checkKindAssignment(fixture, project, kind, from)))
    }
  }
  test('a normal move cannot change the mode of a pinned flow', () =>
    withFixture(async (fixture) => {
      seedKindModes(fixture)
      const { record } = fixture
      const session = newRecordId()
      const { change } = await openExplore(fixture, session, 'frame')
      const saved = await record.moveLifecycleFlow(
        change.id,
        {
          session,
          epoch: change.epoch,
          pin: { ...fixture.pin, mode: 'fix', arguments: { key: 'DEV-PIN-ONLY' }, stepPlan: null },
        },
        destination,
      )
      expect(saved.change).toMatchObject({ mode: 'explore', arguments: { key: 'DEV-PIN-ONLY' } })
    }))
}

function composeTrial(fixture: Fixture, project: string, session: string, key: string) {
  const { database, pin, record } = fixture
  const args = { key }
  const composition = composeWorkflow(trialSlug, project, 'feature', args, database, {
    versionRecordId: pin.workflowVersionId,
    catalogueVersionRecordId: pin.catalogueVersionId,
  })
  return composeNumberedFlow(
    composition,
    args,
    {
      session,
      taskRecordId: newRecordId(),
      lifecycleClient: record,
      lifecycleDestination: destination,
    },
    database,
    async () => {},
  )
}

function kindComposeCases(project: string, withFixture: WithFixture) {
  test('assignment and keyed compose enter a kind with no shared steps', () =>
    withFixture(async (fixture) => {
      seedKindModes(fixture, { noSharedSteps: true })
      const input = command(project, fixture.database)
      const before = await openExplore(fixture, input.session, 'frame')
      const result = await assignFlowTask(input)
      expect(result).toMatchObject({ cursor: before.change.number, step: 'plan-fix' })
      const after = (await trialStore(fixture, project, newRecordId()).read(before.change.id))!
      expect(after).toMatchObject({ mode_slug: 'fix', workflow_key: input.key, ordinal: 0 })
      expect(JSON.parse(after.closed)).toMatchObject([
        { slug: 'frame', skipped: { because: `task ${input.key} was given to the flow` } },
      ])

      const fresh = command(project, fixture.database)
      const { row } = await composeTrial(fixture, project, fresh.session, fresh.key)
      expect(row).toMatchObject({ mode_slug: 'feature', step_slug: 'plan-feature', ordinal: 0 })
      expect(JSON.parse(row.closed)).toEqual([])
    }))

  for (const noExplore of [false, true]) {
    test(
      noExplore
        ? 'keyed compose without explore keeps its first step'
        : 'keyed compose skips the shared steps',
      () =>
        withFixture(async (fixture) => {
          seedKindModes(fixture, { noExplore })
          const input = command(project, fixture.database)
          const { row } = await composeTrial(fixture, project, input.session, input.key)
          expect(row.step_slug).toBe(noExplore ? 'frame' : 'plan-feature')
          expect(JSON.parse(row.closed)).toMatchObject(
            noExplore
              ? []
              : sharedSteps.map((slug, index) => ({
                  n: index + 1,
                  slug,
                  skipped: { because: `task ${input.key} was given to the flow` },
                })),
          )
        }),
    )
  }
  test('assign and keyed compose refuse when the kind has no step of its own', () =>
    withFixture(async (fixture) => {
      seedKindModes(fixture, { noOwnStep: true })
      const input = { ...command(project, fixture.database), kind: 'feature' as const }
      const before = await openExplore(fixture, input.session, 'investigate', null)
      await expect(assignFlowTask(input)).rejects.toThrow(
        'no step of its own after the shared ones',
      )
      expect(await fixture.record.getLifecycleChange(before.change.id, destination)).toEqual(
        before.change,
      )
      const fresh = command(project, fixture.database)
      await expect(composeTrial(fixture, project, fresh.session, fresh.key)).rejects.toThrow(
        'no step of its own after the shared ones',
      )
      expect(
        (
          await fixture.record.listLifecycleChanges(
            {
              projectId: fixture.projectId,
              taskKey: fresh.key,
              open: true,
            },
            destination,
          )
        ).items,
      ).toEqual([])
    }))
}

const entryCondition = { step: 'frame', outcome: ['yes'] }

function seedConditionalEntry(fixture: Fixture, declaresKey: boolean) {
  seedTrialDefinitions(
    fixture,
    [
      { slug: 'explore', steps: ['frame', 'investigate'] },
      ...['fix', 'feature'].map((slug) => ({
        slug,
        steps: ['frame', { step: 'conditional', when: entryCondition }, 'plan'],
      })),
    ],
    ['frame', 'investigate', 'conditional', 'plan'].map((slug) => ({
      slug,
      title: slug,
      body: slug,
      floor: [],
      jobs: [],
      actions: [],
      autonomy: 'auto',
      needs: [],
      lifecycle: slug === 'frame' || slug === 'investigate' ? 'explore' : 'plan',
      ...(slug === 'frame' ? { outcomes: ['yes', 'no'] } : {}),
    })),
    declaresKey,
  )
}

function conditionalEntryCases(project: string, withFixture: WithFixture) {
  test('keyed compose starts when all explore steps are off', () =>
    withFixture(async (fixture) => {
      seedKindModes(fixture, { exploreOff: true, noSharedSteps: true })
      const { session, key } = command(project, fixture.database)
      const { row } = await composeTrial(fixture, project, session, key)
      expect(row).toMatchObject({ step_slug: 'plan-feature', ordinal: 0 })
      expect(JSON.parse(row.closed)).toEqual([])
    }))

  test.each([
    ['yes', 'conditional'],
    ['no', 'plan'],
  ])('assignment with a shared outcome of %s opens %s and stores the key', (outcome, step) =>
    withFixture(async (fixture) => {
      seedConditionalEntry(fixture, false)
      const input = command(project, fixture.database)
      const { change, attempt } = await openExplore(fixture, input.session, 'frame')
      await fixture.record.moveLifecycleFlow(
        change.id,
        {
          session: input.session,
          epoch: change.epoch,
          expect: { attemptId: attempt!.id, updatedAt: attempt!.updatedAt },
          close: {
            attemptId: attempt!.id,
            status: 'done',
            endedAt: attempt!.updatedAt,
            outputs: [{ n: 1, slug: 'frame', outcome, note: 'Explored.', at: attempt!.updatedAt }],
          },
          open: { step: 'investigate', stage: 'explore', idempotencyKey: 'investigate' },
        },
        destination,
      )
      expect(await assignFlowTask(input)).toMatchObject({ step })
      const row = (await trialStore(fixture, project).read(change.id))!
      expect(row.position.change.arguments).toEqual({ key: input.key })
      const trail = JSON.parse(row.closed)
      expect(trail.map(({ slug }: { slug: string }) => slug)).toEqual(
        outcome === 'yes' ? ['frame', 'investigate'] : ['frame', 'investigate', 'conditional'],
      )
      if (outcome === 'no') expect(trail[2].skipped).toEqual(entryCondition)
    }),
  )

  test('keyed compose skips the first own step when it has no matching outcome', () =>
    withFixture(async (fixture) => {
      seedConditionalEntry(fixture, true)
      const { session, key } = command(project, fixture.database)
      const { row } = await composeTrial(fixture, project, session, key)
      expect(row).toMatchObject({ step_slug: 'plan', ordinal: 2 })
      expect(JSON.parse(row.closed)).toMatchObject([
        { slug: 'frame', skipped: { because: `task ${key} was given to the flow` } },
        { slug: 'conditional', skipped: entryCondition },
      ])
    }))
}

function seedEarlyEnding(fixture: Fixture) {
  const steps = ['choose', 'regular', 'conditional', 'closing', 'after-close']
  seedTrialDefinitions(
    fixture,
    [
      {
        slug: 'default',
        steps: [
          { step: 'choose', endsAt: { close: 'closing' } },
          'regular',
          { step: 'conditional', when: { step: 'choose', outcome: ['close'] } },
          'closing',
          'after-close',
        ],
      },
    ],
    steps.map((slug) => ({
      slug,
      title: slug,
      body: slug,
      floor: [],
      jobs: [],
      actions: [],
      autonomy: 'auto',
      needs: [],
      ...(slug === 'choose' ? { outcomes: ['close', 'continue'] } : {}),
    })),
  )
}

function earlyEndingCase(project: string, withFixture: WithFixture) {
  test('an endsAt outcome skips regular and conditional steps and serves the closing step', () =>
    withFixture(async (fixture) => {
      const { database, record, projectId, pin } = fixture
      const input = command(project, database)
      seedEarlyEnding(fixture)
      const change = await record.openLifecycleFlow(
        { projectId, session: input.session, machine: 'fixture-machine' },
        destination,
      )
      const store = trialStore(fixture, project)
      await store.start(
        change,
        { ...pin, mode: 'default', arguments: {}, stepPlan: null },
        { slug: 'choose' },
      )
      const context = { session: input.session }
      const step = await getWorkflowStepWithCursor(
        trialSlug,
        project,
        'choose',
        {},
        'default',
        context,
        database,
        {},
        change.number!,
      )
      expect(step.next?.slug).toBe('regular')
      expect(renderWorkflowStep(step)).toContain('Outcome close goes to step closing.')
      const closed = await closeCursorResult(
        {
          project,
          workflow: trialSlug,
          mode: 'default',
          cursor: change.number!,
          context,
          args: {},
          action: 'next',
          note: 'The work is complete.',
          outcome: 'close',
        },
        database,
      )
      expect(closed).toMatchObject({ stepSlug: 'closing', cursorNumber: change.number })
      expect(closed.text).toContain('step 5 after-close')
      const row = await store.read(change.id)
      expect(isFlowCursor(row)).toBe(true)
      expect(JSON.parse(row!.closed)).toMatchObject([
        { slug: 'choose', outcome: 'close' },
        ...['regular', 'conditional'].map((slug) => ({
          slug,
          skipped: { because: 'step choose closed with outcome close' },
        })),
      ])
    }))
}
