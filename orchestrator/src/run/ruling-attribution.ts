// concern: ruling-attribution
/** Owns which person's name, if any, is recorded for a ruling. */

import { userInfo } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { classifyCaller } from '../caller-classification.ts'
import { db } from '../database/db.ts'
import { cachedSignedInRecordUser } from '../record/record-session.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  answererKindFromAnsweredBy,
  rulingActor,
  selfDeclaredFlagAllowed,
} from './question-vocabulary.ts'

export function rulingPersonName(
  fromOperator: boolean,
  cachedName: string | null,
  machineUsername: string,
): string | null {
  if (!fromOperator) return null
  return cachedName ?? machineUsername
}

export function resolvedRulingPersonName(fromOperator: boolean): string | null {
  if (!fromOperator) return null
  try {
    return rulingPersonName(true, cachedSignedInRecordUser(db())?.name ?? null, userInfo().username)
  } catch {
    return rulingPersonName(true, null, userInfo().username)
  }
}

/** Refuses the self-declared operator flag when this process is a delegated child. */
export function requireSelfDeclaredAllowed(
  fromOperator: boolean,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!fromOperator) return
  if (selfDeclaredFlagAllowed(classifyCaller(env).kind)) return
  throw new RefusalError(
    refusal(
      'question.self-declared-from-child',
      'refusing the self-declared operator flag from a delegated child: a worker cannot rule as the user',
      {
        kind: 'edit',
        text: `ask the user through the architect session, and have the architect record the answer with '${PLATFORM_SLUG} question answer <id> --from-operator'`,
      },
    ),
  )
}

function answeredBy(
  operatorAuthorized: boolean,
  fromOperator: boolean,
  callerSession: string | null,
): string {
  if (operatorAuthorized && fromOperator) return 'operator via hub'
  return rulingActor(fromOperator, callerSession)
}

/** The answered_by, answered_by_name, answerer_kind and answer_override_code columns for each answer, in order. */
export function answerAttributions(
  authorityKind: string,
  input: { channel: string; forOverride?: string | null },
  answers: readonly { fromOperator: boolean }[],
  callerSession: string | null,
) {
  const { channel, forOverride = null } = input
  const operatorAuthorized = authorityKind === 'allow-as-operator' && channel === 'ui'
  return answers.map((answer) => {
    if (!operatorAuthorized) requireSelfDeclaredAllowed(answer.fromOperator)
    const identity = answeredBy(operatorAuthorized, answer.fromOperator, callerSession)
    return [
      identity,
      resolvedRulingPersonName(answer.fromOperator),
      answererKindFromAnsweredBy(identity),
      answer.fromOperator ? forOverride : null,
    ] as const
  })
}
