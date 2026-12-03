// concern: github-token
/** Resolves the credential environment used by GitHub repository child processes. */

import type { CredentialIdentity } from '../../../shared/credential.ts'
import { githubRepository } from '../../../shared/github-repository.ts'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import type {
  OptionalCredentialResolution,
  ProjectCredentialTarget,
} from './credential-service.ts'
import { resolveOptionalCredential } from './credential-service.ts'

export type GitHubCredentialResolver = (
  identity: CredentialIdentity,
  project?: ProjectCredentialTarget | null,
) => Promise<OptionalCredentialResolution>
export type GitHubTokenEnvironment = Readonly<Partial<Record<'GH_TOKEN', string>>>

export function githubTokenIdentity(owner?: string): CredentialIdentity {
  return { provider: 'github', name: owner?.toLowerCase() ?? null, type: 'token' }
}

export function githubTokenOrderDecision(
  owner: OptionalCredentialResolution,
  general: OptionalCredentialResolution,
): GitHubTokenEnvironment {
  if (owner.state === 'resolved') return { GH_TOKEN: owner.value }
  if (general.state === 'resolved') return { GH_TOKEN: general.value }
  return {}
}

const memoized = new Map<string, Promise<Record<string, string>>>()

async function resolveGitHubTokenEnvironment(
  owner: string,
  project: ProjectCredentialTarget | null | undefined,
  resolve: GitHubCredentialResolver,
): Promise<Record<string, string>> {
  const ownerResult = await resolve(githubTokenIdentity(owner), project)
  if (ownerResult.state === 'resolved') return { GH_TOKEN: ownerResult.value }
  return githubTokenOrderDecision(ownerResult, await resolve(githubTokenIdentity(), project))
}

/** Prefer an owner-scoped token, then the general token, and otherwise leave gh sign-in alone. */
export function githubTokenEnvironment(
  owner: string,
  project?: ProjectCredentialTarget | null,
  resolve: GitHubCredentialResolver = resolveOptionalCredential,
): Promise<GitHubTokenEnvironment> {
  const normalized = owner.toLowerCase()
  if (resolve !== resolveOptionalCredential)
    return resolveGitHubTokenEnvironment(normalized, project, resolve)
  const existing = memoized.get(normalized)
  if (existing) return existing
  const pending = resolveGitHubTokenEnvironment(normalized, project, resolve)
  memoized.set(normalized, pending)
  pending.catch(() => memoized.delete(normalized))
  return pending
}

export async function githubTokenEnvironmentForRepository(
  cwd: string,
  project?: ProjectCredentialTarget | null,
): Promise<GitHubTokenEnvironment> {
  const remote = startBoundedSync(['git', 'remote', 'get-url', 'origin'], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (remote.exitCode !== 0) return {}
  const owner = githubOwner(remote.stdout.trim())
  return owner ? githubTokenEnvironment(owner, project) : {}
}

export function githubOwner(remote: string | null): string | null {
  return githubRepository(remote)?.split('/', 1)[0] ?? null
}
