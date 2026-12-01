// concern: record-tunnel
/** Pure identities for the supervised record tunnel. */

import { RECORD_TUNNEL_SCHEDULE_LABEL, SYSTEMD_UNITS } from './schedule-policy.ts'

/** Return the supervised record tunnel unit identity for the host platform. */
export function recordTunnelUnitName(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? SYSTEMD_UNITS[RECORD_TUNNEL_SCHEDULE_LABEL][0]!
    : RECORD_TUNNEL_SCHEDULE_LABEL
}
