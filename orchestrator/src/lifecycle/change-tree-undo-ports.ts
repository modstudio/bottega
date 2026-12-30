// concern: recovering and compensating one change-tree setup

import type {
  LifecycleAttemptRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { git } from '../git/git-environment.ts'
import type { ResolvedWorktreeTool } from '../project/projects.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { treeSetupOwner } from '../recipe/recipe-snapshot.ts'
import { removeWorktreeDirectory } from '../worktree/worktree-directory-removal.ts'
import { removeBranch } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { undoChangeTree } from './change-tree-undo.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { adoptDecision, type ChangeTreeIdentity, type ObservedWorktree } from './tree-identity.ts'

function legacyBase(worktree: Worktree): string | undefined {
  return git(['reflog', 'show', '--format=%H|%gs', 'HEAD'], worktree.path)
    .split('\n')
    .at(-1)
    ?.match(/^([a-f0-9]+)\|$/)?.[1]
}

function maySkipSnapshotlessUndo(input: {
  worktree: Worktree
  projectName: string
  tool: ResolvedWorktreeTool | null
}) {
  try {
    const baseRef = legacyBase(input.worktree)
    if (!input.tool?.recipePath || !baseRef) return false
    const { recipe } = loadRecipeAtBase({
      ...input.tool,
      recipePath: input.tool.recipePath,
      baseRef,
      repoRoot: input.worktree.repoRoot,
      projectName: input.projectName,
    })
    return !recipe.pre?.length
  } catch {
    return false
  }
}

export async function undoSetup(input: {
  service: LifecycleService
  destination: Parameters<LifecycleService['get']>[1]
  runId: string
  worktree: Worktree
  resource: LifecycleResourceRecord
  ownerSession: string
  tool: ResolvedWorktreeTool | null
  projectName: string
  setupRemedy?(path: string): Promise<string>
  previous: LifecycleAttemptRecord | null
}): Promise<void> {
  const { service, destination, resource, worktree, previous } = input
  const hasSnapshot = Boolean(treeSetupOwner(worktree.path)?.has_snapshot)
  const snapshotless = !!input.tool?.recipePath && !hasSnapshot && !!previous
  if (snapshotless && !maySkipSnapshotlessUndo(input))
    throw new Error(
      `change tree ${worktree.path} kept: the earlier setup has no recipe snapshot and its base does not establish that no pre step ran${input.setupRemedy ? `; ${await input.setupRemedy(worktree.path)}` : ''}`,
    )
  const children = (await service.resources({ changeId: resource.changeId }, destination)).filter(
    (child) => child.parentId === resource.id,
  )
  await undoChangeTree({
    worktree,
    children,
    treeId: resource.id,
    projectRoot: worktree.repoRoot,
    changeId: resource.changeId,
    runRecipe: !input.tool?.recipePath || hasSnapshot,
    observe: async (child) => {
      await service.writeResourceObservation(
        child.id,
        {
          session: input.ownerSession,
          epoch: resource.epoch,
          machine: resource.machine,
          observed: 'absent',
          desired: 'released',
        },
        destination,
      )
    },
  })
}

export function removeFailedChangeTree(input: {
  identity: ChangeTreeIdentity
  repoRoot: string
  observed: ObservedWorktree | null
  base: string
  existingBranch: boolean
}) {
  const { identity, repoRoot, observed } = input
  if (!observed?.branch || adoptDecision(identity, observed).kind !== 'adopt')
    throw new Error(`could not verify ownership of ${identity.path} for failed setup cleanup`)
  const result = removeWorktreeDirectory({
    repoRoot,
    path: identity.path,
    locked: 'override',
    requireClean: false,
  })
  if (!result.ok) throw new Error(result.message)
  if (result.pending) console.error(`pending deletion of ${result.pending}: ${result.reason}`)
  if (!input.existingBranch) removeBranch(repoRoot, identity.branch, input.base)
}
