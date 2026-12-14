import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { gitTreesDiffer, type LineageGitRunner } from './lineage-git.ts'
import { checkLineage } from './lineage-service.ts'

function releaseLineage(repository: string, live: string, candidate: string) {
  return checkLineage(
    {
      cwd: repository,
      evidence: live,
      target: candidate,
      kind: 'release',
      resolveRequiredPathChanged: (relation) =>
        relation.kind === 'target-descends'
          ? gitTreesDiffer(repository, live, candidate)
          : undefined,
    },
    { record: () => {} },
  )
}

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

    expect(releaseLineage(repository, live, candidate)).toMatchObject({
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

    expect(releaseLineage(repository, live, candidate)).toMatchObject({
      answer: 'not-covered',
      relation: 'target-descends',
    })
  } finally {
    removeGitRepository(repository)
  }
})

test('a failed tree comparison stays unknown and does not cover a descendant', () => {
  const runner: LineageGitRunner = (_cwd, args) => ({
    exitCode: args[0] === 'merge-base' ? 0 : 128,
    output: 'fatal: object unavailable',
  })

  expect(gitTreesDiffer('/repo', 'live', 'candidate', runner)).toBeUndefined()
  expect(
    checkLineage(
      {
        cwd: '/repo',
        evidence: 'live',
        target: 'candidate',
        kind: 'release',
        git: runner,
        resolveRequiredPathChanged: (relation) =>
          relation.kind === 'target-descends'
            ? gitTreesDiffer('/repo', 'live', 'candidate', runner)
            : undefined,
      },
      { record: () => {} },
    ),
  ).toMatchObject({ answer: 'not-covered', relation: 'target-descends' })
})

test('a failed ancestry inspection remains cannot-tell', () => {
  expect(
    checkLineage(
      {
        cwd: '/repo',
        evidence: 'missing',
        target: 'candidate',
        kind: 'release',
        git: () => ({ exitCode: 128, output: 'fatal: object unavailable' }),
      },
      { record: () => {} },
    ),
  ).toMatchObject({ answer: 'cannot-tell', relation: 'cannot-tell' })
})
