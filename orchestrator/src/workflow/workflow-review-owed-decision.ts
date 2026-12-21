// concern: workflow-review-owed-decision
/** Pure review-owed floor decision. Must not know stores, processes, or clocks. */

import { proofPasses } from '../../../shared/proof.ts'
import type {
  ReviewFunnelLensStatus,
  ReviewFunnelLiveWriter,
} from '../review-funnel/review-funnel-lens-status.ts'
import {
  declareLensesRemedy,
  type ReviewOwed,
  reviewOwedProof,
  unprovenReviewCondition,
} from '../review-funnel/review-funnel-owed-proof.ts'

type ReviewOwedVerdict = {
  liveWriter?: ReviewFunnelLiveWriter | null
  lenses: readonly {
    lens: string
    status: ReviewFunnelLensStatus
  }[]
  owed: ReviewOwed
  change: { project: string }
  remedy: string
}

export type ReviewOwedFloorDecision =
  | { action: 'allow'; noLensOwed?: boolean; owedNothingBy?: string }
  | { action: 'refuse'; message: string; noLensOwed?: boolean }

const BLOCKING_LENS_STATUSES: ReadonlySet<ReviewFunnelLensStatus> = new Set([
  'owed',
  'running',
  'untriaged',
])

export function decideReviewOwedFloor(verdict: ReviewOwedVerdict): ReviewOwedFloorDecision {
  if (verdict.liveWriter) {
    return {
      action: 'refuse',
      message: `floor review-owed is unmet; live writing run ${verdict.liveWriter.number} is building; remedy: \`${verdict.remedy}\``,
    }
  }
  const blocking = verdict.lenses.filter(({ status }) => BLOCKING_LENS_STATUSES.has(status))
  if (blocking.length)
    return {
      action: 'refuse',
      message: `floor review-owed is unmet; blocking lenses: ${blocking.map(({ lens, status }) => `${lens} (${status})`).join(', ')}; remedy: \`${verdict.remedy}\``,
    }
  const proof = reviewOwedProof(verdict)
  if (!proofPasses(proof))
    return {
      action: 'refuse',
      message: `floor review-owed is unproven: ${unprovenReviewCondition(proof, verdict.owed)}; remedy: ${declareLensesRemedy(verdict.change.project)}`,
    }
  return proof.kind === 'owed-nothing'
    ? { action: 'allow', owedNothingBy: proof.declaredBy }
    : { action: 'allow' }
}
