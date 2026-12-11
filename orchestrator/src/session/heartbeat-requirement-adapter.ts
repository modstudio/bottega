// concern: session heartbeat requirement facts
/** Gathers runtime heartbeat facts for the pure session requirement decision. */

import { heartbeatArmCommand, observeHeartbeatArmed } from './heartbeat-process-observer.ts'
import {
  type HeartbeatRequirementInput,
  heartbeatRequiredSessionId,
} from './heartbeat-requirement-decision.ts'
import { readHeartbeatStartMarkerAgeMs } from './heartbeat-start-marker.ts'

export function gatherHeartbeatRequirementInput(
  sessionId: string | null,
  point: HeartbeatRequirementInput['point'],
  liveWork: boolean,
): HeartbeatRequirementInput {
  const heartbeatSession = heartbeatRequiredSessionId(sessionId)
  return {
    sessionId: heartbeatSession,
    armed: heartbeatSession ? observeHeartbeatArmed(heartbeatSession) : null,
    markerAgeMs: heartbeatSession ? readHeartbeatStartMarkerAgeMs(heartbeatSession) : null,
    point,
    liveWork,
    armCommand: heartbeatSession ? heartbeatArmCommand(heartbeatSession) : '',
  }
}
