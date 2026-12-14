import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import type { Project } from '../project/projects.ts'
import { pullRequestNameCheck } from './merged-pull-request.ts'

test('an unrelated pull-request head is an existing containment failure', () => {
  const repository = gitRepository('unrelated-pull-request-head')
  try {
    const branchTip = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '--orphan', 'unrelated')
    writeFileSync(`${repository}/unrelated.txt`, 'unrelated\n')
    git(repository, 'add', '--all')
    git(repository, 'commit', '-m', 'unrelated')
    const headRefOid = git(repository, 'rev-parse', 'HEAD')

    const pullRequest = { number: 42, headRefName: 'feature', headRefOid }
    expect(
      pullRequestNameCheck(
        { path: repository } as Project,
        [pullRequest],
        'feature',
        branchTip,
        new Map([[pullRequest.number, null]]),
      ),
    ).toEqual({
      error: `PR #42 head containment check failed: Error: git merge-base ${branchTip} ${headRefOid} found no common ancestor`,
    })
  } finally {
    removeGitRepository(repository)
  }
})
