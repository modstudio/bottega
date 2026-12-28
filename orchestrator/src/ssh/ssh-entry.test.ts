import { describe, expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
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
  sshPublicKey: 'ssh-ed25519 AAAA machine',
  hostKey: 'ssh-ed25519 BBBB host',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer,
  signedAt: 100,
  ...overrides,
})
const trust = (include = true): TrustState => ({
  head: new Uint8Array(32),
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
    entry.signature = ed25519.sign(new Uint8Array(32).fill(4), privateKey)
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
        entry: signSshHostEntry(unsigned({ hostKey: 'ssh-ed25519 CCCC other' }), privateKey),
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
