// concern: run-retry-workspace

import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
import type { VerifiedTreeDestination } from '../lifecycle/tree-creation-admission.ts'
/** Resolves and validates the retained or reprovisioned tree used by a fresh retry. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { db } from '../database/db.ts'
import { gitContext } from '../git/git-environment.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { projectByName, resolvedWorktreeTool } from '../project/projects.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { assertBranchHasNoAliveOwner } from './branch-owner-guard.ts'
import { dirtyChainTreePath, refuseMissingChainTreeDatabase } from './chain-database-guard.ts'
import {
  type CursorTreeAttributionPort,
  chainTreePaths,
  noCursorTreeAttribution,
  prepareContinuationTreeAttachment,
} from './chain-tree-service.ts'
import { latestCheckpoint } from './checkpoint.ts'
import { retryLaunchDecision } from './continuation-tree-decision.ts'
import {
  continuationReadOnlyBase,
  continuationTreeCwd,
  requireContinuationTree,
} from './continuation-tree-service.ts'
import { readPushedTip, resumeOriginFacts } from './resume-origin.ts'
import {
  type PushedTip,
  type ResumeTreePlan,
  resumeOriginNotice,
  resumeTreePlan,
} from './resume-tree.ts'
import { recordedRunLivenessFacts, runAlive } from './run-alive.ts'
import { refuseHeldContinuationBranch, resumeLaunchForRoot } from './run-control.ts'
import { runLeaseState } from './run-lease.ts'
import { recordedOwnerProcess } from './run-owner-session-liveness.ts'
import type { RunResumeOptions } from './run-resume-options.ts'
import { decideWritingRetryWorkspace, type RetryBranchTipRelation } from './run-retry.ts'

export type WritingRetryWorkspace = {
  verifiedTreeDestination?: VerifiedTreeDestination
  cwd: string
  commit: string
  worktree: Worktree | null
  recordedWorktreeOwnerRunId?: string
  treePlan?: Extract<ResumeTreePlan, { action: 'recreate-on-branch' | 'recreate-then-restore' }>
}

export function writingRetryResumeOptions(input: {
  workspace: WritingRetryWorkspace
  rootId: string
  agent: string
  retireAsking: boolean
  sessionId: string | null
}): RunResumeOptions {
  if (input.workspace.treePlan?.notice) console.error(input.workspace.treePlan.notice)
  return {
    kind: 'retry-root',
    parent: input.rootId,
    agent: input.agent,
    retireAsking: input.retireAsking,
    turn: 1,
    sessionId: input.sessionId,
    worktree: input.workspace.worktree,
    recordedWorktreeOwnerRunId: input.workspace.recordedWorktreeOwnerRunId,
    treePlan: input.workspace.treePlan,
  }
}

export function resolveRetryLaunch(input: {
  rootId: string
  writesRepo: boolean
  inheritedCwd: string
  originalLaunchCwd: string | null
  launchBase: string | null
}) {
  const resumeLaunch = resumeLaunchForRoot(input.rootId)
  return retryLaunchDecision({
    writesRepo: input.writesRepo,
    inheritedCwd: input.inheritedCwd,
    originalLaunchCwd: input.originalLaunchCwd,
    base: resumeLaunch.base,
    launchBase: input.launchBase ?? undefined,
  })
}

export function resolveRetryTree(input: {
  rootId: string
  projectName: string | null
  projectPath: string | null
  readsRepo: boolean
  writesRepo: boolean
  reviewRef: string | null
  checkoutCwd: string
  baseCommit: string | null
  agent: string
  sessionId: string | null
}): { cwd: string; resume: RunResumeOptions | undefined } {
  if (input.writesRepo) return { cwd: input.checkoutCwd, resume: undefined }
  if (input.reviewRef) {
    return {
      cwd: input.projectPath ?? input.checkoutCwd,
      resume: {
        kind: 'retry-root',
        parent: input.rootId,
        agent: input.agent,
        turn: 1,
        sessionId: input.sessionId,
        worktree: null,
      },
    }
  }
  const decision = requireContinuationTree({
    rootId: input.rootId,
    projectName: input.projectName,
    projectPath: input.projectPath,
    readsRepo: input.readsRepo,
    writesRepo: false,
    recordedTreeMatches: false,
    recordedWorktree: null,
    writerTreeRecoverable: false,
    baseCommit: input.baseCommit,
  })
  const resume =
    decision.action === 'provision-reader-tree'
      ? {
          kind: 'retry-root' as const,
          parent: input.rootId,
          agent: input.agent,
          turn: 1,
          sessionId: input.sessionId,
          worktree: null,
          readOnlyBase: continuationReadOnlyBase(decision),
        }
      : undefined
  return {
    cwd: continuationTreeCwd(decision, input.checkoutCwd, input.projectPath),
    resume,
  }
}

export function branchTipRelation(
  projectPath: string,
  recordedTip: string,
  liveTip: string | null,
): RetryBranchTipRelation {
  if (!liveTip) return 'missing'
  if (liveTip === recordedTip) return 'recorded'
  return isAncestorOrThrow(projectPath, recordedTip, liveTip) ? 'descendant' : 'diverged'
}

type RetryWorkspaceRow = {
  record_id: string
  cwd: string | null
  worktree: string | null
  branch: string | null
  base_commit: string | null
  worktree_source: Worktree['source'] | null
  branch_kept_tip: string | null
  status: string
  pid: number | null
  executor: 'external' | 'harness'
  session_id: string | null
  started_at: string
  job: string
  session_last_seen: string | null
  harness_wall_bound_ms: number | null
}

type WritingRetryWorkspaceInput = {
  admitRebuild?: (
    project: ReturnType<typeof projectByName>,
    branch: string | null,
  ) => Promise<VerifiedTreeDestination | undefined>
  id: string
  rootId: string
  job: string
  launchKey: string | null
  repo: string | null
  projectId: string | null
  branchKept: string | null
  branchKeptTip: string | null
  strandedRecordOnly: boolean
  cursorWorktree?: string | null
  cursorTreeAttribution?: CursorTreeAttributionPort
}

function retryResumeTreePlan(
  input: WritingRetryWorkspaceInput,
  project: NonNullable<ReturnType<typeof projectByName>>,
  branch: string,
  liveTip: string | null,
  recordedTip: string,
  pushed: PushedTip,
) {
  const tips = { branchTip: liveTip, retainedTip: null, recordedTip }
  return resumeTreePlan({
    rootId: input.rootId,
    branch,
    recordedTreeMatches: false,
    commandTemplate: false,
    retryCommand: `${PLATFORM_SLUG} run retry ${input.id}`,
    ...tips,
    ...resumeOriginFacts(project.path, tips, pushed),
  })
}

function requireRetryLifecycle(
  project: NonNullable<ReturnType<typeof projectByName>>,
  id: string,
  branch: string,
  startOver: string,
) {
  const tool = resolvedWorktreeTool(project)
  if (resolveWorktreeLifecycle(tool).form === 'command-templates') {
    throw new Error(
      `run ${id} cannot reopen branch ${branch}: its command-template lifecycle cannot open an existing branch; ` +
        `start over with ${startOver}`,
    )
  }
}

function retryTipRejection(
  id: string,
  branch: string,
  liveTip: string | null,
  recordedTip: string,
  startOver: string,
): never {
  const reason = liveTip
    ? `tip ${liveTip} does not descend from recorded tip ${recordedTip}`
    : `is gone; recorded tip ${recordedTip}`
  throw new Error(`run ${id} branch ${branch} ${reason}; start over with ${startOver}`)
}

function retryContinuationAttachment(
  input: WritingRetryWorkspaceInput,
  projectPath: string,
  branch: string,
  liveTip: string | null,
) {
  return prepareContinuationTreeAttachment({
    rootId: input.rootId,
    projectPath,
    branch,
    branchTip: liveTip,
    cursorWorktree: input.cursorWorktree ?? null,
    cursorTreeAttribution: input.cursorTreeAttribution ?? noCursorTreeAttribution,
    retryCommand: `${PLATFORM_SLUG} run retry ${input.id}`,
    base: liveTip ?? undefined,
  })
}

function recordedRetryTreeIsLive(latest: RetryWorkspaceRow, strandedRecordOnly: boolean): boolean {
  return (
    !strandedRecordOnly &&
    runAlive({
      status: latest.status,
      lease: runLeaseState(latest.record_id),
      pidAlive: Boolean(latest.pid && pidAlive(latest.pid)),
      ...recordedRunLivenessFacts(
        latest,
        Date.now(),
        SESSION_LIVE_MS,
        recordedOwnerProcess(db(), latest.session_id),
      ),
    })
  )
}

export async function resolveWritingRetryWorkspace(
  input: WritingRetryWorkspaceInput,
): Promise<WritingRetryWorkspace> {
  const latest = db()
    .query(
      `SELECT record_id,cwd,worktree,branch,base_commit,worktree_source,branch_kept_tip,status,pid,
              executor,session_id,started_at,job,
              harness_wall_bound_ms,
              (SELECT last_seen FROM session_seen WHERE session_id=run.session_id) session_last_seen
       FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY turn DESC,number DESC LIMIT 1`,
    )
    .get(input.rootId, input.rootId) as RetryWorkspaceRow
  const project = input.repo ? projectByName(input.repo) : null
  const branch = latest.branch ?? input.branchKept
  if (!project) {
    await input.admitRebuild?.(null, branch)
    throw new Error(
      `run ${input.id} cannot retry on its branch: no registered project contains its recorded checkout`,
    )
  }
  const checkpoint = latestCheckpoint(db(), input.rootId)
  const recordedTip =
    latest.branch_kept_tip ?? input.branchKeptTip ?? checkpoint?.commit_sha ?? latest.base_commit
  const startOver = `${PLATFORM_SLUG} run start ${input.job} --key ${input.launchKey ?? '<key>'} ...`
  if (!branch || !recordedTip) {
    throw new Error(
      `run ${input.id} has no recorded run branch or tip; start over with ${startOver}`,
    )
  }
  const liveTip = gitContext(project.path, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)
  const relation = branchTipRelation(project.path, recordedTip, liveTip)
  const attachment = retryContinuationAttachment(input, project.path, branch, liveTip)
  const attachedTree = attachment?.tree ?? null
  const verifiedTreeDestination = attachedTree
    ? undefined
    : await input.admitRebuild?.(project, branch)
  if (!attachedTree) requireRetryLifecycle(project, input.id, branch, startOver)
  const pushed = await readRetryOrigin(project.path, branch, Boolean(attachedTree), relation)
  const { pushedTipRecoversBranch, recoveryNotice } = retryPushedRecovery(
    project.path,
    branch,
    recordedTip,
    liveTip,
    relation,
    pushed.tip,
  )
  const latestTreeLive = recordedRetryTreeIsLive(latest, input.strandedRecordOnly)
  const decision = decideWritingRetryWorkspace({
    treeExists: Boolean(attachedTree),
    treeLive: attachedTree?.ownerRunId === latest.record_id ? latestTreeLive : false,
    branchTipRelation: relation,
    pushedTipRecoversBranch,
  })
  if (decision.action === 'refuse-branch') {
    const notice = resumeOriginNotice(branch, pushed)
    if (notice) console.error(notice)
    retryTipRejection(input.id, branch, liveTip, recordedTip, startOver)
  }
  if (decision.action === 'refuse-live-owner') {
    throw new Error(
      `run ${latest.record_id} still has a live owner on worktree ${latest.worktree}; ` +
        `wait for or stop it, then retry ${PLATFORM_SLUG} run retry ${input.id}`,
    )
  }
  assertBranchHasNoAliveOwner({
    branch,
    conversationRootId: input.rootId,
    projectId: input.projectId,
    retryCommand: `${PLATFORM_SLUG} run retry ${input.id}`,
  })
  if (decision.action === 'reuse-tree' && liveTip) {
    if (recoveryNotice)
      console.error([resumeOriginNotice(branch, pushed), recoveryNotice].filter(Boolean).join('. '))
    return {
      cwd: attachedTree!.worktree.path,
      commit: liveTip,
      worktree: attachedTree!.worktree,
      recordedWorktreeOwnerRunId: attachedTree!.ownerRunId,
    }
  }
  return {
    ...rebuildRetryWorkspace({
      input,
      project,
      branch,
      liveTip,
      recordedTip,
      pushed,
      recordedWorktree: latest.worktree,
      recoveryNotice,
    }),
    verifiedTreeDestination,
  }
}

function rebuildRetryWorkspace(options: {
  input: WritingRetryWorkspaceInput
  project: NonNullable<ReturnType<typeof projectByName>>
  branch: string
  liveTip: string | null
  recordedTip: string
  pushed: PushedTip
  recordedWorktree: string | null
  recoveryNotice: string | undefined
}): WritingRetryWorkspace {
  const { input, project, branch, liveTip, recordedTip, pushed, recordedWorktree, recoveryNotice } =
    options
  const plan = retryResumeTreePlan(input, project, branch, liveTip, recordedTip, pushed)
  if (plan.action === 'refuse' && plan.reason) {
    if (plan.notice) console.error(plan.notice)
    throw new Error(plan.reason)
  }
  if (
    plan.action === 'attach-recorded' ||
    plan.action === 'attach-cursor-tree' ||
    plan.action === 'refuse'
  ) {
    throw new Error(`run ${input.id} could not prepare branch ${branch} for retry`)
  }
  refuseMissingChainTreeDatabase(input.rootId, {
    dirtyTreePath: dirtyChainTreePath(input.rootId),
    retryCommand: `${PLATFORM_SLUG} run retry ${input.id}`,
  })
  refuseHeldContinuationBranch(
    input.id,
    project.path,
    recordedWorktree,
    plan,
    chainTreePaths(input.rootId),
    input.cursorWorktree ?? null,
    input.cursorTreeAttribution,
  )
  const notice = [plan.notice, recoveryNotice].filter(Boolean).join('. ')
  return {
    cwd: project.path,
    commit: plan.tip,
    worktree: null,
    treePlan: notice ? { ...plan, notice } : plan,
  }
}

function retryPushedRecovery(
  projectPath: string,
  branch: string,
  recordedTip: string,
  liveTip: string | null,
  relation: RetryBranchTipRelation,
  pushedTip: string | null,
) {
  const liveTipContainsPushed =
    relation === 'diverged' && liveTipContainsPushedTip(projectPath, liveTip, pushedTip)
  return {
    pushedTipRecoversBranch:
      liveTipContainsPushed || (relation === 'missing' && Boolean(pushedTip)),
    recoveryNotice: liveTipContainsPushed
      ? `retrying on branch ${branch} at ${liveTip}; recorded tip ${recordedTip} is not included`
      : undefined,
  }
}

function liveTipContainsPushedTip(
  projectPath: string,
  liveTip: string | null,
  pushedTip: string | null,
): boolean {
  return Boolean(
    liveTip &&
      pushedTip &&
      (liveTip === pushedTip || isAncestorOrThrow(projectPath, pushedTip, liveTip)),
  )
}

function readRetryOrigin(
  projectPath: string,
  branch: string,
  attached: boolean,
  relation: RetryBranchTipRelation,
): Promise<PushedTip> {
  if (attached && relation !== 'diverged') return Promise.resolve({ source: 'absent', tip: null })
  return readPushedTip(projectPath, branch)
}
