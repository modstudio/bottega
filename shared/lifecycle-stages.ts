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

export const LIFECYCLE_STAGE_CLASSES = ['compensable', 'pivot', 'forward'] as const
export type LifecycleStageClass = (typeof LIFECYCLE_STAGE_CLASSES)[number]

export const LIFECYCLE_STAGE_CLASS: Readonly<Record<LifecycleStage, LifecycleStageClass>> = {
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
