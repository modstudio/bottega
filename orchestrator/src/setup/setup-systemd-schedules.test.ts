import { expect, test } from 'bun:test'
import { requireSystemdUserManager } from './setup-systemd-schedules.ts'
import { wslSystemdSteps } from './wsl-systemd-remedy.ts'

const unavailable = (procVersion: string) => ({
  systemctl: () => '/usr/bin/systemctl',
  managerAvailable: () => false,
  procVersion: () => procVersion,
})

test('names the WSL systemd remedy when the user manager is unreachable', () => {
  expect(() =>
    requireSystemdUserManager(unavailable('Linux version 6.1.0-microsoft-standard-WSL2')),
  ).toThrow(`systemd user manager is unavailable; ${wslSystemdSteps()}`)
})

test('keeps the login-session remedy on non-WSL Linux', () => {
  expect(() => requireSystemdUserManager(unavailable('Linux version 5.15.0-generic'))).toThrow(
    'systemd user manager is unavailable; run setup from a login session that has a systemd user manager',
  )
})
