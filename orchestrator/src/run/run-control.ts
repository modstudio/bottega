// concern: run-control
/**
 * Knows run rows, chains, detached continuation, events, output, and exit
 * behavior and resume-tree selection. Must not know transports, worktree mechanics,
 * routing, reviews, or the CLI.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONTINUE_WORKING_FORMS } from '../cli/args.ts'
import { branchNote, failoverSummary, okOutcomeNote, resolveFailover } from '../collect/collect.ts'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { successorReviewLensInputStatusesFromPrompt } from '../database/review-lens-input-artifact.ts'
import { appendRunEvent } from '../events.ts'
import { realpathOrSpelled, withoutTrailingSeparators } from '../git/checkout-identity.ts'
import { worktreeListPorcelain } from '../git/git-environment.ts'
import { job } from '../jobs/jobs.ts'
import { mcpRequestFromStored } from '../mcp/mcp-preflight.ts'
import { outcomeOf } from '../outcome.ts'
import type { Project } from '../project/projects.ts'
import type { ReviewRole } from '../review/review-role.ts'
import { chainTransport } from '../route/failover.ts'
import {
  type CursorTreeAttributionPort,
  continuationChainTree,
  type PreparedChainTree,
} from './chain-tree-service.ts'
import { admittedContinuationCheckout } from './continuation-checkout-service.ts'
import {
  type ContinuationCheckpointContext,
  continuationCheckpointContext,
} from './continuation-checkpoint-context.ts'
import { optionalContinuationMessageBinding } from './continuation-message.ts'
import { requireContinuationProvision } from './continuation-provision-service.ts'
import type { ContinuationTreeDecision } from './continuation-tree-decision.ts'
import {
  continuationReadOnlyBase,
  continuationTreeCwd,
  requireContinuationTree,
} from './continuation-tree-service.ts'
import { heldBranchRemedy, renderCursorTreeContinuationRemedy } from './held-branch-remedy.ts'
import { displayRunQuestion } from './question-display-probe.ts'
import { openChainQuestions } from './question-open.ts'
import {
  continuationBranchAvailability,
  parseWorktreeList,
  type ResumeTreePlan,
} from './resume-tree.ts'
import {
  adoptRunMutation,
  auditRunMutation,
  authorizeRunMutation,
  type RootAuthority,
  reauthorizeRunMutation,
} from './run-authority.ts'
import { detach } from './run-dispatch.ts'
import {
  closeStaleChainQuestions,
  RUN_FOLLOW_TIMEOUT_MS,
  reapStale,
  repairAskingTurns,
} from './run-liveness.ts'
import { continuationResumeKind } from './run-resume-kind.ts'
import { packedResumePromptWithCarriedAttachments } from './run-resume-prompt.ts'
import { type ContinuationInstruction, renderCheckpointContinuationPrompt } from './run-retry.ts'
import { type RenewTaskClaim, renewTaskClaimBestEffort } from './run-task-claim-renewal.ts'
import { admitRebuiltRunTree } from './run-tree-admission.ts'
import { terminalSharedGitConfigForRecordedRun } from './shared-git-config-run.ts'

export type RunControlPresentation = {
  dur(ms: number | null | undefined): string
  scoreHint(id: string, jobName: string, parent: string | null): string
  argvResumeLimit(agentName: string): number | undefined
  printRunId(id: string): void
}

export type ContinueRunDependencies = {
  renewTaskClaim?: RenewTaskClaim
  binding?: { cursorRecordId: string; stepSlug: string }
  continuedWithFindings?: boolean
  reportDetached?: (childId: string, jobName: string) => Promise<void>
  cursorWorktree?: string | null
  cursorTreeAttribution?: CursorTreeAttributionPort
}

type ContinuationRootRow = {
  record_id: string
  job: string
  parent_run_record_id: string | null
  status: string
  cwd: string | null
  repo: string | null
  base_commit: string | null
  branch_kept: string | null
  branch_kept_tip: string | null
  launch_key: string | null
  session_id: string | null
}

export type HarnessHandoff = {
  run: number
  record_id: string
  prompt_path: string
  working_directory: string
  finish_command: string
}

export function harnessHandoff(database: ReturnType<typeof db>, id: string): HarnessHandoff | null {
  const row = database
    .query('SELECT number,record_id,prompt_path,cwd,executor FROM run WHERE record_id=?')
    .get(id) as {
    number: number
    record_id: string
    prompt_path: string | null
    cwd: string | null
    executor: string
  } | null
  if (!row || row.executor !== 'harness') return null
  if (!row.prompt_path || !row.cwd) throw new Error(`harness run ${id} has no prompt path or cwd`)
  return {
    run: row.number,
    record_id: row.record_id,
    prompt_path: join(dirname(row.prompt_path), 'bound-prompt.txt'),
    working_directory: row.cwd,
    finish_command: `${PLATFORM_SLUG} run finish ${row.record_id}`,
  }
}

export function printHarnessHandoff(handoff: HarnessHandoff, json = false): void {
  if (json) {
    console.log(JSON.stringify(handoff))
    return
  }
  console.log(`run: ${handoff.run}`)
  console.log(`record_id: ${handoff.record_id}`)
  console.log(`prompt: ${handoff.prompt_path}`)
  console.log(`working_directory: ${handoff.working_directory}`)
  console.log(`finish: ${handoff.finish_command}`)
}

export function harnessContinuationWorker(executor: 'external' | 'harness' | undefined) {
  return executor === 'harness' ? { agent: 'harness', session: undefined } : null
}

export function continuationInstructionsForFreshRetry(
  writesRepo: boolean,
  requestedId: string,
  rootId: string,
): ContinuationInstruction[] {
  if (!writesRepo || requestedId !== rootId) return []
  const turns = db()
    .query(
      `SELECT record_id, started_at
         FROM run
        WHERE parent_run_record_id = ?
        ORDER BY turn, number`,
    )
    .all(rootId) as { record_id: string; started_at: string }[]
  const audits = db()
    .query(
      `SELECT rowid, turn_run_record_id, action, at, reason
         FROM run_mutation_audit
        WHERE root_run_record_id = ? AND action IN ('answer', 'continue', 'retry')
        ORDER BY at, rowid`,
    )
    .all(rootId) as {
    rowid: number
    turn_run_record_id: string | null
    action: 'answer' | 'continue' | 'retry'
    at: string
    reason: string | null
  }[]
  const claimed = new Set<number>()
  const attributed: {
    id: string
    rowid: number
    action: 'answer' | 'continue' | 'retry'
    at: string
    reason: string | null
  }[] = []
  const refuse = (turnId: string): never => {
    throw new Error(
      `run ${rootId} continuation turn ${turnId} has no recoverable continue instructions. ` +
        `Re-send the instructions with ${PLATFORM_SLUG} run continue ${rootId} --file <spec>, ` +
        `or pass ${PLATFORM_SLUG} run retry ${turnId} for that turn directly.`,
    )
  }
  for (const turn of turns) {
    const identified = audits.filter((audit) => audit.turn_run_record_id === turn.record_id)
    const identifiedRetries = identified.filter((audit) => audit.action === 'retry')
    const identifiedAnswers = identified.filter((audit) => audit.action === 'answer')
    const identifiedContinues = identified.filter((audit) => audit.action === 'continue')
    if (
      identifiedRetries.length > 1 ||
      (!identifiedRetries.length && identifiedAnswers.length > 1) ||
      (!identifiedRetries.length && !identifiedAnswers.length && identifiedContinues.length > 1)
    ) {
      refuse(turn.record_id)
    }
    let audit = identifiedRetries[0] ?? identifiedAnswers[0] ?? identifiedContinues[0]
    if (!audit) {
      const startedAt = Date.parse(turn.started_at)
      const candidates = audits.filter(
        (candidate) =>
          candidate.turn_run_record_id === null &&
          !claimed.has(candidate.rowid) &&
          Math.abs(Date.parse(candidate.at) - startedAt) <= 10_000,
      )
      if (candidates.length !== 1) refuse(turn.record_id)
      audit = candidates[0]!
    }
    claimed.add(audit.rowid)
    attributed.push({ id: turn.record_id, ...audit })
  }
  return attributed
    .sort((left, right) => left.at.localeCompare(right.at) || left.rowid - right.rowid)
    .flatMap((turn) => {
      return turn.action === 'continue' && turn.reason
        ? [{ turnId: turn.id, at: turn.at, instructions: turn.reason }]
        : []
    })
}

function runEvidenceNote(row: { evidence_excluded: string | null }): string {
  return row.evidence_excluded ? '\n  not routing evidence: ' + row.evidence_excluded : ''
}

/**
 * Watch a detached run to its terminal state and report it as the caller expects.
 *
 * Shared by `do` and `retry` because they have the same exposure: whichever
 * process is holding the agent as a child is the process whose death destroys
 * the work. Neither holds it any more.
 */
export async function follow(
  id: string,
  quiet: boolean,
  exitOnFailure = true,
  presentation: RunControlPresentation,
): Promise<string> {
  const deadline = Date.now() + RUN_FOLLOW_TIMEOUT_MS
  const q = db().query(
    `SELECT record_id, status, agent, job, parent_run_record_id, latency_ms, vendor_tokens,
            output_path, error, route_reason, evidence_excluded
       FROM run WHERE record_id = ?`,
  )
  for (;;) {
    const chain = resolveFailover(db(), id)
    const row = q.get(chain.finalId) as {
      record_id: string
      status: string
      agent: string
      job: string
      parent_run_record_id: string | null
      latency_ms: number | null
      vendor_tokens: number | null
      output_path: string | null
      error: string | null
      route_reason: string | null
      evidence_excluded: string | null
    } | null
    const outcome = row ? outcomeOf(row) : null
    if (row && outcome?.terminal && !chain.settling) {
      const out =
        row.output_path && existsSync(row.output_path) ? readFileSync(row.output_path, 'utf8') : ''
      if (out) console.log(out)
      const failover = failoverSummary(chain.attempts)
      if (failover) console.error(`\n— ${failover}`)
      /**
       * ASKING IS NOT A FAILURE, and printing it as one undoes the rename.
       *
       * A worker that stopped to get a decision did exactly what it was told
       * to. This branch reported it as `asking: no output` and exited 1 — the
       * same shape as a crash, on the one outcome the whole escalation design
       * exists to produce. Its questions are the output; they are simply not in
       * the file this was looking at.
       */
      if (row.status === 'asking') {
        const open = (await openChainQuestions(
          db(),
          row.parent_run_record_id ?? chain.finalId,
        )) as unknown as {
          run_record_id: string
          question: string
        }[]
        console.error(
          `\n— run ${row.record_id} · ${row.agent} · stopped to ask` +
            (row.latency_ms ? ` after ${presentation.dur(row.latency_ms)}` : '') +
            '\n' +
            open.map((q) => `  · ${displayRunQuestion(q.run_record_id, q.question)}`).join('\n') +
            `\n\n  ${outcome.line}` +
            `\n  ${PLATFORM_SLUG} question inbox              the questions in full` +
            `\n  ${PLATFORM_SLUG} question answer ${row.parent_run_record_id ?? chain.finalId} ...   rule, and it resumes where it stopped` +
            `\n  ${PLATFORM_SLUG} run diff ${row.parent_run_record_id ?? chain.finalId}          what it changed before it asked`,
        )
        return row.status
      }
      if (!outcome.ok) {
        if (exitOnFailure) {
          console.error(
            `\n— run ${row.record_id} · ${row.agent} · ${row.status}: ${row.error ?? 'no output'}`,
          )
          process.exit(1)
        }
        return row.status
      }
      if (quiet) return row.status
      console.error(
        `\n— run ${row.record_id} · ${row.agent}` +
          (row.route_reason ? ` (${row.route_reason})` : '') +
          ` · ${presentation.dur(row.latency_ms ?? 0)}` +
          (row.vendor_tokens ? ` · ${row.vendor_tokens.toLocaleString()} vendor tokens` : '') +
          okOutcomeNote(row) +
          `\n  score it:  ${presentation.scoreHint(chain.finalId, row.job, row.parent_run_record_id)}` +
          branchNote(db(), row.record_id) +
          runEvidenceNote(row),
      )
      return row.status
    }
    if (Date.now() >= deadline) {
      // Deliberately NOT a kill. The worker is detached and may still be
      // working; saying where to look for it is more use than destroying it.
      console.error(
        `— run ${id} still going after ${Math.round(RUN_FOLLOW_TIMEOUT_MS / 60_000)}m.` +
          ` It is detached and will finish on its own:  ${PLATFORM_SLUG} run show ${id}`,
      )
      process.exit(2)
    }
    const repairedAt = new Date().toISOString()
    repairAskingTurns(db(), repairedAt)
    const observed = reapStale(db(), terminalSharedGitConfigForRecordedRun)
    await closeStaleChainQuestions(db(), { throttled: true })
    if (Array.isArray(observed) && observed.some((dead) => dead.record_id === chain.finalId)) {
      console.error(
        `run ${chain.finalId}: process gone, not terminalised (read-only linked worktree)`,
      )
      if (exitOnFailure) process.exitCode = 1
      return row?.status ?? 'running'
    }
    await new Promise<void>((resolve) => globalThis.setTimeout(() => resolve(), 1000))
  }
}

export function refuseEscapedChain(id: string): void {
  const root = db()
    .query(
      'SELECT COALESCE(parent_run_record_id,record_id) root_record_id FROM run WHERE record_id=?',
    )
    .get(id) as { root_record_id: string } | null
  const rows = root
    ? (db()
        .query(
          `SELECT record_id, failure_kind, pre_confinement FROM run
      WHERE (record_id=? OR parent_run_record_id=?) AND failure_kind IN ('escaped','confinement_unverified')
      ORDER BY number DESC`,
        )
        .all(root.root_record_id, root.root_record_id) as {
        record_id: string
        failure_kind: string
        pre_confinement: string | null
      }[])
    : []
  if (!rows.length) return
  const kind = rows[0]!.failure_kind
  const recovery = rows.some((row) => !row.pre_confinement)
    ? 'snapshot missing in this chain: clear uses the available snapshots and moves missing outcomes forward'
    : 'snapshots available: clear restores the pre-confinement outcomes'
  throw new Error(
    `run ${id} is ${kind} (${recovery})\n` +
      'invariant: an escaped or confinement-unverified chain is not resumed until the classification is cleared\n' +
      `cleared by: ${PLATFORM_SLUG} review confinement clear ${id} --writer TEXT --note TEXT`,
  )
}

export type ChainTurn = {
  record_id: string
  agent: string
  vendor_session: string | null
  turn: number
  cwd: string | null
  worktree: string | null
  branch: string | null
  base_commit: string | null
  worktree_source: 'recipe' | 'git' | 'clone' | 'readonly_recipe' | null
  executor?: 'external' | 'harness'
}

function continuationWorker(rootId: string, latest: ChainTurn, hasCheckpoint: boolean) {
  const harness = harnessContinuationWorker(latest.executor)
  if (harness) return harness
  if (hasCheckpoint) return { agent: latest.agent, session: undefined }
  const source = latest.vendor_session
    ? latest
    : (db()
        .query(
          `SELECT record_id, agent, vendor_session, turn
             FROM run WHERE (record_id = ? OR parent_run_record_id = ?)
               AND agent <> '(pending)' AND vendor_session IS NOT NULL
            ORDER BY turn DESC LIMIT 1`,
        )
        .get(rootId, rootId) as ChainTurn | null)
  if (!source?.vendor_session)
    throw new Error(`run ${rootId} recorded no session id, so ${latest.agent} cannot be resumed`)
  if (!latest.vendor_session) {
    console.error(
      `run ${rootId}: newest turn ${latest.record_id} recorded no session id; ` +
        `resuming ${source.agent} with the session from run ${source.record_id} (turn ${source.turn})`,
    )
  }
  return { agent: source.agent, session: source.vendor_session }
}

/**
 * The turn a continuation resumes from, and the number the new turn takes.
 * A turn whose agent is still `(pending)` never started: it names no agent,
 * session or worktree to resume, so identity comes from the newest turn that
 * did start. Numbering counts every row, so a turn number never repeats.
 */
export function continuationTurn(
  rootId: string,
  chain: readonly ChainTurn[],
): { latest: ChainTurn; nextTurn: number } {
  const started = chain.filter((turn) => turn.agent !== '(pending)')
  if (!started.length) {
    throw new Error(`run ${rootId} cannot be continued: no turn in its chain ever started`)
  }
  const byTurn = (a: ChainTurn, b: ChainTurn) => b.turn - a.turn
  return {
    latest: [...started].sort(byTurn)[0]!,
    nextTurn: Math.max(...chain.map((turn) => turn.turn)) + 1,
  }
}

type StoredResumeLaunch = {
  launch_seed: string | null
  launch_key: string | null
  launch_base: string | null
  base_commit: string | null
  no_failover: number
  mcp: number | null
  mcp_error: string | null
  lens: string | null
  review_role: ReviewRole | null
}

type ResumeLaunchOptions = {
  seed: string | undefined
  key: string | undefined
  base: string | undefined
  noFailover: boolean
  mcp: ReturnType<typeof mcpRequestFromStored>
  lens: string | undefined
  reviewRole: ReviewRole | undefined
  lensInputs?: ReturnType<typeof successorReviewLensInputStatusesFromPrompt>
}

/** Map a stored launch row to the detach options a resumed turn inherits. */
export function resumeLaunchFromStored(row: StoredResumeLaunch): ResumeLaunchOptions {
  return {
    seed: row.launch_seed ?? undefined,
    key: row.launch_key ?? undefined,
    base: row.launch_base ? (row.base_commit ?? row.launch_base) : undefined,
    noFailover: !!row.no_failover,
    mcp: mcpRequestFromStored(row.mcp, row.mcp_error),
    lens: row.lens ?? undefined,
    reviewRole: row.review_role ?? undefined,
  }
}

/** Read the root's launch row and return the detach options a resumed turn inherits. */
export function resumeLaunchForRoot(rootId: string): ResumeLaunchOptions {
  const row = db()
    .query(
      `SELECT launch_seed, launch_key, launch_base, base_commit, no_failover, mcp, mcp_error, lens, review_role
       FROM run WHERE record_id=?`,
    )
    .get(rootId) as StoredResumeLaunch | null
  if (!row) throw new Error(`no run ${rootId}`)
  return resumeLaunchFromStored(row)
}

type ContinuationLaunchContext = Pick<
  ContinueRunDependencies,
  'binding' | 'continuedWithFindings'
> & { project: Project | null }

function continuationLaunch(
  inherited: ResumeLaunchOptions,
  id: string,
  treeDecision: ContinuationTreeDecision,
  writesRepo: boolean,
  context: ContinuationLaunchContext,
): ResumeLaunchOptions & Pick<ContinueRunDependencies, 'binding' | 'continuedWithFindings'> {
  return {
    ...inherited,
    binding: context.binding,
    continuedWithFindings: context.continuedWithFindings,
    lensInputs: continuationLensInputs(id),
    seed: requireContinuationProvision({
      rootId: id,
      treeDecision,
      recordedSeed: inherited.seed,
      writesRepo,
      project: context.project,
    }).seed,
  }
}

const continuationLaunchContext = (
  project: Project | null,
  dependencies: ContinueRunDependencies,
): ContinuationLaunchContext => ({
  project,
  binding: dependencies.binding,
  continuedWithFindings: dependencies.continuedWithFindings,
})

function continuationLensInputs(rootId: string) {
  const row = db()
    .query(
      `SELECT prompt_path FROM run
       WHERE (record_id=? OR parent_run_record_id=?) AND prompt_path IS NOT NULL
       ORDER BY turn DESC, number DESC LIMIT 1`,
    )
    .get(rootId, rootId) as { prompt_path: string } | null
  return successorReviewLensInputStatusesFromPrompt(row?.prompt_path ?? null)
}

/** What a continuation says when the architect sent no message of their own. */
const CONTINUE_FROM_WHERE_YOU_STOPPED =
  'Continue from where you stopped and finish the spec. If you reached a ' +
  'decision that is not yours, stop and ask as before.'

function continuationPrompt(
  id: string,
  jobName: string,
  checkpoint: ContinuationCheckpointContext,
  continuationMessage: string | undefined,
): string {
  const { context, hasCheckpointRow } = checkpoint
  // Without a checkpoint row nothing was reconstructed: the conversation
  // continues, so the block is context carried in front of the continuation
  // message, and a reaped original prompt file is not a reason to refuse.
  if (!hasCheckpointRow || !context) return carriedContextPrompt(context, continuationMessage)
  const rootPrompt = db().query('SELECT prompt_path FROM run WHERE record_id=?').get(id) as {
    prompt_path: string | null
  }
  if (!rootPrompt.prompt_path || !existsSync(rootPrompt.prompt_path)) {
    throw new Error(`run ${id} checkpoint cannot continue: its original prompt file is unavailable`)
  }
  return renderCheckpointContinuationPrompt({
    checkpointContext: context,
    originalSpec: readFileSync(rootPrompt.prompt_path, 'utf8'),
    continuationInstructions: continuationInstructionsForFreshRetry(
      Boolean(job(jobName).needs.writesRepo),
      id,
      id,
    ),
    message: continuationMessage,
  })
}

/** The continuation-message prompt, with the checkpoint block carried ahead of it. */
function carriedContextPrompt(
  checkpointContext: string | null,
  continuationMessage: string | undefined,
): string {
  return [checkpointContext, continuationMessage ?? CONTINUE_FROM_WHERE_YOU_STOPPED]
    .filter((part): part is string => Boolean(part))
    .join('\n\n')
}

function inheritedResumeWorktree(
  decision: ContinuationTreeDecision,
  plan: ResumeTreePlan | null,
  latest: ChainTurn,
  projectPath: string | null,
  attachedTree: PreparedChainTree | null,
) {
  if (decision.action !== 'inherit-present-tree') return null
  if (plan && plan.action !== 'attach-recorded' && plan.action !== 'attach-cursor-tree') return null
  if (attachedTree) return attachedTree.worktree
  if (!latest.worktree) return null
  return {
    path: latest.worktree,
    branch: latest.branch ?? '',
    base: latest.base_commit ?? '',
    repoRoot: projectPath!,
    source: latest.worktree_source ?? undefined,
  }
}

export function refuseHeldContinuationBranch(
  id: string,
  projectPath: string | null,
  recordedTreePath: string | null,
  plan: ResumeTreePlan | null,
  chainTreePaths: readonly string[] = [],
  cursorWorktree: string | null = null,
  cursorTreeAttribution?: CursorTreeAttributionPort,
): void {
  if (!plan || !projectPath) return
  if (plan.action === 'attach-cursor-tree') return
  const worktrees = parseWorktreeList(worktreeListPorcelain(projectPath))
  const canonicalPath = (path: string): string => withoutTrailingSeparators(realpathOrSpelled(path))
  const canonicalWorktrees = worktrees.map((worktree) => ({
    ...worktree,
    path: canonicalPath(worktree.path),
  }))
  const canonicalChainTreePaths = chainTreePaths.map(canonicalPath)
  const availability = continuationBranchAvailability(
    plan.branch,
    recordedTreePath ? canonicalPath(recordedTreePath) : null,
    canonicalWorktrees,
    canonicalChainTreePaths,
  )
  if (availability.action !== 'refuse') return
  const holdingPath =
    worktrees.find(
      (worktree, index) =>
        worktree.branch === plan.branch &&
        canonicalWorktrees[index]?.path === availability.holdingPath,
    )?.path ?? availability.holdingPath
  const release = heldBranchRemedy(holdingPath)
  const cursorPath = cursorWorktree ? canonicalPath(cursorWorktree) : null
  const cursorOwner =
    cursorPath === availability.holdingPath ? cursorTreeAttribution?.(holdingPath).ownerRunId : null
  if (cursorOwner) {
    throw new Error(
      `run ${id} cannot continue: branch ${plan.branch} is checked out at ${holdingPath}\n` +
        renderCursorTreeContinuationRemedy(holdingPath, cursorOwner, id),
    )
  }
  throw new Error(
    `run ${id} cannot continue: branch ${plan.branch} is checked out at ${holdingPath}\n` +
      `release it with ${release}, then retry ${PLATFORM_SLUG} run continue ${id}`,
  )
}

function recreatedTreePlan(
  plan: ResumeTreePlan | null,
): Extract<ResumeTreePlan, { action: 'recreate-on-branch' | 'recreate-then-restore' }> | undefined {
  return plan?.action === 'recreate-on-branch' || plan?.action === 'recreate-then-restore'
    ? plan
    : undefined
}

function recordContinuationTreeSource(
  childId: string,
  branchSource: Awaited<ReturnType<typeof continuationChainTree>>['branchSource'],
  treePlan: ResumeTreePlan | null,
): void {
  let text = `continuation tree source: ${branchSource}; no repository branch`
  if (treePlan) {
    const ref = treePlan.tipSource ?? 'no ref'
    const tip = treePlan.tip ? ` ${treePlan.tip}` : ''
    text = `continuation tree source: ${branchSource}; ${ref}${tip}; branch ${treePlan.branch}`
  }
  appendRunEvent(childId, { ts: nowIso(), type: 'text', text })
}

async function reportAndRecordTree(
  childId: string,
  jobName: string,
  branchSource: Awaited<ReturnType<typeof continuationChainTree>>['branchSource'],
  treePlan: ResumeTreePlan | null,
  dependencies: ContinueRunDependencies,
): Promise<boolean> {
  await dependencies.reportDetached?.(childId, jobName)
  recordContinuationTreeSource(childId, branchSource, treePlan)
  return dependencies.reportDetached !== undefined
}

function producedContinuationMessage(
  message: string | undefined,
  produceMessage: (() => string | undefined) | undefined,
): string | undefined {
  return produceMessage ? produceMessage() : message
}

async function refuseOversizedResumePrompt(input: {
  checkpointContext: string | null
  agent: string
  job: string
  prompt: string
  rootId: string
  argvResumeLimit: RunControlPresentation['argvResumeLimit']
}): Promise<void> {
  const assembledLimit = input.checkpointContext ? undefined : input.argvResumeLimit(input.agent)
  if (assembledLimit === undefined) return
  const assembled = Buffer.byteLength(
    await packedResumePromptWithCarriedAttachments(input.job, input.prompt, input.rootId),
    'utf8',
  )
  if (assembled <= assembledLimit) return
  throw new Error(
    `assembled resume prompt is ${assembled} bytes; this agent's resume transport is bounded at ${assembledLimit} bytes\n` +
      `nothing was stored\nworking forms:\n${CONTINUE_WORKING_FORMS}`,
  )
}

function openQuestionContinueRemedy(id: string, n: number): string {
  return `run ${id} is waiting on ${n} question(s): ${PLATFORM_SLUG} question answer ${id} ...`
}

/** Resume a root run through the one path shared by `continue` and writing retries. */
function runningTurnRefusal(id: string, running: { record_id: string; turn: number }): string {
  return `run ${id} already has running turn ${running.record_id} (turn ${running.turn})`
}

const renewContinuedRunClaim = (
  dependencies: { renewTaskClaim?: RenewTaskClaim },
  row: { launch_key: string | null; session_id: string | null },
) =>
  renewTaskClaimBestEffort(dependencies.renewTaskClaim, row.launch_key, row.session_id, 'continue')

function prepareContinuationAuthority(authority: RootAuthority, id: string): RootAuthority {
  return writeTransaction(() => {
    const current = reauthorizeRunMutation(authority, 'continue')
    const adopted = adoptRunMutation(current, 'continue')
    db().query("UPDATE run SET status='failed' WHERE record_id=? AND status='stopped'").run(id)
    return adopted
  })
}

function continuationChainTreeFor(
  id: string,
  row: { branch_kept: string | null; branch_kept_tip: string | null; launch_key: string | null },
  latest: ChainTurn,
  project: Project | null,
  writesRepo: boolean,
  cursorWorktree: string | null,
  cursorTreeAttribution: CursorTreeAttributionPort | undefined,
) {
  return continuationChainTree({
    rootId: id,
    rootBranch: row.branch_kept,
    rootBranchTip: row.branch_kept_tip,
    latest,
    project,
    writesRepo,
    admitRebuild: (branch) => admitRebuiltRunTree(project, row.launch_key, branch),
    cursorWorktree,
    cursorTreeAttribution,
  })
}

async function continuationWorkspace(input: {
  id: string
  row: {
    repo: string | null
    cwd: string | null
    base_commit: string | null
    branch_kept: string | null
    branch_kept_tip: string | null
    launch_key: string | null
  }
  latest: ChainTurn
  readsRepo: boolean
  writesRepo: boolean
  cursorWorktree: string | null
  cursorTreeAttribution: CursorTreeAttributionPort | undefined
}) {
  const checkout = await admittedContinuationCheckout(
    {
      rootId: input.id,
      operation: 'continued',
      requiresRepo: input.readsRepo,
      latestCwd: input.latest.cwd,
      rootCwd: input.row.cwd,
      rootRepo: input.row.repo,
    },
    {
      writesRepo: input.writesRepo,
      launchKey: input.row.launch_key,
      recordedBranch: input.latest.branch ?? input.row.branch_kept,
    },
  )
  const tree = await continuationChainTreeFor(
    input.id,
    input.row,
    input.latest,
    checkout.project,
    input.writesRepo,
    input.cursorWorktree,
    input.cursorTreeAttribution,
  )
  refuseHeldContinuationBranch(
    input.id,
    tree.project?.path ?? null,
    tree.attachedTree?.worktree.path ?? input.latest.worktree,
    tree.plan,
    tree.candidatePaths,
    input.cursorWorktree,
    input.cursorTreeAttribution,
  )
  const checkpoint = continuationCheckpointContext({
    database: db(),
    rootId: input.id,
    worktree: tree.attachedTree?.worktree.path ?? input.latest.worktree,
    treePlan: tree.plan,
  })
  const continuation = continuationWorker(input.id, input.latest, checkpoint.hasCheckpoint)
  const treeDecision = requireContinuationTree({
    rootId: input.id,
    projectName: input.row.repo,
    projectPath: checkout.project?.path ?? null,
    readsRepo: input.readsRepo,
    writesRepo: input.writesRepo,
    recordedTreeMatches: tree.recordedTreeMatches,
    recordedWorktree: input.latest.worktree,
    writerTreeRecoverable: Boolean(tree.plan),
    baseCommit: input.latest.base_commit ?? input.row.base_commit,
  })
  return {
    ...tree,
    checkout,
    checkpoint,
    continuation,
    treeDecision,
  }
}

function continuationResume(input: {
  id: string
  nextTurn: number
  owner: string | null
  continuation: ReturnType<typeof continuationWorker>
  checkpoint: ContinuationCheckpointContext
  treeDecision: ContinuationTreeDecision
  treePlan: ResumeTreePlan | null
  latest: ChainTurn
  projectPath: string | null
  attachedTree: PreparedChainTree | null
  messageBinding: ReturnType<typeof optionalContinuationMessageBinding>
}) {
  const treePlan = recreatedTreePlan(input.treePlan)
  if (treePlan?.notice) console.error(treePlan.notice)
  return {
    kind: continuationResumeKind(input.checkpoint.hasCheckpoint),
    parent: input.id,
    agent: input.continuation.agent,
    session: input.continuation.session,
    turn: input.nextTurn,
    sessionId: input.owner,
    worktree: inheritedResumeWorktree(
      input.treeDecision,
      input.treePlan,
      input.latest,
      input.projectPath,
      input.attachedTree,
    ),
    recordedWorktreeOwnerRunId: input.attachedTree?.ownerRunId,
    treePlan,
    readOnlyBase: continuationReadOnlyBase(input.treeDecision),
    continuationMessage: input.messageBinding,
  }
}

const continuationCursorTree = (dependencies: ContinueRunDependencies) => ({
  cursorWorktree: dependencies.cursorWorktree ?? null,
  cursorTreeAttribution: dependencies.cursorTreeAttribution,
})

function continuationRootRow(id: string): ContinuationRootRow {
  const row = db()
    .query(
      `SELECT record_id, job, parent_run_record_id, status, cwd, repo, base_commit,
              branch_kept, branch_kept_tip, launch_key, session_id FROM run WHERE record_id = ?`,
    )
    .get(id) as ContinuationRootRow | null
  if (!row) throw new Error(`no run ${id}`)
  return row
}

export async function continueRun(
  id: string,
  message: string | undefined,
  argvResumeLimit: RunControlPresentation['argvResumeLimit'],
  produceMessage?: () => string | undefined,
  dependencies: ContinueRunDependencies = {},
): Promise<{ childId: string; job: string; reported: boolean }> {
  let authority = authorizeRunMutation(id, 'continue')
  const row = continuationRootRow(id)
  refuseEscapedChain(id)
  if (row.parent_run_record_id) {
    throw new Error(`run ${id} is a turn of run ${row.parent_run_record_id}; continue that one`)
  }
  if (row.status === 'stale') {
    throw new Error(`run ${id} is ${row.status} and cannot be continued`)
  }
  const recordedReview = db()
    .query('SELECT review_record_id FROM review_lens WHERE run_record_id=?')
    .get(row.record_id) as { review_record_id: string } | null
  if (recordedReview) {
    throw new Error(
      `run ${id} has a recorded review and cannot be continued\n` +
        "invariant: a recorded review is the run's product and is not re-terminalised\n" +
        'cleared by: dispatch a new review run',
    )
  }
  const running = db()
    .query(
      `SELECT record_id, turn FROM run
      WHERE (record_id = ? OR parent_run_record_id = ?) AND status = 'running'
      ORDER BY turn, number LIMIT 1`,
    )
    .get(id, id) as { record_id: string; turn: number } | null
  if (running) throw new Error(runningTurnRefusal(id, running))
  const open = await openChainQuestions(db(), id)
  // Never resume a worker past an unanswered ruling: that forces the guess this design prevents.
  if (open.length) throw new Error(openQuestionContinueRemedy(id, open.length))
  const continuationMessage = producedContinuationMessage(message, produceMessage)
  const messageBinding = optionalContinuationMessageBinding(continuationMessage)
  const { latest, nextTurn } = continuationTurn(
    id,
    db()
      .query(
        `SELECT record_id, agent, vendor_session, turn, cwd, worktree, branch, base_commit, worktree_source, executor
         FROM run WHERE record_id = ? OR parent_run_record_id = ?`,
      )
      .all(id, id) as ChainTurn[],
  )
  const jobNeeds = job(row.job).needs
  const workspace = await continuationWorkspace({
    id,
    row,
    latest,
    readsRepo: Boolean(jobNeeds.readsRepo),
    writesRepo: Boolean(jobNeeds.writesRepo),
    ...continuationCursorTree(dependencies),
  })
  const { project, plan: treePlan, checkpoint, continuation, treeDecision, checkout } = workspace
  const launch = continuationLaunch(
    resumeLaunchForRoot(id),
    id,
    treeDecision,
    Boolean(jobNeeds.writesRepo),
    continuationLaunchContext(project, dependencies),
  )
  const prompt = continuationPrompt(id, row.job, checkpoint, continuationMessage)
  await refuseOversizedResumePrompt({
    checkpointContext: checkpoint.context,
    agent: continuation.agent,
    job: row.job,
    prompt,
    rootId: id,
    argvResumeLimit,
  })
  authority = prepareContinuationAuthority(authority, id)
  const resume = continuationResume({
    id,
    nextTurn,
    owner: authority.owner,
    continuation,
    checkpoint,
    treeDecision,
    treePlan,
    latest,
    projectPath: project?.path ?? null,
    attachedTree: workspace.attachedTree,
    messageBinding,
  })
  const childId = await detach(row.job, prompt, {
    cwd:
      resume.worktree?.path ??
      continuationTreeCwd(treeDecision, checkout.cwd, checkout.project?.path ?? null),
    repo: row.repo ?? undefined,
    ...launch,
    verifiedTreeDestination: workspace.verifiedTreeDestination,
    transport: chainTransport(id) ?? undefined,
    resume,
  })
  const reported = await reportAndRecordTree(
    childId,
    row.job,
    workspace.branchSource,
    treePlan,
    dependencies,
  )
  auditRunMutation(authority, 'continue', continuationMessage ?? null, db(), childId)
  await renewContinuedRunClaim(dependencies, row)
  return { childId, job: row.job, reported }
}

export function reportsBeforeFollow(flags: { detach: boolean; follow: boolean }): boolean {
  return flags.detach || !flags.follow
}

export async function reportContinuedRun(
  childId: string,
  jobName: string,
  flags: { detach: boolean; follow: boolean; quiet: boolean },
  presentation: RunControlPresentation,
): Promise<void> {
  if (reportHarnessHandoff(childId)) return
  if (reportsBeforeFollow(flags)) {
    presentation.printRunId(childId)
    if (!flags.quiet) {
      console.error(
        `\n— ${jobName} runs detached; a foreground one dies with its shell.` +
          `\n  ${PLATFORM_SLUG} run wait ${childId}      then:  ${PLATFORM_SLUG} run result ${childId}` +
          `\n  ${PLATFORM_SLUG} question inbox          if it stops to ask` +
          `\n  --follow            to watch it here instead`,
      )
    }
    return
  }
  await follow(childId, flags.quiet, true, presentation)
}

export function reportHarnessHandoff(id: string, json = false): boolean {
  const handoff = harnessHandoff(db(), id)
  if (!handoff) return false
  printHarnessHandoff(handoff, json)
  return true
}
