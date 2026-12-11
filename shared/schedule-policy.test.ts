import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  LAUNCHD_TEMPLATE_PATHS,
  MAINTENANCE_SCHEDULE_LABELS,
  NOT_SCHEDULED_BY_THIS_INSTALL,
  RESTART_ON_UPDATE_MAINTENANCE_LABELS,
  RETIRED_LAUNCHD_SCHEDULE_LABELS,
  SYSTEMD_TEMPLATE_DIRECTORY,
  SYSTEMD_UNITS,
  scheduleExpectation,
  systemdActivationUnits,
} from './schedule-policy.ts'

const checkoutOwners = [{ label: 'com.user.hub-collect', checkoutOnly: true }] as const

test('the checkout installer removes every retired launchd schedule', () => {
  const installScript = readFileSync(resolve(import.meta.dir, '..', 'ops', 'install.sh'), 'utf8')
  for (const label of RETIRED_LAUNCHD_SCHEDULE_LABELS) {
    expect(installScript).toContain(`remove_skipped_agent "${label}"`)
  }
})

test('collector expectation follows platform and installation ownership', () => {
  const label = 'com.user.hub-collect'
  expect(
    scheduleExpectation(label, 'darwin', 'distribution', 'full', checkoutOwners).scheduled,
  ).toBe(true)
  expect(
    scheduleExpectation(label, 'linux', 'distribution', 'full', checkoutOwners).scheduled,
  ).toBe(true)
  expect(scheduleExpectation(label, 'darwin', 'checkout', 'record', checkoutOwners).scheduled).toBe(
    true,
  )
  expect(scheduleExpectation(label, 'linux', 'checkout', 'full', checkoutOwners)).toEqual({
    scheduled: false,
    reason: NOT_SCHEDULED_BY_THIS_INSTALL,
  })
  for (const platform of ['darwin', 'linux'] as const) {
    expect(scheduleExpectation(label, platform, 'distribution', 'record', checkoutOwners)).toEqual({
      scheduled: false,
      reason: NOT_SCHEDULED_BY_THIS_INSTALL,
    })
  }
  expect(
    scheduleExpectation(label, 'win32', 'distribution', 'full', checkoutOwners).scheduled,
  ).toBe(false)
  expect(scheduleExpectation(label, 'win32', 'checkout', 'full', checkoutOwners).scheduled).toBe(
    false,
  )
})

test('a non-checkout-only owner is not scheduled by a darwin checkout', () => {
  expect(
    scheduleExpectation('com.user.hub-collect', 'darwin', 'checkout', 'full', [
      { label: 'com.user.hub-collect', checkoutOnly: false },
    ]),
  ).toEqual({ scheduled: false, reason: NOT_SCHEDULED_BY_THIS_INSTALL })
})

test('service-only systemd labels activate their services', () => {
  expect(systemdActivationUnits('com.user.orch-board-watch')).toEqual(['orch-board-watch.service'])
  expect(systemdActivationUnits('com.user.hub-collect')).toEqual(['hub-collect.service'])
})

test('declared restart-on-update labels exclude the deploy-critical record tunnel', () => {
  const root = resolve(import.meta.dir, '..')
  const systemdLongRunning = MAINTENANCE_SCHEDULE_LABELS.filter((label) =>
    SYSTEMD_UNITS[label].some(
      (unit) =>
        unit.endsWith('.service') &&
        /^Type=simple$/m.test(
          readFileSync(resolve(root, SYSTEMD_TEMPLATE_DIRECTORY, unit), 'utf8'),
        ),
    ),
  )
  const launchdLongRunning = MAINTENANCE_SCHEDULE_LABELS.filter((label) =>
    /<key>KeepAlive<\/key>\s*<true\/>/.test(
      readFileSync(resolve(root, LAUNCHD_TEMPLATE_PATHS[label]), 'utf8'),
    ),
  )
  expect(systemdLongRunning).toEqual([
    'com.user.record-tunnel',
    // Its macOS KeepAlive does not respawn a clean SIGTERM exit; it adopts builds via non-zero exit.
    'com.user.orch-board-watch',
    ...RESTART_ON_UPDATE_MAINTENANCE_LABELS,
  ])
  expect(launchdLongRunning).toEqual([
    'com.user.record-tunnel',
    ...RESTART_ON_UPDATE_MAINTENANCE_LABELS,
  ])
})

test('release-owned launchd programs do not start from checkout-only paths', () => {
  const root = resolve(import.meta.dir, '..')
  for (const templatePath of Object.values(LAUNCHD_TEMPLATE_PATHS)) {
    const template = readFileSync(resolve(root, templatePath), 'utf8')
    const programArguments =
      /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(template)?.[1] ?? ''
    const programArgumentStrings = [...programArguments.matchAll(/<string>([^<]+)<\/string>/g)].map(
      (match) => match[1] ?? '',
    )
    expect(programArgumentStrings.length).toBeGreaterThan(0)
    expect(programArgumentStrings.some((argument) => argument.includes('__INSTALL_ROOT__'))).toBe(
      false,
    )
  }
})
