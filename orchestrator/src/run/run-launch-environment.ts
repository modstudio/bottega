// concern: run launch environment
/** Resolves use-time credentials before a worker launch can reach its spawn path. */

import type { Agent } from '../agent/agents.ts'
import {
  type ClaudeOAuthResolver,
  type ClaudeOAuthResolutionOptions,
  claudeOAuthTokenEnvironment,
} from '../agent/claude-oauth-token.ts'
import { endpointApiKeyForProject } from '../agent/endpoint-api-key.ts'

type RunLaunchEnvironmentDependencies = {
  resolveClaudeOAuth?: ClaudeOAuthResolver
  claudeResolutionOptions?: ClaudeOAuthResolutionOptions
}

/** Build the credential-bearing part of one run's child environment. */
export async function resolveRunLaunchEnvironment(
  agent: Agent,
  inherited: Record<string, string> | undefined,
  resolveEndpoint: () => Promise<Record<string, string>>,
  project: Parameters<typeof endpointApiKeyForProject>[1],
  dependencies: RunLaunchEnvironmentDependencies = {},
): Promise<Record<string, string>> {
  return {
    ...(inherited ?? {}),
    ...(await resolveEndpoint()),
    ...(await claudeOAuthTokenEnvironment(
      agent,
      project,
      dependencies.resolveClaudeOAuth,
      dependencies.claudeResolutionOptions,
    )),
  }
}

/** Prepare endpoint credentials before the run claim, then resolve them only at launch. */
export async function prepareRunLaunchEnvironment(
  agent: Agent,
  project: Parameters<typeof endpointApiKeyForProject>[1],
) {
  const endpoint = await endpointApiKeyForProject(agent, project)
  return {
    ...endpoint,
    resolveEnvironment: (inherited: Record<string, string> | undefined) =>
      resolveRunLaunchEnvironment(agent, inherited, endpoint.resolve, project),
  }
}
