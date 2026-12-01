// concern: run launch environment
/** Resolves use-time credentials before a worker launch can reach its spawn path. */

import type { readEnvValuesWithHosted } from '../../../shared/env-source.ts'
import type { Agent } from '../agent/agents.ts'
import {
  type ClaudeOAuthResolutionOptions,
  claudeOAuthTokenEnvironment,
} from '../agent/claude-oauth-token.ts'

type RunLaunchEnvironmentDependencies = {
  resolveSecret?: typeof readEnvValuesWithHosted
  claudeResolutionOptions?: ClaudeOAuthResolutionOptions
}

/** Build the credential-bearing part of one run's child environment. */
export async function resolveRunLaunchEnvironment(
  agent: Agent,
  inherited: Record<string, string> | undefined,
  resolveEndpoint: () => Promise<Record<string, string>>,
  dependencies: RunLaunchEnvironmentDependencies = {},
): Promise<Record<string, string>> {
  return {
    ...(inherited ?? {}),
    ...(await resolveEndpoint()),
    ...(await claudeOAuthTokenEnvironment(
      agent,
      dependencies.resolveSecret,
      dependencies.claudeResolutionOptions,
    )),
  }
}
