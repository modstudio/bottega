// concern: lifecycle-next
/** Pure lifecycle transition policy over one change and its append-only attempt log. */

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES, type LifecycleStage } from '../../../shared/lifecycle-stages.ts'

type LifecycleRuling = {
  stage: LifecycleStage
  attempt: number
  choice: 'retry' | 'compensate' | 'resume'
}
const LIFECYCLE_STAGE_CLASSES = ['compensable', 'pivot', 'forward'] as const
type LifecycleStageClass = (typeof LIFECYCLE_STAGE_CLASSES)[number]
const LIFECYCLE_STAGE_CLASS: Readonly<Record<LifecycleStage, LifecycleStageClass>> = {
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
export type LifecycleFacts = {
  now: string
  skipped: LifecycleStage[]
  answeredWaits: string[]
  rulings: LifecycleRuling[]
}
export type LifecycleAction =
  | { action: 'start'; stage: LifecycleStage }
  | { action: 'retry'; stage: LifecycleStage }
  | { action: 'wait'; name: string }
  | { action: 'resume'; stage: LifecycleStage }
  | { action: 'ruling'; stage: LifecycleStage; options: ('retry' | 'compensate' | 'resume')[] }
  | { action: 'compensate'; stages: LifecycleStage[] }
  | { action: 'finish' }

export function latestAttemptByStage(attempts: readonly LifecycleAttemptRecord[]) {
  const latest = new Map<LifecycleStage, LifecycleAttemptRecord>()
  for (const attempt of attempts) {
    const prior = latest.get(attempt.stage)
    if (!prior || attempt.attempt > prior.attempt) latest.set(attempt.stage, attempt)
  }
  return latest
}

export function nextAttemptNumber(
  attempts: readonly LifecycleAttemptRecord[],
  stage: LifecycleStage,
): number {
  return (latestAttemptByStage(attempts).get(stage)?.attempt ?? 0) + 1
}

function compensationStages(latest: ReadonlyMap<LifecycleStage, LifecycleAttemptRecord>) {
  return LIFECYCLE_STAGES.filter(
    (stage) =>
      LIFECYCLE_STAGE_CLASS[stage] === 'compensable' && latest.get(stage)?.status === 'done',
  ).reverse()
}

function unfinishedStageAction(input: {
  change: LifecycleChangeRecord
  attempt: LifecycleAttemptRecord
  facts: LifecycleFacts
  latest: ReadonlyMap<LifecycleStage, LifecycleAttemptRecord>
}): LifecycleAction | null {
  const { change, attempt, facts, latest } = input
  const stage = attempt.stage
  if (attempt.status === 'done' || attempt.status === 'skipped' || attempt.status === 'compensated')
    return null
  if (attempt.status === 'pending') return { action: 'start', stage }
  if (attempt.status === 'running') {
    if (!change.leaseUntil || Date.parse(change.leaseUntil) < Date.parse(facts.now))
      return { action: 'retry', stage }
    return { action: 'wait', name: `lease:${stage}` }
  }
  if (attempt.status === 'waiting') {
    if (attempt.waitName && facts.answeredWaits.includes(attempt.waitName))
      return { action: 'resume', stage }
    return { action: 'wait', name: attempt.waitName ?? stage }
  }
  const beforeLand = LIFECYCLE_STAGE_CLASS[stage] === 'compensable'
  const options = beforeLand ? (['retry', 'compensate'] as const) : (['resume'] as const)
  const ruling = facts.rulings.find(
    (candidate) => candidate.stage === stage && candidate.attempt === attempt.attempt,
  )
  if (!ruling || !options.includes(ruling.choice as never))
    return { action: 'ruling', stage, options: [...options] }
  if (ruling.choice === 'retry') return { action: 'retry', stage }
  if (ruling.choice === 'resume') return { action: 'resume', stage }
  const stages = compensationStages(latest)
  return stages.length > 0 ? { action: 'compensate', stages } : { action: 'finish' }
}

export function nextLifecycleAction(
  change: LifecycleChangeRecord,
  attempts: readonly LifecycleAttemptRecord[],
  facts: LifecycleFacts,
): LifecycleAction {
  const latest = latestAttemptByStage(attempts)
  for (const stage of LIFECYCLE_STAGES) {
    if (facts.skipped.includes(stage)) continue
    const attempt = latest.get(stage)
    if (!attempt) return { action: 'start', stage }
    const action = unfinishedStageAction({ change, attempt, facts, latest })
    if (action) return action
  }
  return { action: 'finish' }
}
