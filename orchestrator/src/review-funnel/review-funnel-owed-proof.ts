// concern: review-funnel-owed-proof
/** Decides what the recorded lens statuses prove about the review a change owes. Pure. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { decideProof, type Observation, type Proof } from '../../../shared/proof.ts'
import type { ReviewFunnelLensStatus } from './review-funnel-lens-status.ts'

/** The lenses a change must have reviewed, and the declared source when that set is empty. */
export type ReviewOwed = {
  lenses: string[]
  /** The declared or decided source when the set is empty; it makes the empty set pass. */
  emptyBy?: string
  /** Why an empty set proves nothing; it is the condition a refusal opens with. */
  unprovenBy?: string
}

/** The statuses that prove a required lens needs nothing more. */
const PROVING_STATUSES: ReadonlySet<ReviewFunnelLensStatus> = new Set([
  'satisfied',
  'credited-by-read',
  'waived-at-ceiling',
  'overridden',
])

const GENERIC_DECLARE_REMEDY = 'declare a lens set for the project'

/** What an empty or unobserved required set owes the project: a declaration that produces a lens. */
export function declareLensesRemedy(project: string): string {
  return `declare a lens set for the project with \`${PLATFORM_SLUG} project set ${project} --settings '{"review":{"lenses":[{"lens":"<catalogue-lens-id>"}]}}'\``
}

/** The one proof of review owed: the required lenses against the status each one holds. */
export function reviewOwedProof(input: {
  owed: ReviewOwed
  lenses: readonly { lens: string; status: ReviewFunnelLensStatus }[]
  /** Names the project in the remedy; a caller that does not know it gets the generic remedy. */
  change?: { project: string }
}): Proof {
  const observations: Observation[] = input.lenses.map(({ lens, status }) => ({
    obligation: lens,
    state: PROVING_STATUSES.has(status) ? 'witnessed' : 'absent',
    detail: status,
  }))
  return decideProof({
    obligations: input.owed.lenses,
    ...(input.owed.emptyBy ? { declaredEmptyBy: input.owed.emptyBy } : {}),
    observations,
    remedy: input.change ? declareLensesRemedy(input.change.project) : GENERIC_DECLARE_REMEDY,
  })
}

/** The condition named when a declaration selects no lens for the change. */
export const EMPTY_DECLARATION_CONDITION = 'the review declaration produced no lens for this change'

/** The sentence a refusal opens with when the proof is unproven. */
export function unprovenReviewCondition(proof: Proof, owed?: ReviewOwed): string {
  if (proof.kind === 'refuted') return `${proof.obligation} is refuted: ${proof.detail}`
  if (proof.kind !== 'unproven') return 'review is proved'
  if (owed?.unprovenBy) return owed.unprovenBy
  return proof.missing.length
    ? `the review declaration owes ${proof.missing.join(', ')} for this change and no result proves it`
    : EMPTY_DECLARATION_CONDITION
}
