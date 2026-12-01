// concern: claude-oauth-token
/** Resolves the Claude Code worker token at use time and exposes it only as child environment. */

import { readEnvValuesWithHosted } from '../../../shared/env-source.ts'
import { RUN_RETRY_REMEDY } from '../../../shared/record-remedies.ts'
import {
  classifySecretResolutionFailure,
  secretResolutionFailure,
} from '../../../shared/secret-resolution-failure.ts'
import {
  decideEndpointApiKeyRetry,
  ENDPOINT_API_KEY_RESOLUTION_MAX_ATTEMPTS,
} from './endpoint-api-key.ts'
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
  for (let attempt = 1; attempt <= ENDPOINT_API_KEY_RESOLUTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return (await resolver([CLAUDE_OAUTH_SECRET_NAME]))[CLAUDE_OAUTH_SECRET_NAME]
    } catch (error) {
      const retry = decideEndpointApiKeyRetry(
        classifySecretResolutionFailure(error),
        attempt,
        (options.random ?? Math.random)(),
      )
      if (retry.retry) {
        await (options.sleep ?? Bun.sleep)(retry.delayMs)
        continue
      }
      const failure = secretResolutionFailure(error, {
        ...(retry.retriesExhausted
          ? { exhaustedRetryCommand: options.exhaustedRetryCommand ?? RUN_RETRY_REMEDY }
          : {}),
      })
      if (failure) throw new Error(`${CLAUDE_OAUTH_SECRET_NAME} could not be resolved: ${failure}`)
      throw error
    }
  }
}

/** Only Claude Code workers receive the token; an absent token preserves interactive login. */
export async function claudeOAuthTokenEnvironment(
  agent: { name: string; harness?: string },
  resolver: typeof readEnvValuesWithHosted = readEnvValuesWithHosted,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<Record<string, string>> {
  if (workerHarnessName(agent) !== 'claude-code') return {}
  const token = await resolveClaudeOAuthToken(resolver, options)
  return token === undefined ? {} : { [CLAUDE_OAUTH_ENV_NAME]: token }
}
