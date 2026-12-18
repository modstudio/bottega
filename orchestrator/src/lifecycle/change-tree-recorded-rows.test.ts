import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import {
  lockedChangeIds,
  lockedProjectChangeRows,
  matchesChangeSelector,
  projectChangeRows,
  selectedChangeTreeRow,
} from './change-tree-recorded-rows.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const change: LifecycleChangeRecord = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2088',
  attempt: 1,
  mode: 'default',
  currentStage: null,
  outcome: 'done',
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: 2,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}

const tree: LifecycleResourceRecord = {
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

test('row selection leaves open and foreign-machine trees untouched', () => {
  expect(
    selectedChangeTreeRow({
      change: { ...change, outcome: null },
      tree: { ...tree, desired: 'present' },
      machine: 'machine',
    }),
  ).toBe(false)
  expect(selectedChangeTreeRow({ change, tree, machine: 'another-machine' })).toBe(false)
  expect(selectedChangeTreeRow({ change, tree, machine: 'machine' })).toBe(true)
})

test('one selector matcher accepts a change id or task key', () => {
  expect(matchesChangeSelector(change, undefined)).toBeTrue()
  expect(matchesChangeSelector(change, change.id)).toBeTrue()
  expect(matchesChangeSelector(change, change.taskKey)).toBeTrue()
  expect(matchesChangeSelector(change, 'DEV-other')).toBeFalse()
})

test('a project without a readable Git inventory has no locked change ids', () => {
  expect(lockedChangeIds('/missing/project')).toEqual([])
})

test(`a switched-off project reads only changes named by local ${PLATFORM_NAME} worktree locks`, async () => {
  const repository = gitRepository('locked-change-row')
  const repositoryLink = `${repository}-link`
  const worktreePath = join(repository, '.claude', 'worktrees', `orch-${change.id}`)
  try {
    symlinkSync(repository, repositoryLink)
    mkdirSync(join(repository, '.claude', 'worktrees'), { recursive: true })
    git(repository, 'worktree', 'add', '--detach', worktreePath, 'HEAD')
    git(
      repository,
      'worktree',
      'lock',
      '--reason',
      `${PLATFORM_SLUG} ${change.id} e2`,
      worktreePath,
    )
    const ids = lockedChangeIds(repositoryLink)
    const calls: string[] = []
    const service = {
      get: async (id: string) => {
        calls.push(`get:${id}`)
        return change
      },
      resources: async () => {
        calls.push('resources')
        return [{ ...tree, path: worktreePath }]
      },
    } as unknown as LifecycleService
    const rows = await lockedProjectChangeRows({
      project: { name: 'off', path: repositoryLink, recordId: 'project', settings: {} } as never,
      changeIds: ids,
      selector: change.taskKey,
      machine: 'machine',
      selectedOnly: true,
      service,
      destination: { destinationSpaceId: 'space' },
    })
    expect(ids).toEqual([change.id])
    expect(calls).toEqual([`get:${change.id}`, 'resources'])
    expect(rows[0]?.tree.path).toBe(worktreePath)
  } finally {
    removeGitRepository(worktreePath)
    rmSync(repositoryLink, { force: true })
    removeGitRepository(repository)
  }
})

test('a locked change from another project is skipped before its resources are read', async () => {
  let resourcesRead = false
  const service = {
    get: async () => ({ ...change, projectId: 'foreign-project' }),
    resources: async () => {
      resourcesRead = true
      return [tree]
    },
  } as unknown as LifecycleService
  const rows = await lockedProjectChangeRows({
    project: { name: 'local', path: '/project', recordId: 'project', settings: {} } as never,
    changeIds: [change.id],
    selector: undefined,
    selectedOnly: false,
    service,
    destination: { destinationSpaceId: 'space' },
  })
  expect(rows).toEqual([])
  expect(resourcesRead).toBeFalse()
})

test('a locked change whose recorded tree resolves outside the project is skipped', async () => {
  const service = {
    get: async () => change,
    resources: async () => [{ ...tree, path: '/other/project/tree' }],
  } as unknown as LifecycleService
  const rows = await lockedProjectChangeRows({
    project: { name: 'local', path: '/project', recordId: 'project', settings: {} } as never,
    changeIds: [change.id],
    selector: undefined,
    selectedOnly: false,
    service,
    destination: { destinationSpaceId: 'space' },
  })
  expect(rows).toEqual([])
})

test('#2088 full project rows retain their recorded project path', async () => {
  const service = {
    list: async () => ({ items: [change], nextCursor: null }),
    resources: async () => [tree],
  } as unknown as LifecycleService
  const rows = await projectChangeRows({
    project: {
      name: 'retired',
      path: '/retired/project',
      recordId: 'project',
      settings: { trunk: 'main' },
    } as never,
    selector: undefined,
    machine: 'machine',
    selectedOnly: true,
    service,
    destination: { destinationSpaceId: 'space' },
  })
  expect(rows[0]?.projectPath).toBe('/retired/project')
  expect(rows[0]?.tree.path).toBe('/retired/project/.claude/worktrees/change')
})
