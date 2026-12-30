import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import {
  parseTunnelMarker,
  renderTunnelLaunchdPlist,
  renderTunnelSystemdUnit,
  type TunnelDeclaration,
  tunnelDeclarationText,
} from '../setup/ssh-tunnels-policy.ts'
import { resolveTunnelTargets, tunnelBrowserRoutes } from './ssh-tunnel-targets.ts'

const own: SerializedSshHostEntry = {
  id: '10000000-0000-4000-8000-000000000001',
  spaceId: '',
  machineId: '10000000-0000-4000-8000-000000000010',
  name: 'desktop',
  addresses: [{ network: 'mesh', host: '192.0.2.1', port: 22 }],
  logins: [
    { kind: PLATFORM_SLUG, user: 'dev', allowedMachineIds: 'all', default: true, approval: 'none' },
  ],
  sshPublicKey: 'ssh-ed25519 AAAA',
  hostKey: 'ssh-ed25519 BBBB',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer: '',
  signedAt: 1,
  signature: '',
}
const box: SerializedSshHostEntry = {
  ...own,
  id: '10000000-0000-4000-8000-000000000002',
  machineId: '10000000-0000-4000-8000-000000000020',
  name: 'box',
  addresses: [
    { network: 'public', host: '192.0.2.10', port: 22 },
    { network: 'mesh', host: '192.0.2.20', port: 2222 },
  ],
}
const browser = { kind: 'browser', name: 'box', localPort: 1081 } as const
const local = { kind: 'local', name: 'box', localPort: 8010, remotePort: 8000 } as const
const renamed = { ...box, name: 'laptop' }
const recorded = new Map([['box:1081', box.id]])

function resolve(entries: SerializedSshHostEntry[], ids = new Map<string, string>()) {
  return resolveTunnelTargets([browser], [own, ...entries], ids, own.machineId!)
}

test('resolves current signed names before recorded entry IDs, including after a rename', () => {
  expect(resolve([box])[0]).toMatchObject({
    entryId: box.id,
    currentName: 'box',
    hostname: '192.0.2.20',
    sshPort: 2222,
  })
  expect(resolve([renamed], recorded)[0]).toMatchObject({ entryId: box.id, currentName: 'laptop' })
  expect(() => resolve([renamed])).toThrow('no accepted SSH host')
  const replacement = { ...box, id: 'replacement' }
  expect(resolve([renamed, replacement], recorded)[0]?.entryId).toBe(replacement.id)
})

test('refuses two browser declarations that route to the same current name', () => {
  const current = { ...browser, name: 'laptop', localPort: 1082 }
  const targets = resolveTunnelTargets([browser, current], [own, renamed], recorded, own.machineId!)
  expect(() => tunnelBrowserRoutes(targets)).toThrow(
    'and box:1081 both route browser traffic to laptop',
  )
})

test('rejects a server, this machine, missing network and unusable logins', () => {
  expect(() => resolve([{ ...box, machineId: null }])).toThrow('targets server box')
  expect(() => resolve([{ ...box, machineId: own.machineId }])).toThrow('targets this machine')
  expect(() => resolve([{ ...box, addresses: [] }])).toThrow('no shared network')
  const external = { ...box.logins[0]!, kind: 'external' } as const
  expect(() => resolve([{ ...box, logins: [external] }])).toThrow('login on box')
  const operator = { ...box.logins[0]!, user: 'operator', default: false }
  expect(resolve([{ ...box, logins: [external, operator] }])[0]?.user).toBe('operator')
})

test.each<[TunnelDeclaration, string, string]>([
  [browser, '-D', '127.0.0.1:1081'],
  [local, '-L', '127.0.0.1:8010:127.0.0.1:8000'],
])('sets explicit SSH options for both supervisors', (declaration, option, bind) => {
  const [target] = resolveTunnelTargets([declaration], [own, box], new Map(), own.machineId!)
  const unit = {
    ...target!,
    name: declaration.kind === 'local' ? 'box.8010' : 'box',
    target: target!,
    knownHosts: '/home/example/.ssh/managed known hosts',
    sshPath: '/usr/bin/ssh',
    keyPath: '/state/ssh-tunnels/id_ed25519',
  }
  const args = [
    option,
    bind,
    '-F',
    'none',
    '-i',
    unit.keyPath,
    'IdentitiesOnly=yes',
    'IdentityAgent=none',
    `HostKeyAlias=${PLATFORM_SLUG}-${box.id}`,
    'GlobalKnownHostsFile=/dev/null',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'HostKeyAlgorithms=ssh-ed25519',
    'CertificateFile=none',
    'ForwardAgent=no',
    'ConnectTimeout=10',
  ]
  const systemd = renderTunnelSystemdUnit(unit)
  const launchd = renderTunnelLaunchdPlist(unit)
  for (const arg of args) {
    expect(systemd).toContain(`"${arg}"`)
    expect(launchd).toContain(`<string>${arg}</string>`)
  }
  expect(systemd.match(/"-i"/g)).toHaveLength(1)
  expect(launchd.match(/<string>-i<\/string>/g)).toHaveLength(1)
  expect(launchd).toContain(`UserKnownHostsFile=&quot;${unit.knownHosts}&quot;`)
  expect(systemd).toContain(
    `machine.tunnels entry=${box.id} declaration=box:${declaration.localPort}`,
  )
  const hyphenated = { ...target!, declaration: { ...declaration, name: 'big--box' } }
  const plist = renderTunnelLaunchdPlist({ ...unit, target: hyphenated })
  expect(plist.match(/<!-- (machine.*?) -->/)?.[1]).not.toContain('--')
  expect(parseTunnelMarker(plist)).toEqual({
    entryId: box.id,
    declaration: tunnelDeclarationText(hyphenated.declaration),
  })
})
