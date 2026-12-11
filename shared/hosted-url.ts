import type { ConfigEnvironment } from './config-directory.ts'
import { readMachineValue } from './machine-config.ts'

/** Resolve the normalized hosted hub address from its one machine-config owner. */
export function resolveHostedUrl(environment: ConfigEnvironment = process.env): string | undefined {
  return readMachineValue('hub.url', environment).trim() || undefined
}
