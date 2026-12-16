// concern: session close-out
/** Gathers one session's lifecycle inventory and delegates release to each existing owner. */

import type { Database } from 'bun:sqlite'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { branchVerdictRemedy } from '../branch/branch-prune-remedy.ts'
import { isPruneSafeLandingState } from '../branch/branch-state.ts'
import { branchesReport, pruneBranch } from '../branch/branches.ts'
import { observeTaskStatus } from '../branch/task-status-observation.ts'
import { reconcileAbsentClaims } from '../cleanup/claim-reconciliation.ts'
import type { CleanupPresentation } from '../cleanup/cleanup.ts'
import { closeOutRun } from '../close/close-out.ts'
import { releaseChangeTreeByPath } from '../lifecycle/reconciler-adapter.ts'
import { annotateHeldLandingInFlight } from '../close/close-out-in-flight.ts'
import { type HeldTreeJson, heldTreeFromError, heldTreeJson } from '../close/close-out-report.ts'
import { sessionId as callingSessionId, db, writableDb, writeTransaction } from '../database/db.ts'
import { gitResult, repoRootOf, targetGitEnvironment } from '../git/git-environment.ts'
import { projectAt, projectByName, resolvedWorktreeTool } from '../project/projects.ts'
import { openQuestionStages } from '../question-store/question-store-read.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { currentOrphanProcesses } from '../resources/process-inventory.ts'
import { refGuardDirectory } from '../resources/ref-guard.ts'
import { parseRetainedRef } from '../resources/resource-inventory.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import { observeGrokTrustHeadings } from '../sandbox/grok-trust.ts'
import {
  formatShipCleanupReportedItem,
  reportedShipCleanupItems,
  shipCleanup,
} from '../ship-cleanup/ship-cleanup.ts'
import type { TaskFlowOpenSessionStageRow as OpenCursor } from '../workflow/task-flow-store.ts'
import { hasAbsentTreeTeardownPlanWithRegisteredRemoveCommand } from '../worktree/worktree-remove.ts'
import { gatherHeartbeatRequirementInput } from './heartbeat-requirement-adapter.ts'
import {
  HEARTBEAT_REQUIRED_REFUSAL_CODE,
  heartbeatRequirementDecision,
} from './heartbeat-requirement-decision.ts'
import { releaseSessionCursors } from './session-close-out-cursors.ts'
import {
  classifySessionCloseOut,
  classifyUnreadableProject,
  isLiveSessionRun,
  ownsUnreadableProjectWork,
  plannedSessionRunRoots,
  plannedTreeOwnerMatches,
  type SessionHeldRunResources,
  type SessionMechanicalAction,
  type SessionOwnedBranch,
  type SessionOwnedRun,
  type SessionOwnershipFacts,
  sessionCloseOutRecommendation,
  sessionCloseOutRecord,
  sessionCloseOutVerdict,
  sessionOwnedRunIds,
} from './session-close-out-decision.ts'
import { sessionCloseOutObligationItems } from './session-close-out-obligation-adapter.ts'
import { closeOutSessionOutbox } from './session-close-out-outbox.ts'
import type {
  SessionErrorLine,
  SessionProcessLine,
  SessionWarningLine,
} from './session-close-out-report.ts'
import {
  sessionResourceReleaseDryRunLines,
  sessionResourceReleaseTargets,
} from './session-close-out-resource-release.ts'
import { reclaimSessionReleasedTree } from './session-close-out-resource-release-adapter.ts'
import { insertSessionCloseOutRecord } from './session-close-out-store.ts'
import {
  closeOutSessionContext,
  type SessionContextLifecycleReport,
} from './session-context-lifecycle.ts'

type ShipCleanupKeptItem = Awaited<ReturnType<typeof shipCleanup>>['kept'][number]

export const SESSION_CLOSE_OUT_RESIDUE_EXIT_CODE = 1

type OwnedClaim = {
  record_id: string
  root_run_record_id: string
  number: number
  kind: string
  allocation_key: string
  state: string
}
export type ActiveLanding = { record_id: string; project: string; branch: string; status: string }
type IncompleteReview = { record_id: string; number: number }
type UnprovedBranchEvidence = {
  project: string
  branch: string
  taskKey: string | null
  taskStatus: string
  commitsAhead: number
  patchEquivalence: string
  lastActivity: string | null
  liveRun: boolean
  liveTree: string | null
  remedy: string
}

export type SessionCloseOutReport = {
  session: string
  dryRun: boolean
  resume: boolean
  owned: {
    runs: SessionOwnedRun[]
    branches: SessionOwnedBranch[]
    claims: OwnedClaim[]
    landings: ActiveLanding[]
    reviews: IncompleteReview[]
    cursors: OpenCursor[]
    contextItems: SessionContextLifecycleReport['items']
  }
  mechanical: string[]
  reported: string[]
  kept: string[]
  parked: string[]
  process: SessionProcessLine[]
  warnings: SessionWarningLine[]
  errors: SessionErrorLine[]
  heldTrees: HeldTreeJson[]
  verdict: { clean: boolean; residue: number }
  recommendation: 'clear' | 'brief'
}

type ReleaseSessionResourcesOptions = {
  session?: string
  dryRun?: boolean
  resume?: boolean
}

type RunRow = {
  record_id: string
  parent_run_record_id: string | null
  number: number
  status: string
  job: string
  worktree: string | null
  project: string | null
  launch_key: string | null
  minted_branch: string | null
  session_id: string | null
}

export function ownedRuns(database: Database, session: string): SessionOwnedRun[] {
  const identities = database
    .query('SELECT record_id,parent_run_record_id,session_id FROM run ORDER BY number')
    .all() as {
    record_id: string
    parent_run_record_id: string | null
    session_id: string | null
  }[]
  const ownedIds = sessionOwnedRunIds(
    session,
    identities.map((row) => ({
      recordId: row.record_id,
      parentRecordId: row.parent_run_record_id,
      sessionId: row.session_id,
    })),
  )
  if (!ownedIds.length) return []
  const placeholders = ownedIds.map(() => '?').join(',')
  const rows = database
    .query(
      `SELECT r.record_id,r.parent_run_record_id,r.number,r.status,r.job,r.worktree,r.session_id,
              p.name project,r.launch_key,r.minted_branch
         FROM run r LEFT JOIN project p ON p.record_id=r.project_record_id
        WHERE r.record_id IN (${placeholders})
        ORDER BY r.number`,
    )
    .all(...ownedIds) as RunRow[]
  return rows.map((row) => ({
    recordId: row.record_id,
    rootRecordId: row.parent_run_record_id ?? row.record_id,
    sessionId: row.session_id,
    number: row.number,
    status: row.status,
    architectTree: isSyntheticLifecycleJob(row.job),
    worktree: row.worktree,
    project: row.project,
    taskKey: row.launch_key,
    mintedBranch: row.minted_branch,
    dirty: row.worktree ? worktreeDirty(row.worktree) : false,
  }))
}

function worktreeDirty(path: string): boolean {
  if (!existsSync(path)) return false
  const result = Bun.spawnSync(['git', 'status', '--porcelain'], {
    cwd: path,
    env: targetGitEnvironment(path),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return result.exitCode !== 0 || result.stdout.length > 0
}

function ownedClaims(database: Database, roots: readonly string[]): OwnedClaim[] {
  if (!roots.length) return []
  const placeholders = roots.map(() => '?').join(',')
  return database
    .query(
      `SELECT record_id,root_run_record_id,number,kind,allocation_key,state FROM resource_claim
        WHERE root_run_record_id IN (${placeholders}) AND state='claimed'
        ORDER BY claimed_at,record_id`,
    )
    .all(...roots) as OwnedClaim[]
}

export function activeLandings(database: Database, session: string): ActiveLanding[] {
  return database
    .query(
      `SELECT record_id,project,branch,status FROM landing
        WHERE session_id=? AND status IN ('queued','running') ORDER BY started_at`,
    )
    .all(session) as ActiveLanding[]
}

function incompleteReviews(database: Database, session: string): IncompleteReview[] {
  return database
    .query(
      `SELECT DISTINCT review.record_id,review.number FROM review
       JOIN review_lens lens ON lens.review_record_id=review.record_id
       JOIN run ON run.record_id=lens.run_record_id
       WHERE run.session_id=? AND
        (review.completed_at IS NULL OR EXISTS
          (SELECT 1 FROM review_finding finding
            WHERE finding.review_record_id=review.record_id AND finding.disposition IS NULL))
       ORDER BY review.number`,
    )
    .all(session) as IncompleteReview[]
}

async function openCursors(database: Database, session: string): Promise<OpenCursor[]> {
  return await openQuestionStages(database, session)
}

async function observeOwnedBranch(
  item: { project: string; branch: string; taskKey: string | null },
  runs: readonly SessionOwnedRun[],
  projectReport: ReturnType<typeof branchesReport>['projects'][number],
): Promise<{ branch: SessionOwnedBranch; evidence: UnprovedBranchEvidence | null } | null> {
  const row = projectReport.keys
    .flatMap((key) => key.branches)
    .find((branch) => branch.branch === item.branch)
  if (!row) return null
  const branch: SessionOwnedBranch = { ...item, state: row.state }
  if (isPruneSafeLandingState(row.state)) return { branch, evidence: null }
  const project = projectByName(item.project)
  const activity = project ? gitResult(['show', '-s', '--format=%cI', row.tip], project.path) : null
  const lastActivity = activity?.ok ? activity.stdout.trim() || null : null
  return {
    branch,
    evidence: {
      ...item,
      taskStatus: (await observeTaskStatus(item.taskKey, item.project)).detail,
      commitsAhead: row.commitsNotOnTrunk,
      patchEquivalence:
        row.state === 'unknown' ? `unknown${row.error ? `: ${row.error}` : ''}` : 'none found',
      lastActivity,
      liveRun: row.liveRun,
      liveTree: row.checkedOut
        ? (runs.find(
            (run) =>
              run.project === item.project && run.mintedBranch === item.branch && run.worktree,
          )?.worktree ?? 'checked out')
        : null,
      remedy: branchVerdictRemedy(
        row.state === 'unknown'
          ? 'unknown'
          : row.state === 'superseded'
            ? 'superseded'
            : 'unlanded',
        item.project,
        item.branch,
        item.taskKey,
      ),
    },
  }
}

export async function branchFacts(runs: readonly SessionOwnedRun[], dryRun: boolean) {
  const wanted = new Map<string, { project: string; branch: string; taskKey: string | null }>()
  for (const run of runs) {
    if (run.project && run.mintedBranch)
      wanted.set(`${run.project}\0${run.mintedBranch}`, {
        project: run.project,
        branch: run.mintedBranch,
        taskKey: run.taskKey,
      })
  }
  const branches: SessionOwnedBranch[] = []
  const evidence: UnprovedBranchEvidence[] = []
  const byProject = Map.groupBy(wanted.values(), (item) => item.project)
  for (const [project, items] of byProject) {
    const projectReport = branchesReport({
      project,
      repairLandings: !dryRun,
      dryRunLandingRepair: dryRun,
    }).projects[0]!
    for (const item of items) {
      const observation = await observeOwnedBranch(item, runs, projectReport)
      if (!observation) continue
      branches.push(observation.branch)
      if (observation.evidence) evidence.push(observation.evidence)
    }
  }
  return { branches, evidence }
}

type ResourceObservationError = SessionCloseOutReport['errors'][number] & {
  project: string
  failureKind: 'unregistered' | 'unreadable'
}
type ProjectRootResources = {
  rootRecordId: string
  memberRecordIds: string[]
  members: readonly SessionOwnedRun[]
  project: string
  repository: string
}

function resolveRootResources(
  rootRecordId: string,
  members: readonly SessionOwnedRun[],
): { resources: ProjectRootResources | null; error?: ResourceObservationError } {
  const project = members.find((member) => member.project)?.project
  if (!project) return { resources: null }
  const registered = projectByName(project)
  if (!registered)
    return {
      resources: null,
      error: {
        project,
        failureKind: 'unregistered',
        item: `project ${project}`,
        detail: 'run resource state could not be read: project is not registered',
        retry: `${PLATFORM_SLUG} machine doctor`,
      },
    }
  try {
    const presentTree = members.find(
      (member) => member.worktree && existsSync(member.worktree),
    )?.worktree
    return {
      resources: {
        rootRecordId,
        memberRecordIds: members.map((member) => member.recordId),
        members,
        project,
        repository: (presentTree ? repoRootOf(presentTree) : null) ?? registered.path,
      },
    }
  } catch (cause) {
    return {
      resources: null,
      error: {
        project,
        failureKind: 'unreadable',
        item: `project ${project}`,
        detail: `run resource state could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
        retry: `${PLATFORM_SLUG} machine doctor`,
      },
    }
  }
}

function observeRepositoryHeldResources(
  repository: string,
  projectRoots: readonly ProjectRootResources[],
): { guardRoots: string[]; retainedRoots: string[]; teardownRoots: string[] } {
  const registeredRemoveCommand = Boolean(resolvedWorktreeTool(projectAt(repository))?.remove)
  const guardDirectory = refGuardDirectory(repository)
  if (!guardDirectory) throw new Error(`git common directory could not be read at ${repository}`)
  const retained = Bun.spawnSync(
    ['git', 'for-each-ref', '--format=%(refname)', 'refs/orch/retained'],
    {
      cwd: repository,
      env: targetGitEnvironment(repository),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  if (retained.exitCode !== 0)
    throw new Error(
      `retained refs could not be read: ${retained.stderr.toString().trim() || `exit ${retained.exitCode}`}`,
    )
  const retainedIds = new Set(
    retained.stdout
      .toString()
      .split('\n')
      .flatMap((ref) => parseRetainedRef(ref) ?? []),
  )
  return {
    guardRoots: projectRoots
      .filter(({ memberRecordIds }) =>
        memberRecordIds.some((recordId) => existsSync(`${guardDirectory}/${recordId}`)),
      )
      .map(({ rootRecordId }) => rootRecordId),
    retainedRoots: projectRoots
      .filter(({ memberRecordIds }) =>
        memberRecordIds.some((recordId) => retainedIds.has(recordId.toLowerCase())),
      )
      .map(({ rootRecordId }) => rootRecordId),
    teardownRoots: projectRoots
      .filter(
        ({ rootRecordId, members }) =>
          !members.some((member) => Boolean(member.worktree && existsSync(member.worktree))) &&
          hasAbsentTreeTeardownPlanWithRegisteredRemoveCommand(
            rootRecordId,
            registeredRemoveCommand,
          ),
      )
      .map(({ rootRecordId }) => rootRecordId),
  }
}

function observeRepositoryGroup(
  repository: string,
  projectRoots: readonly ProjectRootResources[],
): {
  guardRoots: string[]
  retainedRoots: string[]
  teardownRoots: string[]
  unknownRoots: string[]
  errors: ResourceObservationError[]
} {
  try {
    return {
      ...observeRepositoryHeldResources(repository, projectRoots),
      unknownRoots: [],
      errors: [],
    }
  } catch (cause) {
    const detail = `run resource state could not be read: ${cause instanceof Error ? cause.message : String(cause)}`
    return {
      guardRoots: [],
      retainedRoots: [],
      teardownRoots: [],
      unknownRoots: projectRoots.map((item) => item.rootRecordId),
      errors: [...new Set(projectRoots.map((item) => item.project))].map((project) => ({
        project,
        failureKind: 'unreadable' as const,
        item: `project ${project}`,
        detail,
        retry: `${PLATFORM_SLUG} machine doctor`,
      })),
    }
  }
}

function heldGitRunResources(roots: ReadonlyMap<string, readonly SessionOwnedRun[]>): {
  guardRoots: Set<string>
  retainedRoots: Set<string>
  teardownRoots: Set<string>
  unknownRoots: Set<string>
  errors: ResourceObservationError[]
} {
  const resolutions = [...roots].map(([rootRecordId, members]) => ({
    rootRecordId,
    ...resolveRootResources(rootRecordId, members),
  }))
  const resolvedRoots = resolutions.flatMap(({ resources }) => (resources ? [resources] : []))
  const byRepository = Map.groupBy(resolvedRoots, (item) => item.repository)
  const observations = [...byRepository].map(([repository, projectRoots]) =>
    observeRepositoryGroup(repository, projectRoots),
  )
  const unresolved = resolutions.filter(({ resources }) => !resources)
  return {
    guardRoots: new Set(observations.flatMap(({ guardRoots }) => guardRoots)),
    retainedRoots: new Set(observations.flatMap(({ retainedRoots }) => retainedRoots)),
    teardownRoots: new Set(observations.flatMap(({ teardownRoots }) => teardownRoots)),
    unknownRoots: new Set([
      ...unresolved.map(({ rootRecordId }) => rootRecordId),
      ...observations.flatMap(({ unknownRoots }) => unknownRoots),
    ]),
    errors: [
      ...unresolved.flatMap(({ error }) => (error ? [error] : [])),
      ...observations.flatMap(({ errors }) => errors),
    ],
  }
}

export function heldRunResources(
  database: Database,
  runs: readonly SessionOwnedRun[],
): { resources: SessionHeldRunResources[]; errors: ResourceObservationError[] } {
  const roots = new Map<string, SessionOwnedRun[]>()
  for (const run of runs) roots.set(run.rootRecordId, [...(roots.get(run.rootRecordId) ?? []), run])
  if (!roots.size) return { resources: [], errors: [] }
  const placeholders = [...roots].map(() => '?').join(',')
  const claimedRoots = new Set(
    (
      database
        .query(
          `SELECT DISTINCT root_run_record_id FROM resource_claim
            WHERE root_run_record_id IN (${placeholders}) AND state='claimed'`,
        )
        .all(...roots.keys()) as { root_run_record_id: string }[]
    ).map((row) => row.root_run_record_id),
  )
  const { guardRoots, retainedRoots, teardownRoots, unknownRoots, errors } =
    heldGitRunResources(roots)
  return {
    resources: [...roots].map(([rootRecordId, members]) => ({
      rootRecordId,
      worktree: members.some((member) => Boolean(member.worktree && existsSync(member.worktree))),
      refGuard: guardRoots.has(rootRecordId),
      retainedRef: retainedRoots.has(rootRecordId),
      claim: claimedRoots.has(rootRecordId),
      owesRecordedTeardown: teardownRoots.has(rootRecordId),
      unknown: unknownRoots.has(rootRecordId),
    })),
    errors,
  }
}

async function gather(database: Database, session: string, dryRun: boolean) {
  const runs = ownedRuns(database, session)
  const roots = [...new Set(runs.map((run) => run.rootRecordId))]
  const claims = ownedClaims(database, roots)
  const landings = activeLandings(database, session)
  const reviews = incompleteReviews(database, session)
  const cursors = await openCursors(database, session)
  const branchInventory = await branchFacts(runs, dryRun)
  const held = heldRunResources(database, runs)
  const facts: SessionOwnershipFacts = {
    session,
    runs,
    branches: branchInventory.branches,
    heldRunResources: held.resources,
    claims: claims.map((claim) => ({ recordId: claim.record_id, number: claim.number })),
    landingIds: landings.map((landing) => landing.record_id),
    reviewIds: reviews.map((review) => review.record_id),
  }
  return {
    runs,
    claims,
    landings,
    reviews,
    cursors,
    heldRunResources: held.resources,
    observationErrors: held.errors,
    ...branchInventory,
    classification: classifySessionCloseOut(facts),
  }
}

type GatheredSessionResources = Awaited<ReturnType<typeof gather>>

function assertHeartbeatAllowsCloseOut(
  session: string,
  inventory: GatheredSessionResources,
  database: Database,
): void {
  const decision = heartbeatRequirementDecision(
    gatherHeartbeatRequirementInput(
      session,
      'close-out',
      inventory.runs.some((run) => isLiveSessionRun(run.status)) || inventory.landings.length > 0,
    ),
  )
  if (
    decision.kind === 'allow' ||
    passRefusal(HEARTBEAT_REQUIRED_REFUSAL_CODE, { kind: 'session', id: session }, database)
  ) {
    return
  }
  throw new Error(decision.message)
}

const silentPresentation: CleanupPresentation = {
  log: () => {},
  error: () => {},
  setExitCode: () => {},
  keptBranchLine: (branch) => `kept branch ${branch}`,
}

function mechanicalLabel(action: SessionMechanicalAction): string {
  if (action.kind === 'reconcile-claims')
    return `reconcile claims ${action.claims.map((claim) => claim.number).join(',')}`
  if (action.kind === 'close-run') return `close run ${action.runId}`
  if (action.kind === 'remove-tree') return `remove tree ${action.path}`
  return `${action.kind} ${action.project}:${action.branch}`
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function currentTreeOwners(database: Database, path: string): { runId: string; path: string }[] {
  const wanted = canonicalPath(path)
  return (
    database.query('SELECT record_id,worktree FROM run WHERE worktree IS NOT NULL').all() as {
      record_id: string
      worktree: string
    }[]
  )
    .filter((row) => canonicalPath(row.worktree) === wanted)
    .map((row) => ({ runId: row.record_id, path: wanted }))
}

async function throwUnlessReleased(result: Awaited<ReturnType<typeof closeOutRun>>): Promise<void> {
  const annotated = await annotateHeldLandingInFlight(result)
  if (['released', 'absent'].includes(annotated.outcome) || annotated.reportOutcome === 'kept') return
  const error = new Error(`${annotated.outcome}: ${annotated.detail}`)
  const held = heldTreeJson(annotated)
  if (held) Object.assign(error, { heldTree: held })
  throw error
}

function recordMechanicalFailure(
  report: SessionCloseOutReport,
  label: string,
  session: string,
  cause: unknown,
): void {
  const held = heldTreeFromError(cause)
  if (held) report.heldTrees.push(held)
  report.errors.push({
    item: label,
    detail: cause instanceof Error ? cause.message : String(cause),
    retry: `${PLATFORM_SLUG} session close-out --session ${session}`,
  })
}

async function applyMechanicalAction(
  action: SessionMechanicalAction,
  database: Database,
): Promise<
  | { kind: 'released'; runId: string }
  | { kind: 'reported'; items: readonly ShipCleanupKeptItem[] }
  | { kind: 'complete' }
> {
  if (action.kind === 'close-run') {
    const result = await closeOutRun(action.runId, {
      intent: 'requested',
      releaseChangeTree: releaseChangeTreeByPath,
    })
    await throwUnlessReleased(result)
    if (result.reportOutcome === 'kept')
      return {
        kind: 'reported',
        items: [
          {
            item: `run ${result.runId} worktree`,
            reason: result.detail,
            reasonKind: 'safety-hold',
            owner: 'other',
          },
        ],
      }
    return { kind: 'released', runId: result.runId }
  }
  if (action.kind === 'remove-tree') {
    const path = canonicalPath(action.path)
    if (!plannedTreeOwnerMatches(action.runId, path, currentTreeOwners(database, path)))
      throw new Error(
        `planned tree ${action.path} is no longer owned only by run ${action.runId}; gather again before removing it`,
      )
    const result = await closeOutRun(action.runId, {
      intent: 'requested',
      releaseChangeTree: releaseChangeTreeByPath,
    })
    await throwUnlessReleased(result)
    if (result.reportOutcome === 'kept')
      return {
        kind: 'reported',
        items: [
          {
            item: `run ${result.runId} worktree`,
            reason: result.detail,
            reasonKind: 'safety-hold',
            owner: 'other',
          },
        ],
      }
    return { kind: 'released', runId: result.runId }
  }
  if (action.kind === 'ship-cleanup') {
    const result = await shipCleanup(action.branch, { project: action.project })
    if (!result.verdict.clean)
      throw new Error(
        result.errors.map((error) => error.detail).join('; ') ||
          result.kept.map((item) => item.reason).join('; '),
      )
    return { kind: 'reported', items: reportedShipCleanupItems(result) }
  }
  if (action.kind === 'prune-branch') {
    const result = pruneBranch({ project: action.project, branch: action.branch })
    if (result.errors.length || result.kept.some((item) => item.branch === action.branch))
      throw new Error(
        [...result.errors, ...result.kept.map((item) => `${item.branch}: ${item.reason}`)].join(
          '; ',
        ),
      )
    return { kind: 'complete' }
  }
  reconcileAbsentClaims({
    dryRun: false,
    claimIds: action.claims.map((claim) => claim.recordId),
    presentation: silentPresentation,
    trust: observeGrokTrustHeadings(),
    database,
  })
  return { kind: 'complete' }
}

function liveRunProcessItem(
  item: Extract<
    GatheredSessionResources['classification']['process'][number],
    { kind: 'live-run' }
  >,
): SessionProcessLine {
  return {
    item: `run ${item.number}`,
    reason: `run is ${item.status}`,
    evidence: `run ${item.runId} remains alive`,
    remedy:
      item.status === 'asking'
        ? `${PLATFORM_SLUG} question answer <question> then ${PLATFORM_SLUG} run continue ${item.number}`
        : `${PLATFORM_SLUG} run stop ${item.number}`,
  }
}

function unprovedBranchProcessItem(
  inventory: GatheredSessionResources,
  item: Extract<
    GatheredSessionResources['classification']['process'][number],
    { kind: 'unproved-branch' }
  >,
): SessionProcessLine {
  const evidence = inventory.evidence.find(
    (row) => row.project === item.project && row.branch === item.branch,
  )
  return {
    item: `branch ${item.project}:${item.branch}`,
    reason: 'unique work is not proved landed or empty',
    evidence: evidence
      ? `${evidence.commitsAhead} commit(s) ahead; patch equivalence ${evidence.patchEquivalence}; task ${evidence.taskKey ?? 'unkeyed'} is ${evidence.taskStatus}; last activity ${evidence.lastActivity ?? 'unknown'}; live run ${evidence.liveRun ? 'yes' : 'no'}; live tree ${evidence.liveTree ?? 'no'}`
      : 'branch proof is unavailable',
    remedy:
      evidence?.remedy ??
      `${PLATFORM_SLUG} tree branch dispose ${item.project}:${item.branch} --reason <abandoned|superseded|throwaway> --note "<why>"`,
  }
}

function processReportItem(
  inventory: GatheredSessionResources,
  item: GatheredSessionResources['classification']['process'][number],
): SessionProcessLine {
  switch (item.kind) {
    case 'live-run':
      return liveRunProcessItem(item)
    case 'dirty-tree':
      return {
        item: `dirty tree ${item.path}`,
        reason: 'the tree has uncommitted work and requires a disposal ruling',
        evidence: `run ${item.number} (${item.runId}) owns the tree`,
        remedy: `${PLATFORM_SLUG} run abandon ${item.number} --force --note "<why this work may be disposed>"`,
      }
    case 'unproved-branch':
      return unprovedBranchProcessItem(inventory, item)
    case 'landing': {
      const landing = inventory.landings.find((row) => row.record_id === item.landingId)!
      return {
        item: `landing ${landing.record_id}`,
        reason: `landing is ${landing.status}`,
        evidence: `${landing.project}:${landing.branch}`,
        remedy: `${PLATFORM_SLUG} pr check ${landing.branch}`,
      }
    }
    case 'review': {
      const review = inventory.reviews.find((row) => row.record_id === item.reviewId)!
      return {
        item: `review ${review.number}`,
        reason: 'review is incomplete',
        evidence: review.record_id,
        remedy: `${PLATFORM_SLUG} review triage ${review.number} <ordinal>`,
      }
    }
  }
}

function appendClassifiedProcessItems(
  report: SessionCloseOutReport,
  inventory: GatheredSessionResources,
): void {
  for (const item of inventory.classification.process)
    report.process.push(processReportItem(inventory, item))
}

function appendArgumentProcesses(
  report: SessionCloseOutReport,
  inventory: GatheredSessionResources,
): void {
  const projectRows = [
    ...new Set(inventory.runs.flatMap((run) => (run.project ? [run.project] : []))),
  ].flatMap((name) => {
    const project = projectByName(name)
    return project ? [project] : []
  })
  if (!projectRows.length) return
  for (const process of currentOrphanProcesses(projectRows).orphans.filter(
    (row) => row.match === 'argument',
  ))
    report.process.push({
      item: `process ${process.pid}`,
      reason: 'argument-only process match requires a ruling',
      evidence: process.command,
      remedy: `${PLATFORM_SLUG} machine reclaim orphan-process ${process.pid}`,
    })
}

function appendObservationFailures(
  report: SessionCloseOutReport,
  inventory: GatheredSessionResources,
  errors: readonly ResourceObservationError[],
): void {
  for (const error of errors) {
    const project = error.project
    if (
      classifyUnreadableProject(
        ownsUnreadableProjectWork({
          project,
          runs: inventory.runs,
          branches: inventory.branches,
          heldRunResources: inventory.heldRunResources,
          cursors: inventory.cursors,
        }),
      ) === 'error'
    ) {
      if (
        !report.errors.some(
          (candidate) => candidate.item === error.item && candidate.detail === error.detail,
        )
      )
        report.errors.push({ item: error.item, detail: error.detail, retry: error.retry })
      continue
    }
    if (
      !report.warnings.some(
        (candidate) => candidate.item === error.item && candidate.detail === error.detail,
      )
    )
      report.warnings.push({
        item: error.item,
        detail: error.detail,
        cleanup:
          error.failureKind === 'unregistered'
            ? `register the checkout with ${PLATFORM_SLUG} project add <path> --name ${project}`
            : `repair the registered checkout, or remove its stale register entry with ` +
              `${PLATFORM_SLUG} project remove ${project}`,
      })
  }
}

async function applySessionMechanicalActions(
  report: SessionCloseOutReport,
  inventory: GatheredSessionResources,
  database: Database,
  session: string,
  dryRun: boolean,
): Promise<void> {
  const releasedRoots: string[] = []
  for (const action of inventory.classification.mechanical) {
    const label = mechanicalLabel(action)
    if (dryRun) {
      report.mechanical.push(`would ${label}`)
      continue
    }
    try {
      const result = await applyMechanicalAction(action, database)
      if (result.kind === 'released') releasedRoots.push(result.runId)
      if (result.kind === 'reported')
        report.reported.push(...result.items.map(formatShipCleanupReportedItem))
      report.mechanical.push(label)
    } catch (cause) {
      recordMechanicalFailure(report, label, session, cause)
    }
  }
  const plannedRoots = plannedSessionRunRoots(inventory.classification.mechanical, inventory.runs)
  const resourceTargets = sessionResourceReleaseTargets(
    inventory.runs,
    dryRun ? plannedRoots : releasedRoots,
  )
  if (dryRun) report.mechanical.push(...sessionResourceReleaseDryRunLines(resourceTargets))
  else
    for (const target of resourceTargets) {
      const release = reclaimSessionReleasedTree(target)
      report.mechanical.push(...release.mechanical)
      report.process.push(...release.process)
    }
}

async function finalSessionInventory(
  initial: Awaited<ReturnType<typeof gather>>,
  database: Database,
  session: string,
  dryRun: boolean,
): Promise<Awaited<ReturnType<typeof gather>>> {
  return dryRun || initial.classification.mechanical.length === 0
    ? initial
    : await gather(database, session, false)
}

/**
 * Close-out without writing a session_close_out record. Machine sweep uses this replay path so an
 * idempotent release does not create a second close-out invocation record.
 */
export async function releaseSessionResources(
  options: ReleaseSessionResourcesOptions = {},
): Promise<SessionCloseOutReport> {
  const session = options.session ?? callingSessionId()
  if (!session) throw new Error(`session identity is unavailable; pass --session <id>`)
  const dryRun = options.dryRun ?? false
  const resume = options.resume ?? false
  const database = dryRun ? db() : writableDb()
  const initial = await gather(database, session, dryRun)
  return releaseGatheredSessionResources({ session, dryRun, resume, database, initial })
}

async function releaseGatheredSessionResources(input: {
  session: string
  dryRun: boolean
  resume: boolean
  database: Database
  initial: GatheredSessionResources
}): Promise<SessionCloseOutReport> {
  const { session, dryRun, resume, database, initial } = input
  const context = await closeOutSessionContext({ session, dryRun, resume, database })
  const report: SessionCloseOutReport = {
    session,
    dryRun,
    resume,
    owned: {
      runs: initial.runs,
      branches: initial.branches,
      claims: initial.claims,
      landings: initial.landings,
      reviews: initial.reviews,
      cursors: initial.cursors,
      contextItems: context.items,
    },
    mechanical: [...context.mechanical],
    reported: [],
    kept: context.kept,
    parked: [],
    process: context.process,
    warnings: [],
    errors: [...context.errors],
    heldTrees: [],
    verdict: { clean: false, residue: 0 },
    recommendation: 'brief',
  }
  await applySessionMechanicalActions(report, initial, database, session, dryRun)
  const outbox = await closeOutSessionOutbox({ database, session, dryRun })
  report.mechanical.push(...outbox.mechanical)
  report.process.push(...outbox.process)
  report.warnings.push(...outbox.warnings)
  report.errors.push(...outbox.errors)
  const final = await finalSessionInventory(initial, database, session, dryRun)
  await releaseSessionCursors({ session, dryRun, cursors: final.cursors, database, report })
  appendObservationFailures(report, final, final.observationErrors)
  appendClassifiedProcessItems(report, final)
  report.process.push(...(await sessionCloseOutObligationItems(database, session, final.runs)))
  appendArgumentProcesses(report, final)
  const plannedRunRoots = new Set(
    dryRun ? plannedSessionRunRoots(initial.classification.mechanical, initial.runs) : [],
  )
  const plannedClaimIds = new Set(
    dryRun
      ? initial.classification.mechanical.flatMap((action) =>
          action.kind === 'reconcile-claims' ? action.claims.map((claim) => claim.recordId) : [],
        )
      : [],
  )
  report.verdict = sessionCloseOutVerdict({
    remainingRuns: final.runs.filter((run) => isLiveSessionRun(run.status)).length,
    remainingTrees: final.runs.filter(
      (run) =>
        run.worktree &&
        !plannedRunRoots.has(run.rootRecordId) &&
        final.claims.some(
          (claim) => claim.kind === 'worktree' && claim.allocation_key === run.worktree,
        ),
    ).length,
    remainingBranches: final.evidence.length,
    remainingClaims: final.claims.filter((claim) => !plannedClaimIds.has(claim.record_id)).length,
    remainingLandings: final.landings.length,
    remainingReviews: final.reviews.length,
    processItems: report.process.length,
    keptContextItems: report.kept.length,
    errors: report.errors.length,
  })
  report.recommendation = sessionCloseOutRecommendation({
    residue: report.verdict.residue,
    parkedCursors: report.parked.length,
  })
  return report
}

export async function closeOutSession(
  options: ReleaseSessionResourcesOptions = {},
): Promise<SessionCloseOutReport> {
  const session = options.session ?? callingSessionId()
  if (!session) throw new Error(`session identity is unavailable; pass --session <id>`)
  const dryRun = options.dryRun ?? false
  if (dryRun) return releaseSessionResources(options)
  let database: Database
  let report: SessionCloseOutReport
  if (session === callingSessionId()) {
    database = writableDb()
    const initial = await gather(database, session, false)
    assertHeartbeatAllowsCloseOut(session, initial, database)
    report = await releaseGatheredSessionResources({
      session,
      dryRun: false,
      resume: options.resume ?? false,
      database,
      initial,
    })
  } else {
    report = await releaseSessionResources(options)
    database = writableDb()
  }
  const row = sessionCloseOutRecord(report)
  writeTransaction(() => insertSessionCloseOutRecord(row, database), database)
  return report
}

export function formatSessionCloseOut(report: SessionCloseOutReport): string {
  const lines = [`session close-out ${report.session}${report.dryRun ? ' (dry run)' : ''}`]
  for (const item of report.mechanical) lines.push(`mechanical: ${item}`)
  lines.push(...report.reported)
  for (const item of report.kept) lines.push(`kept: ${item}`)
  for (const item of report.parked) lines.push(`parked: ${item}`)
  for (const item of report.process)
    lines.push(
      `remains: ${item.item}: ${item.reason}; evidence: ${item.evidence}; remedy: ${item.remedy}`,
    )
  for (const warning of report.warnings)
    lines.push(`warning: ${warning.item}: ${warning.detail}; cleanup: ${warning.cleanup}`)
  for (const error of report.errors)
    lines.push(`error: ${error.item}: ${error.detail}; retry: ${error.retry}`)
  if (report.dryRun && report.mechanical.length > 0) {
    lines.push(
      report.verdict.clean
        ? `owned items would be released by the ${report.mechanical.length} planned action(s); session would then be clean`
        : `owned items would be released by the ${report.mechanical.length} planned action(s); ${report.verdict.residue} owned item(s) would remain`,
    )
  } else {
    lines.push(
      report.verdict.clean
        ? 'clean: no close-out residue remains'
        : `not clean: ${report.verdict.residue} owned item(s) remain`,
    )
  }
  lines.push(
    report.recommendation === 'clear'
      ? 'recommendation: clear the conversation'
      : `recommendation: write a resume brief (${PLATFORM_SLUG} doc set --scope resume ...)`,
  )
  return lines.join('\n')
}
