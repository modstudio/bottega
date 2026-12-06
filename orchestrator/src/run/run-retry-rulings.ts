// concern: retry rulings
/** Selects recorded answers that a retried run has not yet consumed. */

import { db } from '../database/db.ts'
import { pendingQuestionIds } from './question-delivery-pending.ts'
import { questionsForRunChain } from './question-open.ts'

export type RecordedRetryRuling = {
  number: number
  record_id: string
  question: string
  answer: string
}

export async function recordedRulingsForRetry(rootId: string): Promise<RecordedRetryRuling[]> {
  const chainQuestions = await questionsForRunChain(db(), rootId)
  const pendingIds = new Set(
    pendingQuestionIds(db(), {
      questionIds: chainQuestions.map(({ record_id }) => String(record_id)),
    }),
  )
  return chainQuestions
    .filter(({ record_id, answer }) => pendingIds.has(String(record_id)) && answer !== null)
    .sort((a, b) => Number(a.number) - Number(b.number)) as RecordedRetryRuling[]
}
