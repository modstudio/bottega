export const LIFECYCLE_STAGES = [
  'explore',
  'open',
  'plan',
  'provision',
  'implement',
  'review',
  'gate',
  'pull request',
  'land',
  'release',
  'update',
  'clean',
  'close',
] as const

export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number]

/** Keeps a flow's furthest stage. An explicit lifecycle move with resetStage bypasses this rule. */
export const furthestLifecycleStage = (
  current: LifecycleStage | null,
  next: LifecycleStage,
): LifecycleStage =>
  current && LIFECYCLE_STAGES.indexOf(current) > LIFECYCLE_STAGES.indexOf(next) ? current : next

const LIFECYCLE_STAGE_CLASSES = ['compensable', 'pivot', 'forward'] as const
type LifecycleStageClass = (typeof LIFECYCLE_STAGE_CLASSES)[number]
export const LIFECYCLE_STAGE_CLASS: Readonly<Record<LifecycleStage, LifecycleStageClass>> = {
  explore: 'compensable',
  open: 'compensable',
  plan: 'compensable',
  provision: 'compensable',
  implement: 'compensable',
  review: 'compensable',
  gate: 'compensable',
  'pull request': 'compensable',
  land: 'pivot',
  release: 'forward',
  update: 'forward',
  clean: 'forward',
  close: 'forward',
}

export const FORWARD_LIFECYCLE_STAGES = LIFECYCLE_STAGES.filter(
  (stage) => LIFECYCLE_STAGE_CLASS[stage] === 'forward',
)

const ENGINE_OWNED_LIFECYCLE_STAGES = [
  'provision',
  'clean',
] as const satisfies readonly LifecycleStage[]

export const isEngineOwnedLifecycleStage = (stage: LifecycleStage): boolean =>
  ENGINE_OWNED_LIFECYCLE_STAGES.some((candidate) => candidate === stage)

const LIFECYCLE_PLAN_STEPS = ['requirements', 'research', 'design', 'signoff'] as const
const LIFECYCLE_REVIEW_STEPS = ['lenses', 'triage', 'apply', 'record'] as const

export type LifecycleSubStep =
  | (typeof LIFECYCLE_PLAN_STEPS)[number]
  | (typeof LIFECYCLE_REVIEW_STEPS)[number]

export const LIFECYCLE_STEP_SETS: Partial<Record<LifecycleStage, readonly LifecycleSubStep[]>> = {
  plan: LIFECYCLE_PLAN_STEPS,
  review: LIFECYCLE_REVIEW_STEPS,
}

export const lifecycleSubStepsFor = (stage: LifecycleStage): readonly LifecycleSubStep[] | null =>
  LIFECYCLE_STEP_SETS[stage] ?? null

export const LIFECYCLE_STAGE_STATUSES = [
  'pending',
  'running',
  'waiting',
  'done',
  'failed',
  'skipped',
  'compensated',
] as const

export type LifecycleStageStatus = (typeof LIFECYCLE_STAGE_STATUSES)[number]

/** A workflow step in one of these statuses is open, so its flow is open. */
const LIFECYCLE_OPEN_STEP_STATUSES = [
  'running',
  'waiting',
] as const satisfies readonly LifecycleStageStatus[]
export const LIFECYCLE_OPEN_STEP_STATUSES_SQL = LIFECYCLE_OPEN_STEP_STATUSES.map(
  (status) => `'${status}'`,
).join(',')
