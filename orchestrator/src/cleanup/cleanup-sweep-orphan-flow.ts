// concern: routing filesystem orphan candidate decisions through cleanup sweep

import type { Database } from 'bun:sqlite'
import type { Project } from '../project/projects.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { markedWorktreeSource } from '../worktree/worktree-attribution.ts'
import type { CleanupPresentation } from './cleanup.ts'
import {
  archiveExpiringFilesystemOrphan,
  type ProjectChangeLookup,
  type ReleaseRecordedChangeTree,
} from './cleanup-sweep-orphan-archive.ts'
import {
  type OrphanCandidateDecision,
  orphanCandidateDecision,
} from './cleanup-sweep-orphan-candidate.ts'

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
  branch: string,
  unmarkedBorrowedReader: boolean,
) {
  return {
    path,
    branch,
    base: '',
    repoRoot,
    source: markedWorktreeSource(path) ?? (unmarkedBorrowedReader ? 'clone' : undefined),
    mintedBranch: branch,
  }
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
  lookupProjectChange?: ProjectChangeLookup
  releaseRecordedChangeTree?: ReleaseRecordedChangeTree
  runsDirectory?: string
}): Promise<{ handled: true; released: boolean; failed: boolean } | { handled: false }> {
  if (input.decision.action !== 'archive' && input.decision.action !== 'dry-archive')
    return { handled: false }
  const result = await archiveExpiringFilesystemOrphan({
    ...input,
    kind: input.decision.kind,
    dry: input.decision.action === 'dry-archive',
    dryDetail: input.decision.action === 'dry-archive' ? input.decision.detail : undefined,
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
  lookupProjectChange?: ProjectChangeLookup
  releaseRecordedChangeTree?: ReleaseRecordedChangeTree
  runsDirectory?: string
}): Promise<
  | { action: 'continue'; failed: boolean; released: boolean }
  | {
      action: 'reclaim'
      failed: boolean
      decision: Extract<OrphanCandidateDecision, { action: 'reclaim' }>
    }
> {
  const decision = orphanCandidateDecision(input.path, input.project, input.dry)
  if (decision.action === 'keep') {
    input.keep(`${input.label}  ${decision.line}`, decision.reason)
    if (decision.held) input.addHeld()
    return { action: 'continue', failed: decision.failed, released: false }
  }
  if (decision.action === 'dry') {
    input.presentation.log(`would reclaim ${input.label}; ${decision.detail}`)
    return { action: 'continue', failed: false, released: true }
  }
  if (decision.action === 'reclaim') return { action: 'reclaim', failed: false, decision }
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
    lookupProjectChange: input.lookupProjectChange,
    releaseRecordedChangeTree: input.releaseRecordedChangeTree,
    runsDirectory: input.runsDirectory,
  })
  if (!archive.handled) throw new Error(`orphan archive action ${decision.action} was not handled`)
  return {
    action: 'continue',
    failed: archive.failed,
    released: archive.released,
  }
}
