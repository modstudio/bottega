// concern: board-watch
/** Pure identities for the supervised board watcher. */

import { BOARD_WATCH_SCHEDULE_LABEL, SYSTEMD_UNITS } from './schedule-policy.ts'

/** Return the supervised board watcher unit identity for the host platform. */
export function boardWatchUnitName(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? SYSTEMD_UNITS[BOARD_WATCH_SCHEDULE_LABEL][0]!
    : BOARD_WATCH_SCHEDULE_LABEL
}
