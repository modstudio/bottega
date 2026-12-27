// concern: pull-request check lookup
/** Reads and validates the check rollup for one pull request. */

import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import type { PullRequestCheck } from './merge-decision.ts'
import {
  parsePullRequestCommand,
  pullRequestCommandFailure,
  runPullRequestCommand,
} from './pr-merge-command.ts'

export function readPullRequestChecks(
  cwd: string,
  number: number,
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestCheck[] {
  const result = runPullRequestCommand(
    cwd,
    ['gh', 'pr', 'checks', String(number), '--json', 'name,bucket,state,link'],
    githubEnvironment,
  )
  if (![0, 1, 8].includes(result.exitCode)) {
    throw pullRequestCommandFailure(
      'pull-request check lookup',
      result.stderr || `exit ${result.exitCode}`,
    )
  }
  const values = parsePullRequestCommand<unknown>(result.stdout, 'pull-request check lookup')
  if (!Array.isArray(values)) {
    throw new Error('pull-request check lookup returned an unexpected JSON shape')
  }
  return values.map((value) => {
    if (
      typeof value !== 'object' ||
      value === null ||
      typeof value.name !== 'string' ||
      !['pass', 'fail', 'pending', 'skipping', 'cancel'].includes(String(value.bucket)) ||
      typeof value.state !== 'string' ||
      typeof value.link !== 'string'
    ) {
      throw new Error('pull-request check lookup returned an unexpected JSON shape')
    }
    return value as PullRequestCheck
  })
}
