// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user and change lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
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
export type ReleaseRecordedChangeTree = (input: { path: string }) => Promise<
  | { matched: false }
  | {
      matched: true
      result: {
        reports: {
          changeId: string
          kind: string
          reason?: string
          remedy?: string
        }[]
      }
    }
>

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
  releaseRecordedChangeTree?: ReleaseRecordedChangeTree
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
  if (ruling.owner === 'foreign lock') {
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

function releaseFailure(input: ArchiveInput, detail: string): { archived: false; failed: true } {
  input.keep(`${input.label}  kept: ${detail}`, detail)
  input.error(`could not release ${input.label}: ${detail}`)
  return { archived: false, failed: true }
}

async function releaseRecordedTree(
  input: ArchiveInput,
  ruling: Extract<OrphanChangeLockDecision, { action: 'release' }>,
): Promise<{ archived: boolean; failed: boolean }> {
  if (input.dry) {
    input.log(
      `${input.label}  would hand change ${ruling.changeId}'s tree to its release path; ${input.dryDetail?.replace(/^would archive on this pass; /, '') ?? 'expired'}`,
    )
    return { archived: false, failed: false }
  }

  const finalHold = archiveHold(input)
  if (finalHold) {
    input.keep(finalHold.line, finalHold.reason)
    return { archived: false, failed: finalHold.failed }
  }

  let released: Awaited<ReturnType<ReleaseRecordedChangeTree>>
  try {
    if (!input.releaseRecordedChangeTree)
      return releaseFailure(input, `change ${ruling.changeId} release service is unavailable`)
    released = await input.releaseRecordedChangeTree({ path: input.path })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return releaseFailure(input, `change ${ruling.changeId} release threw: ${detail}`)
  }
  if (!released.matched)
    return releaseFailure(
      input,
      `change ${ruling.changeId} was recorded but its release path did not match the tree`,
    )
  const report = released.result.reports.find((candidate) => candidate.changeId === ruling.changeId)
  if (!report)
    return releaseFailure(input, `change ${ruling.changeId} release returned no change report`)
  if (report.kind === 'released') {
    input.log(`released ${input.label} through change ${ruling.changeId}`)
    return { archived: true, failed: false }
  }
  const detail = report.reason ?? `change tree release is pending (${report.kind})`
  const remedy = report.remedy ? `; ${report.remedy}` : ''
  if (report.kind === 'keep' || report.kind === 'kept') {
    input.keep(`${input.label}  kept: ${detail}${remedy}`, detail)
    return { archived: false, failed: false }
  }
  return releaseFailure(
    input,
    `change ${ruling.changeId} release stopped (${report.kind}): ${detail}${remedy}`,
  )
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
    if (ruling.action === 'release') return releaseRecordedTree(input, ruling)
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
