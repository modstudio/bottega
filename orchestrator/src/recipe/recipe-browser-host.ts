// concern: recipe lifecycle machine context
/** Resolves machine-owned variables shared by every recipe lifecycle entry point. */

import { storedMachineNames } from '../../../shared/machine-config.ts'

/** The host a machine without a stored short name serves browser-reachable services on. */
export const LOCAL_BROWSER_HOST = 'localhost'

export function recipeBrowserHost(
  environment: Record<string, string | undefined> = process.env,
): string {
  return storedMachineNames(environment)?.shortName ?? LOCAL_BROWSER_HOST
}
