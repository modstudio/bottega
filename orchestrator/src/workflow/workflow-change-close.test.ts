import { expect, spyOn, test } from 'bun:test'
import {
  LIFECYCLE_CLOSE_OUTCOMES,
  type LifecycleChangeRecord,
  type LifecycleClaimRecord,
  type LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { useHostedRecordFixture } from '../../test/fixtures/hosted-record-authority.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { unpinnedFlow } from '../../test/fixtures/record-api-lifecycle.ts'
import { installTaskListReaders } from '../../test/fixtures/task-reader.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import * as gitEnvironment from '../git/git-environment.ts'
import { machineId } from '../record/machine-identity.ts'
import {
  closeFinishedChanges,
  closeFinishedCursorChange,
  recordedDisposal,
} from './workflow-change-close.ts'

const change = { createdAt: '2026-12-29T00:00:00.000Z' } as LifecycleChangeRecord
const disposal = {
  branch: 'work',
  reason: 'abandoned' as const,
  disposed_at: '2026-12-29T01:00:00.000Z',
}

test('an explicit disposal proves abandonment for the matching change branch', () => {
  expect(recordedDisposal(change, 'work', [disposal])).toBe(true)
  expect(recordedDisposal(change, 'other', [disposal])).toBe(false)
})

test('a change-release archive cannot prove disposal', () => {
  expect(recordedDisposal(change, 'work', [{ ...disposal, reason: 'change-release' }])).toBe(false)
})

test('a disposal before the change existed cannot prove abandonment', () => {
  expect(
    recordedDisposal(change, 'work', [
      {
        ...disposal,
        disposed_at: '2026-12-28T23:59:59.999Z',
      },
    ]),
  ).toBe(false)
})

const projectId = newRecordId()
const taskKey = 'DEV-42'
const database = testDatabaseFixture((d) => {
  d.query('INSERT INTO project (record_id, name, path, settings) VALUES (?, ?, ?, ?)').run(
    projectId,
    'fixture',
    '/fixture',
    JSON.stringify({
      keyPrefixes: ['DEV'],
      space: 'fixture-space',
    }),
  )
  d.query('INSERT INTO project (record_id, name, path, settings) VALUES (?, ?, ?, ?)').run(
    newRecordId(),
    'local-only',
    '/local-only',
    JSON.stringify({ keyPrefixes: ['LOC'] }),
  )
})

function seedLiveRun(d: ReturnType<typeof database>) {
  d.query(`
    INSERT INTO run
      (record_id, number, started_at, agent, job, project_record_id,
       prompt_sha, prompt_bytes, prompt_head, status, launch_key)
    VALUES (?, 42, ?, 'codex', 'implement', ?, 'sha', 1, 'work', 'running', ?)
  `).run(newRecordId(), new Date().toISOString(), projectId, taskKey)
}

type Scenario = {
  disposed?: boolean
  taskFailure?: boolean
  liveRun?: boolean
  runDuringLease?: boolean
  claims?: LifecycleClaimRecord[]
}

type Fixture = {
  d: ReturnType<typeof database>
  state: LifecycleChangeRecord
  lines: string[]
  options: {
    database: ReturnType<typeof database>
    session: string
    taskKey: string
    print(line: string): void
  }
}

async function withCloseFixture(scenario: Scenario, check: (fixture: Fixture) => Promise<void>) {
  const restoreAuthority = useHostedRecordFixture()
  const d = database()
  const state: LifecycleChangeRecord = {
    id: newRecordId(),
    projectId,
    taskKey,
    attempt: 1,
    mode: 'default',
    number: null,
    kind: null,
    currentAt: null,
    currentStage: null,
    outcome: null,
    ownerSession: null,
    ownerMachine: null,
    leaseUntil: null,
    epoch: 0,
    createdAt: change.createdAt,
    updatedAt: change.createdAt,
  }
  const resource: LifecycleResourceRecord = {
    id: newRecordId(),
    changeId: state.id,
    parentId: null,
    name: null,
    machine: machineId(),
    kind: 'tree',
    path: '/fixture/tree',
    branch: 'work',
    desired: 'released',
    observed: 'absent',
    observedAt: disposal.disposed_at,
    epoch: 0,
    undo: null,
    createdAt: state.createdAt,
    updatedAt: disposal.disposed_at,
  }
  if (scenario.disposed)
    d.query(`
      INSERT INTO branch_disposal
        (record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at)
      VALUES (?,?,'work','tip',?,'abandoned','unused branch','refs/archive/work','2027-02-01','operator',?)
    `).run(newRecordId(), projectId, taskKey, disposal.disposed_at)

  const git = spyOn(gitEnvironment, 'observeGitRef').mockReturnValue({ outcome: 'absent' })
  const revertTaskReader = installTaskListReaders({
    list: async () => {
      if (scenario.taskFailure) throw new Error('task tracker unavailable')
      return [
        {
          key: taskKey,
          record_id: 'task',
          project: 'fixture',
          status: scenario.disposed ? 'open' : 'done',
          status_category: scenario.disposed ? 'open' : 'done',
          title: null,
          parent_key: null,
          source: 'local',
          last_seen: null,
          body: null,
          opened_at: null,
        },
      ]
    },
    listLocal: async () => [],
  })
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user' },
      activeSpaceId: 'other-space',
      personalSpaceId: 'other-space',
      memberships: [
        { space_id: 'fixture-space', slug: 'fixture-space', role: 'owner', permission: 'write' },
      ],
    }),
    listLifecycleChanges: async () => ({ items: [{ ...state }], nextCursor: null }),
    listLifecycleAttempts: async () => ({ items: [], nextCursor: null }),
    listLifecycleResources: async () => ({ items: [resource], nextCursor: null }),
    listLifecycleClaims: async () => ({
      items: scenario.claims?.map((claim) => ({ ...claim, resourceId: resource.id })) ?? [],
      nextCursor: null,
    }),
    getLifecycleChange: async () => ({ ...state, ...unpinnedFlow }),
    takeLifecycleLease: async (_id, { session, machine }) => {
      state.epoch++
      state.ownerSession = session
      state.ownerMachine = machine
      state.leaseUntil = new Date(Date.now() + 60_000).toISOString()
      if (scenario.runDuringLease) seedLiveRun(d)
      return { epoch: state.epoch, leaseUntil: state.leaseUntil }
    },
    releaseLifecycleLease: async (id, { session, epoch }) => {
      expect({ id: state.id, session: state.ownerSession, epoch: state.epoch }).toEqual({
        id,
        session,
        epoch,
      })
      state.ownerSession = null
      state.leaseUntil = null
      return { released: true }
    },
    closeLifecycleChange: async (id, write) => {
      if (id !== state.id || write.session !== state.ownerSession || write.epoch !== state.epoch)
        throw new Error('close was fenced')
      state.outcome = write.outcome
      state.ownerSession = null
      state.leaseUntil = null
      return { kind: 'ok' }
    },
  })
  try {
    if (scenario.liveRun) seedLiveRun(d)
    const lines: string[] = []
    const options = {
      database: d,
      session: 'caller',
      taskKey,
      print: (line: string) => lines.push(line),
    }
    await check({ d, state, lines, options })
  } finally {
    restoreAuthority()
    git.mockRestore()
    revertTaskReader()
    installRecordApiClient(null)
    d.close()
  }
}

test.each(LIFECYCLE_CLOSE_OUTCOMES)(
  'the close pass records %s after the tree and branch are gone',
  async (outcome) => {
    await withCloseFixture({ disposed: outcome === 'abandoned' }, async ({ options, state }) => {
      const plan = await closeFinishedChanges({ ...options, dryRun: true })
      expect(plan[outcome]).toBe(1)
      expect(state.epoch).toBe(0)
      expect(state.outcome).toBeNull()
      const apply = await closeFinishedChanges(
        outcome === 'abandoned'
          ? { ...options, project: 'fixture', branch: 'work', automatic: true }
          : options,
      )
      expect(apply[outcome]).toBe(1)
      expect(state.outcome).toBe(outcome)
    })
  },
)

test.each([
  ['before the pass', { liveRun: true }, 0],
  ['while taking the lease', { runDuringLease: true }, 1],
] as const)(
  'a run started %s keeps the change and leaves no lease',
  async (_label, scenario, epoch) => {
    await withCloseFixture(scenario, async ({ options, state, lines }) => {
      expect(await closeFinishedChanges(options)).toEqual({
        done: 0,
        abandoned: 0,
        keep: 1,
        failed: 0,
      })
      expect(lines).toEqual([`fixture:${taskKey} ${state.id}: keep because live run #42`])
      expect(state).toMatchObject({ epoch, outcome: null, ownerSession: null, leaseUntil: null })
    })
  },
)

test('the full pass closes a change after its project stops creating through changes, and skips a local-only project', async () => {
  await withCloseFixture({}, async ({ options, state }) => {
    expect(await closeFinishedChanges({ ...options, taskKey: undefined })).toEqual({
      done: 1,
      abandoned: 0,
      keep: 0,
      failed: 0,
    })
    expect(state.outcome).toBe('done')
  })
})

test('the close sweep abandons a never-started flow and names it by number', async () => {
  await withCloseFixture({}, async ({ d, state, lines, options }) => {
    Object.assign(state, { taskKey: null, number: 7, currentStage: 'explore' })
    expect(
      await closeFinishedChanges({ database: d, print: options.print, session: 'caller' }),
    ).toEqual({ done: 0, abandoned: 1, keep: 0, failed: 0 })
    expect(lines).toEqual([
      `fixture:flow 7 ${state.id}: closed as abandoned because no step started and no lease is live`,
    ])
    expect(state.outcome).toBe('abandoned')
  })
})

test('a live run bound to a taskless flow keeps it open without a launch key', async () => {
  await withCloseFixture({ liveRun: true }, async ({ d, state, lines, options }) => {
    Object.assign(state, { taskKey: null, number: 7, currentStage: 'explore' })
    d.query('UPDATE run SET cursor_record_id=?, launch_key=NULL WHERE number=42').run(state.id)
    const result = await closeFinishedChanges({
      ...options,
      taskKey: undefined,
      project: 'fixture',
      changeId: state.id,
    })
    expect(result.keep).toBe(1)
    expect(lines).toEqual([`fixture:flow 7 ${state.id}: keep because live run #42`])
    expect(state.outcome).toBeNull()
  })
})

test('a live resource claim keeps the change without taking a lease', async () => {
  const claim: LifecycleClaimRecord = {
    id: newRecordId(),
    resourceId: newRecordId(),
    holderKind: 'attempt',
    holderId: newRecordId(),
    machine: machineId(),
    liveUntil: null,
    createdAt: change.createdAt,
    clearedAt: null,
  }
  await withCloseFixture({ claims: [claim] }, async ({ options, state, lines }) => {
    expect((await closeFinishedChanges(options)).keep).toBe(1)
    expect(lines).toEqual([
      `fixture:${taskKey} ${state.id}: keep because live run ${claim.holderId}`,
    ])
    expect(state.epoch).toBe(0)
    expect(state.outcome).toBeNull()
  })
})

test('reports one task-list failure and still closes a disposed change', async () => {
  await withCloseFixture(
    { disposed: true, taskFailure: true },
    async ({ options, state, lines }) => {
      expect(await closeFinishedChanges(options)).toEqual({
        done: 0,
        abandoned: 1,
        keep: 0,
        failed: 1,
      })
      expect(lines).toEqual([
        'fixture: task list could not be read (task tracker unavailable)',
        `fixture:${taskKey} ${state.id}: closed as abandoned because branch disposal is recorded`,
      ])
      expect(state.outcome).toBe('abandoned')
    },
  )
})

test('a finished cursor prints nothing when a live run holds its change', async () => {
  await withCloseFixture({ liveRun: true }, async ({ d, state, options }) => {
    expect(
      await closeFinishedCursorChange(
        { project: 'fixture', workflow_key: taskKey, args: JSON.stringify({ change: state.id }) },
        { session: options.session },
        d,
      ),
    ).toBeNull()
    expect(state.outcome).toBeNull()
    expect(state.epoch).toBe(0)
  })
})

test('a disposal reports why its change stays open without suggesting a retry', async () => {
  await withCloseFixture({ disposed: true, liveRun: true }, async ({ options, state, lines }) => {
    expect(
      await closeFinishedChanges({
        ...options,
        project: 'fixture',
        branch: 'work',
        automatic: true,
      }),
    ).toEqual({ done: 0, abandoned: 0, keep: 1, failed: 0 })
    expect(lines).toEqual([`fixture:${taskKey} ${state.id} stays open because live run #42`])
    expect(state.epoch).toBe(0)
  })
})
