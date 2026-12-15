import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { missingCommitFixture, unrelatedCommitFixture } from '../../test/fixtures/missing-commit.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import type { LineageGitRunner } from './lineage-git.ts'
import { forkPoint, forkPointOrThrow, isAncestor, trunkForkPoint } from './lineage-git.ts'
import { checkLineage, releaseRequiredPathChanged } from './lineage-service.ts'

const fixtureRunner: LineageGitRunner = (cwd, args) => {
  const process = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return {
    exitCode: process.exitCode,
    output: [process.stdout.toString(), process.stderr.toString()].filter(Boolean).join('').trim(),
  }
}

function changedDecision(name: string, oldDecision: string, newDecision: string): string[] {
  return oldDecision === newDecision ? [] : [`${name}: ${oldDecision} -> ${newDecision}`]
}

function ancestryDifference(name: string, cwd: string, left: string, right: string): string[] {
  const oldResult = fixtureRunner(cwd, ['merge-base', '--is-ancestor', left, right])
  const oldDecision = oldResult.exitCode === 0 ? 'yes' : oldResult.exitCode === 1 ? 'no' : 'failed'
  const answer = isAncestor(cwd, left, right, fixtureRunner)
  const newDecision =
    answer.kind === 'cannot-tell'
      ? `cannot-tell; establish with ${answer.establishingCommand}`
      : answer.kind
  return changedDecision(name, oldDecision, newDecision)
}

function forkPointDifference(name: string, cwd: string, left: string, right: string): string[] {
  const oldResult = fixtureRunner(cwd, ['merge-base', left, right])
  const oldDecision = oldResult.exitCode === 0 ? `found:${oldResult.output}` : 'failed'
  const answer = forkPoint(cwd, left, right, fixtureRunner)
  const newDecision =
    answer.kind === 'found'
      ? `found:${answer.commit}`
      : answer.kind === 'unrelated'
        ? 'unrelated'
        : `cannot-tell; establish with ${answer.establishingCommand}`
  return changedDecision(name, oldDecision, newDecision)
}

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
  expect(forkPoint('/repo', 'left', 'right', runner(1))).toEqual({ kind: 'unrelated' })
  expect(
    forkPoint('/repo', 'left', 'right', runner(128, 'fatal: bad object missing')),
  ).toMatchObject({
    kind: 'cannot-tell',
    establishingCommand: 'git fetch --all --prune',
  })
  expect(() => forkPointOrThrow('/repo', 'left', 'right', runner(1))).toThrow(
    'git merge-base left right found no common ancestor',
  )
  expect(() =>
    forkPointOrThrow('/repo', 'left', 'right', runner(128, 'fatal: bad object missing')),
  ).toThrow(
    'git merge-base left right failed for evidence left and target right: fatal: bad object missing; establish it with git fetch --all --prune',
  )
})

test('trunk fork point distinguishes resolved, absent, unrelated, and unknowable repositories', () => {
  const unrelated = unrelatedCommitFixture('lineage-trunk-unrelated-')
  const missing = missingCommitFixture('lineage-trunk-missing-')
  try {
    expect(
      trunkForkPoint(unrelated.repo, unrelated.head, 'main', 'recorded', false, fixtureRunner),
    ).toEqual({ commit: unrelated.head, usedRecordedFallback: false })
    expect(
      trunkForkPoint(unrelated.repo, unrelated.head, 'absent', 'recorded', false, fixtureRunner),
    ).toEqual({ commit: 'recorded', usedRecordedFallback: true })
    expect(() =>
      trunkForkPoint(unrelated.repo, unrelated.head, 'absent', 'recorded', true, fixtureRunner),
    ).toThrow('cannot find merge-base between the run tip and trunk absent')
    expect(
      trunkForkPoint(unrelated.repo, unrelated.other, 'main', 'recorded', false, fixtureRunner),
    ).toEqual({ commit: 'recorded', usedRecordedFallback: true })
    expect(() =>
      trunkForkPoint(unrelated.repo, unrelated.other, 'main', 'recorded', true, fixtureRunner),
    ).toThrow('cannot find merge-base between the run tip and trunk main')
    expect(() =>
      trunkForkPoint(missing.repo, missing.other, 'main', 'recorded', false, fixtureRunner),
    ).toThrow(/git merge-base [^ ]+ main[\s\S]*git fetch --all --prune/)
  } finally {
    unrelated.cleanup()
    missing.cleanup()
  }
})

test('a trunk probe execution failure cannot become an unconfigured fallback', () => {
  const runner: LineageGitRunner = (_cwd, args) => ({
    exitCode: 128,
    output: args[0] === 'rev-parse' ? 'fatal: unable to access object database' : '',
  })

  expect(() => trunkForkPoint('/repo', 'tip', 'main', 'recorded-base', false, runner)).toThrow(
    /git rev-parse --verify --quiet main\^\{commit\} could not resolve main: fatal: unable to access object database; establish it with git fetch --all --prune/,
  )
})

test('branch lineage decisions differ from direct git only by naming cannot-tell', () => {
  const descendantRepository = gitRepository('lineage-differential-descendant')
  const divergedRepository = gitRepository('lineage-differential-diverged')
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

    const differences = [
      ...ancestryDifference('ancestor yes', descendantRepository, descendantBase, descendantTip),
      ...ancestryDifference('ancestor no', descendantRepository, descendantTip, descendantBase),
      ...forkPointDifference('fork point', divergedRepository, left, right),
      ...ancestryDifference('missing ancestor', descendantRepository, missing, descendantTip),
      ...forkPointDifference('missing fork point', descendantRepository, missing, descendantTip),
    ]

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
