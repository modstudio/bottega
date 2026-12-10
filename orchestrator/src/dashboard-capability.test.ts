import { expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  DASHBOARD_CAPABILITY_PATH_ENV,
  DASHBOARD_CAPABILITY_TOKEN_ENV,
} from '../../shared/dashboard-capability.ts'
import { PRODUCT_CLI_ENTRYPOINT } from '../../shared/install-root.ts'
import { dashboardCapabilityAuthorized, dashboardServeCommand } from './dashboard-capability.ts'

test('dashboard capability recognizes installed and checkout serve commands only', () => {
  expect(dashboardServeCommand(`${PLATFORM_SLUG} dashboard start --port 7778`)).toBe(true)
  expect(dashboardServeCommand(`/opt/app/bin/${PLATFORM_SLUG} dashboard start --port 7778`)).toBe(
    true,
  )
  expect(
    dashboardServeCommand(`bun --no-env-file cli/${PLATFORM_SLUG}.ts dashboard start --port 7778`),
  ).toBe(true)
  expect(
    dashboardServeCommand(
      `bun --no-env-file /opt/app/cli/${PLATFORM_SLUG}.ts dashboard start --port 7778`,
    ),
  ).toBe(true)
  expect(
    dashboardServeCommand(
      `bun --no-env-file /opt/app/${PRODUCT_CLI_ENTRYPOINT} dashboard start --port 7778`,
    ),
  ).toBe(true)
  expect(dashboardServeCommand('bun --no-env-file hub/src/cli.ts serve --port 7778')).toBe(true)
  expect(dashboardServeCommand('bun /opt/app/hub/src/cli.ts serve --port 7778')).toBe(true)
  expect(dashboardServeCommand('bun hub/src/cli.ts collect --watch')).toBe(false)
  expect(dashboardServeCommand(`not-${PLATFORM_SLUG} dashboard start --port 7778`)).toBe(false)
})

test('dashboard capability reads the full process command line', () => {
  const capabilityDir = mkdtempSync(join(tmpdir(), 'dashboard-capability-'))
  const capabilityPath = join(capabilityDir, 'capability.json')
  const token = 'a'.repeat(64)
  chmodSync(capabilityDir, 0o700)
  writeFileSync(capabilityPath, JSON.stringify({ token, pid: process.pid }), { mode: 0o600 })
  const previousPath = process.env[DASHBOARD_CAPABILITY_PATH_ENV]
  const previousToken = process.env[DASHBOARD_CAPABILITY_TOKEN_ENV]
  process.env[DASHBOARD_CAPABILITY_PATH_ENV] = capabilityPath
  process.env[DASHBOARD_CAPABILITY_TOKEN_ENV] = token
  const spawn = spyOn(Bun, 'spawnSync').mockImplementation((() => ({
    exitCode: 0,
    signalCode: null,
    exitedDueToTimeout: false,
    stdout: Buffer.from(`${PLATFORM_SLUG} dashboard start --port 7778\n`),
    stderr: Buffer.from(''),
  })) as unknown as typeof Bun.spawnSync)
  try {
    expect(dashboardCapabilityAuthorized()).toBe(true)
    expect(spawn).toHaveBeenCalledWith(['ps', '-ww', '-p', String(process.pid), '-o', 'command='], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    })
  } finally {
    spawn.mockRestore()
    rmSync(capabilityDir, { recursive: true, force: true })
    if (previousPath === undefined) delete process.env[DASHBOARD_CAPABILITY_PATH_ENV]
    else process.env[DASHBOARD_CAPABILITY_PATH_ENV] = previousPath
    if (previousToken === undefined) delete process.env[DASHBOARD_CAPABILITY_TOKEN_ENV]
    else process.env[DASHBOARD_CAPABILITY_TOKEN_ENV] = previousToken
  }
})
