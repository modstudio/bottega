import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { machineId } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { assignFlowTask } from './flow-task.ts'
import { hostedStage } from './task-flow-store-record.fixture.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'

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
