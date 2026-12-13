// concern: claude-oauth-token
/** Resolves the Claude Code worker token at use time and exposes it only as child environment. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { replacementConfigPath } from '../../../shared/config-path-replacements.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import { RUN_RETRY_REMEDY } from '../../../shared/record-remedies.ts'
import {
  classifySecretResolutionFailure,
  secretResolutionFailure,
} from '../../../shared/secret-resolution-failure.ts'
import {
  type OptionalConfigResolution,
  type ProjectConfigTarget as ProjectCredentialTarget,
  runtimeOptionalConfigValue,
} from '../config-store/runtime.ts'
import {
  decideSecretResolutionRetry,
  SECRET_RESOLUTION_MAX_ATTEMPTS,
} from './secret-resolution-retry.ts'
import { workerHarnessName } from './worker-launch-env.ts'

export const CLAUDE_OAUTH_IDENTITY = {
  provider: 'anthropic',
  name: null,
  type: 'oauth-token',
} as const
export const CLAUDE_OAUTH_ENV_NAME = 'CLAUDE_CODE_OAUTH_TOKEN'

export function claudeOAuthCredentialSetCommand(): string {
  const { provider, name, type } = CLAUDE_OAUTH_IDENTITY
  return `${PLATFORM_SLUG} config set ${replacementConfigPath(credentialIdentityPath(provider, name, type))} --account`
}

export type ClaudeOAuthResolver = (
  path: string,
  project?: ProjectCredentialTarget | null,
) => Promise<OptionalConfigResolution>

const resolveClaudeOAuthConfig: ClaudeOAuthResolver = (path, project) =>
  runtimeOptionalConfigValue(path, { project: project?.name })

export type ClaudeOAuthResolutionOptions = {
  sleep?: (delayMs: number) => Promise<void>
  random?: () => number
  exhaustedRetryCommand?: string
}

async function resolveClaudeOAuthToken(
  project: ProjectCredentialTarget | null | undefined,
  resolver: ClaudeOAuthResolver = resolveClaudeOAuthConfig,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= SECRET_RESOLUTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await resolver(
        credentialIdentityPath(
          CLAUDE_OAUTH_IDENTITY.provider,
          CLAUDE_OAUTH_IDENTITY.name,
          CLAUDE_OAUTH_IDENTITY.type,
        ),
        project,
      )
      return result.state === 'resolved' ? result.value : undefined
    } catch (error) {
      const retry = decideSecretResolutionRetry(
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
      if (failure) {
        const { provider, name, type } = CLAUDE_OAUTH_IDENTITY
        const path = replacementConfigPath(credentialIdentityPath(provider, name, type))
        throw new Error(`${path} could not be resolved: ${failure}`)
      }
      throw error
    }
  }
}

export async function resolveClaudeOAuthTokenForHarness(
  harness: string,
  project?: ProjectCredentialTarget | null,
  resolver: ClaudeOAuthResolver = resolveClaudeOAuthConfig,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<string | undefined> {
  if (harness !== 'claude-code') return undefined
  return resolveClaudeOAuthToken(project, resolver, options)
}

export async function claudeOAuthTokenEnvironment(
  agent: { name: string; harness?: string },
  project?: ProjectCredentialTarget | null,
  resolver: ClaudeOAuthResolver = resolveClaudeOAuthConfig,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<Record<string, string>> {
  const token = await resolveClaudeOAuthTokenForHarness(
    workerHarnessName(agent),
    project,
    resolver,
    options,
  )
  return token === undefined ? {} : { [CLAUDE_OAUTH_ENV_NAME]: token }
}
