import { PLATFORM_SLUG } from './brand.ts'
import type { ConfigEnvironment } from './config-directory.ts'
import { resolveHostedUrl } from './hosted-url.ts'
import { readMachineValue } from './machine-config.ts'
import { MACHINE_SLEEP_SCHEDULE_LABEL, RECORD_TUNNEL_SCHEDULE_LABEL } from './schedule-policy.ts'

export type ManagedCanonCheckoutFacts = {
  registered: number
  unavailable: number
  canonMirrorKeyConfigured?: boolean
}

export type LaunchAgentSkipFacts = {
  platform: NodeJS.Platform
  recordTunnelApp: string
  flyCliOnPath: boolean
  machineSleepProvider: string
  hostedUrl: string
  managedCanonCheckouts: ManagedCanonCheckoutFacts | null
  platformProjectRegistered: boolean | null
}

type CommandLookup = (command: string) => string | null

/** Find Fly's CLI under either name exposed by its installer. */
export function flyCliPath(which: CommandLookup = Bun.which): string | null {
  return which('flyctl') ?? which('fly')
}

/** Render the Fly CLI path for shell command substitution. */
export function flyPathOutput(which: CommandLookup = Bun.which): string {
  return flyCliPath(which) ?? ''
}

function managedCanonCheckoutSkipReason(facts: LaunchAgentSkipFacts): string | null {
  if (!facts.managedCanonCheckouts) return null
  if (facts.managedCanonCheckouts.registered === 0) {
    return 'no managed project checkout is registered'
  }
  if (facts.managedCanonCheckouts.unavailable === 0) return null
  return `${facts.managedCanonCheckouts.unavailable} managed project checkout${facts.managedCanonCheckouts.unavailable === 1 ? '' : 's'} are unavailable`
}

function linuxScheduleSkipReason(label: string, facts: LaunchAgentSkipFacts): string | null {
  if (label === 'com.user.hub-note-maintenance' && !facts.hostedUrl) {
    return 'machine config hub.url is unset'
  }
  if (label === 'com.user.orch-canon-eval' && facts.platformProjectRegistered === false) {
    return `project ${PLATFORM_SLUG} is not registered`
  }
  if (label !== 'com.user.orch-canon-audit' && label !== 'com.user.orch-canon-mirror') {
    return null
  }
  const checkoutReason = managedCanonCheckoutSkipReason(facts)
  if (checkoutReason) return checkoutReason
  if (
    label === 'com.user.orch-canon-mirror' &&
    facts.managedCanonCheckouts?.canonMirrorKeyConfigured === false
  ) {
    return 'no managed project has a non-blank canonMirrorKey setting'
  }
  return null
}

/** Decide whether an installer omits a launch agent from plain machine facts. */
export function launchAgentSkipReason(label: string, facts: LaunchAgentSkipFacts): string | null {
  if (label === MACHINE_SLEEP_SCHEDULE_LABEL && facts.platform === 'darwin') {
    return 'machine sleep is installed only on Linux'
  }
  if (label === RECORD_TUNNEL_SCHEDULE_LABEL && !facts.recordTunnelApp) {
    return 'record.tunnel_app is unset'
  }
  if (label === RECORD_TUNNEL_SCHEDULE_LABEL && !facts.flyCliOnPath) {
    return "neither flyctl nor fly is on PATH — install Fly's CLI or link one into a PATH directory"
  }
  if (label === MACHINE_SLEEP_SCHEDULE_LABEL && !facts.machineSleepProvider) {
    return 'machine.sleep.provider is unset'
  }
  if (facts.platform === 'linux') return linuxScheduleSkipReason(label, facts)
  return null
}

/** Read the same machine configuration and PATH sources used by the installer. */
export function gatherLaunchAgentSkipFacts(
  managedCanonCheckouts: ManagedCanonCheckoutFacts | null = null,
  platformProjectRegistered: boolean | null = null,
  environment: ConfigEnvironment = process.env,
): LaunchAgentSkipFacts {
  return {
    platform: process.platform,
    recordTunnelApp: readMachineValue('record.tunnel_app', environment),
    flyCliOnPath: flyCliPath() !== null,
    machineSleepProvider: readMachineValue('machine.sleep.provider', environment),
    hostedUrl: resolveHostedUrl(environment) ?? '',
    managedCanonCheckouts,
    platformProjectRegistered,
  }
}

if (import.meta.main) {
  const [command, label] = process.argv.slice(2)
  if (command === 'fly-path') {
    console.log(flyPathOutput())
  } else {
    if (command !== 'skip-reason' || !label) {
      throw new Error(
        'working form: bun shared/launch-agent-skip.ts fly-path | skip-reason <label>',
      )
    }
    const reason = launchAgentSkipReason(label, gatherLaunchAgentSkipFacts())
    if (reason) console.log(reason)
  }
}
