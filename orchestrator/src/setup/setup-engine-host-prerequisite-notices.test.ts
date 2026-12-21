import { expect, test } from 'bun:test'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { GH_APT_REMEDY, PLISTUTIL_REMEDY } from './linux-host-notices.ts'
import { proposeSetup } from './setup-engine.ts'

const plan = (facts: typeof machine) =>
  proposeSetup(resolveWorktreeLifecycle, facts, [], [], [], [], [], [], [], { state: 'not-set' })

test('setup plan carries the shared host prerequisite rows on a Linux distribution install', () => {
  const linux = {
    ...machine,
    installationKind: 'distribution' as const,
    os: { ...machine.os, platform: 'linux' as const, wsl: false },
    hostPrerequisites: {
      gitPath: '/bin/git',
      gitVersion: '2.56.1',
      relativePathsRequired: false,
      ghPath: '/bin/gh',
      ghPrChecksBucket: true,
      gitIdentity: { name: true, email: true },
      gitleaksPath: '/bin/gitleaks',
      plistutilPath: null,
      clockSynchronized: true,
    },
  }
  expect(plan(linux).notices).toContainEqual(
    expect.objectContaining({ fix: PLISTUTIL_REMEDY, blocking: false }),
  )
  expect(plan({ ...linux, hostPrerequisites: null }).notices.map(({ fix }) => fix)).not.toContain(
    PLISTUTIL_REMEDY,
  )
})

test('a missing gh on Linux names the apt route instead of a bare install', () => {
  const linux = {
    ...machine,
    os: { ...machine.os, platform: 'linux' as const },
    gh: { path: null, version: null, loggedIn: false },
  }
  expect(plan(linux).notices).toContainEqual(
    expect.objectContaining({ message: 'gh is missing', fix: GH_APT_REMEDY, blocking: true }),
  )
})
