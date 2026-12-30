import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { sshApprovalRules } from './ssh-approval-rules.ts'
import { sshSupportsCommandMatch } from './ssh-command-match-probe.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { planSshOpen, readMetadata } from './ssh-open-policy.ts'
import { renderSshFiles, tunnelLoopbackNote } from './ssh-render.ts'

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
  tunnelPublicKeys: [],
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
    platformBin: join(home, 'fake cli'),
    commandMatch: false,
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
  expect(() => planSshOpen(input.includePath, after.hosts, 'example-peer', [])).toThrow('renamed')
  expect(() => planSshOpen(input.includePath, after.hosts, 'denied@renamed', [])).toThrow(
    'not allowed',
  )
  expect(() => planSshOpen(input.includePath, after.hosts, 'local-box', [])).toThrow('local shell')
  expect(
    planSshOpen(input.includePath, after.hosts, 'alternate@renamed', ['echo test']).argv.at(-1),
  ).toBe('echo test')
  const command = planSshOpen(input.includePath, after.hosts, 'operator@renamed', [
    'bun',
    "it's one arg",
  ]).argv.at(-1)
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

test('stock SSH runs wake once with or without a manual host and keeps resolving when wake fails', () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-wake-render-'))
  try {
    const manuallyDefined = { ...remote, name: 'other-peer', wakeProvider: 'hetzner' }
    const input = fixture(home, [
      own,
      { ...remote, wakeProvider: 'hetzner' },
      manuallyDefined,
      { ...remote, name: 'plain-peer' },
      { ...remote, name: 'external-peer', machineId: null, wakeProvider: 'hetzner' },
    ])
    const calls = join(home, 'calls')
    writeFileSync(input.platformBin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexit 1\n`, {
      mode: 0o700,
    })
    const plan = renderSshFiles(input)
    writeFileSync(input.includePath, plan.hosts)
    writeFileSync(input.config.path, plan.config)
    const evaluate = (path: string, name: string, hostname: string, expectedCall?: string) => {
      if (existsSync(calls)) rmSync(calls)
      const result = Bun.spawnSync(['ssh', '-G', '-F', path, name], {
        env: { ...process.env, HOME: home },
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout.toString()).toContain(`hostname ${hostname}\n`)
      expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '').toBe(expectedCall ?? '')
    }

    const expectedCall = `machine wake ${peer} --quiet\n`
    evaluate(input.config.path, 'example-peer', '100.64.0.2', expectedCall)
    evaluate(input.config.path, 'other-peer', '192.0.2.60', expectedCall)
    evaluate(input.includePath, 'other-peer', '100.64.0.2')
    evaluate(input.config.path, 'plain-peer', '100.64.0.2')
    evaluate(input.config.path, 'external-peer', '100.64.0.2')
    expect(plan.config).toContain(input.config.text)
    expect(planSshOpen(input.includePath, plan.hosts, 'other-peer', []).wakeMachineId).toBe(peer)
    expect(
      planSshOpen(input.includePath, plan.hosts, 'plain-peer', []).wakeMachineId,
    ).toBeUndefined()
    expect(
      planSshOpen(input.includePath, plan.hosts, 'external-peer', []).wakeMachineId,
    ).toBeUndefined()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('refuses a wake executable path that OpenSSH would expand', () => {
  const input = fixture('/example', [own, { ...remote, wakeProvider: 'hetzner' }])
  expect(() => renderSshFiles({ ...input, platformBin: '/example/cli%h' })).toThrow(
    'unsupported characters',
  )
})

test('a server renders only for its allowed machine and contributes neither a wake hook nor an incoming key', () => {
  const server = {
    ...remote,
    name: 'fixture-server',
    machineId: null,
    sshPublicKey: null,
    wakeProvider: 'example-wake',
    logins: [{ ...login, kind: 'external' as const, allowedMachineIds: [local] }],
  } satisfies ListedSshHost
  const permitted = renderSshFiles(fixture('/tmp/ssh-test', [own, server]))
  expect(permitted.hosts).toContain('Host fixture-server\n')
  expect(permitted.config).not.toContain('originalhost fixture-server')
  expect(permitted.authorized).not.toContain('null')
  expect(permitted.authorized).toBe(renderSshFiles(fixture('/tmp/ssh-test', [own])).authorized)
  const denied = renderSshFiles(
    fixture('/tmp/ssh-test', [
      own,
      {
        ...server,
        logins: [{ ...server.logins[0]!, allowedMachineIds: [peer] }],
      },
    ]),
  )
  expect(denied.hosts).not.toContain('fixture-server')
})

test('tunnel keys use the same allowed peers and pin the current name and declared subdomains', () => {
  const author = { ...remote, tunnelPublicKeys: ['ssh-ed25519 CCCC'] }
  const input = fixture('/tmp/ssh-test', [{ ...own, name: 'laptop' }, author])
  const plan = renderSshFiles({ ...input, tunnelSubdomains: ['docs', 'web'] })
  expect(plan.authorized).toContain(
    'from="192.0.2.20,100.64.0.2",restrict,port-forwarding,command="/bin/false",permitopen="127.0.0.1:*",permitopen="laptop:*",permitopen="docs.laptop:*",permitopen="web.laptop:*" ssh-ed25519 CCCC',
  )
  expect(
    tunnelLoopbackNote(
      plan.tunnelNames,
      '127.0.0.1 laptop docs.laptop # local\n192.0.2.1 web.laptop',
    ),
  ).toContain('sudo tee -a /etc/hosts')
  expect(tunnelLoopbackNote(plan.tunnelNames, '127.0.0.1 LAPTOP docs.laptop web.laptop')).toBeNull()
})

test('declared subdomains have no effect on any of the four files without published tunnel keys', () => {
  const input = fixture('/tmp/ssh-test')
  expect(renderSshFiles({ ...input, tunnelSubdomains: ['web'] })).toEqual(renderSshFiles(input))
})

test('revoked signer drops the host and keys while another peer remains', () => {
  const revoked = {
    ...remote,
    sshPublicKey: 'ssh-ed25519 CCCC',
    tunnelPublicKeys: ['ssh-ed25519 EEEE'],
  }
  const kept = {
    ...remote,
    id: 'kept-id',
    machineId: 'kept-id',
    name: 'kept-box',
    sshPublicKey: 'ssh-ed25519 DDDD',
  }
  const before = renderSshFiles(fixture('/tmp', [own, revoked, kept]))
  const input = fixture('/tmp', [
    own,
    { ...revoked, status: 'refused', reason: 'signer-revoked' },
    kept,
  ])
  input.authorized.text = before.authorized
  const after = renderSshFiles(input)
  expect(after.hosts).not.toContain(revoked.name)
  expect(after.authorized).not.toContain('CCCC')
  expect(after.authorized).not.toContain('EEEE')
  expect(after.authorized).toContain('DDDD')
  expect(() =>
    renderSshFiles(
      fixture('/tmp', [
        own,
        {
          ...revoked,
          status: 'refused',
          reason: 'invalid-signature',
        },
      ]),
    ),
  ).toThrow('invalid-signature')
})

test('render retains management asks for external logins omitted from this machine', () => {
  const ops = { ...login, kind: 'external', user: 'ops', approval: 'ask' } as const
  const box = { ...remote, name: 'box', logins: [ops] }
  const laptop = {
    ...remote,
    name: 'laptop',
    logins: [ops],
    addresses: [{ network: 'other', host: '198.51.100.10', port: 22 }],
  }
  const here = { ...own, logins: [...own.logins, { ...ops, default: false }] }
  const plan = renderSshFiles(fixture('/tmp/ssh-render', [here, box, laptop]))
  const metadata = readMetadata(plan.hosts)
  expect(metadata.managementAskLogins).toEqual([`ops@${own.name}`, 'ops@box', 'ops@laptop'])
  const rules = sshApprovalRules(metadata)
  expect(rules).toContain('Bash(ssh ops@box)')
  expect(rules).not.toContain('Bash(ssh ops@laptop)')
  expect(rules).toContain(`Bash(${PLATFORM_SLUG} ssh add box)`)
  expect(rules).toContain(`Bash(${PLATFORM_SLUG} ssh add * --via=box)`)
  expect(rules).toContain(`Bash(${PLATFORM_SLUG} ssh set ops@laptop *)`)
  expect(rules).toContain(`Bash(${PLATFORM_SLUG} ssh remove laptop *)`)
  expect(plan.hosts).toContain('Match originalhost box user ops !exec')
  expect(plan.hosts).not.toContain('Match originalhost laptop')
  expect(() => readMetadata(plan.hosts.replace('"ops@laptop"', '"laptop"'))).toThrow(
    'metadata is invalid',
  )
})

test('wake hook renders the command filter only for capable SSH clients', () => {
  const input = fixture('/example', [own, { ...remote, wakeProvider: 'hetzner' }])
  const legacy = renderSshFiles(input)
  const capable = renderSshFiles({ ...input, commandMatch: true })
  expect(legacy.config).toContain('Match originalhost example-peer exec ')
  expect(capable.config).toContain(
    'Match originalhost example-peer !command ".mutagen/agents/*/mutagen-agent*" exec ',
  )
  expect(capable.hosts).toBe(legacy.hosts)
})

const commandMatchAvailable = sshSupportsCommandMatch()
test.skipIf(!commandMatchAvailable)(
  commandMatchAvailable
    ? 'stock SSH skips the Mutagen wake hook and wakes for other connections'
    : 'stock SSH wake filter (local ssh does not accept Match command)',
  () => {
    const home = mkdtempSync(join(tmpdir(), 'ssh-command-filter-'))
    try {
      const input = fixture(home, [own, { ...remote, wakeProvider: 'hetzner' }])
      const calls = join(home, 'calls')
      writeFileSync(
        input.platformBin,
        `#!/bin/sh
touch '${calls}'
`,
        { mode: 0o700 },
      )
      const plan = renderSshFiles({ ...input, commandMatch: true })
      writeFileSync(input.includePath, plan.hosts)
      writeFileSync(input.config.path, plan.config)
      for (const [command, shouldWake] of [
        [['.mutagen/agents/v1/mutagen-agent synchronizer'], false],
        [[], true],
        [['date'], true],
        [['pgrep -af mutagen-agent'], true],
      ] as const) {
        rmSync(calls, { force: true })
        const result = Bun.spawnSync(
          ['ssh', '-G', '-F', input.config.path, 'example-peer', ...command],
          {
            env: { ...process.env, HOME: home },
          },
        )
        expect(result.exitCode).toBe(0)
        expect(existsSync(calls)).toBe(shouldWake)
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
)
