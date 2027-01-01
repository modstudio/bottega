// concern: return a numbered workflow to an earlier closed step
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleAttemptRecord } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { openQuestionForWorkflowStep } from '../question-store/question-store-read.ts'
import { flowCursorReturnMove } from './flow-cursor-move.ts'
import { type FlowCursorRow, flowCursorRow, isFlowCursor } from './flow-cursor-row.ts'
import { flowProjectClient, readFlowPosition } from './flow-cursor-store.ts'
import { allPages } from './flow-read-store.ts'
import { checkRoundReady } from './workflow-back-round.ts'
import { workflowCursorNumberOption, workflowCursorReference } from './workflow-cursor-format.ts'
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

export function backTarget(
  row: FlowCursorRow,
  slug: string,
  attempts: readonly LifecycleAttemptRecord[],
) {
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
  if (ordinal < 0 || !eligible.some((step) => step.n === ordinal + 1)) {
    const available = eligible.map((step) => step.slug)
    const condition =
      ordinal < 0 ? 'is outside the pinned plan' : 'was skipped or has no effective close'
    const remedy = available.length
      ? `use workflow back with one of: ${[...new Set(available)].join(', ')}`
      : `no earlier step is eligible; use ${PLATFORM_SLUG} workflow next${handle}`
    throw new Error(`${slug} ${condition}; ${remedy}`)
  }
  return { ordinal, round: landed && ordinal <= lastLanding }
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
  const question = await openQuestionForWorkflowStep(database, {
    cursorId: row.record_id,
    cursorOrdinal: row.ordinal,
    stepSlug: row.step_slug,
  })
  if (row.state !== 'awaiting-ruling' && !question) return
  const number = row.question ?? question?.number
  const handle = workflowCursorReference(row.id, row.project).cli
  throw new Error(
    `flow ${row.id} waits for question ${number}; use ${PLATFORM_SLUG} workflow rule${handle} --ruling "<answer>"`,
  )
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
  const { ordinal, round } = backTarget(row, slug, position.attempts)
  const roundId = round ? newRecordId() : undefined
  if (roundId) await checkRoundReady(row, roundId, { ...selected, client, destination }, database)
  const obligations = await allPages((after) =>
    client.listLifecycleObligations({ changeId: row.record_id, after }, destination),
  )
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
  const move = flowCursorReturnMove(
    held,
    event,
    ordinal,
    obligations.map((obligation) => ({
      obligation,
      reopenId: obligation.satisfiedAt ? newRecordId() : undefined,
    })),
    roundId,
  )
  const saved = await client.moveLifecycleFlow(row.record_id, move, destination)
  return {
    event,
    round: roundId ? saved.change.attempt : null,
    row: roundId
      ? flowCursorRow(
          saved.change,
          [saved.attempt!],
          {
            project: row.project,
            taskRecordId: row.task_record_id,
          },
          row.definition,
        )!
      : row,
  }
}

export async function returnAndServeWorkflowFlow(
  previous: SelectableCursorRow,
  slug: string,
  reasonText: string | undefined,
  context: WorkflowCursorContext,
  d: Database,
) {
  const { row, round, event } = await returnWorkflowFlow(previous, slug, reasonText, context, d)
  const createTree = `${PLATFORM_SLUG} tree create --name <text>${workflowCursorNumberOption(row.id)}`
  try {
    const composition = await cursorComposition(row, d)
    const trail = JSON.parse(row.closed) as CursorTrailEntry[]
    const closed = round ? trail : [...trail, event]
    const step = await serveWorkflowAdvanceStep(
      {
        row,
        composition,
        closed,
        slug: row.workflow_slug,
        project: row.project,
        mode: row.mode_slug,
        d,
        client: context.taskFlowClient,
      },
      event.to.n - 1,
    )
    const { from, to, reason } = event
    const value = { cursor: row.id, from, to, reason, step, ...(round ? { round } : {}) }
    const notice = `Flow ${row.id} returned from ${from.n}. ${from.slug} to ${to.n}. ${to.slug}: ${reason.replace(/\s+/g, ' ')}`
    const roundNotice = round
      ? `\nOpened round ${round}. Create its worktree with ${createTree}.`
      : ''
    return { value, text: `${notice}${roundNotice}\n${renderWorkflowStep(step)}` }
  } catch (error) {
    if (round)
      throw new Error(
        `Flow ${row.id} opened round ${round}. Create its worktree with ${createTree}. ${String(error)}`,
      )
    throw new Error(
      `flow ${row.id} returned but serving its step failed. Run ${PLATFORM_SLUG} workflow step${workflowCursorReference(row.id, row.project).cli}. ${String(error)}`,
    )
  }
}
