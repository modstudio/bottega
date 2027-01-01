import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { installTaskShow } from '../../test/fixtures/task-reader.ts'
import { landingTreeCursorBindingWarning } from '../landing-tree/tree.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import {
  bindCursorArguments,
  bindRecordedRunCursorArguments,
  bindTaskKeyWorktree,
} from './workflow-cursor-binding.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import type { WorkflowCursorContext } from './workflow-cursor-selection.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import {
  openCursorWorktrees,
  workflowCursorWorktreeByRecordId,
} from './workflow-cursor-worktrees.ts'

async function verifyShippingFlow(
  d: Database,
  record: RecordLifecycleClient,
  change: LifecycleChangeRecord,
  project: string,
  slug: string,
  context: WorkflowCursorContext,
  named: { branch: string; worktree: string },
  artifact: string,
) {
  const cursor = change.number!
  const target = { cursor, project, workflow: slug, mode: 'default', context }
  const first = await getWorkflowStepWithCursor(
    slug,
    project,
    'first',
    {},
    'default',
    context,
    d,
    {},
    cursor,
  )
  expect(first.body).toContain('Ship outside-ship from /outside/ship.')
  expect(await openCursorWorktrees(d, context.taskFlowClient)).toContainEqual(
    expect.objectContaining({ number: cursor, worktree: named.worktree, flow: true }),
  )
  const floorArguments: Record<string, string>[] = []
  const next = await closeCursorResult(
    {
      ...target,
      action: 'next',
      args: {},
      note: 'Reviewed the shipping branch.',
      evidence: { artifacts: [artifact] },
      floorPorts: {
        resolveCommit: () => artifact,
        reviewOwed: (_project, args) => {
          floorArguments.push(args)
          return { action: 'allow', noLensOwed: true }
        },
      },
      outcome: 'skip',
    },
    d,
  )
  expect(floorArguments).toEqual([expect.objectContaining(named)])
  expect(next.stepSlug).toBe('last')
  expect(next.text).toContain('Ship outside-ship from /outside/ship.')
  expect(await record.getLifecycleChange(change.id, { destinationSpaceId: '' })).toMatchObject({
    arguments: named,
  })
}

let taskNumber = 3149
/** The hosted tests share one database, where a task holds one open flow. */
const nextTaskKey = () => `DEV-${taskNumber++}`

type TreeFixture = {
  d: Database
  record: RecordLifecycleClient
  project: string
  session: string
  taskFlowClient: WorkflowCursorContext['taskFlowClient']
  open(args: Record<string, string>, key?: string): Promise<LifecycleChangeRecord>
}

export async function proveShippingFlow(
  input: TreeFixture & {
    pin: { workflowVersionId: string; catalogueVersionId: string }
    definition: object
    steps: readonly { slug: string }[]
    slug: string
    artifact: string
  },
) {
  const {
    d,
    record,
    pin,
    definition,
    steps,
    project,
    slug,
    session,
    taskFlowClient,
    artifact,
    open,
  } = input
  const named = { branch: 'outside-ship', worktree: '/outside/ship' }
  const argumentsShape = Object.keys(named).map((name) => ({ name, description: name }))
  d.run('UPDATE workflow_version SET definition=? WHERE record_id=?', [
    JSON.stringify({ ...definition, arguments: argumentsShape }),
    pin.workflowVersionId,
  ])
  d.run('UPDATE step_catalogue_version SET definition=? WHERE record_id=?', [
    JSON.stringify({
      steps: steps.map((step) => ({
        ...step,
        stage: 'ship',
        lifecycle: 'review',
        floor: step.slug === 'first' ? ['recorded-artifact', 'review-owed'] : [],
        body: 'Ship {{branch}} from {{worktree}}.',
      })),
    }),
    pin.catalogueVersionId,
  ])
  const key = nextTaskKey()
  const change = await open(named, key)
  const attempts = await record.listLifecycleAttempts(
    { changeId: change.id },
    { destinationSpaceId: '' },
  )
  expect(attempts.items).toContainEqual(
    expect.objectContaining({ step: 'first', stage: 'review', status: 'running' }),
  )
  await verifyShippingFlow(
    d,
    record,
    change,
    project,
    slug,
    { session, taskFlowClient, workflowKey: key, taskRecordId: newRecordId() },
    named,
    artifact,
  )
}

const destination = { destinationSpaceId: '' }
const outside = { branch: 'outside', worktree: '/outside' }
const tree = { branch: 'recorded', worktree: '/recorded' }

async function recordTree(fixture: TreeFixture, change: LifecycleChangeRecord) {
  await fixture.record.writeLifecycleResourceIntent(
    change.id,
    {
      epoch: change.epoch,
      session: fixture.session,
      machine: 'fixture-machine',
      kind: 'tree',
      path: tree.worktree,
      branch: tree.branch,
      desired: 'present',
      observed: 'present',
    },
    destination,
  )
}

export function flowTreeCommandCases(
  withFixture: (
    use: (fixture: TreeFixture & { ship(): Promise<void> }) => Promise<void>,
  ) => Promise<void>,
) {
  test('a keyed flow serves and advances through shipping with named handles', () =>
    withFixture(({ ship }) => ship()))
  test.each([true, false])('continuation resolves a flow worktree (named: %s)', (named) =>
    withFixture(async (fixture) => {
      const { d, taskFlowClient, project, open } = fixture
      const change = await open(named ? outside : {})
      await recordTree(fixture, change)
      expect(await workflowCursorWorktreeByRecordId(change.id, d, taskFlowClient, project)).toBe(
        named ? outside.worktree : tree.worktree,
      )
    }),
  )
  test.each(['run', 'landing tree', 'tree create'] as const)(
    '%s binding clears both flow handles',
    (entry) =>
      withFixture(async (fixture) => {
        const { d, record, taskFlowClient, project, open } = fixture
        const key = nextTaskKey()
        const restore = installTaskShow({
          record_id: newRecordId(),
          project,
          key,
          status_category: 'open',
          title: 'Fixture task',
          parent_key: null,
          source: null,
          status: null,
          last_seen: null,
          body: null,
          opened_at: null,
        })
        try {
          const change = await open(outside, key)
          await recordTree(fixture, change)
          const bind = { cursorRecordId: change.id, project, change: change.id }
          expect(
            await bindCursorArguments({ ...bind, change: newRecordId() }, d, taskFlowClient),
          ).toMatchObject({
            action: 'refused',
            warning: expect.stringContaining('does not support rebind'),
          })
          if (entry === 'tree create') {
            expect(
              await bindTaskKeyWorktree(
                { project, key, ...tree, change: change.id },
                d,
                taskFlowClient,
              ),
            ).toEqual({ action: 'bound' })
          } else if (entry === 'landing tree') {
            const bindWithClient: typeof bindCursorArguments = (input, db) =>
              bindCursorArguments(input, db, taskFlowClient)
            expect(
              await landingTreeCursorBindingWarning(
                change.id,
                tree.worktree,
                d,
                bindWithClient,
                change.id,
                project,
              ),
            ).toBeUndefined()
          } else {
            const run = newRecordId()
            d.run(
              `INSERT INTO run(record_id,number,started_at,agent,job,status,project_record_id,cursor_record_id,prompt_sha,prompt_bytes,prompt_head)
            VALUES (?,1,?,'claude','implement','running',?,?,'sha',1,'fixture')`,
              [run, new Date().toISOString(), change.projectId, change.id],
            )
            expect(await bindRecordedRunCursorArguments(run, d, taskFlowClient, change.id)).toEqual(
              { action: 'updated' },
            )
          }
          expect((await record.getLifecycleChange(change.id, destination)).arguments).toEqual({})
        } finally {
          restore()
        }
      }),
  )
}
