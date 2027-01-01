// concern: phase questions for workflows and numbered lifecycle flows
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES, type LifecycleStage } from '../../../shared/lifecycle-stages.ts'

type Attempt = Pick<LifecycleAttemptRecord, 'stage' | 'step' | 'status'>
export type WorkFlow = {
  change: Pick<LifecycleChangeRecord, 'kind' | 'taskKey' | 'outcome'>
  attempts: readonly Attempt[]
}

type Work = {
  workflow: string | null
  step?: string | null
  flow?: WorkFlow
}

const shipStages = new Set<LifecycleStage>(
  LIFECYCLE_STAGES.slice(LIFECYCLE_STAGES.indexOf('review')),
)
const afterLegacyCleanup = new Set(['finish-ship-cleanup', 'promote-release', 'close-task'])

/** The step a flow is at now, which a return can move before its furthest step. */
export function openAttempt<T extends Attempt>(attempts: readonly T[]): T | undefined {
  return attempts.find(
    ({ step, status }) => step != null && (status === 'running' || status === 'waiting'),
  )
}

export function activeWorkAttempt(flow: WorkFlow | undefined): Attempt | undefined {
  if (!flow || flow.change.outcome !== null) return undefined
  return openAttempt(flow.attempts)
}

export function shipsBranch({ workflow, flow }: Work): boolean {
  if (!flow) return workflow === 'ship-task'
  const stage = activeWorkAttempt(flow)?.stage
  return flow.change.taskKey !== null && stage !== undefined && shipStages.has(stage)
}

export function shipsBeforeCleanup(work: Work): boolean {
  if (!shipsBranch(work)) return false
  return work.flow
    ? !work.flow.attempts.some(
        ({ stage, status }) => stage === 'clean' && status !== 'pending' && status !== 'skipped',
      )
    : !afterLegacyCleanup.has(work.step ?? '')
}

export function fixesDefect({ workflow, flow }: Work): boolean {
  return flow ? flow.change.kind === 'fix' : workflow === 'fix-defect'
}

export function epicWaitsForChildren({ workflow, step, flow }: Work): boolean {
  return (!flow || flow.change.kind === 'epic') && atPlannedStart({ workflow, step, flow })
}

/** A single task and an epic both start here, so the kind of flow does not decide it. */
export function atPlannedStart({ workflow, step, flow }: Work): boolean {
  return flow
    ? activeWorkAttempt(flow)?.step === 'start'
    : workflow === 'plan-task' && step === 'start'
}

/** Whether this work is planned as a task, at any step and after it has ended. */
export function plansTask({ workflow, flow }: Work): boolean {
  return flow
    ? flow.change.kind === 'feature' || flow.change.kind === 'fix'
    : workflow === 'plan-task'
}

export function explores({ workflow, flow }: Work): boolean {
  return flow ? activeWorkAttempt(flow)?.stage === 'explore' : workflow === 'explore'
}

export function listedWork(row: {
  workflow_slug: string
  step_slug?: string
  listed_flow?: WorkFlow
  position?: { change: WorkFlow['change']; attempt: Attempt | null }
}): Work {
  const { position } = row
  const flow =
    row.listed_flow ??
    (position && {
      change: position.change,
      attempts: position.attempt ? [position.attempt] : [],
    })
  return { workflow: row.workflow_slug, step: row.step_slug, flow }
}
