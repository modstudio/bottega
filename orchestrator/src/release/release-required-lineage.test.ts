import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { selectReleaseEvidence } from '../lineage/release-lineage-evidence.ts'
import type { Project } from '../project/projects.ts'
import { incomingRequiredRungGuard, releaseRequiredRungsAfterMainMove } from './release-required.ts'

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
    recordLineageDecision: () => {},
    now: () => now++,
  })
  expect(result.refusal).toBeNull()
  expect(result.warning).toContain('cannot tell')
  expect(result.warning).toContain('git fetch --all --prune')
})

test('pr merge sees hosted lastGood from another machine when the local ledger is empty', async () => {
  let deployed = false
  const evidence = await selectReleaseEvidence({
    live: async () => ({ error: 'probe unavailable' }),
    hosted: async () => ({ commit: 'hosted-last-good' }),
    local: () => ({ commit: null }),
  })
  const result = await releaseRequiredRungsAfterMainMove({
    project,
    mergeCommit: 'merge',
    rungs: [
      {
        rung: 'hosted-api',
        branch: 'main',
        required: true,
        requiredBy: 'explicit',
        reason: null,
        declaresLive: true,
        declaresDeploy: true,
        canDeployFromTree: true,
      },
    ],
    runner: {
      newestLive: () => (evidence.source === 'none' ? null : evidence.commit),
      contains: (_project, ancestor, descendant) =>
        ancestor === 'merge' && descendant === 'hosted-last-good',
      release: () => {
        deployed = true
        throw new Error('release should not run')
      },
    },
  })

  expect(result.satisfied).toBe(true)
  expect(result.releases[0]?.outputTail).toBe('already live at hosted-last-good')
  expect(deployed).toBe(false)
})
