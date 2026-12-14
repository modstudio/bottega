import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import type { LineageGitRunner } from './lineage-git.ts'
import { forkPoint, isAncestor } from './lineage-git.ts'
import { checkLineage, releaseRequiredPathChanged } from './lineage-service.ts'

test('single-call lineage primitives preserve yes, no, and failed git as distinct answers', () => {
  const runner =
    (exitCode: number, output = ''): LineageGitRunner =>
    (_cwd, _args) => ({
      exitCode,
      output,
    })

  expect(isAncestor('/repo', 'left', 'right', runner(0))).toEqual({ kind: 'yes' })
  expect(isAncestor('/repo', 'left', 'right', runner(1))).toEqual({ kind: 'no' })
  expect(isAncestor('/repo', 'missing', 'right', runner(128, 'fatal: bad object missing'))).toEqual(
    {
      kind: 'cannot-tell',
      reason:
        'git merge-base --is-ancestor missing right failed for evidence missing and target right: fatal: bad object missing',
      establishingCommand: 'git fetch --all --prune',
    },
  )

  expect(forkPoint('/repo', 'left', 'right', runner(0, 'abc123'))).toEqual({
    kind: 'found',
    commit: 'abc123',
  })
  for (const [exitCode, output] of [
    [1, ''],
    [128, 'fatal: bad object missing'],
  ] as const) {
    expect(forkPoint('/repo', 'left', 'right', runner(exitCode, output))).toMatchObject({
      kind: 'cannot-tell',
      establishingCommand: 'git fetch --all --prune',
    })
  }
})

test('branch lineage decisions differ from direct git only by naming cannot-tell', () => {
  const descendantRepository = gitRepository('lineage-differential-descendant')
  const divergedRepository = gitRepository('lineage-differential-diverged')
  const fixtureRunner: LineageGitRunner = (cwd, args) => {
    const process = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    return {
      exitCode: process.exitCode,
      output: [process.stdout.toString(), process.stderr.toString()]
        .filter(Boolean)
        .join('')
        .trim(),
    }
  }
  try {
    const descendantBase = git(descendantRepository, 'rev-parse', 'HEAD')
    writeFileSync(join(descendantRepository, 'descendant.txt'), 'descendant\n')
    git(descendantRepository, 'add', 'descendant.txt')
    git(descendantRepository, 'commit', '-m', 'descendant')
    const descendantTip = git(descendantRepository, 'rev-parse', 'HEAD')

    const divergedBase = git(divergedRepository, 'rev-parse', 'HEAD')
    git(divergedRepository, 'switch', '-c', 'left')
    writeFileSync(join(divergedRepository, 'left.txt'), 'left\n')
    git(divergedRepository, 'add', 'left.txt')
    git(divergedRepository, 'commit', '-m', 'left')
    const left = git(divergedRepository, 'rev-parse', 'HEAD')
    git(divergedRepository, 'switch', '-c', 'right', divergedBase)
    writeFileSync(join(divergedRepository, 'right.txt'), 'right\n')
    git(divergedRepository, 'add', 'right.txt')
    git(divergedRepository, 'commit', '-m', 'right')
    const right = git(divergedRepository, 'rev-parse', 'HEAD')
    const missing = '0000000000000000000000000000000000000000'

    const cases = [
      {
        name: 'ancestor yes',
        cwd: descendantRepository,
        left: descendantBase,
        right: descendantTip,
      },
      {
        name: 'ancestor no',
        cwd: descendantRepository,
        left: descendantTip,
        right: descendantBase,
      },
      { name: 'fork point', cwd: divergedRepository, left, right },
      { name: 'missing ancestor', cwd: descendantRepository, left: missing, right: descendantTip },
      {
        name: 'missing fork point',
        cwd: descendantRepository,
        left: missing,
        right: descendantTip,
      },
    ] as const
    const differences: string[] = []
    for (const fixture of cases) {
      const isForkPoint = fixture.name.includes('fork point')
      const args = isForkPoint
        ? ['merge-base', fixture.left, fixture.right]
        : ['merge-base', '--is-ancestor', fixture.left, fixture.right]
      const oldResult = fixtureRunner(fixture.cwd, args)
      const oldDecision = isForkPoint
        ? oldResult.exitCode === 0
          ? `found:${oldResult.output}`
          : 'failed'
        : oldResult.exitCode === 0
          ? 'yes'
          : oldResult.exitCode === 1
            ? 'no'
            : 'failed'
      const newResult = isForkPoint
        ? forkPoint(fixture.cwd, fixture.left, fixture.right, fixtureRunner)
        : isAncestor(fixture.cwd, fixture.left, fixture.right, fixtureRunner)
      const newDecision =
        newResult.kind === 'found'
          ? `found:${newResult.commit}`
          : newResult.kind === 'cannot-tell'
            ? `cannot-tell; establish with ${newResult.establishingCommand}`
            : newResult.kind
      if (oldDecision !== newDecision)
        differences.push(`${fixture.name}: ${oldDecision} -> ${newDecision}`)
    }

    expect(differences).toEqual([
      'missing ancestor: failed -> cannot-tell; establish with git fetch --all --prune',
      'missing fork point: failed -> cannot-tell; establish with git fetch --all --prune',
    ])
  } finally {
    removeGitRepository(descendantRepository)
    removeGitRepository(divergedRepository)
  }
})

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
