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
