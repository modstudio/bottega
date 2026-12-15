// concern: pull-request merge command adapter
/** Runs one bounded git or GitHub command for pull-request merge orchestration. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { budgetForArgv } from '../../../shared/call-budgets.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import { runWithGitFetchRetry } from '../git/fetch-retry.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'

export type PullRequestProcessResult = { exitCode: number; stdout: string; stderr: string }
type CommandSpawn = typeof startBoundedSync

export function pullRequestCommandFailure(label: string, detail: string): Error {
  return new Error(
    renderRefusal(
      refusal('pull-request.command-failed', `${label} failed: ${detail}`, {
        kind: 'edit',
        text: 'restore GitHub and repository access, then rerun the command',
      }),
    ),
  )
}

export function runPullRequestCommand(
  cwd: string,
  argv: string[],
  githubEnvironment: GitHubTokenEnvironment = {},
  spawn: CommandSpawn = startBoundedSync,
): PullRequestProcessResult {
  const result = spawn(argv, {
    budget: budgetForArgv(argv),
    cwd,
    env: { ...targetGitEnvironment(cwd), ...githubEnvironment },
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  }
}

export function successfulPullRequestCommand(
  cwd: string,
  argv: string[],
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): string {
  const result = runWithGitFetchRetry(argv, () => {
    const attempt = runPullRequestCommand(cwd, argv, githubEnvironment)
    return {
      result: attempt,
      succeeded: attempt.exitCode === 0,
      stderr: attempt.stderr || `exit ${attempt.exitCode}`,
    }
  })
  if (result.exitCode !== 0)
    throw pullRequestCommandFailure(label, result.stderr || `exit ${result.exitCode}`)
  return result.stdout
}

export function parsePullRequestCommand<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T
  } catch (cause) {
    throw new Error(
      `${label} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}
