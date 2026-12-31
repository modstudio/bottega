// concern: lifecycle flow projection into workflow rule inputs
import type {
  LifecycleAttemptRecord,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'

export type PinnedFlowDefinition = {
  workflow: { slug: string; version: number }
  catalogue: { version: number }
  mode: { slug: string } | null
  steps: readonly { slug: string; lifecycle?: LifecycleStage }[]
}

export type FlowCursorRow = TaskFlowStageCursorRow & {
  attempt_id: string | null
  position: LifecycleFlowPosition
  definition: PinnedFlowDefinition
}

export function isFlowCursor(row: object | null | undefined): row is FlowCursorRow {
  return row != null && 'position' in row && 'definition' in row
}

type FlowOperation =
  | 'serve'
  | 'next'
  | 'abandon'
  | 'await'
  | 'rule'
  | 'self-ruling'
  | 'handoff'
  | 'repin'
  | 'attach-text'
  | 'adoption'
  | 'rebind'

export function refuseUnsupportedFlow(
  row: object,
  operation: FlowOperation,
  options?: { session?: string | null; readOnly?: boolean; args?: Record<string, string> },
): void {
  if (!isFlowCursor(row)) return
  const label = `flow ${row.id}`
  if (operation !== 'serve' && operation !== 'next' && operation !== 'abandon')
    throw new Error(`${label} does not support ${operation}`)
  if (row.state === 'awaiting-ruling')
    throw new Error(`${label} does not support ${operation} while awaiting a ruling`)
  if ((JSON.parse(row.args) as Record<string, unknown>).change || options?.args?.change)
    throw new Error(`${label} does not support ${operation} with a change argument`)
  if (!options?.readOnly && (!row.session_id || options?.session !== row.session_id))
    throw new Error(
      `${label} is owned by session ${row.session_id ?? '(none)'}; run ${operation} in the owner session`,
    )
}

/** A workflow step waits only for a ruling; the move contract allows other waits. */
function waitingQuestion(number: number, attempt: LifecycleAttemptRecord): string | null {
  if (attempt.status !== 'waiting') return null
  const question = (attempt.waitPayload as { question?: unknown } | null)?.question
  if (attempt.waitName === 'ruling' && typeof question === 'string') return question
  throw new Error(
    `flow ${number} step ${attempt.step} waits for ${attempt.waitName}, which is not a workflow question`,
  )
}

export function flowClosedSteps(attempts: readonly LifecycleAttemptRecord[]): string {
  return JSON.stringify(attempts.flatMap(({ outputs }) => (Array.isArray(outputs) ? outputs : [])))
}

export function flowStepState(
  status: LifecycleAttemptRecord['status'],
): TaskFlowStageCursorRow['state'] {
  switch (status) {
    case 'running':
      return 'running'
    case 'waiting':
      return 'awaiting-ruling'
    case 'done':
      return 'done'
    default:
      return 'abandoned'
  }
}

export function flowCursorRow(
  change: LifecycleFlowPosition['change'],
  attempts: readonly LifecycleAttemptRecord[],
  identity: { project: string; taskRecordId: string | null },
  definition: PinnedFlowDefinition,
): FlowCursorRow | null {
  if (change.number === null || !change.workflowVersionId || !change.catalogueVersionId) return null
  const steps = attempts
    .filter(({ step }) => step != null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  const open = steps.find(({ status }) => status === 'running' || status === 'waiting') ?? null
  const attempt = open ?? steps.at(-1)
  if (!attempt) return null
  const ordinal = definition.steps.findIndex(({ slug }) => slug === attempt.step)
  if (ordinal < 0)
    throw new Error(
      `flow ${change.number} step ${attempt.step} is missing from its pinned definition`,
    )
  return {
    position: { change, attempt: open },
    definition,
    attempt_id: open?.id ?? null,
    record_id: change.id,
    id: change.number,
    project: identity.project,
    workflow_key: change.taskKey ?? '',
    task_record_id: identity.taskRecordId,
    task_flow_record_id: null,
    session_id: change.ownerSession,
    created_at: change.createdAt,
    updated_at: attempt.updatedAt,
    revision: Date.parse(attempt.updatedAt),
    step_slug: definition.steps[ordinal]!.slug,
    state: flowStepState(attempt.status),
    ordinal,
    total_steps: definition.steps.length,
    workflow_slug: definition.workflow.slug,
    mode_slug: definition.mode?.slug ?? change.mode,
    workflow_version: definition.workflow.version,
    catalogue_version: definition.catalogue.version,
    workflow_version_record_id: change.workflowVersionId,
    catalogue_version_record_id: change.catalogueVersionId,
    args: JSON.stringify(change.arguments),
    step_plan: change.stepPlan === null ? null : JSON.stringify(change.stepPlan),
    closed: flowClosedSteps(steps),
    question: waitingQuestion(change.number, attempt),
    autonomy: null,
    instance_id: '',
    handed_off_from_record_id: null,
    opened_machine_id: null,
    taken_over_from_machine_id: null,
    last_advanced_machine_id: null,
    enforcement: 'floors',
  }
}
