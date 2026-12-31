import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { unpinnedFlow } from '../../test/fixtures/record-api-lifecycle.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { machineId } from '../record/machine-identity.ts'
import { claimRecipePortBlock } from '../resources/resource-claims.ts'
import { changeTreeToken } from './change-tree-child-name.ts'
import { releaseChangeTreePortBlock } from './change-tree-teardown.ts'

export const change: KeyedLifecycleChangeRecord = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2088',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: null,
  outcome: 'done',
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: 2,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}
export const tree: LifecycleResourceRecord = {
  id: 'tree',
  changeId: change.id,
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: '/retired/project/.claude/worktrees/change',
  branch: 'DEV-2088-change',
  desired: 'released',
  observed: 'present',
  observedAt: null,
  epoch: 2,
  undo: null,
  createdAt: change.createdAt,
  updatedAt: change.updatedAt,
}

export async function withRequestedRelease(
  run: (fixture: {
    repository: string
    path: string
    projectId: string
    children: () => LifecycleResourceRecord[]
    tree: () => LifecycleResourceRecord
    interruptTeardown: (interrupt: boolean) => void
  }) => Promise<void>,
  flow?:
    | 'finished'
    | 'open'
    | 'requested'
    | 'never-started'
    | 'unreadable'
    | 'dirty'
    | 'unpushed'
    | 'opened-during-lease',
) {
  const repository = gitRepository('requested-release')
  const path = `${repository}-tree`
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = 'requested-release-test'
  const projectId = addProject(`requested-release-${crypto.randomUUID()}`, repository)
  db()
    .query('UPDATE project SET settings=? WHERE record_id=?')
    .run(
      JSON.stringify({
        trunk: 'main',
        space: 'space-a',
      }),
      projectId,
    )
  const changeRecord: LifecycleChangeRecord = {
    ...change,
    id: crypto.randomUUID(),
    projectId,
    outcome: null,
    ...(flow ? { number: 7, taskKey: null, currentStage: 'explore' } : {}),
    ...(flow === 'never-started' ? { ownerSession: 'gone', leaseUntil: change.createdAt } : {}),
  }
  const treeRecord: LifecycleResourceRecord = {
    ...tree,
    id: '01a28041-4421-7695-a32d-19939cef0d68',
    changeId: changeRecord.id,
    machine: machineId(),
    path,
    desired: 'present',
  }
  const child: LifecycleResourceRecord = {
    ...treeRecord,
    id: 'ports-child',
    parentId: treeRecord.id,
    kind: 'ports',
    path: null,
    branch: null,
  }
  const children = flow ? flowChildren(child, repository) : [child]
  let stepOpen = flow === 'open' || flow === 'requested'
  const step = () => {
    if (flow === 'unreadable') throw new Error('history unavailable')
    return {
      id: 'flow-step',
      stage: 'explore',
      status: stepOpen ? 'running' : 'done',
      endedAt: stepOpen ? null : new Date().toISOString(),
    } as LifecycleAttemptRecord
  }
  let interrupted = false
  try {
    git(repository, 'update-ref', 'refs/remotes/origin/main', git(repository, 'rev-parse', 'HEAD'))
    git(repository, 'worktree', 'add', '-b', treeRecord.branch!, path)
    git(repository, 'worktree', 'lock', '--reason', `${PLATFORM_SLUG} ${changeRecord.id} e2`, path)
    installRequestedReleaseClient({
      changeRecord,
      treeRecord,
      children,
      step: flow && flow !== 'never-started' ? step : undefined,
      interrupted: () => interrupted,
      onLease: () => {
        if (flow === 'opened-during-lease') stepOpen = true
      },
    })
    await run({
      repository,
      path,
      projectId,
      children: () => children,
      tree: () => treeRecord,
      interruptTeardown: (interrupt) => {
        interrupted = interrupt
      },
    })
  } finally {
    installRecordApiClient(createMemoryRecordApiClient())
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    if (flow) {
      releaseChangeTreePortBlock(treeRecord.id, 'change-reconcile:teardownChildren')
      db().query('DELETE FROM branch_disposal WHERE project_record_id=?').run(projectId)
    }
    db().query('DELETE FROM project WHERE record_id=?').run(projectId)
    removeGitRepository(path)
    removeGitRepository(repository)
  }
}
function installRequestedReleaseClient(input: {
  changeRecord: LifecycleChangeRecord
  treeRecord: LifecycleResourceRecord
  children: LifecycleResourceRecord[]
  step?: () => LifecycleAttemptRecord
  interrupted: () => boolean
  onLease: () => void
}) {
  const { changeRecord, treeRecord, children, step, interrupted, onLease } = input
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
    }),
    listLifecycleChanges: async ({ projectId: requested }) => ({
      items: requested === changeRecord.projectId ? [{ ...changeRecord }] : [],
      nextCursor: null,
    }),
    getLifecycleChange: async () => ({ ...changeRecord, ...unpinnedFlow }),
    listLifecycleAttempts: async () => ({ items: step ? [step()] : [], nextCursor: null }),
    listLifecycleResources: async () => ({ items: [treeRecord, ...children], nextCursor: null }),
    listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
    writeLifecycleAttempt: async () => step!(),
    takeLifecycleLease: async (_id, { session, machine }) => {
      onLease()
      const leaseUntil = new Date(Date.now() + 60_000).toISOString()
      Object.assign(changeRecord, { ownerSession: session, ownerMachine: machine, leaseUntil })
      return { epoch: changeRecord.epoch, leaseUntil }
    },
    releaseLifecycleLease: async () => {
      Object.assign(changeRecord, { ownerSession: null, ownerMachine: null, leaseUntil: null })
      return { released: true }
    },
    writeLifecycleResourceObservation: async (id, { desired, observed }) => {
      const child = children.find((resource) => resource.id === id)
      if (child) {
        if (interrupted()) throw new Error('child observation interrupted')
        Object.assign(child, { desired: desired ?? child.desired, observed })
        return child
      }
      Object.assign(treeRecord, { desired: desired ?? treeRecord.desired, observed })
      return treeRecord
    },
  })
}

function flowChildren(child: LifecycleResourceRecord, repository: string) {
  const children = [child]
  const name = 'taskless-flow.sqlite'
  const database = new Database(join(repository, name))
  database.exec('CREATE TABLE fixture (value TEXT)')
  database.close()
  children.push({
    ...child,
    id: 'database-child',
    kind: 'database',
    name,
    undo: { engine: 'sqlite', name },
  })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    probe: 1,
    projectRecordId: null,
  })
  claimRecipePortBlock(db(), {
    rootRunId: runId,
    runId,
    projectId: null,
    claimedAt: new Date().toISOString(),
    band: { start: 24_800, end: 24_820 },
    label: changeTreeToken(child.parentId!),
    probe: () => true,
  })

  return children
}
