import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { recordApiClientOver } from '../record/record-api-client.ts'
import { editExternalSsh } from './ssh-external.ts'
import { settleExternalRecord } from './ssh-external-record.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import { KeyConnectionError } from './ssh-key-transport.ts'
import { hostsHeader, metadataLine } from './ssh-open-policy.ts'
import { planSshBlock } from './ssh-render.ts'

const logins: SshLogin[] = ['first', 'second', 'third'].map((user, index) => ({
  user,
  kind: 'external',
  default: index === 0,
  allowedMachineIds: 'all',
  approval: 'none',
}))
const server: SerializedSshHostEntry = {
  id: '10000000-0000-4000-8000-000000000001',
  spaceId: '10000000-0000-4000-8000-000000000002',
  name: 'fixture-server',
  machineId: null,
  sshPublicKey: null,
  hostKey: 'ssh-ed25519 AAAA',
  addresses: [{ network: 'public', host: '192.0.2.1', port: 22 }],
  logins,
  wakeProvider: null,
  tunnelPublicKeys: [],
  signer: '',
  signedAt: 1,
  signature: 'original',
}
const operator = {
  ...server,
  id: '10000000-0000-4000-8000-000000000003',
  machineId: '10000000-0000-4000-8000-000000000004',
  sshPublicKey: 'ssh-ed25519 BBBB',
  name: 'fixture-machine',
  logins: [{ ...logins[0]!, kind: PLATFORM_SLUG }],
  status: 'accepted',
} satisfies SerializedSshHostEntry & { status: 'accepted' }

test('whole-server removal keeps the second and third logins recorded when the second write fails', async () => {
  const unmanaged = '# unmanaged\n'
  const installed = planSshBlock(unmanaged, 'authorized_keys', operator.sshPublicKey, 'bottom')
  const files = new Map(logins.map(({ user }) => [user, installed]))
  let stored: SerializedSshHostEntry | null = server
  const preflight: string[] = []
  const messages: string[] = []
  const remembered: unknown[][] = []
  const list = async () => [
    operator,
    ...(stored ? [{ ...stored, status: 'accepted' as const }] : []),
  ]
  await expect(
    editExternalSsh(
      { verb: 'remove', destination: server.name, log: (line) => messages.push(line) },
      {
        recordApiClient: () =>
          recordApiClientOver(async () => {
            throw new Error('unexpected record request')
          }),
        machineId: () => operator.machineId,
        listAcceptedSshHosts: list,
        async externalRecord() {
          return {
            spaceId: server.spaceId,
            prepare(previous, next) {
              const signed = next && { ...next, signature: `after-${next.logins.length}` }
              return () =>
                settleExternalRecord({
                  id: server.id,
                  signed,
                  read: list,
                  async write() {
                    if (previous?.logins[0]?.user === 'second')
                      throw new Error('signed time conflict\nentry is newer')
                    stored = signed
                  },
                })
            },
          }
        },
        async verifyWriteLogin({ user }) {
          preflight.push(user)
        },
        async openKeySession({ user }) {
          expect(preflight).toEqual(['first', 'second', 'third'])
          const original = files.get(user)!
          return {
            original,
            async apply(next) {
              files.set(user, next)
              return next
            },
            async retainRemoval() {},
            async finish(decision) {
              if (decision === 'restore') files.set(user, original)
            },
            async close() {},
          }
        },
        async probeKeyLogin({ user }) {
          return files.get(user) === unmanaged ? 'denied' : 'accepted'
        },
        trustHead: () => null,
        noteExternalKeyBlock(root, id, user, body) {
          remembered.push([root, id, user, body])
        },
      },
      { [STATE_HOME_ENV]: '/fixture/state' },
    ),
  ).rejects.toThrow(
    /restored.*signed time conflict entry is newer.*ssh remove second@fixture-server$/,
  )
  expect(stored?.logins).toEqual([{ ...logins[1]!, default: true }, logins[2]!])
  expect([...files.values()]).toEqual([unmanaged, installed, installed])
  expect(remembered).toEqual([['/fixture/state', server.id, 'first', null]])
  expect(messages).toEqual([
    'Removed SSH login first@fixture-server',
    'Default SSH login on fixture-server is now second',
  ])
})

test.each(['second@fixture-server', 'fixture-server'])(
  'remove %s names the remedy for the connection failure on the second login',
  async (destination) => {
    const single = destination.includes('@')
    const cases = [
      {
        error: new KeyConnectionError('key-refused', 'Permission denied (publickey).'),
        expected:
          /machine key refused for second@fixture-server.*ssh remove second@fixture-server --via <destination>$/,
      },
      {
        error: new KeyConnectionError('unreachable', 'Connection refused'),
        expected: /second@fixture-server.*Connection refused.*--forget/,
      },
      {
        error: new KeyConnectionError('host-key', 'Host key verification failed.'),
        expected: /second@fixture-server.*Host key verification failed.*--forget/,
      },
      {
        error: new Error('unsafe SSH directory: /fixture/.ssh is a symlink'),
        expected: /^unsafe SSH directory: \/fixture\/\.ssh is a symlink$/,
      },
    ]
    for (const { error, expected } of cases) {
      const attempts: string[] = []
      const connect = (user: string) => {
        attempts.push(user)
        if (user === 'second') throw error
      }
      await expect(
        editExternalSsh(
          { verb: 'remove', destination, log() {} },
          {
            recordApiClient: () =>
              recordApiClientOver(async () => {
                throw new Error('unexpected record request')
              }),
            machineId: () => operator.machineId,
            async listAcceptedSshHosts() {
              return [operator, { ...server, status: 'accepted' }]
            },
            async externalRecord() {
              return {
                spaceId: server.spaceId,
                prepare() {
                  return async () => {
                    throw new Error('unexpected record write')
                  }
                },
              }
            },
            async verifyWriteLogin({ user }) {
              if (single) throw new Error('unexpected preflight')
              connect(user)
            },
            async openKeySession({ user }) {
              if (single) connect(user)
              throw new Error('unexpected key session')
            },
            async probeKeyLogin() {
              throw new Error('unexpected login probe')
            },
            trustHead: () => null,
            noteExternalKeyBlock() {
              throw new Error('unexpected state write')
            },
          },
        ),
      ).rejects.toThrow(expected)
      expect(attempts).toEqual(single ? ['second'] : ['first', 'second'])
    }
  },
)

test.each([
  ['box', 'operator refused', ['approval:ops@box']],
  ['ops@box', undefined, ['approval:ops@box', 'connect']],
  ['ssh://box', 'Use --via box', []],
  ['ssh://ops@box:22', 'Use --via ops@box', []],
  ['ssh://laptop@box', undefined, ['connect']],
  ['ssh://laptop', undefined, ['connect']],
] as const)('checks approval before any --via connection to %s', async (via, denial, expected) => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-via-approval-'))
  const events: string[] = []
  try {
    mkdirSync(join(home, '.ssh'))
    writeFileSync(
      join(home, '.ssh', managedSshFiles.hosts),
      [
        hostsHeader,
        metadataLine('laptop', [
          {
            name: 'box',
            logins: [
              { user: 'ops', kind: 'external', approval: 'ask' },
              { user: 'laptop', kind: 'external', approval: 'none' },
            ],
          },
        ]),
        'Host box',
        '',
      ].join('\n'),
    )
    await expect(
      editExternalSsh(
        { verb: 'remove', destination: `first@${server.name}`, via, log() {} },
        {
          approvalRefusal(login) {
            events.push(`approval:${login}`)
            return denial
          },
          recordApiClient: () =>
            recordApiClientOver(async () => {
              throw new Error('unexpected record request')
            }),
          machineId: () => operator.machineId,
          async listAcceptedSshHosts() {
            return [operator, { ...server, status: 'accepted' }]
          },
          async externalRecord() {
            return {
              spaceId: server.spaceId,
              prepare: () => async () => {
                events.push('write')
                throw new Error('unexpected record write')
              },
            }
          },
          async openKeySession() {
            events.push('connect')
            throw new Error('connection sentinel')
          },
          async verifyWriteLogin() {
            throw new Error('unexpected preflight')
          },
          async probeKeyLogin() {
            throw new Error('unexpected login probe')
          },
          noteExternalKeyBlock() {},
          trustHead: () => null,
        },
        { HOME: home },
      ),
    ).rejects.toThrow(denial ?? 'connection sentinel')
    expect(events).toEqual([...expected])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const approvalEditCases: Array<
  Omit<Parameters<typeof editExternalSsh>[0], 'log'> & { denied?: boolean; terminal?: boolean }
> = [
  { verb: 'set', destination: 'ops@box', approval: 'none', denied: true },
  { verb: 'remove', destination: 'ops@box', forget: true, denied: true },
  { verb: 'remove', destination: 'box', denied: true },
  { verb: 'set', destination: 'ops@box', address: ['public=192.0.2.2'], denied: true },
  { verb: 'set', destination: 'ops@box', approval: 'ask', machines: 'all', denied: true },
  { verb: 'add', destination: 'ops@box', denied: true },
  { verb: 'set', destination: 'ops@box', approval: 'none', terminal: true },
  { verb: 'set', destination: 'backup@box', approval: 'ask' },
]

for (const entry of approvalEditCases) {
  const { denied, terminal, ...request } = entry
  test(`checks existing SSH approval for edit ${JSON.stringify(entry)}`, async () => {
    const events: string[] = []
    const host = {
      ...server,
      name: 'box',
      logins: [
        { ...logins[0]!, user: 'backup' },
        { ...logins[1]!, user: 'ops', approval: 'ask' as const },
      ],
      status: 'accepted' as const,
    }
    const edit = editExternalSsh(
      { ...request, log() {} },
      {
        approvalRefusal(login) {
          events.push(login)
          return terminal ? undefined : 'approval refusal sentinel'
        },
        recordApiClient: () =>
          recordApiClientOver(async () => {
            throw new Error('unexpected record request')
          }),
        machineId: () => operator.machineId,
        async listAcceptedSshHosts() {
          return [operator, host]
        },
        async externalRecord() {
          return {
            spaceId: host.spaceId,
            prepare: () => async () => {
              events.push('record write')
              return { outcome: 'written' }
            },
          }
        },
        async openKeySession() {
          throw new Error('unexpected connection')
        },
        async verifyWriteLogin() {
          throw new Error('unexpected connection preflight')
        },
        async probeKeyLogin() {
          throw new Error('unexpected login probe')
        },
        noteExternalKeyBlock() {},
        trustHead: () => null,
      },
      {},
    )
    if (denied) await expect(edit).rejects.toThrow('approval refusal sentinel')
    else await edit
    expect(events).toEqual(
      denied ? ['ops@box'] : terminal ? ['ops@box', 'record write'] : ['record write'],
    )
  })
}
