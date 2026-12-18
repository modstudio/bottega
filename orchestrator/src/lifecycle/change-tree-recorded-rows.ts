// concern: lifecycle change tree record selection
/** Reads full project lists or only locally locked recorded changes. */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import type { Project } from '../project/project-read.ts'
import { MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS } from '../project/worktree-directory.ts'
import { observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import type { LifecycleService } from './lifecycle-service.ts'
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

function row(input: {
  project: Project
  change: LifecycleChangeRecord
  resources: LifecycleResourceRecord[]
  destination: Destination
}): ChangeTreeRow | null {
  const tree = input.resources.find((item) => item.kind === 'tree')
  return tree
    ? {
        change: input.change,
        tree,
        projectName: input.project.name,
        projectPath: input.project.path,
        landingBranch: input.project.settings.trunk ?? 'main',
        destination: input.destination,
        children: input.resources.filter((item) => item.parentId === tree.id),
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
      if (candidate && selected(candidate, input.machine, input.selectedOnly)) rows.push(candidate)
    }
    after = page.nextCursor ?? undefined
  } while (after)
  return rows
}

export function lockedChangeIds(projectPath: string): string[] {
  const ids = new Set<string>()
  const treeRoot = realpathOrSpelled(
    resolve(projectPath, ...MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS),
  )
  let inventory: string
  try {
    inventory = worktreeListPorcelainZ(projectPath)
  } catch {
    return []
  }
  for (const found of observedChangeWorktrees(inventory)) {
    if (!found.path.startsWith(`${treeRoot}/`)) continue
    const owner = found.locked && parseChangeTreeLockReason(found.lockReason)
    if (owner) ids.add(owner.changeId)
  }
  return [...ids]
}

function pathResolvesInside(path: string | null, root: string): boolean {
  if (!path) return false
  const resolvedRelative = relative(
    realpathOrSpelled(resolve(root)),
    realpathOrSpelled(resolve(path)),
  )
  return (
    resolvedRelative !== '..' &&
    !resolvedRelative.startsWith(`..${sep}`) &&
    !isAbsolute(resolvedRelative)
  )
}

export async function lockedProjectChangeRows(input: {
  project: Project
  changeIds: readonly string[]
  selector: string | undefined
  machine?: string
  selectedOnly: boolean
  service: LifecycleService
  destination: Destination
}): Promise<ChangeTreeRow[]> {
  const rows: ChangeTreeRow[] = []
  for (const changeId of input.changeIds) {
    const change = await input.service.get(changeId, input.destination)
    if (change.projectId !== input.project.recordId) continue
    if (!matchesChangeSelector(change, input.selector)) continue
    const candidate = row({
      ...input,
      change,
      resources: await input.service.resources({ changeId }, input.destination),
    })
    if (
      candidate &&
      pathResolvesInside(candidate.tree.path, input.project.path) &&
      selected(candidate, input.machine, input.selectedOnly)
    )
      rows.push(candidate)
  }
  return rows
}
