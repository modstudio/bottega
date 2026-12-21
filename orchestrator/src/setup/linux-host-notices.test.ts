import { expect, test } from 'bun:test'
import {
  CLOCK_SYNC_REMEDY,
  GH_APT_REMEDY,
  GIT_CORE_PPA_REMEDY,
  GIT_IDENTITY_REMEDY,
  GITLEAKS_REMEDY,
  type HostPrerequisiteFacts,
  type LinuxHostFacts,
  linuxHostNotices,
  PLISTUTIL_REMEDY,
  versionAtLeast,
} from './linux-host-notices.ts'

const ready: HostPrerequisiteFacts = {
  gitPath: '/usr/bin/git',
  gitVersion: '2.56.1',
  relativePathsRequired: true,
  ghPath: '/usr/bin/gh',
  ghPrChecksBucket: true,
  gitIdentity: { name: true, email: true },
  gitleaksPath: '/home/op/.local/bin/gitleaks',
  plistutilPath: '/usr/bin/plistutil',
  clockSynchronized: true,
}

const host = (overrides: Partial<HostPrerequisiteFacts> | null): LinuxHostFacts => ({
  platform: 'linux',
  wsl: false,
  installationKind: 'distribution',
  machineLevel: 'full',
  schedules: [],
  scheduleManager: true,
  scheduleLinger: true,
  scheduleUser: 'operator',
  prerequisites: overrides === null ? null : { ...ready, ...overrides },
})

const notices = (overrides: Partial<HostPrerequisiteFacts> | null) =>
  linuxHostNotices(host(overrides))

test('a fully prepared host raises no prerequisite notice', () => {
  expect(notices({})).toEqual([])
  expect(notices(null)).toEqual([])
})

test('prerequisite notices apply only on Linux', () => {
  expect(linuxHostNotices({ ...host({ gitleaksPath: null }), platform: 'darwin' })).toEqual([])
})

test('compares dotted versions numerically', () => {
  expect(versionAtLeast('2.48.0', '2.48.0')).toBe(true)
  expect(versionAtLeast('2.100.0', '2.48.0')).toBe(true)
  expect(versionAtLeast('2.43.0', '2.48.0')).toBe(false)
})

test('git older than 2.48 is a gap only where a recipe sets relativePaths', () => {
  expect(notices({ gitVersion: '2.43.0' })).toEqual([
    expect.objectContaining({ fix: GIT_CORE_PPA_REMEDY, blocking: false }),
  ])
  expect(notices({ gitVersion: '2.48.0' })).toEqual([])
  expect(notices({ gitVersion: '2.43.0', relativePathsRequired: false })).toEqual([])
  expect(notices({ gitVersion: '2.43.0', relativePathsRequired: null })).toEqual([])
  expect(notices({ gitVersion: null })).toEqual([])
})

test('a gh without the bucket field names the apt repository route', () => {
  expect(notices({ ghPrChecksBucket: false })).toEqual([
    expect.objectContaining({ fix: GH_APT_REMEDY, blocking: false }),
  ])
  expect(notices({ ghPrChecksBucket: true })).toEqual([])
  expect(notices({ ghPath: null, ghPrChecksBucket: null })).toEqual([])
})

test('an unreadable gh capability says so without a failure', () => {
  expect(notices({ ghPrChecksBucket: null })).toEqual([
    {
      message: 'gh pr merge support could not be read',
      fix: null,
      blocking: false,
      prerequisite: true,
    },
  ])
})

test('a developer checkout on Linux gets the prerequisite rows but no schedule notices', () => {
  const checkout = { ...host({ gitleaksPath: null }), installationKind: 'checkout' as const }
  expect(linuxHostNotices({ ...checkout, scheduleLinger: false })).toEqual([
    expect.objectContaining({ fix: GITLEAKS_REMEDY }),
  ])
})

test('a missing git identity names the config commands', () => {
  for (const identity of [
    { name: false, email: true },
    { name: true, email: false },
  ])
    expect(notices({ gitIdentity: identity })).toEqual([
      expect.objectContaining({ fix: GIT_IDENTITY_REMEDY, blocking: false }),
    ])
  expect(notices({ gitIdentity: null })).toEqual([])
})

test('a missing gitleaks names the release download', () => {
  expect(notices({ gitleaksPath: null })).toEqual([
    expect.objectContaining({ fix: GITLEAKS_REMEDY, blocking: false }),
  ])
})

test('a missing plistutil names the libplist-utils package', () => {
  expect(notices({ plistutilPath: null })).toEqual([
    expect.objectContaining({ fix: PLISTUTIL_REMEDY, blocking: false }),
  ])
})

test('an unsynchronized clock names timedatectl, and an unreadable one says so', () => {
  expect(notices({ clockSynchronized: false })).toEqual([
    expect.objectContaining({ fix: CLOCK_SYNC_REMEDY, blocking: false }),
  ])
  expect(notices({ clockSynchronized: null })).toEqual([
    expect.objectContaining({ fix: null, blocking: false }),
  ])
})
