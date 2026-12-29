import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { launchdServicePath, systemdServicePath } from '../../../shared/service-path.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'

export const SSH_TUNNEL_SYSTEMD_PREFIX = `${PLATFORM_SLUG}-tunnel-`
export const SSH_TUNNEL_LAUNCHD_PREFIX = 'com.user.tunnel.'
export const TUNNEL_PAC_PORT = 1090
export const TUNNEL_PAC_LAUNCHD_LABEL = `com.user.${PLATFORM_SLUG}-proxy-pac`
export const TUNNEL_PAC_SYSTEMD_UNIT = `${PLATFORM_SLUG}-proxy-pac.service`
export const TUNNEL_PAC_URL = `http://127.0.0.1:${TUNNEL_PAC_PORT}/proxy.pac`
export const TUNNEL_PAC_NAME = 'proxy.pac'

export type SshTunnel = { alias: string; name: string; socksPort: number }
export type NamedSshTunnel =
  | { kind: 'browser'; name: string; localPort: number }
  | { kind: 'local'; name: string; localPort: number; remotePort: number }

export type TunnelDeclaration = SshTunnel | NamedSshTunnel

export function isLegacyTunnel(tunnel: TunnelDeclaration): tunnel is SshTunnel {
  return 'alias' in tunnel
}

export type RegisteredMachineNames =
  | { kind: 'read'; names: string[] }
  | { kind: 'unreadable'; message: string }

export type InstalledTunnelArtifact = Pick<SshTunnel, 'name'> & {
  alias: string | null
  socksPort: number | null
  named?: { entryId: string; declaration: string }
}
export type TunnelArtifactDecision = { remove: string[] }

/** Decide cleanup per installed artifact and its alias lineage. */
export function decideTunnelArtifactReconciliation(input: {
  desired: readonly SshTunnel[]
  installed: readonly InstalledTunnelArtifact[]
  observedNames: readonly string[]
}): TunnelArtifactDecision {
  const desiredNames = new Set(input.desired.map(({ name }) => name))
  const observed = new Set(input.observedNames)
  return {
    remove: input.installed.flatMap((artifact) => {
      if (desiredNames.has(artifact.name)) return []
      if (artifact.alias === null) return [artifact.name]
      const replacements = input.desired.filter(({ alias }) => alias === artifact.alias)
      if (!replacements.length || replacements.every(({ name }) => observed.has(name)))
        return [artifact.name]
      return []
    }),
  }
}

export function reusedRenamePortRefusal(
  desired: readonly SshTunnel[],
  installed: readonly InstalledTunnelArtifact[],
): string | null {
  for (const artifact of installed) {
    if (artifact.alias === null || artifact.socksPort === null) continue
    const replacement = desired.find(
      (candidate) =>
        candidate.alias === artifact.alias &&
        candidate.name !== artifact.name &&
        candidate.socksPort === artifact.socksPort,
    )
    if (replacement)
      return `machine.tunnels rename for ${replacement.alias} reuses SOCKS port ${replacement.socksPort} from ${artifact.name}; give ${replacement.name} a free SOCKS port in machine.tunnels, then retry \`${PLATFORM_SLUG} machine setup apply\``
  }
  return null
}

export function validateTunnelMachineNames(
  tunnels: readonly SshTunnel[],
  registeredNames: readonly string[],
  ownName: string | null,
): void {
  const known = new Set([...registeredNames, ...(ownName ? [ownName] : [])])
  const unknown = tunnels.find(({ name }) => !known.has(name))?.name
  if (!unknown) return
  throw new Error(
    `machine.tunnels names unregistered machine ${unknown}; on a joined machine run \`${PLATFORM_SLUG} machine rename --short-name ${unknown}\`, or on an unjoined machine run \`${PLATFORM_SLUG} machine join\`, then retry \`${PLATFORM_SLUG} machine setup apply\``,
  )
}

function tunnelRefusal(entry: string, detail: string): Error {
  return new Error(
    `machine.tunnels entry ${JSON.stringify(entry)} ${detail}; set the key with \`${PLATFORM_SLUG} config set machine.tunnels <ssh-alias>=<name>:<socks-port>\``,
  )
}

const namedForms = '<host>:<port> or <host>:<port>=127.0.0.1:<remote-port>'
const legacyForm = '<ssh-alias>=<name>:<socks-port>'

export function namedTunnelRefusal(entry: string, detail: string): Error {
  return new Error(
    `machine.tunnels entry ${JSON.stringify(entry)} ${detail}; set the key with \`${PLATFORM_SLUG} config set machine.tunnels\` using ${legacyForm}, ${namedForms}`,
  )
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

function parseTunnel(rawEntry: string): TunnelDeclaration {
  const entry = rawEntry.trim()
  const legacy = /^([A-Za-z0-9._-]+)=([a-z][a-z0-9-]{1,19}):(\d+)$/.exec(entry)
  if (legacy) {
    const socksPort = Number(legacy[3])
    if (!validPort(socksPort)) throw tunnelRefusal(rawEntry, 'has a socks port outside 1-65535')
    return { alias: legacy[1]!, name: legacy[2]!, socksPort }
  }
  const named = /^([a-z][a-z0-9-]{1,19}):(\d+)(?:=127\.0\.0\.1:(\d+))?$/.exec(entry)
  if (!named) throw namedTunnelRefusal(rawEntry, 'does not match an accepted form')
  const [, name, local, remote] = named
  const localPort = Number(local)
  const remotePort = Number(remote)
  if (!validPort(localPort) || (remote && !validPort(remotePort)))
    throw namedTunnelRefusal(rawEntry, 'has a port outside 1-65535')
  if (localPort === TUNNEL_PAC_PORT)
    throw namedTunnelRefusal(rawEntry, `uses the proxy file server port ${TUNNEL_PAC_PORT}`)
  return remote
    ? { kind: 'local', name: name!, localPort, remotePort }
    : { kind: 'browser', name: name!, localPort }
}

function localPort(tunnel: TunnelDeclaration): number {
  return isLegacyTunnel(tunnel) ? tunnel.socksPort : tunnel.localPort
}

function validateDeclaredTunnels(tunnels: readonly TunnelDeclaration[]): void {
  const browsers = tunnels.filter((tunnel) => isLegacyTunnel(tunnel) || tunnel.kind === 'browser')
  const duplicateName = browsers.find(
    (candidate, index) => browsers.findIndex(({ name }) => name === candidate.name) !== index,
  )
  const legacyOnly = tunnels.every(isLegacyTunnel)
  const refuse = legacyOnly ? tunnelRefusal : namedTunnelRefusal
  if (duplicateName) throw refuse(duplicateName.name, 'duplicates a declared name')
  const ports = tunnels.map(localPort)
  const duplicatePort = ports.find((port, index) => ports.indexOf(port) !== index)
  if (duplicatePort !== undefined)
    throw refuse(
      String(duplicatePort),
      legacyOnly ? 'duplicates a socks port' : 'duplicates a local port',
    )
}

/** Parse the machine-scoped declaration without consulting process or filesystem state. */
export function parseTunnels(value: string): TunnelDeclaration[] {
  if (!value.trim()) return []
  const tunnels = value.split(',').map(parseTunnel)
  validateDeclaredTunnels(tunnels)
  return tunnels
}

export function tunnelSystemdUnitName(name: string): string {
  return `${SSH_TUNNEL_SYSTEMD_PREFIX}${name}.service`
}

export function tunnelLaunchdLabel(name: string): string {
  return `${SSH_TUNNEL_LAUNCHD_PREFIX}${name}`
}

export type NamedTunnelTarget = {
  declaration: NamedSshTunnel
  entryId: string
  currentName: string
  user: string
  hostname: string
  sshPort: number
}

export function tunnelDeclarationText(tunnel: NamedSshTunnel): string {
  const local = `${tunnel.name}:${tunnel.localPort}`
  return tunnel.kind === 'local' ? `${local}=127.0.0.1:${tunnel.remotePort}` : local
}

export function namedTunnelUnitName(tunnel: NamedSshTunnel): string {
  return tunnel.kind === 'local' ? `${tunnel.name}.${tunnel.localPort}` : tunnel.name
}

export function legacyCollisions(
  named: readonly NamedSshTunnel[],
  installed: readonly InstalledTunnelArtifact[],
) {
  return named.flatMap((declaration) =>
    installed
      .filter(
        (unit) =>
          !unit.named &&
          (unit.name === namedTunnelUnitName(declaration) ||
            unit.socksPort === declaration.localPort),
      )
      .map((unit) => ({ declaration, unit })),
  )
}

export function namedIds(
  declarations: readonly NamedSshTunnel[],
  installed: readonly InstalledTunnelArtifact[],
) {
  const ids = new Map<string, string>()
  for (const declaration of declarations) {
    const marker = installed.find(({ name }) => name === namedTunnelUnitName(declaration))?.named
    if (marker?.declaration === tunnelDeclarationText(declaration))
      ids.set(marker.declaration, marker.entryId)
  }
  return ids
}

export function namedRemovals(
  declarations: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
): string[] {
  const names = new Set(
    declarations.map((tunnel) =>
      isLegacyTunnel(tunnel) ? tunnel.name : namedTunnelUnitName(tunnel),
    ),
  )
  return installed.filter((unit) => unit.named && !names.has(unit.name)).map(({ name }) => name)
}

type NamedUnit = { name: string; target: NamedTunnelTarget; knownHosts: string }

export type ResolvedSshTunnel = (SshTunnel | NamedUnit) & {
  sshPath: string
  keyPath: string
  user: string
  hostname: string
  sshPort: number
}

function namedSshOptions(unit: NamedUnit): string[] {
  return [
    '-o',
    `HostKeyAlias=${PLATFORM_SLUG}-${unit.target.entryId}`,
    '-o',
    `UserKnownHostsFile=${JSON.stringify(unit.knownHosts)}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'HostKeyAlgorithms=ssh-ed25519',
    '-o',
    'CertificateFile=none',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ConnectTimeout=10',
  ]
}

function forwardingArgs(tunnel: ResolvedSshTunnel): string[] {
  if (!('target' in tunnel)) return ['-D', `127.0.0.1:${tunnel.socksPort}`]
  const declaration = tunnel.target.declaration
  const bind = `127.0.0.1:${declaration.localPort}`
  return declaration.kind === 'local'
    ? ['-L', `${bind}:127.0.0.1:${declaration.remotePort}`]
    : ['-D', bind]
}

function tunnelMarker(tunnel: ResolvedSshTunnel): string {
  return 'target' in tunnel
    ? `machine.tunnels entry=${tunnel.target.entryId} declaration=${tunnelDeclarationText(tunnel.target.declaration).replaceAll('-', '%2D')}`
    : `machine.tunnels alias=${tunnel.alias}`
}

/** Read back what tunnelMarker wrote; hyphens are escaped because a plist comment may not hold two. */
export function parseTunnelMarker(text: string): Pick<InstalledTunnelArtifact, 'alias' | 'named'> {
  const alias = text.match(/machine\.tunnels alias=([A-Za-z0-9._-]+)/)?.[1] ?? null
  const named = text.match(/machine\.tunnels entry=([A-Fa-f0-9-]{36}) declaration=(\S+)/)
  return {
    alias,
    ...(named
      ? { named: { entryId: named[1]!, declaration: named[2]!.replaceAll('%2D', '-') } }
      : {}),
  }
}

function tunnelSshArgv(tunnel: ResolvedSshTunnel): string[] {
  return [
    tunnel.sshPath,
    '-N',
    ...forwardingArgs(tunnel),
    '-F',
    'none',
    '-i',
    tunnel.keyPath,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'BatchMode=yes',
    ...('target' in tunnel ? namedSshOptions(tunnel) : []),
    '-p',
    String(tunnel.sshPort),
    `${tunnel.user}@${tunnel.hostname}`,
  ]
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function renderTunnelPacSystemdUnit(
  argv: readonly string[],
  home: string,
  stateRoot: string,
): string {
  return `[Unit]\nDescription=${PLATFORM_SLUG} tunnel proxy auto-configuration server\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${argv.map(systemdQuote).join(' ')}\nEnvironment=${systemdQuote(`PATH=${systemdServicePath(home)}`)}\nEnvironment=${systemdQuote(`${STATE_HOME_ENV}=${stateRoot}`)}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`
}

export function renderTunnelSystemdUnit(tunnel: ResolvedSshTunnel): string {
  return `# ${tunnelMarker(tunnel)}\n[Unit]\nDescription=${PLATFORM_SLUG} ${'target' in tunnel && tunnel.target.declaration.kind === 'local' ? 'local' : 'SOCKS'} tunnel to ${tunnel.name}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${tunnelSshArgv(tunnel).map(systemdQuote).join(' ')}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function renderTunnelPacLaunchdPlist(
  argv: readonly string[],
  home: string,
  stateRoot: string,
): string {
  const args = argv.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${TUNNEL_PAC_LAUNCHD_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${xml(launchdServicePath(home))}</string>\n    <key>${STATE_HOME_ENV}</key>\n    <string>${xml(stateRoot)}</string>\n  </dict>\n</dict>\n</plist>\n`
}

export type AutomaticProxyService = { name: string; url: string }
export type AutomaticProxyAction =
  | { kind: 'set'; name: string }
  | { kind: 'leave'; name: string; url: string }
  | { kind: 'clear'; name: string }

/** Decide ownership changes without consulting networksetup or machine state. */
export function automaticProxyActions(
  services: readonly AutomaticProxyService[],
  desired: boolean,
  previousUrl: string,
): AutomaticProxyAction[] {
  return services.flatMap((service): AutomaticProxyAction[] => {
    if (!desired)
      return service.url === TUNNEL_PAC_URL ? [{ kind: 'clear', name: service.name }] : []
    if (!service.url || service.url === TUNNEL_PAC_URL || service.url === previousUrl)
      return [{ kind: 'set', name: service.name }]
    return [{ kind: 'leave', name: service.name, url: service.url }]
  })
}

export function renderTunnelLaunchdPlist(tunnel: ResolvedSshTunnel): string {
  const args = tunnelSshArgv(tunnel)
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${xml(tunnelMarker(tunnel))} -->\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${tunnelLaunchdLabel(tunnel.name)}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n</dict>\n</plist>\n`
}

function tunnelSubdomainHosts(tunnel: SshTunnel, subdomains: readonly string[]): string[] {
  return subdomains.map((label) => `${label}.${tunnel.name}`).sort()
}

/** The one form of an authorized key that may only forward, and only to the listed hosts. */
export function tunnelForwardingKey(key: string, hosts: readonly string[], from = ''): string {
  const permits = hosts.map((host) => `permitopen="${host}:*"`)
  const options = [from, 'restrict', 'port-forwarding', 'command="/bin/false"', ...permits]
  return `${options.filter(Boolean).join(',')} ${key}`
}

export function tunnelAuthorizedKeysLine(
  tunnel: SshTunnel,
  publicKey: string,
  subdomains: readonly string[] = [],
): string {
  return tunnelForwardingKey(publicKey.trim(), [
    tunnel.name,
    ...tunnelSubdomainHosts(tunnel, subdomains),
  ])
}

export function tunnelRemoteHostsLine(
  tunnel: SshTunnel,
  subdomains: readonly string[] = [],
): string {
  return `127.0.0.1 ${[tunnel.name, ...tunnelSubdomainHosts(tunnel, subdomains)].join(' ')}`
}

export function renderTunnelProxyPac<Route extends Pick<SshTunnel, 'name' | 'socksPort'>>(
  tunnels: readonly Route[],
  subdomains: readonly string[] = [],
): string {
  return `function FindProxyForURL(url, host) {\n${tunnels
    .flatMap((tunnel) => {
      const proxy = JSON.stringify(`SOCKS5 127.0.0.1:${tunnel.socksPort}`)
      return [
        `  if (shExpMatch(host, ${JSON.stringify(tunnel.name)})) return ${proxy};`,
        ...(subdomains.length
          ? [`  if (shExpMatch(host, ${JSON.stringify(`*.${tunnel.name}`)})) return ${proxy};`]
          : []),
      ]
    })
    .join('\n')}\n  return "DIRECT";\n}\n`
}
