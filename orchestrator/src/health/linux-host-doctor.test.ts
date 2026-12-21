import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LinuxHostFacts } from '../setup/linux-host-notices.ts'
import { wslSystemdSteps } from '../setup/wsl-systemd-remedy.ts'
import { linuxHostDoctorReport } from './linux-host-doctor.ts'

const healthy: LinuxHostFacts = {
  platform: 'linux',
  wsl: false,
  installationKind: 'distribution',
  machineLevel: 'full',
  schedules: [
    {
      label: 'com.user.orch-sweep',
      installed: true,
      loaded: true,
      definitionMatches: true,
    },
  ],
  scheduleManager: true,
  scheduleLinger: true,
  scheduleUser: 'operator',
}

const report = (overrides: Partial<LinuxHostFacts> = {}) =>
  linuxHostDoctorReport('linux', 'distribution', 'full', () => ({ ...healthy, ...overrides }))

test('prints one passing Linux host line when setup sees no gaps', () => {
  expect(report()).toEqual({
    lines: ['linux host     pass — setup host notices clear'],
    failed: false,
  })
})

test('prints shared non-blocking WSL and linger notices with their fixes', () => {
  expect(report({ wsl: true, scheduleManager: false, scheduleLinger: false }).lines).toEqual([
    'linux host',
    `  systemd user manager is unavailable in WSL; run ${wslSystemdSteps()}`,
    '  systemd user timers stop at logout because linger is off; run loginctl enable-linger operator',
  ])
  expect(report({ wsl: true, scheduleManager: false }).failed).toBe(false)
})

test('prints the most severe schedule gap with the setup fix without failing doctor', () => {
  const result = report({
    schedules: [
      {
        label: 'com.user.orch-sweep',
        installed: false,
        loaded: false,
        definitionMatches: false,
      },
    ],
  })

  expect(result).toEqual({
    lines: [
      'linux host',
      `  com.user.orch-sweep missing; run ${PLATFORM_SLUG} machine setup apply`,
    ],
    failed: false,
  })
})

test('reports unreadable schedule facts with the reading command', () => {
  expect(report({ schedules: null })).toEqual({
    lines: [
      'linux host',
      `  could not read schedule units; run ${PLATFORM_SLUG} machine setup plan`,
    ],
    failed: false,
  })
})

test('does not gather Linux decisions off Linux', () => {
  let reads = 0
  expect(
    linuxHostDoctorReport('darwin', 'distribution', 'full', () => {
      reads += 1
      return healthy
    }),
  ).toEqual({ lines: [], failed: false })
  expect(reads).toBe(0)
})

test('does not report schedule gaps where setup does not require schedules', () => {
  expect(
    report({
      machineLevel: 'record',
      schedules: [
        {
          label: 'com.user.orch-sweep',
          installed: false,
          loaded: false,
          definitionMatches: false,
        },
      ],
    }),
  ).toEqual({ lines: ['linux host     pass — setup host notices clear'], failed: false })
})

test('suppresses not-loaded gaps when the systemd user manager is unreachable', () => {
  expect(
    report({
      scheduleManager: false,
      schedules: [
        {
          label: 'com.user.orch-sweep',
          installed: true,
          loaded: false,
          definitionMatches: true,
        },
      ],
    }),
  ).toEqual({ lines: ['linux host     pass — setup host notices clear'], failed: false })
})

test('prints a prerequisite gap with its fix and does not fail doctor', () => {
  const result = report({
    prerequisites: {
      gitPath: '/usr/bin/git',
      gitVersion: '2.56.1',
      relativePathsRequired: false,
      ghPath: '/usr/bin/gh',
      ghPrChecksBucket: true,
      gitIdentity: { name: true, email: true },
      gitleaksPath: null,
      plistutilPath: '/usr/bin/plistutil',
      clockSynchronized: true,
    },
  })
  expect(result.lines[0]).toBe('linux host')
  expect(result.lines[1]).toContain('gitleaks is missing')
  expect(result.lines[1]).toContain('; fix: download gitleaks_')
  expect(result.failed).toBe(false)
})

test('passes the injected relativePaths need to the gather readers', () => {
  let seen: boolean | null | undefined
  linuxHostDoctorReport(
    'linux',
    'distribution',
    'full',
    (readers) => {
      seen = readers?.relativePathsRequired?.()
      return healthy
    },
    true,
  )
  expect(seen).toBe(true)
})
