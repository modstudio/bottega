// concern: provider credential routing adapter
/** Gathers project and credential metadata once before a routing pass. */

import { ConfigClientError } from '../../../shared/config-client.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import { renderRefusal, uncodedRefusal } from '../../../shared/refusal.ts'
import { runtimeConfigValue } from '../config-store/runtime.ts'
import { type Project, projectAt } from '../project/projects.ts'
import { AGENTS } from './agent-registry.ts'

type CredentialRouteFact =
  | { status: 'resolved' }
  | { status: 'unknown' }
  | { status: 'refused'; refusal: string }

export function providerProjectRequiredRefusal(): string {
  return renderRefusal(
    uncodedRefusal('provider-backed agent requires a registered project', {
      kind: 'edit',
      text: 'run the command from a registered project',
    }),
  )
}

export async function providerCredentialRouting(
  project: Project | null,
  readValue: typeof runtimeConfigValue = runtimeConfigValue,
  providers: Iterable<string> = Object.values(AGENTS).flatMap((agent) =>
    agent.provider ? [agent.provider] : [],
  ),
) {
  const distinctProviders = [...new Set(providers)]
  const entries = await Promise.all(
    distinctProviders.map(async (provider) => {
      try {
        if (!project) throw new Error(providerProjectRequiredRefusal())
        await readValue(
          credentialIdentityPath(provider, null, 'api-key'),
          { project: project.name },
          { credentialPreference: true },
        )
        return [provider, { status: 'resolved' as const }] as const
      } catch (error) {
        if (error instanceof ConfigClientError)
          return [provider, { status: 'unknown' as const }] as const
        return [
          provider,
          { status: 'refused' as const, refusal: String((error as Error)?.message ?? error) },
        ] as const
      }
    }),
  )
  const facts = new Map<string, CredentialRouteFact>(entries)
  return { project, facts }
}

export async function providerCredentialRoutingAt(cwd: string) {
  return providerCredentialRouting(projectAt(cwd))
}
