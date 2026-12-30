import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { registerSshCommands } from '../commands/ssh.ts'
import { recordApiClientOver } from '../record/record-api-client.ts'
import { editExternalSsh } from './ssh-external.ts'
import { settleExternalRecord } from './ssh-external-record.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import type { ListedSshHost, ParsedRefusedSshHost } from './ssh-list.ts'
import { hostsHeader, metadataLine } from './ssh-open-policy.ts'

const server: SerializedSshHostEntry = {
  id: '10000000-0000-4000-8000-000000000001',
  spaceId: '10000000-0000-4000-8000-000000000002',
  name: 'fixture-server',
  machineId: null,
  sshPublicKey: null,
  hostKey: 'ssh-ed25519 AAAA',
  addresses: [
    { network: 'public', host: '192.0.2.1', port: 22 },
    { network: 'private', host: '2001:db8::1', port: 2200 },
  ],
  logins: [
    {
      user: 'backup',
      kind: 'external',
      default: false,
      allowedMachineIds: 'all',
      approval: 'none',
    },
    { user: 'ops', kind: 'external', default: true, allowedMachineIds: 'all', approval: 'none' },
  ],
  wakeProvider: null,
  tunnelPublicKeys: [],
  signer: '',
  signedAt: 1,
  signature: 'fixture',
}
const machine = {
  ...server,
  name: 'fixture-machine',
  id: '10000000-0000-4000-8000-000000000003',
  machineId: '10000000-0000-4000-8000-000000000004',
  sshPublicKey: 'ssh-ed25519 BBBB',
  status: 'accepted',
} satisfies ListedSshHost
const healthy = {
  ...server,
  name: 'fixture-healthy',
  id: '10000000-0000-4000-8000-000000000005',
  status: 'accepted',
} satisfies ListedSshHost
const cases = {
  'no-verified-trust-log': false,
  'signer-revoked': true,
  'signer-not-trusted': false,
  'invalid-signature': false,
  'older-entry': false,
  'same-time-different-content': false,
  'name-collision': false,
} satisfies Record<ParsedRefusedSshHost['reason'], boolean>

function fixture(listed: ListedSshHost[], home = '/nonexistent-ssh-fixture') {
  const writes: unknown[] = []
  const forgotten: unknown[] = []
  const logs: string[] = []
  const approvals: string[] = []
  let denial: string | undefined
  let afterDelete: (() => ListedSshHost[]) | undefined
  const deps: NonNullable<Parameters<typeof editExternalSsh>[1]> = {
    recordApiClient: () => ({
      ...recordApiClientOver(async () => {
        throw new Error('unexpected record request')
      }),
      async resolveMachineName() {
        return { status: 'unknown' }
      },
    }),
    machineId: () => machine.machineId,
    async listAcceptedSshHosts() {
      return listed
    },
    async externalRecord() {
      return {
        spaceId: server.spaceId,
        prepare: (previous, next) => async () => {
          if (afterDelete && previous && next === null) {
            return settleExternalRecord({
              id: previous.id,
              signed: null,
              async write() {
                writes.push([previous.id, next])
              },
              async read() {
                return afterDelete!()
              },
            })
          }
          writes.push([previous?.id, next])
          return { outcome: 'written' }
        },
      }
    },
    async openKeySession() {
      throw new Error('connection sentinel')
    },
    async probeKeyLogin() {
      throw new Error('unexpected probe')
    },
    async verifyWriteLogin() {
      throw new Error('unexpected preflight')
    },
    approvalRefusal(login) {
      approvals.push(login)
      return denial
    },
    noteExternalKeyBlock(_root, id, user, body) {
      forgotten.push([id, user, body])
    },
    trustHead: () => null,
  }
  return {
    run: (request: Omit<Parameters<typeof editExternalSsh>[0], 'log'>) =>
      editExternalSsh({ ...request, log: (line) => logs.push(line) }, deps, {
        HOME: home,
        [STATE_HOME_ENV]: home,
      }),
    deny: () => {
      denial = 'approval denied'
    },
    readAfterDelete: (read: () => ListedSshHost[]) => {
      afterDelete = read
    },
    writes,
    forgotten,
    approvals,
    logs,
  }
}

for (const reason in cases) {
  test(`SSH edits and clearing with a ${reason} server`, async () => {
    const entry: ListedSshHost = {
      ...server,
      status: 'refused',
      reason: reason as keyof typeof cases,
    }
    const unrelatedProceeds = cases[entry.reason]
    const second = {
      ...entry,
      reason: 'invalid-signature',
      id: 'other',
      name: 'fixture-other',
    } as const
    const ordinary = fixture([entry, healthy, machine])
    for (const request of [
      { verb: 'add', destination: `ops@${server.name}` },
      { verb: 'set', destination: `ops@${server.name}`, approval: 'none' },
      { verb: 'remove', destination: server.name },
      { verb: 'remove', destination: `ops@${server.name}`, forget: true },
    ] as const) {
      await expect(ordinary.run(request)).rejects.toThrow(`ssh remove ${server.name} --forget`)
    }
    for (const request of [
      { verb: 'add', destination: `ops@${healthy.name}` },
      { verb: 'set', destination: `ops@${healthy.name}`, approval: 'none' },
      { verb: 'remove', destination: `ops@${healthy.name}`, forget: true },
    ] as const) {
      const result = ordinary.run(request)
      if (!unrelatedProceeds)
        await expect(result).rejects.toThrow(`ssh remove ${server.name} --forget`)
      else if (request.verb === 'add') await expect(result).rejects.toThrow('connection sentinel')
      else await result
    }
    expect(ordinary.writes).toHaveLength(unrelatedProceeds ? 2 : 0)
    const clearing = fixture([second, entry, machine])
    await clearing.run({ verb: 'remove', destination: server.name, forget: true })
    expect(clearing.writes).toEqual([[server.id, null]])
    expect(clearing.forgotten).toEqual([
      [server.id, 'backup', null],
      [server.id, 'ops', null],
    ])
  })
}

test('invalid display names cannot clear or block a uniquely parsed target', async () => {
  const invalid = {
    id: 'invalid',
    name: server.name,
    machineId: null,
    status: 'refused',
    reason: 'invalid-entry',
  } as const
  const refused = { ...server, status: 'refused', reason: 'signer-revoked' } as const
  const onlyInvalid = fixture([invalid])
  await expect(
    onlyInvalid.run({ verb: 'remove', destination: server.name, forget: true }),
  ).rejects.toThrow('invalid-entry; run')
  expect(onlyInvalid.writes).toEqual([])
  const unique = fixture([invalid, refused])
  await unique.run({ verb: 'remove', destination: server.name, forget: true })
  expect(unique.writes).toEqual([[server.id, null]])
  const duplicate = fixture([refused, { ...refused, id: 'other', reason: 'invalid-signature' }])
  await expect(
    duplicate.run({ verb: 'remove', destination: server.name, forget: true }),
  ).rejects.toThrow('signer-revoked, invalid-signature')
  expect(duplicate.writes).toEqual([])
})

function parseAdd(command: string) {
  const argv = command
    .match(/'[^']*'|\S+/g)!
    .map((word) => (word.startsWith("'") ? word.slice(1, -1) : word))
  const program = new Command().exitOverride()
  registerSshCommands(program, { log() {}, setExitCode() {} })
  const add = program.commands
    .find((command) => command.name() === 'ssh')!
    .commands.find((subcommand) => subcommand.name() === 'add')!
  let request: Omit<Parameters<typeof editExternalSsh>[0], 'log'> | undefined
  add.action((destination, options) => {
    request = { ...options, verb: 'add', destination }
  })
  program.parse(argv.slice(1), { from: 'user' })
  return request!
}

test.each(['entry', 'hosts', 'unreadable', 'allowed'] as const)(
  'checks %s approval evidence before clearing and preserves approval when rebuilding',
  async (mode) => {
    const home = mkdtempSync(join(tmpdir(), 'refused-ssh-'))
    try {
      mkdirSync(join(home, '.ssh'))
      const path = join(home, '.ssh', managedSshFiles.hosts)
      if (mode === 'unreadable') mkdirSync(path)
      if (mode === 'hosts' || mode === 'allowed') {
        writeFileSync(
          path,
          [
            hostsHeader,
            metadataLine(
              'fixture-machine',
              [
                {
                  name: server.name,
                  logins: [{ user: 'ops', kind: 'external', approval: 'ask' }],
                },
              ],
              [`former@${server.name}`],
            ),
            `Host ${server.name}`,
            '',
          ].join('\n'),
        )
      }
      const entry: ParsedRefusedSshHost = {
        ...server,
        status: 'refused',
        reason: 'older-entry',
        logins: [
          server.logins[0]!,
          {
            ...server.logins[1]!,
            allowedMachineIds: [machine.machineId, '10000000-0000-4000-8000-000000000006'],
            approval: mode === 'entry' ? 'ask' : 'none',
          },
        ],
      }
      const fx = fixture([entry, machine], home)
      if (mode !== 'allowed') fx.deny()
      const result = fx.run({ verb: 'remove', destination: server.name, forget: true })
      if (mode === 'unreadable') {
        await expect(result).rejects.toThrow('EISDIR')
        expect(fx.approvals).toEqual([])
      } else if (mode === 'entry') {
        await expect(result).rejects.toThrow(
          `The refused entry needs approval for ops@${server.name}, which this session cannot establish. Run ${PLATFORM_SLUG} ssh remove ${server.name} --forget in a terminal of your own.`,
        )
        expect(fx.approvals).toEqual([`ops@${server.name}`])
      } else if (mode === 'hosts') {
        await expect(result).rejects.toThrow(
          'approval denied You can run the command in your own terminal.',
        )
        expect(fx.approvals).toEqual([`ops@${server.name}`])
      } else {
        await result
        const commands = fx.logs
          .filter((line) => line.startsWith(`${PLATFORM_SLUG} ssh add `))
          .map(parseAdd)
        expect(commands).toEqual([
          {
            verb: 'add',
            destination: `ops@${server.name}`,
            address: ['public=192.0.2.1:22', 'private=[2001:db8::1]:2200'],
            machines: machine.name,
            approval: 'ask',
          },
          { verb: 'add', destination: `backup@${server.name}`, machines: 'all' },
        ])
        expect(fx.approvals).toEqual([`ops@${server.name}`, `former@${server.name}`])
        expect(fx.logs.join('\n')).toContain('omitted 1 machine IDs')
        expect(fx.logs.join('\n')).toContain(`former@${server.name}`)
        expect(fx.logs.join('\n')).not.toContain(server.hostKey)
      }
      expect(fx.writes).toEqual(mode === 'allowed' ? [[server.id, null]] : [])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test('recovery commands survive a committed deletion with failed read-back', async () => {
  const refused = { ...server, status: 'refused', reason: 'signer-revoked' } as const
  const fx = fixture([refused, machine])
  let printedBeforeRead: string[] = []
  fx.readAfterDelete(() => {
    printedBeforeRead = [...fx.logs]
    throw new Error('record listing unavailable')
  })
  await expect(fx.run({ verb: 'remove', destination: server.name, forget: true })).rejects.toThrow(
    'cannot verify record removal',
  )
  expect(fx.writes).toEqual([[server.id, null]])
  expect(printedBeforeRead[0]).toContain(`Old settings for ${server.name}`)
  expect(
    printedBeforeRead.filter((line) => line.startsWith(`${PLATFORM_SLUG} ssh add `)),
  ).toHaveLength(2)
  expect(fx.forgotten).toEqual([])
})

test.each(['address', 'machines'] as const)(
  'missing %s leaves a blocked placeholder',
  async (missing) => {
    const entry: ParsedRefusedSshHost = {
      ...server,
      status: 'refused',
      reason: 'invalid-signature',
      addresses: missing === 'address' ? [] : server.addresses,
      logins: [{ ...server.logins[1]!, allowedMachineIds: missing === 'machines' ? [] : 'all' }],
    }
    const fx = fixture([entry, machine])
    await fx.run({ verb: 'remove', destination: server.name, forget: true })
    expect(fx.logs.join('\n')).toContain(`missing --${missing}. Edit the command`)
    const command = fx.logs.find((line) => line.startsWith(`${PLATFORM_SLUG} ssh add `))!
    const request = parseAdd(command)
    const clean = fixture([machine, healthy])
    // Use an existing server only for --machines so no host-key confirmation is attempted.
    await expect(
      clean.run(
        missing === 'machines'
          ? { ...request, destination: `ops@${healthy.name}`, address: undefined }
          : request,
      ),
    ).rejects.toThrow(
      missing === 'machines' ? 'unknown machine <machine>' : /invalid SSH address declaration/,
    )
    expect(clean.writes).toEqual([])
  },
)

test('a refused machine points to machine update even with --forget', async () => {
  const refused = { ...machine, status: 'refused', reason: 'signer-revoked' } as const
  const fx = fixture([refused])
  await expect(fx.run({ verb: 'remove', destination: machine.name, forget: true })).rejects.toThrow(
    `machine update on ${machine.name}`,
  )
  expect(fx.writes).toEqual([])
})

test('an accepted entry with the same name uses ordinary per-login removal', async () => {
  const refused = { ...server, status: 'refused', reason: 'signer-revoked' } as const
  const accepted = { ...healthy, name: server.name }
  const fx = fixture([refused, accepted])
  await fx.run({ verb: 'remove', destination: `ops@${server.name}`, forget: true })
  expect(fx.writes).toEqual([
    [accepted.id, expect.objectContaining({ logins: [{ ...server.logins[0]!, default: true }] })],
  ])
  expect(fx.forgotten).toEqual([[accepted.id, 'ops', null]])
})

test('a machine named all is restored as a single selected machine', async () => {
  const entry: ParsedRefusedSshHost = {
    ...server,
    status: 'refused',
    reason: 'older-entry',
    logins: [{ ...server.logins[1]!, allowedMachineIds: [machine.machineId], approval: 'ask' }],
  }
  const namedAll = { ...machine, name: 'all' }
  const fx = fixture([entry, namedAll])
  await fx.run({ verb: 'remove', destination: server.name, forget: true })
  const command = fx.logs.find((line) => line.startsWith(`${PLATFORM_SLUG} ssh add `))!
  const request = parseAdd(command)
  const accepted = { ...healthy, name: server.name, logins: entry.logins }
  const edit = fixture([accepted, namedAll])
  await expect(edit.run({ ...request, address: undefined })).rejects.toThrow('connection sentinel')
})
