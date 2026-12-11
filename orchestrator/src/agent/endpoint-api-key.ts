// concern: endpoint-api-key
/** Decides endpoint authentication from an agent's stored reference and resolves that reference at launch. */

import { ConfigValueMissingError, configSetRemedy } from '../../../shared/config-store-read.ts'
import { credentialPayerFromScope } from '../../../shared/credential-resolution.ts'
import { RUN_RETRY_REMEDY } from '../../../shared/record-remedies.ts'
import { secretResolutionFailure } from '../../../shared/secret-resolution-failure.ts'
import { renderRefusal, uncodedRefusal } from '../../../shared/refusal.ts'
import {
  type ProjectConfigTarget as ProjectCredentialTarget,
  runtimeConfigValue,
  runtimeConfigValueText,
} from '../config-store/runtime.ts'
import type { ConfigReadSelectors, ResolvedConfig } from '../config-store/service.ts'
import type { EffectiveBillingKey } from '../failure/failure.ts'
import type { ProjectAgentKeys } from '../project/project-agent-keys.ts'
import type { CredentialPayment } from '../run/run-credential-claim.ts'
import { resolveSecretWithRetry } from './secret-resolution-retry.ts'

type EndpointKeyRow = {
  baseUrl?: string | null
  apiKeySecret?: string | null
  provider?: string | null
}

function providerProjectRequiredRefusal(): string {
  return renderRefusal(
    uncodedRefusal('provider-backed agent requires a registered project', {
      kind: 'edit',
      text: 'run the command from a registered project',
    }),
  )
}

type EndpointConfigDependencies = {
  readValue?(
    path: string,
    input?: { project?: string },
    selectors?: ConfigReadSelectors,
  ): Promise<ResolvedConfig>
  readText?(path: string, input?: { project?: string }): Promise<string>
}

const endpointConfigDependencies: EndpointConfigDependencies = {
  readValue: runtimeConfigValue,
  readText: runtimeConfigValueText,
}

function requiredConfigDependency<Key extends keyof EndpointConfigDependencies>(
  dependencies: EndpointConfigDependencies,
  key: Key,
): NonNullable<EndpointConfigDependencies[Key]> {
  const dependency = dependencies[key]
  if (!dependency) throw new Error(`endpoint config dependency ${key} is missing`)
  return dependency
}

export type EndpointApiKeyLaunch<T extends EndpointKeyRow> = {
  row: T
  key: EffectiveBillingKey
  resolve(): Promise<Record<string, string>>
  credential: CredentialPayment | null
}

/** Pure policy: a project mapping replaces only the matching agent secret reference. */
export function decideEffectiveEndpointApiKey(
  agentSecretName: string | null | undefined,
  project?: { name: string; settings: { agentKeys?: ProjectAgentKeys } } | null,
): EffectiveBillingKey {
  const agentSecret = agentSecretName?.trim() || null
  if (!agentSecret) return { secretName: null, source: 'agent', projectName: null }
  const projectSecret = project?.settings.agentKeys?.[agentSecret]
  return projectSecret
    ? { secretName: projectSecret, source: 'project', projectName: project.name }
    : { secretName: agentSecret, source: 'agent', projectName: null }
}

/** Prepare one run's endpoint row and project-aware refusal context without resolving a value. */
export function effectiveEndpointApiKeyForRun<T extends EndpointKeyRow>(
  row: T,
  project?: { name: string; settings: { agentKeys?: ProjectAgentKeys } } | null,
  resolutionOptions: Parameters<typeof resolveEndpointApiKeyEnv>[1] = {},
  dependencies: EndpointConfigDependencies = endpointConfigDependencies,
): {
  row: T
  key: EffectiveBillingKey
  resolve(): Promise<Record<string, string>>
} {
  const key = decideEffectiveEndpointApiKey(row.apiKeySecret, project)
  const effectiveRow = { ...row, apiKeySecret: key.secretName }
  const options =
    key.source === 'project'
      ? { projectSecret: { project: project!.name, agentSecret: row.apiKeySecret!.trim() } }
      : {}
  return {
    row: effectiveRow,
    key,
    resolve: () =>
      resolveEndpointApiKeyEnv(
        effectiveRow,
        {
          project: project?.name,
          ...options,
          ...resolutionOptions,
        },
        dependencies,
      ),
  }
}

/** Choose the provider credential path before the legacy named-secret path. */
export async function endpointApiKeyForProject<T extends EndpointKeyRow>(
  row: T,
  project: ProjectCredentialTarget | null | undefined,
  dependencies: EndpointConfigDependencies = endpointConfigDependencies,
  legacyResolutionOptions: Parameters<typeof resolveEndpointApiKeyEnv>[1] = {},
): Promise<EndpointApiKeyLaunch<T>> {
  const provider = row.provider?.trim()
  if (!provider)
    return {
      ...effectiveEndpointApiKeyForRun(row, project, legacyResolutionOptions, dependencies),
      credential: null,
    }
  if (!project) throw new Error(providerProjectRequiredRefusal())
  const path = `${provider}/api-key`
  const resolved = await requiredConfigDependency(dependencies, 'readValue')(
    path,
    { project: project.name },
    { credentialPreference: true },
  )
  const env = { OPENAI_API_KEY: resolved.value }
  return {
    row,
    key: { secretName: null, source: 'agent', projectName: null },
    resolve: async () => env,
    credential: {
      credentialId: resolved.id,
      payer: credentialPayerFromScope(resolved.scope),
      binding: resolved.projectId ? 'project' : 'space',
    },
  }
}

export type EndpointApiKeyDecision =
  | { ok: true; env: Record<string, string> }
  | { ok: false; refusal: string }

async function resolveNamedEndpointApiKey(
  name: string,
  resolver: (path: string) => Promise<string | undefined>,
  sleep: (delayMs: number) => Promise<void>,
  random: () => number,
  exhaustedRetryCommand: string,
): Promise<string | undefined> {
  return resolveSecretWithRetry({
    name,
    refusalPrefix: `agent endpoint API key ${name} could not be resolved`,
    resolver,
    sleep,
    random,
    exhaustedRetryCommand,
  })
}

/** Pure policy: preserve local endpoint auth unless the row explicitly names a resolved secret. */
export function decideEndpointApiKey(
  row: EndpointKeyRow,
  resolved: string | undefined,
): EndpointApiKeyDecision {
  const name = row.apiKeySecret?.trim() || null
  if (!name) return { ok: true, env: row.baseUrl ? { OPENAI_API_KEY: 'local' } : {} }
  if (resolved !== undefined) return { ok: true, env: { OPENAI_API_KEY: resolved } }
  return {
    ok: false,
    refusal:
      `agent endpoint API key ${name} could not be resolved\n` +
      `cleared by: ${configSetRemedy(name)}`,
  }
}

/** Pure rendering policy for a declared project secret that cannot be used. */
function projectEndpointApiKeyRefusal(input: {
  projectName: string
  agentSecretName: string
  projectSecretName: string
  cause?: string
}): string {
  return (
    `project ${input.projectName} maps agent secret ${input.agentSecretName} to project secret ${input.projectSecretName}, but ${input.projectSecretName} could not be resolved` +
    `${input.cause ? `: ${input.cause}` : ''}\n` +
    `cleared by: ${configSetRemedy(input.projectSecretName)}`
  )
}

/** Resolve only at launch; the plaintext is returned solely for the child environment. */
export async function resolveEndpointApiKeyEnv(
  row: EndpointKeyRow,
  options: {
    sleep?: (delayMs: number) => Promise<void>
    random?: () => number
    exhaustedRetryCommand?: string
    projectSecret?: { project: string; agentSecret: string }
    project?: string
  } = {},
  dependencies: EndpointConfigDependencies = endpointConfigDependencies,
): Promise<Record<string, string>> {
  const name = row.apiKeySecret?.trim() || null
  const resolve = (path: string) =>
    requiredConfigDependency(dependencies, 'readText')(path, { project: options.project })
  let resolved: string | undefined
  try {
    resolved = name
      ? await resolveNamedEndpointApiKey(
          name,
          resolve,
          options.sleep ?? Bun.sleep,
          options.random ?? Math.random,
          options.exhaustedRetryCommand ?? RUN_RETRY_REMEDY,
        )
      : undefined
  } catch (error) {
    if (!options.projectSecret) throw error
    throw new Error(
      projectEndpointApiKeyRefusal({
        projectName: options.projectSecret.project,
        agentSecretName: options.projectSecret.agentSecret,
        projectSecretName: name!,
        cause: String((error as Error)?.message ?? error),
      }),
    )
  }
  const decision = decideEndpointApiKey(row, resolved)
  if (!decision.ok) {
    if (options.projectSecret) {
      throw new Error(
        projectEndpointApiKeyRefusal({
          projectName: options.projectSecret.project,
          agentSecretName: options.projectSecret.agentSecret,
          projectSecretName: name!,
        }),
      )
    }
    throw new Error(decision.refusal)
  }
  return decision.env
}

export type EndpointApiKeyResolution =
  | { status: 'resolves' }
  | { status: 'unresolved' }
  | { status: 'could-not-check'; reason: string }

/** Check only whether a named secret resolves, without exposing its value to reporting callers. */
export async function endpointApiKeyResolves(
  name: string,
  project?: string,
  resolver: (path: string) => Promise<string | undefined> = (path) =>
    runtimeConfigValueText(path, { project }),
): Promise<EndpointApiKeyResolution> {
  try {
    return (await resolver(name)) !== undefined ? { status: 'resolves' } : { status: 'unresolved' }
  } catch (error) {
    if (error instanceof ConfigValueMissingError) return { status: 'unresolved' }
    const reason = secretResolutionFailure(error, { unreachableDiagnostic: null })
    if (!reason) throw error
    return { status: 'could-not-check', reason }
  }
}
