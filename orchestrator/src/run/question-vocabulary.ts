// concern: question-vocabulary
/** Knows question provenance and delivery vocabularies, but no database state or adapters. */

import {
  ANSWERER_KIND_AGENT,
  ANSWERER_KIND_EVAL,
  ANSWERER_KIND_OPERATOR,
  type AnswererKind,
} from '../../../shared/question-vocabulary.ts'

export * from '../../../shared/question-vocabulary.ts'

export function rulingActor(fromOperator: boolean, session: string | null): string {
  return fromOperator
    ? `operator via ${session ?? 'anonymous (no session id)'}`
    : (session ?? 'anonymous (no session id)')
}

/** Names the flow step a question was asked on; null when it belongs to a cursor or a run. */
export const flowStepLabel = (number?: number | null, step?: string | null): string | null =>
  number != null && step ? `flow ${number} step ${step}` : null

export type RulingAttributionDecision =
  | { kind: 'agent' }
  | { kind: 'operator' }
  | { kind: 'conflict' }

/** Decide one ruling's attribution without transport or database state. */
export function rulingAttributionDecision(
  commandFromOperator: boolean,
  questionFromOperator: boolean,
): RulingAttributionDecision {
  if (commandFromOperator && questionFromOperator) return { kind: 'conflict' }
  return commandFromOperator || questionFromOperator ? { kind: 'operator' } : { kind: 'agent' }
}

/** Whether the self-declared operator flag is allowed for a caller kind: a delegated child never is. */
export function selfDeclaredFlagAllowed(callerKind: string): boolean {
  return callerKind !== 'worker'
}

export function rulingStatus(
  overturnedAt: unknown,
  answeredAt: unknown,
): 'overturned' | 'answered' | 'open' {
  return overturnedAt ? 'overturned' : answeredAt ? 'answered' : 'open'
}

export function answererKindFromAnsweredBy(answeredBy: string | null): AnswererKind | null {
  if (answeredBy === null) return null
  if (answeredBy.startsWith('operator via ')) return ANSWERER_KIND_OPERATOR
  if (answeredBy === 'canon-eval') return ANSWERER_KIND_EVAL
  return ANSWERER_KIND_AGENT
}
