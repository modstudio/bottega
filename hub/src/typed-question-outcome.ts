// concern: typed-question outcome recording
/** The one definition of an outcome row; every recorder writes through it. */

import type { Database } from 'bun:sqlite'

export type NoteDuplicateOutcomeSource = 'same-as' | 'new' | 'filed' | 'merge' | 'distinct'
export type TypedQuestionOutcomeSource = NoteDuplicateOutcomeSource | 'hand-label'

export type TypedQuestionOutcome = {
  recordId: string
  questionId: string
  questionVersion: number
  subjectRef: string
  labelChoice?: string | null
  label: number
  source: TypedQuestionOutcomeSource
  createdAt: string
}

export function insertTypedQuestionOutcomes(
  database: Database,
  outcomes: readonly TypedQuestionOutcome[],
): void {
  if (!outcomes.length) return
  const insert = database.query(
    `INSERT INTO typed_question_outcome
     (record_id,question_id,question_version,subject_ref,label_choice,label,source,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  )
  for (const outcome of outcomes)
    insert.run(
      outcome.recordId,
      outcome.questionId,
      outcome.questionVersion,
      outcome.subjectRef,
      outcome.labelChoice ?? null,
      outcome.label,
      outcome.source,
      outcome.createdAt,
    )
}
