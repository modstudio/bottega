import { expect, test } from 'bun:test'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { proposeSetup } from './setup-engine.ts'
import type { SetupFacts } from './setup-facts.ts'
import { wslSystemdSteps } from './wsl-systemd-remedy.ts'

const noticesFor = (overrides: Partial<SetupFacts>) =>
  proposeSetup(
    resolveWorktreeLifecycle,
    {
      ...machine,
      installationKind: 'distribution',
      os: { platform: 'linux', arch: 'x64', wsl: true },
      scheduleManager: false,
      ...overrides,
    },
    [],
    [],
    [],
  ).notices

test('names the WSL systemd steps only when schedules need an unreachable manager', () => {
  expect(noticesFor({})).toContainEqual({
    message: 'systemd user manager is unavailable in WSL',
    fix: wslSystemdSteps(),
    blocking: false,
  })
  expect(
    noticesFor({ os: { platform: 'linux', arch: 'x64', wsl: false } }).some(
      ({ fix }) => fix === wslSystemdSteps(),
    ),
  ).toBe(false)
  expect(noticesFor({ scheduleManager: true }).some(({ fix }) => fix === wslSystemdSteps())).toBe(
    false,
  )
  expect(
    noticesFor({
      os: { platform: 'darwin', arch: 'arm64', wsl: false },
      scheduleManager: null,
    }).some(({ fix }) => fix === wslSystemdSteps()),
  ).toBe(false)
  expect(
    noticesFor({ machineLevel: 'record', schedules: [] }).some(
      ({ fix }) => fix === wslSystemdSteps(),
    ),
  ).toBe(false)
})
