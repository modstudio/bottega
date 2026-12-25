// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user under the cleanup lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { namedProjectTreePaths } from '../close/tree-keep.ts'
import { treeProcessCwdHold } from '../close/tree-process-cwd-hold.ts'
import type { Project } from '../project/projects.ts'
import { liveWorktreeSharers } from '../resources/resource-ownership.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { markedWorktreeSource } from '../worktree/worktree-attribution.ts'
import { type CleanupPresentation, withCleanupLock } from './cleanup.ts'
import {
  type OrphanCandidateDecision,
  orphanCandidateDecision,
} from './cleanup-sweep-orphan-candidate.ts'
import { orphanClaimRuling } from './cleanup-sweep-orphan-claims.ts'
import { archiveDirectoryByPath } from './stray-worktree-inventory.ts'

export function worktreeSharerList(rows: { record_id: string; status: string }[]): string {
  return rows.map((owner) => `${owner.record_id} (${owner.status})`).join(', ')
}

export function heldKeeper(
  keep: (line: string, reason: string) => void,
  add: (projectName: string, path: string | null) => void,
  projectName: string,
  path: string,
): (line: string, reason: string) => void {
  return (line, reason) => {
    keep(line, reason)
    add(projectName, path)
  }
}

export function filesystemOrphanWorktree(
  path: string,
  repoRoot: string,
  branch: string | null,
  unmarkedBorrowedReader: boolean,
) {
  if (!branch) throw new Error(`reclaimable filesystem orphan ${path} has no branch`)
  return {
    path,
    branch,
    base: '',
    repoRoot,
    source: markedWorktreeSource(path) ?? (unmarkedBorrowedReader ? 'clone' : undefined),
    mintedBranch: branch,
  }
}

export function keepTreeProcessCwdHold(
  runId: string,
  path: string,
  keep: (line: string, reason: string) => void,
): boolean {
  const hold = treeProcessCwdHold({ runId, worktree: path, treeAbsent: false })
  if (!hold) return false
  keep(`orphan  ${path}  ${hold.detail}`, hold.detail)
  return true
}

export function archiveExpiringFilesystemOrphan(input: {
  database: Database
  project: Project
  root: string
  path: string
  name: string
  label: string
  kind: 'registered' | 'live-pointer'
  cursorWorktrees: OpenCursorWorktree[]
  keep: (line: string, reason: string) => void
  log: (line: string) => void
  error: (line: string) => void
}): { archived: boolean; failed: boolean } {
  let archived = false
  let failed = false
  try {
    withCleanupLock(input.project.path, `archive ${input.label}`, input.path, () => {
      const sharers = liveWorktreeSharers(input.database, {
        record_id: '',
        worktree: input.path,
      })
      const claim = orphanClaimRuling(input.path, sharers.length, false)
      if (claim.action === 'claimed') {
        input.keep(`${input.label}  ${claim.keepLine}`, claim.keepReason)
        return
      }
      if (claim.action === 'shared-before') {
        const owners = worktreeSharerList(sharers)
        input.keep(`${input.label}  ${claim.keepLine}: ${owners}`, claim.keepReason)
        return
      }
      const named = namedProjectTreePaths(input.project.name, input.cursorWorktrees, input.database)
      if (named.has(realpathSync(input.path))) {
        input.keep(
          `${input.label}  named by an open cursor or live run`,
          'tree held because an open cursor or live run names it',
        )
        return
      }
      if (keepTreeProcessCwdHold(input.name, input.path, input.keep)) return
      const result = archiveDirectoryByPath({
        project: input.project.name,
        projectPath: input.project.path,
        root: input.root,
        path: input.path,
        name: input.name,
        expectedKind: input.kind,
      })
      if (!result.ok) {
        failed = true
        input.keep(`${input.label}  archive refused: ${result.error}`, result.error)
        input.error(`could not archive ${input.label}: ${result.error}`)
        return
      }
      archived = true
      input.log(`archived ${input.label} at ${result.destination}`)
    })
  } catch (error) {
    failed = true
    const detail = error instanceof Error ? error.message : String(error)
    input.keep(`${input.label}  archive refused: ${detail}`, detail)
    input.error(`could not archive ${input.label}: ${detail}`)
  }
  return { archived, failed }
}

async function applyFilesystemOrphanArchiveDecision(input: {
  decision: OrphanCandidateDecision
  database: Database
  project: Project
  root: string
  path: string
  name: string
  label: string
  keep: (line: string, reason: string) => void
  log: (line: string) => void
  error: (line: string) => void
}): Promise<{ handled: true; released: boolean; failed: boolean } | { handled: false }> {
  if (input.decision.action === 'dry-archive') {
    input.log(`${input.label}  ${input.decision.detail}`)
    return { handled: true, released: true, failed: false }
  }
  if (input.decision.action !== 'archive') return { handled: false }
  const result = archiveExpiringFilesystemOrphan({
    ...input,
    kind: input.decision.kind,
    cursorWorktrees: await openCursorWorktrees(),
  })
  return { handled: true, released: result.archived, failed: result.failed }
}

export async function prepareFilesystemOrphanCandidate(input: {
  database: Database
  project: Project
  root: string
  path: string
  name: string
  label: string
  dry: boolean
  presentation: CleanupPresentation
  keep: (line: string, reason: string) => void
  keepHeld: (line: string, reason: string) => void
  addHeld: () => void
}): Promise<
  | { action: 'continue'; failed: boolean; released: boolean }
  | {
      action: 'reclaim'
      failed: boolean
      decision: Extract<OrphanCandidateDecision, { action: 'reclaim' }>
    }
> {
  const decision = orphanCandidateDecision(
    input.path,
    input.project,
    input.label,
    input.dry,
    input.presentation,
  )
  if (decision.action === 'keep') {
    input.keep(`${input.label}  ${decision.line}`, decision.reason)
    if (decision.held) input.addHeld()
    return { action: 'continue', failed: decision.failed, released: false }
  }
  if (decision.action === 'dry') {
    input.presentation.log(`would reclaim ${input.label}; ${decision.detail}`)
    return { action: 'continue', failed: decision.failed, released: true }
  }
  if (decision.action === 'reclaim') {
    return { action: 'reclaim', failed: decision.failed, decision }
  }
  const archive = await applyFilesystemOrphanArchiveDecision({
    decision,
    database: input.database,
    project: input.project,
    root: input.root,
    path: input.path,
    name: input.name,
    label: input.label,
    keep: input.keepHeld,
    log: input.presentation.log,
    error: input.presentation.error,
  })
  if (!archive.handled) throw new Error(`orphan archive action ${decision.action} was not handled`)
  return {
    action: 'continue',
    failed: decision.failed || archive.failed,
    released: archive.released,
  }
}
