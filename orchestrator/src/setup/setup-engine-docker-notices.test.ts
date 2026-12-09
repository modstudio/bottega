import { expect, test } from 'bun:test'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import type { RepositoryFacts } from './repository-facts-types.ts'
import { proposeSetup } from './setup-engine.ts'
import type { SetupFacts } from './setup-facts.ts'

const repository = {
  name: 'compose-project',
  path: '/work/compose-project',
  runsThroughDocker: true,
} as RepositoryFacts

function plan(docker: SetupFacts['docker'], runsThroughDocker = true) {
  const machine = {
    machineLevel: 'full',
    os: { platform: 'linux', arch: 'x64', wsl: false },
    git: { path: '/bin/git', version: '1' },
    gh: { path: '/bin/gh', version: '1', loggedIn: true },
    sandboxRuntime: { available: true, fixes: [] },
    docker,
  } as unknown as SetupFacts
  return proposeSetup(
    resolveWorktreeLifecycle,
    machine,
    [{ ...repository, runsThroughDocker }],
    [],
    [],
  )
}

test('setup emits Docker notices only for a Docker-run project with unusable Docker', () => {
  const unavailable = {
    engine: false,
    composePlugin: false,
    daemon: false,
    userInGroup: false,
    user: 'dev',
    osRelease: {
      id: 'ubuntu',
      idLike: ['debian'],
      versionCodename: 'noble',
      ubuntuCodename: 'noble',
    },
  }
  const messages = plan(unavailable)
    .notices.map(({ message }) => message)
    .filter((message) => /docker/i.test(message))
  expect(messages).toHaveLength(4)
  expect(messages.every((message) => message.includes('compose-project'))).toBe(true)
  expect(plan(unavailable, false).notices.some(({ message }) => /docker/i.test(message))).toBe(
    false,
  )
})

test('setup emits no Docker notice when every prerequisite is usable', () => {
  const notices = plan({
    engine: true,
    composePlugin: true,
    daemon: true,
    userInGroup: true,
    user: 'dev',
    osRelease: null,
  }).notices
  expect(notices.some(({ message }) => /docker/i.test(message))).toBe(false)
})
