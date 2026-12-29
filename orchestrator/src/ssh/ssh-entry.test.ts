import { describe, expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { encode } from 'cbor2'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  serializedSshHostEntrySchema,
  serializeSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import {
  decodeTrustLogEntry,
  signTrustLogEntry,
  type TrustState,
} from '../../../shared/trust-log.ts'
import {
  collidingSshHostIds,
  decideSshHostEntry,
  signSshHostEntry,
  sshHostEntryContentHash,
  type UnsignedSshHostEntry,
} from './ssh-entry.ts'

const privateKey = new Uint8Array(32).fill(7)
const signer = '_23456789012345678901-'
const unsigned = (overrides: Partial<UnsignedSshHostEntry> = {}): UnsignedSshHostEntry => ({
  id: '01990000-0000-7000-8000-000000000101',
  spaceId: '01990000-0000-7000-8000-000000000001',
  machineId: '01990000-0000-7000-8000-000000000201',
  name: 'mac-studio',
  addresses: [{ network: 'tailscale', host: '100.64.0.1', port: 22 }],
  logins: [
    {
      kind: PLATFORM_SLUG,
      user: 'shmuel',
      default: true,
      allowedMachineIds: 'all',
      approval: 'none',
    },
  ],
  sshPublicKey: 'ssh-ed25519 AAAA',
  hostKey: 'ssh-ed25519 BBBB',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer,
  signedAt: 100,
  ...overrides,
})
const trust = (include = true): TrustState => ({
  head: new Uint8Array(32),
  revoked: new Map(),
  recoveryPublicKey: new Uint8Array(32),
  keys: new Map(
    include
      ? [
          [
            signer,
            {
              keyId: signer,
              publicKey: new Uint8Array(32),
              signingPublicKey: ed25519.getPublicKey(privateKey),
              label: 'Mac Studio',
            },
          ],
        ]
      : [],
  ),
})

const dcbor = { dcbor: true, rejectDuplicateKeys: true, preferMap: true } as const

function hostPayloadWithoutDomainOrVersion(entry: UnsignedSshHostEntry): Uint8Array {
  const address = (value: UnsignedSshHostEntry['addresses'][number]) =>
    new Map<number, unknown>([
      [1, value.network],
      [2, value.host],
      [3, value.port],
    ])
  const login = (value: UnsignedSshHostEntry['logins'][number]) =>
    new Map<number, unknown>([
      [1, value.kind],
      [2, value.user],
      [3, value.default],
      [4, value.allowedMachineIds],
      [5, value.approval],
    ])
  return encode(
    new Map<number, unknown>([
      [3, entry.spaceId],
      [4, entry.id],
      [5, entry.machineId],
      [6, entry.name],
      [7, entry.addresses.map(address)],
      [8, entry.logins.map(login)],
      [9, entry.sshPublicKey],
      [10, entry.hostKey],
      [11, entry.tunnelPublicKeys],
      [12, entry.wakeProvider],
      [13, entry.signer],
      [14, entry.signedAt],
    ]),
    dcbor,
  )
}

describe('signed SSH host acceptance', () => {
  test('accepts a current trusted signature', () => {
    expect(
      decideSshHostEntry({
        entry: signSshHostEntry(unsigned(), privateKey),
        trustState: trust(),
        colliding: false,
      }),
    ).toMatchObject({ accepted: true })
  })

  test.each([
    ['no verified trust log', null, 'no-verified-trust-log'],
    ['removed signer', trust(false), 'signer-not-trusted'],
  ] as const)('%s is refused', (_label, trustState, reason) => {
    expect(
      decideSshHostEntry({
        entry: signSshHostEntry(unsigned(), privateKey),
        trustState,
        colliding: false,
      }),
    ).toEqual({ accepted: false, reason })
  })

  test('changing or swapping the signed machine name is refused', () => {
    const entry = { ...signSshHostEntry(unsigned(), privateKey), name: 'gx10' }
    expect(decideSshHostEntry({ entry, trustState: trust(), colliding: false })).toEqual({
      accepted: false,
      reason: 'invalid-signature',
    })
  })

  test('a trust-log signature cannot be reused as a host signature', () => {
    const entry = signSshHostEntry(unsigned(), privateKey)
    const trustLog = signTrustLogEntry(
      {
        prev: null,
        space: entry.spaceId,
        body: {
          kind: 'genesis',
          first: {
            keyId: signer,
            publicKey: new Uint8Array(32).fill(1),
            signingPublicKey: ed25519.getPublicKey(privateKey),
            label: 'Mac Studio',
          },
          recoveryPublicKey: new Uint8Array(32).fill(2),
        },
        signer: ed25519.getPublicKey(privateKey),
        at: entry.signedAt,
      },
      privateKey,
    )
    entry.signature = decodeTrustLogEntry(trustLog).sig
    expect(decideSshHostEntry({ entry, trustState: trust(), colliding: false })).toEqual({
      accepted: false,
      reason: 'invalid-signature',
    })
  })

  test('a signature over the host fields without the SSH domain and version is refused', () => {
    const value = unsigned()
    const entry = {
      ...value,
      signature: ed25519.sign(sha256(hostPayloadWithoutDomainOrVersion(value)), privateKey),
    }
    expect(decideSshHostEntry({ entry, trustState: trust(), colliding: false })).toEqual({
      accepted: false,
      reason: 'invalid-signature',
    })
  })

  test('older and equal-time changed content are refused while identical content is accepted', () => {
    const current = unsigned()
    const remembered = { signedAt: 100, contentHash: sshHostEntryContentHash(current) }
    expect(
      decideSshHostEntry({
        entry: signSshHostEntry(unsigned({ signedAt: 99 }), privateKey),
        trustState: trust(),
        remembered,
        colliding: false,
      }),
    ).toEqual({ accepted: false, reason: 'older-entry' })
    expect(
      decideSshHostEntry({
        entry: signSshHostEntry(unsigned({ hostKey: 'ssh-ed25519 CCCC' }), privateKey),
        trustState: trust(),
        remembered,
        colliding: false,
      }),
    ).toEqual({ accepted: false, reason: 'same-time-different-content' })
    expect(
      decideSshHostEntry({
        entry: signSshHostEntry(current, privateKey),
        trustState: trust(),
        remembered,
        colliding: false,
      }),
    ).toMatchObject({ accepted: true })
  })

  test('both entries in a name collision are refused', () => {
    const entries = [
      signSshHostEntry(unsigned(), privateKey),
      signSshHostEntry(unsigned({ id: '01990000-0000-7000-8000-000000000102' }), privateKey),
    ]
    const collisions = collidingSshHostIds(entries)
    expect([...collisions].sort()).toEqual(entries.map(({ id }) => id).sort())
    for (const entry of entries) {
      expect(
        decideSshHostEntry({ entry, trustState: trust(), colliding: collisions.has(entry.id) }),
      ).toEqual({ accepted: false, reason: 'name-collision' })
    }
  })
})

test('an entry from a released client that labels its keys is still accepted', () => {
  const entry = serializeSshHostEntry(
    signSshHostEntry(unsigned({ sshPublicKey: 'ssh-ed25519 AAAA sample' }), privateKey),
  )
  expect(serializedSshHostEntrySchema.safeParse(entry).success).toBe(true)
})

test('the signed encoding of a fixed released machine entry stays stable', () => {
  const machine = unsigned({
    name: 'sample-machine',
    addresses: [{ network: 'mesh', host: '192.0.2.10', port: 22 }],
    logins: [
      {
        kind: PLATFORM_SLUG,
        user: 'operator',
        default: true,
        allowedMachineIds: 'all',
        approval: 'none',
      },
    ],
  })
  expect(sshHostEntryContentHash(machine)).toBe('gFMP20uIWmGvBUcqJdVvFYMe1YQcM_6-3UiVxi3lQ_w')
})

test.each([
  [false, false, true],
  [false, true, false],
  [true, false, false],
  [true, true, true],
])('machine null %s and SSH key null %s validate as %s', (noMachine, noKey, valid) => {
  const entry = {
    ...unsigned(),
    machineId: noMachine ? null : unsigned().machineId,
    sshPublicKey: noKey ? null : unsigned().sshPublicKey,
    signature: Buffer.alloc(64).toString('base64url'),
  }
  expect(serializedSshHostEntrySchema.safeParse(entry).success).toBe(valid)
})
