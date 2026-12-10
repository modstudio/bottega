import { describe, expect, test } from 'bun:test'
import { type LaunchAgentSkipFacts, launchAgentSkipReason } from './launch-agent-skip.ts'

const configured: LaunchAgentSkipFacts = {
  platform: 'linux',
  modelHostAlias: 'model-host',
  recordTunnelApp: 'record-app',
  flyctlOnPath: true,
  machineSleepProvider: 'hetzner',
}

describe('launch agent installer skip decision', () => {
  test('uses the installer reasons for every conditional agent', () => {
    expect(
      launchAgentSkipReason('com.user.local-model-tunnel', {
        ...configured,
        modelHostAlias: '',
      }),
    ).toBe('model_host.ssh_alias is unset')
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
})
