import { expect, test } from 'bun:test'
import { isWslProcVersion, wslSystemdRemedy, wslSystemdSteps } from './wsl-systemd-remedy.ts'

test('recognizes WSL from simulated proc versions', () => {
  expect(isWslProcVersion('Linux version 6.1.0-microsoft-standard-WSL2')).toBe(true)
  expect(isWslProcVersion('Linux version 5.15.0-generic')).toBe(false)
  expect(isWslProcVersion(null)).toBe(false)
})

test('names every required WSL systemd enablement step', () => {
  const steps = wslSystemdSteps()

  expect(steps).toContain('/etc/wsl.conf')
  expect(steps).toContain('systemd=true')
  expect(steps).toContain('wsl.exe --shutdown')
  expect(steps).toContain('WSL 2')
})

test('returns WSL systemd steps only when the user manager is unreachable', () => {
  const facts = (wsl: boolean, scheduleManager: boolean | null) => ({
    os: { platform: 'linux' as const, arch: 'x64' as const, wsl },
    scheduleManager,
  })

  expect(wslSystemdRemedy(facts(true, false))).toBe(wslSystemdSteps())
  expect(wslSystemdRemedy(facts(false, false))).toBeNull()
  expect(wslSystemdRemedy(facts(true, true))).toBeNull()
  expect(wslSystemdRemedy(facts(true, null))).toBeNull()
})
