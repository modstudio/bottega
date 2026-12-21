// concern: github-token
/** Resolves the credential environment used by GitHub repository child processes. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import { githubRepository } from '../../../shared/github-repository.ts'
import {
  type OptionalConfigResolution,
  type ProjectConfigTarget,
  runtimeConfigInputForTarget,
  runtimeOptionalConfigValue,
} from '../config-store/runtime.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { GITHUB_TOKEN_PATH } from './github-token-path.ts'

export type GitHubCredentialResolver = (
  path: string,
  project?: ProjectConfigTarget | null,
) => Promise<OptionalConfigResolution>
export type GitHubTokenEnvironment = Readonly<Partial<Record<'GH_TOKEN', string>>>

/** The runtime config reader scoped to the target's registered name or declared space. */
export function defaultGitHubCredentialResolver(
  read: typeof runtimeOptionalConfigValue = runtimeOptionalConfigValue,
): GitHubCredentialResolver {
  return (path, target) => read(path, runtimeConfigInputForTarget(target))
}

function githubTokenPath(owner?: string): string {
  return owner === undefined
    ? GITHUB_TOKEN_PATH
    : credentialIdentityPath('github', owner.toLowerCase(), 'token')
}

function githubTokenOrderDecision(
  owner: OptionalConfigResolution,
  general: OptionalConfigResolution,
): GitHubTokenEnvironment {
  if (owner.state === 'resolved') return { GH_TOKEN: owner.value }
  if (general.state === 'resolved') return { GH_TOKEN: general.value }
  return {}
}

const memoized = new WeakMap<
  GitHubCredentialResolver,
  Map<string, Promise<Record<string, string>>>
>()

function githubTokenMemoKey(owner: string, project: ProjectConfigTarget | null | undefined) {
  return `${owner}\0${project ? (project.recordId ?? project.name) : ''}`
}

async function resolveGitHubTokenEnvironment(
  owner: string,
  project: ProjectConfigTarget | null | undefined,
  resolve: GitHubCredentialResolver,
): Promise<Record<string, string>> {
  const ownerResult = await resolve(githubTokenPath(owner), project)
  if (ownerResult.state === 'resolved') return { GH_TOKEN: ownerResult.value }
  return githubTokenOrderDecision(ownerResult, await resolve(githubTokenPath(), project))
}

/** Prefer an owner-scoped token, then the general token, and otherwise leave gh sign-in alone. */
export function githubTokenEnvironment(
  owner: string,
  project?: ProjectConfigTarget | null,
  resolve: GitHubCredentialResolver = defaultGitHubCredentialResolver(),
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
  project?: ProjectConfigTarget | null,
  readRemote: GitRemoteReader = readOriginRemote,
  resolve: GitHubCredentialResolver = defaultGitHubCredentialResolver(),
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
