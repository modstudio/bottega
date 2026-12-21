// concern: claude-oauth-token
/** Resolves the Claude Code worker token at use time and exposes it only as child environment. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { replacementConfigPath } from '../../../shared/config-path-replacements.ts'
import { CREDENTIAL_SLUG_PATTERN, credentialIdentityPath } from '../../../shared/credential.ts'
import { accountValueSetCommand } from '../../../shared/credential-resolution.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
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

const CLAUDE_OAUTH_IDENTITY = {
  provider: 'anthropic',
  name: null,
  type: 'oauth-token',
} as const
export const CLAUDE_OAUTH_ENV_NAME = 'CLAUDE_CODE_OAUTH_TOKEN'

export type ClaudeTokenChoice =
  | { kind: 'named'; name: string; path: string }
  | { kind: 'project'; path: string }

const CLAUDE_TOKEN_NAME_MAX_LENGTH = 32

function projectClaudeTokenPath(): string {
  const { provider, name, type } = CLAUDE_OAUTH_IDENTITY
  return replacementConfigPath(credentialIdentityPath(provider, name, type))
}

/** Why a machine.claude_token name cannot select its own token path, or null when it can. */
function claudeTokenNameProblem(name: string, path: string): string | null {
  if (name.length > CLAUDE_TOKEN_NAME_MAX_LENGTH)
    return `the name is longer than ${CLAUDE_TOKEN_NAME_MAX_LENGTH} characters`
  if (!CREDENTIAL_SLUG_PATTERN.test(name))
    return 'the name must be lowercase letters and numbers joined by single hyphens'
  if (path === projectClaudeTokenPath()) return `${path} is the project token path`
  return null
}

export function claudeTokenChoice(settingValue: string): ClaudeTokenChoice {
  if (!settingValue) return { kind: 'project', path: projectClaudeTokenPath() }
  const path = credentialIdentityPath('claude-code', settingValue, 'token')
  const problem = claudeTokenNameProblem(settingValue, path)
  if (problem)
    throw new Error(
      `machine.claude_token ${settingValue} cannot name a token: ${problem}; choose another with ${PLATFORM_SLUG} config set machine.claude_token <name> --machine`,
    )
  return { kind: 'named', name: settingValue, path }
}

export function namedClaudeTokenMissing(name: string): string {
  return `${claudeTokenChoice(name).path} is not stored; machine.claude_token names ${name}; store it with ${namedClaudeTokenSetCommand(name)}`
}

export function namedClaudeTokenSetCommand(name: string): string {
  return accountValueSetCommand(claudeTokenChoice(name).path, 'token')
}

export function claudeOAuthCredentialSetCommand(): string {
  const { provider, name, type } = CLAUDE_OAUTH_IDENTITY
  return accountValueSetCommand(
    replacementConfigPath(credentialIdentityPath(provider, name, type)),
    'token',
  )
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
  tokenSetting?: string
}

function resolvedClaudeToken(
  result: OptionalConfigResolution,
  choice: ClaudeTokenChoice,
): string | undefined {
  if (result.state === 'resolved') return result.value
  if (choice.kind === 'named') throw new Error(namedClaudeTokenMissing(choice.name))
  return undefined
}

async function resolveClaudeOAuthToken(
  project: ProjectCredentialTarget | null | undefined,
  resolver: ClaudeOAuthResolver = resolveClaudeOAuthConfig,
  options: ClaudeOAuthResolutionOptions = {},
): Promise<string | undefined> {
  const choice = claudeTokenChoice(options.tokenSetting ?? readMachineValue('machine.claude_token'))
  for (let attempt = 1; attempt <= SECRET_RESOLUTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await resolver(choice.path, choice.kind === 'named' ? null : project)
      return resolvedClaudeToken(result, choice)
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
        throw new Error(`${choice.path} could not be resolved: ${failure}`)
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
