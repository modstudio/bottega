// concern: review-funnel-decision
/** Dependency-free vocabulary for one lens in a review-funnel verdict. */

const REVIEW_FUNNEL_LENS_STATUSES = [
  'owed',
  'building',
  'running',
  'untriaged',
  'satisfied',
  'credited-by-read',
  'not-applicable',
  'waived-at-ceiling',
  'overridden',
  'unproven',
] as const

export type ReviewFunnelLensStatus = (typeof REVIEW_FUNNEL_LENS_STATUSES)[number]

export type ReviewFunnelLiveWriter = { runId: string; number: number }
