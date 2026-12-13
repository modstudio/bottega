import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import { incomingRequiredRungGuard, newestReleaseEvidence } from './release-required.ts'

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

test('machine update reports an unfetched commit as cannot-tell without refusing', async () => {
  let now = 0
  const result = await incomingRequiredRungGuard(project, 'main', {
    resolve: (ref) => (ref === 'HEAD' ? 'current' : 'incoming'),
    changedPaths: () => ['shared/record/migrations/0251.sql'],
    entryClosure: () => new Map(),
    newestLive: () => 'unfetched-live',
    contains: () => false,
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
    contains: () => false,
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
