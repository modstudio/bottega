// concern: return a numbered workflow to an earlier closed step
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleFlowMove,
  LifecycleObligation,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  openQuestionOnStep,
  questionsForWorkflowCursor,
} from '../question-store/question-store-read.ts'
import { workflowStepOpen } from './flow-cursor-move.ts'
import { type FlowCursorRow, isFlowCursor } from './flow-cursor-row.ts'
import { flowProjectClient, readFlowPosition } from './flow-cursor-store.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { serveWorkflowAdvanceStep } from './workflow-cursor-result.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import {
  type CursorReturnedEvent,
  type CursorTrailEntry,
  effectiveClosedSteps,
} from './workflow-cursor-trail.ts'
import { refuseHeldFlow, renewOwnedFlow } from './workflow-lease-renewal.ts'
import { renderWorkflowStep } from './workflow-render.ts'

function workflowBackReason(reason: string | undefined): string {
  if (!reason?.trim())
    throw new Error('supply a nonblank reason with workflow back --reason "<why>"')
  return reason.trim()
}

function backTarget(row: FlowCursorRow, slug: string, attempts: readonly LifecycleAttemptRecord[]) {
  const steps = row.definition.steps
  const ordinal = steps.findIndex((step) => step.slug === slug)
  const closed = effectiveClosedSteps(JSON.parse(row.closed) as CursorTrailEntry[])
  const eligible = closed.filter((step) => step.n <= row.ordinal && !step.skipped)
  const handle = workflowCursorReference(row.id, row.project).cli
  const lastLanding = steps.findLastIndex(({ lifecycle }) => lifecycle === 'land')
  const landed =
    lastLanding >= 0 && attempts.some(({ stage, status }) => stage === 'land' && status === 'done')
  if (ordinal === row.ordinal)
    throw new Error(
      `flow ${row.id} is already at that step; use ${PLATFORM_SLUG} workflow next${handle}`,
    )
  if (ordinal > row.ordinal)
    throw new Error(
      `${slug} is later than the active step; use ${PLATFORM_SLUG} workflow next${handle}`,
    )
  if (landed && ordinal >= 0 && ordinal <= lastLanding)
    throw new Error(
      `flow ${row.id} has landed; more work is a new round, which is not available yet. Finish this flow with ${PLATFORM_SLUG} workflow next${handle}`,
    )
  if (ordinal < 0 || !eligible.some((step) => step.n === ordinal + 1)) {
    const available = eligible
      .filter(({ n }) => !landed || n > lastLanding + 1)
      .map((step) => step.slug)
    const condition =
      ordinal < 0 ? 'is outside the pinned plan' : 'was skipped or has no effective close'
    const remedy = available.length
      ? `use workflow back with one of: ${[...new Set(available)].join(', ')}`
      : `no earlier step is eligible; use ${PLATFORM_SLUG} workflow next${handle}`
    throw new Error(`${slug} ${condition}; ${remedy}`)
  }
  return { ordinal, closed }
}

function requireOpenFlow(row: SelectableCursorRow): asserts row is FlowCursorRow {
  const handle = workflowCursorReference(row.id, row.project).cli
  if (!isFlowCursor(row))
    throw new Error(
      `old cursor ${row.id} cannot go back; use ${PLATFORM_SLUG} workflow abandon${handle}, then compose again`,
    )
  if (!row.position.attempt || row.position.change.outcome !== null)
    throw new Error(
      `flow ${row.id} is ${row.position.change.outcome ?? (row.state === 'done' ? 'finished' : 'abandoned')}; use ${PLATFORM_SLUG} workflow compose to start a flow`,
    )
}

async function refusePendingQuestion(row: FlowCursorRow, database: Database) {
  const questions = await questionsForWorkflowCursor(database, row.record_id)
  const question = openQuestionOnStep(questions, { ordinal: row.ordinal + 1, slug: row.step_slug })
  if (row.state !== 'awaiting-ruling' && !question) return
  const number = row.question ?? question?.number
  const handle = workflowCursorReference(row.id, row.project).cli
  throw new Error(
    `flow ${row.id} waits for question ${number}; use ${PLATFORM_SLUG} workflow rule${handle} --ruling "<answer>"`,
  )
}

function backObligations(
  obligations: readonly LifecycleObligation[],
  newlyDropped: ReadonlySet<string>,
  at: string,
  reason: string,
  ordinal: number,
): LifecycleFlowMove['obligations'] {
  const add: NonNullable<NonNullable<LifecycleFlowMove['obligations']>['add']> = []
  const abandon: NonNullable<NonNullable<LifecycleFlowMove['obligations']>['abandon']> = []
  for (const obligation of obligations) {
    const { id, satisfiedAt, abandonedAt, stepOrdinal } = obligation
    if (stepOrdinal >= ordinal && !satisfiedAt && !abandonedAt) {
      abandon.push({ id, abandonedAt: at, abandonedReason: reason })
    } else if (stepOrdinal < ordinal && newlyDropped.has(id)) {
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
      add.push({ ...content, id: newRecordId(), target, createdAt: at })
    }
  }
  return { add, abandon }
}

async function readObligations(
  { client, destination }: Awaited<ReturnType<typeof flowProjectClient>>,
  changeId: string,
) {
  const obligations: LifecycleObligation[] = []
  let after: string | undefined
  do {
    const page = await client.listLifecycleObligations({ changeId, after }, destination)
    obligations.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return obligations
}

export async function returnWorkflowFlow(
  row: SelectableCursorRow,
  slug: string,
  reasonText: string | undefined,
  context: WorkflowCursorContext,
  database: Database,
) {
  const reason = workflowBackReason(reasonText)
  requireOpenFlow(row)
  const { session } = context
  refuseHeldFlow(row, session)
  await refusePendingQuestion(row, database)
  const selected = await flowProjectClient(row.project, database, context.taskFlowClient)
  const client = context.lifecycleClient ?? selected.client
  const destination = context.lifecycleDestination ?? selected.destination
  const position = await readFlowPosition(client, destination, row.record_id)
  const original = row.position.attempt!
  if (
    !position?.attempts.some(
      ({ id, updatedAt }) => id === original.id && updatedAt === original.updatedAt,
    )
  )
    throw new Error(`flow ${row.id} changed; rerun workflow back`)
  const { ordinal, closed } = backTarget(row, slug, position.attempts)
  const obligations = await readObligations({ ...selected, client, destination }, row.record_id)
  const held = await renewOwnedFlow(row, session, database, context.taskFlowClient)
  const at = new Date(Math.max(Date.now(), Date.parse(original.updatedAt) + 1)).toISOString()
  const event: CursorReturnedEvent = {
    event: 'returned',
    from: { n: row.ordinal + 1, slug: row.step_slug },
    to: { n: ordinal + 1, slug },
    at,
    reason,
    callerSession: session,
  }
  const newlyDropped = new Set(
    closed.flatMap((step) => (step.n >= event.to.n && step.satisfied ? [step.satisfied] : [])),
  )
  const step = row.definition.steps[ordinal]!
  const stage =
    row.definition.steps.slice(0, ordinal).findLast((entry) => entry.lifecycle)?.lifecycle ?? 'open'
  await client.moveLifecycleFlow(
    row.record_id,
    {
      session,
      epoch: held.position.change.epoch,
      expect: { attemptId: original.id, updatedAt: original.updatedAt },
      close: {
        attemptId: original.id,
        status: 'failed',
        endedAt: at,
        outputs: [...(Array.isArray(original.outputs) ? original.outputs : []), event],
      },
      open: {
        ...workflowStepOpen(original.id, step, stage, row.workflow_key || null),
        resetStage: true,
      },
      obligations: backObligations(obligations, newlyDropped, at, reason, event.to.n),
    },
    destination,
  )
  return event
}

export async function returnAndServeWorkflowFlow(
  row: SelectableCursorRow,
  slug: string,
  reasonText: string | undefined,
  context: WorkflowCursorContext,
  d: Database,
) {
  const event = await returnWorkflowFlow(row, slug, reasonText, context, d)
  try {
    const composition = await cursorComposition(row, d)
    const closed = [...(JSON.parse(row.closed) as CursorTrailEntry[]), event]
    const step = await serveWorkflowAdvanceStep(
      {
        row,
        composition,
        closed,
        slug: row.workflow_slug,
        project: row.project,
        mode: row.mode_slug,
        d,
      },
      event.to.n - 1,
    )
    const { from, to, reason } = event
    const value = { cursor: row.id, from, to, reason, step }
    const notice = `Flow ${row.id} returned from ${from.n}. ${from.slug} to ${to.n}. ${to.slug}: ${reason.replace(/\s+/g, ' ')}`
    return { value, text: `${notice}\n${renderWorkflowStep(step)}` }
  } catch (error) {
    throw new Error(
      `flow ${row.id} returned but serving its step failed. Run ${PLATFORM_SLUG} workflow step${workflowCursorReference(row.id, row.project).cli}. ${String(error)}`,
    )
  }
}
