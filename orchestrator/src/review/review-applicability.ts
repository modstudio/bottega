// concern: review-applicability
/** Selects the project's ordered review lenses for one classified change. */

import type { ReviewSettings } from '../project/project-injection.ts'
import { declaredGlobsMatch } from './review-declared-globs.ts'
import type { ReviewLensOwedReason, ReviewLensSelectionReason } from './review-vocabulary.ts'

export const isDecisionConformanceNotAdmittedReason = (
  reason: ReviewLensOwedReason | ReviewLensSelectionReason,
): reason is `decision-conformance not admitted: ${string}` =>
  reason.startsWith('decision-conformance not admitted:')

const BUILT_IN_REVIEW: ReviewSettings = {
  lenses: [{ lens: 'correctness' }, { lens: 'craft', minTier: 2 }, { lens: 'safety', minTier: 3 }],
}

/** Lenses that remain relevant regardless of their declared path scope. */
export function isAlwaysRelevantLens(lens: string): boolean {
  return lens === 'correctness'
}

/** The source named when the tier rules that no review is owed at this size. */
export const TIER_ZERO_OWED_NOTHING = 'tier 0: no review owed at this size'

export type ApplicableReview = {
  lenses: string[]
  /** Set only when `lenses` is empty because the declaration says nothing is owed for this change. */
  emptyBy?: string
  secondOpinion?: string
  lensBases?: Record<string, string>
  secondOpinionBasis?: string
  lensReasons?: Record<string, ReviewLensSelectionReason | ReviewLensOwedReason>
}

export type ReviewFunnelPlan = {
  round: ApplicableReview
  admissionRequired: ApplicableReview
  /**
   * Per lens, the paths changed since the reviewed tip that select it and that it has never
   * reviewed on the branch. Only lenses the round asks for appear, so a refusal can say which
   * path brought a lens into scope instead of reporting it as unexplained.
   */
  newlyTouchedPathsByLens?: Record<string, string[]>
  /**
   * The lenses the branch already holds a completed, tiered result for, from the same review
   * facts the round is planned from. Carried so a refusal can say which lenses need no second
   * run without the review concern's rule being copied outside it. Absent when none did.
   */
  completedLensesOnBranch?: string[]
}

/** Keep only selected lenses and their attached applicability metadata. */
export function selectReviewApplicability(
  applicable: ApplicableReview,
  lenses: string[],
): ApplicableReview {
  const selected = new Set(lenses)
  const lensBases = Object.fromEntries(
    Object.entries(applicable.lensBases ?? {}).filter(([lens]) => selected.has(lens)),
  )
  const lensReasons = Object.fromEntries(
    Object.entries(applicable.lensReasons ?? {}).filter(([lens]) => selected.has(lens)),
  )
  return {
    lenses,
    ...(lenses.length === 0 && applicable.lenses.length === 0 && applicable.emptyBy
      ? { emptyBy: applicable.emptyBy }
      : {}),
    ...(applicable.secondOpinion && selected.has(applicable.secondOpinion)
      ? { secondOpinion: applicable.secondOpinion }
      : {}),
    ...(Object.keys(lensBases).length ? { lensBases } : {}),
    ...(applicable.secondOpinion &&
    selected.has(applicable.secondOpinion) &&
    applicable.secondOpinionBasis
      ? { secondOpinionBasis: applicable.secondOpinionBasis }
      : {}),
    ...(Object.keys(lensReasons).length ? { lensReasons } : {}),
  }
}

function selectedLensRules(
  declaration: ReviewSettings,
  tier: 1 | 2 | 3,
  changedPaths: readonly string[],
): { lenses: string[]; bases: Record<string, string> } {
  const lenses: string[] = []
  const bases: Record<string, string> = {}
  for (const entry of declaration.lenses) {
    if (tier < (entry.minTier ?? 1)) continue
    if (declaration.unscopedLenses === 'skip' && !isAlwaysRelevantLens(entry.lens) && !entry.paths)
      continue
    if (entry.paths && !declaredGlobsMatch(changedPaths, entry.paths)) continue
    if (lenses.includes(entry.lens)) continue
    lenses.push(entry.lens)
    if (entry.basis) bases[entry.lens] = entry.basis
  }
  return { lenses, bases }
}

/** Map each path-scoped lens to the changed paths that select it. */
export function lensesSelectingPaths(
  changedPaths: readonly string[],
  review: ReviewSettings | undefined,
): Record<string, string[]> {
  const declaration = review ?? BUILT_IN_REVIEW
  const selected: Record<string, string[]> = {}
  for (const entry of declaration.lenses) {
    if (!entry.paths) continue
    for (const path of changedPaths) {
      if (!declaredGlobsMatch([path], entry.paths)) continue
      selected[entry.lens] = [...new Set([...(selected[entry.lens] ?? []), path])]
    }
  }
  return selected
}

/**
 * The declared reason no lens applies: every lens the tier admits is scoped to paths the change
 * does not touch. An empty declaration, a tier gate or the unscoped skip is not a declared
 * exclusion, so it returns undefined.
 */
function pathScopedEmptyBy(
  declaration: ReviewSettings,
  tier: 1 | 2 | 3,
  changedPaths: readonly string[],
): string | undefined {
  const admitted = declaration.lenses.filter((entry) => tier >= (entry.minTier ?? 1))
  if (!admitted.length || admitted.some((entry) => !entry.paths)) return undefined
  const excluded = admitted.filter((entry) => !declaredGlobsMatch(changedPaths, entry.paths!))
  if (excluded.length !== admitted.length) return undefined
  return excluded
    .map(
      (entry) =>
        `lens ${entry.lens} is declared for ${entry.paths!.join(', ')} and no changed path matches`,
    )
    .join('; ')
}

/** Decide the review opinions that apply, preserving lens declaration order. */
export function applicableReview(
  tier: 0 | 1 | 2 | 3,
  changedPaths: readonly string[],
  review: ReviewSettings | undefined,
): ApplicableReview {
  if (tier === 0) return { lenses: [], emptyBy: TIER_ZERO_OWED_NOTHING }
  const decided = applicableReviewLenses(tier, changedPaths, review)
  if (decided.lenses.length) return decided
  const emptyBy = pathScopedEmptyBy(review ?? BUILT_IN_REVIEW, tier, changedPaths)
  return emptyBy ? { ...decided, emptyBy } : decided
}

function applicableReviewLenses(
  tier: 1 | 2 | 3,
  changedPaths: readonly string[],
  review: ReviewSettings | undefined,
): ApplicableReview {
  const declaration = review ?? BUILT_IN_REVIEW
  const { lenses: selected, bases: lensBases } = selectedLensRules(declaration, tier, changedPaths)
  const secondOpinion = declaration.secondOpinion
  if (!secondOpinion || tier < (secondOpinion.minTier ?? 3)) {
    return { lenses: selected, ...(Object.keys(lensBases).length ? { lensBases } : {}) }
  }
  if (
    declaration.unscopedLenses === 'skip' &&
    !isAlwaysRelevantLens(secondOpinion.lens) &&
    !declaration.lenses.some(
      (entry) =>
        entry.lens === secondOpinion.lens &&
        entry.paths !== undefined &&
        declaredGlobsMatch(changedPaths, entry.paths),
    )
  ) {
    return { lenses: selected, ...(Object.keys(lensBases).length ? { lensBases } : {}) }
  }
  if (!selected.includes(secondOpinion.lens)) selected.push(secondOpinion.lens)
  return {
    lenses: selected,
    secondOpinion: secondOpinion.lens,
    ...(Object.keys(lensBases).length ? { lensBases } : {}),
    ...(secondOpinion.basis ? { secondOpinionBasis: secondOpinion.basis } : {}),
  }
}

/** Decide only the review dimensions selected by the paths touched in a fix. */
export function applicablePostFixReview(
  tier: 0 | 1 | 2 | 3,
  changedPaths: readonly string[],
  review: ReviewSettings | undefined,
): ApplicableReview {
  if (tier === 0) return { lenses: [] }
  const declaration = review ?? BUILT_IN_REVIEW
  const { lenses, bases: lensBases } = selectedLensRules(declaration, tier, changedPaths)
  const secondOpinion = declaration.secondOpinion
  if (
    !secondOpinion ||
    tier < (secondOpinion.minTier ?? 3) ||
    !lenses.includes(secondOpinion.lens)
  ) {
    return { lenses, ...(Object.keys(lensBases).length ? { lensBases } : {}) }
  }
  return {
    lenses,
    secondOpinion: secondOpinion.lens,
    ...(Object.keys(lensBases).length ? { lensBases } : {}),
    ...(secondOpinion.basis ? { secondOpinionBasis: secondOpinion.basis } : {}),
  }
}
