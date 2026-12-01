// concern: claude-oauth-token
/** Resolves the Claude Code worker token at use time and exposes it only as child environment. */

import { readEnvValuesWithHosted } from '../../../shared/env-source.ts'
import { RUN_RETRY_REMEDY } from '../../../shared/record-remedies.ts'
import { resolveSecretWithRetry } from './secret-resolution-retry.ts'
import { workerHarnessName } from './worker-launch-env.ts'

export const CLAUDE_OAUTH_SECRET_NAME = 'claude-oauth-token'
export const CLAUDE_OAUTH_ENV_NAME = 'CLAUDE_CODE_OAUTH_TOKEN'

export type ClaudeOAuthResolutionOptions = {
  sleep?: (delayMs: number) => Promise<void>
  random?: () => number
  exhaustedRetryCommand?: string
}

/** Resolve the sealed token with the endpoint credential's bounded transient retry policy. */
export async function resolveClaudeOAuthToken(
  resolver: typeof readEnvValuesWithHosted = readEnvValuesWithHosted,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<string | undefined> {
  return resolveSecretWithRetry({
    name: CLAUDE_OAUTH_SECRET_NAME,
    refusalPrefix: `${CLAUDE_OAUTH_SECRET_NAME} could not be resolved`,
    resolver,
    sleep: options.sleep ?? Bun.sleep,
    random: options.random ?? Math.random,
    exhaustedRetryCommand: options.exhaustedRetryCommand ?? RUN_RETRY_REMEDY,
  })
}

/** The sole harness gate for use of the sealed Claude OAuth token. */
export async function resolveClaudeOAuthTokenForHarness(
  harness: string,
  resolver: typeof readEnvValuesWithHosted = readEnvValuesWithHosted,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<string | undefined> {
  if (harness !== 'claude-code') return undefined
  return resolveClaudeOAuthToken(resolver, options)
}

/** Only Claude Code workers receive the token; an absent token preserves interactive login. */
export async function claudeOAuthTokenEnvironment(
  agent: { name: string; harness?: string },
  resolver: typeof readEnvValuesWithHosted = readEnvValuesWithHosted,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<Record<string, string>> {
  const token = await resolveClaudeOAuthTokenForHarness(workerHarnessName(agent), resolver, options)
  return token === undefined ? {} : { [CLAUDE_OAUTH_ENV_NAME]: token }
}
