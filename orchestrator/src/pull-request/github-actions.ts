// concern: GitHub Actions API
/** Owns the gh process port for Actions run listings and merge-queue GraphQL. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'

type ProcessResult = { exitCode: number; stdout: string; stderr: string }

function run(
  cwd: string,
  argv: string[],
  githubEnvironment: GitHubTokenEnvironment,
): ProcessResult {
  const result = startBoundedSync(argv, {
    budget: 'gh',
    cwd,
    env: { ...targetGitEnvironment(cwd), ...githubEnvironment },
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  }
}

export function githubCommand(
  cwd: string,
  argv: string[],
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): string {
  const result = run(cwd, ['gh', ...argv], githubEnvironment)
  if (result.exitCode !== 0) {
    throw new Error(`${label} failed: ${result.stderr || `exit ${result.exitCode}`}`)
  }
  return result.stdout
}

function githubJson(
  cwd: string,
  argv: string[],
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): unknown {
  const output = githubCommand(cwd, argv, label, githubEnvironment)
  try {
    return JSON.parse(output)
  } catch (cause) {
    throw new Error(
      `${label} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

export function githubApi(
  cwd: string,
  path: string,
  fields: readonly string[] = [],
  githubEnvironment: GitHubTokenEnvironment = {},
): unknown {
  return githubJson(
    cwd,
    ['api', '--method', 'GET', path, ...fields.flatMap((field) => ['-f', field])],
    `gh api ${path}`,
    githubEnvironment,
  )
}

export function githubGraphql(
  cwd: string,
  query: string,
  fields: readonly string[],
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): unknown {
  return githubJson(
    cwd,
    ['api', 'graphql', '-f', `query=${query}`, ...fields.flatMap((field) => ['-f', field])],
    label,
    githubEnvironment,
  )
}

export function githubArray(value: unknown, field?: string): unknown[] {
  const selected =
    field && value && typeof value === 'object' ? (value as Record<string, unknown>)[field] : value
  if (!Array.isArray(selected))
    throw new Error(`GitHub API returned an unexpected ${field ?? 'array'} shape`)
  return selected
}

export function githubWorkflowRuns(
  cwd: string,
  repository: string,
  query: { branch?: string; event?: string; created: string },
  githubEnvironment: GitHubTokenEnvironment = {},
): unknown[] {
  const values: unknown[] = []
  for (let page = 1; ; page += 1) {
    const fields = ['per_page=100', `page=${page}`]
    if (query.branch) fields.push(`branch=${query.branch}`)
    if (query.event) fields.push(`event=${query.event}`)
    fields.push(`created=${query.created}`)
    const batch = githubArray(
      githubApi(cwd, `repos/${repository}/actions/runs`, fields, githubEnvironment),
      'workflow_runs',
    )
    values.push(...batch)
    if (batch.length < 100) break
  }
  return values
}
