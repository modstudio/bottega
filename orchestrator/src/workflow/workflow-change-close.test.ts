import { expect, spyOn, test } from 'bun:test'
import {
  LIFECYCLE_CLOSE_OUTCOMES,
  type LifecycleChangeRecord,
  type LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { installTaskListReaders } from '../../test/fixtures/task-reader.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import * as gitEnvironment from '../git/git-environment.ts'
import { machineId } from '../record/machine-identity.ts'
import { closeFinishedChanges, recordedDisposal } from './workflow-change-close.ts'

const change = { createdAt: '2026-12-29T00:00:00.000Z' } as LifecycleChangeRecord
const disposal = {
  branch: 'work',
  reason: 'abandoned',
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
      worktree: { create_through_change: true },
    }),
  )
})

test.each(LIFECYCLE_CLOSE_OUTCOMES)(
  'the close pass records %s after the tree and branch are gone',
  async (outcome) => {
    const d = database()
    const state: LifecycleChangeRecord = {
      id: newRecordId(),
      projectId,
      taskKey,
      attempt: 1,
      mode: 'default',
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
    if (outcome === 'abandoned')
      d.query(`
        INSERT INTO branch_disposal
          (record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at)
        VALUES (?,?,'work','tip',?,'abandoned','unused branch','refs/archive/work','2027-02-01','operator',?)
      `).run(newRecordId(), projectId, taskKey, disposal.disposed_at)

    const git = spyOn(gitEnvironment, 'observeGitRef').mockReturnValue({ outcome: 'absent' })
    const revertTaskReader = installTaskListReaders({
      list: async () => [
        {
          key: taskKey,
          record_id: 'task',
          project: 'fixture',
          status: outcome === 'done' ? 'done' : 'open',
          status_category: outcome === 'done' ? 'done' : 'open',
          title: null,
          parent_key: null,
          source: 'local',
          last_seen: null,
          body: null,
          opened_at: null,
        },
      ],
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
      listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
      getLifecycleChange: async () => ({ ...state }),
      takeLifecycleLease: async (_id, { session, machine }) => {
        state.epoch++
        state.ownerSession = session
        state.ownerMachine = machine
        state.leaseUntil = new Date(Date.now() + 60_000).toISOString()
        return { epoch: state.epoch, leaseUntil: state.leaseUntil }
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
      const lines: string[] = []
      const options = {
        database: d,
        session: 'caller',
        taskKey,
        print: (line: string) => lines.push(line),
      }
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
    } finally {
      git.mockRestore()
      revertTaskReader()
      installRecordApiClient(null)
      d.close()
    }
  },
)
