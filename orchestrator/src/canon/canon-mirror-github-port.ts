// concern: canon-mirror GitHub port
/** Overlays one resolved GitHub child environment on canon mirror's forge operations. */

import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import { createPullRequestAdmittedWithPolicy } from '../pull-request/pr-admission.ts'
import { canonMirrorMergeArgs } from './canon-mirror-merge-decision.ts'
import type { CanonMirrorPort } from './canon-mirror-port.ts'

type PullRequest = ReturnType<CanonMirrorPort['pullRequest']>
type Command = (cwd: string, argv: string[], environment?: GitHubTokenEnvironment) => string

export function canonMirrorPortWithGitHubEnvironment(input: {
  base: CanonMirrorPort
  githubEnvironment: GitHubTokenEnvironment
  command: Command
  parsePullRequest(text: string): PullRequest
}): CanonMirrorPort {
  const pullRequest = (path: string, branch: string) =>
    input.parsePullRequest(
      input.command(
        path,
        [
          'gh',
          'pr',
          'list',
          '--state',
          'open',
          '--head',
          branch,
          '--json',
          'number,url,headRefOid,headRefName,baseRefName,statusCheckRollup',
        ],
        input.githubEnvironment,
      ),
    )
  return {
    ...input.base,
    push(path, branch, expected) {
      input.command(
        path,
        [
          'git',
          'push',
          `--force-with-lease=${branch}:${expected ?? ''}`,
          '-u',
          'origin',
          `HEAD:refs/heads/${branch}`,
        ],
        input.githubEnvironment,
      )
    },
    pullRequest,
    openPullRequest(path, title, bodyFile, policy) {
      createPullRequestAdmittedWithPolicy(
        ['--title', title, '--body-file', bodyFile],
        {},
        path,
        policy,
        input.githubEnvironment,
      )
      const opened = pullRequest(path, input.command(path, ['git', 'branch', '--show-current']))
      if (!opened) throw new Error('opened pull request could not be read back')
      return opened
    },
    refreshPullRequest(path, number, title, bodyFile) {
      input.command(
        path,
        ['gh', 'pr', 'edit', String(number), '--title', title, '--body-file', bodyFile],
        input.githubEnvironment,
      )
      const refreshed = pullRequest(path, input.command(path, ['git', 'branch', '--show-current']))
      if (!refreshed) throw new Error(`pull request ${number} could not be read back`)
      return refreshed
    },
    merge: (path, number, commit) =>
      void input.command(path, canonMirrorMergeArgs(number, commit), input.githubEnvironment),
  }
}
