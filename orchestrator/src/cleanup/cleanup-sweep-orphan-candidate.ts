// concern: cleanup sweep filesystem orphan candidate

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pidAlive } from '../../../shared/process-identity.ts'
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
import { db } from '../database/db.ts'
import type { Project } from '../project/projects.ts'
import { recordedRunLivenessFacts, runAlive } from '../run/run-alive.ts'
import { runLeaseState } from '../run/run-lease.ts'
import { recordedOwnerProcess } from '../run/run-owner-session-liveness.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { inspectDirectoryTree } from '../worktree/directory-tree-inspection.ts'
import { readerCloneUniqueCommitCount } from '../worktree/reader-clone-commit-observer.ts'
import {
  unregisteredTreeExpiry,
  unregisteredTreeFolderExpiry,
} from '../worktree/unregistered-tree-expiry.ts'
import {
  type UnregisteredWorktreeResult,
  unregisteredWorktree,
} from '../worktree/unregistered-worktree.ts'
import {
  isOrchWorktree,
  orphanSafety,
  readerCloneCreator,
  readWorktreeMarker,
  type WorktreeMarkerRead,
  worktreeDirty,
  worktreeNameRunId,
} from '../worktree/worktree-attribution.ts'
import type { CleanupPresentation } from './cleanup.ts'
import {
  decideConversationProjectOwnership,
  decideFilesystemOrphanCandidate,
  type SweepHoldEnd,
} from './cleanup-sweep-decisions.ts'

type NamedRun = { record_id: string; status: string; alive: boolean }
export type NamedRunLookup =
  | { outcome: 'absent' }
  | { outcome: 'owned'; run: NamedRun }
  | { outcome: 'unknown'; runId: string; reason: string }

function namedRun(
  path: string,
  project: Project,
  fallbackRunId: string | null = null,
): NamedRunLookup {
  const runRecordId = worktreeNameRunId(path) ?? fallbackRunId
  if (runRecordId === null) return { outcome: 'absent' }
  const member = db()
    .query(
      `SELECT member.record_id, member.parent_run_record_id,
              member.project_record_id, root.project_record_id root_project_record_id
       FROM run member
       JOIN run root ON root.record_id=COALESCE(member.parent_run_record_id,member.record_id)
       WHERE member.record_id=?`,
    )
    .get(runRecordId) as {
    record_id: string
    parent_run_record_id: string | null
    project_record_id: string | null
    root_project_record_id: string | null
  } | null
  if (!member) return { outcome: 'absent' }

  const rootId = member.parent_run_record_id ?? member.record_id
  const members = db()
    .query(
      `SELECT record_id,project_record_id
       FROM run
       WHERE record_id=? OR parent_run_record_id=?
       ORDER BY number`,
    )
    .all(rootId, rootId) as { record_id: string; project_record_id: string | null }[]
  const ownership = decideConversationProjectOwnership({
    root: { record_id: rootId, projectRecordId: member.root_project_record_id },
    members: members.map(({ record_id, project_record_id }) => ({
      record_id,
      projectRecordId: project_record_id,
    })),
    expectedProjectRecordId: project.recordId,
  })
  if (ownership.outcome === 'unknown') {
    return { outcome: 'unknown', runId: member.record_id, reason: ownership.reason }
  }
  const latest = db()
    .query(
      `SELECT record_id,status,pid,executor,session_id,started_at,job,harness_wall_bound_ms,
              (SELECT last_seen FROM session_seen WHERE session_id=run.session_id) session_last_seen FROM run
      WHERE record_id=? OR parent_run_record_id=?
      ORDER BY turn DESC, number DESC LIMIT 1`,
    )
    .get(rootId, rootId) as {
    record_id: string
    status: string
    pid: number | null
    executor: 'external' | 'harness'
    session_id: string | null
    started_at: string
    job: string
    session_last_seen: string | null
    harness_wall_bound_ms: number | null
  }
  return {
    outcome: 'owned',
    run: {
      record_id: member.record_id,
      status: latest.status,
      alive: runAlive({
        status: latest.status,
        lease: runLeaseState(latest.record_id),
        pidAlive: Boolean(latest.pid && pidAlive(latest.pid)),
        ...recordedRunLivenessFacts(
          latest,
          Date.now(),
          SESSION_LIVE_MS,
          recordedOwnerProcess(db(), latest.session_id),
        ),
      }),
    },
  }
}

export function observeNamedRunForSweep(
  path: string,
  project: Project,
  fallbackRunId: string | null = null,
): NamedRunLookup {
  const lookup = namedRun(path, project, fallbackRunId)
  return lookup
}

export type OrphanCandidateDecision =
  | {
      action: 'keep'
      line: string
      reason: string
      failed: boolean
      held: boolean
      retention: SweepHoldEnd
    }
  | { action: 'dry'; detail: string; failed: boolean }
  | { action: 'dry-archive'; detail: string; failed: boolean }
  | {
      action: 'archive'
      kind: 'registered' | 'live-pointer'
      failed: boolean
    }
  | {
      action: 'reclaim'
      runId: string
      safe: ReturnType<typeof orphanSafety>
      failed: boolean
    }

type OrphanOwner = { record_id: string; status: string }

function orphanCandidateIds(
  path: string,
  marker: WorktreeMarkerRead,
): { nameRunId: string | null; runRecordId: string | null } {
  if (marker.state === 'present') return { nameRunId: null, runRecordId: marker.runRecordId }
  if (marker.state === 'unreadable') return { nameRunId: null, runRecordId: null }
  const creator = readerCloneCreator(basename(path))
  const nameRunId = creator?.kind === 'run' ? creator.runId : null
  return { nameRunId, runRecordId: nameRunId }
}

function orphanOwner(runRecordId: string | null): OrphanOwner | null {
  return (
    db()
      .query<OrphanOwner, [string]>('SELECT record_id,status FROM run WHERE record_id=?')
      .get(runRecordId ?? '') ?? null
  )
}

function orphanRunState(owner: OrphanOwner | null): 'absent' | 'terminal' | 'live' {
  if (!owner) return 'absent'
  return TERMINAL_RUN_STATUS_SET.has(owner.status) ? 'terminal' : 'live'
}

function unmarkedReaderWorkFacts(
  path: string,
  projectPath: string,
  marker: WorktreeMarkerRead,
  nameRunId: string | null,
  owner: OrphanOwner | null,
  readerClone: boolean,
): {
  dirty: ReturnType<typeof worktreeDirty> | null
  uniqueCommitCount: number | null
} {
  if (marker.state !== 'absent' || !nameRunId || !owner || !readerClone) {
    return { dirty: null, uniqueCommitCount: null }
  }
  return {
    dirty: worktreeDirty(path),
    uniqueCommitCount: readerCloneUniqueCommitCount(path, projectPath),
  }
}

function orphanCandidateHeld(input: {
  namedAlive: boolean
  marker: WorktreeMarkerRead
  nameRunId: string | null
  path: string
  removable: boolean
  owner: OrphanOwner | null
}): boolean {
  if (!input.owner) return false
  if (input.namedAlive) return true
  if (input.marker.state === 'absent' && input.nameRunId !== null) return true
  return isOrchWorktree(input.path) && !input.removable
}

function registryOwnershipDecision(
  path: string,
  project: Project,
  marker: WorktreeMarkerRead,
  dry: boolean,
  registration: UnregisteredWorktreeResult,
): OrphanCandidateDecision | null {
  if (registration.kind === 'unregistered') {
    const inspected = inspectDirectoryTree(path)
    const now = Date.now()
    const expiry = unregisteredTreeFolderExpiry({
      hasGit: existsSync(join(path, '.git')),
      hasMarker: marker.state !== 'absent',
      runLikeName: readerCloneCreator(basename(path)) !== null,
      lastActivityMs: inspected.modifiedMs,
      nowMs: now,
    })
    return {
      action: 'keep',
      line: expiry.expired
        ? `${dry ? 'would be archived' : 'archives'} on this stray directory sweep pass`
        : `kept until ${expiry.expiresAt}; stray directory sweep owns archival`,
      reason: `expires ${expiry.expiresAt}`,
      failed: inspected.reason !== null,
      held: false,
      retention: { expiresAt: expiry.expiresAt },
    }
  }
  if (registration.kind === 'registered') {
    if (marker.state !== 'absent' || readerCloneCreator(basename(path)) !== null) return null
    return {
      action: 'keep',
      line: `kept: project ${project.name} owns this registered worktree`,
      reason: `owned by project ${project.name}`,
      failed: false,
      held: false,
      retention: { owner: `project ${project.name}` },
    }
  }
  if (registration.kind === 'live-pointer' || registration.kind === 'foreign') return null
  return {
    action: 'keep',
    line: `kept: ${registration.reason}`,
    reason: registration.reason,
    failed: true,
    held: false,
    retention: { owner: `failed observation: ${registration.reason}` },
  }
}

function failedInspectionDecision(reason: string): OrphanCandidateDecision {
  return {
    action: 'keep',
    line: `kept: ${reason}`,
    reason,
    failed: true,
    held: false,
    retention: { owner: `failed observation: ${reason}` },
  }
}

function presentFilesystemOrphanRuling(input: {
  ruling: ReturnType<typeof decideFilesystemOrphanCandidate>
  registration: UnregisteredWorktreeResult
  expiry: ReturnType<typeof unregisteredTreeExpiry>
  namedUnknown: boolean
  namedAlive: boolean
  marker: WorktreeMarkerRead
  nameRunId: string | null
  path: string
  owner: OrphanOwner | null
  safe: ReturnType<typeof orphanSafety>
}): OrphanCandidateDecision {
  const { ruling } = input
  if (
    input.registration.kind === 'foreign' &&
    ((ruling.action === 'keep' && ruling.expiresAt !== undefined) ||
      ruling.action === 'archive' ||
      ruling.action === 'dry-would-archive')
  ) {
    return {
      action: 'keep',
      line: `kept: repository ${input.registration.repositoryPath} owns this worktree`,
      reason: input.registration.reason,
      failed: input.namedUnknown,
      held: false,
      retention: { owner: `repository ${input.registration.repositoryPath}` },
    }
  }
  if (ruling.action === 'keep') {
    return {
      action: 'keep',
      line: ruling.keepLine,
      reason: ruling.keepReason,
      failed: input.namedUnknown,
      held: orphanCandidateHeld({
        namedAlive: input.namedAlive || input.namedUnknown,
        marker: input.marker,
        nameRunId: input.nameRunId,
        path: input.path,
        removable: input.safe.removable,
        owner: input.owner,
      }),
      retention:
        ruling.expiresAt !== undefined ? { expiresAt: ruling.expiresAt } : { owner: ruling.owner },
    }
  }
  if (ruling.action === 'dry-would-reclaim')
    return { action: 'dry', detail: input.safe.detail, failed: input.namedUnknown }
  if (ruling.action === 'dry-would-archive') {
    return {
      action: 'dry-archive',
      detail: `would archive on this pass; expired ${input.expiry.expiresAt}`,
      failed: input.namedUnknown,
    }
  }
  if (ruling.action === 'archive') {
    if (input.registration.kind !== 'registered' && input.registration.kind !== 'live-pointer')
      throw new Error(`orphan archive ruling lacked an archivable registration for ${input.path}`)
    return { action: 'archive', kind: input.registration.kind, failed: input.namedUnknown }
  }
  if (!input.owner) throw new Error(`orphan reclaim ruling lacked owner for ${input.path}`)
  return {
    action: 'reclaim',
    runId: input.owner.record_id,
    safe: input.safe,
    failed: input.namedUnknown,
  }
}

export function orphanCandidateDecision(
  path: string,
  project: Project,
  label: string,
  dry: boolean,
  presentation: CleanupPresentation,
): OrphanCandidateDecision {
  const marker = readWorktreeMarker(path)
  const registration = unregisteredWorktree({ projectPath: project.path, treePath: path })
  const registryDecision = registryOwnershipDecision(path, project, marker, dry, registration)
  if (registryDecision) return registryDecision
  const inspected = inspectDirectoryTree(path)
  if (inspected.reason) return failedInspectionDecision(inspected.reason)
  const expiry = unregisteredTreeExpiry(inspected.modifiedMs, Date.now())
  const { nameRunId, runRecordId } = orphanCandidateIds(path, marker)
  const owner = orphanOwner(runRecordId)
  const named = owner
    ? observeNamedRunForSweep(path, project, nameRunId)
    : { outcome: 'absent' as const }
  const trunk =
    typeof project.settings.trunk === 'string' && project.settings.trunk.trim()
      ? project.settings.trunk
      : 'HEAD'
  const safe = orphanSafety(path, project.path, trunk)
  const work = unmarkedReaderWorkFacts(
    path,
    project.path,
    marker,
    nameRunId,
    owner,
    safe.unmarkedBorrowedReader,
  )
  const namedAlive = named.outcome === 'owned' && named.run.alive
  const namedUnknown = named.outcome === 'unknown'
  if (namedUnknown) presentation.error(`could not reclaim ${label}: ${named.reason}`)
  const ruling = decideFilesystemOrphanCandidate({
    projectName: project.name,
    marker: marker.state,
    markerRunId: marker.state === 'present' ? marker.runRecordId : null,
    nameRunId,
    run: orphanRunState(owner),
    ownership: named.outcome === 'unknown' ? 'unknown' : 'owned',
    orchOwned: isOrchWorktree(path),
    readerClone: safe.unmarkedBorrowedReader,
    alive: namedAlive,
    removable: safe.removable,
    removalDetail: safe.detail,
    uniqueCommitCount: work.uniqueCommitCount,
    dirty: work.dirty?.dirty ?? false,
    dirtyDetail: work.dirty?.detail ?? 'all work is committed',
    expired: expiry.expired,
    expiresAt: expiry.expiresAt,
    dry,
  })
  return presentFilesystemOrphanRuling({
    ruling,
    registration,
    expiry,
    namedUnknown,
    namedAlive,
    marker,
    nameRunId,
    path,
    owner,
    safe,
  })
}
