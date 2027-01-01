// concern: translation of workflow cursor writes into lifecycle moves
import { isDeepStrictEqual } from 'node:util'
import type {
  LifecycleFlowMove,
  LifecycleFlowPin,
  LifecycleObligation,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { LifecycleMoveRefusal, lifecycleMoveRefusal } from '../record/record-lifecycle-refusal.ts'
import type { TaskFlowLiveIntent } from '../record/record-task-flow-write-contract.ts'
import type { FlowCursorRow, PinnedFlowDefinition } from './flow-cursor-row.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import {
  type CursorReturnedEvent,
  type CursorTrailEntry,
  effectiveClosedSteps,
} from './workflow-cursor-trail.ts'

type Intent = 'advance' | 'abandon' | 'await-ruling' | 'stage-update'
type SupportedWrite = {
  [K in Intent]: { intent: K; payload: TaskFlowIntentInput<K> }
}[Intent]

type TextAdds = NonNullable<NonNullable<LifecycleFlowMove['texts']>['add']>
type CloseWrite =
  | (Extract<SupportedWrite, { intent: 'advance' }> & {
      texts?: Omit<TextAdds[number], 'target'>[]
    })
  | Extract<SupportedWrite, { intent: 'abandon' }>
export type FlowCursorWrite =
  | CloseWrite
  | { intent: 'attach-text'; payload: TaskFlowIntentInput<'attach-text'> }
  | Exclude<SupportedWrite, { intent: 'advance' | 'abandon' }>
  | { intent: Exclude<TaskFlowLiveIntent, Intent> }

type StageValues = TaskFlowIntentInput<'advance'>['stage']['values']

function refuse(intent: string, field?: string): never {
  throw new Error(`flow cursor does not support ${intent}${field ? ` changing ${field}` : ''}`)
}

function stale(row: FlowCursorRow): never {
  throw new LifecycleMoveRefusal(lifecycleMoveRefusal.stale(row.record_id))
}

function attemptOutputs(row: FlowCursorRow, next: unknown[] | undefined) {
  const current = JSON.parse(row.closed) as unknown[]
  if (next && !isDeepStrictEqual(next.slice(0, current.length), current)) stale(row)
  const own = row.position.attempt?.outputs
  return [...(Array.isArray(own) ? own : []), ...(next?.slice(current.length) ?? [])]
}

function changedPin(
  row: FlowCursorRow,
  args: StageValues['arguments'],
): LifecycleFlowPin | undefined {
  const { change } = row.position
  if (args === undefined || isDeepStrictEqual(args, change.arguments)) return undefined
  return {
    workflowVersionId: row.workflow_version_record_id,
    catalogueVersionId: row.catalogue_version_record_id,
    arguments: args,
    stepPlan: change.stepPlan,
  }
}

/** A flow without a task stays in the explore stage whichever step it opens. */
export function workflowStepOpen(
  previous: string,
  step: PinnedFlowDefinition['steps'][number],
  stage: LifecycleStage | null,
  taskKey: string | null,
): NonNullable<LifecycleFlowMove['open']> {
  return {
    stage: taskKey ? (step.lifecycle ?? stage ?? 'explore') : 'explore',
    step: step.slug,
    idempotencyKey: `workflow:${previous}:${step.slug}`,
  }
}

function closeParts(
  row: FlowCursorRow,
  write: CloseWrite,
  attemptId: string,
  outputs: unknown[],
): Partial<LifecycleFlowMove> {
  const { intent, payload } = write
  const values = payload.stage.values
  const abandoned = intent === 'abandon'
  const close = {
    attemptId,
    status: abandoned ? ('failed' as const) : ('done' as const),
    outputs,
    endedAt: values.updatedAt,
  }
  const next =
    intent === 'advance' && values.state === 'running'
      ? row.definition.steps[values.activeOrdinal ?? -1]
      : undefined
  if (values.state === 'running' && (!next || next.slug !== values.activeSlug))
    refuse(intent, 'step')
  return {
    close,
    open: next
      ? workflowStepOpen(attemptId, next, row.position.change.currentStage, row.workflow_key)
      : undefined,
    resume: !abandoned && row.state === 'awaiting-ruling' ? { attemptId, outputs } : undefined,
    texts: {
      add: (write.intent === 'advance' ? write.texts : undefined)?.map((text) => ({
        ...text,
        target: next ? 'open' : attemptId,
      })),
      remove: payload.deleteTextIds,
    },
    obligations:
      intent === 'abandon'
        ? {
            abandon: payload.obligationUpdates?.map(({ id, abandonedAt, abandonedReason }) => ({
              id,
              abandonedAt: abandonedAt!,
              abandonedReason: abandonedReason!,
            })),
          }
        : advanceObligations(payload, next ? 'open' : attemptId),
  }
}

function advanceObligations(payload: TaskFlowIntentInput<'advance'>, target: string) {
  return {
    add: payload.obligationInserts?.map(({ stageRecordId: _stage, ...data }) => ({
      ...data,
      target,
    })),
    satisfy: payload.obligationUpdates?.map((row) => ({
      id: row.id,
      satisfiedAt: row.satisfiedAt!,
      satisfiedStepOrdinal: row.satisfiedStepOrdinal!,
      satisfiedStepSlug: row.satisfiedStepSlug!,
      satisfiedEvidence: row.satisfiedEvidence ?? null,
    })),
  }
}

function stageWrite(write: SupportedWrite) {
  if (write.intent !== 'stage-update') {
    if ('flow' in write.payload && write.payload.flow) refuse(write.intent, 'flow')
    return write.payload.stage
  }
  if (write.payload.flow || write.payload.stages.length !== 1) refuse(write.intent, 'multiple rows')
  return write.payload.stages[0]!
}

function checkIdentity(row: FlowCursorRow, intent: Intent, stage: ReturnType<typeof stageWrite>) {
  const values: StageValues = stage.values
  if (stage.id !== row.record_id || ('project' in values && values.project !== row.project))
    refuse(intent, 'project or row identity')
  if (values.workflowKey !== undefined && values.workflowKey !== row.workflow_key)
    refuse(intent, 'workflow key')
  if (values.sessionId !== undefined && values.sessionId !== row.session_id)
    refuse(intent, 'session')
  if (stage.expectedRevision !== row.revision) stale(row)
}

function flowAttemptFence(row: FlowCursorRow) {
  const { attempt_id: attemptId, position } = row
  if (!attemptId || !position.change.ownerSession) stale(row)
  return {
    epoch: position.change.epoch,
    session: position.change.ownerSession,
    expect: { attemptId, updatedAt: row.updated_at },
  }
}

type ReturnObligation = { obligation: LifecycleObligation; reopenId?: string }

function backObligations(
  obligations: readonly ReturnObligation[],
  newlyDropped: ReadonlySet<string>,
  at: string,
  reason: string,
  ordinal: number,
  round: boolean,
): LifecycleFlowMove['obligations'] {
  const add: NonNullable<NonNullable<LifecycleFlowMove['obligations']>['add']> = []
  const abandon: NonNullable<NonNullable<LifecycleFlowMove['obligations']>['abandon']> = []
  for (const { obligation, reopenId } of obligations) {
    const { id, satisfiedAt, abandonedAt, stepOrdinal } = obligation
    if (stepOrdinal >= ordinal && !satisfiedAt && !abandonedAt) {
      abandon.push({ id, abandonedAt: at, abandonedReason: reason })
    } else if (stepOrdinal < ordinal && reopenId && newlyDropped.has(id)) {
      const {
        stageAttemptId: target,
        satisfiedAt: _,
        satisfiedStepOrdinal: _ordinal,
        satisfiedStepSlug: _slug,
        satisfiedEvidence: _evidence,
        abandonedAt: _abandoned,
        abandonedReason: _reason,
        ...content
      } = obligation
      add.push({ ...content, id: reopenId, target: round ? 'open' : target, createdAt: at })
    }
  }
  return { add, abandon }
}

export function flowCursorReturnMove(
  row: FlowCursorRow,
  event: CursorReturnedEvent,
  ordinal: number,
  obligations: readonly ReturnObligation[],
  roundId?: string,
): LifecycleFlowMove {
  const fence = flowAttemptFence(row)
  const { attemptId } = fence.expect
  const trail = JSON.parse(row.closed) as CursorTrailEntry[]
  const newlyDropped = new Set(
    effectiveClosedSteps(trail).flatMap((step) =>
      step.n >= event.to.n && step.satisfied ? [step.satisfied] : [],
    ),
  )
  const step = row.definition.steps[ordinal]!
  const stage =
    row.definition.steps.slice(0, ordinal).findLast((entry) => entry.lifecycle)?.lifecycle ?? 'open'
  return {
    ...fence,
    ...(roundId ? { round: { id: roundId } } : {}),
    close: {
      attemptId,
      status: 'failed',
      endedAt: event.at,
      outputs: attemptOutputs(row, [...trail, event]),
    },
    open: {
      ...workflowStepOpen(attemptId, step, stage, row.workflow_key || null),
      resetStage: true,
      ...(roundId ? { outputs: [...trail, event] } : {}),
    },
    obligations: backObligations(
      obligations,
      newlyDropped,
      event.at,
      event.reason,
      event.to.n,
      roundId !== undefined,
    ),
  }
}

export function flowCursorMove(row: FlowCursorRow, write: FlowCursorWrite): LifecycleFlowMove {
  if (!('payload' in write)) refuse(write.intent)
  const fence = flowAttemptFence(row)
  const { attemptId } = fence.expect
  if (write.intent === 'attach-text') {
    return {
      ...fence,
      texts: {
        add: write.payload.rows.map(({ stageRecordId: _, ...text }) => ({
          ...text,
          target: attemptId,
        })),
      },
    }
  }
  const stage = stageWrite(write)
  checkIdentity(row, write.intent, stage)
  const values: StageValues = stage.values
  const { arguments: args, closedStepNotes, state, question } = values
  const outputs = attemptOutputs(row, closedStepNotes)
  const pin = changedPin(row, args)
  const base = {
    ...fence,
    expect: { attemptId, updatedAt: new Date(stage.expectedRevision).toISOString() },
    pin,
  }
  if (write.intent === 'advance' || write.intent === 'abandon')
    return { ...base, ...closeParts(row, write, attemptId, outputs) }
  const record =
    closedStepNotes && closedStepNotes.length > (JSON.parse(row.closed) as unknown[]).length
      ? { attemptId, outputs }
      : undefined
  if (write.intent === 'await-ruling')
    return {
      ...base,
      wait: {
        attemptId,
        name: 'ruling',
        payload: { question: write.payload.stage.values.question },
      },
      record,
    }
  const served = state === 'running' && question === null
  if (!served && (state !== undefined || question !== undefined)) refuse(write.intent)
  if (values.activeSlug !== undefined && values.activeSlug !== row.step_slug)
    refuse(write.intent, 'step')
  if (!served && !pin && !record) refuse(write.intent)
  const resume = served && row.state === 'awaiting-ruling' ? { attemptId, outputs } : undefined
  return { ...base, resume, record }
}
