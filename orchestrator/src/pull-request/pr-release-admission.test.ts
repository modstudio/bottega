import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import {
  explicitlyRequiredRungs,
  type IncomingRequiredRungDependencies,
  incomingRequiredRungGuard,
  type ReleaseRungPlan,
  type RequiredReleaseRung,
  type RequiredRungDecision,
  requiredRungDecision,
} from '../release/release-required.ts'
import { pullRequestCreationOutput } from './pr-admission.ts'
import { adapter, cwd, recordPassingGate, registerProject } from './pr-merge.fixture.ts'
import { mergePullRequest } from './pr-merge.ts'
import {
  decidePullRequestReleaseAdmission,
  pullRequestReleaseDecisionAtHead,
} from './pr-release-admission.ts'
import { pullRequestReleaseNotice } from './pr-release-notice.ts'
import { pullRequestStoreMigrationNotice } from './pr-store-migration-notice.ts'

const temporaryRepositories: string[] = []

afterAll(() => {
  for (const repository of temporaryRepositories)
    rmSync(repository, { recursive: true, force: true })
})

function fixtureGit(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

function writeFixture(repository: string, path: string): void {
  const absolute = join(repository, path)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, `${path}\n`)
}

function removeLooseObject(repository: string, object: string): void {
  rmSync(join(repository, '.git', 'objects', object.slice(0, 2), object.slice(2)))
}

function plan(rung: string, requiredBy: ReleaseRungPlan['requiredBy']): ReleaseRungPlan {
  return {
    rung,
    branch: 'main',
    required: true,
    requiredBy,
    reason: null,
    declaresLive: true,
    declaresDeploy: true,
  }
}

function decided(...rungs: ReleaseRungPlan[]): RequiredRungDecision {
  return {
    decided: true,
    required: rungs.map(({ rung }) => rung),
    rungs,
    error: null,
  }
}

describe('decidePullRequestReleaseAdmission', () => {
  test('refuses explicit rungs without the flag and preserves depth in the remedy', () => {
    const admission = decidePullRequestReleaseAdmission({
      decision: decided(plan('hosted-api', 'explicit'), plan('hub', 'explicit')),
      releaseRequired: false,
      target: '42',
      depth: 'staging',
    })
    expect(admission.kind).toBe('refuse')
    if (admission.kind === 'allow') return
    expect(admission.message).toContain('hosted-api, hub')
    expect(admission.message).toContain(
      `${PLATFORM_SLUG} pr merge 42 --release-required --depth staging`,
    )
  })

  test('allows explicit rungs with the flag', () => {
    expect(
      decidePullRequestReleaseAdmission({
        decision: decided(plan('hosted-api', 'explicit')),
        releaseRequired: true,
        target: '42',
      }),
    ).toEqual({ kind: 'allow' })
  })

  test('allows a change that requires no release rung', () => {
    expect(
      decidePullRequestReleaseAdmission({
        decision: decided(),
        releaseRequired: false,
        target: '42',
      }),
    ).toEqual({ kind: 'allow' })
  })

  test('allows a reach-only rung without the flag', () => {
    expect(
      decidePullRequestReleaseAdmission({
        decision: decided(plan('production', 'reach')),
        releaseRequired: false,
        target: '42',
      }),
    ).toEqual({ kind: 'allow' })
  })

  test('refuses an errored decision with its cause and the original merge command', () => {
    const admission = decidePullRequestReleaseAdmission({
      decision: { decided: false, required: [], rungs: [], error: 'closure build failed' },
      releaseRequired: true,
      target: 'DEV-2555',
      depth: 'staging',
    })
    expect(admission.kind).toBe('refuse')
    if (admission.kind === 'allow') return
    expect(admission.message).toContain('closure build failed')
    expect(admission.message).toContain(
      `cleared by: ${PLATFORM_SLUG} pr merge DEV-2555 --release-required --depth staging`,
    )
  })
})

describe('pullRequestReleaseNotice', () => {
  test('names explicitly required rungs and the release-required merge command', () => {
    expect(
      pullRequestReleaseNotice({
        decision: decided(plan('hosted-hub', 'explicit')),
        target: '2382',
      }),
    ).toBe(
      `release rung hosted-hub required by this pull request; merge with: ${PLATFORM_SLUG} pr merge 2382 --release-required`,
    )
  })

  test('names required rungs without a merge command when the pull request number is unknown', () => {
    expect(
      pullRequestReleaseNotice({
        decision: decided(plan('hosted-hub', 'explicit')),
        target: null,
      }),
    ).toBe('release rung hosted-hub required by this pull request')
  })

  test('reports an undecided requirement and says merge decides it again', () => {
    expect(
      pullRequestReleaseNotice({
        decision: { decided: false, required: [], rungs: [], error: 'closure unavailable' },
        target: 'DEV-2664',
      }),
    ).toBe(
      `release rung requirement could not be decided: closure unavailable; ${PLATFORM_SLUG} pr merge decides it again`,
    )
  })

  test('returns no notice when no rung is explicitly required', () => {
    expect(
      pullRequestReleaseNotice({
        decision: decided(plan('production', 'reach')),
        target: 'DEV-2664',
      }),
    ).toBeNull()
  })
})

describe('merge admission stays at least as strict as machine update', () => {
  const closure = new Map([
    ['hub/src/hosted.ts', new Set(['hub/src/hosted.ts', 'shared/call-budgets.ts'])],
  ])
  const cases: {
    name: string
    rung: RequiredReleaseRung
    changedPaths: string[]
    entryClosure: typeof closure
  }[] = [
    {
      name: 'requiredWhenChanged match',
      rung: {
        name: 'hosted-api',
        branch: 'main',
        deploy: 'deploy hosted-api',
        requiredWhenChanged: ['shared/record/**'],
      },
      changedPaths: ['shared/record/schema.ts'],
      entryClosure: new Map(),
    },
    {
      name: 'entry-closure-only match',
      rung: {
        name: 'hosted-hub',
        branch: 'main',
        deploy: 'deploy hosted-hub',
        requiredWhenChanged: ['hub/migrations/**'],
        entryPoints: ['hub/src/hosted.ts'],
      },
      changedPaths: ['shared/call-budgets.ts'],
      entryClosure: closure,
    },
    {
      name: 'non-trunk rung',
      rung: {
        name: 'production',
        branch: 'production',
        deploy: 'deploy production',
        requiredWhenChanged: ['packages/**'],
      },
      changedPaths: ['packages/app.ts'],
      entryClosure: new Map(),
    },
    {
      name: 'rung that cannot deploy from the release tree',
      rung: {
        name: 'manual',
        branch: 'main',
        requiredWhenChanged: ['manual/**'],
      },
      changedPaths: ['manual/runbook.ts'],
      entryClosure: new Map(),
    },
  ]

  test.each(cases)('$name', async ({ rung, changedPaths, entryClosure }) => {
    const guarded = {
      path: '/fixture',
      name: 'fixture',
      settings: {
        trunk: 'main',
        worktree: { recipePath: `${PLATFORM_SLUG}.jsonc` },
        release: { rungs: [rung] },
      },
    } as Project
    let now = 0
    const dependencies: IncomingRequiredRungDependencies = {
      resolve: (ref) => (ref === 'HEAD' ? 'current' : 'incoming'),
      changedPaths: () => changedPaths,
      entryClosure: () => entryClosure,
      newestLive: () => null,
      lineage: () => ({
        answer: 'not-covered',
        relation: 'diverged',
        reason: 'no release evidence',
        elapsedMs: 1,
      }),
      now: () => now++,
    }
    const machineRefusal = (await incomingRequiredRungGuard(guarded, 'main', dependencies)).refusal
    const decision = requiredRungDecision(
      guarded,
      () => changedPaths,
      () => entryClosure,
    )
    const mergeAdmission = decidePullRequestReleaseAdmission({
      decision,
      releaseRequired: false,
      target: 'DEV-2664',
    })

    if (machineRefusal !== null) {
      expect(mergeAdmission.kind).toBe('refuse')
      expect(machineRefusal).toContain(rung.name)
      if (mergeAdmission.kind === 'refuse') expect(mergeAdmission.message).toContain(rung.name)
    }
  })
})

test('a project without explicit release requirements returns before changed-path git work', () => {
  const project = {
    path: '/fixture',
    settings: {
      trunk: 'main',
      release: { rungs: [{ name: 'production', branch: 'main' }] },
    },
  } as Project
  expect(
    pullRequestReleaseDecisionAtHead(project, '/path/that/does/not/exist', {
      headCommit: 'head',
      baseBranch: 'main',
    }),
  ).toEqual({ decided: true, required: [], rungs: [], error: null, changedPaths: null })
})

test('a missing merge-base object is release lookup failure, not a changed-path verdict', () => {
  const repository = mkdtempSync(join(tmpdir(), 'pr-release-missing-object-'))
  temporaryRepositories.push(repository)
  fixtureGit(repository, 'init', '--initial-branch=main')
  writeFixture(repository, 'base.txt')
  fixtureGit(repository, 'add', 'base.txt')
  fixtureGit(repository, 'commit', '-m', 'base')
  const base = fixtureGit(repository, 'rev-parse', 'HEAD')
  const origin = join(repository, 'origin.git')
  fixtureGit(repository, 'init', '--bare', origin)
  fixtureGit(repository, 'remote', 'add', 'origin', origin)
  fixtureGit(repository, 'switch', '-c', 'change')
  writeFixture(repository, 'head.txt')
  fixtureGit(repository, 'add', 'head.txt')
  fixtureGit(repository, 'commit', '-m', 'head')
  const head = fixtureGit(repository, 'rev-parse', 'HEAD')
  fixtureGit(repository, 'switch', 'main')
  writeFixture(repository, 'remote.txt')
  fixtureGit(repository, 'add', 'remote.txt')
  fixtureGit(repository, 'commit', '-m', 'remote tip')
  fixtureGit(repository, 'push', '-u', 'origin', 'main')
  fixtureGit(repository, 'switch', 'change')
  removeLooseObject(repository, base)
  const project = {
    path: repository,
    name: 'missing-object',
    settings: {
      trunk: 'main',
      release: {
        rungs: [{ name: 'hosted-api', branch: 'main', requiredWhenChanged: ['**'] }],
      },
    },
  } as Project

  expect(() =>
    pullRequestReleaseDecisionAtHead(project, repository, {
      headCommit: head,
      baseBranch: 'main',
    }),
  ).toThrow(/failed during release merge-base lookup:[\s\S]*git fetch --all --prune/)
})

test('a migration-carrying commit preserves one path read for release and local store notices', () => {
  const repository = mkdtempSync(join(tmpdir(), 'pr-release-migrations-'))
  temporaryRepositories.push(repository)
  fixtureGit(repository, 'init', '--initial-branch=main')
  writeFixture(repository, 'README.md')
  fixtureGit(repository, 'add', 'README.md')
  fixtureGit(repository, 'commit', '-m', 'base')
  const base = fixtureGit(repository, 'rev-parse', 'HEAD')
  const origin = join(repository, 'origin.git')
  fixtureGit(repository, 'init', '--bare', origin)
  fixtureGit(repository, 'remote', 'add', 'origin', origin)
  fixtureGit(repository, 'push', '-u', 'origin', 'main')

  fixtureGit(repository, 'switch', '-c', 'migration-change')
  const migrationPaths = [
    'shared/record/migrations/0042_record.sql',
    'orchestrator/migrations/0251_orchestrator.sql',
    'hub/migrations/0064_hub.sql',
  ]
  for (const path of migrationPaths) writeFixture(repository, path)
  fixtureGit(repository, 'add', ...migrationPaths)
  fixtureGit(repository, 'commit', '-m', 'add migrations')
  const head = fixtureGit(repository, 'rev-parse', 'HEAD')
  const project = {
    path: repository,
    name: 'fixture',
    settings: {
      trunk: 'main',
      release: {
        rungs: [
          {
            name: 'hosted-api',
            branch: 'main',
            requiredWhenChanged: ['shared/record/migrations/**'],
          },
        ],
      },
    },
  } as Project
  const migrationDecision = pullRequestReleaseDecisionAtHead(project, repository, {
    headCommit: head,
    baseBranch: 'main',
  })
  expect(migrationDecision.decided).toBe(true)
  expect(explicitlyRequiredRungs(migrationDecision)).toEqual(['hosted-api'])
  expect(pullRequestStoreMigrationNotice(migrationDecision.changedPaths ?? [])).toContain(
    `${PLATFORM_SLUG} machine update on each machine`,
  )
  expect(
    pullRequestCreationOutput({
      output: 'created pull request',
      releaseDecision: migrationDecision,
      target: '42',
    }),
  ).toContain(
    `this change changes 1 local store migration file in orchestrator/migrations/ (first: orchestrator/migrations/0251_orchestrator.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  )

  const closureFailureDecision = pullRequestReleaseDecisionAtHead(
    {
      ...project,
      settings: {
        ...project.settings,
        release: {
          ...project.settings.release!,
          rungs: [
            {
              name: 'hosted-api',
              branch: 'main',
              requiredWhenChanged: ['shared/record/migrations/**'],
              entryPoints: ['missing-release-entry.ts'],
            },
          ],
        },
      },
    },
    repository,
    { headCommit: head, baseBranch: 'main' },
  )
  expect(closureFailureDecision.decided).toBe(false)
  const closureFailureOutput = pullRequestCreationOutput({
    output: 'created pull request',
    releaseDecision: closureFailureDecision,
    target: '42',
  })
  expect(closureFailureOutput).toContain('release rung requirement could not be decided:')
  expect(closureFailureOutput).toContain(
    `this change changes 1 local store migration file in orchestrator/migrations/ (first: orchestrator/migrations/0251_orchestrator.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  )

  const pathFailureOutput = pullRequestCreationOutput({
    output: 'created pull request',
    releaseDecision: {
      decided: false,
      required: [],
      rungs: [],
      error: 'changed-path lookup failed',
      changedPaths: null,
    },
    target: '42',
  })
  expect(pathFailureOutput).toContain('release rung requirement could not be decided:')
  expect(pathFailureOutput).not.toContain('local store migration')

  fixtureGit(repository, 'switch', '-c', 'ordinary-change', base)
  writeFixture(repository, 'ordinary.txt')
  fixtureGit(repository, 'add', 'ordinary.txt')
  fixtureGit(repository, 'commit', '-m', 'ordinary change')
  const ordinaryDecision = pullRequestReleaseDecisionAtHead(project, repository, {
    headCommit: fixtureGit(repository, 'rev-parse', 'HEAD'),
    baseBranch: 'main',
  })
  expect(pullRequestStoreMigrationNotice(ordinaryDecision.changedPaths ?? [])).toBeNull()
})

test('an explicitly required release rung refuses before the pull request is merged', async () => {
  registerProject([])
  recordPassingGate()
  let merged = false
  expect(
    async () =>
      await mergePullRequest(
        '42',
        cwd,
        adapter({
          releaseDecision: () => decided(plan('hosted-api', 'explicit')),
          merge: () => {
            merged = true
            return 'unexpected'
          },
        }),
      ),
  ).toThrow(`${PLATFORM_SLUG} pr merge 42 --release-required`)
  expect(merged).toBe(false)
})
