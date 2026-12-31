// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user and change lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { projectLifecycleChangeRecorded } from '../lifecycle/project-lifecycle-change-recorded.ts'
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
import { archiveDirectoryByPath, worktreeUnlockCommand } from './worktree-directory-archive.ts'

export type ProjectChangeLookup = (project: Project, changeId: string) => Promise<boolean>
export type ReleaseRecordedChangeTree = (input: { path: string }) => Promise<
  | { matched: false }
  | {
      matched: true
      result: {
        reports: readonly {
          changeId: string
          changeKey: string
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

type ObservedLock = { locked: boolean; lockReason: string | null }

function lockRuling(
  input: ArchiveInput,
  lookup: RecordedChangeLookup,
  expectedLock?: ObservedLock,
): { ruling: OrphanChangeLockDecision; observed: ObservedLock } {
  if (input.kind !== 'registered')
    return { ruling: { action: 'archive' }, observed: { locked: false, lockReason: null } }
  const observed = observedChangeWorktree(worktreeListPorcelainZ(input.project.path), input.path)
  const lock = { locked: observed?.locked ?? false, lockReason: observed?.lockReason ?? null }
  return {
    observed: lock,
    ruling: orphanChangeLockDecision({
      ...lock,
      folderName: input.name,
      lookup,
      expectedLock,
    }),
  }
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
    line = `${input.label}  kept: ${lock}; ${worktreeUnlockCommand(input.project.path, input.path)}`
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

type ReleaseResult = Awaited<ReturnType<ReleaseRecordedChangeTree>>
export type RecordedChangeReleaseDecision =
  | { action: 'released'; name: string }
  | { action: 'keep'; detail: string; reason: string; failed: boolean }

export function recordedChangeReleaseDecision(
  changeId: string,
  released: ReleaseResult,
): RecordedChangeReleaseDecision {
  if (!released.matched)
    return {
      action: 'keep',
      detail: `change ${changeId} was recorded but its release path did not match the tree`,
      reason: `change ${changeId} was recorded but its release path did not match the tree`,
      failed: true,
    }
  const report = released.result.reports.find((candidate) => candidate.changeId === changeId)
  if (!report) {
    const detail = `change ${changeId} release returned no change report`
    return { action: 'keep', detail, reason: detail, failed: true }
  }
  if (report.kind === 'released') return { action: 'released', name: report.changeKey }
  const reason = report.reason ?? `change tree release is pending (${report.kind})`
  const detail = `${reason}${report.remedy ? `; ${report.remedy}` : ''}`
  if (report.kind === 'keep' || report.kind === 'kept')
    return { action: 'keep', detail, reason, failed: false }
  return {
    action: 'keep',
    detail: `${report.changeKey} release stopped (${report.kind}): ${detail}`,
    reason,
    failed: true,
  }
}

export function recordedChangeDryRunLine(
  label: string,
  changeId: string,
  dryDetail?: string,
): string {
  return `${label}  would hand change ${changeId}'s tree to its release path; ${dryDetail?.replace(/^would archive on this pass; /, '') ?? 'expired'}`
}

async function releaseRecordedTree(
  input: ArchiveInput,
  ruling: Extract<OrphanChangeLockDecision, { action: 'release' }>,
): Promise<{ archived: boolean; failed: boolean }> {
  if (input.dry) {
    input.log(recordedChangeDryRunLine(input.label, ruling.changeId, input.dryDetail))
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
  const decision = recordedChangeReleaseDecision(ruling.changeId, released)
  if (decision.action === 'released') {
    input.log(`released ${input.label} for ${decision.name}`)
    return { archived: true, failed: false }
  }
  if (!decision.failed) {
    input.keep(`${input.label}  kept: ${decision.detail}`, decision.reason)
    return { archived: false, failed: false }
  }
  return releaseFailure(input, decision.detail)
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
    let observedLock: ObservedLock | undefined
    let observedRuling = lockRuling(input, lookup)
    let ruling = observedRuling.ruling
    if (ruling.action === 'lookup') {
      observedLock = observedRuling.observed
      try {
        const recorded = await (input.lookupProjectChange ?? projectLifecycleChangeRecorded)(
          input.project,
          ruling.changeId,
        )
        lookup = { outcome: recorded ? 'recorded' : 'absent' }
      } catch (error) {
        lookup = { outcome: 'failed', detail: String((error as Error).message ?? error) }
      }
      observedRuling = lockRuling(input, lookup, observedLock)
      ruling = observedRuling.ruling
    }
    const finalRuling = ruling as Exclude<OrphanChangeLockDecision, { action: 'lookup' }>
    if (finalRuling.action === 'keep') {
      keepLockRuling(input, finalRuling)
      return { archived: false, failed: finalRuling.failed }
    }
    if (finalRuling.action === 'release') return releaseRecordedTree(input, finalRuling)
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
        permittedLockReason: finalRuling.permittedLockReason,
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
