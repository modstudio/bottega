import { startBoundedSync } from '../../../shared/bounded-process.ts'
// concern: project-visibility
/** Verifies a stored repository-visibility declaration against its forge. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type RepositoryVisibility,
  repositoryVisibility,
} from '../../../shared/repository-visibility.ts'
import type { GitHubTokenEnvironment } from '../config/github-token.ts'

export type ForgeVisibilityLookup = (repository: string) => {
  exitCode: number
  stdout: string
  stderr: string
}

type GhSpawn = (argv: string[]) => {
  exitCode: number
  stdout: { toString(): string }
  stderr: { toString(): string }
}

/** Forge lookup whose failure result retains the project-set remedy path. */
export function githubForgeVisibilityLookup(
  repository: string,
  spawn: GhSpawn = (argv) => startBoundedSync(argv, { budget: 'gh' }),
  githubEnvironment: GitHubTokenEnvironment = {},
): ReturnType<ForgeVisibilityLookup> {
  try {
    const result =
      Object.keys(githubEnvironment).length === 0
        ? spawn(['gh', 'repo', 'view', repository, '--json', 'visibility'])
        : startBoundedSync(['gh', 'repo', 'view', repository, '--json', 'visibility'], {
            budget: 'gh',
            env: { ...process.env, ...githubEnvironment },
          })
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  } catch (error) {
    return { exitCode: 127, stdout: '', stderr: String(error) }
  }
}

/** Parse the visibility value returned by GitHub's JSON response. */
function forgeVisibility(value: string): RepositoryVisibility | null {
  try {
    const parsed = JSON.parse(value) as { visibility?: unknown }
    return repositoryVisibility(
      typeof parsed.visibility === 'string' ? parsed.visibility.toLowerCase() : parsed.visibility,
    )
  } catch {
    return null
  }
}

export function assertForgeVisibility(input: {
  project: string
  repository: string
  declared: RepositoryVisibility
  lookup: ForgeVisibilityLookup
}): void {
  const result = input.lookup(input.repository)
  if (result.exitCode !== 0) {
    throw new Error(
      `${input.project}: could not verify repository visibility for ${input.repository}: ${result.stderr.trim() || `gh exited ${result.exitCode}`}\n` +
        `cleared by: restore gh access, then retry ${PLATFORM_SLUG} project set ${input.project} --settings '{"visibility":"${input.declared}"}'`,
    )
  }
  const actual = forgeVisibility(result.stdout)
  if (!actual) {
    throw new Error(
      `${input.project}: forge returned no public or private visibility for ${input.repository}\n` +
        `cleared by: verify with gh repo view ${input.repository} --json visibility, then retry the project update`,
    )
  }
  if (actual !== input.declared) {
    throw new Error(
      `${input.project}: declared repository visibility ${input.declared} does not match forge visibility ${actual} for ${input.repository}\n` +
        `cleared by: set visibility to ${actual}, or change the forge visibility before retrying`,
    )
  }
}
