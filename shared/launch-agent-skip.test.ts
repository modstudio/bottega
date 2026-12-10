import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from './brand.ts'
import {
  gatherLaunchAgentSkipFacts,
  type LaunchAgentSkipFacts,
  launchAgentSkipReason,
} from './launch-agent-skip.ts'
import { setMachineValue } from './machine-config.ts'

const configured: LaunchAgentSkipFacts = {
  platform: 'linux',
  recordTunnelApp: 'record-app',
  flyctlOnPath: true,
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
      launchAgentSkipReason('com.user.record-tunnel', { ...configured, flyctlOnPath: false }),
    ).toBe('flyctl is not on PATH')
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
