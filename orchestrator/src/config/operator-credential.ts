// concern: operator-credential
/** Resolves Bottega's own project-bound operator credentials with explicit env overrides. */

import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError, configClient } from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { replacementConfigPath } from '../../../shared/config-path-replacements.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import type {
  OperatorCredentialDefinition,
  OperatorCredentialIdentity,
} from '../../../shared/operator-credentials.ts'
import { runtimeConfigValueText } from '../config-store/runtime.ts'
import { projectByName } from '../project/projects.ts'

type Dependencies = {
  env?: ConfigEnvironment
  resolve?: (
    identity: OperatorCredentialIdentity,
    signal?: AbortSignal,
  ) => Promise<string | undefined>
}

function platformProject() {
  const project = projectByName(PLATFORM_SLUG)
  if (!project) throw new Error(`no project ${PLATFORM_SLUG}`)
  return project
}

async function resolveStoredOperatorCredential(
  identity: OperatorCredentialIdentity,
  signal?: AbortSignal,
): Promise<string | undefined> {
  void configClient(process.env, hostedApiFetch, undefined, signal)
  const path = replacementConfigPath(
    credentialIdentityPath(identity.provider, identity.name, identity.type),
  )
  try {
    return await runtimeConfigValueText(path, { project: platformProject().name })
  } catch (error) {
    if (error instanceof ConfigValueMissingError) return undefined
    throw error
  }
}

/** Observe whether the platform project can resolve a credential from metadata. */
export function operatorCredentialPresent(
  definition: OperatorCredentialDefinition,
): Promise<boolean> {
  return resolveStoredOperatorCredential(definition.identity).then((value) => value !== undefined)
}

/** Prefer one explicit process variable, then open the platform project's typed credential. */
export async function resolveOperatorCredential(
  identity: OperatorCredentialIdentity,
  overrideVariable: string,
  signal?: AbortSignal,
  dependencies: Dependencies = {},
): Promise<string | undefined> {
  const override = (dependencies.env ?? process.env)[overrideVariable]
  if (override) return override
  try {
    return await (dependencies.resolve ?? resolveStoredOperatorCredential)(identity, signal)
  } catch (error) {
    if (error instanceof ConfigClientError && error.reason === 'not-configured') return undefined
    throw error
  }
}
