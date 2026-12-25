// concern: session heartbeat requirement
/** Decides whether a session may dispatch or close out without an armed heartbeat. */

import { isOperatorSession } from '../../../shared/caller-classification.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'

export const HEARTBEAT_REQUIRED_REFUSAL_CODE = 'session.heartbeat-unarmed' as const

export type HeartbeatRequirementDecision = { kind: 'allow' } | { kind: 'refuse'; message: string }

export type HeartbeatRequirementInput = {
  sessionId: string | null
  armed: boolean | null
  point: 'dispatch' | 'close-out'
  liveWork: boolean
  armCommand: string
}

/** A synthetic terminal identity has no harness Monitor and is treated like no session id. */
export function heartbeatRequiredSessionId(sessionId: string | null): string | null {
  return sessionId !== null && !isOperatorSession(sessionId) ? sessionId : null
}

export function heartbeatRequirementDecision(
  input: HeartbeatRequirementInput,
): HeartbeatRequirementDecision {
  const sessionId = heartbeatRequiredSessionId(input.sessionId)
  if (sessionId === null || input.armed !== false) {
    return { kind: 'allow' }
  }
  if (input.point === 'close-out' && !input.liveWork) return { kind: 'allow' }
  return {
    kind: 'refuse',
    message: renderRefusal(
      refusal('session.heartbeat-unarmed', `no heartbeat is armed for session ${sessionId}`, [
        { kind: 'edit', text: input.armCommand },
        overrideRemedy(HEARTBEAT_REQUIRED_REFUSAL_CODE),
      ]),
    ),
  }
}
