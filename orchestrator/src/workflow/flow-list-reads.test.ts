import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { useHostedRecordFixture } from '../../test/fixtures/hosted-record-authority.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { installTaskListReaders } from '../../test/fixtures/task-reader.ts'
import {
  addOpenCursorWorktree,
  catalogueVersionRecordId,
  workflowVersionRecordId,
} from '../../test/fixtures/workflow.ts'
import { boardClaimReleaseTask } from '../board/board-operations.ts'
import { openKeyedCursorFacts } from '../monitor/monitor-cursor-claims.ts'
import { projectByName } from '../project/project-read.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { releaseSessionCursors } from '../session/session-close-out-cursors.ts'
import { factsForSession, sessionReport } from '../session-report/session-report-adapter.ts'
import {
  localOpenFlowExists,
  openSessionFlowsInMemberSpaces,
  openShipTaskFlowsForBranch,
} from './current-flow.ts'
import { flowListReads } from './flow-list-reads.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { resolveTaskFlowReadStore } from './task-flow-store-record.ts'
import { closeFinishedChanges } from './workflow-change-close.ts'
import { listWorkflowCursors } from './workflow-cursor-list.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import { clearOpenCursorWorktreesAtPath, openCursorWorktrees } from './workflow-cursor-worktrees.ts'
import { renewSessionBoundCursorLeases } from './workflow-lease-renewal.ts'

const project = 'fixture'
const session = 'open-flow-owner'
const target = { destinationSpaceId: '' }
const owner = { session, machine: 'flow-machine' }

async function fixtureFlow(d: ReturnType<typeof database>, keyed: boolean, taskKey = 'DEV-3135') {
  const client = localLifecycleClient(d)
  const projectId = projectByName(project, d)!.recordId
  const opened = await client.openLifecycleFlow({ ...owner, projectId }, target)
  const fence = { session, epoch: opened.epoch }
  if (keyed)
    await client.assignLifecycleFlow({ ...fence, id: opened.id, taskKey, kind: 'fix' }, target)
  const workflow = keyed ? 'ship-task' : 'explore'
  return client.moveLifecycleFlow(
    opened.id,
    {
      ...fence,
      pin: {
        workflowVersionId: workflowVersionRecordId(d, workflow),
        catalogueVersionId: catalogueVersionRecordId(d),
        arguments: { branch: 'dev-proof', worktree: '/trees/argument' },
        stepPlan: null,
      },
      open: { stage: 'explore', step: 'start', idempotencyKey: 'start' },
    },
    target,
  )
}

test('a flow holds both worktree paths and clearing a removed path leaves the flow intact', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, false)
  await localLifecycleClient(d).writeLifecycleResourceIntent(
    change.id,
    {
      ...owner,
      epoch: change.epoch,
      kind: 'tree',
      path: '/trees/resource',
      desired: 'present',
      observed: 'present',
    },
    target,
  )
  expect((await openCursorWorktrees(d)).map(({ worktree }) => worktree)).toEqual([
    '/trees/argument',
    '/trees/resource',
  ])
  await expect(clearOpenCursorWorktreesAtPath(['/trees/resource'], d)).rejects.toThrow(
    `flow ${change.number}`,
  )
  expect(await openCursorWorktrees(d)).toHaveLength(2)
  expect(await taskFlowReadStore(d).keylessSessionCursors(project)).toEqual([])
})

test('session close-out keeps an open taskless flow', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, false)
  const report = { mechanical: [], parked: [], process: [], errors: [] }
  const cursors = await openSessionFlowsInMemberSpaces(d, session)
  await releaseSessionCursors({ session, cursors, database: d, report, dryRun: false })
  expect(report.process).toMatchObject([{ item: `flow ${change.number}`, evidence: change.id }])
  expect(report.mechanical).toEqual([])
  expect(await openSessionFlowsInMemberSpaces(d, session)).toHaveLength(1)
})

test('a session renews its flow lease and the flow owns the task claim and branch', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, true)
  const soon = new Date(Date.now() + 60_000).toISOString()
  d.query('UPDATE lifecycle_change SET lease_until=? WHERE id=?').run(soon, change.id)
  await renewSessionBoundCursorLeases({ project, session, database: d })
  const renewed = await localLifecycleClient(d).getLifecycleChange(change.id, target)
  expect(renewed.leaseUntil! > soon).toBeTrue()
  expect(localOpenFlowExists(d, project, 'DEV-3135', session)).toBeTrue()
  expect(localOpenFlowExists(d, project, 'DEV-3135', 'other-owner')).toBeFalse()
  await expect(boardClaimReleaseTask('DEV-3135', project, { database: d })).rejects.toThrow(
    `held by open workflow cursor ${change.number}`,
  )
  expect(await openShipTaskFlowsForBranch(d, session, project, 'dev-proof')).toMatchObject([
    { id: change.number, listed_flow: { id: change.id } },
  ])
  expect(await openShipTaskFlowsForBranch(d, session, project, 'other-branch')).toEqual([])
  expect(await taskFlowReadStore(d).cursorLifecycleForSession(session)).toMatchObject([
    { record_id: change.id },
  ])
})

test('a hosted flow renders without its local version and an unreadable list fails closed', async () => {
  const d = database()
  await fixtureFlow(d, false)
  const { items } = await localLifecycleClient(d).listLifecycleFlows({ session }, target)
  const [local] = items
  const flow = { ...local!, change: { ...local!.change, workflowVersionId: newRecordId() } }
  const memory = createMemoryRecordApiClient({ taskFlowStages: [] })
  const destination = 'fixture-space-id'
  let flowReads = 0
  let stageReads = 0
  let readable = true
  const client: RecordApiClient = {
    ...memory,
    whoami: async () => ({
      user: { id: 'fixture-user' },
      activeSpaceId: destination,
      personalSpaceId: destination,
      memberships: [
        {
          space_id: destination,
          name: 'Fixture',
          slug: 'fixture-space',
          role: 'owner',
          permission: 'write',
        },
      ],
    }),
    async listTaskFlowStages(selector, scope) {
      stageReads++
      return memory.listTaskFlowStages!(selector, scope)
    },
    async listLifecycleFlows(query, scope) {
      flowReads++
      if (!readable) throw new Error('flow list is unavailable')
      expect(scope.destinationSpaceId).toBe(destination)
      return { items: !query.session || query.session === session ? [flow] : [], nextCursor: null }
    },
  }
  const restore = useHostedRecordFixture()
  installRecordApiClient(client)
  try {
    const rows = await listWorkflowCursors({ project, session }, d)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.line).toContain('this machine does not hold workflow version')
    expect(rows[0]?.next_slug).toBe('')
    expect([stageReads, flowReads]).toEqual([1, 1])
    readable = false
    await expect(openCursorWorktrees(d, client)).rejects.toThrow('flow list is unavailable')
  } finally {
    installRecordApiClient(null)
    restore()
  }
})

test('a session known only from its flow appears in session history and monitor facts', async () => {
  const d = database()
  const { change, attempt } = await fixtureFlow(d, true)
  d.query("UPDATE lifecycle_change SET kind='epic' WHERE id=?").run(change.id)
  const until = '2099-01-01T00:00:00.000Z'
  const report = await sessionReport({ sessions: [], all: true, until }, { database: d })
  expect(report.sessions.map(({ sessionId }) => sessionId)).toContain(session)
  const facts = await factsForSession(d, session, until)
  expect(facts.cursors).toMatchObject([{ id: change.id, number: change.number, openToday: true }])
  const stages = await taskFlowReadStore(d).listOpenStages({ project })
  expect(openKeyedCursorFacts(project, stages)).toMatchObject([{ id: change.number, isEpic: true }])
  await localLifecycleClient(d).moveLifecycleFlow(
    change.id,
    {
      session,
      epoch: change.epoch,
      close: {
        attemptId: attempt!.id,
        status: 'done',
        outputs: [],
        endedAt: new Date().toISOString(),
      },
    },
    target,
  )
  expect((await factsForSession(d, session, until)).cursors).toMatchObject([
    { id: change.id, openToday: false },
  ])
})

test('the change close pass keeps an open flow even when its task is done', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, true)
  const restore = installTaskListReaders({
    list: async () => [],
    listLocal: async () => [
      {
        record_id: newRecordId(),
        key: 'DEV-3135',
        project,
        status: 'done',
        status_category: 'done',
        title: null,
        body: null,
        source: 'fixture',
        parent_key: null,
        first_seen: null,
        last_seen: null,
        opened_at: null,
      },
    ],
  })
  try {
    const lines: string[] = []
    expect(
      await closeFinishedChanges({
        database: d,
        project,
        changeId: change.id,
        session,
        dryRun: true,
        print: (line) => lines.push(line),
      }),
    ).toEqual({ done: 0, abandoned: 0, keep: 1, failed: 0 })
    expect(lines[0]).toContain(`open cursor ${project}:${change.number}`)
  } finally {
    restore()
  }
})

test('merged reads interleave flows with cursors in the order of each read', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, true)
  const before = addOpenCursorWorktree(d, { project, worktree: '/trees/before' })
  const after = addOpenCursorWorktree(d, { project, worktree: '/trees/after' })
  d.query(`UPDATE workflow_cursor SET number=?, session_id=?, workflow_key='DEV-3135',
    args=json_set(args,'$.branch','dev-proof'), created_at=?, updated_at=? WHERE number=?`).run(
    100,
    session,
    '2099-01-01',
    '2099-01-01',
    after,
  )
  d.query(`UPDATE workflow_cursor SET number=?, session_id=?, workflow_key='DEV-3135',
    args=json_set(args,'$.branch','dev-proof'), created_at=?, updated_at=? WHERE number=?`).run(
    1,
    session,
    '2000-01-01',
    '2000-01-01',
    before,
  )
  // The stores use one number sequence. Place this flow between the seeded cursors.
  d.query('UPDATE lifecycle_change SET number=50 WHERE id=?').run(change.id)
  const expected = [1, 50, 100]
  const store = taskFlowReadStore(d)
  expect((await store.listStages({ states: ['running'] })).map(({ id }) => id)).toEqual(expected)
  expect((await store.listOpenStages({})).map(({ id }) => id)).toEqual(expected)
  expect((await store.openStageWorktrees()).map(({ number }) => number)).toEqual(expected)
  expect(
    (await store.closeOutShipTaskStage(session, project, 'dev-proof')).map(({ id }) => id),
  ).toEqual(expected)
  expect((await store.keyedStageHistory({ since: '2099-01-01' })).map(({ id }) => id)).toEqual(
    expected,
  )
  expect((await openSessionFlowsInMemberSpaces(d, session)).map(({ number }) => number)).toEqual(
    expected,
  )
})

test('keyed history requests only open or recently updated flows and joins them by id', async () => {
  const d = database()
  const old = '2000-01-01T00:00:00.000Z'
  const since = '2020-01-01T00:00:00.000Z'
  const oldOpen = (await fixtureFlow(d, true)).change
  const oldClosed = (await fixtureFlow(d, true, 'DEV-3136')).change
  const recentOpen = (await fixtureFlow(d, true, 'DEV-3137')).change
  d.query('UPDATE lifecycle_change SET updated_at=? WHERE id IN (?,?)').run(
    old,
    oldOpen.id,
    oldClosed.id,
  )
  d.query("UPDATE lifecycle_change SET outcome='done' WHERE id=?").run(oldClosed.id)
  d.query('UPDATE lifecycle_stage_attempt SET updated_at=? WHERE change_id IN (?,?)').run(
    old,
    oldOpen.id,
    oldClosed.id,
  )
  const lists = resolveTaskFlowReadStore(d)
  const requests: object[] = []
  const returned: string[] = []
  const listFlows = lists.listFlows.bind(lists)
  const store = flowListReads(
    Object.assign(lists, {
      async listFlows(input: Parameters<typeof listFlows>[0]) {
        requests.push(input)
        const rows = await listFlows(input)
        returned.push(...rows.map(({ id }) => id))
        return rows
      },
    }),
  )
  const history = await store.keyedStageHistory({ since })
  expect(requests).toEqual([{ open: true }, { updatedSince: since }])
  expect(returned).not.toContain(oldClosed.id)
  expect(returned.filter((id) => id === recentOpen.id)).toHaveLength(2)
  expect(history.map(({ record_id }) => record_id)).toEqual([oldOpen.id, recentOpen.id])
})
