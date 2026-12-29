import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { launchdServicePath, systemdServicePath } from '../../../shared/service-path.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import {
  automaticProxyActions,
  decideTunnelArtifactReconciliation,
  parseTunnels,
  type ResolvedSshTunnel,
  renderTunnelLaunchdPlist,
  renderTunnelPacLaunchdPlist,
  renderTunnelPacSystemdUnit,
  renderTunnelProxyPac,
  renderTunnelSystemdUnit,
  TUNNEL_PAC_LAUNCHD_LABEL,
  TUNNEL_PAC_SYSTEMD_UNIT,
  TUNNEL_PAC_URL,
  tunnelAuthorizedKeysLine,
  tunnelLaunchdLabel,
  tunnelRemoteHostsLine,
  tunnelSystemdUnitName,
} from './ssh-tunnels-policy.ts'

test('tunnel artifact decision retains only an alias predecessor until its replacement is observed', () => {
  expect(
    decideTunnelArtifactReconciliation({
      desired: [{ alias: 'target', name: 'b', socksPort: 1082 }],
      installed: [
        { alias: 'target', name: 'a', socksPort: 1081 },
        { alias: 'dropped', name: 'unrelated', socksPort: 1083 },
      ],
      observedNames: [],
    }),
  ).toEqual({ remove: ['unrelated'] })
  expect(
    decideTunnelArtifactReconciliation({
      desired: [{ alias: 'target', name: 'b', socksPort: 1082 }],
      installed: [
        { alias: 'target', name: 'a', socksPort: 1081 },
        { alias: 'target', name: 'b', socksPort: 1082 },
      ],
      observedNames: ['b'],
    }),
  ).toEqual({ remove: ['a'] })
})

const resolved: ResolvedSshTunnel = {
  alias: 'gx10-stopal',
  name: 'gx10',
  socksPort: 1081,
  sshPath: '/usr/bin/ssh',
  keyPath: '/state/ssh-tunnels/gx10',
  user: 'dev',
  hostname: '10.0.0.2',
  sshPort: 2222,
}

test('parses empty and declared tunnel lists', () => {
  expect(parseTunnels('')).toEqual([])
  expect(parseTunnels(' gx10-stopal=gx10:1081,hetzner-dev=hetzner:1082 ')).toEqual([
    { alias: 'gx10-stopal', name: 'gx10', socksPort: 1081 },
    { alias: 'hetzner-dev', name: 'hetzner', socksPort: 1082 },
  ])
})

test('refuses malformed, duplicate and out-of-range declarations with the config remedy', () => {
  for (const value of [
    'broken',
    'alias=Bad:1080',
    'alias=gx10:0',
    'alias=gx10:65536',
    'a=gx10:1080,b=gx10:1081',
    'a=gx10:1080,b=hetzner:1080',
  ]) {
    expect(() => parseTunnels(value)).toThrow('machine.tunnels')
    expect(() => parseTunnels(value)).toThrow(`${PLATFORM_SLUG} config set machine.tunnels`)
  }
})

test('derives unit identities and renders both supervisor definitions', () => {
  expect(tunnelSystemdUnitName('gx10')).toBe(`${PLATFORM_SLUG}-tunnel-gx10.service`)
  expect(tunnelLaunchdLabel('gx10')).toBe('com.user.tunnel.gx10')
  expect(renderTunnelSystemdUnit(resolved)).toBe(
    `# machine.tunnels alias=gx10-stopal\n[Unit]\nDescription=${PLATFORM_SLUG} SOCKS tunnel to gx10\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart="/usr/bin/ssh" "-N" "-D" "127.0.0.1:1081" "-F" "none" "-i" "/state/ssh-tunnels/gx10" "-o" "IdentitiesOnly=yes" "-o" "IdentityAgent=none" "-o" "ExitOnForwardFailure=yes" "-o" "ServerAliveInterval=30" "-o" "BatchMode=yes" "-p" "2222" "dev@10.0.0.2"\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`,
  )
  const plist = renderTunnelLaunchdPlist(resolved)
  expect(plist).toContain('<string>com.user.tunnel.gx10</string>')
  expect(plist).toContain('<string>127.0.0.1:1081</string>')
  expect(plist).toContain('<integer>30</integer>')
})

test('PAC supervisor definitions carry the shared service path and setup state root', () => {
  const home = '/Users/operator & co'
  const stateRoot = '/state/operator & co'
  const argv = [`/checkout/bin/${PLATFORM_SLUG}`, 'machine', 'tunnels', 'serve-pac']

  const systemd = renderTunnelPacSystemdUnit(argv, home, stateRoot)
  expect(systemd).toContain(`Environment="PATH=${systemdServicePath(home)}"`)
  expect(systemd).toContain(`Environment="${STATE_HOME_ENV}=${stateRoot}"`)

  const launchd = renderTunnelPacLaunchdPlist(argv, home, stateRoot)
  expect(launchd).toContain(`<string>${launchdServicePath(home).replace('&', '&amp;')}</string>`)
  expect(launchd).toContain(
    `<key>${STATE_HOME_ENV}</key>\n    <string>/state/operator &amp; co</string>`,
  )
})

test('PAC identity is excluded from bounded tunnel ownership and proxy changes preserve other URLs', () => {
  expect(TUNNEL_PAC_LAUNCHD_LABEL.startsWith('com.user.tunnel.')).toBe(false)
  expect(TUNNEL_PAC_SYSTEMD_UNIT).not.toBe(tunnelSystemdUnitName('pac'))
  expect(TUNNEL_PAC_SYSTEMD_UNIT.startsWith(`${PLATFORM_SLUG}-tunnel-`)).toBe(false)
  expect(
    automaticProxyActions(
      [
        { name: 'Ethernet', url: '' },
        { name: 'Wi-Fi', url: 'file:///state/proxy.pac' },
        { name: 'VPN', url: 'https://other.example/proxy.pac' },
      ],
      true,
      'file:///state/proxy.pac',
    ),
  ).toEqual([
    { kind: 'set', name: 'Ethernet' },
    { kind: 'set', name: 'Wi-Fi' },
    { kind: 'leave', name: 'VPN', url: 'https://other.example/proxy.pac' },
  ])
  expect(
    automaticProxyActions(
      [
        { name: 'Ethernet', url: TUNNEL_PAC_URL },
        { name: 'VPN', url: 'https://other.example/proxy.pac' },
      ],
      false,
      'file:///state/proxy.pac',
    ),
  ).toEqual([{ kind: 'clear', name: 'Ethernet' }])
})

test('renders remote setup lines and an exact-name PAC for two hosts', () => {
  expect(tunnelAuthorizedKeysLine(resolved, 'ssh-ed25519 AAAA test\n')).toBe(
    'restrict,port-forwarding,command="/bin/false",permitopen="gx10:*" ssh-ed25519 AAAA test',
  )
  expect(tunnelRemoteHostsLine(resolved)).toBe('127.0.0.1 gx10')
  expect(
    renderTunnelProxyPac([resolved, { alias: 'hetzner-dev', name: 'hetzner', socksPort: 1082 }]),
  ).toBe(
    'function FindProxyForURL(url, host) {\n  if (shExpMatch(host, "gx10")) return "SOCKS5 127.0.0.1:1081";\n  if (shExpMatch(host, "hetzner")) return "SOCKS5 127.0.0.1:1082";\n  return "DIRECT";\n}\n',
  )
})

test('sorts declared subdomains into remote lines and routes every tunnel wildcard in the PAC', () => {
  const labels = ['app', 'admin']
  expect(tunnelAuthorizedKeysLine(resolved, 'ssh-ed25519 AAAA test\n', labels)).toBe(
    'restrict,port-forwarding,command="/bin/false",permitopen="gx10:*",permitopen="admin.gx10:*",permitopen="app.gx10:*" ssh-ed25519 AAAA test',
  )
  expect(tunnelRemoteHostsLine(resolved, labels)).toBe('127.0.0.1 gx10 admin.gx10 app.gx10')
  expect(renderTunnelProxyPac([resolved], labels)).toBe(
    'function FindProxyForURL(url, host) {\n  if (shExpMatch(host, "gx10")) return "SOCKS5 127.0.0.1:1081";\n  if (shExpMatch(host, "*.gx10")) return "SOCKS5 127.0.0.1:1081";\n  return "DIRECT";\n}\n',
  )
})

test('renders a dotted subdomain entry as its full host name', () => {
  const entries = ['app.shulbase']
  expect(tunnelAuthorizedKeysLine(resolved, 'ssh-ed25519 AAAA test\n', entries)).toBe(
    'restrict,port-forwarding,command="/bin/false",permitopen="gx10:*",permitopen="app.shulbase.gx10:*" ssh-ed25519 AAAA test',
  )
  expect(tunnelRemoteHostsLine(resolved, entries)).toBe('127.0.0.1 gx10 app.shulbase.gx10')
})

test('accepts mixed declarations and distinct local forwards to the same host', () => {
  expect(
    parseTunnels('old=desk:1090,box:1081,box:8010=127.0.0.1:8000,box:8011=127.0.0.1:1'),
  ).toEqual([
    { alias: 'old', name: 'desk', socksPort: 1090 },
    { kind: 'browser', name: 'box', localPort: 1081 },
    { kind: 'local', name: 'box', localPort: 8010, remotePort: 8000 },
    { kind: 'local', name: 'box', localPort: 8011, remotePort: 1 },
  ])
})

test('refuses invalid or conflicting named declarations with all forms in the remedy', () => {
  for (const declaration of [
    'box:1090',
    'box:1090=127.0.0.1:8000',
    'box:0',
    'box:65536',
    'box:8010=127.0.0.1:0',
    'box:8010=127.0.0.1:65536',
    'box:8010=localhost:8000',
    'user@box:1081',
    '192.0.2.10:1081',
    'Box:1081',
    'old=box:1080,box:1081',
    'box:1080,box:1081',
    'old=desk:1081,box:1081',
    'box:8010=127.0.0.1:8000,desk:8010=127.0.0.1:8000',
  ]) {
    const parse = () => parseTunnels(declaration)
    expect(parse).toThrow('config set machine.tunnels')
    expect(parse).toThrow('<ssh-alias>=<name>:<socks-port>')
    expect(parse).toThrow('<host>:<port>')
    expect(parse).toThrow('<host>:<port>=127.0.0.1:<remote-port>')
  }
})
