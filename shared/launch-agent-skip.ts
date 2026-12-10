import { readMachineValue } from './machine-config.ts'
import { MACHINE_SLEEP_SCHEDULE_LABEL, RECORD_TUNNEL_SCHEDULE_LABEL } from './schedule-policy.ts'

export type LaunchAgentSkipFacts = {
  platform: NodeJS.Platform
  modelHostAlias: string
  recordTunnelApp: string
  flyctlOnPath: boolean
  machineSleepProvider: string
}

/** Decide whether an installer omits a launch agent from plain machine facts. */
export function launchAgentSkipReason(label: string, facts: LaunchAgentSkipFacts): string | null {
  if (label === MACHINE_SLEEP_SCHEDULE_LABEL && facts.platform === 'darwin') {
    return 'machine sleep is installed only on Linux'
  }
  if (label === 'com.user.local-model-tunnel' && !facts.modelHostAlias) {
    return 'model_host.ssh_alias is unset'
  }
  if (label === RECORD_TUNNEL_SCHEDULE_LABEL && !facts.recordTunnelApp) {
    return 'record.tunnel_app is unset'
  }
  if (label === RECORD_TUNNEL_SCHEDULE_LABEL && !facts.flyctlOnPath) {
    return 'flyctl is not on PATH'
  }
  if (label === MACHINE_SLEEP_SCHEDULE_LABEL && !facts.machineSleepProvider) {
    return 'machine.sleep.provider is unset'
  }
  return null
}

/** Read the same machine configuration and PATH sources used by the installer. */
export function gatherLaunchAgentSkipFacts(): LaunchAgentSkipFacts {
  return {
    platform: process.platform,
    modelHostAlias: readMachineValue('model_host.ssh_alias'),
    recordTunnelApp: readMachineValue('record.tunnel_app'),
    flyctlOnPath: Bun.which('flyctl') !== null,
    machineSleepProvider: readMachineValue('machine.sleep.provider'),
  }
}

if (import.meta.main) {
  const [command, label] = process.argv.slice(2)
  if (command !== 'skip-reason' || !label) {
    throw new Error('working form: bun shared/launch-agent-skip.ts skip-reason <label>')
  }
  const reason = launchAgentSkipReason(label, gatherLaunchAgentSkipFacts())
  if (reason) console.log(reason)
}
