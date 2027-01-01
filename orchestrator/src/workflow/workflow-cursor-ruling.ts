// concern: workflow cursor ruling
/** Asks a question on a workflow step and applies its ruling, on a cursor or a flow. */

import type { Database } from 'bun:sqlite'
import { nowIso, sessionId, writableDb } from '../database/db.ts'
import { projectByName } from '../project/projects.ts'
import { assertOrchestratorProse } from '../prose-service.ts'
import {
  openQuestionOnStep,
  questionsForWorkflowCursor,
} from '../question-store/question-store-read.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  answerWorkflowQuestion,
  authorizeWorkflowQuestionMutation,
  upsertWorkflowQuestion,
} from '../run/question-mutation.ts'
import { requireSelfDeclaredAllowed, resolvedRulingPersonName } from '../run/ruling-attribution.ts'
import { isFlowCursor, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { resolveCursorArguments, workflowKeyOf } from './workflow-cursor-arguments.ts'
import { cursorName } from './workflow-cursor-format.ts'
import { refuseTerminalCursor } from './workflow-cursor-result.ts'
import {
  findBeforeTaskLink,
  findWorkflowCursor,
  type SelectableCursorRow,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { cursorOwnerAfter } from './workflow-cursor-transition.ts'
import { suppliedCursorTreeArguments } from './workflow-cursor-worktrees.ts'
import type { CursorSummary } from './workflow-handoff-types.ts'
import { renewOwnedFlow } from './workflow-lease-renewal.ts'
import { decideWorkflowRuleAnswer, pinnedWorkflowRuleStep } from './workflow-rule-answer.ts'
import { strandedWorkflowQuestionRemedy } from './workflow-stranded-question.ts'
import { followTaskCursorClaim } from './workflow-task-claim.ts'
import { linkResolvedWorkflowTask } from './workflow-task-linking.ts'

function selectOpenWorkflowQuestion(
  cursor: Pick<SelectableCursorRow, 'record_id' | 'ordinal' | 'step_slug'>,
  questions: Record<string, unknown>[],
): { record_id: string; number: number } | null {
  const row = openQuestionOnStep(questions, {
    ordinal: cursor.ordinal + 1,
    slug: cursor.step_slug,
  })
  return row ? { record_id: String(row.record_id), number: Number(row.number) } : null
}

async function ruleQuestionAtStep(
  row: SelectableCursorRow,
  subject: string,
  context: WorkflowCursorContext,
  fromOperator: boolean,
  database: Database,
) {
  const questions = await questionsForWorkflowCursor(database, row.record_id)
  const strandedQuestion = strandedWorkflowQuestionRemedy(questions, row.state)
  const recovery = isFlowCursor(row) && row.state === 'running'
  if (row.state !== 'awaiting-ruling' && !recovery)
    throw new Error(
      `${subject} is not awaiting a ruling${strandedQuestion ? `; ${strandedQuestion}` : ''}`,
    )
  const authority = ruleQuestionAuthority(row, subject, context, fromOperator, database)
  const question = selectOpenWorkflowQuestion(row, questions)
  if (!question)
    throw new Error(
      `${subject} has no open question to rule on${strandedQuestion ? `; ${strandedQuestion}` : ''}`,
    )
  return { question, ...authority }
}

function ruleQuestionAuthority(
  row: SelectableCursorRow,
  subject: string,
  context: WorkflowCursorContext,
  fromOperator: boolean,
  database: Database,
) {
  const step = pinnedWorkflowRuleStep(row, subject, database)
  const refusal = decideWorkflowRuleAnswer({
    fromOperator,
    operatorRuling: Boolean(step.operatorRuling),
  })
  if (refusal) throw new RefusalError(refusal)
  if (isFlowCursor(row)) return { actor: context.session ?? null, adoptionReason: null }
  const actor = sessionId()
  const adoptionReason = authorizeWorkflowQuestionMutation({
    owner: row.session_id,
    actor,
    fromOperator,
    subject,
    action: 'rule',
    chainLastActivityAt: Date.parse(row.updated_at),
    database,
  })
  return { actor, adoptionReason }
}

async function findRulingCursor(
  project: string,
  slug: string,
  mode: string,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  database: Database,
  cursor: number | undefined,
) {
  return findBeforeTaskLink(
    cursor,
    () => findWorkflowCursor(project, slug, mode, args, context, database, cursor),
    () => linkResolvedWorkflowTask(project, context, database),
  )
}

export async function ruleWorkflow(
  slug: string,
  project: string,
  mode: string,
  args: Record<string, string>,
  ruling: string | undefined,
  fromOperator: boolean,
  channel: 'cli' | 'mcp',
  context: WorkflowCursorContext,
  database: Database = writableDb(),
  cursor?: number,
  forOverride: string | null = null,
): Promise<{ summary: string; questionId: number; cursorRecordId: string }> {
  if (ruling?.trim())
    await assertOrchestratorProse([{ field: 'ruling text', text: ruling, prior: null }])
  if (!ruling?.trim()) throw new Error('--ruling is required')
  requireSelfDeclaredAllowed(fromOperator)
  const selected = await findRulingCursor(project, slug, mode, args, context, database, cursor)
  if (!selected)
    throw new Error(
      `${cursorName(slug, mode, workflowKeyOf(args))} has no cursor; compose the workflow first`,
    )
  refuseUnsupportedFlow(selected, 'rule', { args })
  const subject = isFlowCursor(selected)
    ? `flow ${selected.id} step ${selected.step_slug}`
    : cursorName(slug, mode, selected.workflow_key)
  const { question, actor, adoptionReason } = await ruleQuestionAtStep(
    selected,
    subject,
    context,
    fromOperator,
    database,
  )
  let notice: string | undefined
  const row = isFlowCursor(selected)
    ? await renewOwnedFlow(selected, context.session, database, context.taskFlowClient, (line) => {
        notice = line
      })
    : selected
  const at = nowIso()
  await followTaskCursorClaim({
    project: row.project,
    taskKey: row.workflow_key || null,
    session:
      selected.session_id === context.session || (!isFlowCursor(selected) && !selected.session_id)
        ? context.session
        : null,
    verb: 'rule',
    database,
  })
  const payload: TaskFlowIntentInput<'stage-update'> = {
    requestId: taskFlowRequestId('stage-update', [row.record_id, String(row.revision)]),
    stages: [
      {
        id: row.record_id,
        expectedRevision: row.revision,
        values: {
          state: 'running',
          question: null,
          sessionId: cursorOwnerAfter('rule', row.session_id, context.session),
          updatedAt: at,
        },
      },
    ],
  }
  const result = await applyWorkflowRulingLocally({
    row,
    question,
    ruling: ruling.trim(),
    actor,
    fromOperator,
    forOverride,
    channel,
    adoptionReason,
    at,
    context,
    payload,
    database,
  })
  return notice ? { ...result, summary: `${notice}\n${result.summary}` } : result
}

async function applyWorkflowRulingLocally(input: {
  row: SelectableCursorRow
  question: { record_id: string; number: number }
  ruling: string
  actor: string | null
  fromOperator: boolean
  forOverride: string | null
  channel: 'cli' | 'mcp'
  adoptionReason: string | null
  at: string
  context: WorkflowCursorContext
  payload: TaskFlowIntentInput<'stage-update'>
  database: Database
}): Promise<{ summary: string; questionId: number; cursorRecordId: string }> {
  const { row, question, database } = input
  const answer = () =>
    answerWorkflowQuestion(
      {
        questionId: question.record_id,
        cursorId: row.record_id,
        ruling: input.ruling,
        at: input.at,
        actor: input.actor,
        fromOperator: input.fromOperator,
        forOverride: input.forOverride,
        personName: resolvedRulingPersonName(input.fromOperator),
        channel: input.channel,
        adoptionReason: input.adoptionReason,
      },
      database,
    )
  if (isFlowCursor(row) && row.state === 'running') await answer()
  else
    await saveTaskFlow('stage-update', input.payload, {
      target: taskFlowWriteTarget(row, database),
      client: input.context.taskFlowClient,
      between: answer,
    })
  const name = isFlowCursor(row)
    ? `flow ${row.id}`
    : cursorName(row.workflow_slug, row.mode_slug, row.workflow_key, true)
  return {
    summary: `${name} is running at step ${row.ordinal + 1} ${row.step_slug}.`,
    questionId: question.number,
    cursorRecordId: row.record_id,
  }
}

export async function awaitWorkflowRulingImpl(
  slug: string,
  project: string,
  mode: string,
  args: Record<string, string>,
  question: string | undefined,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
  cursor?: number,
): Promise<{ summary: CursorSummary & { questionId: number }; cursorId: string }> {
  if (!question?.trim()) throw new Error('--question is required')
  const selected = await findRulingCursor(project, slug, mode, args, context, d, cursor)
  if (!selected)
    throw new Error(
      `${cursorName(slug, mode, workflowKeyOf(args))} has no cursor; compose the workflow first`,
    )
  refuseUnsupportedFlow(selected, 'await', { args })
  refuseTerminalCursor(selected)
  const resolved = resolveCursorArguments(
    selected,
    await suppliedCursorTreeArguments(selected, args, d),
    d,
  )
  const row = isFlowCursor(selected)
    ? await renewOwnedFlow(
        selected,
        context.session,
        d,
        context.taskFlowClient,
        context.flowTakeoverNotice,
      )
    : selected
  await followTaskCursorClaim({
    project: row.project,
    taskKey: row.workflow_key || null,
    session:
      selected.session_id === context.session || (!isFlowCursor(selected) && !selected.session_id)
        ? context.session
        : null,
    verb: 'await',
    database: d,
  })
  const at = resolved.updatedAt
  const payload: TaskFlowIntentInput<'await-ruling'> = {
    requestId: taskFlowRequestId('await-ruling', [row.record_id, String(row.revision)]),
    stage: {
      id: row.record_id,
      expectedRevision: row.revision,
      values: {
        arguments: resolved.args,
        closedStepNotes: JSON.parse(resolved.closed) as unknown[],
        state: 'awaiting-ruling' as const,
        question: question.trim(),
        sessionId: cursorOwnerAfter('await', row.session_id, context.session),
        updatedAt: at,
      },
    },
  }
  const recordedQuestion = await upsertWorkflowQuestion(
    {
      cursorId: row.record_id,
      projectId: projectByName(row.project, d)?.recordId ?? null,
      workflowKey: row.workflow_key,
      workflowTaskRecordId: row.task_record_id,
      flow: isFlowCursor(row),
      cursorOrdinal: row.ordinal,
      stepSlug: row.step_slug,
      question: question.trim(),
      at,
    },
    d,
  )
  await saveTaskFlow('await-ruling', payload, {
    target: taskFlowWriteTarget(row, d),
    client: context.taskFlowClient,
  })
  const result = {
    summary: {
      id: row.id,
      n: row.ordinal + 1,
      slug: row.step_slug,
      state: 'awaiting-ruling' as const,
      opened: false,
      questionId: recordedQuestion.number,
    },
    cursorId: row.record_id,
  }
  return result
}
