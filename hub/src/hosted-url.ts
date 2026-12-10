import type { ConfigEnvironment } from '../../shared/config-directory.ts'
import { readMachineValue } from '../../shared/machine-config.ts'

/** Resolve the hosted hub address from machine configuration. */
export function resolveHostedUrl(
  environment: ConfigEnvironment = process.env,
): string | undefined {
  return readMachineValue('hub.url', environment) || undefined
}
