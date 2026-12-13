import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import { incomingRequiredRungGuard } from './release-required.ts'

test('machine update reports an unfetched commit as cannot-tell without refusing', async () => {
  let now = 0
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
