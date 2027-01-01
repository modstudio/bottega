import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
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
import { treeKeepNamers } from '../close/tree-keep.ts'
import {
  decideTreeKeep,
  heldTreeText,
  treeNamingReleaseReport,
} from '../close/tree-keep-decision.ts'
import { openKeyedCursorFacts } from '../monitor/monitor-cursor-claims.ts'
import { projectByName } from '../project/project-read.ts'
import { assertPullRequestTaskCursorAdmission } from '../pull-request/task-cursor-admission.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { releaseSessionCursors } from '../session/session-close-out-cursors.ts'
import { factsForSession, sessionReport } from '../session-report/session-report-adapter.ts'
import {
  flowClosedStepsAndArguments,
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
import { renewBoundCursorLease, renewSessionBoundCursorLeases } from './workflow-lease-renewal.ts'

const project = 'fixture'
const session = 'open-flow-owner'
const target = { destinationSpaceId: '' }
const owner = { session, machine: 'flow-machine' }

async function fixtureFlow(
  d: ReturnType<typeof database>,
  keyed: boolean,
  taskKey = 'DEV-3135',
  step = 'start',
  stage: 'explore' | 'pull request' | 'land' = 'explore',
) {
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
      open: { stage, step, idempotencyKey: 'start' },
    },
    target,
  )
}

/** Gives the fixture versions two steps, so a flow's place in its definition can be read. */
function defineTwoSteps(d: ReturnType<typeof database>) {
  const steps = [
    { slug: 'open-pr', actions: ['pr-create'] },
    { slug: 'merge-pr', actions: ['pr-merge'] },
  ]
  const modes = [{ slug: 'default', steps: steps.map(({ slug }) => slug) }]
  d.query('UPDATE workflow_version SET definition=? WHERE record_id=?').run(
    JSON.stringify({ modes }),
    workflowVersionRecordId(d, 'ship-task'),
  )
  d.query('UPDATE step_catalogue_version SET definition=? WHERE record_id=?').run(
    JSON.stringify({ steps }),
    catalogueVersionRecordId(d),
  )
}

function admitPullRequest(d: ReturnType<typeof database>) {
  const fixture = projectByName(project, d)!
  return assertPullRequestTaskCursorAdmission({
    command: 'pr merge',
    project: { ...fixture, settings: { ...fixture.settings, keyPrefixes: ['DEV'] } },
    branch: 'DEV-3135-proof',
    env: { CLAUDE_CODE_SESSION_ID: session },
    database: d,
    checkoutRoots: [],
  })
}

test('a pull request is admitted by the step its flow is at', async () => {
  const d = database()
  defineTwoSteps(d)
  const { change } = await fixtureFlow(d, true, 'DEV-3135', 'open-pr', 'pull request')
  await expect(admitPullRequest(d)).rejects.toThrow(`cursor ${change.number} (ship-task, DEV-3135)`)
  const merging = database()
  defineTwoSteps(merging)
  await fixtureFlow(merging, true, 'DEV-3135', 'merge-pr', 'land')
  expect(await admitPullRequest(merging)).toBeUndefined()
})

test('a listed flow supplies its own closed steps and arguments', async () => {
  const d = database()
  const { change, attempt } = await fixtureFlow(d, true)
  const closed = [{ step: 'start', outcome: 'done' }]
  await localLifecycleClient(d).moveLifecycleFlow(
    change.id,
    {
      session,
      epoch: change.epoch,
      close: {
        attemptId: attempt!.id,
        status: 'done',
        outputs: closed,
        endedAt: new Date().toISOString(),
      },
      open: { stage: 'land', step: 'merge-pr', idempotencyKey: 'merge-pr' },
    },
    target,
  )
  const [row] = await openSessionFlowsInMemberSpaces(d, session)
  const facts = await flowClosedStepsAndArguments(d, 'not-read', row!.listed_flow)
  expect(JSON.parse(facts!.closed)).toEqual(closed)
  expect(JSON.parse(facts!.args)).toMatchObject({ branch: 'dev-proof' })
})

test('the workflow list shows a flow with its position and next step', async () => {
  const d = database()
  defineTwoSteps(d)
  const { change } = await fixtureFlow(d, true, 'DEV-3135', 'open-pr', 'pull request')
  const [row] = await listWorkflowCursors({ project, session }, d)
  expect(row).toMatchObject({ ordinal: 0, total_steps: 2, next_slug: 'merge-pr' })
  expect(row!.line).toBe(
    `flow ${change.number} ship-task default DEV-3135 ${project} step 1/2 open-pr running session ${session} next: merge-pr`,
  )
})

test('a flow that closed after it was listed is not leased again', async () => {
  const d = database()
  const { change, attempt } = await fixtureFlow(d, true)
  const [row] = await taskFlowReadStore(d).listOpenStages({ project, sessionId: session })
  const client = localLifecycleClient(d)
  await client.moveLifecycleFlow(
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
  await client.closeLifecycleChange(
    change.id,
    { session, epoch: change.epoch, outcome: 'done' },
    target,
  )
  await renewBoundCursorLease({ row: row!, session, database: d })
  expect(await client.getLifecycleChange(change.id, target)).toMatchObject({
    outcome: 'done',
    ownerSession: null,
    leaseUntil: null,
  })
})

test('a tree held by a flow is refused and reported as a flow', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, false)
  const path = mkdtempSync(join(tmpdir(), 'flow-held-'))
  try {
    d.query('UPDATE lifecycle_change SET arguments=? WHERE id=?').run(
      JSON.stringify({ worktree: path }),
      change.id,
    )
    const namers = treeKeepNamers(path, null, await openCursorWorktrees(d), d)
    expect(heldTreeText(namers)).toContain(`flow ${change.number} names this tree`)
    const passed = decideTreeKeep({ intent: 'landed', namers, landed: true })
    expect(treeNamingReleaseReport(passed, 'named')!.detail).toContain(
      `open flow ${change.number} (`,
    )
  } finally {
    rmSync(path, { recursive: true })
  }
})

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
  const { change } = await fixtureFlow(d, true, 'DEV-3135', 'merge-pr', 'land')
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
  await fixtureFlow(d, true)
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
    await expect(admitPullRequest(d)).rejects.toThrow(
      `run ${PLATFORM_SLUG} record sync, then retry`,
    )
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
  const { change } = await fixtureFlow(d, true, 'DEV-3135', 'merge-pr', 'land')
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
    async () => null,
  )
  const history = await store.keyedStageHistory({ since })
  expect(requests).toEqual([{ open: true }, { updatedSince: since }])
  expect(returned).not.toContain(oldClosed.id)
  expect(returned.filter((id) => id === recentOpen.id)).toHaveLength(2)
  expect(history.map(({ record_id }) => record_id)).toEqual([oldOpen.id, recentOpen.id])
})

test('branch lookup excludes a flow at explore even with the old ship workflow and matching args', async () => {
  const d = database()
  await fixtureFlow(d, true, 'DEV-3158')
  expect(await openShipTaskFlowsForBranch(d, session, project, 'dev-proof')).toEqual([])
})

async function writeTree(
  d: ReturnType<typeof database>,
  change: { id: string; epoch: number },
  tree: { branch: string | null; observed: 'present' | 'absent' },
) {
  await localLifecycleClient(d).writeLifecycleResourceIntent(
    change.id,
    {
      ...owner,
      epoch: change.epoch,
      kind: 'tree',
      path: '/trees/recorded',
      desired: tree.observed === 'present' ? 'present' : 'released',
      ...tree,
    },
    target,
  )
}

test.each([
  [
    'its recorded branch wins over the saved one',
    'outside',
    'present',
    'outside',
    '/trees/recorded',
  ],
  [
    'the saved branch is used when none is recorded',
    null,
    'present',
    'dev-proof',
    '/trees/recorded',
  ],
  ['a removed worktree keeps its branch', 'outside', 'absent', 'outside', '/trees/argument'],
] as const)(
  'branch lookup reads the real worktree record: %s',
  async (_name, branch, observed, found, worktree) => {
    const d = database()
    const { change } = await fixtureFlow(d, true, 'DEV-3159', 'merge-pr', 'land')
    await writeTree(d, change, { branch, observed })
    const [row] = await openShipTaskFlowsForBranch(d, session, project, found)
    expect(row?.id).toBe(change.number!)
    expect(JSON.parse(row!.args)).toMatchObject({ branch: found, worktree })
    const other = found === 'outside' ? 'dev-proof' : 'outside'
    expect(await openShipTaskFlowsForBranch(d, session, project, other)).toEqual([])
  },
)

test('a listed flow that went back is listed at the step it is at now', async () => {
  const d = database()
  const { change } = await fixtureFlow(d, true, 'DEV-3160', 'design')
  const { items } = await localLifecycleClient(d).listLifecycleFlows({ session }, target)
  const flow = items.find(({ id }) => id === change.id)!
  const now = { ...flow.attempts[0]!, stage: 'plan' as const }
  const finished = {
    ...now,
    id: newRecordId(),
    stage: 'review' as const,
    step: 'lenses',
    status: 'done' as const,
  }
  const store = flowListReads(
    Object.assign(resolveTaskFlowReadStore(d), {
      listFlows: async () => [{ ...flow, attempts: [now, finished] }],
    }),
    async () => null,
  )
  expect(await store.listOpenStages({ sessionId: session, project })).toMatchObject([
    { step_slug: 'design', state: 'running' },
  ])
  expect(await store.closeOutShipTaskStage(session, project, 'dev-proof')).toEqual([])
})
