import { RECORD_API_ORIGIN } from './brand.ts'
import type { ConfigEnvironment } from './config-directory.ts'
import { readMachineValue } from './machine-config.ts'

/** Resolve only an endpoint explicitly chosen by this install. */
function configuredRecordApiUrl(env: ConfigEnvironment = process.env): string | undefined {
  return readMachineValue('record.api_url', env)
}

/** Resolve the address to call, using the production record when none was configured. */
export function resolveRecordApiUrl(env: ConfigEnvironment = process.env): string {
  return configuredRecordApiUrl(env)?.trim() || RECORD_API_ORIGIN
}

/** Resolve the normalized origin used to pin an install to its hosted record. */
export function resolvedRecordOrigin(env: ConfigEnvironment = process.env): string {
  return new URL(resolveRecordApiUrl(env)).origin
}

/** Whether a non-empty hosted record endpoint is configured. */
export function recordApiConfigured(env: ConfigEnvironment = process.env): boolean {
  return Boolean(configuredRecordApiUrl(env)?.trim())
}
