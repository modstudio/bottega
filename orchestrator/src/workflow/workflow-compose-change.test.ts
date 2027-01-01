import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { rememberActiveRecordSpace } from '../project-space.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { planTaskComposeChange, planTaskComposeOpensChange } from './workflow-compose-change.ts'
import { insertWorkflowCursor } from './workflow-cursor-compose.ts'
import { selectWorkflowCommandCursor } from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import { workflowCursorBoundChange } from './workflow-cursor-worktrees.ts'
import { renderWorkflowComposition } from './workflow-render.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { composeWorkflow } from './workflows.ts'

const destination = { destinationSpaceId: 'fixture-space' }
const database = testDatabaseFixture((d) =>
  seedCurrentWorkflowTreeFixture(d, ['plan-task'], 'compose change fixture'),
)

function hostedDatabase(): Database {
  const d = database()
  for (const table of ['workflow', 'workflow_version', 'step_catalogue', 'step_catalogue_version'])
    d.query(`UPDATE ${table} SET space_id = ?`).run(destination.destinationSpaceId)
  rememberActiveRecordSpace(d, destination.destinationSpaceId)
  rememberProjectSpace(d, 'fixture', destination.destinationSpaceId)
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      space: destination.destinationSpaceId,
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
    }),
    'fixture',
  )
  d.query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)').run(
    '2026-12-27T00:00:00.000Z',
    resolvedRecordOrigin(),
  )
  return d
}

function change(taskKey = 'DEV-3011'): KeyedLifecycleChangeRecord {
  return {
    id: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    taskKey,
    attempt: 1,
    mode: 'default',
    number: null,
    kind: null,
    currentAt: null,
    currentStage: 'open',
    outcome: null,
    ownerSession: null,
    ownerMachine: null,
    leaseUntil: null,
    epoch: 0,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
}

function lifecycleFixture(
  selected: LifecycleChangeRecord,
  options: { held?: boolean; opens?: string[]; renews?: unknown[] } = {},
): RecordLifecycleClient {
  return {
    listLifecycleChanges: async () => ({ items: [], nextCursor: null }),
    listLifecycleResources: async () => ({ items: [], nextCursor: null }),
    openLifecycleChange: async (
      input: Parameters<RecordLifecycleClient['openLifecycleChange']>[0],
    ) => {
      options.opens?.push(input.taskKey)
      return selected
    },
    takeLifecycleLease: async () => {
      if (options.held)
        throw new LifecycleLeaseHeldError('holder-session', '2026-12-27T04:00:00.000Z')
      return { epoch: 1, leaseUntil: '2026-12-27T04:00:00.000Z' }
    },
    getLifecycleChange: async () => selected,
    renewLifecycleLease: async (
      _id: string,
      input: Parameters<RecordLifecycleClient['renewLifecycleLease']>[1],
    ) => {
      options.renews?.push(input)
      return { leaseUntil: '2026-12-27T04:15:00.000Z' }
    },
  } as unknown as RecordLifecycleClient
}

test.each([
  ['feature', true],
  ['fix', true],
  ['requirements', false],
] as const)('plan-task %s mode change opening is %s', (mode, expected) => {
  expect(planTaskComposeOpensChange({ workflow: 'plan-task', mode, taskKey: 'DEV-3011' })).toBe(
    expected,
  )
})

test('other workflows and keyless plan-task compose open no change', () => {
  expect(
    planTaskComposeOpensChange({ workflow: 'ship-task', mode: 'feature', taskKey: 'DEV-1' }),
  ).toBe(false)
  expect(planTaskComposeOpensChange({ workflow: 'plan-task', mode: 'feature', taskKey: '' })).toBe(
    false,
  )
})

test.each(['feature', 'fix'] as const)(
  'plan-task %s opens and returns its change',
  async (mode) => {
    const d = hostedDatabase()
    const selected = change()
    const opens: string[] = []
    const result = await planTaskComposeChange({
      workflow: 'plan-task',
      mode,
      project: 'fixture',
      projectId: selected.projectId,
      taskKey: selected.taskKey,
      session: 'session',
      database: d,
      lifecycle: lifecycleFixture(selected, { opens }),
      destination,
    })
    expect(result).toBe(selected.id)
    expect(opens).toEqual([selected.taskKey])
  },
)

test('requirements opens no lifecycle change', async () => {
  const selected = change()
  const opens: string[] = []
  expect(
    await planTaskComposeChange({
      workflow: 'plan-task',
      mode: 'requirements',
      project: 'fixture',
      projectId: selected.projectId,
      taskKey: selected.taskKey,
      session: 'session',
      database: hostedDatabase(),
      lifecycle: lifecycleFixture(selected, { opens }),
      destination,
    }),
  ).toBeNull()
  expect(opens).toEqual([])
})

test('a held compose take surfaces change.lease-held with its holder', async () => {
  const selected = change()
  await expect(
    planTaskComposeChange({
      workflow: 'plan-task',
      mode: 'feature',
      project: 'fixture',
      projectId: selected.projectId,
      taskKey: selected.taskKey,
      session: 'session',
      database: hostedDatabase(),
      lifecycle: lifecycleFixture(selected, { held: true }),
      destination,
    }),
  ).rejects.toMatchObject({
    refusalDetail: {
      code: 'change.lease-held',
      condition: 'change DEV-3011 is held by session holder-session until 2026-12-27T04:00:00.000Z',
    },
  })
})

test('a composed feature cursor keeps its named branch and follows the recorded worktree', async () => {
  const d = hostedDatabase()
  const selected = change()
  const renews: unknown[] = []
  const client = {
    ...createMemoryRecordApiClient({ taskFlowStages: [] }),
    whoami: async () => ({
      user: { id: 'fixture-user' },
      activeSpaceId: destination.destinationSpaceId,
      personalSpaceId: destination.destinationSpaceId,
      memberships: [
        {
          space_id: destination.destinationSpaceId,
          slug: destination.destinationSpaceId,
          permission: 'write' as const,
        },
      ],
    }),
  }
  d.query(`UPDATE workflow_version SET definition=json_insert(definition,
    '$.arguments[#]', json(?), '$.arguments[#]', json(?)) WHERE space_id=?`).run(
    JSON.stringify({ name: 'branch', description: 'Branch' }),
    JSON.stringify({ name: 'worktree', description: 'Worktree' }),
    destination.destinationSpaceId,
  )
  const recorded = { branch: 'managed-plan', worktree: '/trees/plan' }
  const named = { key: selected.taskKey, branch: 'named-plan', worktree: recorded.worktree }
  const resolveChange = async () => recorded
  const composition = composeWorkflow('plan-task', 'fixture', 'feature', named, d)
  const context = {
    session: 'session',
    taskRecordId: crypto.randomUUID(),
    taskFlowClient: client,
    lifecycleClient: lifecycleFixture(selected, { renews }),
    lifecycleDestination: destination,
  }
  const row = await insertWorkflowCursor(
    composition,
    context,
    d,
    undefined,
    () => 0,
    false,
    undefined,
    async () => [],
    resolveChange,
  )
  expect(workflowCursorBoundChange(row.args)).toBe(selected.id)
  expect(JSON.parse(row.args)).toEqual({
    key: selected.taskKey,
    branch: named.branch,
    change: selected.id,
  })
  const resumed = await cursorComposition(row, d, undefined, resolveChange)
  expect(resumed.arguments).toEqual(named)
  expect(renderWorkflowComposition(resumed)).toContain(
    `Using branch "named-plan" named here; ${PLATFORM_NAME} recorded "managed-plan".`,
  )
  const identity = {
    project: 'fixture',
    workflow: 'plan-task',
    mode: 'feature',
    key: selected.taskKey,
  }
  const denyOwner = async (project: string) => {
    expect(project).toBe('fixture')
    throw new Error('cursor owner refused')
  }
  await expect(
    selectWorkflowCommandCursor(identity, undefined, context, d, denyOwner),
  ).rejects.toThrow('cursor owner refused')
  expect(renews).toEqual([])
  expect(
    await selectWorkflowCommandCursor(identity, undefined, context, d, checkCommandProjectSpace),
  ).toMatchObject({ id: row.id })
  expect(renews).toEqual([{ session: 'session', epoch: 0, ttlSeconds: 900 }])
})
