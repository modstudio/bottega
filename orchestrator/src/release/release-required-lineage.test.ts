import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import {
  incomingRequiredRungGuard,
  machineUpdateRungRefusal,
  newestReleaseEvidence,
  type RequiredReleaseRunner,
  releaseRequiredRungsAfterMainMove,
} from './release-required.ts'
import type { ReleaseResult } from './release-service.ts'

const project = {
  recordId: '01990000-0000-7000-8000-000000001933',
  name: 'fixture',
  path: '/fixture',
  settings: {
    trunk: 'main',
    worktree: { recipePath: `${PLATFORM_SLUG}.jsonc` },
    release: {
      rungs: [
        {
          name: 'hosted-api',
          branch: 'main',
          deploy: 'deploy hosted-api',
          live: 'read live commit',
          requiredWhenChanged: ['shared/record/migrations/**'],
        },
      ],
    },
  },
} as Project

test('lineage check, release run, and override clear a coded machine update rung refusal', () => {
  const input = {
    incomingCommit: 'incoming-tip',
    requiredRungs: ['hosted-api'],
    provedCommits: new Map([['hosted-api', 'live-tip']]),
    liveIsAncestorOfIncoming: new Map([['hosted-api', false]]),
    requiredSinceLive: new Map([['hosted-api', true]]),
    project: 'fixture',
  }
  const rendered = machineUpdateRungRefusal({
    ...input,
    liveContainsIncoming: new Map([['hosted-api', false]]),
  })!
  expect(rendered).toContain('refusal: release.rung-unproved')
  expect(rendered).toContain(
    `${PLATFORM_SLUG} lineage check --evidence <live-commit> --target incoming-tip --kind release`,
  )
  expect(rendered).toContain(
    `${PLATFORM_SLUG} release run fixture --rung hosted-api --at incoming-tip`,
  )
  expect(rendered).toContain(
    `rerun with ${PLATFORM_SLUG} --override release.rung-unproved --reason <why the refusal does not apply>`,
  )
  expect(
    machineUpdateRungRefusal({ ...input, liveContainsIncoming: new Map([['hosted-api', true]]) }),
  ).toBeNull()
})

test('machine update reports an unfetched commit as cannot-tell without refusing', async () => {
  let now = 0
  const result = await incomingRequiredRungGuard(project, 'main', {
    resolve: (ref) => (ref === 'HEAD' ? 'current' : 'incoming'),
    changedPaths: () => ['shared/record/migrations/0251.sql'],
    entryClosure: () => new Map(),
    newestLive: () => 'unfetched-live',
    lineage: () => ({
      answer: 'cannot-tell',
      relation: 'cannot-tell',
      reason: 'missing object unfetched-live',
      establishingCommand: 'git fetch --all --prune',
      elapsedMs: 3,
    }),
    now: () => now++,
  })
  expect(result.refusal).toBeNull()
  expect(result.warning).toContain('cannot tell')
  expect(result.warning).toContain('git fetch --all --prune')
})

test('a later not-covered rung still refuses after an earlier cannot-tell rung', async () => {
  const twoRungProject = {
    ...project,
    settings: {
      ...project.settings,
      release: {
        rungs: [
          {
            name: 'unknown-first',
            branch: 'main',
            deploy: 'deploy unknown-first',
            live: 'read unknown-first',
            requiredWhenChanged: ['shared/**'],
          },
          {
            name: 'uncovered-second',
            branch: 'main',
            deploy: 'deploy uncovered-second',
            live: 'read uncovered-second',
            requiredWhenChanged: ['shared/**'],
          },
        ],
      },
    },
  } as Project
  let now = 0
  const result = await incomingRequiredRungGuard(twoRungProject, 'main', {
    resolve: (ref) => (ref === 'HEAD' ? 'current' : 'incoming'),
    changedPaths: () => ['shared/schema.ts'],
    entryClosure: () => new Map(),
    newestLive: (_project, rung) => `${rung}-live`,
    lineage: (_project, evidence) =>
      evidence === 'unknown-first-live'
        ? {
            answer: 'cannot-tell',
            relation: 'cannot-tell',
            reason: 'missing object unknown-first-live',
            establishingCommand: 'git fetch --all --prune',
            elapsedMs: 1,
          }
        : {
            answer: 'not-covered',
            relation: 'diverged',
            reason: 'the live evidence does not cover the target',
            elapsedMs: 1,
          },
    now: () => now++,
  })

  expect(result.warning).toContain('unknown-first')
  expect(result.refusal).toContain('required rung uncovered-second')
})

test('production evidence adapter selects hosted lastGood for the right rung with an empty ledger', async () => {
  const result = await newestReleaseEvidence(project, 'hosted-api', {
    live: () => ({ ok: false, kind: 'nonzero-exit', failure: 'probe unavailable' }),
    recordClient: () => ({
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' }],
      }),
    }),
    destination: async (_name, _settings, client) => {
      expect((await client.whoami()).activeSpaceId).toBe('space-a')
      return 'space-a'
    },
    latest: async (projectId, destinationSpaceId) => {
      expect(projectId).toBe(project.recordId!)
      expect(destinationSpaceId).toBe('space-a')
      return {
        items: [
          { rung: 'other', lastGood: { candidateCommit: 'wrong-rung' } },
          { rung: 'hosted-api', lastGood: { candidateCommit: 'hosted-last-good' } },
        ],
      }
    },
    local: () => null,
  })

  expect(result).toBe('hosted-last-good')
})

const requiredPlan = {
  rung: 'hosted-api',
  branch: 'main',
  required: true,
  requiredBy: 'explicit' as const,
  reason: null,
  declaresLive: true,
  declaresDeploy: true,
}

const successfulRelease = (): ReleaseResult =>
  ({
    exitCode: 0,
    outputTail: 'pending 0',
    liveMatchesCandidate: true,
    alreadyLive: false,
  }) as ReleaseResult

const releaseRunner = (overrides: Partial<RequiredReleaseRunner>): RequiredReleaseRunner => ({
  newestLive: () => null,
  contains: () => ({ covered: false, elapsedMs: 1 }),
  release: successfulRelease,
  ...overrides,
})

test('post-merge cannot-tell evidence releases and reports its establishing command', async () => {
  let deployed = false
  const report = await releaseRequiredRungsAfterMainMove({
    project,
    mergeCommit: 'merge',
    rungs: [requiredPlan],
    runner: releaseRunner({
      newestLive: () => ({
        cannotTell: 'hosted release evidence is unavailable',
        establishingCommand: `${PLATFORM_SLUG} release run fixture --rung hosted-api`,
      }),
      release: () => {
        deployed = true
        return successfulRelease()
      },
    }),
  })

  expect(report.satisfied).toBe(true)
  expect(report.releases[0]?.outputTail).toContain('hosted release evidence is unavailable')
  expect(report.releases[0]?.outputTail).toContain(
    `establish it with ${PLATFORM_SLUG} release run fixture --rung hosted-api`,
  )
  expect(deployed).toBe(true)
})

test('post-merge containment failure releases and reports its establishing command', async () => {
  let deployed = false
  const report = await releaseRequiredRungsAfterMainMove({
    project,
    mergeCommit: 'merge',
    rungs: [requiredPlan],
    runner: releaseRunner({
      newestLive: () => 'live-commit',
      contains: () => {
        throw new Error('missing object live-commit; git fetch --all --prune, then retry')
      },
      release: () => {
        deployed = true
        return successfulRelease()
      },
    }),
  })

  expect(report.satisfied).toBe(true)
  expect(report.releases[0]?.outputTail).toContain('missing object live-commit')
  expect(report.releases[0]?.outputTail).toContain('git fetch --all --prune')
  expect(deployed).toBe(true)
})
