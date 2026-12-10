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
  linuxHostDoctorReport(() => ({ ...healthy, ...overrides }))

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

test('prints every schedule gap with the setup fix without failing doctor', () => {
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
      `  com.user.orch-sweep not-loaded; run ${PLATFORM_SLUG} machine setup apply`,
      `  com.user.orch-sweep definition-drifted; run ${PLATFORM_SLUG} machine setup apply`,
    ],
    failed: false,
  })
})

test('reports unreadable schedule facts with the reading command', () => {
  expect(report({ schedules: null })).toEqual({
    lines: [
      'linux host',
      `  could not read schedule units; run systemctl --user list-units ${PLATFORM_SLUG}-*`,
    ],
    failed: false,
  })
})

test('reports nothing and reads no Linux decisions on macOS', () => {
  expect(report({ platform: 'darwin' })).toEqual({ lines: [], failed: false })
})
