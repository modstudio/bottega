// concern: recipe lifecycle machine context
/** Resolves machine-owned variables shared by every recipe lifecycle entry point. */

import { storedMachineNames } from '../../../shared/machine-config.ts'

export function recipeBrowserHost(
  environment: Record<string, string | undefined> = process.env,
): string {
  const names = storedMachineNames(environment)
  if (names) return names.shortName
  throw new Error('this machine has no stored short name; join it to a record space, then retry')
}
