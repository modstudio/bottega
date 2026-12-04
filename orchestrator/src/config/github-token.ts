// concern: github-token
/** Resolves the credential environment used by GitHub repository child processes. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { githubRepository } from '../../../shared/github-repository.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import type {
  CredentialLookupIdentity,
  OptionalCredentialResolver,
  OptionalCredentialResolution,
  ProjectCredentialTarget,
} from './credential-service.ts'
import { resolveOptionalCredential } from './credential-service.ts'

export type GitHubCredentialResolver = OptionalCredentialResolver
export type GitHubTokenEnvironment = Readonly<Partial<Record<'GH_TOKEN', string>>>
export const GITHUB_TOKEN_PATH = 'github/token'

export function githubTokenIdentity(owner?: string): CredentialLookupIdentity {
  return { provider: 'github', name: owner?.toLowerCase() ?? null, type: 'token' }
}

function githubTokenOrderDecision(
  owner: OptionalCredentialResolution,
  general: OptionalCredentialResolution,
): GitHubTokenEnvironment {
  if (owner.state === 'resolved') return { GH_TOKEN: owner.value }
  if (general.state === 'resolved') return { GH_TOKEN: general.value }
  return {}
}

const memoized = new WeakMap<
  GitHubCredentialResolver,
  Map<string, Promise<Record<string, string>>>
>()

function githubTokenMemoKey(owner: string, project: ProjectCredentialTarget | null | undefined) {
  return `${owner}\0${project ? (project.recordId ?? project.name) : ''}`
}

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
  let resolverMemo = memoized.get(resolve)
  if (!resolverMemo) {
    resolverMemo = new Map()
    memoized.set(resolve, resolverMemo)
  }
  const key = githubTokenMemoKey(normalized, project)
  const existing = resolverMemo.get(key)
  if (existing) return existing
  const pending = resolveGitHubTokenEnvironment(normalized, project, resolve)
  resolverMemo.set(key, pending)
  pending.catch(() => resolverMemo.delete(key))
  return pending
}

export async function githubTokenEnvironmentForRepository(
  cwd: string,
  project?: ProjectCredentialTarget | null,
  readRemote: GitRemoteReader = readOriginRemote,
  resolve: GitHubCredentialResolver = resolveOptionalCredential,
): Promise<GitHubTokenEnvironment> {
  const remote = readRemote(cwd)
  if (remote.exitCode !== 0) return {}
  const owner = githubOwner(remote.stdout.toString().trim())
  return owner ? githubTokenEnvironment(owner, project, resolve) : {}
}

type GitRemoteReader = (cwd: string) => {
  exitCode: number
  stdout: { toString(): string }
}

function readOriginRemote(cwd: string): ReturnType<GitRemoteReader> {
  return startBoundedSync(['git', 'remote', 'get-url', 'origin'], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
}

function githubOwner(remote: string | null): string | null {
  return githubRepository(remote)?.split('/', 1)[0] ?? null
}
