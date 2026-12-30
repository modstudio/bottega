// concern: canon-mirror pull request forge
/** Executes Git and GitHub operations for the mirror's publication branch. */

import { gitAt } from '../../../shared/git.ts'
import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import { enqueuePullRequest } from '../pull-request/merge-queue-forge.ts'
import {
  createPullRequestAdmittedWithPolicy,
  openPullRequestAtForge,
} from '../pull-request/pr-admission.ts'
import { readPullRequestChecks } from '../pull-request/pull-request-checks.ts'
import { GIT_WITHOUT_HOOKS } from './canon-mirror-hooks.ts'
import { canonMirrorMergeArgs } from './canon-mirror-merge-decision.ts'
import type { CanonMirrorPort, CanonMirrorPullRequest } from './canon-mirror-port.ts'

function parsePullRequest(text: string): CanonMirrorPullRequest | null {
  const row = (
    JSON.parse(text) as Array<{
      number: number
      url: string
      headRefOid: string
      headRefName: string
      baseRefName: string
    }>
  )[0]
  return row
    ? {
        number: row.number,
        url: row.url,
        headSha: row.headRefOid,
        headRef: row.headRefName,
        baseRef: row.baseRefName,
      }
    : null
}

export function canonMirrorForgePort(
  command: (cwd: string, args: string[]) => string,
  githubEnvironment: GitHubTokenEnvironment,
): Pick<
  CanonMirrorPort,
  | 'push'
  | 'pullRequest'
  | 'openPullRequest'
  | 'refreshPullRequest'
  | 'merge'
  | 'enqueue'
  | 'readChecks'
  | 'fetchPullRequestHead'
> {
  const pullRequest: CanonMirrorPort['pullRequest'] = (path, branch) =>
    parsePullRequest(
      command(path, [
        'gh',
        'pr',
        'list',
        '--state',
        'open',
        '--head',
        branch,
        '--json',
        'number,url,headRefOid,headRefName,baseRefName',
      ]),
    )

  return {
    push(path, branch, expected) {
      command(path, [
        ...GIT_WITHOUT_HOOKS,
        'push',
        `--force-with-lease=${branch}:${expected ?? ''}`,
        'origin',
        `HEAD:refs/heads/${branch}`,
      ])
    },
    pullRequest,
    fetchPullRequestHead(path, number, commit) {
      if (gitAt(path, ['cat-file', '-e', `${commit}^{commit}`]).code !== 0)
        command(path, [
          'git',
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          'origin',
          `refs/pull/${number}/head`,
        ])
    },
    openPullRequest(path, branch, title, bodyFile, policy, { trunk, copy }) {
      const args = ['--title', title, '--body-file', bodyFile]
      if (copy().exact) {
        const result = openPullRequestAtForge(args, path, trunk, branch, githubEnvironment, branch)
        if (result.failure !== null)
          throw new Error(`pull request creation failed: ${result.failure}`)
      } else {
        createPullRequestAdmittedWithPolicy(args, path, policy, githubEnvironment, branch)
      }
      const opened = pullRequest(path, branch)
      if (!opened) throw new Error('opened pull request could not be read back')
      return opened
    },
    refreshPullRequest(path, branch, number, title, bodyFile) {
      command(path, ['gh', 'pr', 'edit', String(number), '--title', title, '--body-file', bodyFile])
      const refreshed = pullRequest(path, branch)
      if (!refreshed) throw new Error(`pull request ${number} could not be read back`)
      return refreshed
    },
    enqueue: (path, number, commit) => enqueuePullRequest(path, number, commit, githubEnvironment),
    readChecks: (path, number) => readPullRequestChecks(path, number, githubEnvironment),
    merge: (path, number, commit, method) => {
      command(path, canonMirrorMergeArgs(number, commit, method))
    },
  }
}
