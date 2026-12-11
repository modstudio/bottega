import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  parseTunnels,
  type ResolvedSshTunnel,
  renderTunnelLaunchdPlist,
  renderTunnelProxyPac,
  renderTunnelSystemdUnit,
  tunnelAuthorizedKeysLine,
  tunnelLaunchdLabel,
  tunnelRemoteHostsLine,
  tunnelSystemdUnitName,
} from './ssh-tunnels-policy.ts'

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
    expect(() => parseTunnels(value)).toThrow(`${PLATFORM_SLUG} machine config set machine.tunnels`)
  }
})

test('derives unit identities and renders both supervisor definitions', () => {
  expect(tunnelSystemdUnitName('gx10')).toBe(`${PLATFORM_SLUG}-tunnel-gx10.service`)
  expect(tunnelLaunchdLabel('gx10')).toBe('com.user.tunnel.gx10')
  expect(renderTunnelSystemdUnit(resolved)).toBe(
    `[Unit]\nDescription=${PLATFORM_SLUG} SOCKS tunnel to gx10\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart="/usr/bin/ssh" "-N" "-D" "127.0.0.1:1081" "-F" "none" "-i" "/state/ssh-tunnels/gx10" "-o" "IdentitiesOnly=yes" "-o" "IdentityAgent=none" "-o" "ExitOnForwardFailure=yes" "-o" "ServerAliveInterval=30" "-o" "BatchMode=yes" "-p" "2222" "dev@10.0.0.2"\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`,
  )
  const plist = renderTunnelLaunchdPlist(resolved)
  expect(plist).toContain('<string>com.user.tunnel.gx10</string>')
  expect(plist).toContain('<string>127.0.0.1:1081</string>')
  expect(plist).toContain('<integer>30</integer>')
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
