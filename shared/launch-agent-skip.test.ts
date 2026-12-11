import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CONCERNS, PLATFORM_SLUG } from './brand.ts'
import {
  flyCliPath,
  flyPathOutput,
  gatherLaunchAgentSkipFacts,
  type LaunchAgentSkipFacts,
  launchAgentSkipReason,
} from './launch-agent-skip.ts'
import { setMachineValue } from './machine-config.ts'

const configured: LaunchAgentSkipFacts = {
  platform: 'linux',
  recordTunnelApp: 'record-app',
  flyCliOnPath: true,
  machineSleepProvider: 'hetzner',
  hostedUrl: 'https://hub.example.test',
  managedCanonCheckouts: { registered: 1, unavailable: 0 },
  platformProjectRegistered: true,
}

describe('launch agent installer skip decision', () => {
  test('gathers the hosted URL from machine config', () => {
    const root = mkdtempSync(join(tmpdir(), 'launch-agent-skip-machine-config-'))
    const environment = { BOTTEGA_CONFIG_HOME: root }
    try {
      setMachineValue('hub.url', 'https://hub.example.test', environment)
      expect(gatherLaunchAgentSkipFacts(null, null, environment).hostedUrl).toBe(
        'https://hub.example.test',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('uses the installer reasons for every conditional agent', () => {
    expect(
      launchAgentSkipReason('com.user.record-tunnel', { ...configured, recordTunnelApp: '' }),
    ).toBe('record.tunnel_app is unset')
    expect(
      launchAgentSkipReason('com.user.record-tunnel', { ...configured, flyCliOnPath: false }),
    ).toBe(
      "neither flyctl nor fly is on PATH — install Fly's CLI or link one into a PATH directory",
    )
    expect(
      launchAgentSkipReason('com.user.machine-sleep', { ...configured, platform: 'darwin' }),
    ).toBe('machine sleep is installed only on Linux')
  })

  test('does not skip configured or unconditional agents', () => {
    expect(launchAgentSkipReason('com.user.record-tunnel', configured)).toBeNull()
    expect(launchAgentSkipReason('com.user.orch-record-sync', configured)).toBeNull()
    expect(launchAgentSkipReason('com.user.orch-load-sample', configured)).toBeNull()
  })

  test('skips Linux schedules whose hosted URL or managed checkouts are unavailable', () => {
    expect(
      launchAgentSkipReason('com.user.hub-note-maintenance', { ...configured, hostedUrl: '' }),
    ).toBe('machine config hub.url is unset')
    expect(
      launchAgentSkipReason('com.user.orch-canon-eval', {
        ...configured,
        platformProjectRegistered: false,
      }),
    ).toBe(`project ${PLATFORM_SLUG} is not registered`)
    expect(
      launchAgentSkipReason('com.user.orch-canon-audit', {
        ...configured,
        managedCanonCheckouts: { registered: 0, unavailable: 0 },
      }),
    ).toBe('no managed project checkout is registered')
    expect(
      launchAgentSkipReason('com.user.orch-canon-mirror', {
        ...configured,
        managedCanonCheckouts: { registered: 3, unavailable: 2 },
      }),
    ).toBe('2 managed project checkouts are unavailable')
    expect(
      launchAgentSkipReason('com.user.orch-canon-mirror', {
        ...configured,
        managedCanonCheckouts: {
          registered: 1,
          unavailable: 0,
          canonMirrorKeyConfigured: false,
        },
      }),
    ).toBe('no managed project has a non-blank canonMirrorKey setting')
  })

  test('keeps macOS schedules unchanged when Linux-only prerequisites are absent', () => {
    expect(
      launchAgentSkipReason('com.user.hub-note-maintenance', {
        ...configured,
        platform: 'darwin',
        hostedUrl: '',
        managedCanonCheckouts: { registered: 0, unavailable: 0 },
      }),
    ).toBeNull()
  })
})

describe('Fly CLI lookup', () => {
  test.each([
    ['only fly', { fly: '/usr/local/bin/fly' }, '/usr/local/bin/fly'],
    ['only flyctl', { flyctl: '/opt/homebrew/bin/flyctl' }, '/opt/homebrew/bin/flyctl'],
    [
      'both names',
      { flyctl: '/opt/homebrew/bin/flyctl', fly: '/usr/local/bin/fly' },
      '/opt/homebrew/bin/flyctl',
    ],
    ['neither name', {}, null],
  ] as const)('finds the CLI with %s on PATH', (_name, paths, expected) => {
    expect(flyCliPath((command) => paths[command as keyof typeof paths] ?? null)).toBe(expected)
  })

  test.each([
    ['only fly', { fly: '/usr/local/bin/fly' }, '/usr/local/bin/fly'],
    ['only flyctl', { flyctl: '/opt/homebrew/bin/flyctl' }, '/opt/homebrew/bin/flyctl'],
    ['neither name', {}, ''],
  ] as const)('renders the working-form output with %s on PATH', (_name, paths, expected) => {
    expect(flyPathOutput((command) => paths[command as keyof typeof paths] ?? null)).toBe(expected)
  })

  describe('from PATH', () => {
    let root: string
    let previousPath: string | undefined
    let originalWhich: typeof Bun.which

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'launch-agent-skip-path-'))
      previousPath = process.env.PATH
      originalWhich = Bun.which
      process.env.PATH = root
      Bun.which = ((command: string) =>
        originalWhich(command, { PATH: process.env.PATH })) as typeof Bun.which
    })

    afterEach(() => {
      Bun.which = originalWhich
      process.env.PATH = previousPath
      rmSync(root, { recursive: true, force: true })
    })

    test.each([
      ['only fly', true],
      ['neither name', false],
    ] as const)('gathers the Fly CLI PATH fact with %s present', (name, expected) => {
      if (name === 'only fly') {
        const fly = join(root, 'fly')
        writeFileSync(fly, '#!/bin/sh\n')
        chmodSync(fly, 0o755)
      }

      expect(
        gatherLaunchAgentSkipFacts(null, null, { BOTTEGA_CONFIG_HOME: root }).flyCliOnPath,
      ).toBe(expected)
    })
  })

  test('keeps direct Fly CLI lookup in one place', () => {
    const root = resolve(import.meta.dir, '..')
    const directLookup = new RegExp(String.raw`Bun\.which\(\s*['"](?:fly|flyctl)['"]\s*[,)]`)
    const discovered = [...CONCERNS, 'shared', 'scripts'].flatMap((concern) => [
      ...new Bun.Glob(`${concern}/**/*.{ts,tsx}`).scanSync({ cwd: root, onlyFiles: true }),
    ])
    const callers = discovered.filter((path) =>
      directLookup.test(readFileSync(resolve(root, path), 'utf8')),
    )
    const bun = 'Bun.'

    expect(directLookup.test(`${bun}which('flyctl')`)).toBe(true)
    expect(directLookup.test(`${bun}which('fly')`)).toBe(true)
    expect(directLookup.test(`${bun}which("flyctl", { PATH: p })`)).toBe(true)
    expect(directLookup.test(`${bun}which('flyctl2')`)).toBe(false)
    expect(discovered.length).toBeGreaterThan(0)
    expect(discovered).toContain('shared/launch-agent-skip.ts')
    expect(callers).toEqual([])
  })
})
