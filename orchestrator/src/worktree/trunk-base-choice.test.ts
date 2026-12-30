import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { missingCommitFixture } from '../../test/fixtures/missing-commit.ts'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { db } from '../database/db.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { chooseTrunkBase, resolveNewTreeBase, type TrunkBaseFacts } from './trunk-base-choice.ts'

test('an unknowable upstream ancestry leaves HEAD alone and reports the establishing command', () => {
  const fixture = missingCommitFixture('trunk-base-lineage-')
  const git = (...args: string[]) => {
    const result = spawnFixtureGitSync(args, { cwd: fixture.repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    git('update-ref', 'refs/remotes/origin/main', fixture.other)
    git('config', 'branch.main.remote', 'origin')
    git('config', 'branch.main.merge', 'refs/heads/main')
    const recordId = addProject('trunk-base-missing-fixture', fixture.repo)
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', worktree: { create: ['true'] } }), recordId)

    expect(resolveNewTreeBase({ cwd: fixture.repo, ref: null })).toBe(fixture.head)
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/git merge-base --is-ancestor[\s\S]*git fetch --all --prune/),
    )
  } finally {
    error.mockRestore()
    fixture.cleanup()
  }
})

const MAIN_AT_TRUNK: TrunkBaseFacts = {
  explicitBase: false,
  carry: false,
  callerIsRegisteredMain: true,
  callerBranch: 'main',
  landingBranch: 'main',
  callerHead: 'local-head',
  upstreamRef: 'origin/main',
  upstreamTip: 'upstream-tip',
  behindByFastForward: true,
  commitsBehind: 3,
}

const facts = (over: Partial<TrunkBaseFacts> = {}): TrunkBaseFacts => ({
  ...MAIN_AT_TRUNK,
  ...over,
})

test('a main checkout a fast-forward behind its upstream starts from the upstream tip', () => {
  expect(chooseTrunkBase(facts())).toEqual({
    base: 'upstream-tip',
    reason: 'upstream',
    upstreamRef: 'origin/main',
    behind: 3,
  })
})

test('a trunk already at the upstream tip keeps its own HEAD', () => {
  expect(
    chooseTrunkBase(
      facts({ upstreamTip: 'local-head', behindByFastForward: false, commitsBehind: 0 }),
    ),
  ).toEqual({ base: null, reason: 'at-upstream', upstreamRef: null, behind: 0 })
})

test('a trunk ahead of, or diverged from, its upstream keeps its own HEAD', () => {
  expect(chooseTrunkBase(facts({ behindByFastForward: false, commitsBehind: 0 }))).toEqual({
    base: null,
    reason: 'not-fast-forward',
    upstreamRef: null,
    behind: 0,
  })
})

test('an explicitly named base stands even when the trunk is behind', () => {
  expect(chooseTrunkBase(facts({ explicitBase: true }))).toEqual({
    base: null,
    reason: 'explicit-base',
    upstreamRef: null,
    behind: 0,
  })
})

test('--carry keeps the caller HEAD as the base even when the trunk is behind', () => {
  expect(chooseTrunkBase(facts({ carry: true }))).toEqual({
    base: null,
    reason: 'carry',
    upstreamRef: null,
    behind: 0,
  })
})

test('a caller that is a worktree rather than the main checkout keeps its own HEAD', () => {
  expect(chooseTrunkBase(facts({ callerIsRegisteredMain: false }))).toEqual({
    base: null,
    reason: 'not-registered-main-checkout',
    upstreamRef: null,
    behind: 0,
  })
})

test('a main checkout on another branch keeps its own HEAD', () => {
  expect(chooseTrunkBase(facts({ callerBranch: 'DEV-1513-topic' }))).toEqual({
    base: null,
    reason: 'not-on-landing-branch',
    upstreamRef: null,
    behind: 0,
  })
  expect(chooseTrunkBase(facts({ callerBranch: null }))).toEqual({
    base: null,
    reason: 'not-on-landing-branch',
    upstreamRef: null,
    behind: 0,
  })
})

test('an upstream that does not resolve keeps the caller HEAD', () => {
  expect(chooseTrunkBase(facts({ upstreamRef: null }))).toEqual({
    base: null,
    reason: 'no-upstream',
    upstreamRef: null,
    behind: 0,
  })
  expect(chooseTrunkBase(facts({ upstreamTip: null }))).toEqual({
    base: null,
    reason: 'no-upstream',
    upstreamRef: null,
    behind: 0,
  })
})

test('a project without a declared landing branch keeps the caller HEAD', () => {
  expect(chooseTrunkBase(facts({ landingBranch: null, callerBranch: null }))).toEqual({
    base: null,
    reason: 'not-on-landing-branch',
    upstreamRef: null,
    behind: 0,
  })
})

test('an unreadable caller HEAD leaves the base unresolved', () => {
  expect(chooseTrunkBase(facts({ callerHead: null }))).toEqual({
    base: null,
    reason: 'unresolved-head',
    upstreamRef: null,
    behind: 0,
  })
})

test('a recipe read at a commit resolves stack facts from that commit', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'trunk-base-choice-')))
  const git = (...args: string[]): string => {
    const result = spawnFixtureGitSync(args, { cwd: repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  try {
    const recipePath = 'worktree.jsonc'
    git('init', '--quiet', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.com')
    writeFileSync(join(repo, recipePath), '{ "worktree": { "phases": {} } }')
    writeFileSync(join(repo, 'bun.lockb'), '')
    git('add', '.')
    git('commit', '--quiet', '-m', 'base')
    const baseRef = git('rev-parse', 'HEAD')
    rmSync(join(repo, 'bun.lockb'))
    writeFileSync(join(repo, 'bun.lock'), '')

    const loaded = loadRecipeAtBase({ recipePath, repoRoot: repo, baseRef })

    expect(loaded.recipe.provision?.[0]?.lockfile).toBe('bun.lockb')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
