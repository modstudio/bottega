// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user and change lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { projectLifecycleChangeRecorded } from '../lifecycle/project-lifecycle-change-reader.ts'
import type { Project } from '../project/projects.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import { withCleanupLock } from './cleanup.ts'
import {
  type OrphanChangeLockDecision,
  orphanChangeLockDecision,
  type RecordedChangeLookup,
} from './orphan-change-lock-decision.ts'
import { treeArchiveHold } from './tree-archive-hold.ts'
import { archiveDirectoryByPath } from './worktree-directory-archive.ts'

export type ProjectChangeLookup = (project: Project, changeId: string) => Promise<boolean>

type ArchiveInput = {
  database: Database
  project: Project
  root: string
  path: string
  name: string
  label: string
  kind: 'registered' | 'live-pointer'
  dry?: boolean
  dryDetail?: string
  runsDirectory?: string
  cursorWorktrees: OpenCursorWorktree[]
  lookupProjectChange?: ProjectChangeLookup
  keep: (line: string, reason: string) => void
  log: (line: string) => void
  error: (line: string) => void
}

function lockRuling(input: ArchiveInput, lookup: RecordedChangeLookup): OrphanChangeLockDecision {
  if (input.kind !== 'registered') return { action: 'archive' }
  const observed = observedChangeWorktree(worktreeListPorcelainZ(input.project.path), input.path)
  return orphanChangeLockDecision({
    locked: observed?.locked ?? false,
    lockReason: observed?.lockReason ?? null,
    folderName: input.name,
    lookup,
  })
}

function keepLockRuling(
  input: ArchiveInput,
  ruling: Extract<OrphanChangeLockDecision, { action: 'keep' }>,
) {
  let line: string
  if (ruling.owner === 'change') {
    line = `${input.label}  kept: change ${ruling.changeId} owns this worktree; ${PLATFORM_SLUG} change reconcile ${ruling.changeId}`
  } else if (ruling.owner === 'foreign lock') {
    const lock =
      ruling.lockReason === null
        ? 'there is no lock reason'
        : `lock reason ${JSON.stringify(ruling.lockReason)}`
    line = `${input.label}  kept: ${lock}; git -C ${input.project.path} worktree unlock ${input.path}`
  } else {
    line = `${input.label}  kept: ${ruling.detail}`
  }
  input.keep(line, ruling.detail)
  if (ruling.failed) input.error(`could not archive ${input.label}: ${ruling.detail}`)
}

function archiveHold(input: ArchiveInput): ReturnType<typeof treeArchiveHold> {
  return withCleanupLock(input.project.path, `archive ${input.label}`, input.path, () =>
    treeArchiveHold({
      database: input.database,
      projectName: input.project.name,
      path: input.path,
      runId: '',
      label: input.label,
      cursorWorktrees: input.cursorWorktrees,
    }),
  )
}

export async function archiveExpiringFilesystemOrphan(
  input: ArchiveInput,
): Promise<{ archived: boolean; failed: boolean }> {
  try {
    const hold = archiveHold(input)
    if (hold) {
      input.keep(hold.line, hold.reason)
      return { archived: false, failed: hold.failed }
    }

    let lookup: RecordedChangeLookup = { outcome: 'not-read' }
    let ruling = lockRuling(input, lookup)
    if (ruling.action === 'lookup') {
      try {
        const recorded = await (input.lookupProjectChange ?? projectLifecycleChangeRecorded)(
          input.project,
          ruling.changeId,
        )
        lookup = { outcome: recorded ? 'recorded' : 'absent' }
      } catch (error) {
        lookup = { outcome: 'failed', detail: String((error as Error).message ?? error) }
      }
      ruling = lockRuling(input, lookup)
    }
    if (ruling.action === 'keep') {
      keepLockRuling(input, ruling)
      return { archived: false, failed: ruling.failed }
    }
    if (ruling.action === 'lookup') {
      const detail = 'the worktree lock changed before its owner could be read'
      input.keep(`${input.label}  kept: ${detail}`, detail)
      input.error(`could not archive ${input.label}: ${detail}`)
      return { archived: false, failed: true }
    }
    if (input.dry) {
      input.log(`${input.label}  ${input.dryDetail}`)
      return { archived: true, failed: false }
    }

    let archived = false
    let failed = false
    withCleanupLock(input.project.path, `archive ${input.label}`, input.path, () => {
      const finalHold = treeArchiveHold({
        database: input.database,
        projectName: input.project.name,
        path: input.path,
        runId: '',
        label: input.label,
        cursorWorktrees: input.cursorWorktrees,
      })
      if (finalHold) {
        failed ||= finalHold.failed
        input.keep(finalHold.line, finalHold.reason)
        return
      }
      const result = archiveDirectoryByPath({
        project: input.project.name,
        projectPath: input.project.path,
        root: input.root,
        path: input.path,
        name: input.name,
        expectedKind: input.kind,
        permittedLockReason: ruling.permittedLockReason,
        runsDirectory: input.runsDirectory,
      })
      if (!result.ok) {
        failed = result.reason === 'write-failed'
        input.keep(`${input.label}  archive refused: ${result.error}`, result.error)
        if (failed) input.error(`could not archive ${input.label}: ${result.error}`)
        return
      }
      archived = true
      input.log(`archived ${input.label} at ${result.destination}`)
    })
    return { archived, failed }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    input.keep(`${input.label}  archive refused: ${detail}`, detail)
    input.error(`could not archive ${input.label}: ${detail}`)
    return { archived: false, failed: true }
  }
}
