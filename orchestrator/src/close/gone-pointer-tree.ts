// concern: gone-pointer run tree close-out
/** Decides a run tree that is no longer a git checkout, and archives it only when told to. */

import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { archiveDirectoryByPath } from '../cleanup/stray-worktree-inventory.ts'
import { gitOk } from '../git/git-environment.ts'
import { runTreeHolderDecision } from '../lifecycle/may-release.ts'
import type { RunTreeHolderFact } from '../lifecycle/run-tree-holder.ts'
import { recipeTreeName } from '../recipe/recipe-lifecycle.ts'
import { observeGoneTreeWork } from '../worktree/gone-tree-work.ts'
import {
  markerTreeOwnership,
  ORCH_RUN_MARKER,
  readWorktreeMarker,
} from '../worktree/worktree-attribution.ts'
import type { CloseOutResult } from './close-out-report.ts'
import { heldDecisionText } from './tree-keep-decision.ts'

export type GonePointerTree = {
  runId: string
  treePath: string
  repoRoot: string
  project: string | null
  branch: string | null
  baseCommit: string | null
  conversationIds: readonly string[]
  sharerRunIds: readonly string[]
}

type GoneVerdict = 'not-gone' | 'gone' | { unreadable: string }

/** The tree's marker names this conversation, yet git neither lists it nor reads it as a checkout. */
function goneVerdict(tree: GonePointerTree): GoneVerdict {
  if (!existsSync(tree.treePath) || !existsSync(join(tree.treePath, ORCH_RUN_MARKER)))
    return 'not-gone'
  const real = realpathSync(tree.treePath)
  // A tree below its project's main checkout still reads as "inside a work tree" once its own
  // pointer is gone, so the checkout test is whose top level git reports, not whether it reports.
  const toplevel = gitOk(['rev-parse', '--show-toplevel'], tree.treePath)
  if (toplevel !== null && existsSync(toplevel) && realpathSync(toplevel) === real)
    return 'not-gone'
  const marker = readWorktreeMarker(tree.treePath)
  if (marker.state !== 'present') return 'not-gone'
  const ownership = markerTreeOwnership({
    conversationRunIds: tree.conversationIds,
    treeSharerRunIds: tree.sharerRunIds,
    repoRoot: tree.repoRoot,
    marker: { state: 'present', runRecordId: marker.runRecordId, repoRoot: marker.repoRoot },
  })
  if (ownership !== 'owned') return 'not-gone'
  const listed = gitOk(['worktree', 'list', '--porcelain'], tree.repoRoot)
  if (listed === null) return { unreadable: `the worktree listing of ${tree.repoRoot}` }
  return listed
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .some((line) => {
      const candidate = line.slice('worktree '.length)
      return (
        candidate === tree.treePath || (existsSync(candidate) && realpathSync(candidate) === real)
      )
    })
    ? 'not-gone'
    : 'gone'
}

type HeldTree = { runId: string; worktree: string; outcome: 'held'; detail: string }

function heldResult(tree: GonePointerTree, detail: string): HeldTree {
  return { runId: tree.runId, worktree: tree.treePath, outcome: 'held', detail }
}

export type GonePointerPlan =
  | { kind: 'not-gone' }
  | { kind: 'archive' }
  | { kind: 'result'; result: CloseOutResult }

/**
 * What close-out owes a tree whose git pointer is gone. It moves nothing: it reads the tree,
 * answers a hold or a dry-run forecast, or says the tree may be archived at the removal step.
 */
export function gonePointerPlan(tree: GonePointerTree, dryRun: boolean): GonePointerPlan {
  const verdict = goneVerdict(tree)
  if (verdict === 'not-gone') return { kind: 'not-gone' }
  const work = typeof verdict === 'string' ? observeGoneTreeWork(tree) : null
  const fact: RunTreeHolderFact =
    typeof verdict !== 'string'
      ? { kind: 'unreadable', what: verdict.unreadable }
      : work?.kind === 'unreadable'
        ? { kind: 'unreadable', what: work.what }
        : work?.kind === 'uncommitted'
          ? { kind: 'pointer-gone', work: 'uncommitted', files: work.files }
          : { kind: 'pointer-gone', work: 'none' }
  const decision = runTreeHolderDecision([fact])
  if (decision?.kind === 'keep' || decision?.kind === 'stop')
    return {
      kind: 'result',
      result: heldResult(tree, heldDecisionText(tree.treePath, decision)),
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

/** The destructive step, run where a present tree is removed: archive it or hold with the path. */
export function archiveGoneTree(tree: GonePointerTree, planned: boolean): HeldTree | null {
  if (!planned) return null
  const archived = archiveDirectoryByPath({
    project: tree.project ?? 'unregistered',
    root: dirname(tree.treePath),
    path: tree.treePath,
    name: recipeTreeName(tree.treePath),
  })
  if (archived.ok) return null
  const decision = runTreeHolderDecision([
    archived.reason === 'write-failed'
      ? { kind: 'pointer-gone', work: 'archive-unwritable', archivePath: archived.archivePath }
      : { kind: 'unreadable', what: `what the archive refused: ${archived.error}` },
  ])
  return heldResult(
    tree,
    decision?.kind === 'keep' || decision?.kind === 'stop'
      ? `${heldDecisionText(tree.treePath, decision)} (${archived.error})`
      : archived.error,
  )
}
