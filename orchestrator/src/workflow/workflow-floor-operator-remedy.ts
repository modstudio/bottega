// concern: workflow-floor-adapter
/** Words the refusal for an unmet operator-ruling floor. Decides nothing; reads plain facts. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export type StepQuestionFact = {
  id: number
  state: 'open' | 'closed' | 'answered-by-operator' | 'answered-by-agent' | 'overturned'
  answeredAt: string | null
  replacement: string | null
}

/** A newer user-answered question on another step of this cursor. */
export type NewerUserAnswer = { id: number; stepSlug: string }

export function operatorRulingRemedy(
  evidence: {
    stepQuestion?: StepQuestionFact
    ruling?: { id: number; returnRefusal?: string }
    strandedQuestionRemedy?: string
    newerUserAnswer?: NewerUserAnswer
  },
  freshRulingAfter?: string,
): string {
  if (evidence.ruling?.returnRefusal) return evidence.ruling.returnRefusal
  const { stepQuestion: question, strandedQuestionRemedy, newerUserAnswer } = evidence
  const suppliedRuling = evidence.ruling?.id
  if (!question)
    return missingOperatorQuestionRemedy(suppliedRuling, strandedQuestionRemedy, newerUserAnswer)
  if (question.state === 'closed')
    return `floor ruling is unmet: the step's question ${question.id} is closed; ${suppliedRuling ? 'the supplied ruling cannot close it; ' : ''}record the question with \`${PLATFORM_SLUG} workflow await\`; the operator answers it`
  if (question.state === 'open')
    return `floor ruling is unmet: the step's question ${question.id} is open; ${suppliedRuling ? 'the supplied ruling cannot close it; ' : ''}the operator answers it with \`${PLATFORM_SLUG} workflow rule --from-operator\`, then close with \`--ruling ${question.id}\``
  if (question.state === 'overturned')
    return overturnedQuestionRemedy(question, suppliedRuling !== undefined)
  if (
    question.state === 'answered-by-operator' &&
    freshRulingAfter !== undefined &&
    (!question.answeredAt || question.answeredAt <= freshRulingAfter)
  )
    return `floor ruling is unmet: the step was re-entered after the operator answered question ${question.id}; record the question again with \`${PLATFORM_SLUG} workflow await\` for a fresh operator answer`
  if (question.state === 'answered-by-operator' && newerUserAnswer)
    return newerUserAnswerRemedy(newerUserAnswer, suppliedRuling, question.id)
  if (question.state === 'answered-by-operator')
    return `floor ruling is unmet: ${suppliedOperatorRulingRefusal(suppliedRuling, question.id)}the operator answered the step's question ${question.id}; close with \`--ruling ${question.id}\``
  return `floor ruling is unmet: question ${question.id} was answered by an agent, which cannot close an operator floor; ${suppliedRuling ? 'the supplied ruling cannot close it; ' : ''}record the question for the operator with \`${PLATFORM_SLUG} workflow await\``
}

function missingOperatorQuestionRemedy(
  suppliedRuling?: number,
  strandedQuestionRemedy?: string,
  newerUserAnswer?: NewerUserAnswer,
): string {
  if (!strandedQuestionRemedy && newerUserAnswer)
    return newerUserAnswerRemedy(newerUserAnswer, suppliedRuling)
  if (strandedQuestionRemedy && newerUserAnswer)
    return `${missingOperatorQuestionRemedy(suppliedRuling, strandedQuestionRemedy)}; ${newerUserAnswerRemedy(newerUserAnswer).replace(/^floor ruling is unmet: /, '')}`
  if (strandedQuestionRemedy)
    return `floor ruling is unmet: ${suppliedRuling ? `the supplied ruling ${suppliedRuling} cannot close the step; ` : ''}${strandedQuestionRemedy}`
  return `floor ruling is unmet: no operator answer on this step; ${suppliedRuling ? 'the supplied ruling cannot close it; ' : ''}record the question with \`${PLATFORM_SLUG} workflow await\`; the operator answers it`
}

/** The user answered at another step; approval binds to this step, so it is recorded here and closed with that ruling. */
function newerUserAnswerRemedy(
  newer: NewerUserAnswer,
  suppliedRuling?: number,
  staleQuestionId?: number,
): string {
  const stale =
    staleQuestionId === undefined
      ? ''
      : `the step's own answer ${staleQuestionId} is older and is not the ruling to close with; `
  const supplied = suppliedRuling
    ? `the supplied ruling ${suppliedRuling} cannot close the step; `
    : ''
  return `floor ruling is unmet: ${supplied}${stale}the user's newest answer is question ${newer.id}, recorded at step ${newer.stepSlug}, not at this step; record the question at this step with \`${PLATFORM_SLUG} workflow await\`, relay the user's answer with \`${PLATFORM_SLUG} workflow rule --from-operator\`, then close with that ruling`
}

function overturnedQuestionRemedy(question: StepQuestionFact, rulingSupplied: boolean): string {
  const replacement =
    question.replacement === null ? '' : ` with replacement "${question.replacement}"`
  const supplied = rulingSupplied ? 'the supplied ruling cannot close it; ' : ''
  return `floor ruling is unmet: question ${question.id} was overturned${replacement}; ${supplied}record the question again for the operator with \`${PLATFORM_SLUG} workflow await\``
}

function suppliedOperatorRulingRefusal(
  suppliedRuling: number | undefined,
  questionId: number,
): string {
  if (!suppliedRuling) return ''
  if (suppliedRuling !== questionId)
    return `the supplied ruling ${suppliedRuling} cannot close the step; `
  return 'the supplied ruling cannot close the step; '
}
