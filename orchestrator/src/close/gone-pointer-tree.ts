// concern: gone-pointer run tree close-out
/** Archives a run tree that is no longer a git checkout, or holds it with the holder named. */

import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { archiveRunTreeDirectory } from '../cleanup/stray-worktree-inventory.ts'
import { gitOk } from '../git/git-environment.ts'
import { type MayReleaseDecision, runTreeHolderDecision } from '../lifecycle/may-release.ts'
import type { RunTreeHolderFact } from '../lifecycle/run-tree-holder.ts'
import { observeGoneTreeWork } from '../worktree/gone-tree-work.ts'
import {
  ORCH_RUN_MARKER,
  readWorktreeMarker,
  treeOwnership,
} from '../worktree/worktree-attribution.ts'
import { absentTreeCloseOut } from './absent-tree-close-out.ts'
import type { CloseOutResult } from './close-out-report.ts'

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

/** The tree's marker names this conversation, yet git neither lists it nor reads it as a checkout. */
function isGonePointerTree(tree: GonePointerTree): boolean {
  if (!existsSync(tree.treePath) || !existsSync(join(tree.treePath, ORCH_RUN_MARKER))) return false
  if (gitOk(['rev-parse', '--is-inside-work-tree'], tree.treePath) === 'true') return false
  const marker = readWorktreeMarker(tree.treePath)
  if (marker.state !== 'present') return false
  const owned =
    treeOwnership({
      conversationRunIds: tree.conversationIds,
      treeSharerRunIds: tree.sharerRunIds,
      repoRoot: tree.repoRoot,
      checkout: true,
      marker: { state: 'present', runRecordId: marker.runRecordId, repoRoot: marker.repoRoot },
    }) === 'owned'
  if (!owned) return false
  const real = realpathSync(tree.treePath)
  const listed = gitOk(['worktree', 'list', '--porcelain'], tree.repoRoot) ?? ''
  return !listed
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .some((line) => {
      const candidate = line.slice('worktree '.length)
      return (
        candidate === tree.treePath || (existsSync(candidate) && realpathSync(candidate) === real)
      )
    })
}

function holdText(treePath: string, decision: MayReleaseDecision): string {
  if (decision.kind === 'release' || decision.kind === 'archive-then-release')
    return `${treePath} is held`
  return `${treePath} is held: ${decision.reason}; to clear: ${decision.remedy}`
}

/** What close-out does with a gone-pointer tree: archive it in place, or answer with a hold. */
function goneTreeCloseOut(
  tree: GonePointerTree,
  dryRun: boolean,
): { kind: 'archived' } | { kind: 'result'; result: CloseOutResult } {
  const held = (decision: MayReleaseDecision): { kind: 'result'; result: CloseOutResult } => ({
    kind: 'result',
    result: {
      runId: tree.runId,
      worktree: tree.treePath,
      outcome: 'held',
      detail: holdText(tree.treePath, decision),
    },
  })
  const work = observeGoneTreeWork(tree)
  const fact: RunTreeHolderFact =
    work.kind === 'unreadable'
      ? { kind: 'unreadable', what: work.what }
      : work.kind === 'uncommitted'
        ? { kind: 'pointer-gone', work: 'uncommitted', files: work.files }
        : { kind: 'pointer-gone', work: 'none' }
  const decision = runTreeHolderDecision([fact])
  if (decision?.kind !== 'archive-then-release') return held(decision!)
  if (dryRun)
    return {
      kind: 'result',
      result: {
        runId: tree.runId,
        worktree: tree.treePath,
        outcome: 'released',
        detail: `would archive ${tree.treePath}, whose git pointer is gone, then reclaim it`,
      },
    }
  const archived = archiveRunTreeDirectory({
    project: tree.project ?? 'unregistered',
    treePath: tree.treePath,
  })
  if (archived.ok) return { kind: 'archived' }
  return held(
    runTreeHolderDecision([
      { kind: 'pointer-gone', work: 'archive-unwritable', archivePath: archived.archivePath },
    ])!,
  )
}

type AbsentTreeInput = Parameters<typeof absentTreeCloseOut>[0]

/**
 * The absent-tree answer, after first archiving a tree whose git pointer is gone: once the
 * directory is archived the ordinary absent path reclaims the run's recorded identity.
 */
export function absentTreeCloseOutArchivingGone(
  input: AbsentTreeInput,
  owner: Omit<GonePointerTree, 'runId' | 'treePath' | 'repoRoot' | 'project'>,
): { absent: boolean; repoRoot: string | null; result: CloseOutResult | null } {
  const first = absentTreeCloseOut(input)
  if (first.absent || !first.repoRoot) return first
  const tree: GonePointerTree = {
    ...owner,
    runId: input.runId,
    treePath: input.treePath,
    repoRoot: first.repoRoot,
    project: input.repo,
  }
  if (!isGonePointerTree(tree)) return first
  const gone = goneTreeCloseOut(tree, Boolean(input.dryRun))
  if (gone.kind === 'result') return { ...first, result: gone.result }
  return absentTreeCloseOut(input)
}
