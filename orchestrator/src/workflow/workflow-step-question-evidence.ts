// concern: workflows
/** Reads the question fact bound to an operator-ruling step. */

import type { Database } from 'bun:sqlite'
import {
  latestQuestionOnStep,
  questionOnStep,
  questionsForWorkflowCursor,
} from '../question-store/question-store-read.ts'
import type { CursorState } from './workflow-cursor-transition.ts'
import { type Floor, isOperatorRulingFloor, type ValidatedEvidence } from './workflow-floor.ts'
import type { QuestionEvidenceRow } from './workflow-floor-evidence.ts'
import { strandedWorkflowQuestionRemedy } from './workflow-stranded-question.ts'

export async function gatherStepQuestionEvidence(
  input: {
    floors: Floor[]
    cursorId: string
    cursorState: CursorState
    stepOrdinal: number
    stepSlug: string
  },
  d: Database,
  factsOf: (
    row: QuestionEvidenceRow,
  ) => Pick<NonNullable<ValidatedEvidence['stepQuestion']>, 'state' | 'answeredAt' | 'replacement'>,
): Promise<
  Pick<ValidatedEvidence, 'stepQuestion' | 'strandedQuestionRemedy' | 'newerUserAnswer'>
> {
  if (!input.floors.some(isOperatorRulingFloor)) return {}
  const questions = await questionsForWorkflowCursor(d, input.cursorId)
  const strandedQuestion = strandedWorkflowQuestionRemedy(questions, input.cursorState)
  return {
    ...gatherStepQuestionEvidenceFromRows(questions, input, factsOf),
    ...newerUserAnswerEvidence(questions, input),
    ...(strandedQuestion ? { strandedQuestionRemedy: strandedQuestion } : {}),
  }
}

export function gatherStepQuestionEvidenceFromRows(
  questions: Record<string, unknown>[],
  input: { stepOrdinal: number; stepSlug: string },
  factsOf: (
    row: QuestionEvidenceRow,
  ) => Pick<NonNullable<ValidatedEvidence['stepQuestion']>, 'state' | 'answeredAt' | 'replacement'>,
): Pick<ValidatedEvidence, 'stepQuestion'> {
  const question = latestQuestionOnStep(questions, {
    ordinal: input.stepOrdinal,
    slug: input.stepSlug,
  })
  const row = question
    ? ({
        id: Number(question.number),
        answered_at: question.answered_at as string | null,
        answerer_kind: question.answerer_kind as string | null,
        overturned_at: question.overturned_at as string | null,
        replacement: question.replacement as string | null,
        is_open: question.answered_at === null && question.closed_at === null ? 1 : 0,
      } satisfies QuestionEvidenceRow)
    : null
  if (!row) return {}
  const { state, answeredAt, replacement } = factsOf(row)
  return { stepQuestion: { id: row.id, state, answeredAt, replacement } }
}

function newerUserAnswerEvidence(
  questions: Record<string, unknown>[],
  step: { stepOrdinal: number; stepSlug: string },
): Pick<ValidatedEvidence, 'newerUserAnswer'> {
  const newer = newerUserAnswerOnOtherStep(questions, {
    ordinal: step.stepOrdinal,
    slug: step.stepSlug,
  })
  return newer ? { newerUserAnswer: newer } : {}
}

/**
 * Answers: when this step's own answer is stale or absent, which newer user-answered question sits on
 * another step of the same cursor? Null when the step has an open, closed, agent-answered or
 * overturned question, or no later user answer exists.
 */
export function newerUserAnswerOnOtherStep(
  questions: Record<string, unknown>[],
  step: { ordinal: number; slug: string },
): { id: number; stepSlug: string } | null {
  const own = latestQuestionOnStep(questions, step)
  if (own && !(own.answerer_kind === 'operator' && own.answered_at && !own.overturned_at))
    return null
  const floor = (own?.answered_at as string | null | undefined) ?? ''
  const newer = questions
    .filter(
      (row) =>
        !questionOnStep(row, step) &&
        row.answerer_kind === 'operator' &&
        typeof row.answered_at === 'string' &&
        !row.overturned_at &&
        typeof row.workflow_step_slug === 'string' &&
        row.answered_at > floor,
    )
    .sort((a, b) => String(b.answered_at).localeCompare(String(a.answered_at)))[0]
  return newer
    ? { id: Number(newer.number), stepSlug: String(newer.workflow_step_slug) }
    : null
}
