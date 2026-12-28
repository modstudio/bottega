import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RECORD_API_ORIGIN } from '../../../shared/brand.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import {
  type CommandCapture,
  classifySetupFacts,
  gatherDockerFactWhenRequired,
  gatherKeystoreSetupFact,
  gatherLinuxHostFacts,
  type HarnessName,
  KNOWN_HARNESSES,
} from './setup-facts.ts'

const temporary: string[] = []

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const command = (stdout: string, exitCode = 0): CommandCapture => ({
  exitCode,
  stdout,
  stderr: '',
  timedOut: false,
  error: null,
})

function facts(overrides: Partial<Parameters<typeof classifySetupFacts>[0]> = {}) {
  const harnesses = Object.fromEntries(
    KNOWN_HARNESSES.map((name) => [
      name,
      { path: `/bin/${name}`, version: command(`${name} 1.2.3`), auth: 'unknown' as const },
    ]),
  ) as Record<HarnessName, { path: string; version: CommandCapture; auth: 'unknown' }>
  return classifySetupFacts({
    machineLevel: null,
    recordApiUrl: RECORD_API_ORIGIN,
    recordApiConfigured: false,
    platform: 'linux',
    arch: 'x64',
    wsl: true,
    bun: { path: '/bin/bun', version: '1.3.0' },
    node: { path: '/bin/node', version: command('v24.0.0') },
    git: { path: '/bin/git', version: command('git version 2.51.0') },
    gh: { path: '/bin/gh', version: command('gh version 2.80.0'), auth: command('', 0) },
    harnesses,
    localModelHost: { ok: false, detail: 'unset' },
    sandboxRuntime: {
      available: false,
      location: '/runtime',
      missingSystemDependencies: [],
      condition: 'the sandbox runtime is not installed completely',
      remedy:
        'the sandbox runtime is not installed completely; reinstall the sandbox runtime at /runtime, then retry',
      fixes: ['reinstall the sandbox runtime at /runtime, then retry'],
      sandboxProbeUnavailableReason: null,
    },
    ...overrides,
  })
}

test('classifies missing binaries, versions, gh login, and the gathered WSL decision', () => {
  const captured = facts({ git: { path: null, version: null }, scheduleManager: false })
  expect(captured.os.wsl).toBe(true)
  expect(captured.scheduleManager).toBe(false)
  expect(captured.git).toEqual({ path: null, version: null })
  expect(captured.node).toEqual({ path: '/bin/node', version: '24.0.0' })
  expect(captured.gh).toEqual({ path: '/bin/gh', version: '2.80.0', loggedIn: true })
  expect(captured.harnesses.codex.version).toBe('1.2.3')

  expect(
    facts({ gh: { path: '/bin/gh', version: command('gh 2.80.0'), auth: command('', 1) } }).gh
      .loggedIn,
  ).toBe(false)
})

test('keeps non-Linux WSL and schedule manager facts absent', () => {
  const captured = facts({
    platform: 'darwin',
    arch: 'arm64',
    wsl: false,
  })

  expect(captured.os.wsl).toBe(false)
  expect(captured.scheduleManager).toBeNull()
})

test('keeps unreadable Linux schedule facts unknown', () => {
  const captured = gatherLinuxHostFacts({
    platform: 'linux',
    procVersion: () => 'Linux version 6.1.0',
    installationKind: () => 'distribution',
    machineLevel: () => 'full',
    schedules: () => {
      throw new Error('systemctl output unreadable')
    },
    scheduleManager: () => true,
    scheduleLinger: () => true,
    scheduleUser: () => 'operator',
  })

  expect(captured.schedules).toBeNull()
})

test('does not probe Docker when no discovered repository needs it', async () => {
  let probed = false
  expect(
    await gatherDockerFactWhenRequired(false, async () => {
      probed = true
      throw new Error('must not run')
    }),
  ).toBeNull()
  expect(probed).toBe(false)
})

test('harnesses without an auth strategy remain unknown', () => {
  const captured = facts()
  expect(captured.harnesses.claude.auth).toBe('unknown')
  expect(captured.harnesses.opencode.auth).toBe('unknown')
  expect(captured.harnesses.goose.auth).toBe('unknown')
})

test('classifies the gathered MCP path once and falls back to the harness path', () => {
  const captured = facts({
    harnesses: Object.fromEntries(
      KNOWN_HARNESSES.map((name) => [
        name,
        {
          path: `/bin/${name}`,
          ...(name === 'claude' ? { mcpPath: '/real/claude' } : {}),
          version: command(`${name} 1.2.3`),
          auth: 'unknown' as const,
        },
      ]),
    ) as Parameters<typeof classifySetupFacts>[0]['harnesses'],
  })

  expect(captured.harnesses.claude.mcpPath).toBe('/real/claude')
  expect(captured.harnesses.codex.mcpPath).toBe('/bin/codex')
})

test('gathers the keystore value, source, and injected Linux probe result', () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-keystore-fact-'))
  temporary.push(root)
  const env = { BOTTEGA_CONFIG_HOME: root }
  expect(gatherKeystoreSetupFact(env, 'linux', () => ({ usable: true }))).toEqual({
    value: 'keychain',
    source: { kind: 'default' },
    keychainUsable: true,
  })

  setMachineValue('machine.keystore', 'file', env)
  let probed = false
  expect(
    gatherKeystoreSetupFact(env, 'linux', () => {
      probed = true
      return { usable: false, kind: 'no-unlocked-collection' }
    }),
  ).toEqual({
    value: 'file',
    source: { kind: 'machine-file' },
    keychainUsable: null,
  })
  expect(probed).toBe(false)
  expect(gatherKeystoreSetupFact(env, 'darwin', () => ({ usable: true }))).toEqual({
    value: 'file',
    source: { kind: 'machine-file' },
    keychainUsable: null,
  })
})

test('classifies injected Linux keychain probe failures without parsing messages', () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-keystore-failure-'))
  temporary.push(root)
  const env = { BOTTEGA_CONFIG_HOME: root }

  for (const kind of ['libsecret-missing', 'no-session-bus'] as const) {
    expect(
      gatherKeystoreSetupFact({ ...env, BOTTEGA_STATE_HOME: root }, 'linux', () => ({
        usable: false,
        kind,
      })).keychainUsable,
    ).toBe(false)
  }
  for (const kind of ['no-unlocked-collection', 'other'] as const) {
    expect(() => gatherKeystoreSetupFact(env, 'linux', () => ({ usable: false, kind }))).toThrow(
      'cannot read the keychain keystore',
    )
  }
})

test('gathers prerequisite facts on Linux only, whatever the installation kind', () => {
  const prerequisites = {
    gitPath: '/usr/bin/git',
    gitVersion: '2.56.1',
    relativePathsRequired: null,
    ghPath: null,
    ghPrChecksBucket: null,
    gitIdentity: null,
    gitleaksPath: null,
    plistutilPath: null,
    clockSynchronized: null,
  }
  const readers = {
    installationKind: () => 'distribution' as const,
    machineLevel: () => 'full' as const,
    schedules: () => [],
    scheduleManager: () => true,
    scheduleLinger: () => true,
    scheduleUser: () => 'operator',
    prerequisites: () => prerequisites,
  }
  expect(gatherLinuxHostFacts({ ...readers, platform: 'linux' }).prerequisites).toEqual(
    prerequisites,
  )
  expect(
    gatherLinuxHostFacts({ ...readers, installationKind: () => 'checkout', platform: 'linux' })
      .prerequisites,
  ).toEqual(prerequisites)
  expect(gatherLinuxHostFacts({ ...readers, platform: 'darwin' }).prerequisites).toBeNull()
  expect(
    gatherLinuxHostFacts({
      ...readers,
      platform: 'linux',
      prerequisites: () => {
        throw new Error('timedatectl unreadable')
      },
    }).prerequisites,
  ).toBeNull()
})
