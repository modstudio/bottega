// concern: record-tunnel-error
/** Owns record tunnel configuration classification and its unconfigured and down remedies. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { runningInstallationKind } from '../../../shared/install-root.ts'
import { launchdOwnerCommand, scheduleInstallerCommand } from '../../../shared/launchd-owners.ts'
import { recordTunnelUnitName } from '../../../shared/record-tunnel.ts'
import { installerRemedy } from '../health/launch-agent-doctor.ts'

const CONNECTION_FAILURE =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b|failed to connect|connection (?:refused|closed|reset)|connect(?:ion)? timed out|connection timeout/i

/** Render the supervised tunnel restart remedy for the host platform. */
export function recordTunnelDownRemedy(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? `run systemctl --user restart ${recordTunnelUnitName(platform)}`
    : `run launchctl kickstart -k gui/$(id -u)/${recordTunnelUnitName(platform)}`
}

/** Render the configuration and installation remedy for this running installation. */
export function recordTunnelUnconfiguredRemedy(platform: NodeJS.Platform): string {
  const ownerInstallCommand = installerRemedy(
    runningInstallationKind(import.meta.dir, process.env),
    launchdOwnerCommand('ops'),
  )
  if (!ownerInstallCommand) throw new Error('record tunnel remedy has no installer command')
  const installCommand = scheduleInstallerCommand(platform, ownerInstallCommand)
  return `run ${PLATFORM_SLUG} machine config set --machine record.tunnel_app <fly-app>, then re-run ${installCommand} to install ${recordTunnelUnitName(platform)}`
}

export type RecordTunnelConfigurationFacts = {
  requiresTunnel: boolean
  tunnelApp: string
}

/** Decide whether this machine needs the record tunnel but has no app configured for it. */
export function recordTunnelIsUnconfigured(facts: RecordTunnelConfigurationFacts): boolean {
  return facts.requiresTunnel && !facts.tunnelApp
}

/** Add the applicable supervised-tunnel remedy only to connection-class failures. */
export function recordTunnelFailure(
  message: string,
  facts: RecordTunnelConfigurationFacts,
  platform: NodeJS.Platform,
): string {
  if (!CONNECTION_FAILURE.test(message)) return message
  if (recordTunnelIsUnconfigured(facts))
    return `${message}\nrecord tunnel is unconfigured; ${recordTunnelUnconfiguredRemedy(platform)}`
  if (!facts.tunnelApp) return message
  return `${message}\nrecord tunnel ${recordTunnelUnitName(platform)} is unavailable; ${recordTunnelDownRemedy(platform)}`
}
