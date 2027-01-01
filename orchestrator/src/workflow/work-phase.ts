// concern: phase questions for workflows and numbered lifecycle flows
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'

type Attempt = Pick<LifecycleAttemptRecord, 'stage' | 'step' | 'status'>
type Flow = {
  change: Pick<LifecycleChangeRecord, 'kind' | 'taskKey' | 'outcome'>
  attempts: readonly Attempt[]
}

type Work = {
  workflow: string | null
  step?: string | null
  flow?: Flow
}

const shipStages = new Set<LifecycleStage>([
  'review',
  'gate',
  'pull request',
  'land',
  'release',
  'update',
  'clean',
  'close',
])
const afterLegacyCleanup = new Set(['finish-ship-cleanup', 'promote-release', 'close-task'])

export function activeWorkAttempt(flow: Flow | undefined): Attempt | undefined {
  if (!flow || flow.change.outcome !== null) return undefined
  return flow.attempts.find(
    (attempt) =>
      attempt.step != null && (attempt.status === 'running' || attempt.status === 'waiting'),
  )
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
  return flow
    ? flow.change.kind === 'epic' && activeWorkAttempt(flow)?.step === 'start'
    : workflow === 'plan-task' && step === 'start'
}

export function plansTask({ workflow, flow }: Work): boolean {
  if (!flow) return workflow === 'plan-task'
  const stage = activeWorkAttempt(flow)?.stage
  return (
    (flow.change.kind === 'feature' || flow.change.kind === 'fix') &&
    (stage === 'open' || stage === 'plan')
  )
}

export function explores({ workflow, flow }: Work): boolean {
  return flow ? activeWorkAttempt(flow)?.stage === 'explore' : workflow === 'explore'
}

export function listedWork(row: {
  workflow_slug: string
  step_slug?: string
  listed_flow?: Flow
}): Work {
  return { workflow: row.workflow_slug, step: row.step_slug, flow: row.listed_flow }
}
