import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { sshOpenArgv } from './ssh-open-policy.ts'
import { renderSshFiles } from './ssh-render.ts'

const local = '10000000-0000-4000-8000-000000000001'
const peer = '10000000-0000-4000-8000-000000000002'
const login = {
  user: 'operator',
  kind: PLATFORM_SLUG,
  default: true,
  allowedMachineIds: 'all',
  approval: 'none',
} as const
const base = {
  status: 'accepted',
  spaceId: local,
  signature: '',
  signer: '',
  sshPublicKey: 'ssh-ed25519 AAAA',
  hostKey: 'ssh-ed25519 BBBB',
  signedAt: 1,
  wakeProvider: null,
  tunnelPublicKeys: ['ssh-ed25519 CCCC'],
} as const
const own = {
  ...base,
  id: local,
  machineId: local,
  name: 'local-box',
  logins: [login],
  addresses: [{ network: 'mesh', host: '100.64.0.1', port: 22 }],
  tunnelPublicKeys: [...base.tunnelPublicKeys],
} satisfies ListedSshHost
const remote = {
  ...own,
  id: peer,
  machineId: peer,
  name: 'example-peer',
  addresses: [
    { network: 'public', host: '192.0.2.20', port: 22 },
    { network: 'mesh', host: '100.64.0.2', port: 2222 },
    { network: 'mesh', host: 'mesh.example', port: 22 },
  ],
}

function fixture(home: string, entries: ListedSshHost[] = [own, remote]) {
  return {
    entries,
    machineId: local,
    user: login.user,
    includePath: join(home, 'hosts'),
    config: {
      path: join(home, 'config'),
      text: 'Host Example-Peer\n  HostName 192.0.2.50\nHost other-peer\n  HostName 192.0.2.60\n',
    },
    authorized: { path: join(home, 'authorized_keys'), text: 'ssh-ed25519 AAAA' },
  }
}

test('stock SSH resolves case-only names independently and honors an exact handwritten match', () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-render-'))
  try {
    const entries = [
      { ...own, logins: [{ ...login, allowedMachineIds: [peer] }] },
      { ...remote, sshPublicKey: 'ssh-ed25519 DDDD' },
      {
        ...remote,
        id: '10000000-0000-4000-8000-000000000004',
        machineId: '10000000-0000-4000-8000-000000000004',
        name: 'denied-peer',
        sshPublicKey: 'ssh-ed25519 EEEE',
      },
      {
        ...remote,
        id: '10000000-0000-4000-8000-000000000003',
        machineId: null,
        name: 'other-peer',
      },
    ]
    const input = fixture(home, entries)
    const plan = renderSshFiles(input)
    writeFileSync(input.includePath, plan.hosts)
    writeFileSync(input.config.path, plan.config)
    const evaluate = (path: string, name: string) => {
      const result = Bun.spawnSync(['ssh', '-G', '-F', path, name], {
        env: { ...process.env, HOME: home },
      })
      expect(result.exitCode).toBe(0)
      return result.stdout.toString()
    }
    expect(plan.collisions).toEqual(['other-peer'])
    expect(evaluate(input.config.path, 'Example-Peer')).toContain('hostname 192.0.2.50\n')
    expect(evaluate(input.config.path, 'example-peer')).toContain('hostname 100.64.0.2\n')
    expect(evaluate(input.config.path, 'other-peer')).toContain('hostname 192.0.2.60\n')
    const direct = evaluate(input.includePath, 'other-peer')
    expect(direct).toContain('hostname 100.64.0.2\n')
    expect(direct).toContain('identityagent none\n')
    expect(direct).toContain('port 2222\n')
    const managedKeys = plan.authorized.split(`# >>> ${PLATFORM_SLUG} ssh\n`)[1]
    expect(managedKeys).toContain('from="192.0.2.20,100.64.0.2" ssh-ed25519 DDDD')
    expect(managedKeys).not.toContain('ssh-ed25519 EEEE')
    expect(plan.authorized).not.toContain('CCCC')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('rename keeps the host key alias and offline open uses the allowed default login kind', () => {
  const logins = [
    { ...login, user: 'alternate', kind: 'external' as const, default: false },
    { ...login, kind: 'external' as const, default: false },
    login,
    { ...login, user: 'denied', allowedMachineIds: [peer] },
  ]
  const input = fixture('/example', [own, { ...remote, logins }])
  const before = renderSshFiles(input)
  const after = renderSshFiles(fixture('/example', [own, { ...remote, logins, name: 'renamed' }]))
  expect(before.known).toBe(after.known)
  expect(after.hosts).toContain('Host renamed\n')
  expect(() => sshOpenArgv(input.includePath, after.hosts, 'example-peer', [])).toThrow('renamed')
  expect(() => sshOpenArgv(input.includePath, after.hosts, 'denied@renamed', [])).toThrow(
    'not allowed',
  )
  expect(() => sshOpenArgv(input.includePath, after.hosts, 'local-box', [])).toThrow('local shell')
  expect(
    sshOpenArgv(input.includePath, after.hosts, 'alternate@renamed', ['echo test']).at(-1),
  ).toBe('echo test')
  const command = sshOpenArgv(input.includePath, after.hosts, 'operator@renamed', [
    'bun',
    "it's one arg",
  ]).at(-1)
  expect(command).toContain('"${SHELL:-/bin/sh}" -lc')
  expect(command).toContain('export PATH="$HOME/.local/bin:$PATH"')
})

test('uses a public address when no network is shared and reports an unreachable peer', () => {
  const address = { network: 'other', host: '100.64.0.3', port: 22 }
  const omitted = { ...remote, machineId: null, name: 'unreachable', addresses: [address] }
  const plan = renderSshFiles(
    fixture('/example', [own, { ...remote, addresses: [address, remote.addresses[0]!] }, omitted]),
  )
  expect(plan.hosts).toContain('HostName 192.0.2.20')
  expect(plan.hosts).not.toContain('Host unreachable')
  expect(plan.omitted).toEqual(['unreachable: no shared network or public address'])
})
