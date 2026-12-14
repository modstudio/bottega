import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import type { LineageGitRunner } from './lineage-git.ts'
import { checkLineage, releaseRequiredPathChanged } from './lineage-service.ts'

test('a merge candidate is covered by its merged-in parent when their trees are equal', () => {
  const repository = gitRepository('release-equal-tree')
  try {
    git(repository, 'branch', '-m', 'master')
    git(repository, 'switch', '-c', 'develop')
    writeFileSync(join(repository, 'develop.txt'), 'develop\n')
    git(repository, 'add', 'develop.txt')
    git(repository, 'commit', '-m', 'develop')
    const live = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', 'master')
    git(repository, 'merge', '--no-ff', 'develop', '-m', 'merge develop')
    const candidate = git(repository, 'rev-parse', 'HEAD')

    const resolveRequiredPathChanged = releaseRequiredPathChanged(repository, live, candidate)
    expect(resolveRequiredPathChanged({ kind: 'target-descends' })).toBeFalse()
    expect(
      checkLineage(
        {
          cwd: repository,
          evidence: live,
          target: candidate,
          kind: 'release',
          resolveRequiredPathChanged,
        },
        { record: () => {} },
      ),
    ).toMatchObject({
      answer: 'covered',
      relation: 'target-descends',
    })
  } finally {
    removeGitRepository(repository)
  }
})

test('a descendant candidate with a differing tree stays not covered', () => {
  const repository = gitRepository('release-different-tree')
  try {
    git(repository, 'branch', '-m', 'master')
    git(repository, 'switch', '-c', 'develop')
    writeFileSync(join(repository, 'develop.txt'), 'develop\n')
    git(repository, 'add', 'develop.txt')
    git(repository, 'commit', '-m', 'develop')
    const live = git(repository, 'rev-parse', 'HEAD')
    writeFileSync(join(repository, 'candidate.txt'), 'candidate\n')
    git(repository, 'add', 'candidate.txt')
    git(repository, 'commit', '-m', 'candidate differs')
    const candidate = git(repository, 'rev-parse', 'HEAD')

    const resolveRequiredPathChanged = releaseRequiredPathChanged(repository, live, candidate)
    expect(resolveRequiredPathChanged({ kind: 'target-descends' })).toBeTrue()
    expect(
      checkLineage(
        {
          cwd: repository,
          evidence: live,
          target: candidate,
          kind: 'release',
          resolveRequiredPathChanged,
        },
        { record: () => {} },
      ),
    ).toMatchObject({
      answer: 'not-covered',
      relation: 'target-descends',
    })
  } finally {
    removeGitRepository(repository)
  }
})

test('a failed tree comparison stays unknown', () => {
  const runner: LineageGitRunner = (_cwd, args) => ({
    exitCode: 128,
    output: 'fatal: object unavailable',
  })

  expect(
    releaseRequiredPathChanged(
      '/repo',
      'live',
      'candidate',
      runner,
    )({
      kind: 'target-descends',
    }),
  ).toBeUndefined()
})

test('a relation other than target-descends does not compare trees', () => {
  const runner: LineageGitRunner = () => {
    throw new Error('tree comparison must not run')
  }

  expect(
    releaseRequiredPathChanged('/repo', 'live', 'candidate', runner)({ kind: 'same' }),
  ).toBeUndefined()
})
