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

export type TunnelDeclaration =
  | { kind: 'browser'; name: string; localPort: number }
  | { kind: 'local'; name: string; localPort: number; remotePort: number }

export type InstalledTunnelArtifact = {
  name: string
  marker?: { entryId: string; declaration: string }
}

const acceptedForms = '<host>:<port> or <host>:<port>=127.0.0.1:<remote-port>'

export function tunnelDeclarationRefusal(entry: string, detail: string): Error {
  return new Error(
    `machine.tunnels entry ${JSON.stringify(entry)} ${detail}; set the key with \`${PLATFORM_SLUG} config set machine.tunnels\` using ${acceptedForms}`,
  )
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

function parseTunnel(rawEntry: string): TunnelDeclaration {
  const entry = rawEntry.trim()
  const match = /^([a-z][a-z0-9-]{1,19}):(\d+)(?:=127\.0\.0\.1:(\d+))?$/.exec(entry)
  if (!match) throw tunnelDeclarationRefusal(rawEntry, 'does not match an accepted form')
  const [, name, local, remote] = match
  const localPort = Number(local)
  const remotePort = Number(remote)
  if (!validPort(localPort) || (remote && !validPort(remotePort)))
    throw tunnelDeclarationRefusal(rawEntry, 'has a port outside 1-65535')
  if (localPort === TUNNEL_PAC_PORT)
    throw tunnelDeclarationRefusal(rawEntry, `uses the proxy file server port ${TUNNEL_PAC_PORT}`)
  return remote
    ? { kind: 'local', name: name!, localPort, remotePort }
    : { kind: 'browser', name: name!, localPort }
}

function validateDeclaredTunnels(tunnels: readonly TunnelDeclaration[]): void {
  const browsers = tunnels.filter((tunnel) => tunnel.kind === 'browser')
  const duplicateName = browsers.find(
    (candidate, index) => browsers.findIndex(({ name }) => name === candidate.name) !== index,
  )
  if (duplicateName)
    throw tunnelDeclarationRefusal(duplicateName.name, 'duplicates a declared name')
  const ports = tunnels.map(({ localPort }) => localPort)
  const duplicatePort = ports.find((port, index) => ports.indexOf(port) !== index)
  if (duplicatePort !== undefined)
    throw tunnelDeclarationRefusal(String(duplicatePort), 'duplicates a local port')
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

export type TunnelTarget = {
  declaration: TunnelDeclaration
  entryId: string
  currentName: string
  user: string
  hostname: string
  sshPort: number
}

export function tunnelDeclarationText(tunnel: TunnelDeclaration): string {
  const local = `${tunnel.name}:${tunnel.localPort}`
  return tunnel.kind === 'local' ? `${local}=127.0.0.1:${tunnel.remotePort}` : local
}

export function tunnelUnitName(tunnel: TunnelDeclaration): string {
  return tunnel.kind === 'local' ? `${tunnel.name}.${tunnel.localPort}` : tunnel.name
}

export function recordedTunnelIds(
  declarations: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
) {
  const ids = new Map<string, string>()
  for (const declaration of declarations) {
    const marker = installed.find(({ name }) => name === tunnelUnitName(declaration))?.marker
    if (marker?.declaration === tunnelDeclarationText(declaration))
      ids.set(marker.declaration, marker.entryId)
  }
  return ids
}

export function undeclaredTunnelUnits(
  declarations: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
): string[] {
  const names = new Set(declarations.map(tunnelUnitName))
  return installed.filter((unit) => !names.has(unit.name)).map(({ name }) => name)
}

export type ResolvedSshTunnel = {
  name: string
  target: TunnelTarget
  knownHosts: string
  sshPath: string
  keyPath: string
  user: string
  hostname: string
  sshPort: number
}

function tunnelHostKeyOptions(unit: ResolvedSshTunnel): string[] {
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
  const declaration = tunnel.target.declaration
  const bind = `127.0.0.1:${declaration.localPort}`
  return declaration.kind === 'local'
    ? ['-L', `${bind}:127.0.0.1:${declaration.remotePort}`]
    : ['-D', bind]
}

function tunnelMarker(tunnel: ResolvedSshTunnel): string {
  return `machine.tunnels entry=${tunnel.target.entryId} declaration=${tunnelDeclarationText(tunnel.target.declaration).replaceAll('-', '%2D')}`
}

/** Read back what tunnelMarker wrote; hyphens are escaped because a plist comment may not hold two. */
export function parseTunnelMarker(text: string): InstalledTunnelArtifact['marker'] {
  const match = text.match(/machine\.tunnels entry=([A-Fa-f0-9-]{36}) declaration=(\S+)/)
  return match ? { entryId: match[1]!, declaration: match[2]!.replaceAll('%2D', '-') } : undefined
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
    ...tunnelHostKeyOptions(tunnel),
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
  return `# ${tunnelMarker(tunnel)}\n[Unit]\nDescription=${PLATFORM_SLUG} ${tunnel.target.declaration.kind === 'local' ? 'local' : 'SOCKS'} tunnel to ${tunnel.name}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${tunnelSshArgv(tunnel).map(systemdQuote).join(' ')}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`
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

/** The one form of an authorized key that may only forward, and only to the listed hosts. */
export function tunnelForwardingKey(key: string, hosts: readonly string[], from = ''): string {
  const permits = hosts.map((host) => `permitopen="${host}:*"`)
  const options = [from, 'restrict', 'port-forwarding', 'command="/bin/false"', ...permits]
  return `${options.filter(Boolean).join(',')} ${key}`
}

export function renderTunnelProxyPac<Route extends { name: string; socksPort: number }>(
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
