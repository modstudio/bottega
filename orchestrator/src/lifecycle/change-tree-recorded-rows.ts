// concern: lifecycle change tree record selection
/** Reads recorded project changes and discovers local change-tree locks. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import type { Project } from '../project/project-read.ts'
import { MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS } from '../project/worktree-directory.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'
import { type OrphanReport, unkeyedFlowReport } from './unkeyed-flow-report.ts'

type Destination = Parameters<LifecycleService['resources']>[1]

export type ChangeTreeRow = {
  change: KeyedLifecycleChangeRecord
  tree: LifecycleResourceRecord
  projectName: string
  projectPath: string
  landingBranch: string
  destination: Destination
  children?: LifecycleResourceRecord[]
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
  change: KeyedLifecycleChangeRecord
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

async function addUnkeyedTree(
  input: Pick<Parameters<typeof projectChangeRows>[0], 'unkeyedTrees' | 'service' | 'destination'>,
  changeId: string,
) {
  if (!input.unkeyedTrees) return
  const resources = await input.service.resources({ changeId }, input.destination)
  const inventory = treeInventory(resources)
  if (inventory) input.unkeyedTrees.push(inventory)
}

function row(input: {
  project: Project
  change: KeyedLifecycleChangeRecord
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

function selected(candidate: ChangeTreeRow, machine: string | undefined, selectedOnly: boolean) {
  return !selectedOnly || selectedChangeTreeRow({ ...candidate, machine: machine! })
}

export async function projectChangeRows(input: {
  project: Project
  selector: string | undefined
  machine?: string
  selectedOnly: boolean
  service: LifecycleService
  unkeyedReports?: Map<string, OrphanReport>
  unkeyedTrees?: Pick<ChangeTreeRow, 'tree' | 'children'>[]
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
      if (change.taskKey === null) {
        input.unkeyedReports?.set(change.id, unkeyedFlowReport(change))
        await addUnkeyedTree(input, change.id)
        continue
      }
      const candidate = row({
        ...input,
        change: { ...change, taskKey: change.taskKey },
        resources: await input.service.resources({ changeId: change.id }, input.destination),
      })
      if (candidate && selected(candidate, input.machine, input.selectedOnly)) rows.push(candidate)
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
