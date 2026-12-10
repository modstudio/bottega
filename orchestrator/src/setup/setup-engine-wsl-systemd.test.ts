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

test('characterizes the Linux host notices before they are shared with doctor', () => {
  const notices = noticesFor({
    scheduleLinger: false,
    scheduleUser: 'operator',
    schedules: [
      {
        label: 'com.user.record-tunnel',
        installed: true,
        loaded: true,
        definitionMatches: true,
      },
    ],
  }).filter(
    ({ message }) =>
      message.startsWith('systemd user manager') || message.includes('linger is off'),
  )

  expect(notices).toEqual([
    {
      message: 'systemd user manager is unavailable in WSL',
      fix: wslSystemdSteps(),
      blocking: false,
    },
    {
      message: 'systemd user timers and the record tunnel stop at logout because linger is off',
      fix: 'loginctl enable-linger operator',
      blocking: false,
    },
  ])
})
