import { expect, test } from 'bun:test'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import { settleExternalRecord } from './ssh-external-record.ts'
import type { ListedSshHost } from './ssh-list.ts'

const id = '10000000-0000-4000-8000-000000000001'
const signed: SerializedSshHostEntry = {
  id,
  spaceId: id,
  name: 'fixture-server',
  machineId: null,
  sshPublicKey: null,
  hostKey: 'ssh-ed25519 AAAA',
  addresses: [],
  logins: [
    {
      user: 'operator',
      kind: 'external',
      default: true,
      allowedMachineIds: 'all',
      approval: 'none',
    },
  ],
  wakeProvider: null,
  tunnelPublicKeys: [],
  signer: '',
  signedAt: 1,
  signature: 'own-entry',
}
const accepted = { ...signed, status: 'accepted' as const }
const concurrent = { ...accepted, signedAt: 2, signature: 'concurrent-entry', logins: [] }
const refused = {
  ...signed,
  id,
  name: 'fixture-server',
  machineId: null,
  status: 'refused' as const,
  reason: 'invalid-signature' as const,
}
const cases: Array<{
  stored: ListedSshHost[] | null
  removal?: boolean
  expected: Awaited<ReturnType<typeof settleExternalRecord>>['outcome']
  label: string
}> = [
  { label: 'our entry', stored: [accepted], expected: 'written' },
  { label: 'a newer publication that dropped the login', stored: [concurrent], expected: 'absent' },
  { label: 'no entry', stored: [], expected: 'absent' },
  { label: 'an unreadable record', stored: null, expected: 'unknown' },
  { label: 'an entry this machine refuses', stored: [refused], expected: 'unknown' },
  {
    label: 'a refused entry still present after removal',
    removal: true,
    stored: [refused],
    expected: 'absent',
  },
  {
    label: 'the entry still present after removal',
    removal: true,
    stored: [accepted],
    expected: 'absent',
  },
  { label: 'the entry gone after removal', removal: true, stored: [], expected: 'written' },
  { label: 'an unreadable record after removal', removal: true, stored: null, expected: 'unknown' },
]

test.each(cases)(
  'a write with a lost response is resolved by reading $label',
  async ({ stored, expected, removal }) => {
    expect(
      await settleExternalRecord({
        id,
        signed: removal ? null : signed,
        async write() {
          throw new Error('signed time conflict\r\nentry is newer')
        },
        async read() {
          if (stored === null) throw new Error('unavailable')
          return stored
        },
      }),
    ).toEqual(
      expected === 'written'
        ? { outcome: expected }
        : { outcome: expected, writeError: 'signed time conflict entry is newer' },
    )
  },
)
