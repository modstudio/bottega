// concern: environment switches pinned before an SRT worker HOME or store view changes

import {
  HUB_DATABASE_ENV,
  resolveHubDatabase,
  type StateEnvironment,
} from '../../../shared/state-directory.ts'

/** Pin operator state before a worker's isolated HOME changes implicit resolution. */
export function workerStateEnvironment(environment: StateEnvironment): Record<string, string> {
  return { [HUB_DATABASE_ENV]: resolveHubDatabase(environment) }
}
