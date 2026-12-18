// concern: record-connection-env
/**
 * Owns the withheld record-connection variable names and refusal, plus the
 * child-env forward filter. Must not read values, homes, or the hosted record.
 */

import { RECORD_MIGRATE_SECRET_NAME } from '../../../shared/record-migrate-secret.ts'

export const RECORD_CONNECTION_ENV_NAMES = new Set([
  'BOTTEGA_RECORD_URL',
  RECORD_MIGRATE_SECRET_NAME,
])

export const RECORD_CONNECTION_WORKER_REFUSAL =
  'record database connections are withheld from workers; the architect session runs work that needs one'

const ALLOW_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'SSH_AUTH_SOCK',
])
const ALLOW_ENV_PREFIX = /^(LC_|XDG_|OPENAI_|XAI_|GROK_|GEMINI_|GOOGLE_|CODEX_|QWEN_|BOTTEGA_)/

/** Whether childEnv forwards this parent variable name into a vendor process. */
export function isForwardedChildEnvName(name: string): boolean {
  if (RECORD_CONNECTION_ENV_NAMES.has(name)) return false
  return ALLOW_ENV_EXACT.has(name) || ALLOW_ENV_PREFIX.test(name)
}

/** Return the parent environment values that may enter a vendor child process. */
export function forwardedChildEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && isForwardedChildEnvName(entry[0]),
    ),
  )
}

/** Withheld-class names that the child-env filter would still forward. */
export function withheldClassNamesForwardedFrom(envNames: readonly string[]): string[] {
  return envNames
    .filter((name) => RECORD_CONNECTION_ENV_NAMES.has(name) && isForwardedChildEnvName(name))
    .sort()
}
