// concern: recipe lifecycle machine context
/** Resolves machine-owned variables shared by every recipe lifecycle entry point. */

import { readMachineValue } from '../../../shared/machine-config.ts'

export function recipeBrowserHost(
  environment: Record<string, string | undefined> = process.env,
): string {
  return readMachineValue('machine.browser_host', environment)
}
