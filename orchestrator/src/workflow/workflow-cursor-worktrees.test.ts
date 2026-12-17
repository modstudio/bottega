import { afterEach, beforeEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import {
  catalogueVersionRecordId,
  hostedCursorStageFixture,
  workflowVersionRecordId,
} from '../../test/fixtures/workflow.ts'
import {
  TASK_FLOW_CLOSED_STAGE_STATES,
  TASK_FLOW_OPEN_STAGE_STATES,
} from '../record/record-task-flow-contract.ts'
import { STANDARD_OPEN_HOOKS } from '../runtime/store-hooks.ts'
import { openKeylessCursorsForSession } from './workflow-cursor-list.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import {
  clearOpenCursorWorktreesAtPath,
  expandChangeBoundArguments,
  expandedCursorArguments,
  hostedChangeTreeResolver,
  openCursorWorktrees,
  openCursorWorktreesAtSpellings,
  resolveWorkflowCursorBranchAndWorktree,
  workflowCursorBranchAndWorktree,
  workflowCursorClaimHandles,
  workflowCursorWorktreeByRecordId,
} from './workflow-cursor-worktrees.ts'
import { decideReviewOwedCheckout } from './workflow-review-owed-checkout.ts'

let priorRunId: string | undefined
let priorDepth: string | undefined

beforeEach(() => {
  priorRunId = process.env.BOTTEGA_RUN_ID
  priorDepth = process.env.BOTTEGA_DEPTH
  delete process.env.BOTTEGA_RUN_ID
  delete process.env.BOTTEGA_DEPTH
})

afterEach(() => {
  if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
  else process.env.BOTTEGA_RUN_ID = priorRunId
  if (priorDepth === undefined) delete process.env.BOTTEGA_DEPTH
  else process.env.BOTTEGA_DEPTH = priorDepth
})

test('reads valid worktree arguments only from open workflow cursors', async () => {
  const d = database()
  const insert = d.query(
    `INSERT INTO workflow_cursor
      (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
       workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,
       question,total_steps,created_at,updated_at,enforcement)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM workflow_cursor),'fixture','fixture','default',
             '', '',NULL,?,?,?,0,'research',?,'[]',NULL,1,'2026-10-27','2026-10-27','floors')`,
  )
  const add = (state: string, args: string) => {
    const id = newRecordId()
    insert.run(id, workflowVersionRecordId(d), catalogueVersionRecordId(d), args, state)
    return id
  }

  const selected = add('running', JSON.stringify({ worktree: '/trees/running' }))
  add('awaiting-ruling', JSON.stringify({ worktree: '/trees/awaiting' }))
  add('done', JSON.stringify({ worktree: '/trees/done' }))
  add('abandoned', JSON.stringify({ worktree: '/trees/abandoned' }))
  add('running', JSON.stringify({ other: '/trees/missing' }))
  add('running', JSON.stringify({ worktree: '   ' }))
  add('running', '{malformed')

  expect(await openCursorWorktrees(d)).toEqual([
    { number: 1, workflow: 'fixture', project: 'fixture', worktree: '/trees/running' },
    { number: 2, workflow: 'fixture', project: 'fixture', worktree: '/trees/awaiting' },
  ])
  expect(await workflowCursorWorktreeByRecordId(selected, d)).toBe('/trees/running')
})

test('cursor claim handles include worktree and branch and ignore malformed arguments', async () => {
  expect(
    await workflowCursorClaimHandles(
      JSON.stringify({ worktree: '/trees/work', branch: 'DEV-2293-work' }),
      'fixture',
    ),
  ).toEqual(['/trees/work', 'DEV-2293-work'])
  expect(await workflowCursorClaimHandles('{malformed', 'fixture')).toEqual([])
})

test('cursor branch and worktree handles are trimmed and nullable', () => {
  expect(
    workflowCursorBranchAndWorktree(
      JSON.stringify({ worktree: ' /trees/work ', branch: ' DEV-2293-work ' }),
    ),
  ).toEqual({ worktree: '/trees/work', branch: 'DEV-2293-work' })
  expect(workflowCursorBranchAndWorktree(JSON.stringify({ worktree: ' ', branch: 42 }))).toEqual({
    worktree: null,
    branch: null,
  })
})

test('change-bound arguments expand to current handles without overwriting stored values', async () => {
  const stored = { key: 'DEV-2925', change: ' change-2925 ' }
  expect(
    expandChangeBoundArguments(
      stored,
      {
        branch: 'DEV-2925-work',
        worktree: '/trees/dev-2925',
      },
      new Set(['branch', 'worktree']),
    ),
  ).toEqual({
    key: 'DEV-2925',
    branch: 'DEV-2925-work',
    worktree: '/trees/dev-2925',
  })
  expect(stored).toEqual({ key: 'DEV-2925', change: ' change-2925 ' })

  const retained = { ...stored, branch: 'stored-branch', worktree: '/stored/tree' }
  expect(
    await expandedCursorArguments(
      retained,
      'fixture',
      new Set(['branch', 'worktree']),
      database(),
      async () => ({
        branch: 'resolved-branch',
        worktree: '/resolved/tree',
      }),
    ),
  ).toEqual({
    args: { key: 'DEV-2925', branch: 'stored-branch', worktree: '/stored/tree' },
    boundChange: 'change-2925',
    missingTree: false,
  })
})

test('arguments without a bound change retain their identity and resolver failures remove change', async () => {
  const stored = { key: 'DEV-2925', branch: 'DEV-2925-work' }
  expect(expandChangeBoundArguments(stored, { branch: null, worktree: null }, new Set())).toBe(
    stored,
  )
  expect(await expandedCursorArguments(stored, 'fixture', new Set(), database())).toEqual({
    args: stored,
    boundChange: null,
    missingTree: false,
  })
  expect(
    await expandedCursorArguments(
      { key: 'DEV-2925', change: 'change-2925' },
      'fixture',
      new Set(['branch', 'worktree']),
      database(),
      async () => {
        throw new Error('record unavailable')
      },
    ),
  ).toEqual({ args: { key: 'DEV-2925' }, boundChange: 'change-2925', missingTree: true })
})

test('a change-bound cursor follows the tree resource when its path changes', async () => {
  const d = database()
  const changeId = crypto.randomUUID()
  const secondPage = crypto.randomUUID()
  let path = '/trees/first'
  const memory = createMemoryRecordApiClient()
  const client = {
    ...memory,
    whoami: async () => ({
      user: { id: 'fixture-user' },
      activeSpaceId: 'fixture-space-id',
      personalSpaceId: 'fixture-space-id',
      memberships: [
        {
          space_id: 'fixture-space-id',
          name: 'Fixture',
          slug: 'fixture-space',
          role: 'owner',
          permission: 'write' as const,
        },
      ],
    }),
    listLifecycleResources: async (input: { after?: string }) =>
      input.after
        ? {
            items: [
              {
                id: crypto.randomUUID(),
                changeId,
                parentId: null,
                name: null,
                machine: 'fixture-machine',
                kind: 'tree' as const,
                path,
                branch: 'DEV-2908-work',
                desired: 'present' as const,
                observed: 'present' as const,
                observedAt: '2026-12-16T00:00:00.000Z',
                epoch: 1,
                undo: null,
                createdAt: '2026-12-16T00:00:00.000Z',
                updatedAt: '2026-12-16T00:00:00.000Z',
              },
            ],
            nextCursor: null,
          }
        : { items: [], nextCursor: secondPage },
  }
  const resolve = (project: string, change: string) =>
    hostedChangeTreeResolver(project, change, d, client)
  const args = JSON.stringify({ key: 'DEV-2908', change: changeId })
  expect(await resolveWorkflowCursorBranchAndWorktree(args, 'fixture', d, resolve)).toEqual({
    branch: 'DEV-2908-work',
    worktree: '/trees/first',
  })
  path = '/trees/rebound'
  expect(await resolveWorkflowCursorBranchAndWorktree(args, 'fixture', d, resolve)).toEqual({
    branch: 'DEV-2908-work',
    worktree: '/trees/rebound',
  })
  expect(await workflowCursorClaimHandles(args, 'fixture', d, resolve)).toEqual([
    '/trees/rebound',
    'DEV-2908-work',
  ])
})

test('clears every open cursor worktree pointer at a removed path and records the change', async () => {
  const d = database()
  const path = `/trees/removed-${newRecordId()}`
  const insert = d.query(
    `INSERT INTO workflow_cursor
      (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
       workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,
       question,total_steps,created_at,updated_at,enforcement)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM workflow_cursor),'fixture','fixture','default',
             '', '',NULL,?,?,?,0,'research',?,'[]',NULL,1,'2026-10-27','2026-10-27','floors')`,
  )
  const ids = [...TASK_FLOW_OPEN_STAGE_STATES, TASK_FLOW_CLOSED_STAGE_STATES[0]].map((state) => {
    const id = newRecordId()
    insert.run(
      id,
      workflowVersionRecordId(d),
      catalogueVersionRecordId(d),
      JSON.stringify({ worktree: path, branch: 'DEV-2218-work' }),
      state,
    )
    return id
  })
  const unrelated = newRecordId()
  insert.run(
    unrelated,
    workflowVersionRecordId(d),
    catalogueVersionRecordId(d),
    JSON.stringify({ worktree: '/trees/unrelated', branch: 'other-work' }),
    'running',
  )
  const changeBound = newRecordId()
  const changeId = newRecordId()
  insert.run(
    changeBound,
    workflowVersionRecordId(d),
    catalogueVersionRecordId(d),
    JSON.stringify({ change: changeId }),
    'running',
  )

  const hostedStages = [...ids, unrelated, changeBound].map((id) => hostedCursorStageFixture(d, id))
  const previousRecordUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  d.query(
    `INSERT INTO record_install_binding (id,bound_at,record_origin)
     VALUES (1,'2026-11-18T00:00:00.000Z','https://record.example.test')`,
  ).run()
  const guarded = STANDARD_OPEN_HOOKS.access!(d)
  const memory = createMemoryRecordApiClient({ taskFlowStages: hostedStages })
  const client = {
    ...memory,
    whoami: async () => ({
      user: { id: 'fixture-user' },
      activeSpaceId: 'fixture-space',
      personalSpaceId: 'fixture-space',
      memberships: [{ space_id: 'fixture-space', slug: 'fixture', permission: 'write' as const }],
    }),
  }
  const resolveChange = async (_project: string, requestedChange: string) =>
    requestedChange === changeId ? { branch: 'DEV-2908-work', worktree: path } : null

  try {
    expect(await openCursorWorktreesAtSpellings([path], guarded, client, resolveChange)).toEqual([
      expect.objectContaining({ number: 1, project: 'fixture', worktree: path }),
      expect.objectContaining({ number: 2, project: 'fixture', worktree: path }),
      expect.objectContaining({ number: 5, project: 'fixture', worktree: path }),
    ])
    expect(await clearOpenCursorWorktreesAtPath([path], guarded, client, resolveChange)).toBe(2)
  } finally {
    if (previousRecordUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousRecordUrl
  }
  expect(hostedStages.slice(0, 2).map((row) => row.stage.arguments)).toEqual([
    { branch: 'DEV-2218-work' },
    { branch: 'DEV-2218-work' },
  ])
  expect(hostedStages[0]!.stage.closedStepNotes).toContainEqual(
    expect.objectContaining({ event: 'argument-rebound', name: 'worktree', oldValue: path }),
  )
  expect(hostedStages[2]!.stage.arguments).toEqual({
    worktree: path,
    branch: 'DEV-2218-work',
  })
  expect(hostedStages[2]!.stage.closedStepNotes).toEqual([])
  expect(hostedStages[3]!.stage.arguments).toEqual({
    worktree: '/trees/unrelated',
    branch: 'other-work',
  })
  expect(hostedStages[3]!.stage.closedStepNotes).toEqual([])
  expect(hostedStages[4]!.stage.arguments).toEqual({ change: changeId })
  expect(hostedStages[4]!.stage.closedStepNotes).toEqual([])
})

test('open keyless cursor reader excludes a done cursor and task-bound cursor', async () => {
  const d = database()
  const insert = d.query(
    `INSERT INTO workflow_cursor
      (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
       workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,
       question,total_steps,created_at,updated_at,enforcement)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM workflow_cursor),'fixture','fixture','default',
             ?, ?, 'reader-session', ?, ?, '{}',0,'research',?,'[]',NULL,1,
             '2026-10-27','2026-10-27','floors')`,
  )
  const add = (key: string, state: string) => {
    const recordId = newRecordId()
    insert.run(
      recordId,
      key,
      key ? 'primary' : recordId,
      workflowVersionRecordId(d),
      catalogueVersionRecordId(d),
      state,
    )
    return recordId
  }
  const open = add('', 'running')
  add('', 'done')
  add('DEV-2293', 'running')

  expect(
    (await openKeylessCursorsForSession('reader-session', d)).map((row) => row.record_id),
  ).toEqual([open])
})

// Lifecycle classes A1.2, C3 · bottega#2974 #3012 · flips in slices 4 and 7
test.failing('clearing a cursor worktree claim does not silently re-point the gate floor at the main checkout', () => {
  const decision = decideReviewOwedCheckout({
    worktreeArg: null,
    worktreeExists: false,
    worktreeHead: null,
    branchArg: 'DEV-2905-work',
    projectPath: '/projects/main',
  })

  expect(decision).toEqual({
    refusal: expect.stringContaining('cannot resolve the cursor branch'),
  })
})
