// concern: lifecycle change tree record selection
/** Reads recorded project changes and discovers local change-tree locks. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  isPinnedFlow,
  type LifecycleChangeRecord,
  type LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import type { Project } from '../project/project-read.ts'
import { MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS } from '../project/worktree-directory.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { tasklessFlowFinish } from './taskless-flow-finish.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'

type Destination = Parameters<LifecycleService['resources']>[1]

export type ChangeTreeRow = {
  change: LifecycleChangeRecord
  tree: LifecycleResourceRecord
  projectName: string
  projectPath: string
  landingBranch: string
  destination: Destination
  children?: LifecycleResourceRecord[]
  landedFlow?: true
}

export function worktreeForChangeTree(row: ChangeTreeRow): Worktree {
  if (!row.tree.path || !row.tree.branch) throw new Error('tree lifecycle row lacks path or branch')
  return {
    path: row.tree.path,
    branch: row.tree.branch,
    base: '',
    repoRoot: row.projectPath,
    source: 'recipe',
    mintedBranch: row.tree.branch,
  }
}

export function matchesChangeSelector(
  change: Pick<LifecycleChangeRecord, 'id' | 'taskKey'> | undefined,
  selector: string | undefined,
): boolean {
  return !selector || change?.id === selector || change?.taskKey === selector
}

export function selectedChangeTreeRow(input: {
  change: LifecycleChangeRecord
  tree: LifecycleResourceRecord
  machine: string
}): boolean {
  return (
    input.tree.machine === input.machine &&
    (input.tree.desired === 'released' || input.change.outcome !== null)
  )
}

function treeInventory(resources: LifecycleResourceRecord[]) {
  const tree = resources.find((item) => item.kind === 'tree')
  return tree ? { tree, children: resources.filter((item) => item.parentId === tree.id) } : null
}

function row(input: {
  project: Project
  change: LifecycleChangeRecord
  resources: LifecycleResourceRecord[]
  destination: Destination
}): ChangeTreeRow | null {
  const inventory = treeInventory(input.resources)
  return inventory
    ? {
        ...inventory,
        change: input.change,
        projectName: input.project.name,
        projectPath: input.project.path,
        landingBranch: input.project.settings.trunk ?? 'main',
        destination: input.destination,
      }
    : null
}

export async function openFlowTreeRelease(
  row: ChangeTreeRow,
  service: LifecycleService,
  lease = row.change,
) {
  const attempts = await service.attempts({ changeId: row.change.id }, row.destination)
  if (
    row.change.taskKey !== null &&
    !isPinnedFlow(await service.get(row.change.id, row.destination))
  )
    return { kind: 'keep' as const, reason: 'the change has no pinned workflow' }
  if (
    row.change.taskKey !== null &&
    attempts.some(({ stage, status }) => stage === 'land' && status === 'done')
  )
    return { kind: 'landed' as const }
  return tasklessFlowFinish(attempts, lease, Date.now(), row.change.taskKey !== null)
}

async function selectRow(row: ChangeTreeRow, input: Parameters<typeof projectChangeRows>[0]) {
  if (!input.selectedOnly || selectedChangeTreeRow({ ...row, machine: input.machine! })) return true
  if (row.change.number === null || row.tree.machine !== input.machine) return false
  try {
    const finish = await openFlowTreeRelease(row, input.service)
    if (finish.kind !== 'keep') return true
    input.onOpenFlow?.(row, 'keep', finish.reason)
  } catch (cause) {
    // One unreadable flow must not stop the pass for every other tree.
    const detail = cause instanceof Error ? cause.message : String(cause)
    input.onOpenFlow?.(row, 'stop', `its steps could not be read: ${detail}`)
  }
  return false
}

export async function projectChangeRows(input: {
  project: Project
  selector: string | undefined
  machine?: string
  selectedOnly: boolean
  service: LifecycleService
  onOpenFlow?: (row: ChangeTreeRow, kind: 'keep' | 'stop', reason: string) => void
  destination: Destination
}): Promise<ChangeTreeRow[]> {
  const rows: ChangeTreeRow[] = []
  let after: string | undefined
  do {
    const page = await input.service.list(
      { projectId: input.project.recordId, after },
      input.destination,
    )
    for (const change of page.items) {
      if (!matchesChangeSelector(change, input.selector)) continue
      const candidate = row({
        ...input,
        change,
        resources: await input.service.resources({ changeId: change.id }, input.destination),
      })
      if (candidate && (await selectRow(candidate, input))) rows.push(candidate)
    }
    after = page.nextCursor ?? undefined
  } while (after)
  return rows
}

export function lockedChangeWorktrees(projectPath: string): { path: string; changeId: string }[] {
  let inventory: string
  try {
    inventory = worktreeListPorcelainZ(projectPath)
  } catch {
    return []
  }
  return observedChangeWorktrees(inventory).flatMap((found) => {
    const owner = found.locked && parseChangeTreeLockReason(found.lockReason)
    return owner ? [{ path: found.path, changeId: owner.changeId }] : []
  })
}

function projectOwnsWorktreePath(projectPath: string, path: string): boolean {
  const within = relative(realpathOrSpelled(projectPath), realpathOrSpelled(path))
  if (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within)) return true
  let inventory: string
  try {
    inventory = worktreeListPorcelainZ(projectPath)
  } catch {
    return false
  }
  return observedChangeWorktree(inventory, path) !== null
}

function hasLockedChangeWorktreeAtPath(projectPath: string, path: string): boolean {
  const absolute = resolve(path)
  const canonical = realpathOrSpelled(absolute)
  return lockedChangeWorktrees(projectPath).some(
    (tree) => tree.path === absolute || tree.path === canonical,
  )
}

export function changeTreePathProjects(projects: Project[], path: string) {
  const owners = projects.filter((project) => projectOwnsWorktreePath(project.path, path))
  return {
    projects: owners.length ? owners : projects,
    onRefusal(project: Project, error: Error) {
      if (
        (owners.includes(project) && declaredRecordSpace(project.settings)) ||
        hasLockedChangeWorktreeAtPath(project.path, path)
      )
        throw error
    },
  }
}

export function lockedChangeIds(projectPath: string): string[] {
  const treeRoot = realpathOrSpelled(
    resolve(projectPath, ...MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS),
  )
  const ids = lockedChangeWorktrees(projectPath)
    .filter((found) => found.path.startsWith(`${treeRoot}/`))
    .map((found) => found.changeId)
  return [...new Set(ids)]
}
