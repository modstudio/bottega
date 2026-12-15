import { expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../orchestrator/test/fixtures/offline-branch-landing.ts'
import {
  lineageCoverageArchitectureRule,
  lineageCoverageSourceRoots,
  lineageCoverageViolations,
} from './architecture-lineage.ts'
import { releaseRungAncestor } from './check-release-rungs-live.ts'
import { resolveLandingBase } from './landing-base.ts'

test('a new merge-base coverage call outside lineage fails the manifest rule', () => {
  const result = lineageCoverageViolations(
    new Map([['orchestrator/src/new-decider.ts', `git(['merge-base', a, b])`]]),
    {
      moduleRoot: 'orchestrator/src/lineage/',
      baselineSites: 1,
      mergeBaseSites: {},
      localLedgerSites: {},
    },
  )
  expect(result.violations).toEqual([
    'orchestrator/src/new-decider.ts: lineage coverage decisions may not add git merge-base outside orchestrator/src/lineage/',
  ])
})

test('the production lineage guard covers every concern with TypeScript source', () => {
  expect(lineageCoverageSourceRoots).toEqual([
    'orchestrator/src',
    'hub/src',
    'retrieval/src',
    'cli',
    'scripts',
    'shared',
  ])
  for (const root of lineageCoverageSourceRoots) {
    const file = `${root}/new-decider.ts`
    const result = lineageCoverageViolations(
      new Map([[file, `git(['merge-base', a, b])`]]),
      lineageCoverageArchitectureRule,
    )
    expect(result.violations).toContain(
      `${file}: lineage coverage decisions may not add git merge-base outside shared/lineage-git.ts`,
    )
  }
})

test('a filename sharing the primitive prefix is not exempt', () => {
  const file = 'shared/lineage-git.ts-extra.ts'
  const result = lineageCoverageViolations(
    new Map([[file, `git(['merge-base', a, b])`]]),
    {
      ...lineageCoverageArchitectureRule,
      baselineSites: 1,
    },
  )
  expect(result.violations).toEqual([
    `${file}: lineage coverage decisions may not add git merge-base outside shared/lineage-git.ts`,
  ])
})

test('a recorded site removed without lowering the baseline fails the ratchet', () => {
  const result = lineageCoverageViolations(new Map(), {
    moduleRoot: 'orchestrator/src/lineage/',
    baselineSites: 1,
    mergeBaseSites: { 'orchestrator/src/old-decider.ts': 1 },
    localLedgerSites: {},
  })
  expect(result.violations).toEqual([
    'lineage coverage ancestry sites differ from baseline 1: found 0',
  ])
})

test('lowering the baseline while a counted site remains also fails the ratchet', () => {
  const result = lineageCoverageViolations(
    new Map([['orchestrator/src/old-decider.ts', `git(['merge-base', a, b])`]]),
    {
      moduleRoot: 'orchestrator/src/lineage/',
      baselineSites: 0,
      mergeBaseSites: { 'orchestrator/src/old-decider.ts': 1 },
      localLedgerSites: {},
    },
  )
  expect(result.violations).toEqual([
    'lineage coverage ancestry sites differ from baseline 0: found 1',
  ])
})

test('script lineage callers preserve missing-object and unrelated-history answers', () => {
  const landingRepository = gitRepository('landing-base-lineage')
  try {
    const base = git(landingRepository, 'rev-parse', 'HEAD')
    git(landingRepository, 'branch', 'origin/main')
    writeFileSync(join(landingRepository, 'head'), 'head')
    git(landingRepository, 'add', 'head')
    git(landingRepository, 'commit', '-m', 'head')
    rmSync(join(landingRepository, '.git', 'objects', base.slice(0, 2), base.slice(2)))
    expect(() => resolveLandingBase(landingRepository, 'fixture-check')).toThrow(
      /fixture-check could not resolve CI merge base[\s\S]*git fetch --all --prune/,
    )
  } finally {
    removeGitRepository(landingRepository)
  }

  const rungRepository = gitRepository('release-rung-lineage')
  try {
    const base = git(rungRepository, 'rev-parse', 'HEAD')
    writeFileSync(join(rungRepository, 'head'), 'head')
    git(rungRepository, 'add', 'head')
    git(rungRepository, 'commit', '-m', 'head')
    const head = git(rungRepository, 'rev-parse', 'HEAD')
    rmSync(join(rungRepository, '.git', 'objects', base.slice(0, 2), base.slice(2)))
    expect(() => releaseRungAncestor(rungRepository, base, head)).toThrow(
      /failed for evidence[\s\S]*git fetch --all --prune/,
    )
  } finally {
    removeGitRepository(rungRepository)
  }

  const unrelated = gitRepository('release-rung-unrelated')
  try {
    const main = git(unrelated, 'rev-parse', 'HEAD')
    git(unrelated, 'switch', '--orphan', 'other')
    writeFileSync(join(unrelated, 'other'), 'other')
    git(unrelated, 'add', 'other')
    git(unrelated, 'commit', '-m', 'other')
    expect(releaseRungAncestor(unrelated, main, git(unrelated, 'rev-parse', 'HEAD'))).toBe(false)
  } finally {
    removeGitRepository(unrelated)
  }
})
