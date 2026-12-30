import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { launchdServicePath, systemdServicePath } from '../../../shared/service-path.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import {
  automaticProxyActions,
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
  tunnelLaunchdLabel,
  tunnelSystemdUnitName,
} from './ssh-tunnels-policy.ts'

const resolved: ResolvedSshTunnel = {
  name: 'box',
  target: {
    declaration: { kind: 'browser', name: 'box', localPort: 1081 },
    entryId: '10000000-0000-4000-8000-000000000002',
    currentName: 'box',
    user: 'dev',
    hostname: '192.0.2.20',
    sshPort: 2222,
  },
  knownHosts: '/home/dev/.ssh/known_hosts',
  sshPath: '/usr/bin/ssh',
  keyPath: '/state/ssh-tunnels/id_ed25519',
  user: 'dev',
  hostname: '192.0.2.20',
  sshPort: 2222,
}

test('parses empty and declared tunnel lists', () => {
  expect(parseTunnels('')).toEqual([])
  expect(parseTunnels(' box:1081,laptop:1082 ')).toEqual([
    { kind: 'browser', name: 'box', localPort: 1081 },
    { kind: 'browser', name: 'laptop', localPort: 1082 },
  ])
})

test('derives unit identities and renders both supervisor definitions', () => {
  expect(tunnelSystemdUnitName('box')).toBe(`${PLATFORM_SLUG}-tunnel-box.service`)
  expect(tunnelLaunchdLabel('box')).toBe('com.user.tunnel.box')
  const systemd = renderTunnelSystemdUnit(resolved)
  expect(systemd).toContain(
    `# machine.tunnels entry=${resolved.target.entryId} declaration=box:1081`,
  )
  expect(systemd).toContain('"-D" "127.0.0.1:1081"')
  expect(systemd).toContain('"dev@192.0.2.20"')
  expect(systemd).toContain('RestartSec=30')
  const plist = renderTunnelLaunchdPlist(resolved)
  expect(plist).toContain('<string>com.user.tunnel.box</string>')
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

test('renders an exact-name PAC for two hosts', () => {
  expect(
    renderTunnelProxyPac([
      { name: 'box', socksPort: 1081 },
      { name: 'laptop', socksPort: 1082 },
    ]),
  ).toBe(
    'function FindProxyForURL(url, host) {\n  if (shExpMatch(host, "box")) return "SOCKS5 127.0.0.1:1081";\n  if (shExpMatch(host, "laptop")) return "SOCKS5 127.0.0.1:1082";\n  return "DIRECT";\n}\n',
  )
})

test('routes declared subdomain wildcards in the PAC', () => {
  expect(renderTunnelProxyPac([{ name: 'box', socksPort: 1081 }], ['app', 'admin'])).toBe(
    'function FindProxyForURL(url, host) {\n  if (shExpMatch(host, "box")) return "SOCKS5 127.0.0.1:1081";\n  if (shExpMatch(host, "*.box")) return "SOCKS5 127.0.0.1:1081";\n  return "DIRECT";\n}\n',
  )
})

test('accepts both declarations and distinct local forwards to the same host', () => {
  expect(parseTunnels('box:1081,box:8010=127.0.0.1:8000,box:8011=127.0.0.1:1')).toEqual([
    { kind: 'browser', name: 'box', localPort: 1081 },
    { kind: 'local', name: 'box', localPort: 8010, remotePort: 8000 },
    { kind: 'local', name: 'box', localPort: 8011, remotePort: 1 },
  ])
})

test('refuses invalid or conflicting declarations with all forms in the remedy', () => {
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
    'box:1080,box:1081',
    'box:8010=127.0.0.1:8000,laptop:8010=127.0.0.1:8000',
  ]) {
    const parse = () => parseTunnels(declaration)
    expect(parse).toThrow('config set machine.tunnels')
    expect(parse).toThrow('<host>:<port>')
    expect(parse).toThrow('<host>:<port>=127.0.0.1:<remote-port>')
  }
})

test('refuses the old tunnel form with only the accepted forms in the remedy', () => {
  const parse = () => parseTunnels('old=box:1081')
  expect(parse).toThrow(
    `machine.tunnels entry "old=box:1081" does not match an accepted form; set the key with \`${PLATFORM_SLUG} config set machine.tunnels\` using <host>:<port> or <host>:<port>=127.0.0.1:<remote-port>`,
  )
  expect(parse).not.toThrow('<ssh-alias>=<name>:<socks-port>')
})
