// concern: pull-request post-landing completion
/** Moves main once, fences the parent store, and runs all later work in the moved checkout. */

import type { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { fenceStoreAfterCheckoutMove } from '../database/db.ts'
import {
  moveRegisteredMainCheckout,
  projectMovesInstallation,
  routeMainCheckoutMove,
  throwMainCheckoutUpdateFailure,
} from '../database/machine-update-mover.ts'
import type { Project } from '../project/projects.ts'
import { projectByName } from '../project/projects.ts'
import { type EntryClosure, entryClosureAtCommit } from '../release/release-entry-closure.ts'
import {
  changedPaths,
  failedRequiredRelease,
  formatRequiredReleaseReport,
  legacyRungPlans,
  mainCheckoutHead,
  moveNonInstallationMainCheckout,
  type ReleaseRungPlan,
  type RequiredReleaseReport,
  type RequiredRungDecision,
  releaseAfterProvedRequiredRelease,
  releaseRequiredFlagAbsent,
  releaseRequiredRungsAfterMainMove,
  requiredReleaseStepOrder,
  requiredRungDecision,
  undecidedRequiredRelease,
  verifyMainCheckout,
} from '../release/release-required.ts'
import {
  formatShipCleanup,
  type ShipCleanupReport,
  shipCleanup,
} from '../ship-cleanup/ship-cleanup.ts'
import { workflowTreeSyncCommands } from '../workflow/workflow-tree-sync-command.ts'
import {
  LANDED_PULL_REQUEST_EXIT_CODES,
  MERGED_WITH_RESIDUE_EXIT_CODE,
  MERGED_WITH_UNRELEASED_RUNG_EXIT_CODE,
} from './pr-landed-exit-codes.ts'
import type { PullRequestMergeFacts } from './pr-merge-evidence.ts'
import {
  encodePullRequestPostLandingPayload,
  POST_LANDING_FLAG,
  type PullRequestPostLandingPayload,
  postLandingRecovery,
  requiredMergeCommand,
} from './pr-post-landing-payload.ts'

type WorkflowPromotionStage = 'fetch' | 'branch-check' | 'fast-forward' | 'import' | 'promote'
export type WorkflowPromotionResult =
  | { ok: true; output: string }
  | { ok: false; stage: WorkflowPromotionStage; detail: string }

export type PullRequestMergeOutcome = {
  output: string
  exitCode: number
}

export type PullRequestPostLandingAdapter = {
  changedPaths(project: Project, mergeCommit: string): string[]
  entryClosure(project: Project, mergeCommit: string, entries: readonly string[]): EntryClosure
  mainHead(project: Project): string
  moveMain(project: Project, mergeCommit: string, movesInstallation: boolean): void
  releaseBeforeMove(input: {
    project: Project
    mergeCommit: string
    rungs: ReleaseRungPlan[]
  }): Promise<RequiredReleaseReport>
  fence(reason: string): void
  handOff(
    payload: PullRequestPostLandingPayload,
    project: Project,
    movesInstallation: boolean,
  ): Promise<PullRequestMergeOutcome> | PullRequestMergeOutcome
}

function moveMainForPostLanding(
  adapter: PullRequestPostLandingAdapter,
  project: Project,
  mergeCommit: string,
  target: string,
  movesInstallation: boolean,
  depth?: string,
):
  | { moved: true; headBefore: string; movedAt: string }
  | { moved: false; detail: string; recovery: string; cleanupWasFenced?: boolean } {
  const retry = requiredMergeCommand(target, depth)
  const recovery = movesInstallation
    ? `${project.path}/bin/${PLATFORM_SLUG} machine update, then ${retry}`
    : `git -C ${project.path} fetch origin, then git -C ${project.path} merge --ff-only ${mergeCommit}, then ${retry}`
  let headBefore: string
  try {
    headBefore = adapter.mainHead(project)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return { moved: false, detail, recovery }
  }
  let failure: string | null = null
  try {
    adapter.moveMain(project, mergeCommit, movesInstallation)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    failure =
      cause instanceof BoundExceededError
        ? `merge landed as ${mergeCommit}, but ${message}`
        : message
  }
  if (failure) {
    let detail: string
    try {
      if (adapter.mainHead(project) === headBefore) {
        return {
          moved: false,
          detail: failure,
          recovery,
        }
      }
      detail = `main moved from ${headBefore} and the move did not complete: ${failure}`
    } catch {
      detail = `main did not verifiably stay at ${headBefore} and the move did not complete: ${failure}`
    }
    adapter.fence(`${detail}; ${recovery}`)
    return {
      moved: false,
      detail,
      recovery,
      cleanupWasFenced: true,
    }
  }
  return { moved: true, headBefore, movedAt: new Date().toISOString() }
}

const refuseRealPostLandingAdapterInTest = (): void => {
  if (process.env.NODE_ENV === 'test') {
    throw new Error(
      'real pull-request post-landing adapter refuses side effects under the test runner; inject a post-landing adapter',
    )
  }
}

function guardRealPostLandingAdapter(
  adapter: PullRequestPostLandingAdapter,
): PullRequestPostLandingAdapter {
  return {
    changedPaths(project, mergeCommit) {
      refuseRealPostLandingAdapterInTest()
      return adapter.changedPaths(project, mergeCommit)
    },
    entryClosure(project, mergeCommit, entries) {
      refuseRealPostLandingAdapterInTest()
      return adapter.entryClosure(project, mergeCommit, entries)
    },
    mainHead(project) {
      refuseRealPostLandingAdapterInTest()
      return adapter.mainHead(project)
    },
    moveMain(project, mergeCommit, movesInstallation) {
      refuseRealPostLandingAdapterInTest()
      adapter.moveMain(project, mergeCommit, movesInstallation)
    },
    releaseBeforeMove(input) {
      refuseRealPostLandingAdapterInTest()
      return adapter.releaseBeforeMove(input)
    },
    // Fencing only changes in-process store state; it performs no git or process side effect.
    fence: adapter.fence,
    handOff(payload, project, movesInstallation) {
      refuseRealPostLandingAdapterInTest()
      return adapter.handOff(payload, project, movesInstallation)
    },
  }
}

export function cliPostLandingAdapter(
  releaseBeforeMove: PullRequestPostLandingAdapter['releaseBeforeMove'],
): PullRequestPostLandingAdapter {
  return guardRealPostLandingAdapter({
    changedPaths,
    entryClosure: entryClosureAtCommit,
    mainHead: mainCheckoutHead,
    moveMain(project, mergeCommit, movesInstallation) {
      routeMainCheckoutMove(movesInstallation, {
        installation() {
          verifyMainCheckout(project)
          const result = moveRegisteredMainCheckout(project)
          throwMainCheckoutUpdateFailure(result)
          verifyMainCheckout(project, mergeCommit)
        },
        otherProject() {
          moveNonInstallationMainCheckout(project, mergeCommit)
        },
      })
    },
    releaseBeforeMove,
    fence: fenceStoreAfterCheckoutMove,
    async handOff(payload, project, movesInstallation) {
      try {
        const command = postLandingHandOffInvocation(project.path, movesInstallation)
        const result = Bun.spawnSync(
          [...command.argv, 'pr', 'merge', payload.target, POST_LANDING_FLAG],
          {
            cwd: command.cwd,
            env: process.env,
            stdin: Buffer.from(encodePullRequestPostLandingPayload(payload)),
            stdout: 'pipe',
            stderr: 'inherit',
          },
        )
        return { exitCode: result.exitCode, output: result.stdout.toString().replace(/\n$/, '') }
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        return {
          exitCode: MERGED_WITH_UNRELEASED_RUNG_EXIT_CODE,
          output: `post-landing hand-off failed: ${detail}; ${postLandingRecovery(payload.target, payload.depth)}`,
        }
      }
    },
  })
}

const uncomposedPostLandingAdapter = cliPostLandingAdapter(() => {
  throw new Error('release-tree lifecycle was not composed')
})

/** Re-enter moved Bottega code, or retain the current installation for another project. */
export function postLandingHandOffInvocation(
  projectPath: string,
  movesInstallation: boolean,
): { argv: string[]; cwd?: string } {
  return movesInstallation
    ? { argv: [join(projectPath, 'bin', PLATFORM_SLUG)], cwd: projectPath }
    : { argv: bottegaEntryArgv(PLATFORM_SLUG) }
}

/**
 * Untested at the process boundary by choice, matching workflow-evidence-handoff.ts: a spawn
 * failure and every child exit announce themselves, while the in-process adapter tests the
 * decision, exact payload, output, and exit-code propagation without spawning a repository.
 */

type RemainingStageAdapter = {
  cleanup?(
    project: string,
    branch: string,
    prNumber: number,
    database: Database,
  ): Promise<ShipCleanupReport> | ShipCleanupReport
}

export function decideMergedOutputExitCode(
  requiredRelease: Pick<RequiredReleaseReport, 'satisfied'>,
  cleanupExit: 0 | typeof MERGED_WITH_RESIDUE_EXIT_CODE,
): 0 | typeof MERGED_WITH_RESIDUE_EXIT_CODE | typeof MERGED_WITH_UNRELEASED_RUNG_EXIT_CODE {
  return requiredRelease.satisfied ? cleanupExit : MERGED_WITH_UNRELEASED_RUNG_EXIT_CODE
}

function promotionOutput(input: {
  result: WorkflowPromotionResult
  project: Project
  prNumber: number
  mergeCommit: string
  since?: string | null
  recovery?: string
}): { output: string; error?: string } {
  if (input.result.ok) return { output: input.result.output }
  const reason = `merged PR #${input.prNumber} (${input.mergeCommit})`
  const commands = workflowTreeSyncCommands(PLATFORM_SLUG, input.project.path, reason, input.since)
  const promotion = [commands.import, commands.promote]
    .map((argv) =>
      argv
        .map((value) => (/^[A-Za-z0-9_./:-]+$/.test(value) ? value : JSON.stringify(value)))
        .join(' '),
    )
    .join(', then ')
  const command = input.recovery
    ? input.recovery
    : input.result.stage === 'fetch'
      ? `git -C ${input.project.path} fetch origin, then git -C ${input.project.path} merge --ff-only ${input.mergeCommit}, then ${promotion}`
      : input.result.stage === 'branch-check'
        ? `put checkout ${input.project.path} on trunk ${input.project.settings.trunk}, then git -C ${input.project.path} merge --ff-only ${input.mergeCommit}, then ${promotion}`
        : input.result.stage === 'fast-forward'
          ? `git -C ${input.project.path} merge --ff-only ${input.mergeCommit}, then ${promotion}`
          : promotion
  return {
    output: `workflow draft promotion failed at ${input.result.stage}: ${input.result.detail}; clear with: ${command}`,
    error: input.result.detail,
  }
}

async function mergedOutput(input: {
  adapter: Pick<RemainingStageAdapter, 'cleanup'>
  database: Database
  project: string
  branch: string
  prNumber: number
  mergeCommit: string
  recordingError?: string
  promotion: { output: string; error?: string }
  requeueOutput?: string
  requiredRelease: RequiredReleaseReport
  target: string
  depth?: string
  cleanupWasFenced?: boolean
  cleanupRecovery?: string
}): Promise<PullRequestMergeOutcome> {
  const addRequeue = (outcome: PullRequestMergeOutcome): PullRequestMergeOutcome => ({
    ...outcome,
    output: input.requeueOutput ? `${outcome.output}\n${input.requeueOutput}` : outcome.output,
  })
  if (input.recordingError) {
    const promotion = input.promotion.output ? `\n${input.promotion.output}` : ''
    const recovery = input.cleanupWasFenced ? `; recover with: ${input.cleanupRecovery}` : ''
    return addRequeue({
      output:
        `pull request #${input.prNumber} merged as ${input.mergeCommit}\n` +
        `${input.recordingError}; recover landing evidence with: ${PLATFORM_SLUG} tree branch landed ${input.branch} --pr ${input.prNumber}; cleanup was not run${recovery}${promotion}`,
      exitCode: MERGED_WITH_RESIDUE_EXIT_CODE,
    })
  }
  const release = formatRequiredReleaseReport(
    input.requiredRelease,
    input.target,
    input.project,
    input.depth,
  )
  const parts = [input.mergeCommit, input.promotion.output, release].filter(Boolean)
  if (input.cleanupWasFenced) {
    parts.push(`cleanup was not run; recover with: ${input.cleanupRecovery}`)
    return addRequeue({ output: parts.join('\n'), exitCode: MERGED_WITH_RESIDUE_EXIT_CODE })
  }
  let cleanupExit: 0 | typeof MERGED_WITH_RESIDUE_EXIT_CODE = input.promotion.error
    ? MERGED_WITH_RESIDUE_EXIT_CODE
    : 0
  if (!input.adapter.cleanup) {
    return addRequeue({
      output: parts.join('\n'),
      exitCode: decideMergedOutputExitCode(input.requiredRelease, cleanupExit),
    })
  }
  try {
    const report = await input.adapter.cleanup(
      input.project,
      input.branch,
      input.prNumber,
      input.database,
    )
    parts.push(formatShipCleanup(report))
    if (!report.verdict.clean) cleanupExit = MERGED_WITH_RESIDUE_EXIT_CODE
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    parts.push(
      `ship cleanup failed for ${input.branch}: ${detail}; retry: ${PLATFORM_SLUG} tree ship-cleanup ${input.branch}`,
    )
    cleanupExit = MERGED_WITH_RESIDUE_EXIT_CODE
  }
  return addRequeue({
    output: parts.join('\n'),
    exitCode: decideMergedOutputExitCode(input.requiredRelease, cleanupExit),
  })
}

function postLandingHandOffOutcome(
  handedOff: PullRequestMergeOutcome,
  target: string,
  depth?: string,
): PullRequestMergeOutcome {
  const expected = LANDED_PULL_REQUEST_EXIT_CODES.has(handedOff.exitCode)
  if (expected) return handedOff
  return {
    output: `${handedOff.output}\npost-landing steps (promotion, rungs, cleanup) did not complete; ${postLandingRecovery(target, depth)}`,
    exitCode: handedOff.exitCode,
  }
}

function postLandingRungDecision(
  input: Pick<
    Parameters<typeof completePullRequestPostLanding>[0],
    | 'project'
    | 'mergeCommit'
    | 'depth'
    | 'releaseRequired'
    | 'workflowPromotionDue'
    | 'preMergeReleaseDecision'
  >,
  post: PullRequestPostLandingAdapter,
): RequiredRungDecision {
  return input.workflowPromotionDue || input.releaseRequired
    ? (input.preMergeReleaseDecision ??
        requiredRungDecision(
          input.project,
          () => post.changedPaths(input.project, input.mergeCommit),
          (entries) => post.entryClosure(input.project, input.mergeCommit, entries),
          input.depth,
        ))
    : { decided: true, required: [], rungs: [], error: null }
}

async function requiredReleaseBeforeMove(
  post: PullRequestPostLandingAdapter,
  project: Project,
  mergeCommit: string,
  decision: RequiredRungDecision,
  releaseRequired: boolean,
): Promise<RequiredReleaseReport | undefined> {
  if (!deploysBeforeMain(releaseRequired, decision)) return
  return post.releaseBeforeMove({ project, mergeCommit, rungs: decision.rungs })
}

function deploysBeforeMain(releaseRequired: boolean, decision: RequiredRungDecision): boolean {
  return requiredReleaseStepOrder(releaseRequired, decision.rungs)[0] === 'deploy-rungs'
}

function postLandingTimingTrace(
  enabled: boolean,
  report: RequiredReleaseReport | undefined,
  mergeCommit: string,
  movedAt: string,
): string[] {
  if (!enabled) return []
  return [
    ...(report?.releases
      .filter(({ required, satisfied }) => required && satisfied)
      .map(({ outputTail }) => outputTail) ?? []),
    `main moved to ${mergeCommit} ${movedAt}`,
  ]
}

type CompletePullRequestPostLandingInput = {
  adapter: RemainingStageAdapter
  postLandingAdapter?: PullRequestPostLandingAdapter
  database: Database
  project: Project
  pullRequest: PullRequestMergeFacts
  mergeCommit: string
  target: string
  releaseRequired: boolean
  depth?: string
  workflowPromotionDue: boolean
  preMergeReleaseDecision?: RequiredRungDecision
  recordingError?: string
  requeueOutput?: string
  movesInstallation?: boolean
}

function tracedPostLandingOutcome(
  handedOff: PullRequestMergeOutcome,
  input: CompletePullRequestPostLandingInput,
  traceEnabled: boolean,
  report: RequiredReleaseReport | undefined,
  movedAt: string,
): PullRequestMergeOutcome {
  const trace = postLandingTimingTrace(traceEnabled, report, input.mergeCommit, movedAt)
  const outcome = postLandingHandOffOutcome(handedOff, input.target, input.depth)
  return { ...outcome, output: [...trace, outcome.output].filter(Boolean).join('\n') }
}

export async function completePullRequestPostLanding(
  input: CompletePullRequestPostLandingInput,
): Promise<PullRequestMergeOutcome> {
  const post = input.postLandingAdapter ?? uncomposedPostLandingAdapter
  const decision = postLandingRungDecision(input, post)
  const movesInstallation = input.movesInstallation ?? projectMovesInstallation(input.project)
  const traceEnabled = deploysBeforeMain(input.releaseRequired, decision)
  const provedRequiredRelease = await requiredReleaseBeforeMove(
    post,
    input.project,
    input.mergeCommit,
    decision,
    input.releaseRequired,
  )
  if (provedRequiredRelease && !provedRequiredRelease.satisfied) {
    return mergedOutput({
      ...input,
      project: input.project.name,
      branch: input.pullRequest.headBranch,
      prNumber: input.pullRequest.number,
      promotion: { output: '' },
      requiredRelease: provedRequiredRelease,
    })
  }
  const move = moveMainForPostLanding(
    post,
    input.project,
    input.mergeCommit,
    input.target,
    movesInstallation,
    input.depth,
  )
  if (!move.moved) {
    return mergedOutput({
      ...input,
      project: input.project.name,
      branch: input.pullRequest.headBranch,
      prNumber: input.pullRequest.number,
      promotion: input.workflowPromotionDue
        ? promotionOutput({
            result: { ok: false, stage: 'fast-forward', detail: move.detail },
            project: input.project,
            prNumber: input.pullRequest.number,
            mergeCommit: input.mergeCommit,
            recovery: move.recovery,
          })
        : input.releaseRequired && decision.required.length > 0
          ? { output: '' }
          : {
              output: `${move.detail}; recover with: ${move.recovery}`,
              error: move.detail,
            },
      requiredRelease: !decision.decided
        ? undecidedRequiredRelease(decision.rungs, decision.error)
        : input.releaseRequired
          ? failedRequiredRelease(decision.rungs, `${move.detail}; recover with: ${move.recovery}`)
          : releaseRequiredFlagAbsent(decision.rungs),
      cleanupWasFenced: move.cleanupWasFenced,
      cleanupRecovery: move.recovery,
    })
  }
  const payload: PullRequestPostLandingPayload = {
    project: input.project.name,
    target: input.target,
    prNumber: input.pullRequest.number,
    headBranch: input.pullRequest.headBranch,
    headCommit: input.pullRequest.headCommit,
    mergeCommit: input.mergeCommit,
    workflowImportSince: move.headBefore,
    requiredRungs: decision.required,
    rungPlans: decision.rungs,
    rungDecisionError: decision.error,
    releaseRequired: input.releaseRequired,
    depth: input.depth ?? null,
    promoteWorkflowDrafts: input.workflowPromotionDue,
    recordingError: input.recordingError ?? null,
    requeueOutput: input.requeueOutput ?? null,
    ...(traceEnabled ? { provedRequiredRelease } : {}),
  }
  post.fence(
    `main checkout moved to include ${input.mergeCommit}; this process moved the main checkout and its post-landing child owns the store; ${postLandingRecovery(input.target, input.depth)}`,
  )
  const handedOff = await post.handOff(payload, input.project, movesInstallation)
  return tracedPostLandingOutcome(
    handedOff,
    input,
    traceEnabled,
    provedRequiredRelease,
    move.movedAt,
  )
}

function promoteWorkflowTree(
  project: Project,
  reason: string,
  since: string | null,
): WorkflowPromotionResult {
  const commands = workflowTreeSyncCommands(
    join(project.path, 'bin', PLATFORM_SLUG),
    project.path,
    reason,
    since,
  )
  const imported = startBoundedSync(commands.import, {
    budget: 'self-cli',
    cwd: project.path,
    env: process.env,
  })
  if (imported.exitCode !== 0) {
    return {
      ok: false,
      stage: 'import',
      detail: imported.stderr.trim() || `exit ${imported.exitCode}`,
    }
  }
  const result = startBoundedSync(commands.promote, {
    budget: 'self-cli',
    cwd: project.path,
    env: process.env,
  })
  if (result.exitCode === 0) {
    return {
      ok: true,
      output: [imported.stdout.trim(), result.stdout.trim()].filter(Boolean).join('\n'),
    }
  }
  return {
    ok: false,
    stage: 'promote',
    detail: result.stderr.trim() || `exit ${result.exitCode}`,
  }
}

export type PullRequestPostLandingChildAdapter = {
  project(name: string, database: Database): Project | null
  verify(project: Project, mergeCommit: string): void
  promote(project: Project, reason: string, since: string | null): WorkflowPromotionResult
  release(input: {
    project: Project
    mergeCommit: string
    rungs: ReleaseRungPlan[]
  }): Promise<RequiredReleaseReport> | RequiredReleaseReport
  cleanup(
    project: string,
    branch: string,
    prNumber: number,
    database: Database,
  ): Promise<ShipCleanupReport> | ShipCleanupReport
}

async function requiredReleaseForChild(input: {
  adapter: PullRequestPostLandingChildAdapter
  checkoutFailure: string | null
  payload: PullRequestPostLandingPayload
  plans: ReleaseRungPlan[]
  project: Project
}): Promise<RequiredReleaseReport> {
  const { adapter, checkoutFailure, payload, plans, project } = input
  if (payload.rungDecisionError) return undecidedRequiredRelease(plans, payload.rungDecisionError)
  if (!payload.releaseRequired) return releaseRequiredFlagAbsent(plans)
  if (checkoutFailure) return failedRequiredRelease(plans, checkoutFailure)
  if (payload.provedRequiredRelease) {
    const remainingPlans = plans.map((plan) =>
      plan.required && plan.canDeployFromTree
        ? { ...plan, required: false, reason: 'proved before the main checkout moved' }
        : plan,
    )
    const after = await adapter.release({
      project,
      mergeCommit: payload.mergeCommit,
      rungs: remainingPlans,
    })
    return releaseAfterProvedRequiredRelease({
      plans,
      proved: payload.provedRequiredRelease,
      releaseAfter: () => after,
    })
  }
  return await adapter.release({ project, mergeCommit: payload.mergeCommit, rungs: plans })
}

function guardRealPostLandingChildAdapter(
  adapter: PullRequestPostLandingChildAdapter,
): PullRequestPostLandingChildAdapter {
  return {
    // Project lookup is a store read needed to resolve the payload before child side effects begin.
    project: adapter.project,
    verify(project, mergeCommit) {
      refuseRealPostLandingAdapterInTest()
      adapter.verify(project, mergeCommit)
    },
    promote(project, reason, since) {
      refuseRealPostLandingAdapterInTest()
      return adapter.promote(project, reason, since)
    },
    release(input) {
      refuseRealPostLandingAdapterInTest()
      return adapter.release(input)
    },
    cleanup(project, branch, prNumber, database) {
      refuseRealPostLandingAdapterInTest()
      return adapter.cleanup(project, branch, prNumber, database)
    },
  }
}

const cliChildAdapter = guardRealPostLandingChildAdapter({
  project: projectByName,
  verify: verifyMainCheckout,
  promote: promoteWorkflowTree,
  release: releaseRequiredRungsAfterMainMove,
  cleanup: (projectName, branch, _prNumber, database) =>
    shipCleanup(branch, { project: projectName, confirmedLanded: true, database }),
})

function workflowPromotionResultForChild(input: {
  adapter: PullRequestPostLandingChildAdapter
  checkoutFailure: string | null
  payload: PullRequestPostLandingPayload
  project: Project
}): WorkflowPromotionResult {
  if (input.checkoutFailure && input.payload.promoteWorkflowDrafts) {
    return { ok: false, stage: 'branch-check', detail: input.checkoutFailure }
  }
  if (!input.payload.promoteWorkflowDrafts) return { ok: true, output: '' }
  try {
    return input.adapter.promote(
      input.project,
      `merged PR #${input.payload.prNumber} (${input.payload.mergeCommit})`,
      input.payload.workflowImportSince,
    )
  } catch (cause) {
    if (cause instanceof BoundExceededError) throw cause
    return {
      ok: false,
      stage: 'promote',
      detail: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

export async function runPullRequestPostLanding(
  payload: PullRequestPostLandingPayload,
  database: Database,
  adapter: PullRequestPostLandingChildAdapter = cliChildAdapter,
): Promise<PullRequestMergeOutcome> {
  const project = adapter.project(payload.project, database)
  if (!project) throw new Error(`post-landing project ${payload.project} is not registered`)
  let checkoutFailure: string | null = null
  try {
    adapter.verify(project, payload.mergeCommit)
  } catch (cause) {
    checkoutFailure = cause instanceof Error ? cause.message : String(cause)
  }
  let promotion = promotionOutput({
    result: workflowPromotionResultForChild({ adapter, checkoutFailure, payload, project }),
    project,
    prNumber: payload.prNumber,
    mergeCommit: payload.mergeCommit,
    since: payload.workflowImportSince,
  })
  const rungPlans =
    payload.rungPlans ??
    legacyRungPlans(
      project.settings.release?.rungs ?? [],
      payload.requiredRungs,
      project.settings.trunk ?? '',
    )
  const requiredRelease = await requiredReleaseForChild({
    adapter,
    checkoutFailure,
    payload,
    plans: rungPlans,
    project,
  })
  if (checkoutFailure && !payload.promoteWorkflowDrafts && requiredRelease.satisfied) {
    promotion = {
      output: `${checkoutFailure}; ${postLandingRecovery(payload.target, payload.depth ?? undefined)}`,
      error: checkoutFailure,
    }
  }
  return mergedOutput({
    adapter: { cleanup: adapter.cleanup },
    database,
    project: project.name,
    branch: payload.headBranch,
    prNumber: payload.prNumber,
    mergeCommit: payload.mergeCommit,
    promotion,
    requiredRelease,
    target: payload.target,
    depth: payload.depth ?? undefined,
    recordingError: payload.recordingError ?? undefined,
    requeueOutput: payload.requeueOutput ?? undefined,
  })
}
