import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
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
  matchesChangeSelector,
  projectChangeRows,
  selectedChangeTreeRow,
} from './change-tree-recorded-rows.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const change: LifecycleChangeRecord & { taskKey: string } = {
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

test('discovers a change lock from a symlinked checkout', () => {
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
    expect(ids).toEqual([change.id])
  } finally {
    removeGitRepository(worktreePath)
    rmSync(repositoryLink, { force: true })
    removeGitRepository(repository)
  }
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
