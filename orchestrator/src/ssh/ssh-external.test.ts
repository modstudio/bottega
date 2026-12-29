import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import { recordApiClientOver } from '../record/record-api-client.ts'
import { editExternalSsh } from './ssh-external.ts'
import { settleExternalRecord } from './ssh-external-record.ts'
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
        noteExternalKeyBlock() {},
      },
    ),
  ).rejects.toThrow(
    /restored.*signed time conflict entry is newer.*ssh remove second@fixture-server$/,
  )
  expect(stored?.logins).toEqual([{ ...logins[1]!, default: true }, logins[2]!])
  expect([...files.values()]).toEqual([unmanaged, installed, installed])
  expect(messages).toEqual([
    'Removed SSH login first@fixture-server',
    'Default SSH login on fixture-server is now second',
  ])
})
