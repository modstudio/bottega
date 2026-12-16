// concern: ship cleanup
/** Gathers branch cleanup facts and composes artifact removal, close-out, and branch prune. */

import type { Database } from 'bun:sqlite'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { disposalTaskState } from '../branch/branch-disposal-decision.ts'
import { readBranchLandingRecords } from '../branch/branch-landing-records.ts'
import { branchVerdictRemedy } from '../branch/branch-prune-remedy.ts'
import {
  type BranchLandingRecord,
  type BranchPruneKeptReason,
  type BranchStateDecision,
  findRecordedBranchLanding,
} from '../branch/branch-state.ts'
import {
  classifyMintedBranch,
  type GitRefObservation,
  observeGitRef,
  pruneBranch,
} from '../branch/branches.ts'
import { taskKeyToken } from '../branch/other-branch-state.ts'
import { observeTaskStatus, type TaskStatusObservation } from '../branch/task-status-observation.ts'
import {
  type RemovedRunTree,
  type RemovedTreeDockerCleanup,
  reclaimRemovedTreeDockerResources,
} from '../cleanup/cleanup-sweep-docker.ts'
import { closeOutRun } from '../close/close-out.ts'
import { writableDb } from '../database/db.ts'
import { renderUnjudgedRunRemedy } from '../evidence/unjudged-run-remedy.ts'
import { type HookTreeRemovalResult, removeHookTreeResult } from '../hook-tree/tree.ts'
import { releaseChangeTreeByPath } from '../lifecycle/reconciler-adapter.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import {
  type RemovedTreeProcessCleanup,
  reclaimRemovedTreeProcesses,
} from '../reclaim/orphan-process-reclaim.ts'
import { RefusalError } from '../refusal-error.ts'
import { runArtifactsDir, runScratchDir } from '../run/run-artifacts.ts'
import { STORAGE_WALK_ENTRY_LIMIT, walkStoragePaths } from '../storage-walk.ts'
import { removalWorkingDirectoryRefusal } from '../worktree/removal-working-directory.ts'
import {
  decideShipCleanup,
  decideShipCleanupKeptItem,
  decideShipCleanupVerdict,
  decideTaskBranchesToPrune,
  isTaskSiblingKeepReason,
  type ShipCleanupKeptItem,
  type ShipCleanupRunDecision,
  type ShipCleanupRunFact,
  reportedShipCleanupItems as selectReportedShipCleanupItems,
} from './ship-cleanup-decision.ts'

type RunRow = {
  record_id: string
  number: number
  root_number: number
  parent_run_record_id: string | null
  started_at: string
  job: string
  status: string
  branch: string | null
  minted_branch: string | null
  launch_key: string | null
  probe: number
  evidence_excluded: string | null
  failure_kind: string | null
  root_failure_kind: string | null
  root_agent: string
  worktree: string | null
}

export type ShipCleanupReport = {
  project: string
  branch: string
  landingBranch: string | null
  mainCheckoutPath: string
  freed: { artifacts: number; scratch: number; worktrees: number }
  removed: { artifacts: string[]; scratch: string[]; worktrees: string[]; branches: string[] }
  absentWorktrees: string[]
  clearedCursorClaims?: string[]
  reclaimed: { processes: string[]; compose: string[] }
  gone: string[]
  kept: ShipCleanupKeptItem[]
  errors: { item: string; detail: string; retry: string }[]
  verdict: import('./ship-cleanup-decision.ts').ShipCleanupVerdict
}

export type ShipCleanupDependencies = {
  landingState(project: string, branch: string): BranchStateDecision
  observeBranchRef(projectPath: string, branch: string): GitRefObservation
  closeOut(runId: string):
    | Promise<{
        outcome: string
        reportOutcome?: string
        detail: string
        cursorCleanupFailure?: string
        cursorCleanupRemedy?: string
        clearedCursorClaims?: string[]
        callerGroupHolderPids?: readonly number[]
      }>
    | {
        outcome: string
        reportOutcome?: string
        detail: string
        cursorCleanupFailure?: string
        cursorCleanupRemedy?: string
        clearedCursorClaims?: string[]
        callerGroupHolderPids?: readonly number[]
      }
  prune(
    project: string,
    branch: string,
  ): {
    deleted: string[]
    kept: { branch: string; reason: BranchPruneKeptReason; holdingPath?: string | null }[]
    errors: string[]
  }
  measure(paths: readonly string[]): { bytes: number; errors: string[]; stoppedAtLimit: boolean }
  readerCloneArchive(runId: string): string | null
  removeLandingTree(path: string): Promise<HookTreeRemovalResult> | HookTreeRemovalResult
  runsFromTree(path: string): boolean
  remove(path: string): void
  reclaimProcesses(paths: readonly string[]): RemovedTreeProcessCleanup
  reclaimCompose(trees: readonly RemovedRunTree[]): RemovedTreeDockerCleanup
  observeTaskStatus(key: string | null, project: string): Promise<TaskStatusObservation>
}

type ShipCleanupCloseOutResult = Awaited<ReturnType<ShipCleanupDependencies['closeOut']>>

const dependencies: ShipCleanupDependencies = {
  landingState: (project, branch) => classifyMintedBranch(project, branch),
  observeBranchRef: (projectPath, branch) => observeGitRef(projectPath, `refs/heads/${branch}`),
  closeOut: (runId) =>
    closeOutRun(runId, { intent: 'landed', releaseChangeTree: releaseChangeTreeByPath }),
  prune: (project, branch) => pruneBranch({ project, branch }),
  measure: (paths) => {
    const walked = walkStoragePaths(paths, () => ({}), STORAGE_WALK_ENTRY_LIMIT)
    return {
      bytes: walked.observations.reduce((total, entry) => total + entry.bytes, 0),
      errors: walked.unreadable ? [...walked.errors, walked.unreadable] : walked.errors,
      stoppedAtLimit: walked.stoppedAtLimit,
    }
  },
  readerCloneArchive: (runId) => {
    try {
      const value = JSON.parse(
        readFileSync(join(runArtifactsDir(runId), 'reader-clone-archive.json'), 'utf8'),
      ) as { path?: unknown }
      return typeof value.path === 'string' ? value.path : null
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw cause
    }
  },
  removeLandingTree: (path) => removeHookTreeResult(path, 'landed'),
  runsFromTree: (path) => removalWorkingDirectoryRefusal(path, '') !== null,
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  reclaimProcesses: reclaimRemovedTreeProcesses,
  reclaimCompose: reclaimRemovedTreeDockerResources,
  observeTaskStatus,
}

function runFacts(projectRecordId: string, database: Database): ShipCleanupRunFact[] {
  const rows = database
    .query(
      `SELECT r.record_id,r.number,r.parent_run_record_id,r.started_at,r.job,r.status,r.branch,
              r.minted_branch,r.launch_key,r.probe,r.evidence_excluded,r.failure_kind,r.worktree,
              root.number AS root_number,root.failure_kind AS root_failure_kind,root.agent AS root_agent
         FROM run r
         JOIN run root ON root.record_id=COALESCE(r.parent_run_record_id,r.record_id)
        WHERE r.project_record_id=? ORDER BY r.number`,
    )
    .all(projectRecordId) as RunRow[]
  const scored = new Set(
    (
      database
        .query(
          `SELECT score.run_record_id FROM score JOIN run ON run.record_id=score.run_record_id
            WHERE run.project_record_id=?`,
        )
        .all(projectRecordId) as { run_record_id: string }[]
    ).map((row) => row.run_record_id),
  )
  const excludedRoots = new Set(
    rows
      .filter((row) => row.evidence_excluded !== null)
      .map((row) => row.parent_run_record_id ?? row.record_id),
  )
  return rows.map((row) => {
    const rootId = row.parent_run_record_id ?? row.record_id
    return {
      record_id: row.record_id,
      number: row.number,
      root_record_id: rootId,
      rootNumber: row.root_number,
      startedAt: row.started_at,
      job: row.job,
      status: row.status,
      branch: row.branch,
      mintedBranch: row.minted_branch,
      launchKey: row.launch_key,
      probe: row.probe === 1,
      judged: scored.has(rootId) || excludedRoots.has(rootId),
      failureKind: row.failure_kind,
      rootFailureKind: row.root_failure_kind,
      rootAgent: row.root_agent,
      worktree: row.worktree,
    }
  })
}

function recordedLanding(
  project: string,
  branch: string,
  records: readonly BranchLandingRecord[],
): string | null {
  return findRecordedBranchLanding(records, project, branch)?.mergedAt ?? null
}

function emptyReport(
  project: string,
  branch: string,
  landingBranch: string | null,
  mainCheckoutPath: string,
): ShipCleanupReport {
  return {
    project,
    branch,
    landingBranch,
    mainCheckoutPath,
    freed: { artifacts: 0, scratch: 0, worktrees: 0 },
    removed: { artifacts: [], scratch: [], worktrees: [], branches: [] },
    absentWorktrees: [],
    clearedCursorClaims: [],
    reclaimed: { processes: [], compose: [] },
    gone: [],
    kept: [],
    errors: [],
    verdict: { clean: true, residue: [] },
  }
}

function cleanupRetry(branch: string): string {
  return `${PLATFORM_SLUG} tree ship-cleanup ${branch}`
}

function reportMeasurementErrors(
  branch: string,
  item: string,
  measurement: ReturnType<ShipCleanupDependencies['measure']>,
  report: ShipCleanupReport,
): void {
  for (const detail of measurement.errors) {
    report.errors.push({ item, detail, retry: cleanupRetry(branch) })
  }
  if (measurement.stoppedAtLimit) {
    report.errors.push({
      item,
      detail: 'storage walk stopped at its entry cap',
      retry: cleanupRetry(branch),
    })
  }
}

function reportKeptRuns(
  decisions: readonly ShipCleanupRunDecision[],
  report: ShipCleanupReport,
  callerLandingTreePath: string | null,
): void {
  for (const decision of decisions) {
    if (decision.scope === 'outside' || decision.artifacts !== 'keep') continue
    report.kept.push(
      decideShipCleanupKeptItem(
        {
          item:
            `run ${decision.number} artifacts and scratch` +
            (decision.worktreeAction === 'keep' && decision.worktree ? ' and worktree' : ''),
          reason: decision.reason,
          reasonKind: decision.worktreeAction === 'keep' ? 'live-run' : 'unjudged-run',
          holdingPath: null,
          ...(decision.remedy
            ? {
                remedy: renderUnjudgedRunRemedy(decision.remedy, decision.rootNumber),
              }
            : {}),
        },
        callerLandingTreePath,
      ),
    )
  }
}

async function closeBranchWorktrees(
  branch: string,
  decisions: readonly ShipCleanupRunDecision[],
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
  removedNow: Map<string, ReadonlySet<string>>,
  runIdsByTree: ReadonlyMap<string, ReadonlySet<string>>,
  callerLandingTreePath: string | null,
): Promise<Map<string, string>> {
  const closeRows = decisions.filter(
    (decision) => decision.worktreeAction === 'close' && decision.worktree,
  )
  const closedRoots = new Set<string>()
  const keptLandingTrees = new Map<string, string>()
  for (const row of closeRows) {
    if (closedRoots.has(row.root_record_id)) continue
    closedRoots.add(row.root_record_id)
    const remedy = await closeBranchWorktree(
      branch,
      row,
      report,
      adapter,
      removedNow,
      runIdsByTree,
      callerLandingTreePath,
    )
    if (remedy && row.worktree) keptLandingTrees.set(row.worktree, remedy)
  }
  return keptLandingTrees
}

async function closeBranchWorktree(
  branch: string,
  row: ShipCleanupRunDecision,
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
  removedNow: Map<string, ReadonlySet<string>>,
  runIdsByTree: ReadonlyMap<string, ReadonlySet<string>>,
  callerLandingTreePath: string | null,
): Promise<string | null> {
  try {
    if (row.scope === 'landing-tree' && row.worktree) {
      return releaseLandingTree(
        branch,
        { ...row, worktree: row.worktree },
        report,
        adapter,
        removedNow,
        runIdsByTree,
        callerLandingTreePath,
      )
    }
    const result = await adapter.closeOut(row.record_id)
    if (result.outcome === 'released' || result.outcome === 'absent') {
      if (row.worktree) {
        if (result.outcome === 'released') report.removed.worktrees.push(row.worktree)
        else report.absentWorktrees.push(row.worktree)
      }
      if (result.outcome === 'released' && row.worktree)
        removedNow.set(row.worktree, runIdsByTree.get(row.worktree) ?? new Set([row.record_id]))
      reportCursorCleanupFailure(report, row.number, result)
      report.clearedCursorClaims!.push(...(result.clearedCursorClaims ?? []))
      return null
    }
    reportKeptCloseOutResult(branch, row, result, report, callerLandingTreePath)
  } catch (cause) {
    report.errors.push({
      item: `run ${row.number} worktree`,
      detail: cause instanceof Error ? cause.message : String(cause),
      retry: cleanupRetry(branch),
    })
  }
  return null
}

function reportKeptCloseOutResult(
  branch: string,
  row: ShipCleanupRunDecision,
  result: ShipCleanupCloseOutResult,
  report: ShipCleanupReport,
  callerLandingTreePath: string | null,
): void {
  report.kept.push(
    decideShipCleanupKeptItem(
      {
        item: `run ${row.number} worktree`,
        reason: result.detail,
        reasonKind: 'cleanup-failure',
        holdingPath: null,
        ...(result.callerGroupHolderPids
          ? { callerGroupHolderPids: result.callerGroupHolderPids }
          : {}),
      },
      callerLandingTreePath,
    ),
  )
  if (result.reportOutcome === 'kept') return
  if (result.callerGroupHolderPids) return
  report.errors.push({
    item: `run ${row.number} worktree`,
    detail: `close-out ${result.outcome}: ${result.detail}`,
    retry: cleanupRetry(branch),
  })
}

function reportCursorCleanupFailure(
  report: ShipCleanupReport,
  runNumber: number,
  result: { cursorCleanupFailure?: string; cursorCleanupRemedy?: string },
): void {
  if (!result.cursorCleanupFailure) return
  report.errors.push({
    item: `run ${runNumber} cursor worktree pointers`,
    detail: result.cursorCleanupFailure,
    retry: result.cursorCleanupRemedy ?? result.cursorCleanupFailure,
  })
}

async function releaseLandingTree(
  branch: string,
  row: ShipCleanupRunDecision & { worktree: string },
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
  removedNow: Map<string, ReadonlySet<string>>,
  runIdsByTree: ReadonlyMap<string, ReadonlySet<string>>,
  callerLandingTreePath: string | null,
): Promise<string | null> {
  const remedy = `${PLATFORM_SLUG} tree remove ${row.worktree}, then ${cleanupRetry(branch)}`
  if (adapter.runsFromTree(row.worktree)) {
    report.kept.push(
      decideShipCleanupKeptItem(
        {
          item: `run ${row.number} worktree`,
          reason: 'the command runs from this tree',
          reasonKind: 'command-tree',
          holdingPath: row.worktree,
          remedy,
        },
        callerLandingTreePath,
      ),
    )
    return remedy
  }
  const result = await adapter.removeLandingTree(row.worktree)
  if (result.outcome === 'released' || result.outcome === 'absent') {
    if (result.outcome === 'released') report.removed.worktrees.push(row.worktree)
    else report.absentWorktrees.push(row.worktree)
    removedNow.set(row.worktree, runIdsByTree.get(row.worktree) ?? new Set([row.record_id]))
    reportCursorCleanupFailure(report, row.number, result)
    report.clearedCursorClaims!.push(...(result.clearedCursorClaims ?? []))
    return null
  }
  if (result.outcome === 'kept') {
    report.kept.push(
      decideShipCleanupKeptItem(
        {
          item: `run ${row.number} worktree`,
          reason: result.reason,
          reasonKind: 'safety-hold',
          holdingPath: null,
          remedy,
          ...(result.callerGroupHolderPids
            ? { callerGroupHolderPids: result.callerGroupHolderPids }
            : {}),
        },
        callerLandingTreePath,
      ),
    )
    return remedy
  }
  report.errors.push({
    item: `run ${row.number} worktree`,
    detail: result.detail,
    retry: cleanupRetry(branch),
  })
  return null
}

function reclaimRemovedTreeLeftovers(
  branch: string,
  trees: readonly RemovedRunTree[],
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
  callerLandingTreePath: string | null,
): void {
  try {
    const processResult = adapter.reclaimProcesses(trees.map(({ path }) => path))
    report.reclaimed.processes.push(...processResult.reclaimed)
    report.kept.push(
      ...processResult.kept.map((item) =>
        decideShipCleanupKeptItem(
          { ...item, reasonKind: 'safety-hold' as const, holdingPath: null },
          callerLandingTreePath,
        ),
      ),
    )
    report.errors.push(
      ...processResult.errors.map((detail) => ({
        item: 'removed-tree processes',
        detail,
        retry: cleanupRetry(branch),
      })),
    )
  } catch (cause) {
    report.errors.push({
      item: 'removed-tree processes',
      detail: cause instanceof Error ? cause.message : String(cause),
      retry: cleanupRetry(branch),
    })
  }
  try {
    const composeResult = adapter.reclaimCompose(trees)
    report.reclaimed.compose.push(...composeResult.removed)
    report.kept.push(
      ...composeResult.kept.map((item) =>
        decideShipCleanupKeptItem(
          { ...item, reasonKind: 'safety-hold' as const, holdingPath: null },
          callerLandingTreePath,
        ),
      ),
    )
    report.errors.push(
      ...composeResult.errors.map((detail) => ({
        item: 'removed-tree Compose resources',
        detail,
        retry: cleanupRetry(branch),
      })),
    )
  } catch (cause) {
    report.errors.push({
      item: 'removed-tree Compose resources',
      detail: cause instanceof Error ? cause.message : String(cause),
      retry: cleanupRetry(branch),
    })
  }
}

function removeRunStorage(
  branch: string,
  decisions: readonly ShipCleanupRunDecision[],
  beforeWorktrees: ReturnType<ShipCleanupDependencies['measure']>,
  worktreePaths: readonly string[],
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
): void {
  const removable = decisions.filter((decision) => decision.artifacts === 'remove')
  const artifactPaths = removable.map((run) => runArtifactsDir(run.record_id))
  const scratchPaths = removable.map((run) => runScratchDir(run.record_id))
  let archivePaths: string[] = []
  try {
    archivePaths = [
      ...new Set(removable.flatMap((run) => adapter.readerCloneArchive(run.record_id) ?? [])),
    ]
  } catch (cause) {
    report.errors.push({
      item: 'reader clone archives',
      detail: cause instanceof Error ? cause.message : String(cause),
      retry: cleanupRetry(branch),
    })
  }

  const beforeArtifacts = adapter.measure(artifactPaths)
  const beforeScratch = adapter.measure(scratchPaths)
  for (const path of [...archivePaths, ...artifactPaths, ...scratchPaths]) {
    try {
      adapter.remove(path)
    } catch (cause) {
      report.errors.push({
        item: path,
        detail: cause instanceof Error ? cause.message : String(cause),
        retry: cleanupRetry(branch),
      })
    }
  }
  const afterArtifacts = adapter.measure(artifactPaths)
  const afterScratch = adapter.measure(scratchPaths)
  const afterWorktrees = adapter.measure([...worktreePaths, ...archivePaths])
  report.freed.artifacts = Math.max(0, beforeArtifacts.bytes - afterArtifacts.bytes)
  report.freed.scratch = Math.max(0, beforeScratch.bytes - afterScratch.bytes)
  report.freed.worktrees = Math.max(0, beforeWorktrees.bytes - afterWorktrees.bytes)
  report.removed.artifacts.push(...removable.map((run) => run.record_id))
  report.removed.scratch.push(...removable.map((run) => run.record_id))
  reportMeasurementErrors(branch, 'artifacts', beforeArtifacts, report)
  reportMeasurementErrors(branch, 'artifacts', afterArtifacts, report)
  reportMeasurementErrors(branch, 'scratch', beforeScratch, report)
  reportMeasurementErrors(branch, 'scratch', afterScratch, report)
  reportMeasurementErrors(branch, 'worktrees', beforeWorktrees, report)
  reportMeasurementErrors(branch, 'worktrees', afterWorktrees, report)
}

function pruneMergedBranches(
  branches: readonly string[],
  report: ShipCleanupReport,
  adapter: ShipCleanupDependencies,
  callerLandingTreePath: string | null,
  callerLandingTreeRemedy: string | null,
): void {
  for (const branch of branches) {
    try {
      const pruned = adapter.prune(report.project, branch)
      report.removed.branches.push(...pruned.deleted)
      report.kept.push(
        ...pruned.kept.map((item) =>
          decideShipCleanupKeptItem(
            {
              item: `branch ${item.branch}`,
              reason: item.reason,
              reasonKind: 'safety-hold' as const,
              holdingPath: item.reason === 'checked-out' ? (item.holdingPath ?? null) : null,
              ...(item.reason === 'checked-out' &&
              item.holdingPath === callerLandingTreePath &&
              callerLandingTreeRemedy
                ? { remedy: callerLandingTreeRemedy }
                : {}),
            },
            callerLandingTreePath,
          ),
        ),
      )
      report.errors.push(
        ...pruned.errors.map((detail) => ({
          item: `branch ${branch}`,
          detail,
          retry: cleanupRetry(report.branch),
        })),
      )
    } catch (cause) {
      report.errors.push({
        item: `branch ${branch}`,
        detail: cause instanceof Error ? cause.message : String(cause),
        retry: cleanupRetry(report.branch),
      })
    }
  }
}

function taskCleanupPlan(input: {
  project: string
  projectPath: string
  keyPrefixes: readonly string[]
  branch: string
  facts: readonly ShipCleanupRunFact[]
  landingRecords: readonly BranchLandingRecord[]
  adapter: ShipCleanupDependencies
}) {
  const taskKey =
    taskKeyToken(input.branch, input.keyPrefixes) ??
    input.facts.find((run) => run.branch === input.branch || run.mintedBranch === input.branch)
      ?.launchKey ??
    null
  const candidateBranches = new Set(
    input.facts.flatMap((run) =>
      run.launchKey === taskKey && run.mintedBranch ? [run.mintedBranch] : [],
    ),
  )
  const localBranches = new Set<string>()
  if (taskKey) {
    for (const branch of candidateBranches) {
      const observation = input.adapter.observeBranchRef(input.projectPath, branch)
      if (observation.outcome === 'failed') throw new Error(observation.detail)
      if (observation.outcome === 'present') localBranches.add(branch)
    }
  }
  const branches = taskKey
    ? decideTaskBranchesToPrune(
        taskKey,
        input.facts,
        localBranches,
        new Map(
          [...candidateBranches].map((branch) => {
            const recorded = findRecordedBranchLanding(input.landingRecords, input.project, branch)
            return [
              branch,
              recorded
                ? {
                    state: 'landed' as const,
                    landedBy: { type: 'recorded' as const, ...recorded },
                  }
                : input.adapter.landingState(input.project, branch),
            ] as const
          }),
        ),
      )
    : { delete: [], landingProof: [], keep: [], gone: [] }
  const deleteBranches = candidateBranches.has(input.branch)
    ? branches.delete
    : [...new Set([input.branch, ...branches.delete])]
  return {
    taskKey,
    branches: { ...branches, delete: deleteBranches },
    landedBranches: new Set([input.branch, ...branches.landingProof]),
  }
}

type ShipCleanupOptions = {
  cwd?: string
  project?: string
  confirmedLanded?: boolean
  database?: Database
  dependencies?: ShipCleanupDependencies
}

function runIdsByTree(decisions: readonly ShipCleanupRunDecision[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  for (const decision of decisions) {
    if (!decision.worktree) continue
    const ids = result.get(decision.worktree) ?? new Set<string>()
    ids.add(decision.record_id)
    result.set(decision.worktree, ids)
  }
  return result
}

function requireLandingMergedAt(input: {
  project: string
  branch: string
  confirmedLanded: boolean
  landingRecords: readonly BranchLandingRecord[]
  adapter: ShipCleanupDependencies
}): string {
  const landingMergedAt = recordedLanding(input.project, input.branch, input.landingRecords)
  if (
    !input.confirmedLanded &&
    !landingMergedAt &&
    input.adapter.landingState(input.project, input.branch).state !== 'landed'
  ) {
    throw new RefusalError(
      refusal(
        'ship-cleanup.branch-not-landed',
        `refusing ship cleanup: branch ${input.branch} has not been confirmed landed`,
        {
          kind: 'edit',
          text: `merge the pull request for ${input.branch} with ${PLATFORM_SLUG} pr merge <number>`,
        },
      ),
    )
  }
  if (landingMergedAt) return landingMergedAt
  throw new RefusalError(
    refusal(
      'ship-cleanup.landing-time-missing',
      `refusing ship cleanup: branch ${input.branch} has no recorded landing time`,
      {
        kind: 'edit',
        text: `record the landing with ${PLATFORM_SLUG} tree branch landed ${input.branch} --pr <number>`,
      },
    ),
  )
}

function callerLandingTree(
  decisions: readonly ShipCleanupRunDecision[],
  adapter: ShipCleanupDependencies,
): string | null {
  return (
    decisions.find(
      (decision) =>
        decision.scope === 'landing-tree' &&
        decision.worktree !== null &&
        adapter.runsFromTree(decision.worktree),
    )?.worktree ?? null
  )
}

function closableWorktreePaths(decisions: readonly ShipCleanupRunDecision[]): string[] {
  return [
    ...new Set(
      decisions.flatMap((decision) =>
        decision.worktreeAction === 'close' && decision.worktree ? [decision.worktree] : [],
      ),
    ),
  ]
}

async function observeCleanupTaskState(
  taskKey: string | null,
  project: string,
  taskBranches: ReturnType<typeof taskCleanupPlan>['branches'],
  adapter: ShipCleanupDependencies,
): Promise<'open' | 'closed' | null> {
  if (!taskBranches.keep.some((item) => isTaskSiblingKeepReason(item.reason))) return null
  return disposalTaskState(await adapter.observeTaskStatus(taskKey, project))
}

export async function shipCleanup(
  branch: string,
  options: ShipCleanupOptions = {},
): Promise<ShipCleanupReport> {
  const database = options.database ?? writableDb()
  const project = options.project
    ? projectByName(options.project, database)
    : projectAt(options.cwd ?? process.cwd(), database)
  if (!project) {
    throw new Error(
      `cannot resolve a project for ship cleanup; run ${PLATFORM_SLUG} tree ship-cleanup ${branch} from a registered checkout`,
    )
  }
  const adapter = options.dependencies ?? dependencies
  const landingRecords = readBranchLandingRecords(database)
  const landingMergedAt = requireLandingMergedAt({
    project: project.name,
    branch,
    confirmedLanded: options.confirmedLanded ?? false,
    landingRecords,
    adapter,
  })
  const facts = runFacts(project.recordId, database)
  const {
    taskKey,
    branches: taskBranches,
    landedBranches,
  } = taskCleanupPlan({
    project: project.name,
    projectPath: project.path,
    keyPrefixes: project.settings.keyPrefixes ?? [],
    branch,
    facts,
    landingRecords,
    adapter,
  })
  const decisions = decideShipCleanup(taskKey ?? '', landedBranches, landingMergedAt, facts)
  const taskState = await observeCleanupTaskState(taskKey, project.name, taskBranches, adapter)
  const landingBranch = project.settings.trunk?.trim() || null
  const report = emptyReport(project.name, branch, landingBranch, project.path)
  const callerLandingTreePath = callerLandingTree(decisions, adapter)
  reportKeptRuns(decisions, report, callerLandingTreePath)
  const worktreePaths = closableWorktreePaths(decisions)
  const beforeWorktrees = adapter.measure(worktreePaths)
  const treeRunIds = runIdsByTree(decisions)
  const removedNow = new Map<string, ReadonlySet<string>>()
  const keptLandingTrees = await closeBranchWorktrees(
    branch,
    decisions,
    report,
    adapter,
    removedNow,
    treeRunIds,
    callerLandingTreePath,
  )
  reclaimRemovedTreeLeftovers(
    branch,
    [...removedNow].map(([path, removedRunIds]) => ({ path, removedRunIds })),
    report,
    adapter,
    callerLandingTreePath,
  )
  removeRunStorage(branch, decisions, beforeWorktrees, worktreePaths, report, adapter)
  report.kept.push(
    ...taskBranches.keep.map((item) =>
      decideShipCleanupKeptItem(
        {
          item: `branch ${item.branch}`,
          branch: item.branch,
          reason: item.reason,
          reasonKind: 'landing-not-proved' as const,
          holdingPath: null,
          remedy: branchVerdictRemedy(item.reason, report.project, item.branch, taskKey),
        },
        callerLandingTreePath,
        taskKey && taskState ? { shippedBranch: branch, taskKey, taskState } : undefined,
      ),
    ),
  )
  report.gone.push(...taskBranches.gone)
  pruneMergedBranches(
    taskBranches.delete,
    report,
    adapter,
    callerLandingTreePath,
    callerLandingTreePath ? (keptLandingTrees.get(callerLandingTreePath) ?? null) : null,
  )
  report.verdict = decideShipCleanupVerdict(report)
  return report
}

function deployFromLine(report: ShipCleanupReport): string {
  return report.landingBranch
    ? `deploy from: the landing branch ${report.landingBranch} — pull it in the main checkout ${report.mainCheckoutPath}, or run ${PLATFORM_SLUG} tree create --name deploy-${report.landingBranch} --base origin/${report.landingBranch}`
    : `deploy from: the merged landing branch — the register declares none (settings.trunk); pull it in the main checkout ${report.mainCheckoutPath} once it is declared`
}

export function formatShipCleanup(report: ShipCleanupReport): string {
  const lines = [
    `ship cleanup ${report.project}/${report.branch}`,
    `freed: artifacts ${report.freed.artifacts} bytes; scratch ${report.freed.scratch} bytes; worktrees ${report.freed.worktrees} bytes`,
    `reclaimed: processes ${report.reclaimed.processes.length}; Compose resources ${report.reclaimed.compose.length}`,
  ]
  for (const item of report.reclaimed.processes) lines.push(`reclaimed process: ${item}`)
  for (const item of report.reclaimed.compose) lines.push(`reclaimed Compose resource: ${item}`)
  for (const path of report.removed.worktrees) lines.push(`released tree: ${path}`)
  for (const path of report.absentWorktrees) lines.push(`already absent tree: ${path}`)
  for (const notice of report.clearedCursorClaims ?? []) lines.push(notice)
  if (report.removed.worktrees.length) {
    lines.push(deployFromLine(report))
  }
  for (const branch of report.gone) lines.push(`already gone: ${branch}`)
  for (const item of reportedShipCleanupItems(report))
    lines.push(formatShipCleanupReportedItem(item))
  for (const item of report.kept.filter(
    (item) => item.owner !== 'other' && item.owner !== 'task-sibling',
  ))
    lines.push(formatCallerOwnedKeptItem(item))
  for (const item of report.verdict.residue) {
    lines.push(
      `kept: ${item.item}: ${item.reason}${item.remedy ? `; cleared by: ${item.remedy}` : ''}`,
    )
  }
  for (const error of report.errors) {
    lines.push(`failed: ${error.item}: ${error.detail}; retry: ${error.retry}`)
  }
  if (!report.verdict.residue.length && !report.errors.length) lines.push('kept: none')
  return lines.join('\n')
}

export function reportedShipCleanupItems(
  report: Pick<ShipCleanupReport, 'kept'>,
): readonly ShipCleanupKeptItem[] {
  return selectReportedShipCleanupItems(report)
}

export function formatShipCleanupReportedItem(item: ShipCleanupKeptItem): string {
  return `reported: ${item.item}: ${item.reason}; stays until open task ${item.taskKey} closes${item.remedy ? `; remedy after task closes: ${item.remedy}` : ''}`
}

function formatCallerOwnedKeptItem(item: ShipCleanupKeptItem): string {
  if (item.owner === 'caller-process-group')
    return `information: kept ${item.item}: tree is kept, held only by this command's own processes (pids ${item.callerGroupHolderPids!.join(', ')}), and ${PLATFORM_SLUG} machine sweep releases it`
  return `information: kept ${item.item}: ${item.reason}${item.remedy ? `; cleared by: ${item.remedy}` : ''}`
}
