// concern: workflows
/** Records an agent's workflow ruling before the cursor closes it in the caller's transaction. */

import type { Database } from 'bun:sqlite'
import { nowIso, sessionId } from '../database/db.ts'
import { assertOrchestratorProse } from '../prose-service.ts'
import {
  latestQuestionOnStep,
  maximumQuestionNumber,
  openQuestionOnStep,
  questionsForWorkflowCursor,
} from '../question-store/question-store-read.ts'
import { answerWorkflowQuestion, upsertWorkflowQuestion } from '../run/question-mutation.ts'
import type { AutonomyValue } from './autonomy.ts'
import { checkLocalAdvance } from './task-flow-save.ts'
import { taskFlowWritesHosted } from './task-flow-store.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import type { Floor } from './workflow-floor.ts'
import { selfRulingRefusal } from './workflow-self-ruling.ts'

export type WorkflowSelfRulingInput = {
  ruling: string
  basis: string
  question?: string
  channel: 'cli' | 'mcp'
}

export async function assertWorkflowSelfRulingProse(
  selfRuling: WorkflowSelfRulingInput | undefined,
): Promise<void> {
  if (!selfRuling) return
  const fields = [
    { field: 'self-ruling text', text: selfRuling.ruling, prior: null },
    { field: 'basis', text: selfRuling.basis, prior: null },
  ]
  if (selfRuling.question !== undefined) {
    fields.push({ field: 'question', text: selfRuling.question, prior: null })
  }
  await assertOrchestratorProse(fields)
}

/** The question a self-ruling uses: one already holding this ruling, the open one, or a new one. */
export async function selfRulingQuestion(
  input: {
    cursorId: string
    cursorOrdinal: number
    stepSlug: string
    selfRuling: WorkflowSelfRulingInput
  },
  database: Database,
): Promise<{ recorded: number | null; number: number }> {
  const questions = await questionsForWorkflowCursor(database, input.cursorId)
  const step = { ordinal: input.cursorOrdinal + 1, slug: input.stepSlug }
  const latest = latestQuestionOnStep(questions, step)
  if (latest?.answered_at && String(latest.answer) === input.selfRuling.ruling.trim())
    return { recorded: Number(latest.number), number: Number(latest.number) }
  const open = openQuestionOnStep(questions, step)
  return {
    recorded: null,
    number: open ? Number(open.number) : (await maximumQuestionNumber(database)) + 1,
  }
}

export async function recordWorkflowSelfRuling(
  input: {
    cursorId: string
    projectId: string | null
    workflowKey: string
    workflowTaskRecordId: string | null
    flow?: boolean
    cursorOrdinal: number
    stepSlug: string
    stepTitle: string
    resolvedAutonomy: AutonomyValue
    floors: Pick<Floor, 'kind' | 'operatorRuling' | 'commandEvidence'>[]
    selfRuling: WorkflowSelfRulingInput
  },
  database: Database,
): Promise<{ questionId: number }> {
  const ruling = input.selfRuling.ruling.trim()
  if (!ruling) throw new Error('--self-ruling is required')
  const basis = input.selfRuling.basis.trim()
  const refusal = selfRulingRefusal(
    input.resolvedAutonomy,
    input.floors,
    basis,
    input.cursorOrdinal + 1,
    input.stepSlug,
  )
  if (refusal) throw new Error(refusal)
  const { recorded } = await selfRulingQuestion(input, database)
  if (recorded !== null) return { questionId: recorded }
  const at = nowIso()
  const question = await upsertWorkflowQuestion(
    {
      cursorId: input.cursorId,
      projectId: input.projectId,
      workflowKey: input.workflowKey,
      workflowTaskRecordId: input.workflowTaskRecordId,
      flow: input.flow,
      cursorOrdinal: input.cursorOrdinal,
      stepSlug: input.stepSlug,
      question: input.selfRuling.question?.trim() || input.stepTitle,
      at,
    },
    database,
  )
  await answerWorkflowQuestion(
    {
      questionId: question.recordId,
      cursorId: input.cursorId,
      ruling,
      basis,
      at,
      actor: sessionId(),
      fromOperator: false,
      personName: null,
      channel: input.selfRuling.channel,
    },
    database,
  )
  return { questionId: question.number }
}

export async function prepareWorkflowSelfRuling(
  plan: Parameters<typeof recordWorkflowSelfRuling>[0] | undefined,
  payload: TaskFlowIntentInput<'advance'>,
  database: Database,
  flow = false,
): Promise<void> {
  if (!plan) return
  if (!flow && !taskFlowWritesHosted(database)) checkLocalAdvance(database, payload)
  await recordWorkflowSelfRuling(plan, database)
}
