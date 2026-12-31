// concern: workflows
/** Records an agent's workflow ruling before the cursor closes it in the caller's transaction. */

import type { Database } from 'bun:sqlite'
import { nowIso, sessionId } from '../database/db.ts'
import { assertOrchestratorProse } from '../prose-service.ts'
import {
  latestQuestionOnStep,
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

export async function recordWorkflowSelfRuling(
  input: {
    cursorId: string
    projectId: string | null
    workflowKey: string
    workflowTaskRecordId: string | null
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
  const existing = latestQuestionOnStep(
    await questionsForWorkflowCursor(database, input.cursorId),
    { ordinal: input.cursorOrdinal + 1, slug: input.stepSlug },
  )
  if (existing?.answered_at !== null && existing?.answered_at !== undefined) {
    const recorded = String(existing.answer)
    const number = Number(existing.number)
    if (recorded === ruling) return { questionId: number }
  }
  const at = nowIso()
  const question = await upsertWorkflowQuestion(
    {
      cursorId: input.cursorId,
      projectId: input.projectId,
      workflowKey: input.workflowKey,
      workflowTaskRecordId: input.workflowTaskRecordId,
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
): Promise<void> {
  if (!plan) return
  if (!taskFlowWritesHosted(database)) checkLocalAdvance(database, payload)
  await recordWorkflowSelfRuling(plan, database)
}
