// concern: pull-request-admission
/** Resolves the caller's exact change, applies triage policy, and records admission evidence. */
import type { Database } from 'bun:sqlite'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { BoundExceededError, budgetForArgv, CALL_BUDGETS } from '../../../shared/call-budgets.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { refusal, renderRefusal, renderRefusalLine } from '../../../shared/refusal.ts'
import {
  type GitHubTokenEnvironment,
  githubTokenEnvironmentForRepository,
} from '../config/github-token.ts'
import { db, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { type Project, projectAt, registeredCheckoutRoots } from '../project/projects.ts'
import { enqueueLandingTriageSnapshot } from '../record/landing-outbox.ts'
import type { LandingOverrideFacts } from '../refusal-override/refusal-override.ts'
import { overrideRequestType, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import type { ApplicableReview, ReviewFunnelPlan } from '../review/review-applicability.ts'
import { type ChangeGroup, measureChangeGroup, serializePathSet } from '../review/review-group.ts'
import { gatherPostFixReviewFacts, postFixReviewDecision } from '../review/review-post-fix.ts'
import { reviewReadRemedy } from '../review/review-read-remedy.ts'
import type { ReviewRoundBudgetDecision } from '../review/review-round-budget.ts'
import {
  emptyReviewCondition,
  reviewRemoteTrunkRefExists,
  reviewTrunkRef,
} from '../review/review-target.ts'
import {
  type ExactChangeReplayContext,
  exactChangeReplayContext,
} from '../review/same-change-git.ts'
import type { ReviewFunnelVerdict } from '../review-funnel/decide-review-funnel.ts'
import {
  gatherAdmissionEvidenceDecision,
  landingOverridesWithReplay,
} from '../review-funnel/gather-funnel-facts.ts'
import {
  ceilingTriageFacts,
  type MissingLens,
  type TriageDecision,
} from '../review-funnel/review-funnel-admission-evidence.ts'
import {
  type ReviewFunnelDecisionSurface,
  recordReviewFunnelDecision,
} from '../review-funnel/review-funnel-decision-log.ts'
import {
  declareLensesRemedy,
  EMPTY_DECLARATION_CONDITION,
} from '../review-funnel/review-funnel-owed-proof.ts'
import { budgetedRoundApplicabilityForChange } from '../review-funnel/review-funnel-plan-service.ts'
import {
  activeReviewFunnelPolicy,
  type VersionedReviewFunnelPolicy,
} from '../review-funnel/review-funnel-policy.ts'
import { reviewFunnelVerdictForChangeWithPolicy } from '../review-funnel/review-funnel-verdict-service.ts'
import { canonMirrorPublicationBranch } from '../run/synthetic-lifecycle-job.ts'
import {
  type AdmissionDecision,
  type AdmissionOverride,
  decideAdmission,
} from './admission-decision.ts'
import { decideCreateOutcome, type PullRequestCreateResult } from './create-outcome-decision.ts'
import {
  decideMergeability,
  type MergeabilityDecision,
  type MergeabilityFacts,
} from './mergeability-decision.ts'
import { decideTriageOverride, type TriageOverrideAttribution } from './override-decision.ts'
import {
  type PullRequestReleaseDecision,
  pullRequestReleaseDecisionAtHead,
} from './pr-release-admission.ts'
import { pullRequestReleaseNotice } from './pr-release-notice.ts'
import { pullRequestStoreMigrationNotice } from './pr-store-migration-notice.ts'
import { decidePrePush, destinationBranch } from './pre-push-decision.ts'
import { assertPullRequestTaskCursorAdmission } from './task-cursor-admission.ts'
import { refuseWorkerSessionPass } from './worker-session-guard.ts'

type Git = (cwd: string, args: string[]) => string

export type PullRequestChange = {
  project: Project
  branch: string
  tip: string
  tree: string
  base: string
  group: ChangeGroup
  tier: 0 | 1 | 2 | 3
  applicability: ApplicableReview
  reviewPlan?: ReviewFunnelPlan
}

const command = (cwd: string, argv: string[], label: string): string => {
  const process = startBoundedSync(argv, {
    budget: budgetForArgv(argv),
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (process.exitCode !== 0) {
    throw new Error(`${label} failed: ${process.stderr.trim() || `exit ${process.exitCode}`}`)
  }
  return process.stdout.trim()
}

const git: Git = (cwd, args) => command(cwd, ['git', ...args], `git ${args.join(' ')}`)

export function resolvePullRequestChange(
  cwd: string,
  sha = 'HEAD',
  database: Database = db(),
  runGit: Git = git,
  branchOverride?: string,
): PullRequestChange {
  const project = projectAt(cwd, database)
  if (!project)
    throw new Error(
      `cannot resolve a project for ${cwd}; run ${PLATFORM_SLUG} pr from a registered checkout`,
    )
  const branch = branchOverride ?? runGit(cwd, ['branch', '--show-current'])
  if (!branch)
    throw new Error(`${PLATFORM_SLUG} pr requires a checked-out branch, not detached HEAD`)
  return resolvePullRequestChangeForProject(cwd, project, branch, sha, database, runGit)
}

/** Resolve admission facts when the caller already owns the project and branch identity. */
function resolvePullRequestChangeForProject(
  cwd: string,
  project: Project,
  branch: string,
  sha = 'HEAD',
  database: Database = db(),
  runGit: Git = git,
): PullRequestChange {
  const tip = runGit(cwd, ['rev-parse', '--verify', `${sha}^{commit}`])
  const tree = runGit(cwd, ['rev-parse', '--verify', `${tip}^{tree}`])
  const measured = measureChangeGroup(cwd, project, branch, tip)
  if (!measured) throw new Error(`could not measure the change group for ${branch} at ${tip}`)
  const trunk = project.settings.trunk!.trim()
  const remoteTrackingRefExists = reviewRemoteTrunkRefExists(
    trunk,
    (args) =>
      startBoundedSync(['git', ...args], {
        budget: 'git-plumbing',
        cwd,
        env: targetGitEnvironment(cwd),
      }).exitCode === 0,
  )
  const postFix = postFixReviewDecision({
    facts: gatherPostFixReviewFacts({
      database,
      repo: cwd,
      to: tip,
      trunkRef: reviewTrunkRef(remoteTrackingRefExists, trunk),
      project: project.name,
      branch,
    }),
    tier: measured.tier.tier,
    review: project.settings.review,
  })
  const { reviewPlan } = budgetedRoundApplicabilityForChange({
    database,
    group: measured.group,
    relevant: measured.applicability,
    postFix,
    review: project.settings.review,
    tier: measured.tier.tier,
  })
  return {
    project,
    branch,
    tip,
    tree,
    base: measured.base,
    group: measured.group,
    tier: measured.tier.tier,
    applicability: measured.applicability,
    reviewPlan,
  }
}

function replayContext(change: PullRequestChange): ExactChangeReplayContext {
  return exactChangeReplayContext(change.project.path, {
    project: change.project.name,
    trunk: change.project.settings.trunk,
    base: change.base,
    tip: change.tip,
    tree: change.tree,
  })
}

function triageDecision(
  change: PullRequestChange,
  database: Database,
  replay: ExactChangeReplayContext,
): TriageDecision {
  return gatherAdmissionEvidenceDecision(change, database, replay)
}

function overridesForChange(
  change: PullRequestChange,
  database: Database,
  replay: ExactChangeReplayContext,
): AdmissionOverride[] {
  return landingOverridesWithReplay(
    database,
    {
      project: change.project.name,
      branch: change.branch,
      patchId: change.group.patchId,
      zeroContextPatchId: change.group.zeroContextPatchId,
      pathSet: serializePathSet(change.group.pathSet),
    },
    replay,
  )
}

export type AdmissionWithTriage = AdmissionDecision & {
  triage: TriageDecision
}

export type EvaluatedAdmission = AdmissionWithTriage & {
  kind: 'measured'
  verdict: ReviewFunnelVerdict
}

export type EmptyAdmission = { kind: 'empty'; condition: string }
export type PullRequestAdmission = EmptyAdmission | EvaluatedAdmission

function funnelChange(change: PullRequestChange, database: Database) {
  return {
    database,
    cwd: change.project.path,
    base: change.base,
    head: change.tip,
    branch: change.branch,
    project: change.project,
    resolved: change,
  }
}

function funnelVerdict(
  change: PullRequestChange,
  database: Database,
  policy: VersionedReviewFunnelPolicy,
) {
  return reviewFunnelVerdictForChangeWithPolicy(funnelChange(change, database), policy)
}

function emptyAdmission(
  change: PullRequestChange,
  result: Extract<ReturnType<typeof funnelVerdict>, { kind: 'empty' }>,
): EmptyAdmission {
  return {
    kind: 'empty',
    condition: emptyReviewCondition(
      result.commit,
      result.base,
      change.branch,
      change.project.settings.trunk!.trim(),
    )!,
  }
}

export function funnelRefusal(condition: string, verdict: ReviewFunnelVerdict): string {
  return renderRefusal(
    refusal('pull-request.review-funnel-gap', condition, { kind: 'edit', text: verdict.remedy }),
  )
}

/** Evaluates admission for create, merge and pre-push without the triage pass; `admitChange` is the sequence that carries the pass. */
function admissionDecisionWithPolicy(
  change: PullRequestChange,
  database: Database,
  policy: VersionedReviewFunnelPolicy,
  surface: Extract<ReviewFunnelDecisionSurface, 'admission' | 'pre-push'> = 'admission',
): PullRequestAdmission {
  const funnel = funnelVerdict(change, database, policy)
  if (funnel.kind === 'empty') return emptyAdmission(change, funnel)
  const replay = replayContext(change)
  const triage = triageDecision(change, database, replay)
  const { facts, verdict } = funnel
  const decision = decideAdmission(verdict, overridesForChange(change, database, replay))
  recordReviewFunnelDecision({
    database,
    surface,
    outcome: decision.complete ? 'admit' : 'refuse',
    facts,
    verdict,
  })
  return { kind: 'measured', ...decision, verdict, triage }
}

/** `admissionDecisionWithPolicy` under the active review funnel policy, without the triage pass. */
export async function admissionDecision(
  change: PullRequestChange,
  database: Database,
  surface: Extract<ReviewFunnelDecisionSurface, 'admission' | 'pre-push'> = 'admission',
): Promise<PullRequestAdmission> {
  return admissionDecisionWithPolicy(change, database, await activeReviewFunnelPolicy(), surface)
}

/** Read review admission for a workflow stage through the admission module's single policy path. */
export async function workflowStageAdmission(
  change: PullRequestChange,
  database: Database,
): Promise<PullRequestAdmission> {
  return admissionDecision(change, database)
}

export function emptyCreateRefusal(change: PullRequestChange, admission: EmptyAdmission): string {
  return renderRefusalLine(
    refusal(
      'pull-request.create-head-empty',
      `refusing pull request for ${change.branch} at ${change.tip}: ${admission.condition}`,
      {
        kind: 'edit',
        text: `commit the change to ${change.branch}, then ${PLATFORM_SLUG} pr create`,
      },
    ),
  )
}

/** The line refusing one applicable lens, naming the path a fix used to bring it into scope. */
function missingLensLine(change: PullRequestChange, missing: MissingLens): string {
  if (missing.reason) {
    return `${missing.lens} owed: ${missing.reason}; cleared by: ${PLATFORM_SLUG} run start review-lens --review ${change.branch} --key <task-key> --lens ${missing.lens} "Review ${change.branch} with ${missing.lens}."`
  }
  const condition = missing.recordedOnBranch
    ? 'has no recorded result for this change'
    : 'has no recorded result on this branch'
  const [firstPath, ...otherPaths] = missing.newlyTouchedPaths
  const scope = firstPath
    ? `, brought into scope by ${firstPath}${otherPaths.length ? ` (+${otherPaths.length} more paths)` : ''}`
    : ''
  return `applicable lens ${missing.lens} ${condition}${scope}; cleared by: ${PLATFORM_SLUG} run start review-lens --review ${change.branch} --key <task-key> --lens ${missing.lens} "Review ${change.branch} with ${missing.lens}."`
}

/** The line naming the lenses an earlier change group already completed, or null when none did. */
function alreadyCompleteLensesLine(
  decision: Exclude<TriageDecision, { complete: true }>,
): string | null {
  if (!decision.missingLenses.length || !decision.lensesAlreadyComplete.length) return null
  return `lenses that completed on an earlier change group and do not need to run again: ${decision.lensesAlreadyComplete.join(', ')}`
}

export function triageRefusal(
  change: PullRequestChange,
  decision: Exclude<TriageDecision, { complete: true }>,
): string {
  const lines = [
    `refusing pull request for ${change.branch} at ${change.tip}: review triage is incomplete`,
  ]
  if (decision.missingReview) {
    lines.push(
      `missing review for patch ${change.group.patchId}; cleared by: run and record the tier ${change.tier} review for ${change.branch}`,
    )
  }
  if (decision.unfinishedReviewNumbers.length) {
    lines.push(
      `unfinished review${decision.unfinishedReviewNumbers.length === 1 ? '' : 's'} ${decision.unfinishedReviewNumbers.join(', ')}; cleared by: ${decision.unfinishedReviewNumbers.map((number) => `${PLATFORM_SLUG} review complete ${number}`).join('; ')}`,
    )
  }
  if (decision.undisposedFindings.length) {
    lines.push(
      `findings without a disposition: ${decision.undisposedFindings.map((finding) => `${finding.reviewNumber}/${finding.ordinal}`).join(', ')}; cleared by: ${decision.undisposedFindings.map((finding) => `${PLATFORM_SLUG} review triage ${finding.reviewNumber} ${finding.ordinal} <disposition>`).join('; ')}`,
    )
  }
  if (decision.emptyReviewUnproven) {
    lines.push(`${EMPTY_DECLARATION_CONDITION}; ${declareLensesRemedy(change.project.name)}`)
  }
  lines.push(...decision.missingLenses.map((missing) => missingLensLine(change, missing)))
  const alreadyComplete = alreadyCompleteLensesLine(decision)
  if (alreadyComplete) lines.push(alreadyComplete)
  if (decision.missingSecondOpinion) {
    const { lens, firstRunId } = decision.missingSecondOpinion
    lines.push(
      `missing second opinion for ${lens} on a different model; cleared by: ${PLATFORM_SLUG} run start review-lens --review ${change.branch} --key <task-key> --lens ${lens} --distinct-from ${firstRunId ?? '<first run>'} "Review ${change.branch} with ${lens}."`,
    )
  }
  if (decision.architectReadRequired) {
    const credit = decision.earlierReviewNumber
      ? `review ${decision.earlierReviewNumber} can be credited only after an architect reads this exact patch`
      : `tier ${change.tier} requires an architect read of this exact patch`
    lines.push(
      `architect-read path failed: ${credit}; cleared by: ${reviewReadRemedy({ sha: change.tip })}`,
    )
  } else if (decision.finalTierRaised) {
    lines.push(
      `architect-read path failed: final tip tier ${change.tier} exceeds credited review ${decision.earlierReviewNumber} tier ${decision.earlierReviewTier}; cleared by: run and record a complete tier ${change.tier} review for ${change.branch}`,
    )
  } else if (decision.noCompleteReviewRound) {
    lines.push(
      `architect-read path failed: no earlier complete review round exists on ${change.branch}; cleared by: run and record the tier ${change.tier} review for ${change.branch}`,
    )
  }
  return renderRefusal(
    refusal(
      'pull-request.triage-incomplete',
      lines.join('\n'),
      overrideRemedy(TRIAGE_INCOMPLETE_CODE),
    ),
  )
}

const TRIAGE_INCOMPLETE_CODE = 'pull-request.triage-incomplete'

/** The landing facts a triage override records so admission can credit it for exactly this change. */
function landingOverrideFacts(
  change: PullRequestChange,
  attribution: TriageOverrideAttribution,
  missingLenses: readonly string[],
): LandingOverrideFacts {
  return {
    project: change.project.name,
    projectRecordId: change.project.recordId,
    branch: change.branch,
    tip: change.tip,
    tree: change.tree,
    patchId: change.group.patchId,
    zeroContextPatchId: change.group.zeroContextPatchId ?? null,
    pathSet: serializePathSet(change.group.pathSet),
    attribution,
    missingLenses,
  }
}

/**
 * Passes the triage refusal for this change when the command's override entry names it. The pure
 * decision runs first with the entry's request type, so a bypass that is not valid (before the
 * ceiling, or gaps that are not waivable) refuses and spends nothing.
 */
export function passTriageRefusalForChange(
  change: PullRequestChange,
  input: {
    reviewBudget: Pick<ReviewRoundBudgetDecision, 'atCeiling' | 'roundsUsed' | 'ceiling'>
    triage: TriageDecision
  },
  database: Database,
): boolean {
  const requestedType = overrideRequestType(TRIAGE_INCOMPLETE_CODE)
  if (requestedType === null) return false
  refuseWorkerSessionPass()
  const decision = decideTriageOverride({
    requestedType,
    commandName: PLATFORM_SLUG,
    reviewBudget: input.reviewBudget,
    triage: ceilingTriageFacts(input.triage),
  })
  if (decision.kind === 'refuse') throw new Error(decision.reason)
  if (decision.kind === 'none') return false
  return passRefusal(
    TRIAGE_INCOMPLETE_CODE,
    { kind: 'pull-request', id: `${change.branch}@${change.tip}` },
    database,
    landingOverrideFacts(change, decision.attribution, decision.missingLenses),
  )
}

/**
 * The admission sequence a pull request passes through: the triage decision, the funnel verdict,
 * the triage pass the command carries, then the admission decision. `pr create` and `pr merge` both
 * call it, so an override that passes triage at create passes it at merge for the tip current then.
 * Runs inside the caller's write transaction because a pass records and spends a row.
 */
export function admitChange(
  change: PullRequestChange,
  database: Database,
  policy: VersionedReviewFunnelPolicy,
): PullRequestAdmission {
  const triage = triageDecision(change, database, replayContext(change))
  const beforeOverride = funnelVerdict(change, database, policy)
  if (beforeOverride.kind === 'empty') return emptyAdmission(change, beforeOverride)
  passTriageRefusalForChange(
    change,
    { reviewBudget: beforeOverride.verdict.budget, triage },
    database,
  )
  return admissionDecisionWithPolicy(change, database, policy)
}

/** `admitChange` under the active review funnel policy, in its own write transaction. */
export async function admitChangeAtActivePolicy(
  change: PullRequestChange,
  database: Database,
): Promise<PullRequestAdmission> {
  const policy = await activeReviewFunnelPolicy()
  return writeTransaction(() => admitChange(change, database, policy), database)
}

export function recordTriageIntent(
  change: PullRequestChange,
  decision: TriageDecision,
  overrideId: string | null,
  database: Database,
): string {
  const row = database
    .query(
      `INSERT INTO landing_triage_snapshot
         (record_id,project,project_record_id,branch,tip,tree,pr_number,review_record_ids,patch_id,zero_context_patch_id,tier,
          lens_rounds,finding_count,admission_path,read_record_id,override_record_id,session_id,at)
       VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project,branch,tip) DO UPDATE SET
         tree=excluded.tree,pr_number=NULL,review_record_ids=excluded.review_record_ids,patch_id=excluded.patch_id,
         zero_context_patch_id=excluded.zero_context_patch_id,
         tier=excluded.tier,lens_rounds=excluded.lens_rounds,
         finding_count=excluded.finding_count,admission_path=excluded.admission_path,
         read_record_id=excluded.read_record_id,override_record_id=excluded.override_record_id,
         session_id=excluded.session_id,at=excluded.at
       RETURNING record_id`,
    )
    .get(
      newRecordId(),
      change.project.name,
      change.project.recordId,
      change.branch,
      change.tip,
      change.tree,
      JSON.stringify(decision.snapshot.reviewRecordIds),
      decision.snapshot.patchId,
      change.group.zeroContextPatchId ?? null,
      decision.snapshot.tier,
      decision.snapshot.lensRounds,
      decision.snapshot.findingCount,
      decision.snapshot.admissionPath,
      decision.snapshot.readRecordId,
      overrideId,
      sessionId(),
      nowIso(),
    ) as { record_id: string }
  return row.record_id
}

export function finalizeTriageIntent(
  project: string,
  branch: string,
  prNumber: number,
  database: Database = writableDb(),
): string | null {
  return writeTransaction(
    () => finalizeTriageIntentWrite(project, branch, prNumber, database),
    database,
  )
}

function finalizeTriageIntentWrite(
  project: string,
  branch: string,
  prNumber: number,
  database: Database,
): string | null {
  const row = database
    .query<{ record_id: string }, [string, string]>(
      `SELECT record_id FROM landing_triage_snapshot
        WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
          AND branch=? AND pr_number IS NULL ORDER BY at DESC,record_id DESC LIMIT 1`,
    )
    .get(project, branch)
  if (!row) return null
  database
    .query('UPDATE landing_triage_snapshot SET pr_number=? WHERE record_id=?')
    .run(prNumber, row.record_id)
  enqueueLandingTriageSnapshot(database, row.record_id)
  return row.record_id
}

export function recordMergeAdmission(
  change: PullRequestChange,
  decision: AdmissionWithTriage,
  prNumber: number,
  database: Database,
): string | null {
  return writeTransaction(() => {
    const existing = database
      .query<{ record_id: string }, [string, string, string]>(
        `SELECT record_id FROM landing_triage_snapshot
          WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
            AND branch=? AND tip=? LIMIT 1`,
      )
      .get(change.project.name, change.branch, change.tip)
    if (existing) return null
    recordTriageIntent(change, decision.triage, decision.overrideId, database)
    return finalizeTriageIntentWrite(change.project.name, change.branch, prNumber, database)
  }, database)
}

type BranchPullRequest = {
  number: number
  url: string
  mergeStateStatus: string
  mergeability: MergeabilityDecision
}

type BranchPullRequestRead = Omit<BranchPullRequest, 'mergeability'>

const PULL_REQUEST_MERGEABILITY_POLL_MS = 1_000

function readPullRequestForBranch(
  cwd: string,
  branch: string,
  githubEnvironment: GitHubTokenEnvironment,
): BranchPullRequestRead | null {
  const process = startBoundedSync(
    ['gh', 'pr', 'view', branch, '--json', 'number,url,mergeStateStatus'],
    { budget: 'gh', cwd, env: { ...targetGitEnvironment(cwd), ...githubEnvironment } },
  )
  if (process.exitCode !== 0) return null
  try {
    const value = JSON.parse(process.stdout) as Record<string, unknown>
    return Number.isSafeInteger(value.number) &&
      typeof value.url === 'string' &&
      typeof value.mergeStateStatus === 'string'
      ? {
          number: Number(value.number),
          url: value.url,
          mergeStateStatus: value.mergeStateStatus,
        }
      : null
  } catch {
    return null
  }
}

function pullRequestForBranch(
  cwd: string,
  branch: string,
  landingBranch: string,
  githubEnvironment: GitHubTokenEnvironment,
): BranchPullRequest | null {
  const deadline = Date.now() + CALL_BUDGETS.gh.deadlineMs
  let lastRead: BranchPullRequestRead | null = null
  while (true) {
    let read: BranchPullRequestRead | null
    try {
      read = readPullRequestForBranch(cwd, branch, githubEnvironment)
    } catch (error) {
      return failedPullRequestRead(lastRead, landingBranch, error)
    }
    if (!read) return lastRead ? pullRequestAtBound(lastRead, landingBranch) : null
    lastRead = read
    const now = Date.now()
    const facts: MergeabilityFacts = {
      ...read,
      landingBranch,
      boundReached: now >= deadline,
    }
    const decision = decideMergeability(facts)
    if (decision.kind !== 'poll') {
      return { ...read, mergeability: decision }
    }
    Bun.sleepSync(Math.min(PULL_REQUEST_MERGEABILITY_POLL_MS, deadline - now))
  }
}

function failedPullRequestRead(
  lastRead: BranchPullRequestRead | null,
  landingBranch: string,
  error: unknown,
): BranchPullRequest | null {
  if (lastRead) return pullRequestAtBound(lastRead, landingBranch)
  if (error instanceof BoundExceededError) throw error
  return null
}

function pullRequestAtBound(
  pullRequest: BranchPullRequestRead,
  landingBranch: string,
): BranchPullRequest {
  const facts: MergeabilityFacts = {
    ...pullRequest,
    landingBranch,
    boundReached: true,
  }
  return { ...pullRequest, mergeability: decideMergeability(facts) }
}

function pendingIntent(database: Database, project: string, branch: string): boolean {
  return Boolean(
    database
      .query(
        'SELECT 1 FROM landing_triage_snapshot WHERE project_record_id=(SELECT record_id FROM project WHERE name=?) AND branch=? AND pr_number IS NULL LIMIT 1',
      )
      .get(project, branch),
  )
}

type CreatePullRequestOptions = {
  body?: string
}

export function pullRequestCreationOutput(input: {
  output: string
  releaseDecision: PullRequestReleaseDecision
  target: string | null
}): string {
  const releaseNotice = pullRequestReleaseNotice({
    decision: input.releaseDecision,
    target: input.target,
  })
  const storeMigrationNotice = pullRequestStoreMigrationNotice(
    input.releaseDecision.changedPaths ?? [],
  )
  return [input.output, releaseNotice, storeMigrationNotice].filter(Boolean).join('\n')
}

function createPullRequestAdmittedChange(
  args: string[],
  cwd: string,
  change: PullRequestChange,
  policy: VersionedReviewFunnelPolicy,
  githubEnvironment: GitHubTokenEnvironment = {},
  pushedHead?: string,
): { output: string; overrideId: string | null } {
  const trunk = change.project.settings.trunk!.trim()
  const existing = pullRequestForBranch(cwd, change.branch, trunk, githubEnvironment)
  if (existing) finalizeTriageIntent(change.project.name, change.branch, existing.number)
  const database = writableDb()
  const checked = writeTransaction(() => {
    const checkedAdmission = admitChange(change, database, policy)
    if (checkedAdmission.kind === 'empty') {
      throw new Error(emptyCreateRefusal(change, checkedAdmission))
    }
    if (!checkedAdmission.complete) {
      throw new Error(
        checkedAdmission.triage.complete
          ? funnelRefusal(
              `refusing pull request for ${change.branch} at ${change.tip}: review funnel requires ${checkedAdmission.verdict.next.action}`,
              checkedAdmission.verdict,
            )
          : triageRefusal(change, checkedAdmission.triage),
      )
    }
    recordTriageIntent(change, checkedAdmission.triage, checkedAdmission.overrideId, database)
    return checkedAdmission
  }, database)

  let releaseDecision: ReturnType<typeof pullRequestReleaseDecisionAtHead>
  try {
    releaseDecision = pullRequestReleaseDecisionAtHead(change.project, cwd, {
      headCommit: change.tip,
      baseBranch: trunk,
    })
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)
    releaseDecision = { decided: false, required: [], rungs: [], error, changedPaths: null }
  }

  const createResult = existing
    ? null
    : openPullRequestAtForge(args, cwd, trunk, change.branch, githubEnvironment, pushedHead)
  let created: BranchPullRequest | null = null
  if (createResult?.failure === null) {
    try {
      created = pullRequestForBranch(cwd, change.branch, trunk, githubEnvironment)
    } catch {
      created = null
    }
  }
  const outcome = decideCreateOutcome({
    existing,
    createResult,
    created,
    branch: change.branch,
    platformSlug: PLATFORM_SLUG,
  })
  if (outcome.refusal) throw new Error(renderRefusal(outcome.refusal))
  if (outcome.finalizePullRequestNumber !== null) {
    finalizeTriageIntent(change.project.name, change.branch, outcome.finalizePullRequestNumber)
  }
  const output = pullRequestCreationOutput({
    output: outcome.output,
    releaseDecision,
    target: outcome.finalizePullRequestNumber?.toString() ?? null,
  })
  return {
    output,
    overrideId: checked.overrideId,
  }
}

function openPullRequestAtForge(
  args: string[],
  cwd: string,
  trunk: string,
  branch: string,
  githubEnvironment: GitHubTokenEnvironment,
  pushedHead?: string,
): PullRequestCreateResult {
  if (!pushedHead) pushPullRequestBranch(cwd, branch, githubEnvironment)
  const headArgs = pushedHead ? ['--head', pushedHead] : []
  try {
    const process = startBoundedSync(
      ['gh', 'pr', 'create', ...args, '--base', trunk, ...headArgs],
      {
        budget: 'gh',
        cwd,
        env: { ...targetGitEnvironment(cwd), ...githubEnvironment },
      },
    )
    return {
      stdout: process.stdout.trim(),
      failure: process.exitCode === 0 ? null : process.stderr.trim() || `exit ${process.exitCode}`,
    }
  } catch (cause) {
    return { stdout: '', failure: String((cause as Error)?.message ?? cause) }
  }
}

function pushPullRequestBranch(
  cwd: string,
  branch: string,
  githubEnvironment: GitHubTokenEnvironment,
): void {
  const process = startBoundedSync(['git', 'push', '--set-upstream', 'origin', branch], {
    budget: 'git-network',
    cwd,
    env: { ...targetGitEnvironment(cwd), ...githubEnvironment },
  })
  if (process.exitCode === 0) return
  const detail = process.stderr.trim() || `exit ${process.exitCode}`
  throw new Error(
    renderRefusal(
      refusal(
        'pull-request.branch-push-failed',
        `pull request branch ${branch} could not be pushed: ${detail}`,
        {
          kind: 'edit',
          text: `push the branch with git push -u origin ${branch}, then rerun ${PLATFORM_SLUG} pr create`,
        },
      ),
    ),
  )
}

export function createPullRequestAdmittedWithPolicy(
  args: string[],
  cwd: string,
  policy: VersionedReviewFunnelPolicy,
  githubEnvironment: GitHubTokenEnvironment,
  branch: string,
): { output: string; overrideId: string | null } {
  return createPullRequestAdmittedChange(
    args,
    cwd,
    resolvePullRequestChange(cwd, 'HEAD', db(), git, branch),
    policy,
    githubEnvironment,
    branch,
  )
}

export async function createPullRequest(
  args: string[],
  options: CreatePullRequestOptions,
  cwd = process.cwd(),
): Promise<{ output: string; overrideId: string | null }> {
  const change = resolvePullRequestChange(cwd)
  const database = db()
  const classGuardNotice = await assertPullRequestTaskCursorAdmission({
    command: 'pr create',
    project: change.project,
    branch: change.branch,
    body: options.body,
    cwd,
    database,
    checkoutRoots: registeredCheckoutRoots(database),
    tip: change.tip,
  })
  const githubEnvironment = await githubTokenEnvironmentForRepository(cwd, change.project)
  const created = createPullRequestAdmittedChange(
    args,
    cwd,
    change,
    await activeReviewFunnelPolicy(),
    githubEnvironment,
  )
  return {
    ...created,
    output: [created.output, classGuardNotice].filter(Boolean).join('\n'),
  }
}

function recordedRunBranches(database: Database, project: Project): string[] {
  const rows = database
    .query<
      {
        branch: string | null
        minted_branch: string | null
        job: string
        launch_key: string | null
      },
      [string]
    >(
      `SELECT branch,minted_branch,job,launch_key FROM run
        WHERE project_record_id=?`,
    )
    .all(project.recordId)
  return [
    ...new Set(
      rows
        .flatMap((row) => [
          row.branch,
          row.minted_branch,
          canonMirrorPublicationBranch(row.job, row.launch_key),
        ])
        .filter(Boolean),
    ),
  ] as string[]
}

export type PushedTipCheck = {
  known: boolean
  complete: boolean
  infrastructureError: string | null
  refusal: string | null
  pendingIntent: boolean
  overrideId: string | null
}

export function emptyPrePushRefusal(
  change: PullRequestChange,
  admission: EmptyAdmission,
): PushedTipCheck {
  return {
    known: true,
    complete: false,
    infrastructureError: null,
    refusal: renderRefusalLine(
      refusal(
        'pull-request.push-head-empty',
        `refusing push of ${change.branch} at ${change.tip}: ${admission.condition}`,
        {
          kind: 'edit',
          text: `commit the change to ${change.branch} before pushing it`,
        },
      ),
    ),
    pendingIntent: false,
    overrideId: null,
  }
}

export async function checkPushedTip(
  cwd: string,
  sha: string,
  remoteRef: string,
): Promise<PushedTipCheck> {
  try {
    const database = db()
    const project = projectAt(cwd, database)
    if (!project) throw new Error(`project for ${cwd} is not registered`)
    const recordedBranches = recordedRunBranches(database, project)
    const branch = destinationBranch(remoteRef)
    const classification = decidePrePush({
      remoteRef,
      recordedBranches,
      triageComplete: null,
    })
    if (!classification.check || branch === null) {
      return {
        known: false,
        complete: true,
        infrastructureError: null,
        refusal: null,
        pendingIntent: false,
        overrideId: null,
      }
    }
    const tip = git(cwd, ['rev-parse', '--verify', `${sha}^{commit}`])
    const change = resolvePullRequestChange(cwd, tip, database, git, branch)
    const checked = await admissionDecision(change, database, 'pre-push')
    if (checked.kind === 'empty') return emptyPrePushRefusal(change, checked)
    const decision = checked
    const policy = decidePrePush({
      remoteRef,
      recordedBranches,
      triageComplete: decision.complete,
    })
    return {
      known: true,
      complete: policy.admit,
      infrastructureError: null,
      refusal: !policy.admit
        ? checked.triage.complete
          ? funnelRefusal(`review funnel requires ${checked.verdict.next.action}`, checked.verdict)
          : triageRefusal(change, checked.triage)
        : null,
      pendingIntent: pendingIntent(database, project.name, branch),
      overrideId: decision.overrideId,
    }
  } catch (cause) {
    if (cause instanceof BoundExceededError) throw cause
    return {
      known: true,
      complete: true,
      infrastructureError: String((cause as Error)?.message ?? cause),
      refusal: null,
      pendingIntent: false,
      overrideId: null,
    }
  }
}
