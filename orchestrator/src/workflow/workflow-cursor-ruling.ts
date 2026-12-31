// concern: workflow cursor ruling
/** Applies one hosted-first ruling to a waiting workflow cursor and its local question. */

import type { Database } from 'bun:sqlite'
import { nowIso, sessionId, writableDb } from '../database/db.ts'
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
} from '../run/question-mutation.ts'
import { resolvedRulingPersonName } from '../run/ruling-attribution.ts'
import { refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { workflowKeyOf } from './workflow-cursor-arguments.ts'
import { cursorName } from './workflow-cursor-format.ts'
import {
  findWorkflowCursor,
  type SelectableCursorRow,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { cursorOwnerAfter } from './workflow-cursor-transition.ts'
import { decideWorkflowRuleAnswer, pinnedWorkflowRuleStep } from './workflow-rule-answer.ts'
import { strandedWorkflowQuestionRemedy } from './workflow-stranded-question.ts'
import { followTaskCursorClaim } from './workflow-task-claim.ts'
import { linkResolvedWorkflowTask, linkSelectedWorkflowTask } from './workflow-task-linking.ts'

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
  if (cursor === undefined) await linkResolvedWorkflowTask(project, context, database)
  const select = () => findWorkflowCursor(project, slug, mode, args, context, database, cursor)
  let row = await select()
  if (!row)
    throw new Error(
      `${cursorName(slug, mode, workflowKeyOf(args))} has no cursor; compose the workflow first`,
    )
  refuseUnsupportedFlow(row, 'rule')
  if (cursor !== undefined)
    row = (await linkSelectedWorkflowTask(row, project, context, database, select))!
  const questions = await questionsForWorkflowCursor(database, row.record_id)
  const strandedQuestion = strandedWorkflowQuestionRemedy(questions, row.state)
  if (row.state !== 'awaiting-ruling')
    throw new Error(
      `${cursorName(slug, mode, row.workflow_key)} is not awaiting a ruling${strandedQuestion ? `; ${strandedQuestion}` : ''}`,
    )
  const step = pinnedWorkflowRuleStep(row, cursorName(slug, mode, row.workflow_key), database)
  const refusal = decideWorkflowRuleAnswer({
    fromOperator,
    operatorRuling: Boolean(step.operatorRuling),
  })
  if (refusal) throw new RefusalError(refusal)
  const actor = sessionId()
  const adoptionReason = authorizeWorkflowQuestionMutation({
    owner: row.session_id,
    actor,
    fromOperator,
    subject: cursorName(slug, mode, row.workflow_key),
    action: 'rule',
    chainLastActivityAt: Date.parse(row.updated_at),
    database,
  })
  const at = nowIso()
  const question = selectOpenWorkflowQuestion(row, questions)
  if (!question)
    throw new Error(
      `${cursorName(slug, mode, row.workflow_key)} has no open question to rule on${strandedQuestion ? `; ${strandedQuestion}` : ''}`,
    )
  await followTaskCursorClaim({
    project: row.project,
    taskKey: row.workflow_key || null,
    session: row.session_id && row.session_id !== context.session ? null : context.session,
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
  return applyWorkflowRulingLocally({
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
  const result = await saveTaskFlow('stage-update', input.payload, {
    target: taskFlowWriteTarget(row.project, database),
    client: input.context.taskFlowClient,
    between: () =>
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
      ),
    after: () => {
      return {
        summary: `${cursorName(row.workflow_slug, row.mode_slug, row.workflow_key, true)} is running at step ${row.ordinal + 1} ${row.step_slug}.`,
        questionId: question.number,
      }
    },
  })
  return { summary: result.summary, questionId: result.questionId, cursorRecordId: row.record_id }
}
