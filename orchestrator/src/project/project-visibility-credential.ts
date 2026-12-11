// concern: project visibility credential
/** Resolves the owner-scoped GitHub environment used by project visibility verification. */

import type { ProjectConfigTarget as ProjectCredentialTarget } from '../config-store/runtime.ts'
import { githubTokenEnvironment } from '../config/github-token.ts'
import { type ForgeVisibilityLookup, githubForgeVisibilityLookup } from './project-visibility.ts'

export async function projectVisibilityLookup(
  repository: string | null,
  project: ProjectCredentialTarget,
): Promise<ForgeVisibilityLookup | undefined> {
  if (!project.settings.visibility) return undefined
  const owner = repository?.split('/', 1)[0]
  if (!owner) return undefined
  const environment = await githubTokenEnvironment(owner, project)
  return (value) => githubForgeVisibilityLookup(value, undefined, environment)
}
