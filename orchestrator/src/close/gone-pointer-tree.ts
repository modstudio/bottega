// concern: gone-pointer run tree close-out
/** Decides a run tree that is no longer a git checkout, and archives it only when told to. */

import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { archiveDirectoryByPath } from '../cleanup/stray-worktree-inventory.ts'
import { inspectDirectoryTree } from '../worktree/directory-tree-inspection.ts'
import { type GoneTreeWork, observeGoneTreeWork } from '../worktree/gone-tree-work.ts'
import { unregisteredTreeExpiry } from '../worktree/unregistered-tree-expiry.ts'
import { unregisteredWorktree } from '../worktree/unregistered-worktree.ts'
import { markerTreeOwnership, readWorktreeMarker } from '../worktree/worktree-attribution.ts'
import type { CloseOutResult } from './close-out-report.ts'

export type GonePointerTree = {
  runId: string
  treePath: string
  repoRoot: string
  branch: string | null
  baseCommit: string | null
  conversationIds: readonly string[]
  sharerRunIds: readonly string[]
  lastActivityMs: number
  nowMs?: number
}

type GoneVerdict = 'not-gone' | { kind: 'gone'; markerOwned: boolean } | { unreadable: string }

/** The tree's marker names this conversation, yet git neither lists it nor reads it as a checkout. */
function goneVerdict(tree: GonePointerTree): GoneVerdict {
  if (!existsSync(tree.treePath)) return 'not-gone'
  const registration = unregisteredWorktree({ projectPath: tree.repoRoot, treePath: tree.treePath })
  if (!registration.unregistered)
    return registration.reason.startsWith('the worktree listing')
      ? { unreadable: registration.reason }
      : 'not-gone'
  const marker = readWorktreeMarker(tree.treePath)
  if (marker.state !== 'present') return { kind: 'gone', markerOwned: false }
  const ownership = markerTreeOwnership({
    conversationRunIds: tree.conversationIds,
    treeSharerRunIds: tree.sharerRunIds,
    repoRoot: tree.repoRoot,
    marker: { state: 'present', runRecordId: marker.runRecordId, repoRoot: marker.repoRoot },
  })
  if (ownership !== 'owned') return 'not-gone'
  return { kind: 'gone', markerOwned: true }
}

type HoldEnd = { owner: string; expiresAt?: never } | { expiresAt: string; owner?: never }
type HeldTree = {
  runId: string
  worktree: string
  outcome: 'held'
  detail: string
  retention: HoldEnd
}

function heldResult(tree: GonePointerTree, detail: string, retention: HoldEnd): HeldTree {
  return { runId: tree.runId, worktree: tree.treePath, outcome: 'held', detail, retention }
}

export type GonePointerPlan =
  | { kind: 'not-gone' }
  | { kind: 'archive' }
  | { kind: 'result'; result: CloseOutResult }

function expiringGoneTreePlan(
  tree: GonePointerTree,
  work: GoneTreeWork | null,
  dryRun: boolean,
): GonePointerPlan {
  const inspected = inspectDirectoryTree(tree.treePath)
  const expiry = unregisteredTreeExpiry(
    Math.max(tree.lastActivityMs, inspected.modifiedMs),
    tree.nowMs ?? Date.now(),
  )
  if (!expiry.expired) {
    const markerState = readWorktreeMarker(tree.treePath).state
    const reason =
      work?.kind === 'uncommitted'
        ? `${work.files} uncommitted ${work.files === 1 ? 'file' : 'files'}; commit or archive the files the tree still holds`
        : work?.kind === 'unreadable'
          ? work.what
          : `ownership marker is ${markerState}`
    return {
      kind: 'result',
      result: heldResult(
        tree,
        `${tree.treePath} retained because ${reason}; expires ${expiry.expiresAt}`,
        {
          expiresAt: expiry.expiresAt,
        },
      ),
    }
  }
  if (!dryRun) return { kind: 'archive' }
  return {
    kind: 'result',
    result: {
      runId: tree.runId,
      worktree: tree.treePath,
      outcome: 'released',
      detail: `would archive ${tree.treePath}, whose git pointer is gone, then reclaim it`,
    },
  }
}

/**
 * What close-out owes a tree whose git pointer is gone. It moves nothing: it reads the tree,
 * answers a hold or a dry-run forecast, or says the tree may be archived at the removal step.
 */
export function gonePointerPlan(tree: GonePointerTree, dryRun: boolean): GonePointerPlan {
  const verdict = goneVerdict(tree)
  if (verdict === 'not-gone') return { kind: 'not-gone' }
  const work = 'kind' in verdict ? observeGoneTreeWork(tree) : null
  if ('unreadable' in verdict)
    return {
      kind: 'result',
      result: heldResult(tree, `${tree.treePath} retained because ${verdict.unreadable}`, {
        owner: `failed observation: ${verdict.unreadable}`,
      }),
    }
  if (verdict.markerOwned && work?.kind === 'none') {
    if (!dryRun) return { kind: 'archive' }
    return {
      kind: 'result',
      result: {
        runId: tree.runId,
        worktree: tree.treePath,
        outcome: 'released',
        detail: `would archive ${tree.treePath}, whose git pointer is gone, then reclaim it`,
      },
    }
  }
  return expiringGoneTreePlan(tree, work, dryRun)
}

/** The destructive step, run where a present tree is removed: archive it or hold with the path. */
export function archiveGoneTree(tree: GonePointerTree, planned: boolean): HeldTree | null {
  if (!planned) return null
  const archived = archiveDirectoryByPath({
    project: basename(tree.repoRoot) || 'unregistered',
    root: dirname(tree.treePath),
    path: tree.treePath,
    name: basename(tree.treePath),
  })
  if (archived.ok) return null
  return heldResult(tree, `could not archive ${tree.treePath}: ${archived.error}`, {
    owner: `failed archive: ${archived.error}`,
  })
}
