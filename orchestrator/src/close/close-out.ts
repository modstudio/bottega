// concern: close-out
/**
 * Knows terminal outcome, branch uniqueness, worktree and resource ownership,
 * and reclamation. Must not know routing, contracts, transports, reviews, or
 * the CLI.
 */

import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { restoreBranch } from '../branch/branch-ref-guard.ts'
import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { gitContext } from '../git/git-environment.ts'
import * as idleKill from '../idle-kill.ts'
import {
  projectLockState,
  reclaimStaleProjectLock,
  withCleanupLock,
  withWorktreeLease,
  worktreeLeaseName,
} from '../project/project-lock.ts'
import { projectByRecordId } from '../project/projects.ts'
import {
  claimSettlement,
  isSharedReaderWorktreeClaim,
  type ResourceClaimState,
  sandboxDirectoryRelease,
  settleClaims,
  settledStateForCloseOut,
} from '../resources/resource-claims.ts'
import {
  conversationWorktreeSpellings,
  liveWorktreeSharers,
  otherConversationWorktreeSharers,
  recordedWorktreeSharerRunIds,
  worktreePathSpellings,
} from '../resources/resource-ownership.ts'
import { RUNS_DIR } from '../run/run-artifacts.ts'
import { removeFreeRunCloseOutLease, removeFreeRunLease } from '../run/run-lease.ts'
import { processTable, terminateRunProcesses } from '../run/run-process.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { branchTip, removeFor } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { releaseAbsentCloseOutResidue } from './absent-close-out-residue.ts'
import {
  absentTreeCloseOut,
  failedResourceRemovalResult,
  pointerMustClear,
  successfulReleaseResult,
} from './absent-tree-close-out.ts'
import { borrowedFlowTree } from './borrowed-flow-tree.ts'
import { releaseChangeTreeByPath, unreadableCloseOutResult } from './change-tree-release.ts'
import { releaseChangeTreeBeforeCloseOut } from './close-out-change-tree.ts'
import { withCloseOutLease } from './close-out-lease.ts'
import type { CloseOutOptions, CloseOutPreparedOptions } from './close-out-options.ts'
import {
  type CloseOutPreparation,
  conversationRootAndWorktree,
  prepareCloseOut,
  prepareCursorWorktreeClear,
} from './close-out-preparation.ts'
import { closeTerminalChainQuestions } from './close-out-questions.ts'
import {
  landingTreeReleaseHold,
  orderedCloseOutHold,
  protectRetainedBranch,
} from './close-out-release-holds.ts'
import {
  type CloseOutResult,
  type CloseOutTreeHold,
  cleanLandingTreeCloseOutResult,
  heldConversationCloseOutResult,
} from './close-out-report.ts'
import {
  appendPreparedTreeNaming,
  completePreparedTreeNaming,
  type PreparedTreeNamingResult,
} from './close-out-tree-naming.ts'
import {
  aliveConversationTurns,
  coordinatorLeaseHold,
  liveCloseOutResult,
  missingTreeConversationResult,
} from './conversation-liveness.ts'
import { prepareGonePointerCloseOut } from './gone-pointer-tree.ts'
import { isPathInside } from './path-inside.ts'
import {
  extractionRunId,
  prepareReaderScratchCloseOut,
  prepareReaderScratchRelease,
  readerScratchReleaseDetail,
  type SharedReaderArchiveIdentity,
} from './reader-scratch-close-out.ts'
import {
  retainedBranchForCloseOut,
  retainedBranchPruneCommand,
  retainedBranchReason,
  retainedRefForRun,
} from './retained-branch.ts'
import { recordRetainedBranchClaims, unpinRetainedRef } from './retained-branch-claims.ts'
import { prepareRunResidue, recordRunResidue } from './run-residue-adapter.ts'
import { closeOutKeepTreeDecision, landingOrHookTreeHold } from './tree-keep.ts'
import { type CloseOutIntent, closeOutIntentAuthority } from './tree-keep-decision.ts'
import { treeProcessCwdHold } from './tree-process-cwd-hold.ts'
import { forgottenTreeResult, prepareUnknownOwnershipCloseOut } from './unknown-ownership-tree.ts'

export type { CloseOutResult } from './close-out-report.ts'

const CONVERSATION_IDS_SQL =
  'SELECT record_id FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY number'

function conversationLastActivityMs(rootId: string): number {
  const row = db()
    .query(
      `SELECT MAX(COALESCE(last_event_at,started_at)) activity_at
       FROM run WHERE record_id=? OR parent_run_record_id=?`,
    )
    .get(rootId, rootId) as { activity_at: string }
  return Date.parse(row.activity_at)
}

type CloseOutAttemptResult = PreparedTreeNamingResult

type RunIdRow = { record_id: string }

function closeOutSettlement(detail: string, intent: CloseOutIntent) {
  return claimSettlement(detail, `close-out:${intent}`, sessionId())
}

function terminateCloseOutProcesses(dryRun: boolean, runId: string): void {
  if (!dryRun) terminateRunProcesses(runId, [process.pid])
}

/** Release a run and every failover attempt it succeeded, oldest attempt first. */
export async function releaseRunFailoverAttempts(runId: string): Promise<CloseOutResult[]> {
  const attempts: string[] = []
  const seen = new Set<string>()
  let attemptId: string | null = runId
  while (attemptId !== null) {
    if (seen.has(attemptId))
      throw new Error(`run ${runId} has a retry_of_record_id cycle at ${attemptId}`)
    seen.add(attemptId)
    attempts.push(attemptId)
    const row = db()
      .query('SELECT retry_of_record_id FROM run WHERE record_id=?')
      .get(attemptId) as {
      retry_of_record_id: string | null
    } | null
    if (!row) throw new Error(`no run ${attemptId}`)
    attemptId = row.retry_of_record_id
  }
  const results: CloseOutResult[] = []
  for (const id of attempts.reverse()) {
    results.push(
      await closeOutRun(id, {
        intent: 'terminal',
        releaseOwnIssueLease: true,
        releaseChangeTree: releaseChangeTreeByPath,
      }),
    )
  }
  return results
}

export type SandboxReleaseResult = {
  rootId: string
  path: string
  outcome: 'released' | 'absent' | 'kept'
  detail: string
}

function conversationProcessState(rootId: string): boolean | null {
  const inventory = processTable()
  if (!inventory.ascertainable) return null
  const turns = db()
    .query(
      `SELECT pid,agent_pid,agent_pgid FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY number`,
    )
    .all(rootId, rootId) as {
    pid: number | null
    agent_pid: number | null
    agent_pgid: number | null
  }[]
  const selfPgid = inventory.rows.find((row) => row.pid === process.pid)?.pgid ?? null
  const roots = [
    ...new Set(
      turns
        .flatMap((turn) => [turn.pid, turn.agent_pid])
        .filter((pid): pid is number => pid != null && pid > 1 && pid !== process.pid),
    ),
  ]
  const groups = new Set(
    turns
      .map((turn) => turn.agent_pgid)
      .filter(
        (pgid): pgid is number =>
          pgid != null && pgid > 1 && (selfPgid === null || pgid !== selfPgid),
      ),
  )
  const samples = inventory.rows.map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    pgid: row.pgid,
    cpu: 0,
    state: '',
  }))
  return (
    idleKill.runHasLiveDescendants(roots, [], { sample: () => samples }) ||
    inventory.rows.some((row) => roots.includes(row.pid) || groups.has(row.pgid))
  )
}

function recordedWorktreeState(rootId: string): ResourceClaimState | 'no-tree' {
  const claim = db()
    .query(
      `SELECT state FROM resource_claim
       WHERE root_run_record_id=? AND kind='worktree'
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(rootId) as { state: ResourceClaimState } | null
  if (claim) return claim.state
  const rows = db()
    .query('SELECT worktree FROM run WHERE record_id=? OR parent_run_record_id=?')
    .all(rootId, rootId) as { worktree: string | null }[]
  return rows.some((row) => row.worktree && existsSync(row.worktree)) ? 'claimed' : 'no-tree'
}

/** Release one conversation's vendor home after its tree and process claims are settled. */
export function releaseSandboxDirectoryForConversation(
  rootId: string,
  options: {
    intent: CloseOutIntent
    dryRun?: boolean
    worktreeState?: ResourceClaimState | 'no-tree'
  },
): SandboxReleaseResult {
  const path = join(RUNS_DIR, `sandbox-${rootId}`)
  const turns = db()
    .query('SELECT status FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY number')
    .all(rootId, rootId) as { status: string }[]
  const treeHold = landingOrHookTreeHold(rootId)
  const decision = sandboxDirectoryRelease({
    terminal: turns.length > 0 && turns.every((turn) => TERMINAL_RUN_STATUS_SET.has(turn.status)),
    liveTurn: aliveConversationTurns(rootId).length > 0,
    liveProcess: conversationProcessState(rootId),
    landingOrHookHold: treeHold.held ? treeHold.reason : null,
    worktreeState: options.worktreeState ?? recordedWorktreeState(rootId),
    directoryExists: existsSync(path),
  })
  if (decision === 'absent') {
    if (!options.dryRun)
      writeTransaction(() => {
        settleClaims(db(), {
          rootRunId: rootId,
          kind: 'sandbox_dir',
          state: 'absent',
          settledAt: nowIso(),
          ...closeOutSettlement('sandbox directory was already absent', options.intent),
        })
      })
    return {
      rootId,
      path,
      outcome: 'absent',
      detail: 'sandbox directory was already absent',
    }
  }
  if (decision.startsWith('keep:')) {
    return {
      rootId,
      path,
      outcome: 'kept',
      detail: decision.slice('keep:'.length),
    }
  }
  if (options.dryRun) {
    return {
      rootId,
      path,
      outcome: 'released',
      detail: 'would release sandbox directory',
    }
  }
  try {
    rmSync(path, { recursive: true })
  } catch (error) {
    return {
      rootId,
      path,
      outcome: 'kept',
      detail: `sandbox directory removal failed: ${String((error as Error).message ?? error)}`,
    }
  }
  writeTransaction(() => {
    const settledAt = nowIso()
    settleClaims(db(), {
      rootRunId: rootId,
      kind: 'sandbox_dir',
      state: 'released',
      settledAt,
      ...closeOutSettlement(`removed ${path}`, options.intent),
    })
    const trustClaims = db()
      .query(
        `SELECT allocation_key,identity FROM resource_claim
         WHERE root_run_record_id=? AND kind='trust_entry' AND state='claimed'`,
      )
      .all(rootId) as { allocation_key: string; identity: string | null }[]
    for (const claim of trustClaims) {
      if (!isPathInside(claim.identity, path)) continue
      settleClaims(db(), {
        rootRunId: rootId,
        kind: 'trust_entry',
        state: 'released',
        settledAt,
        ...closeOutSettlement(`trust store removed with ${path}`, options.intent),
        allocationKey: claim.allocation_key,
      })
    }
  })
  return {
    rootId,
    path,
    outcome: 'released',
    detail: `removed sandbox directory ${path}`,
  }
}

function terminalHoldResult(
  runId: string,
  treePath: string,
  status: string,
  hold: CloseOutTreeHold,
): CloseOutResult | null {
  if (!TERMINAL_RUN_STATUS_SET.has(status))
    return { runId, worktree: treePath, outcome: 'live', detail: `conversation is ${status}` }
  if (hold.held) return heldConversationCloseOutResult(runId, treePath, hold)
  if ('kept' in hold && hold.kept)
    return cleanLandingTreeCloseOutResult(runId, treePath, hold.reason)
  return null
}

function otherConversationLandingOrHookTreeHeld(rootId: string, treePath: string): boolean {
  return otherConversationWorktreeSharers(db(), {
    record_id: rootId,
    worktree: treePath,
  }).some((holder) => landingOrHookTreeHold(holder.record_id).held)
}

function lockedLiveOrForgottenHold(
  runId: string,
  treePath: string,
  live: { record_id: string; status: string }[],
  dryRun?: boolean,
): CloseOutResult | null {
  const liveResult = liveCloseOutResult(runId, treePath, live)
  if (liveResult) return liveResult
  if (!otherConversationLandingOrHookTreeHeld(runId, treePath)) return null
  return forgottenTreeResult(runId, treePath, Boolean(dryRun))
}

function lockedCloseOutHold(
  runId: string,
  treePath: string,
  live: { record_id: string; status: string }[],
  options: Pick<
    CloseOutPreparedOptions,
    'dryRun' | 'intent' | 'cursorWorktrees' | 'releaseOwnIssueLease'
  >,
): CloseOutResult | null {
  const liveHold = lockedLiveOrForgottenHold(runId, treePath, live, options.dryRun)
  if (liveHold) return liveHold
  const keepTree = closeOutKeepTreeDecision(
    runId,
    treePath,
    options.intent,
    options.cursorWorktrees,
    db(),
    options.releaseOwnIssueLease,
  )
  if (keepTree.naming.action !== 'hold') return null
  return heldConversationCloseOutResult(
    runId,
    treePath,
    keepTree.hold as Extract<CloseOutTreeHold, { held: true }>,
  )
}

function turnHeadForCloseOut(
  row: { branch: string | null; minted_branch: string | null },
  treePath: string,
): { branch: string; tip: string } | null {
  const branch = row.branch ?? row.minted_branch
  if (!branch || !existsSync(treePath)) return null
  const tip = gitContext(treePath, 'rev-parse', '--verify', 'HEAD^{commit}')
  return tip ? { branch, tip } : null
}

function sharedReaderArchiveIdentity(treePath: string): SharedReaderArchiveIdentity | null {
  if (!isSharedReaderWorktreeClaim(db(), treePath)) return null
  return { sharerRunIds: recordedWorktreeSharerRunIds(db(), treePath) }
}

/** Whether the archive step already moved this whole checkout away. */
function readerArchiveMovedTree(archive: { shared: unknown } | null): boolean {
  return archive !== null && archive.shared === null
}

function releasedCloseOut(
  rootRecordId: string,
  treePath: string,
  treeAbsent: boolean,
  result: Parameters<typeof successfulReleaseResult>[3],
) {
  return successfulReleaseResult(rootRecordId, treePath, treeAbsent, result)
}

function projectName(projectRecordId: string | null, fallback: string | null): string {
  return (
    (projectRecordId ? projectByRecordId(projectRecordId)?.name : null) ??
    fallback ??
    'unregistered'
  )
}

function combinedTreeArchiver(
  gone: Extract<ReturnType<typeof prepareGonePointerCloseOut>, { kind: 'proceed' }>['archiver'],
  ownership:
    | Extract<ReturnType<typeof prepareUnknownOwnershipCloseOut>, { kind: 'archive' }>['archiver']
    | null,
) {
  return {
    archive: () => gone.archive() ?? ownership?.archive() ?? null,
    dryRunResult: () => ownership?.dryRunResult() ?? null,
    releaseDetail: (detail: string) =>
      ownership?.releaseDetail(gone.releaseDetail(detail)) ?? gone.releaseDetail(detail),
  }
}

function finishTreeArchiveRelease(
  released: CloseOutResult,
  archiver: ReturnType<typeof combinedTreeArchiver>,
  release: Parameters<typeof readerScratchReleaseDetail>[1],
): CloseOutResult {
  released.detail = archiver.releaseDetail(readerScratchReleaseDetail(released.detail, release))
  return released
}

function treeArchivePlan(
  tree: Parameters<typeof prepareUnknownOwnershipCloseOut>[0]['tree'],
  gone: Extract<ReturnType<typeof prepareGonePointerCloseOut>, { kind: 'proceed' }>,
  conversationIds: readonly string[],
  options: Pick<CloseOutOptions, 'dryRun' | 'releaseCheckoutAdoptionPreview'>,
) {
  const dryRun = Boolean(options.dryRun)
  const ownership =
    dryRun && options.releaseCheckoutAdoptionPreview === tree.treePath
      ? { kind: 'ordinary' as const }
      : prepareUnknownOwnershipCloseOut({
          tree,
          treeMissing: gone.treeMissing,
          conversationIds,
          sharerRunIds: tree.sharerRunIds,
          dryRun,
        })
  if (ownership.kind === 'result') return { result: ownership.result }
  const ownerArchiver = ownership.kind === 'archive' ? ownership.archiver : null
  return {
    result: null,
    treeArchiver: combinedTreeArchiver(gone.archiver, ownerArchiver),
    plannedTreeMissing: gone.treeMissing || ownerArchiver?.treeMissing === true,
  }
}

type CloseOutRunRow = {
  record_id: string
  root_record_id: string
  project_record_id: string | null
  job: string
  repo: string | null
  cwd: string | null
  worktree: string | null
  branch: string | null
  base_commit: string | null
  carry_base_commit: string | null
  worktree_source: Worktree['source'] | null
  minted_branch: string | null
  status: string
  agent_pid: number | null
  session_id: string | null
  launch_key: string | null
}

/** One cleanup path for terminalisation, explicit close-out, and sweep. */
function attemptCloseOutRun(
  runId: string,
  options: CloseOutPreparedOptions & { keepTreeDecision: CloseOutTreeHold },
): CloseOutAttemptResult {
  const row = db()
    .query(
      `SELECT record_id, COALESCE(parent_run_record_id,record_id) root_record_id, project_record_id, job, repo, cwd, worktree, branch,
            base_commit, carry_base_commit, worktree_source, minted_branch, status, agent_pid,session_id,launch_key
       FROM run WHERE record_id=?`,
    )
    .get(runId) as CloseOutRunRow | null
  if (!row) throw new Error(`no run ${runId}`)
  const root = db()
    .query(
      `SELECT project_record_id,job,repo,cwd,worktree,branch,base_commit,carry_base_commit,worktree_source,minted_branch,status,
              session_id,launch_key
       FROM run WHERE record_id=?`,
    )
    .get(row.root_record_id) as CloseOutRunRow | null
  const resolvedTreePath = row.worktree ?? root?.worktree ?? null
  const missingTreeResult = missingTreeConversationResult(row.root_record_id, resolvedTreePath)
  if (missingTreeResult) return missingTreeResult
  const treePath = resolvedTreePath as string
  const effective = {
    record_id: row.root_record_id,
    job: root?.job ?? row.job,
    repo: root?.repo ?? row.repo,
    cwd: root?.cwd ?? row.cwd,
    worktree: treePath,
    branch: root?.branch ?? row.branch,
    base_commit: root?.base_commit ?? row.base_commit,
    worktree_source: root?.worktree_source ?? row.worktree_source,
    minted_branch: root?.minted_branch ?? row.minted_branch,
    status: root?.status ?? row.status,
    session_id: root?.session_id ?? row.session_id,
    launch_key: root?.launch_key ?? row.launch_key,
  }
  const landingReleaseInput = {
    runId: row.root_record_id,
    job: effective.job,
    repo: effective.repo,
    worktree: treePath,
    branch: effective.branch,
    sessionId: effective.session_id,
    launchKey: effective.launch_key,
    status: effective.status,
    explicitTreeRemovalRequested: closeOutIntentAuthority(options.intent).explicitTreeRemoval,
  }
  const preRemovalHold =
    terminalHoldResult(row.root_record_id, treePath, effective.status, options.keepTreeDecision) ??
    (!existsSync(treePath) ? landingTreeReleaseHold(landingReleaseInput) : null)
  if (preRemovalHold) return preRemovalHold
  const retainedBranch = retainedBranchForCloseOut(effective.minted_branch)
  const turnHead = turnHeadForCloseOut(row, treePath)
  const readerBaseCommit =
    root?.carry_base_commit ?? row.carry_base_commit ?? effective.base_commit ?? ''
  const recordRetainedBranch = (tip: string | null, retainedRef?: string | null) =>
    recordRetainedBranchClaims({
      tip,
      retainedRef,
      retainedBranch,
      turnHead,
      row,
      projectRecordId: root?.project_record_id ?? row.project_record_id,
      settlement: (detail) => closeOutSettlement(detail, options.intent),
    })
  const conversationIds = (
    db().query(CONVERSATION_IDS_SQL).all(row.root_record_id, row.root_record_id) as RunIdRow[]
  ).map((turn) => turn.record_id)
  const absentTree = absentTreeCloseOut({
    runId: row.root_record_id,
    treePath,
    repo: effective.repo,
    cwd: effective.cwd,
    retainedBranch,
    dryRun: options.dryRun,
    recordRetainedBranch,
  })
  if (absentTree.result) return absentTree.result
  const { absent: treeAbsent, repoRoot } = absentTree
  if (!repoRoot)
    return {
      runId: row.root_record_id,
      worktree: treePath,
      outcome: 'failed',
      detail: 'repository root not found',
    }
  const goneTree = {
    runId: row.root_record_id,
    treePath,
    repoRoot,
    projectName: projectName(root?.project_record_id ?? row.project_record_id, effective.repo),
    branch: effective.branch,
    baseCommit: effective.base_commit,
    conversationIds,
    sharerRunIds: recordedWorktreeSharerRunIds(db(), treePath),
    lastActivityMs: conversationLastActivityMs(row.root_record_id),
  }
  const gone = prepareGonePointerCloseOut(goneTree, Boolean(options.dryRun), treeAbsent)
  if (gone.kind === 'result') return gone.result
  const archival = treeArchivePlan(goneTree, gone, conversationIds, options)
  if (archival.result) return archival.result
  const { treeArchiver, plannedTreeMissing } = archival
  const liveRows = () => {
    const sharers = liveWorktreeSharers(db(), {
      record_id: row.root_record_id,
      worktree: treePath,
    })
    const conversation = aliveConversationTurns(row.root_record_id)
    return [...conversation, ...sharers]
  }
  const liveResult = liveCloseOutResult(row.root_record_id, treePath, liveRows())
  if (liveResult) return liveResult
  // Every recorded spelling of this tree, not one string: a trailing separator
  // or an unresolved symlink makes two rows for one worktree, and matching only
  // the spelling in hand releases a tree whose other owner is still running.
  const spellings = worktreePathSpellings(db(), treePath)
  const vendorRows = spellings.length
    ? (db()
        .query(
          `SELECT agent_pid, agent_pgid FROM run
          WHERE worktree IN (${spellings.map(() => '?').join(',')}) ORDER BY number`,
        )
        .all(...spellings) as {
        agent_pid: number | null
        agent_pgid: number | null
      }[])
    : []
  const agentPids = vendorRows.map((turn) => turn.agent_pid)
  const recordedPgids = [
    ...new Set(
      vendorRows
        .map((turn) => turn.agent_pgid)
        .filter((pgid): pgid is number => pgid != null && pgid > 1),
    ),
  ]
  const processInventory = processTable()
  if (!processInventory.ascertainable)
    return {
      runId: row.root_record_id,
      worktree: treePath,
      outcome: 'live',
      detail: `${processInventory.reason}; retained because process liveness could not be established`,
    }
  const processSamples = processInventory.rows.map((processRow) => ({
    pid: processRow.pid,
    ppid: processRow.ppid,
    pgid: processRow.pgid,
    cpu: 0,
    state: '',
  }))
  const sample = () => processSamples
  // The caller's own process group is never a vendor tree. A stub or CLI that
  // did not setsid inherits the coordinator pgid; after it exits that group
  // still has live members (this process). terminateProcessGroup already
  // refuses that pgid; close-out must too, or every finished run retains.
  const selfPgid = idleKill.processGroupForPid(processSamples, process.pid)
  const vendorGroupAlive = (pgid: number | null | undefined): boolean => {
    if (!idleKill.isProcessGroupPgid(pgid)) return false
    if (selfPgid !== null && !idleKill.isGroupKillablePgid(pgid, selfPgid)) return false
    return idleKill.runHasLiveDescendants([], [], { sample }, pgid)
  }
  // A database row cannot observe a grandchild born after the T0 census and
  // reparented when its wrapper died. Re-sample the process table and retain
  // the tree when the recorded vendor, a captured process group, or a
  // persisted vendor pgid still has a live member. Close-out does not signal
  // unverified leftovers; the monitor reports them.
  const treeStillAlive =
    idleKill.runHasLiveDescendants(
      agentPids,
      options.extraPids ?? [],
      { sample },
      vendorGroupAlive(options.pgid) ? options.pgid : null,
    ) || recordedPgids.some((pgid) => vendorGroupAlive(pgid))
  if (treeStillAlive)
    return {
      runId: row.root_record_id,
      worktree: treePath,
      outcome: 'live',
      detail: 'process tree still alive',
    }
  const lease = worktreeLeaseName(treePath)
  reclaimStaleProjectLock(repoRoot, lease)
  const holder = projectLockState(repoRoot, lease).holder
  if (holder)
    return {
      runId: row.root_record_id,
      worktree: treePath,
      outcome: 'live',
      detail: `live worktree lease held by pid ${holder.pid}`,
    }
  try {
    return withWorktreeLease(
      repoRoot,
      treePath,
      { session: sessionId(), what: `close-out ${row.root_record_id}` },
      () =>
        withCleanupLock(
          repoRoot,
          { session: sessionId(), what: `close-out ${row.root_record_id}` },
          () => {
            const lockedHold = lockedCloseOutHold(row.root_record_id, treePath, liveRows(), options)
            if (lockedHold) return lockedHold
            const scratch = prepareReaderScratchCloseOut({
              runId: row.root_record_id,
              job: effective.job,
              terminal: TERMINAL_RUN_STATUS_SET.has(effective.status),
              // A gone-pointer tree cannot be proved reconstructible; it is archived below.
              treeAbsent: plannedTreeMissing,
              treePath,
              repoRoot,
              baseCommit: readerBaseCommit,
              dryRun: false,
              shared: sharedReaderArchiveIdentity(treePath),
            })
            if (!scratch.proceed) return scratch.result
            // The coordinator proves its own identity before descendants are signaled.
            const ownerHold = coordinatorLeaseHold(row.root_record_id, treePath, process.pid)
            if (ownerHold) return ownerHold
            terminateCloseOutProcesses(Boolean(options.dryRun), row.record_id)
            const hold = orderedCloseOutHold<CloseOutResult>(
              orderedCloseOutHold<CloseOutResult>(landingTreeReleaseHold(landingReleaseInput), () =>
                treeProcessCwdHold({ ...landingReleaseInput, treeAbsent }),
              ),
              () => treeArchiver.archive() ?? treeArchiver.dryRunResult(),
            )
            if (hold) return hold
            const release = prepareReaderScratchRelease({
              runId: extractionRunId(row),
              treePath,
              terminal: TERMINAL_RUN_STATUS_SET.has(effective.status),
              planned: scratch.archive,
              dryRun: Boolean(options.dryRun),
              treeAbsent,
            })
            if (!release.proceed) return release.result
            const branchSnapshot = retainedBranch ? branchTip(repoRoot, retainedBranch) : null
            const retainedRef = retainedRefForRun(branchSnapshot, row.root_record_id)
            const pinFailure = protectRetainedBranch({
              repoRoot,
              retainedRef,
              branchSnapshot,
              retainedBranch,
              runId: row.root_record_id,
              treePath,
            })
            if (pinFailure) return pinFailure
            // Publish the recovery identity before a project-owned remover runs: a
            // remover may delete or move the ref before reporting its refusal.
            recordRetainedBranch(branchSnapshot, retainedRef)
            const result = removeFor(
              {
                path: treePath,
                branch: effective.branch ?? '',
                base: effective.base_commit ?? '',
                repoRoot,
                source: effective.worktree_source ?? undefined,
                mintedBranch: effective.minted_branch,
              },
              repoRoot,
              false,
              true,
              extractionRunId(row),
              false,
              plannedTreeMissing || readerArchiveMovedTree(scratch.archive),
              release.path !== null,
            )
            if (retainedBranch && branchSnapshot) {
              const branchAfter = branchTip(repoRoot, retainedBranch)
              if (branchAfter === null) {
                const restored = restoreBranch(repoRoot, retainedBranch, branchSnapshot)
                if (!restored.ok)
                  return {
                    runId: row.root_record_id,
                    worktree: treePath,
                    outcome: 'failed' as const,
                    detail:
                      `project remove tool deleted retained branch ${retainedBranch} at ${branchSnapshot}, ` +
                      `and restoration failed: ${restored.error}`,
                  }
              } else if (branchAfter !== branchSnapshot) {
                recordRetainedBranch(branchSnapshot)
                return {
                  runId: row.root_record_id,
                  worktree: treePath,
                  outcome: 'failed' as const,
                  detail:
                    `project remove tool moved unique branch ${retainedBranch} from ` +
                    `${branchSnapshot} to ${branchAfter}; it was left at the new tip`,
                }
              }
            }
            const unpinFailure = unpinRetainedRef({
              retainedRef,
              branchSnapshot,
              retainedBranch,
              repoRoot,
              runId: row.root_record_id,
              treePath,
              settlement: (detail) => closeOutSettlement(detail, options.intent),
            })
            if (unpinFailure) return unpinFailure
            if (!result.removed)
              return failedResourceRemovalResult({
                runId: row.root_record_id,
                treePath,
                treeAbsent,
                teardown: result,
                detail: result.detail,
              })
            const acquired = liveRows()
            if (acquired.length) return liveCloseOutResult(row.root_record_id, treePath, acquired)!
            const released = releasedCloseOut(row.root_record_id, treePath, treeAbsent, result)
            return finishTreeArchiveRelease(released, treeArchiver, release)
          },
          options.lockTimeoutMs,
        ),
      options.lockTimeoutMs,
    )
  } catch (error) {
    return {
      runId: row.root_record_id,
      worktree: treePath,
      outcome: 'failed',
      detail: String((error as Error).message ?? error),
    }
  }
}

function settlementLivenessResult(result: CloseOutAttemptResult): CloseOutAttemptResult {
  if (!['released', 'absent', 'forgotten'].includes(result.outcome)) return result
  return (
    liveCloseOutResult(result.runId, result.worktree, aliveConversationTurns(result.runId)) ??
    result
  )
}

function appendRetainedBranchDetail(result: CloseOutAttemptResult): CloseOutAttemptResult {
  if (!['released', 'absent', 'forgotten'].includes(result.outcome)) return result
  const retained = db()
    .query('SELECT branch_kept,repo,launch_key FROM run WHERE record_id=?')
    .get(result.runId) as {
    branch_kept: string | null
    repo: string | null
    launch_key: string | null
  }
  if (!retained.branch_kept) return result
  const reason = retainedBranchReason(retained.branch_kept)
  if (result.detail.includes(reason)) return result
  const prune = retainedBranchPruneCommand(retained.repo, retained.launch_key)
  result.detail += `; ${reason}${prune ? `; prune after landing: ${prune}` : ''}`
  return result
}

function closeOutCallerDetail(detail: string, intent: CloseOutOptions['intent']): string {
  return `${detail}; close-out intent=${intent} pid=${process.pid} ppid=${process.ppid}`
}

export function persistCloseOutDetail(result: CloseOutResult, intent: CloseOutIntent): void {
  db()
    .query('UPDATE run SET close_out_detail=? WHERE record_id=?')
    .run(closeOutCallerDetail(result.detail, intent), result.runId)
}

function releaseClosedRunSandbox(
  result: CloseOutAttemptResult,
  options: CloseOutPreparedOptions,
): void {
  if (options.intent !== 'sweep' && ['released', 'absent', 'forgotten'].includes(result.outcome)) {
    const sandbox = releaseSandboxDirectoryForConversation(result.runId, {
      intent: options.intent,
      dryRun: options.dryRun,
      worktreeState: result.outcome as Extract<
        ResourceClaimState,
        'released' | 'absent' | 'forgotten'
      >,
    })
    if (sandbox.outcome === 'kept' || sandbox.outcome === 'released') {
      result.detail = `${result.detail}; ${sandbox.detail}`
      if (!options.dryRun) {
        db()
          .query('UPDATE run SET close_out_detail=? WHERE record_id=?')
          .run(closeOutCallerDetail(result.detail, options.intent), result.runId)
      }
    }
  }
}

/** Run one close-out attempt and retain its outcome for observation and retry. */
function closeOutRunHoldingLease(
  runId: string,
  options: CloseOutPreparedOptions,
): CloseOutAttemptResult {
  const root = conversationRootAndWorktree(runId)
  const residueCandidates = prepareRunResidue(db(), root.rootRecordId)
  const keepTree = closeOutKeepTreeDecision(
    root.rootRecordId,
    root.worktree,
    options.intent,
    options.cursorWorktrees,
    db(),
    options.releaseOwnIssueLease,
  )
  // Spellings are taken while the tree still exists, because a removed
  // symlinked path no longer resolves to the identity its other rows share.
  const spellingsBefore = conversationWorktreeSpellings(db(), root.rootRecordId)
  const borrowed =
    !options.discardRun && !['terminal', 'sweep', 'requested'].includes(options.intent)
      ? null
      : borrowedFlowTree(
          root.rootRecordId,
          root.worktree,
          options.cursorWorktrees,
          options.discardRun,
        )
  let result: CloseOutAttemptResult = borrowed
    ? settlementLivenessResult(borrowed)
    : attemptCloseOutRun(runId, { ...options, keepTreeDecision: keepTree.hold })
  if (!options.dryRun) {
    result = appendRetainedBranchDetail(result)
    writeTransaction(() => {
      result = settlementLivenessResult(result)
      result.detail = releaseAbsentCloseOutResidue({
        runId: result.runId,
        outcome: result.outcome,
        detail: result.detail,
        dryRun: false,
      })
      const settledDetail = closeOutCallerDetail(result.detail, options.intent)
      const settled = settledStateForCloseOut(result.outcome, 'worktree')
      const settledAt = nowIso()
      db()
        .query(
          `UPDATE run
            SET close_out_outcome=?, close_out_detail=?, close_out_attempted_at=?
          WHERE record_id=?`,
        )
        .run(result.outcome, settledDetail, settledAt, result.runId)
      if (
        result.worktree &&
        pointerMustClear(result.outcome, result.worktree) &&
        !result.resourceTeardownFailed
      ) {
        const spellings = spellingsBefore.get(result.worktree) ?? [result.worktree]
        db()
          .query(
            `UPDATE run SET worktree=NULL
             WHERE (record_id=? OR parent_run_record_id=?)
               AND worktree IN (${spellings.map(() => '?').join(',')})`,
          )
          .run(result.runId, result.runId, ...spellings)
      }
      if (settled && settled !== 'claimed') {
        settleClaims(db(), {
          rootRunId: result.runId,
          kind: 'worktree',
          state: settled,
          settledAt,
          ...closeOutSettlement(settledDetail, options.intent),
        })
      }
      if (['released', 'absent', 'forgotten'].includes(result.outcome)) {
        result.residue = recordRunResidue(db(), residueCandidates)
      }
    })
  }
  releaseClosedRunSandbox(result, options)
  if (!borrowed)
    appendPreparedTreeNaming(result, keepTree.naming, !!options.dryRun, (named) =>
      persistCloseOutDetail(named, options.intent),
    )
  if (!options.dryRun && ['released', 'absent', 'forgotten'].includes(result.outcome)) {
    const turns = db()
      .query(
        'SELECT record_id FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY number',
      )
      .all(result.runId, result.runId) as { record_id: string }[]
    for (const turn of turns) {
      removeFreeRunLease(turn.record_id)
      removeFreeRunCloseOutLease(turn.record_id)
    }
  }
  return result
}

/** Run close-out under its own non-blocking lease unless the coordinator already holds it. */
export async function closeOutRun(
  runId: string,
  options: CloseOutOptions,
): Promise<CloseOutResult> {
  const root = conversationRootAndWorktree(runId)
  const preparation = await prepareCloseOut(options.taskFlowClient).catch((cause: unknown) =>
    unreadableCloseOutResult(root, cause),
  )
  if ('outcome' in preparation) {
    if (!options.dryRun) persistCloseOutDetail(preparation, options.intent)
    return preparation
  }
  const clearCursorWorktrees = prepareCursorWorktreeClear(runId, preparation)
  const keepTree = closeOutKeepTreeDecision(
    root.rootRecordId,
    root.worktree,
    options.intent,
    preparation.cursorWorktrees,
    db(),
    options.releaseOwnIssueLease,
  )
  const borrowed =
    (options.discardRun || ['terminal', 'sweep', 'requested'].includes(options.intent)) &&
    borrowedFlowTree(root.rootRecordId, root.worktree, preparation.cursorWorktrees)
  const changeTree = borrowed
    ? null
    : await releaseChangeTreeBeforeCloseOut({
        runId,
        ...options,
        ...keepTree,
        release: options.releaseChangeTree,
      })
  if (changeTree) return changeTree
  const { questionRootIds, ...preparedResult } = closeOutRunPrepared(runId, options, preparation)
  if (!borrowed && !preparedResult.preparedTreeNaming && keepTree.naming.action === 'proceed-named')
    appendPreparedTreeNaming(preparedResult, keepTree.naming, !!options.dryRun)
  const result = await completePreparedTreeNaming(
    preparedResult,
    !!options.dryRun,
    clearCursorWorktrees,
    (completed) => persistCloseOutDetail(completed, options.intent),
  )
  for (const rootId of questionRootIds) await closeTerminalChainQuestions(rootId, !!options.dryRun)
  return result
}

/** Closes with an open-cursor snapshot taken immediately before a caller's synchronous lock. */
export function closeOutRunPrepared(
  runId: string,
  options: CloseOutOptions,
  preparation: CloseOutPreparation,
): CloseOutAttemptResult & { questionRootIds: string[] } {
  const preparedOptions: CloseOutPreparedOptions = {
    ...options,
    cursorWorktrees: preparation.cursorWorktrees,
  }
  const rootId = conversationRootAndWorktree(runId).rootRecordId
  const result = withCloseOutLease(runId, Boolean(options.closeOutLeaseHeld), () =>
    closeOutRunHoldingLease(runId, preparedOptions),
  )
  const leaseRefused = 'hold' in result && result.hold === 'close-out-lease'
  return { ...result, questionRootIds: leaseRefused ? [] : [rootId] }
}

export async function reclaimTerminalTree(
  runId: string,
  _worktree: Worktree,
  extraPids: number[],
  pgid: number | null,
  closeOutLeaseHeld: boolean,
  releaseChangeTree: CloseOutOptions['releaseChangeTree'],
): Promise<void> {
  try {
    const result = await closeOutRun(runId, {
      intent: 'terminal',
      extraPids,
      pgid,
      closeOutLeaseHeld,
      releaseChangeTree,
    })
    if (result.outcome !== 'released' && result.outcome !== 'absent') {
      console.error(`orch: close-out ${result.outcome} worktree for run ${runId}: ${result.detail}`)
    }
  } catch (e) {
    console.error(`orch: could not reclaim worktree for run ${runId}: ${e}`)
  }
}
