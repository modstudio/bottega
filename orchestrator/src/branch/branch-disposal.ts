import { startBoundedSync } from '../../../shared/bounded-process.ts'
// concern: branch disposal
/** Archives unique commits, deletes one ruled branch, and records the reversible ruling. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { PLATFORM_SPACE_ID } from '../../../shared/record/schema.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { db, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { observeGitRef, targetGitEnvironment } from '../git/git-environment.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { projectByName } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { insertOutboxRow } from '../record/outbox-enqueue.ts'
import { stringifyOutboxPayload } from '../record/outbox-sanitize.ts'
import {
  BRANCH_DISPOSAL_REASONS,
  type BranchDisposalReason,
  decideBranchDisposal,
  disposalTaskState,
  type OperatorBranchDisposalReason,
} from './branch-disposal-decision.ts'
import {
  type HostedChangeBranchDependencies,
  hostedChangeBranchMinted,
} from './branch-disposal-hosted.ts'
import { assertBranchRefMayBeCreated, assertBranchRefMayBeDeleted } from './branch-ref-guard.ts'
import { settleDeletedBranch } from './branch-settlement.ts'
import { branchesReport, UNKEYED_BRANCH_GROUP } from './branches.ts'
import { taskKeyToken } from './other-branch-state.ts'
import { taskBranchContentLanded } from './task-branch.ts'
import { observeTaskStatus, type TaskStatusObservation } from './task-status-observation.ts'

const BRANCH_DISPOSAL_ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000

export type BranchDisposalResult = {
  recordId: string
  project: string
  branch: string
  tip: string
  archiveRef: string
  archiveExpiresAt: string
}

type DisposalPlan = Omit<BranchDisposalResult, 'project'> & {
  projectName: string
  actor: string
  project: NonNullable<ReturnType<typeof projectByName>>
  taskKey: string | null
  reason: string
  note: string
  disposedAt: string
  existingRecord?: boolean
}

type ExpiredArchive = {
  archive_ref: string
  tip: string
  branch: string
  project: string
}

type ExistingDisposal = {
  record_id: string
  archive_ref: string
  archive_expires_at: string
}

type DisposalRecordIdentity = Pick<
  DisposalPlan,
  'recordId' | 'archiveRef' | 'archiveExpiresAt' | 'existingRecord'
>

function existingBranchDisposal(input: {
  projectRecordId: string
  branch: string
  tip: string
}): ExistingDisposal | null {
  return (
    db()
      .query<ExistingDisposal, [string, string, string]>(
        `SELECT record_id,archive_ref,archive_expires_at FROM branch_disposal
          WHERE project_record_id=? AND branch=? AND tip=?`,
      )
      .get(input.projectRecordId, input.branch, input.tip) ?? null
  )
}

function disposalRecordIdentity(input: {
  projectRecordId: string
  branch: string
  tip: string
  disposedAt: string
}): DisposalRecordIdentity {
  const existing = existingBranchDisposal(input)
  if (existing)
    return {
      recordId: existing.record_id,
      archiveRef: existing.archive_ref,
      archiveExpiresAt: existing.archive_expires_at,
      existingRecord: true,
    }
  const recordId = newRecordId()
  return {
    recordId,
    archiveRef: `refs/orch/archive/branch-disposal/${recordId}`,
    archiveExpiresAt: new Date(
      Date.parse(input.disposedAt) + BRANCH_DISPOSAL_ARCHIVE_RETENTION_MS,
    ).toISOString(),
    existingRecord: false,
  }
}

function pruneExpiredArchive(
  row: ExpiredArchive,
  input: Parameters<typeof pruneExpiredBranchDisposalArchives>[0],
): 'removed' | 'failed' {
  const project = projectByName(row.project, input.dryRun ? db() : writableDb())
  if (!project) {
    input.error(
      `branch disposal archive ${row.archive_ref}: project ${row.project} is not registered`,
    )
    return 'failed'
  }
  try {
    const current = git(project.path, ['rev-parse', '--verify', row.archive_ref])
    if (current !== row.tip)
      throw new Error(`archive ref moved from recorded tip ${row.tip} to ${current}`)
    if (!input.dryRun) {
      // branch-ref-guard: non-local refs/orch/
      git(project.path, ['update-ref', '-d', row.archive_ref, row.tip])
    }
    input.log(
      `${input.dryRun ? 'would expire' : 'expired'} branch disposal archive ${row.archive_ref} for ${row.project}:${row.branch}`,
    )
    return 'removed'
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    if (detail.includes('Needed a single revision')) return 'removed'
    input.error(`branch disposal archive ${row.archive_ref}: ${detail}`)
    return 'failed'
  }
}

/** Expire recoverability refs after their recorded retention window. */
export function pruneExpiredBranchDisposalArchives(input: {
  dryRun: boolean
  project?: string
  now?: string
  log: (line: string) => void
  error: (line: string) => void
}): { removed: number; failed: boolean } {
  const database = input.dryRun ? db() : writableDb()
  const rows = database
    .query(
      `SELECT disposal.archive_ref,disposal.tip,disposal.branch,project.name project
         FROM branch_disposal disposal JOIN project ON project.record_id=disposal.project_record_id
        WHERE disposal.archive_expires_at<=? AND (? IS NULL OR project.name=?)
        ORDER BY disposal.archive_expires_at`,
    )
    .all(input.now ?? nowIso(), input.project ?? null, input.project ?? null) as ExpiredArchive[]
  let removed = 0
  let failed = false
  for (const row of rows) {
    const outcome = pruneExpiredArchive(row, input)
    removed += Number(outcome === 'removed')
    failed ||= outcome === 'failed'
  }
  return { removed, failed }
}

function git(cwd: string, args: string[], input?: string): string {
  const result = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
    stdin: input === undefined ? undefined : Buffer.from(input),
  })
  if (result.exitCode !== 0)
    throw new Error(
      result.stderr.toString().trim() || `git ${args.join(' ')} exited ${result.exitCode}`,
    )
  return result.stdout.toString().trim()
}

export function observeDisposalContentLanded(
  input: { cwd: string; trunk: string; branchTip: string },
  observe: typeof taskBranchContentLanded = taskBranchContentLanded,
): boolean {
  return observe({
    cwd: input.cwd,
    trunkTip: `origin/${input.trunk}`,
    branchTip: input.branchTip,
  })
}

export function composeContentLandedProofRefusal(input: {
  projectPath: string
  trunk: string
  detail: string
}): string {
  return `${renderRefusal(
    refusal(
      'branch.content-landed-proof-failed',
      `refusing branch disposal: content-landed proof could not run: ${input.detail}`,
      {
        kind: 'edit',
        text: `git -C ${input.projectPath} fetch origin ${input.trunk}`,
      },
    ),
  )}, then retry`
}

function observeSystemJobContentLanded(
  project: NonNullable<ReturnType<typeof projectByName>>,
  row: { systemJobMinted: boolean; tip: string } | undefined,
): boolean {
  const trunk = project.settings.trunk?.trim() ?? ''
  if (!row?.systemJobMinted || !trunk) return false
  try {
    return observeDisposalContentLanded({ cwd: project.path, trunk, branchTip: row.tip })
  } catch (cause) {
    throw new Error(
      composeContentLandedProofRefusal({
        projectPath: project.path,
        trunk,
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
    )
  }
}

export function composeBranchDisposalRefusal(input: {
  reason: Exclude<ReturnType<typeof decideBranchDisposal>, { eligible: true }>['reason']
  project: string
  branch: string
  taskKey: string | null
  taskStatus: TaskStatusObservation
}): string {
  const { reason, project, branch } = input
  const prefix = `refusing branch disposal: ${reason}; `
  if (reason === 'not-run-minted')
    return `${prefix}cleared by: use git's own branch lifecycle; ${PLATFORM_SLUG} records disposal only for run-minted branches`
  if (reason === 'live-owner')
    return `${prefix}cleared by: finish or stop the owning run and remove its tree, then retry ${PLATFORM_SLUG} tree branch dispose ${project}:${branch}`
  if (reason === 'open-task' && input.taskStatus.verified)
    return (
      `${prefix}the task mirror reads ${input.taskStatus.detail} (last changed ${input.taskStatus.lastSeen ?? 'unknown'}); ` +
      `cleared by: ${PLATFORM_SLUG} record pull --only tasks, then retry ${PLATFORM_SLUG} tree branch dispose ${project}:${branch}; ` +
      'or close or drop the task; or repeat with --operator after the operator rules that its unique work may be disposed'
    )
  if (reason === 'open-task' && input.taskStatus.detail === 'unkeyed')
    return renderRefusal(
      refusal(
        'branch.open-task-unkeyed',
        `${prefix}the branch carries no task key; cleared by: repeat with --operator after the operator rules that its unique work may be disposed`,
      ),
    )
  if (reason === 'open-task')
    return renderRefusal(
      refusal(
        'branch.task-status-unreadable',
        `${prefix}the task status could not be read (${input.taskStatus.detail}); ` +
          `cleared by: run ${PLATFORM_SLUG} task show ${input.taskKey ?? '<KEY>'} --project ${project} to see why the read failed; ` +
          'or repeat with --operator after the operator rules that its unique work may be disposed',
      ),
    )
  if (reason === 'superseded-target-missing')
    return renderRefusal(
      refusal(
        'branch.superseded-note-required',
        `${prefix}cleared by: repeat with --note "superseded by <branch or PR>: <why>"`,
      ),
    )
  return `${prefix}cleared by: ${PLATFORM_SLUG} tree branch prune --project ${project} --key <KEY>`
}

function hostedChangeReadRefusal(cause: unknown): string {
  return renderRefusal(
    refusal(
      'branch.change-record-unreadable',
      `refusing branch disposal: the hosted change record could not be read (${cause instanceof Error ? cause.message : String(cause)})`,
      { kind: 'command', argv: [PLATFORM_SLUG, 'record', 'doctor'] },
    ),
  )
}

async function hostedBranchMinted(
  input: {
    project: NonNullable<ReturnType<typeof projectByName>>
    taskKey: string
    branch: string
  },
  dependencies: HostedChangeBranchDependencies,
): Promise<boolean> {
  try {
    return await hostedChangeBranchMinted(input, dependencies)
  } catch (cause) {
    throw new Error(hostedChangeReadRefusal(cause))
  }
}

function hasLiveBranchOwner(projectRecordId: string, branch: string): boolean {
  return Boolean(
    db()
      .query(
        `SELECT 1 FROM run
          WHERE project_record_id=? AND status IN ('running','asking')
            AND (branch=? OR minted_branch=? OR branch_kept=?)
          LIMIT 1`,
      )
      .get(projectRecordId, branch, branch, branch),
  )
}

function missingBranchReportRow(project: string, branch: string): never {
  throw new Error(
    `branch report has no row for ${branch}; inspect with ${PLATFORM_SLUG} tree branch --project ${project} --all-local`,
  )
}

async function planBranchDisposal(
  input: {
    target: string
    reason: string
    note: string
    operator?: boolean
  },
  dependencies: BranchDisposalDependencies,
): Promise<DisposalPlan> {
  const separator = input.target.indexOf(':')
  if (separator < 1 || separator === input.target.length - 1)
    throw new Error('branch disposal target must be <project>:<branch>')
  const projectName = input.target.slice(0, separator)
  const branch = input.target.slice(separator + 1)
  if (!BRANCH_DISPOSAL_REASONS.includes(input.reason as OperatorBranchDisposalReason))
    throw new Error(`--reason must be ${BRANCH_DISPOSAL_REASONS.join(', ')}`)
  if (!input.note.trim()) throw new Error('--note must explain the disposal ruling')
  const actor = sessionId()
  if (!actor)
    throw new Error('branch disposal requires an attributed architect or operator session')
  const project = projectByName(projectName)
  if (!project) throw new Error(`unknown project ${projectName}`)
  const ref = observeGitRef(project.path, `refs/heads/${branch}`)
  if (ref.outcome === 'failed') throw new Error(ref.detail)
  if (ref.outcome === 'absent') throw new Error(`branch ${branch} has no ref; nothing to dispose`)
  const observedTaskKey = taskKeyToken(branch, project.settings.keyPrefixes ?? [])
  const taskStatus = await observeTaskStatus(observedTaskKey, projectName)
  const projectReport = branchesReport({ project: projectName, branch, allLocal: true })
    .projects[0]!
  if (projectReport.error) throw new Error(projectReport.error)
  const keyGroup = projectReport.keys.find((group) =>
    group.branches.some((row) => row.branch === branch),
  )
  const taskKey = keyGroup?.key === UNKEYED_BRANCH_GROUP ? null : (keyGroup?.key ?? observedTaskKey)
  const runRow = keyGroup?.branches.find((candidate) => candidate.branch === branch)
  const otherRow = projectReport.other?.find((candidate) => candidate.branch === branch)
  const row: { tip: string; commitsNotOnTrunk: number; checkedOut: boolean } | undefined =
    runRow ?? otherRow
  if (!row) missingBranchReportRow(projectName, branch)
  let hostedMinted = false
  if (!runRow && observedTaskKey)
    hostedMinted = await hostedBranchMinted(
      { project, taskKey: observedTaskKey, branch },
      dependencies,
    )
  const probeOnly = runRow?.probeOnly ?? false
  const systemJobMinted = runRow?.systemJobMinted ?? false
  const contentLanded = observeSystemJobContentLanded(project, runRow)
  const liveRun = runRow?.liveRun ?? hasLiveBranchOwner(project.recordId, branch)
  const decision = decideBranchDisposal({
    runMinted: runRow !== undefined || hostedMinted,
    probeOnly,
    systemJobMinted,
    contentLanded,
    refExists: true,
    liveRun,
    checkedOut: row.checkedOut,
    taskStatus: disposalTaskState(taskStatus),
    uniqueWork: row.commitsNotOnTrunk > 0,
    operator: input.operator ?? false,
    supersededTargetNamed:
      input.reason !== 'superseded' || /^superseded by\s+\S+/i.test(input.note.trim()),
  })
  if (!decision.eligible)
    throw new Error(
      composeBranchDisposalRefusal({
        reason: decision.reason,
        project: projectName,
        branch,
        taskKey,
        taskStatus,
      }),
    )
  const disposedAt = nowIso()
  const identity = disposalRecordIdentity({
    projectRecordId: project.recordId,
    branch,
    tip: row.tip,
    disposedAt,
  })
  return {
    ...identity,
    projectName,
    branch,
    tip: row.tip,
    actor,
    project,
    taskKey,
    reason: input.reason,
    note: input.note.trim(),
    disposedAt,
  }
}

function recordDisposal(plan: DisposalPlan, database = writableDb()): void {
  if (plan.existingRecord) {
    database
      .query(
        `UPDATE branch_disposal
            SET task_key=?,reason=?,note=?,actor_session=?,disposed_at=?
          WHERE record_id=?`,
      )
      .run(plan.taskKey, plan.reason, plan.note, plan.actor, plan.disposedAt, plan.recordId)
  } else {
    database
      .query(
        `INSERT INTO branch_disposal
              (record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        plan.recordId,
        plan.project.recordId,
        plan.branch,
        plan.tip,
        plan.taskKey,
        plan.reason,
        plan.note,
        plan.archiveRef,
        plan.archiveExpiresAt,
        plan.actor,
        plan.disposedAt,
      )
  }
  const payload = stringifyOutboxPayload('branch_disposal', {
    id: plan.recordId,
    spaceId: PLATFORM_SPACE_ID,
    projectId: plan.project.recordId,
    projectName: plan.projectName,
    machineId: machineId(),
    localId: null,
    branch: plan.branch,
    tip: plan.tip,
    taskKey: plan.taskKey,
    reason: plan.reason,
    note: plan.note,
    archiveRef: plan.archiveRef,
    archiveExpiresAt: plan.archiveExpiresAt,
    actorSession: plan.actor,
    disposedAt: plan.disposedAt,
    withheldFields: null,
    createdAt: plan.disposedAt,
    updatedAt: plan.disposedAt,
  })
  insertOutboxRow(database, {
    recordId: newRecordId(),
    kind: 'branch_disposal',
    rowId: plan.recordId,
    payload,
    createdAt: plan.disposedAt,
  })
}

export type BranchDisposalDependencies = HostedChangeBranchDependencies & {
  settle?: typeof settleDeletedBranch
  record?: typeof recordDisposal
}

function archiveRefDisposalCommand(plan: DisposalPlan): {
  archiveRefCreated: boolean
  command: string
} {
  const create = `create ${plan.archiveRef} ${plan.tip}`
  if (!plan.existingRecord) return { archiveRefCreated: true, command: create }
  const archiveRef = observeGitRef(plan.project.path, plan.archiveRef)
  if (archiveRef.outcome === 'failed') throw new Error(archiveRef.detail)
  if (archiveRef.outcome === 'absent') return { archiveRefCreated: true, command: create }
  return {
    archiveRefCreated: false,
    command: `verify ${plan.archiveRef} ${plan.tip}`,
  }
}

function archiveRefRollbackCommand(plan: DisposalPlan, archiveRefCreated: boolean): string {
  return archiveRefCreated
    ? `delete ${plan.archiveRef} ${plan.tip}`
    : `verify ${plan.archiveRef} ${plan.tip}`
}

/** Archive a branch tip through the durable branch-disposal record without deleting the branch. */
export function archiveBranchDisposal(input: {
  projectName: string
  branch: string
  tip: string
  taskKey: string | null
  reason: Extract<BranchDisposalReason, 'change-release'>
  note: string
}): BranchDisposalResult {
  const project = projectByName(input.projectName)
  if (!project) throw new Error(`project ${input.projectName} is not registered`)
  const actor = sessionId()
  if (!actor) throw new Error('branch disposal archive requires an active session identity')
  const existing = existingBranchDisposal({
    projectRecordId: project.recordId,
    branch: input.branch,
    tip: input.tip,
  })
  if (existing) {
    withWorktreeCreateLock(project.path, () => {
      try {
        git(project.path, ['rev-parse', '--verify', existing.archive_ref])
      } catch {
        // branch-ref-guard: non-local refs/orch/
        git(project.path, ['update-ref', existing.archive_ref, input.tip])
      }
    })
    return {
      recordId: existing.record_id,
      project: input.projectName,
      branch: input.branch,
      tip: input.tip,
      archiveRef: existing.archive_ref,
      archiveExpiresAt: existing.archive_expires_at,
    }
  }
  const recordId = newRecordId()
  const archiveRef = `refs/orch/archive/branch-disposal/${recordId}`
  const disposedAt = nowIso()
  const archiveExpiresAt = new Date(
    Date.parse(disposedAt) + BRANCH_DISPOSAL_ARCHIVE_RETENTION_MS,
  ).toISOString()
  const plan: DisposalPlan = {
    recordId,
    projectName: input.projectName,
    branch: input.branch,
    tip: input.tip,
    archiveRef,
    archiveExpiresAt,
    actor,
    project,
    taskKey: input.taskKey,
    reason: input.reason,
    note: input.note,
    disposedAt,
  }
  withWorktreeCreateLock(project.path, () => {
    // branch-ref-guard: non-local refs/orch/
    git(project.path, ['update-ref', archiveRef, input.tip])
    try {
      recordDisposal(plan)
    } catch (cause) {
      // branch-ref-guard: non-local refs/orch/
      git(project.path, ['update-ref', '-d', archiveRef, input.tip])
      throw cause
    }
  })
  return {
    recordId,
    project: input.projectName,
    branch: input.branch,
    tip: input.tip,
    archiveRef,
    archiveExpiresAt,
  }
}

export async function disposeBranch(
  input: {
    target: string
    reason: string
    note: string
    operator?: boolean
  },
  dependencies: BranchDisposalDependencies = {},
): Promise<BranchDisposalResult> {
  const plan = await planBranchDisposal(input, dependencies)
  withWorktreeCreateLock(plan.project.path, () => {
    const currentTip = git(plan.project.path, [
      'rev-parse',
      '--verify',
      `refs/heads/${plan.branch}^{commit}`,
    ])
    if (currentTip !== plan.tip)
      throw new Error(
        `branch ${plan.branch} moved while disposal was being ruled; inspect it and retry`,
      )
    assertBranchRefMayBeDeleted(plan.project.path, plan.branch)
    const archiveRef = archiveRefDisposalCommand(plan)
    // branch-ref-guard: assertBranchRefMayBeDeleted
    git(
      plan.project.path,
      ['update-ref', '--stdin'],
      `start\n${archiveRef.command}\ndelete refs/heads/${plan.branch} ${plan.tip}\nprepare\ncommit\n`,
    )
    try {
      const database = writableDb()
      const settle = dependencies.settle ?? settleDeletedBranch
      const record = dependencies.record ?? recordDisposal
      writeTransaction(() => {
        settle(plan.project.name, plan.branch, {
          database,
          withinTransaction: true,
        })
        record(plan, database)
      }, database)
    } catch (cause) {
      try {
        assertBranchRefMayBeCreated(plan.project.path, plan.branch)
        // branch-ref-guard: assertBranchRefMayBeCreated
        git(
          plan.project.path,
          ['update-ref', '--stdin'],
          `start\ncreate refs/heads/${plan.branch} ${plan.tip}\n${archiveRefRollbackCommand(
            plan,
            archiveRef.archiveRefCreated,
          )}\nprepare\ncommit\n`,
        )
      } catch (restoreCause) {
        const original = cause instanceof Error ? cause.message : String(cause)
        const restore = restoreCause instanceof Error ? restoreCause.message : String(restoreCause)
        throw new Error(`${original}; disposal rollback also failed: ${restore}`)
      }
      throw cause
    }
  })
  return {
    recordId: plan.recordId,
    project: plan.projectName,
    branch: plan.branch,
    tip: plan.tip,
    archiveRef: plan.archiveRef,
    archiveExpiresAt: plan.archiveExpiresAt,
  }
}
