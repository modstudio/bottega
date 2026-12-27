// concern: session heartbeat requirement facts
/** Gathers runtime heartbeat facts for the pure session requirement decision. */

import { heartbeatArmCommand, observeHeartbeatArmed } from './heartbeat-process-observer.ts'
import {
  type HeartbeatRequirementInput,
  heartbeatRequiredSessionId,
} from './heartbeat-requirement-decision.ts'

export function gatherHeartbeatRequirementInput(
  sessionId: string | null,
  liveWork: boolean,
): HeartbeatRequirementInput {
  const heartbeatSession = heartbeatRequiredSessionId(sessionId)
  return {
    sessionId: heartbeatSession,
    armed: heartbeatSession ? observeHeartbeatArmed(heartbeatSession) : null,
    liveWork,
    armCommand: heartbeatSession ? heartbeatArmCommand(heartbeatSession) : '',
  }
}
