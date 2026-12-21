// concern: review-funnel-decision
/** Pure decision for everything one measured change owes the review funnel. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Proof, proofPasses } from '../../../shared/proof.ts'
import type { ReviewSettings } from '../project/project-injection.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import {
  applicableReview,
  isDecisionConformanceNotAdmittedReason,
  lensesSelectingPaths,
  selectReviewApplicability,
} from '../review/review-applicability.ts'
import type { TriageReviewRow } from '../review/review-group.ts'
import {
  type LensProvenanceSubjectFacts,
  lensProvenanceSubject,
} from '../review/review-lens-provenance.ts'
import { type PostFixReviewFacts, postFixReviewDecision } from '../review/review-post-fix.ts'
import { reviewReadRemedy } from '../review/review-read-remedy.ts'
import { reviewRoundBudgetDecision } from '../review/review-round-budget.ts'
import {
  applicableRoundLensPlan,
  reviewPlanForBudget,
  roundLensFacts,
} from '../review/review-round-lens-plan.ts'
import { classifyReviewTier, type ReviewTierFile } from '../review/review-tier-classifier.ts'
import {
  REVIEW_LENS_SELECTION_REASON,
  type ReviewLensOwedReason,
  type ReviewLensSelectionReason,
} from '../review/review-vocabulary.ts'
import { ceilingWaivableGaps } from './review-funnel-admission-evidence.ts'
import type { ReviewFunnelLensStatus, ReviewFunnelLiveWriter } from './review-funnel-lens-status.ts'
import {
  declareLensesRemedy,
  type ReviewOwed,
  reviewOwedProof,
} from './review-funnel-owed-proof.ts'
import type { ReviewFunnelPolicy, ReviewFunnelPolicyMode } from './review-funnel-policy.ts'
import type { ReviewFunnelYieldCell } from './review-funnel-yield.ts'

export type {
  ReviewFunnelLensStatus,
  ReviewFunnelLiveWriter,
} from './review-funnel-lens-status.ts'

type ReviewFunnelChangeIdentity = {
  project: string
  taskKey: string | null
  branch: string
  head: string
  patchId: string
  zeroContextPatchId?: string | null
  pathSet: string
  paths: string[]
}

export type ReviewFunnelLensState = {
  lens: string
  runId: string
  state: 'running' | 'untriaged'
}

export type ReviewFunnelRoundFact = {
  reviewRecordId: string
  identity: string | null
  provenance: LensProvenanceSubjectFacts
  landed: boolean
}

export type ReviewFunnelFacts = {
  change: ReviewFunnelChangeIdentity
  liveWriter?: ReviewFunnelLiveWriter | null
  stack: string | null
  yieldCells?: ReviewFunnelYieldCell[]
  files: ReviewTierFile[]
  review: ReviewSettings | undefined
  branchReviews: TriageReviewRow[]
  postFix: PostFixReviewFacts
  rounds: ReviewFunnelRoundFact[]
  currentRoundIdentity: string | null
  lensStates: ReviewFunnelLensState[]
  exactRead: boolean
  readCreditsRound: boolean
  ceilingRuling: boolean
  overriddenLenses: string[]
  triageComplete: boolean
  admissionGap: {
    unfinishedReviewNumbers: number[]
    undisposedFindings: { reviewNumber: number; ordinal: number }[]
    missingLenses: string[]
    architectReadRequired: boolean
    nonLensGaps: string[]
  }
}

type ReviewFunnelNextAction =
  | 'dispatch'
  | 'wait-build'
  | 'wait'
  | 'triage'
  | 'record-read'
  | 'ask-ceiling-ruling'
  | 'declare-lenses'
  | 'admit'

export type ReviewFunnelVerdict = {
  policyVersion: string
  mode: ReviewFunnelPolicyMode
  change: ReviewFunnelChangeIdentity
  liveWriter?: ReviewFunnelLiveWriter
  tier: {
    tier: 0 | 1 | 2 | 3
    risk: 0 | 1 | 2 | 3
    size: 0 | 1 | 2 | 3
    firm: boolean
    lowered: boolean
    reasons: string[]
  }
  budget: { roundsUsed: number; ceiling: number; atCeiling: boolean }
  selection: {
    mode: ReviewFunnelPolicyMode
    lenses: {
      lens: string
      selected: boolean
      reason: Extract<ReviewLensSelectionReason, 'demoted-by-yield' | 'raised-by-yield'>
      explored: boolean
    }[]
  }
  lenses: { lens: string; status: ReviewFunnelLensStatus; reason: ReviewLensSelectionReason }[]
  /** The lenses this change must have reviewed, and the declared source when that set is empty. */
  owed: ReviewOwed
  next: { action: ReviewFunnelNextAction; lenses?: string[] }
  remedy: string
}

function mode(policy: ReviewFunnelPolicy): ReviewFunnelPolicyMode {
  return Object.values(policy.modes).every((value) => value === 'enforce') ? 'enforce' : 'evaluate'
}

const dispatchRemedy = (change: ReviewFunnelChangeIdentity, lenses: readonly string[]): string => {
  const lens = lenses[0]!
  return `${PLATFORM_SLUG} run start review-lens --review ${change.branch} --key ${change.taskKey ?? '<task-key>'} --lens ${lens} "Review ${change.branch} with ${lens}."`
}

const reviewFunnelReasons = new Set<string>(REVIEW_LENS_SELECTION_REASON)

function reasonForLens(input: {
  lens: string
  status: ReviewFunnelLensStatus
  plannedReason: ReviewLensSelectionReason | ReviewLensOwedReason | undefined
  postFix: ReturnType<typeof postFixReviewDecision>
  provenanceMismatch: ReviewLensOwedReason | undefined
}): ReviewLensSelectionReason {
  if (input.status === 'satisfied') return 'satisfied'
  if (input.status === 'credited-by-read') return 'credited-by-read'
  if (input.status === 'waived-at-ceiling') return 'waived-at-ceiling'
  if (input.status === 'overridden') return 'overridden'
  if (input.status === 'not-applicable') return 'not-applicable'
  if (
    input.provenanceMismatch === 'tree-mismatch' ||
    input.provenanceMismatch === 'commit-mismatch'
  )
    return input.provenanceMismatch
  if (input.plannedReason && isDecisionConformanceNotAdmittedReason(input.plannedReason))
    return 'operator-ordered'
  if (
    input.postFix.kind === 're-lens' &&
    Object.hasOwn(input.postFix.reOwedPathsByLens ?? {}, input.lens)
  )
    return 'rebase-changed-file'
  return input.plannedReason && reviewFunnelReasons.has(input.plannedReason)
    ? (input.plannedReason as ReviewLensSelectionReason)
    : 'initial'
}

type YieldSelection = ReviewFunnelVerdict['selection']

function explorationSample(facts: ReviewFunnelFacts, lens: string, share: number): boolean {
  if (share <= 0) return false
  if (share >= 1) return true
  let hash = 2_166_136_261
  for (const byte of new TextEncoder().encode(
    `${facts.change.project}\0${facts.change.patchId}\0${lens}`,
  )) {
    hash ^= byte
    hash = Math.imul(hash, 16_777_619)
  }
  return (hash >>> 0) / 2 ** 32 < share
}

export function yieldSelection(
  facts: ReviewFunnelFacts,
  policy: ReviewFunnelPolicy,
  tier: 0 | 1 | 2 | 3,
): { selection: YieldSelection; effective: ReturnType<typeof applicableReview> } {
  const paths = facts.files.map(({ path }) => path)
  const declared = applicableReview(tier, paths, facts.review)
  if (tier === 0 || !facts.stack)
    return { selection: { mode: policy.modes.selection, lenses: [] }, effective: declared }
  const available = applicableReview(3, paths, facts.review)
  const cells = new Map(
    (facts.yieldCells ?? [])
      .filter((cell) => cell.stack === facts.stack && cell.tier === tier)
      .map((cell) => [cell.lens, cell]),
  )
  const changes: YieldSelection['lenses'] = []
  const selected = new Set(declared.lenses)
  for (const lens of declared.lenses) {
    const cell = cells.get(lens)
    if (
      !cell ||
      policy.selection.pinned.includes(lens) ||
      cell.triaged < policy.selection.minTriaged ||
      cell.accepted > 0 ||
      cell.unique > 0
    )
      continue
    const explored = explorationSample(facts, lens, policy.selection.explorationShare)
    changes.push({ lens, selected: explored, reason: 'demoted-by-yield', explored })
    if (!explored) selected.delete(lens)
  }
  for (const lens of available.lenses) {
    if (selected.has(lens) || declared.lenses.includes(lens)) continue
    const cell = cells.get(lens)
    if (!cell || cell.unique === 0) continue
    selected.add(lens)
    changes.push({ lens, selected: true, reason: 'raised-by-yield', explored: false })
  }
  const { emptyBy: _availableEmptyBy, ...candidate } = selectReviewApplicability(
    {
      ...available,
      secondOpinion: declared.secondOpinion,
      secondOpinionBasis: declared.secondOpinionBasis,
    },
    available.lenses.filter((lens) => selected.has(lens)),
  )
  return {
    selection: { mode: policy.modes.selection, lenses: changes },
    effective:
      policy.modes.selection === 'enforce'
        ? {
            ...candidate,
            ...(candidate.lenses.length === 0 && declared.emptyBy
              ? { emptyBy: declared.emptyBy }
              : {}),
          }
        : declared,
  }
}

function funnelPlan(facts: ReviewFunnelFacts, policy: ReviewFunnelPolicy) {
  const tier = classifyReviewTier({ files: facts.files, risk: facts.review?.risk })
  const postFix = postFixReviewDecision({
    facts: facts.postFix,
    tier: tier.tier,
    review: facts.review,
  })
  const selected = yieldSelection(facts, policy, tier.tier)
  const relevant = selected.effective
  const roundFacts = roundLensFacts(facts.branchReviews, {
    patchId: facts.change.patchId,
    zeroContextPatchId: facts.change.zeroContextPatchId,
    pathSet: facts.change.pathSet,
  })
  const fixPaths =
    postFix.kind === 're-lens' || postFix.kind === 'comparison-failed' ? postFix.fixPaths : []
  const planned = applicableRoundLensPlan({
    relevant,
    facts: roundFacts,
    postFix,
    fixPathsByLens: lensesSelectingPaths(fixPaths, facts.review),
  })
  const recorded = new Set(roundFacts.completedLenses)
  const admitted = new Set(facts.branchReviews.flatMap(({ lensIdentities }) => lensIdentities))
  const unrecordedAdmitted = relevant.lenses.filter(
    (lens) => admitted.has(lens) && !recorded.has(lens),
  )
  const roundLenses = relevant.lenses.filter(
    (lens) => planned.round.lenses.includes(lens) || unrecordedAdmitted.includes(lens),
  )
  const admissionLenses = relevant.lenses.filter(
    (lens) => planned.admissionRequired.lenses.includes(lens) || unrecordedAdmitted.includes(lens),
  )
  const unbudgeted = unrecordedAdmitted.length
    ? {
        ...planned,
        round: {
          ...planned.round,
          lenses: roundLenses,
          lensReasons: {
            ...Object.fromEntries(unrecordedAdmitted.map((lens) => [lens, 'initial' as const])),
            ...planned.round.lensReasons,
          },
        },
        admissionRequired: {
          ...planned.admissionRequired,
          lenses: admissionLenses,
          lensReasons: {
            ...Object.fromEntries(unrecordedAdmitted.map((lens) => [lens, 'initial' as const])),
            ...planned.admissionRequired.lensReasons,
          },
        },
      }
    : planned
  const identities = new Set(
    facts.rounds.flatMap((round) =>
      !round.landed && round.identity && lensProvenanceSubject(round.provenance).admissible
        ? [round.identity]
        : [],
    ),
  )
  const budget = reviewRoundBudgetDecision({
    tier: tier.tier,
    roundsUsed: identities.size,
    currentChangeCounted: Boolean(
      facts.currentRoundIdentity && identities.has(facts.currentRoundIdentity),
    ),
    roundNeeded: unbudgeted.round.lenses.length > 0 || unbudgeted.round.secondOpinion !== undefined,
  })
  const budgeted = reviewPlanForBudget({
    reviewPlan: unbudgeted,
    budget,
    completedLenses: roundFacts.completedLenses,
    satisfiedSecondOpinionLenses: roundFacts.satisfiedSecondOpinionLenses,
  })
  return {
    tier,
    selection: selected.selection,
    postFix,
    relevant,
    roundFacts,
    unbudgeted,
    budget,
    budgeted,
  }
}

type LensSets = {
  overridden: ReadonlySet<string>
  running: ReadonlyMap<string, ReviewFunnelLensState>
  untriaged: ReadonlyMap<string, ReviewFunnelLensState>
  credited: ReadonlySet<string>
  planned: ReadonlySet<string>
  completed: ReadonlySet<string>
  required: ReadonlySet<string>
}

function lensStatus(
  lens: string,
  sets: LensSets,
  readCreditsRound: boolean,
): ReviewFunnelLensStatus {
  if (sets.overridden.has(lens)) return 'overridden'
  if (sets.running.has(lens)) return 'running'
  if (sets.untriaged.has(lens)) return 'untriaged'
  if (sets.credited.has(lens)) return readCreditsRound ? 'credited-by-read' : 'waived-at-ceiling'
  if (sets.planned.has(lens)) return 'owed'
  if (sets.completed.has(lens)) return 'satisfied'
  return sets.required.has(lens) ? 'unproven' : 'not-applicable'
}

function lensVerdicts(facts: ReviewFunnelFacts, plan: ReturnType<typeof funnelPlan>) {
  const enforcedSelection = plan.selection.mode === 'enforce' ? plan.selection.lenses : []
  const sets: LensSets = {
    planned: new Set(plan.unbudgeted.round.lenses),
    completed: new Set(plan.roundFacts.completedLenses),
    required: new Set(plan.unbudgeted.admissionRequired.lenses),
    credited: new Set(plan.budgeted.creditedByArchitectRead.lenses),
    running: new Map(
      facts.lensStates.filter(({ state }) => state === 'running').map((row) => [row.lens, row]),
    ),
    untriaged: new Map(
      facts.lensStates.filter(({ state }) => state === 'untriaged').map((row) => [row.lens, row]),
    ),
    overridden: new Set(facts.overriddenLenses),
  }
  const provenanceMismatch = plan.roundFacts.inadmissibleLenses ?? {}
  const names = new Set([
    ...plan.relevant.lenses,
    ...plan.roundFacts.completedLenses,
    ...facts.lensStates.map(({ lens }) => lens),
    ...facts.overriddenLenses,
    ...enforcedSelection.map(({ lens }) => lens),
  ])
  return {
    sets,
    lenses: [...names].map((lens) => {
      const plannedStatus = lensStatus(lens, sets, facts.readCreditsRound)
      const status = facts.liveWriter && plannedStatus === 'owed' ? 'building' : plannedStatus
      const selectionChange = enforcedSelection.find((change) => change.lens === lens)
      const selectionTookEffect =
        selectionChange?.reason === 'raised-by-yield' || selectionChange?.selected === false
      return {
        lens,
        status,
        reason:
          (status === 'owed' || status === 'not-applicable'
            ? selectionTookEffect
              ? selectionChange?.reason
              : undefined
            : undefined) ??
          reasonForLens({
            lens,
            status,
            plannedReason: plan.unbudgeted.round.lensReasons?.[lens],
            postFix: plan.postFix,
            provenanceMismatch: provenanceMismatch[lens],
          }),
      }
    }),
  }
}

function nextDecision(
  facts: ReviewFunnelFacts,
  plan: ReturnType<typeof funnelPlan>,
  evidence: ReturnType<typeof lensVerdicts>,
): { next: ReviewFunnelVerdict['next']; remedy: string } {
  if (facts.liveWriter) {
    const next = { action: 'wait-build' as const }
    return { next, remedy: remedyForNext(facts, next, facts.liveWriter.runId) }
  }
  const dispatch = evidence.lenses.filter(({ status }) => status === 'owed').map(({ lens }) => lens)
  const waiting = evidence.lenses.find(({ status }) => status === 'running')
  const untriaged = evidence.lenses.find(({ status }) => status === 'untriaged')
  const proof = reviewOwedProof({
    owed: owedReview(plan),
    lenses: evidence.lenses,
    change: facts.change,
  })
  const next = selectNextAction({ facts, plan, dispatch, waiting, untriaged, proof })
  const runId = waiting
    ? evidence.sets.running.get(waiting.lens)?.runId
    : untriaged
      ? evidence.sets.untriaged.get(untriaged.lens)?.runId
      : undefined
  return { next, remedy: remedyForNext(facts, next, runId) }
}

/**
 * The lenses admission requires of this change. A set that is empty because the declaration
 * selects no lens carries its declared source; one that is empty because the post-fix decision
 * asks for no round names that decision.
 */
function owedReview(plan: ReturnType<typeof funnelPlan>): ReviewOwed {
  const lenses = [...plan.unbudgeted.admissionRequired.lenses]
  if (lenses.length) return { lenses }
  if (!plan.relevant.lenses.length)
    return { lenses, ...(plan.relevant.emptyBy ? { emptyBy: plan.relevant.emptyBy } : {}) }
  // The relevant set is non-empty and the round plan asks for none of it. That is a decision only
  // when the post-fix comparison was read and owes nothing: a failed or unidentified comparison
  // proves nothing, and a re-lens that touched a tier-3 path says a round IS owed.
  const { postFix } = plan
  const decided =
    postFix.kind === 'no-round-needed' ||
    (postFix.kind === 're-lens' && postFix.tierThreePaths.length === 0)
  return decided
    ? { lenses, emptyBy: `no lens round is required (${postFix.kind})` }
    : {
        lenses,
        unprovenBy: `the post-fix comparison is ${postFix.kind}, so no lens round is proved owed`,
      }
}

function selectNextAction(input: {
  facts: ReviewFunnelFacts
  plan: ReturnType<typeof funnelPlan>
  dispatch: string[]
  waiting: { lens: string } | undefined
  untriaged: { lens: string } | undefined
  proof: Proof
}): ReviewFunnelVerdict['next'] {
  if (input.dispatch.length) return { action: 'dispatch', lenses: input.dispatch }
  if (input.waiting) return { action: 'wait' }
  if (input.untriaged) return { action: 'triage' }
  const readRequired = input.plan.tier.tier === 0 || input.facts.admissionGap.architectReadRequired
  if (readRequired && !input.facts.exactRead) return { action: 'record-read' }
  if (!proofPasses(input.proof)) return { action: 'declare-lenses' }
  const ceilingGap =
    input.plan.budget.atCeiling && !input.facts.ceilingRuling && hasAdmissionGap(input.facts)
  return ceilingGap ? { action: 'ask-ceiling-ruling' } : { action: 'admit' }
}

function remedyForNext(
  facts: ReviewFunnelFacts,
  next: ReviewFunnelVerdict['next'],
  runId: string | undefined,
): string {
  const change = facts.change
  if (next.action === 'dispatch') return dispatchRemedy(change, next.lenses!)
  if (next.action === 'wait' || next.action === 'wait-build')
    return `${PLATFORM_SLUG} run wait ${runId}`
  if (next.action === 'triage') return `${PLATFORM_SLUG} score ${runId} ...`
  if (next.action === 'record-read') return reviewReadRemedy({ sha: change.head })
  if (next.action === 'ask-ceiling-ruling') {
    const ceiling = ceilingGapDecision(facts)
    if (ceiling.waivable)
      return `before ${PLATFORM_SLUG} pr create, ${overrideRemedy('pull-request.triage-incomplete').text}`
    if (ceiling.blocker === 'unfinished-reviews')
      return `unfinished-reviews: finish reviews ${facts.admissionGap.unfinishedReviewNumbers.join(', ')}`
    if (ceiling.blocker === 'undisposed-findings')
      return `undisposed-findings: dispose findings ${facts.admissionGap.undisposedFindings
        .map(({ reviewNumber, ordinal }) => `${reviewNumber}/${ordinal}`)
        .join(', ')}`
    if (ceiling.blocker === 'non-lens-gap')
      return `non-lens-gap: clear ${facts.admissionGap.nonLensGaps.join(', ')}`
    return `${ceiling.blocker}: clear the remaining admission gap`
  }
  if (next.action === 'declare-lenses')
    return `${declareLensesRemedy(change.project)}; or before ${PLATFORM_SLUG} pr create, ${overrideRemedy('pull-request.triage-incomplete').text}`
  return `${PLATFORM_SLUG} pr create`
}

function hasAdmissionGap(facts: ReviewFunnelFacts): boolean {
  return (
    !facts.triageComplete &&
    (facts.admissionGap.unfinishedReviewNumbers.length > 0 ||
      facts.admissionGap.undisposedFindings.length > 0 ||
      facts.admissionGap.missingLenses.length > 0 ||
      facts.admissionGap.architectReadRequired ||
      facts.admissionGap.nonLensGaps.length > 0)
  )
}

function ceilingGapDecision(facts: ReviewFunnelFacts) {
  return ceilingWaivableGaps({
    complete: facts.triageComplete,
    unfinishedReviewNumbers: facts.admissionGap.unfinishedReviewNumbers,
    undisposedFindings: facts.admissionGap.undisposedFindings,
    missingLenses: facts.admissionGap.missingLenses,
    architectReadRequired: facts.admissionGap.architectReadRequired,
    hasNonLensGap: facts.admissionGap.nonLensGaps.length > 0,
    nonLensGaps: facts.admissionGap.nonLensGaps,
  })
}

/** Decide one verdict from plain gathered facts and one validated policy. */
export function decideReviewFunnel(
  facts: ReviewFunnelFacts,
  policy: ReviewFunnelPolicy,
  policyVersion = 'builtin',
): ReviewFunnelVerdict {
  const plan = funnelPlan(facts, policy)
  const evidence = lensVerdicts(facts, plan)
  const { next, remedy } = nextDecision(facts, plan, evidence)
  return {
    policyVersion,
    mode: mode(policy),
    change: facts.change,
    ...(facts.liveWriter ? { liveWriter: facts.liveWriter } : {}),
    tier: {
      tier: plan.tier.tier,
      risk: plan.tier.risk,
      size: plan.tier.size,
      firm: plan.tier.firm,
      lowered: plan.tier.lowered,
      reasons: plan.tier.reasons,
    },
    budget: {
      roundsUsed: plan.budget.roundsUsed,
      ceiling: plan.budget.ceiling,
      atCeiling: plan.budget.atCeiling,
    },
    selection: plan.selection,
    lenses: evidence.lenses,
    owed: owedReview(plan),
    next,
    remedy,
  }
}
