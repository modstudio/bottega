// concern: expiring close-out of a present tree whose ownership marker cannot be read

import { basename, dirname } from 'node:path'
import { archiveDirectoryByPath } from '../cleanup/worktree-directory-archive.ts'
import type { SweepHoldEnd } from '../cleanup/sweep-hold-end.ts'
import { inspectDirectoryTree } from '../worktree/directory-tree-inspection.ts'
import { unregisteredTreeExpiry } from '../worktree/unregistered-tree-expiry.ts'
import { unregisteredWorktree } from '../worktree/unregistered-worktree.ts'
import { inspectTreeOwnership } from '../worktree/worktree-attribution.ts'
import type { CloseOutResult } from './close-out-report.ts'

type HeldTree = CloseOutResult & { outcome: 'held'; retention: SweepHoldEnd }

export type UnknownOwnershipTree = {
  runId: string
  treePath: string
  repoRoot: string
  projectName: string
  sharerRunIds: readonly string[]
  lastActivityMs: number
  nowMs?: number
}

export type UnknownOwnershipPlan =
  | { kind: 'ordinary' }
  | { kind: 'result'; result: CloseOutResult }
  | { kind: 'archive'; archiver: UnknownOwnershipArchiver }

type UnknownOwnershipArchiver = {
  treeMissing: true
  archive: () => HeldTree | null
  releaseDetail: (detail: string) => string
  dryRunResult: () => CloseOutResult | null
}

export function prepareUnknownOwnershipCloseOut(input: {
  tree: UnknownOwnershipTree
  treeMissing: boolean
  conversationIds: readonly string[]
  sharerRunIds: readonly string[]
  dryRun: boolean
}): UnknownOwnershipPlan {
  if (input.treeMissing) return { kind: 'ordinary' }
  return unknownOwnershipPlan(
    input.tree,
    inspectTreeOwnership(
      input.tree.treePath,
      input.tree.repoRoot,
      input.conversationIds,
      input.sharerRunIds,
    ),
    input.dryRun,
  )
}

function held(tree: UnknownOwnershipTree, detail: string, retention: SweepHoldEnd): HeldTree {
  return { runId: tree.runId, worktree: tree.treePath, outcome: 'held', detail, retention }
}

/** The run gives up a tree that is not its own; the tree and its branch stay where they are. */
export function forgottenTreeResult(
  runId: string,
  treePath: string,
  dryRun: boolean,
): CloseOutResult {
  return {
    runId,
    worktree: treePath,
    outcome: 'forgotten',
    detail: dryRun
      ? `would forget attached tree ${treePath}; tree and branch would be left in place`
      : `attached tree ${treePath} is not this run's; pointer cleared, tree left in place`,
  }
}

function unknownOwnershipPlan(
  tree: UnknownOwnershipTree,
  ownership: 'owned' | 'attached' | 'unknown',
  dryRun: boolean,
): UnknownOwnershipPlan {
  if (ownership === 'owned') return { kind: 'ordinary' }
  if (ownership === 'attached')
    return {
      kind: 'result',
      result: forgottenTreeResult(tree.runId, tree.treePath, dryRun),
    }

  const registration = unregisteredWorktree({ projectPath: tree.repoRoot, treePath: tree.treePath })
  if (registration.kind === 'foreign')
    return {
      kind: 'result',
      result: held(tree, `${tree.treePath} is owned by repository ${registration.repositoryPath}`, {
        owner: `repository ${registration.repositoryPath}`,
      }),
    }
  // A standalone clone is a live pointer git does not list; it expires like a registered tree.
  if (registration.kind !== 'registered' && registration.kind !== 'live-pointer')
    return {
      kind: 'result',
      result: held(
        tree,
        `ownership of ${tree.treePath} could not be established because ${registration.kind === 'unregistered' ? 'git no longer registers it' : registration.reason}`,
        {
          owner:
            registration.kind === 'unregistered'
              ? 'failed observation: tree registration changed during close-out'
              : `failed observation: ${registration.reason}`,
        },
      ),
    }
  const inspected = inspectDirectoryTree(tree.treePath)
  if (inspected.reason)
    return {
      kind: 'result',
      result: held(
        tree,
        `ownership of ${tree.treePath} could not be established; ${inspected.reason}`,
        {
          owner: `failed observation: ${inspected.reason}`,
        },
      ),
    }
  const expiry = unregisteredTreeExpiry(
    Math.max(tree.lastActivityMs, inspected.modifiedMs),
    tree.nowMs ?? Date.now(),
  )
  if (!expiry.expired)
    return {
      kind: 'result',
      result: held(
        tree,
        `ownership of ${tree.treePath} could not be established; expires ${expiry.expiresAt}`,
        { expiresAt: expiry.expiresAt },
      ),
    }

  let destination: string | null = null
  const archive = (): HeldTree | null => {
    if (dryRun) return null
    const result = archiveDirectoryByPath({
      project: tree.projectName,
      projectPath: tree.repoRoot,
      root: dirname(tree.treePath),
      path: tree.treePath,
      name: basename(tree.treePath),
      expectedKind: registration.kind,
    })
    if (!result.ok)
      return held(tree, `could not archive ${tree.treePath}: ${result.error}`, {
        owner: `failed observation: archive failed: ${result.error}`,
      })
    destination = result.destination
    return null
  }
  return {
    kind: 'archive',
    archiver: {
      treeMissing: true,
      archive,
      releaseDetail: (detail) =>
        destination ? `archived ${tree.treePath} at ${destination}` : detail,
      dryRunResult: () =>
        dryRun
          ? {
              runId: tree.runId,
              worktree: tree.treePath,
              outcome: 'released',
              detail: `would archive ${tree.treePath}, then reclaim it`,
            }
          : null,
    },
  }
}
