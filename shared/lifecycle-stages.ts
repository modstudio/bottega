export const LIFECYCLE_STAGES = [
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

export const ENGINE_OWNED_LIFECYCLE_STAGES = [
  'provision',
  'clean',
] as const satisfies readonly LifecycleStage[]

export const isEngineOwnedLifecycleStage = (stage: LifecycleStage): boolean =>
  ENGINE_OWNED_LIFECYCLE_STAGES.some((candidate) => candidate === stage)

export const LIFECYCLE_PLAN_STEPS = ['requirements', 'research', 'design', 'signoff'] as const
export const LIFECYCLE_REVIEW_STEPS = ['lenses', 'triage', 'apply', 'record'] as const

export type LifecycleSubStep =
  | (typeof LIFECYCLE_PLAN_STEPS)[number]
  | (typeof LIFECYCLE_REVIEW_STEPS)[number]

export const LIFECYCLE_STEP_SETS: Partial<
  Record<LifecycleStage, readonly LifecycleSubStep[]>
> = {
  plan: LIFECYCLE_PLAN_STEPS,
  review: LIFECYCLE_REVIEW_STEPS,
}

export const lifecycleSubStepsFor = (
  stage: LifecycleStage,
): readonly LifecycleSubStep[] | null => LIFECYCLE_STEP_SETS[stage] ?? null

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
