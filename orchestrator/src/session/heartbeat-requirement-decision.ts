// concern: session heartbeat requirement
/** Decides whether a session may dispatch or close out without an armed heartbeat. */

import { isOperatorSession } from '../../../shared/caller-classification.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'

export const HEARTBEAT_REQUIRED_REFUSAL_CODE = 'session.heartbeat-unarmed' as const

export type HeartbeatRequirementDecision =
  | { kind: 'allow'; consumeStartMarker?: true }
  | { kind: 'refuse'; message: string }

export type HeartbeatRequirementInput = {
  sessionId: string | null
  armed: boolean | null
  markerAgeMs: number | null
  point: 'dispatch' | 'close-out'
  liveWork: boolean
  armCommand: string
}

const HEARTBEAT_START_MARKER_MAX_AGE_MS = 15 * 60 * 1_000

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
  if (
    input.markerAgeMs !== null &&
    input.markerAgeMs >= 0 &&
    input.markerAgeMs <= HEARTBEAT_START_MARKER_MAX_AGE_MS
  ) {
    return input.point === 'dispatch'
      ? { kind: 'allow', consumeStartMarker: true }
      : { kind: 'allow' }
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
