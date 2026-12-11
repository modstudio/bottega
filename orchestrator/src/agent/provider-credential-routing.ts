// concern: provider credential routing adapter
/** Gathers project and credential metadata once before a routing pass. */

import { credentialIdentityPath } from '../../../shared/credential.ts'
import { providerProjectRequiredRefusal, runtimeConfigValue } from '../config-store/runtime.ts'
import { type Project, projectAt } from '../project/projects.ts'
import { AGENTS } from './agent-registry.ts'

type CredentialRouteFact = { status: 'resolved' } | { status: 'refused'; refusal: string }

export async function providerCredentialRouting(project: Project | null) {
  const providers = [
    ...new Set(Object.values(AGENTS).flatMap((agent) => (agent.provider ? [agent.provider] : []))),
  ]
  const entries = await Promise.all(
    providers.map(async (provider) => {
      try {
        if (!project) throw new Error(providerProjectRequiredRefusal())
        await runtimeConfigValue(
          credentialIdentityPath(provider, null, 'api-key'),
          { project: project.name },
          { credentialPreference: true },
        )
        return [provider, { status: 'resolved' as const }] as const
      } catch (error) {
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
