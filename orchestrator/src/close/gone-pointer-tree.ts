// concern: gone-pointer run tree close-out
/** Decides a run tree that is no longer a git checkout, and archives it only when told to. */

import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { SweepHoldEnd } from '../cleanup/sweep-hold-end.ts'
import { archiveDirectoryByPath } from '../cleanup/worktree-directory-archive.ts'
import { runTreeHolderDecision } from '../lifecycle/may-release.ts'
import type { RunTreeHolderFact } from '../lifecycle/run-tree-holder.ts'
import { inspectDirectoryTree } from '../worktree/directory-tree-inspection.ts'
import { type GoneTreeWork, observeGoneTreeWork } from '../worktree/gone-tree-work.ts'
import { unregisteredTreeExpiry } from '../worktree/unregistered-tree-expiry.ts'
import { unregisteredWorktree } from '../worktree/unregistered-worktree.ts'
import { markerTreeOwnership, readWorktreeMarker } from '../worktree/worktree-attribution.ts'
import type { CloseOutResult } from './close-out-report.ts'
import { heldDecisionText } from './tree-keep-decision.ts'

export type GonePointerTree = {
  runId: string
  treePath: string
  repoRoot: string
  projectName: string
  branch: string | null
  baseCommit: string | null
  conversationIds: readonly string[]
  sharerRunIds: readonly string[]
  lastActivityMs: number
  nowMs?: number
}

type GoneVerdict =
  | { kind: 'not-gone' }
  | { kind: 'gone'; markerOwned: boolean; markerState: 'present' | 'absent' | 'unreadable' }
  | { kind: 'unobservable'; reason: string }

/** The tree's marker names this conversation, yet git neither lists it nor reads it as a checkout. */
function goneVerdict(tree: GonePointerTree): GoneVerdict {
  if (!existsSync(tree.treePath)) return { kind: 'not-gone' }
  const registration = unregisteredWorktree({ projectPath: tree.repoRoot, treePath: tree.treePath })
  if (registration.kind === 'unobservable')
    return { kind: 'unobservable', reason: registration.reason }
  if (registration.kind !== 'unregistered') return { kind: 'not-gone' }
  const marker = readWorktreeMarker(tree.treePath)
  if (marker.state !== 'present')
    return { kind: 'gone', markerOwned: false, markerState: marker.state }
  const ownership = markerTreeOwnership({
    conversationRunIds: tree.conversationIds,
    treeSharerRunIds: tree.sharerRunIds,
    repoRoot: tree.repoRoot,
    marker: { state: 'present', runRecordId: marker.runRecordId, repoRoot: marker.repoRoot },
  })
  if (ownership !== 'owned') return { kind: 'not-gone' }
  return { kind: 'gone', markerOwned: true, markerState: 'present' }
}

type HeldTree = {
  runId: string
  worktree: string
  outcome: 'held'
  detail: string
  retention: SweepHoldEnd
}

function heldResult(tree: GonePointerTree, detail: string, retention: SweepHoldEnd): HeldTree {
  return { runId: tree.runId, worktree: tree.treePath, outcome: 'held', detail, retention }
}

export type GonePointerPlan =
  | { kind: 'not-gone' }
  | { kind: 'archive' }
  | { kind: 'result'; result: CloseOutResult }

function pointerGoneFact(
  tree: GonePointerTree,
  verdict: Extract<GoneVerdict, { kind: 'gone' }>,
  work: GoneTreeWork,
): Extract<RunTreeHolderFact, { kind: 'pointer-gone' }> {
  const inspected = inspectDirectoryTree(tree.treePath)
  const expiry = unregisteredTreeExpiry(
    Math.max(tree.lastActivityMs, inspected.modifiedMs),
    tree.nowMs ?? Date.now(),
  )
  const reason =
    work.kind === 'uncommitted'
      ? `the tree pointer is gone and the tree holds ${work.files} uncommitted ${work.files === 1 ? 'file' : 'files'}`
      : work.kind === 'unreadable'
        ? `the tree pointer is gone and ${work.what} cannot be observed`
        : `the tree pointer is gone and its ownership marker is ${verdict.markerState}`
  return {
    kind: 'pointer-gone',
    work: work.kind,
    ...(work.kind === 'uncommitted' ? { files: work.files } : {}),
    reason,
    expired: expiry.expired,
    expiresAt: expiry.expiresAt,
    archiveNow: verdict.markerOwned && work.kind === 'none',
  }
}

/**
 * What close-out owes a tree whose git pointer is gone. It moves nothing: it reads the tree,
 * answers a hold or a dry-run forecast, or says the tree may be archived at the removal step.
 */
export function gonePointerPlan(tree: GonePointerTree, dryRun: boolean): GonePointerPlan {
  const verdict = goneVerdict(tree)
  if (verdict.kind === 'not-gone') return { kind: 'not-gone' }
  if (verdict.kind === 'unobservable')
    return {
      kind: 'result',
      result: heldResult(tree, `${tree.treePath} retained because ${verdict.reason}`, {
        owner: `failed observation: ${verdict.reason}`,
      }),
    }
  const fact = pointerGoneFact(tree, verdict, observeGoneTreeWork(tree))
  const decision = runTreeHolderDecision([fact])
  if (decision?.kind === 'archive-then-release') {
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
  if (decision?.kind !== 'keep') throw new Error('gone pointer lacked a release decision')
  return {
    kind: 'result',
    result: heldResult(tree, heldDecisionText(tree.treePath, decision), {
      expiresAt: fact.expiresAt,
    }),
  }
}

/** The destructive step, run where a present tree is removed: archive it or hold with the path. */
function archiveGoneTree(
  tree: GonePointerTree,
  planned: boolean,
  archivedAt: (destination: string) => void,
): HeldTree | null {
  if (!planned) return null
  const archived = archiveDirectoryByPath({
    project: tree.projectName,
    projectPath: tree.repoRoot,
    root: dirname(tree.treePath),
    path: tree.treePath,
    name: basename(tree.treePath),
    expectedKind: 'unregistered',
  })
  if (archived.ok) {
    archivedAt(archived.destination)
    return null
  }
  return heldResult(tree, `could not archive ${tree.treePath}: ${archived.error}`, {
    owner: `failed observation: archive failed: ${archived.error}`,
  })
}

function goneArchiveReleaseDetail(
  detail: string,
  treePath: string,
  destination: string | null,
): string {
  return destination ? `archived ${treePath} at ${destination}` : detail
}

/** Carries the archive destination from the ordered hold step into the final release report. */
export function goneTreeArchiver(
  tree: GonePointerTree,
  planned: boolean,
): {
  archive: () => HeldTree | null
  releaseDetail: (detail: string) => string
} {
  let destination: string | null = null
  return {
    archive: () => archiveGoneTree(tree, planned, (path) => (destination = path)),
    releaseDetail: (detail) => goneArchiveReleaseDetail(detail, tree.treePath, destination),
  }
}

/** Prepare the close-out adapter's archive step and absent-tree observation from one plan. */
export function prepareGonePointerCloseOut(
  tree: GonePointerTree,
  dryRun: boolean,
  treeAbsent: boolean,
):
  | { kind: 'result'; result: CloseOutResult }
  | {
      kind: 'proceed'
      archiver: ReturnType<typeof goneTreeArchiver>
      treeMissing: boolean
    } {
  const plan = gonePointerPlan(tree, dryRun)
  if (plan.kind === 'result') return plan
  return {
    kind: 'proceed',
    archiver: goneTreeArchiver(tree, plan.kind === 'archive'),
    treeMissing: treeAbsent || plan.kind === 'archive',
  }
}
