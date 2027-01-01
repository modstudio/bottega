// concern: guard movement of a flow step that has an open question
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { openQuestionForWorkflowStep } from '../question-store/question-store-read.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'

export async function refusePendingQuestion(row: FlowCursorRow, database: Database) {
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
