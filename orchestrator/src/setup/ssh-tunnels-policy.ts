import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const SSH_TUNNEL_SYSTEMD_PREFIX = `${PLATFORM_SLUG}-tunnel-`
export const SSH_TUNNEL_LAUNCHD_PREFIX = 'com.user.tunnel.'

export type SshTunnel = { alias: string; name: string; socksPort: number }

function tunnelRefusal(entry: string, detail: string): Error {
  return new Error(
    `machine.tunnels entry ${JSON.stringify(entry)} ${detail}; set the key with \`${PLATFORM_SLUG} machine config set machine.tunnels <ssh-alias>=<name>:<socks-port>\``,
  )
}

/** Parse the machine-scoped declaration without consulting process or filesystem state. */
export function parseTunnels(value: string): SshTunnel[] {
  if (!value.trim()) return []
  const tunnels = value.split(',').map((rawEntry) => {
    const entry = rawEntry.trim()
    const match = /^([A-Za-z0-9._-]+)=([a-z][a-z0-9-]{1,19}):(\d+)$/.exec(entry)
    if (!match)
      throw tunnelRefusal(
        rawEntry,
        'must be <ssh-alias>=<name>:<socks-port>, with name 2-20 lowercase letters, digits or hyphens starting with a letter',
      )
    const socksPort = Number(match[3])
    if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65_535)
      throw tunnelRefusal(rawEntry, 'has a socks port outside 1-65535')
    return { alias: match[1]!, name: match[2]!, socksPort }
  })
  const duplicateName = tunnels.find(
    (candidate, index) => tunnels.findIndex(({ name }) => name === candidate.name) !== index,
  )
  if (duplicateName) throw tunnelRefusal(duplicateName.name, 'duplicates a declared name')
  const duplicatePort = tunnels.find(
    (candidate, index) =>
      tunnels.findIndex(({ socksPort }) => socksPort === candidate.socksPort) !== index,
  )
  if (duplicatePort) throw tunnelRefusal(String(duplicatePort.socksPort), 'duplicates a socks port')
  return tunnels
}

export function tunnelSystemdUnitName(name: string): string {
  return `${SSH_TUNNEL_SYSTEMD_PREFIX}${name}.service`
}

export function tunnelLaunchdLabel(name: string): string {
  return `${SSH_TUNNEL_LAUNCHD_PREFIX}${name}`
}

export type ResolvedSshTunnel = SshTunnel & {
  sshPath: string
  keyPath: string
  user: string
  hostname: string
  sshPort: number
}

function tunnelSshArgv(tunnel: ResolvedSshTunnel): string[] {
  return [
    tunnel.sshPath,
    '-N',
    '-D',
    `127.0.0.1:${tunnel.socksPort}`,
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
    '-p',
    String(tunnel.sshPort),
    `${tunnel.user}@${tunnel.hostname}`,
  ]
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function renderTunnelSystemdUnit(tunnel: ResolvedSshTunnel): string {
  return `[Unit]\nDescription=${PLATFORM_SLUG} SOCKS tunnel to ${tunnel.name}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${tunnelSshArgv(tunnel).map(systemdQuote).join(' ')}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function renderTunnelLaunchdPlist(tunnel: ResolvedSshTunnel): string {
  const args = tunnelSshArgv(tunnel)
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${tunnelLaunchdLabel(tunnel.name)}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n</dict>\n</plist>\n`
}

export function tunnelAuthorizedKeysLine(tunnel: SshTunnel, publicKey: string): string {
  return `restrict,port-forwarding,command="/bin/false",permitopen="${tunnel.name}:*" ${publicKey.trim()}`
}

export function tunnelRemoteHostsLine(tunnel: SshTunnel): string {
  return `127.0.0.1 ${tunnel.name}`
}

export function renderTunnelProxyPac(tunnels: readonly SshTunnel[]): string {
  return `function FindProxyForURL(url, host) {\n${tunnels
    .map(
      (tunnel) =>
        `  if (shExpMatch(host, ${JSON.stringify(tunnel.name)})) return ${JSON.stringify(`SOCKS5 127.0.0.1:${tunnel.socksPort}`)};`,
    )
    .join('\n')}\n  return "DIRECT";\n}\n`
}
