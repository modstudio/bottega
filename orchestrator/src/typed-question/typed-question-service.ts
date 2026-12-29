// concern: typed-question-service
/** Asks a declared question and records its success or failure as evidence. */

import {
  askTypedQuestionClient,
  type TypedQuestionAnswer,
} from '../../../shared/typed-question/client.ts'
import type { TypedQuestion } from '../../../shared/typed-question/registry.ts'
import { typedQuestionStateIdentity } from '../../../shared/typed-question/state-identity.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  recordTypedQuestionAnswer,
  type TypedQuestionAnswerRow,
} from './typed-question-answer-store.ts'

type AskTypedQuestionInput = {
  question: TypedQuestion
  subjectKind: string
  subjectRef: string
  state: string | Record<string, unknown>
}

export type AskTypedQuestionDependencies = {
  ask: typeof askTypedQuestionClient
  record(row: TypedQuestionAnswerRow): void
}

const serviceDependencies: AskTypedQuestionDependencies = {
  ask: askTypedQuestionClient,
  record: recordTypedQuestionAnswer,
}

/**
 * A write refused because the command opened the store read-only is a defect in that command, so
 * no fail-open catch may hide it.
 */
export function rethrowReadOnlyWriteRefusal(error: unknown): void {
  if (
    error instanceof RefusalError &&
    error.refusalDetail.code === 'database.write-from-read-only-command'
  )
    throw error
}

/**
 * Fail open for every client or recording failure except a read-only write refusal; an absent key
 * is not evidence.
 */
export async function askTypedQuestion(
  input: AskTypedQuestionInput,
  dependencies: AskTypedQuestionDependencies = serviceDependencies,
): Promise<TypedQuestionAnswer | null> {
  try {
    const result = await dependencies.ask(input.question, input.state)
    if (result.kind === 'missing-key') return null
    const common = {
      questionId: input.question.id,
      questionVersion: input.question.version,
      subjectKind: input.subjectKind,
      subjectRef: input.subjectRef,
      stateSha: typedQuestionStateIdentity(input.state),
      latencyMs: result.latencyMs,
    }
    if (result.kind === 'error') {
      dependencies.record({
        ...common,
        answerJson: null,
        model: null,
        inputTokens: null,
        error: result.error,
      })
      return null
    }
    dependencies.record({
      ...common,
      answerJson: JSON.stringify(result.answer),
      model: result.model,
      inputTokens: result.inputTokens,
      error: null,
    })
    return result.answer
  } catch (error) {
    rethrowReadOnlyWriteRefusal(error)
    return null
  }
}
