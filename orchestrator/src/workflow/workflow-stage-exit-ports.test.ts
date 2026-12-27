import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import type { Project } from '../project/project-read.ts'
import { changeLeaseHeld, foreignChangeLeaseHeld } from './workflow-change-lease.ts'
import {
  closeExitMet,
  gateExitMet,
  implementExitMet,
  landExitMet,
  type PullRequestExitAdapter,
  pullRequestFact,
  releaseExitMet,
  resourcesReconciled,
  reviewExitMet,
  updateExitMet,
} from './workflow-stage-exit-ports.ts'

describe('changeLeaseHeld', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z')

  test('requires this session to hold an unexpired lease', () => {
    expect(
      changeLeaseHeld(
        { ownerSession: 'owner', leaseUntil: '2026-12-25T12:01:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(true)
    expect(
      changeLeaseHeld(
        { ownerSession: 'other', leaseUntil: '2026-12-25T12:01:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(false)
    expect(
      changeLeaseHeld(
        { ownerSession: 'owner', leaseUntil: '2026-12-25T12:00:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(false)
  })
})

describe('foreignChangeLeaseHeld', () => {
  const now = Date.parse('2026-12-27T03:00:00.000Z')

  test('is true only for another session with a future expiry', () => {
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'holder', leaseUntil: '2026-12-27T04:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(true)
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'caller', leaseUntil: '2026-12-27T04:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(false)
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'holder', leaseUntil: '2026-12-27T02:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(false)
    expect(foreignChangeLeaseHeld({ ownerSession: null, leaseUntil: null }, 'caller', now)).toBe(
      false,
    )
  })
})

describe('resourcesReconciled', () => {
  test('provision requires at least one intent and every resource present', () => {
    expect(resourcesReconciled('provision', [])).toBe(false)
    expect(resourcesReconciled('provision', [{ id: 'tree', observed: 'present' }])).toBe(true)
    expect(
      resourcesReconciled('provision', [
        { id: 'tree', observed: 'present' },
        { id: 'ports', observed: 'unknown' },
      ]),
    ).toBe(false)
  })

  test('clean permits only absent resources or resources with an uncleared claim', () => {
    const resources = [
      { id: 'tree', observed: 'absent' },
      { id: 'ports', observed: 'present' },
    ]
    expect(resourcesReconciled('clean', resources)).toBe(false)
    expect(
      resourcesReconciled('clean', resources, [{ resourceId: 'ports', clearedAt: null }]),
    ).toBe(true)
    expect(
      resourcesReconciled('clean', resources, [
        { resourceId: 'ports', clearedAt: '2026-12-25T12:00:00.000Z' },
      ]),
    ).toBe(false)
  })
})

describe('stage exit fact judgments', () => {
  test('implement requires bound terminal runs and no open question', () => {
    expect(implementExitMet([], new Set())).toBe(false)
    expect(implementExitMet([{ rootId: 'run-1', status: 'ok' }], new Set())).toBe(true)
    expect(implementExitMet([{ rootId: 'run-1', status: 'running' }], new Set())).toBe(false)
    expect(implementExitMet([{ rootId: 'run-1', status: 'ok' }], new Set(['run-1']))).toBe(false)
  })

  test('review requires a complete measured admission', () => {
    expect(reviewExitMet({ kind: 'measured', complete: true })).toBe(true)
    expect(reviewExitMet({ kind: 'measured', complete: false })).toBe(false)
    expect(reviewExitMet({ kind: 'unmeasured' })).toBe(false)
  })

  test('gate requires a passing gate number', () => {
    expect(gateExitMet(12)).toBe(true)
    expect(gateExitMet(null)).toBe(false)
  })

  test('land requires a landing commit on the configured landing branch', () => {
    expect(landExitMet('merge-sha', 'main', true)).toBe(true)
    expect(landExitMet(null, 'main', true)).toBe(false)
    expect(landExitMet('merge-sha', null, true)).toBe(false)
    expect(landExitMet('merge-sha', 'main', false)).toBe(false)
  })

  test('release requires proof for every required rung', () => {
    expect(releaseExitMet(['staging', 'production'], new Set(['staging', 'production']))).toBe(true)
    expect(releaseExitMet(['staging', 'production'], new Set(['staging']))).toBe(false)
  })

  test('update requires a landing commit contained by the registered checkout', () => {
    expect(updateExitMet('merge-sha', true)).toBe(true)
    expect(updateExitMet('merge-sha', false)).toBe(false)
    expect(updateExitMet(null, true)).toBe(false)
  })

  test('close requires the tracker done category', () => {
    expect(closeExitMet('done')).toBe(true)
    expect(closeExitMet('active')).toBe(false)
  })
})

describe('pull request stage exit port', () => {
  const commit = 'head-sha'
  const database = testDatabaseFixture(() => {})
  const project = (
    requiredChecks: string[],
    settings: Partial<Project['settings']> = {},
  ): Project => ({
    recordId: 'project-record',
    name: 'fixture',
    path: '/fixture',
    stack: 'bun',
    canon: false,
    retiredAt: null,
    settings: {
      trunk: 'main',
      release: { rungs: [], mergeMethod: 'squash', requiredChecks },
      ...settings,
    },
  })
  const request = {
    stage: 'pull request' as const,
    changeId: 'change-1',
    project: 'fixture',
    cursorRecordId: 'cursor-record',
    session: 'session',
    workflowKey: 'DEV-1',
    branch: 'DEV-1-work',
    worktree: '/fixture',
  }
  const pullRequest = (headRefOid = commit, state: 'OPEN' | 'CLOSED' | 'MERGED' = 'OPEN') => ({
    number: 42,
    state,
    headRefName: 'DEV-1-work',
    headRefOid,
    title: 'Change',
    mergeCommit: null,
    mergedAt: null,
  })
  const adapter = (overrides: Partial<PullRequestExitAdapter> = {}): PullRequestExitAdapter => ({
    pullRequests: () => ({ pullRequests: [pullRequest()], truncated: false }),
    checks: () => [{ name: 'ci', bucket: 'pass', state: 'SUCCESS', link: 'https://ci' }],
    passingGate: () => null,
    landingState: () => ({ remoteLandingTip: 'base', mergeBase: 'base' }),
    ...overrides,
  })
  const fact = (requiredChecks: string[], fake: PullRequestExitAdapter) =>
    pullRequestFact(
      request,
      {
        database: database(),
        project: project(requiredChecks),
        binding: async () => {
          throw new Error('not used by the pull request fact')
        },
      },
      commit,
      fake,
    )
  const expectStageRemedy = (result: { remedy: string }) => {
    expect(result.remedy).not.toContain(`${PLATFORM_SLUG} pr merge`)
  }

  test('an open head with every required check passing meets the exit', () => {
    expect(fact(['ci'], adapter())).toMatchObject({ met: true })
  })

  test.each([
    ['pending', 'PENDING'],
    ['failing', 'FAILURE'],
  ])('a %s required check leaves the named proof unmet', (_label, state) => {
    const result = fact(
      ['ci'],
      adapter({
        checks: () => [
          {
            name: 'ci',
            bucket: state === 'PENDING' ? 'pending' : 'fail',
            state,
            link: 'https://ci',
          },
        ],
      }),
    )
    expect(result).toMatchObject({ met: false })
    expect(result.description).toContain(`ci: ${state}`)
    expect(result.remedy).toContain(`make every named check pass on ${commit}`)
    expectStageRemedy(result)
  })

  test('a merged pull request meets the exit for the land stage to verify', () => {
    const result = fact(
      ['ci'],
      adapter({
        pullRequests: () => ({ pullRequests: [pullRequest(commit, 'MERGED')], truncated: false }),
        checks: () => {
          throw new Error('merged pull requests do not need check proof')
        },
      }),
    )
    expect(result).toEqual({
      met: true,
      description: `pull request #42 is merged at ${commit}; the land stage verifies the landing`,
      remedy: '',
    })
  })

  test('a merged pull request at another head leaves the exit unmet', () => {
    const result = fact(
      ['ci'],
      adapter({
        pullRequests: () => ({
          pullRequests: [pullRequest('older-head', 'MERGED')],
          truncated: false,
        }),
      }),
    )
    expect(result).toEqual({
      met: false,
      description: `pull request #42 merged older-head, not the change head ${commit}`,
      remedy: 'open a pull request for the change head, then retry workflow next',
    })
  })

  test('a closed pull request leaves the exit unmet with the reopen remedy', () => {
    const result = fact(
      ['ci'],
      adapter({
        pullRequests: () => ({ pullRequests: [pullRequest(commit, 'CLOSED')], truncated: false }),
      }),
    )
    expect(result).toMatchObject({ met: false })
    expect(result.description).toContain('is CLOSED, not open')
    expect(result.remedy).toContain('gh pr reopen 42')
    expectStageRemedy(result)
  })

  test('a truncated listing does not report an unseen head pull request as absent', () => {
    const result = fact(
      ['ci'],
      adapter({
        pullRequests: () => ({ pullRequests: [pullRequest('other-head')], truncated: true }),
      }),
    )
    expect(result).toMatchObject({ met: false })
    expect(result.description).toContain('listing was truncated at 100 rows')
    expect(result.description).toContain(`head pull request for ${commit} could not be seen`)
    expectStageRemedy(result)
  })

  test('a moved pull request head leaves the exit unmet', () => {
    const result = fact(
      ['ci'],
      adapter({
        pullRequests: () => ({ pullRequests: [pullRequest('moved-sha')], truncated: false }),
      }),
    )
    expect(result).toMatchObject({ met: false })
    expect(result.description).toContain(`head changed from ${commit} to moved-sha`)
    expect(result.remedy).toContain('synchronize the branch tree')
    expectStageRemedy(result)
  })

  test('a project without required checks uses the passing gate at the head', () => {
    expect(fact([], adapter({ passingGate: () => 17 }))).toMatchObject({ met: true })
    const missing = fact([], adapter())
    expect(missing).toMatchObject({ met: false })
    expect(missing.description).toContain(`no passing local gate is recorded`)
    expect(missing.remedy).toContain(`${PLATFORM_SLUG} gate run`)
    expectStageRemedy(missing)
  })

  test('a moved landing branch requires a fresh gate without naming pr merge', () => {
    const result = fact(
      [],
      adapter({
        passingGate: () => 17,
        landingState: () => ({ remoteLandingTip: 'new-base', mergeBase: 'base' }),
      }),
    )
    expect(result).toMatchObject({ met: false })
    expect(result.description).toContain('landing branch main moved to new-base')
    expect(result.remedy).toContain(`bring the branch up to origin/main`)
    expect(result.remedy).toContain(`${PLATFORM_SLUG} gate run`)
    expectStageRemedy(result)
  })

  test.each([
    ['landing branch', { trunk: ' ' }],
    ['release policy', { release: undefined }],
  ] as const)(
    'an unconfigured project with no %s gathers no forge or git facts',
    (_label, settings) => {
      let reads = 0
      const fake = adapter({
        pullRequests: () => {
          reads += 1
          return { pullRequests: [pullRequest()], truncated: false }
        },
        checks: () => {
          reads += 1
          return []
        },
        landingState: () => {
          reads += 1
          return { remoteLandingTip: '', mergeBase: '' }
        },
      })
      const result = pullRequestFact(
        request,
        {
          database: database(),
          project: project(['ci'], settings),
          binding: async () => {
            throw new Error('not used by the pull request fact')
          },
        },
        commit,
        fake,
      )
      expect(reads).toBe(0)
      expect(result).toEqual({
        met: false,
        description: 'project fixture has no landing branch and release policy',
        remedy: `${PLATFORM_SLUG} project set fixture --settings '<settings with trunk and release>'`,
      })
      expectStageRemedy(result)
    },
  )
})
