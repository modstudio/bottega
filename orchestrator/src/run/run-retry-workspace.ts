// concern: run-retry-workspace
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
/** Resolves and validates the retained or reprovisioned tree used by a fresh retry. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { db } from '../database/db.ts'
import { gitContext } from '../git/git-environment.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import { projectByName, resolvedWorktreeTool } from '../project/projects.ts'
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
import { type ResumeTreePlan, resumeTreePlan } from './resume-tree.ts'
import { recordedRunLivenessFacts, runAlive } from './run-alive.ts'
import { refuseHeldContinuationBranch, resumeLaunchForRoot } from './run-control.ts'
import { runLeaseState } from './run-lease.ts'
import { recordedOwnerProcess } from './run-owner-session-liveness.ts'
import type { RunResumeOptions } from './run-resume-options.ts'
import { decideWritingRetryWorkspace, type RetryBranchTipRelation } from './run-retry.ts'

export type WritingRetryWorkspace = {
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
  const answer = isAncestor(projectPath, recordedTip, liveTip)
  if (answer.kind === 'cannot-tell')
    throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
  return answer.kind === 'yes' ? 'descendant' : 'diverged'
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
  liveTip: string,
  recordedTip: string,
) {
  const worktreeTool = resolvedWorktreeTool(project)
  return resumeTreePlan({
    rootId: input.rootId,
    branch,
    recordedTreeMatches: false,
    hasCreate: Boolean(worktreeTool?.create || worktreeTool?.recipe || worktreeTool?.recipePath),
    branchTip: liveTip,
    retainedTip: null,
    recordedTip,
  })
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

export function resolveWritingRetryWorkspace(
  input: WritingRetryWorkspaceInput,
): WritingRetryWorkspace {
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
  if (!project) {
    throw new Error(
      `run ${input.id} cannot retry on its branch: no registered project contains its recorded checkout`,
    )
  }
  const branch = latest.branch ?? input.branchKept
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
  const latestTreeLive = recordedRetryTreeIsLive(latest, input.strandedRecordOnly)
  const decision = decideWritingRetryWorkspace({
    treeExists: Boolean(attachedTree),
    treeLive: attachedTree?.ownerRunId === latest.record_id ? latestTreeLive : false,
    branchTipRelation: relation,
  })
  if (decision.action === 'refuse-branch') {
    if (decision.relation === 'missing') {
      throw new Error(
        `run ${input.id} branch ${branch} is gone; recorded tip ${recordedTip}; ` +
          `start over with ${startOver}`,
      )
    }
    throw new Error(
      `run ${input.id} branch ${branch} tip ${liveTip} does not descend from recorded tip ${recordedTip}; ` +
        `start over with ${startOver}`,
    )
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
  if (!liveTip) throw new Error(`run ${input.id} branch ${branch} has no live tip`)
  if (decision.action === 'reuse-tree') {
    return {
      cwd: attachedTree!.worktree.path,
      commit: liveTip,
      worktree: attachedTree!.worktree,
      recordedWorktreeOwnerRunId: attachedTree!.ownerRunId,
    }
  }
  const plan = retryResumeTreePlan(input, project, branch, liveTip, recordedTip)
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
    latest.worktree,
    plan,
    chainTreePaths(input.rootId),
    input.cursorWorktree ?? null,
    input.cursorTreeAttribution,
  )
  const worktreeTool = resolvedWorktreeTool(project)
  if (worktreeTool?.create && !worktreeTool.recipe && !worktreeTool.recipePath) {
    throw new Error(
      `run ${input.id} cannot reopen branch ${branch}: its command-template lifecycle cannot open an existing branch; ` +
        `start over with ${startOver}`,
    )
  }
  return { cwd: project.path, commit: liveTip, worktree: null, treePlan: plan }
}
