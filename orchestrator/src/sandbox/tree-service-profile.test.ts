import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import type { Project } from '../project/projects.ts'
import { isAtOrBelow } from './area-read-policy.ts'
import { treeServiceProfile } from './tree-service-profile.ts'

const project: Project = {
  recordId: 'fixture-id',
  name: 'fixture',
  path: '/projects/fixture',
  stack: 'node',
  canon: true,
  retiredAt: null,
  settings: {},
}

test('tree service write grants inside read denials are readable', () => {
  const stateRoot = '/operator/state'
  const profile = treeServiceProfile({
    worktree: '/projects/fixture/.claude/worktrees/run-42',
    runtimeDir: join(stateRoot, 'orchestrator/runs/run-42'),
    scratchDir: join(stateRoot, 'orchestrator/runs/run-42/scratch'),
    logDirectory: join(stateRoot, 'orchestrator/tree-services/run-42'),
    project,
    registeredProjects: [project],
    agent: 'codex',
    environment: { HOME: '/Users/operator', [STATE_HOME_ENV]: stateRoot },
  })

  expect(profile.filesystem.denyRead).toContain(stateRoot)
  const unreadableWriteRoots = profile.filesystem.allowWrite.filter(
    (writeRoot) =>
      profile.filesystem.denyRead.some((denyRoot) => isAtOrBelow(writeRoot, denyRoot)) &&
      !profile.filesystem.allowWithinDeny.some((readRoot) => isAtOrBelow(writeRoot, readRoot)),
  )
  expect(unreadableWriteRoots).toEqual([])
})
