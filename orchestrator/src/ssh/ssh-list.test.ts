import { describe, expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { signSshHostEntry, type UnsignedSshHostEntry } from './ssh-entry.ts'
import {
  formatSshHostList,
  listAcceptedSshHosts,
  type SshListPorts,
  sshListCommand,
} from './ssh-list.ts'

const spaceId = '01990000-0000-7000-8000-000000000001'
const privateKey = new Uint8Array(32).fill(7)
const signer = '_23456789012345678901-'
const trustState: TrustState = {
  head: new Uint8Array(32),
  revoked: new Map(),
  recoveryPublicKey: new Uint8Array(32),
  keys: new Map([
    [
      signer,
      {
        keyId: signer,
        publicKey: new Uint8Array(32),
        signingPublicKey: ed25519.getPublicKey(privateKey),
        label: 'machine',
      },
    ],
  ]),
}

function host(overrides: Partial<UnsignedSshHostEntry> = {}): SerializedSshHostEntry {
  const signed = signSshHostEntry(
    {
      id: '01990000-0000-7000-8000-000000000101',
      spaceId,
      machineId: '01990000-0000-7000-8000-000000000201',
      name: 'machine-one',
      addresses: [],
      logins: [
        {
          kind: PLATFORM_SLUG,
          user: 'shmuel',
          default: true,
          allowedMachineIds: 'all',
          approval: 'none',
        },
      ],
      sshPublicKey: 'ssh-ed25519 QUFBQQ==',
      hostKey: 'ssh-ed25519 QkJCQg==',
      tunnelPublicKeys: [],
      wakeProvider: null,
      signer,
      signedAt: 100,
      ...overrides,
    },
    privateKey,
  )
  return { ...signed, signature: Buffer.from(signed.signature).toString('base64url') }
}

function client(listSshHosts: NonNullable<RecordApiClient['listSshHosts']>, personal = true) {
  return {
    whoami: async () => ({ personalSpaceId: personal ? spaceId : null }) as never,
    listSshHosts,
  }
}

function ports(overrides: Partial<SshListPorts> = {}): SshListPorts {
  return {
    trustState: async () => trustState,
    readState: () => ({}),
    writeState: () => {},
    ...overrides,
  }
}

describe('SSH host listing', () => {
  test('reads every cursor page before accepting entries', async () => {
    const first = host()
    const second = host({
      id: '01990000-0000-7000-8000-000000000102',
      machineId: '01990000-0000-7000-8000-000000000202',
      name: 'machine-two',
    })
    const cursors: Array<string | undefined> = []
    const listed = await listAcceptedSshHosts(
      client(async (cursor) => {
        cursors.push(cursor)
        return cursor
          ? { hosts: [second], nextCursor: null }
          : { hosts: [first], nextCursor: first.id }
      }),
      {},
      { readTrustLog: async () => [] },
      ports(),
    )
    expect(cursors).toEqual([undefined, first.id])
    expect(listed.map(({ status }) => status)).toEqual(['accepted', 'accepted'])
  })

  test('a failed page stops the whole read', async () => {
    const first = host()
    await expect(
      listAcceptedSshHosts(
        client(async (cursor) => {
          if (cursor) throw new Error('second page unavailable')
          return { hosts: [first], nextCursor: first.id }
        }),
        {},
        { readTrustLog: async () => [] },
        ports(),
      ),
    ).rejects.toThrow('second page unavailable')
  })

  test('a failed trust log read stops the whole read', async () => {
    await expect(
      listAcceptedSshHosts(
        client(async () => ({ hosts: [host()], nextCursor: null })),
        {},
        { readTrustLog: async () => [] },
        ports({
          trustState: async () => {
            throw new Error('trust log unavailable')
          },
        }),
      ),
    ).rejects.toThrow('trust log unavailable')
  })

  test('mixed good and bad entries print both and set exit code one', async () => {
    const good = { ...host(), status: 'accepted' as const }
    const bad = {
      ...good,
      sshPublicKey: null,
      id: '01990000-0000-7000-8000-000000000102',
      machineId: null,
      name: 'bad-host',
      status: 'refused' as const,
      reason: 'invalid-signature' as const,
    }
    const lines: string[] = []
    let exitCode = 0
    await sshListCommand(
      {
        json: false,
        log: (line) => lines.push(line),
        setExitCode: (value) => {
          exitCode = value
        },
      },
      async () => [good, bad],
    )
    expect(lines[0]).toContain('machine-one')
    expect(lines[0]).toContain('bad-host\trefused: invalid-signature')
    expect(exitCode).toBe(1)
  })

  test('state is remembered only after signature acceptance', async () => {
    const good = host()
    const bad = host({
      id: '01990000-0000-7000-8000-000000000102',
      machineId: null,
      name: 'bad-host',
      sshPublicKey: null,
    })
    bad.signature = Buffer.alloc(64).toString('base64url')
    let written: Record<string, unknown> | undefined
    const listed = await listAcceptedSshHosts(
      client(async () => ({ hosts: [good, bad], nextCursor: null })),
      {},
      { readTrustLog: async () => [] },
      ports({
        writeState: (value) => {
          written = value
        },
      }),
    )
    expect(listed.map(({ status }) => status)).toEqual(['accepted', 'refused'])
    expect(Object.keys(written ?? {})).toEqual([good.id])
  })

  test('a machine row without a short name is a clear refused entry', async () => {
    const missingName = { ...host(), name: '' }
    const listed = await listAcceptedSshHosts(
      client(async () => ({ hosts: [missingName], nextCursor: null })),
      {},
      { readTrustLog: async () => [] },
      ports(),
    )
    expect(listed).toEqual([
      {
        id: missingName.id,
        machineId: missingName.machineId,
        name: missingName.machineId!,
        status: 'refused',
        reason: 'invalid-entry',
      },
    ])
  })

  test('signing in clears the personal-space refusal and command remedy', async () => {
    await expect(
      listAcceptedSshHosts(
        client(async () => ({ hosts: [], nextCursor: null }), false),
        {},
        { readTrustLog: async () => [] },
        ports(),
      ),
    ).rejects.toThrow(`${PLATFORM_SLUG} record sign-in`)
    await expect(
      listAcceptedSshHosts(
        client(async () => ({ hosts: [], nextCursor: null }), true),
        {},
        { readTrustLog: async () => [] },
        ports(),
      ),
    ).resolves.toEqual([])
  })

  test('an empty successful list says no hosts are published', () => {
    expect(formatSshHostList([], false)).toBe('no SSH hosts published')
  })
})
