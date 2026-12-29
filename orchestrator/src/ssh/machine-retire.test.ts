import { expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { deserializeSshHostEntry, serializeSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import { retireMachine } from './machine-retire.ts'
import { retirementSpaces, uniqueRetirementTarget } from './machine-retire-plan.ts'
import { decideSshHostEntry, signSshHostEntry } from './ssh-entry.ts'

const id = '01990000-0000-7000-8000-000000000001'
const peer = '01990000-0000-7000-8000-000000000002'
const server = '01990000-0000-7000-8000-000000000003'
const secret = new Uint8Array(32).fill(17)
const localSecret = new Uint8Array(32).fill(18)
const targetKey = 'A'.repeat(22)
const localKey = 'B'.repeat(22)
const publicKey = ed25519.getPublicKey(secret)
const target = (entryId = id, machineId: string | null = id, signer = targetKey) =>
  serializeSshHostEntry(
    signSshHostEntry(
      {
        id: entryId,
        machineId,
        signer,
        spaceId: id,
        name: entryId === id ? 'target' : 'other',
        addresses: [],
        logins: [
          {
            kind: machineId ? PLATFORM_SLUG : 'external',
            user: 'operator',
            default: true,
            allowedMachineIds: 'all',
            approval: 'none',
          },
        ],
        wakeProvider: null,
        tunnelPublicKeys: [],
        signedAt: 1,
        sshPublicKey: machineId ? 'ssh-ed25519 AAAA' : null,
        hostKey: 'ssh-ed25519 BBBB',
      },
      signer === localKey ? localSecret : secret,
    ),
  )

function state(): TrustState {
  return {
    head: new Uint8Array(32),
    recoveryPublicKey: new Uint8Array(32),
    revoked: new Map(),
    keys: new Map([
      [
        targetKey,
        { keyId: targetKey, label: 'target machine', publicKey, signingPublicKey: publicKey },
      ],
      [
        localKey,
        {
          keyId: localKey,
          label: 'local machine',
          publicKey,
          signingPublicKey: ed25519.getPublicKey(localSecret),
        },
      ],
    ]),
  }
}

function fixture(failAfter?: string) {
  const events: string[] = []
  const logs: string[] = []
  const states = new Map([
    ['personal', state()],
    ['team', state()],
  ])
  const machine = { id, shortName: 'target', retired: false }
  let entries = [target(), target(server, null)]
  let failed = false
  function event(name: string) {
    events.push(name)
    if (failAfter === name && !failed) {
      failed = true
      throw new Error('interrupted')
    }
  }
  const request = {
    target: 'target',
    yes: true,
    confirm: async () => {
      event('confirm')
      return true
    },
    log: (line: string) => logs.push(line),
  }
  const deps: NonNullable<Parameters<typeof retireMachine>[1]> = {
    localId: () => peer,
    localKeyId: async () => localKey,
    lookup: async () => {
      event('lookup')
      return [machine]
    },
    entries: async () => {
      event('entries')
      return entries
    },
    spaces: async () => ({
      personal: { spaceId: 'personal', slug: 'personal' },
      others: [{ spaceId: 'team', slug: 'team' }],
    }),
    trust: async (space) => {
      event(`trust:${space}`)
      return states.get(space)!
    },
    resign: async (entry) => {
      expect(entry.signer).toBe(targetKey)
      entries = entries.map((host) =>
        host.id === entry.id ? target(server, null, localKey) : host,
      )
      event('resign')
    },
    revoke: async (key, space) => {
      const trust = states.get(space)!
      trust.keys.delete(key)
      trust.revoked.set(key, publicKey)
      for (const entry of entries.filter(({ machineId }) => machineId !== id)) {
        expect(
          decideSshHostEntry({
            entry: deserializeSshHostEntry(entry),
            trustState: trust,
            colliding: false,
          }).accepted,
        ).toBeTrue()
      }
      event(`revoke:${space}`)
      return []
    },
    remove: async (entry) => {
      entries = entries.filter(({ id }) => id !== entry.id)
      event('remove')
    },
    retire: async (machineId) => {
      expect(machineId).toBe(id)
      machine.retired = true
      event('retire')
    },
    refresh: async () => event('refresh'),
  }
  return {
    events,
    logs,
    request,
    deps,
    changeEntries: (next: typeof entries) => {
      entries = next
    },
  }
}

test.each([
  'lookup',
  'entries',
  'trust:team',
  'confirm',
  'resign',
  'revoke:personal',
  'revoke:team',
  'remove',
  'retire',
  'refresh',
])('retirement resumes after interruption at %s', async (step) => {
  const f = fixture(step)
  const request = { ...f.request, yes: false }
  await expect(retireMachine(request, f.deps)).rejects.toThrow('interrupted')
  await retireMachine(request, f.deps)
  expect(f.events.at(-1)).toBe('refresh')
  expect(f.events.indexOf('resign')).toBeLessThan(f.events.indexOf('revoke:personal'))
  expect(f.events.indexOf('revoke:personal')).toBeLessThan(f.events.indexOf('revoke:team'))
  expect(f.events.indexOf('revoke:team')).toBeLessThan(f.events.indexOf('retire'))
  expect(f.events.indexOf('retire')).toBeLessThan(f.events.indexOf('remove'))
  expect(f.events.filter((event) => event === 'resign')).toHaveLength(1)
})

test.each([
  ['unique', [target()], undefined, true],
  ['local signer', [target(id, id, localKey)], undefined, false],
  ['shared signer', [target(), target(peer, peer)], undefined, false],
  ['explicit key', [target(id, id, localKey)], targetKey, true],
  ['absent entry', [], undefined, true],
] as const)('selects the key for %s', async (name, entries, keyId, accepted) => {
  const f = fixture()
  f.changeEntries([...entries])
  const call = retireMachine({ ...f.request, keyId }, f.deps)
  if (!accepted) {
    await expect(call).rejects.toThrow('cannot infer')
    expect(f.events).not.toContain('retire')
    return
  }
  await call
  expect(f.events).toContain('retire')
  if (name === 'absent entry') expect(f.logs.join('\n')).toContain('No trust key was revoked')
})

test('retirement covers the personal space and every other writable one', () => {
  const memberships = [
    { space_id: server, slug: 'team', permission: 'write' },
    { space_id: id, slug: 'mine', permission: 'write' },
    { space_id: peer, slug: 'readable', permission: 'read' },
  ]
  expect(retirementSpaces({ personalSpaceId: id, memberships })).toEqual({
    personal: { spaceId: id, slug: 'mine' },
    others: [{ spaceId: server, slug: 'team' }],
  })
  expect(() => retirementSpaces({ personalSpaceId: null, memberships })).toThrow('personal space')
})

test('a name shared by two machines is refused with their UUIDs', () => {
  const match = { id, shortName: 'target', retired: true }
  expect(uniqueRetirementTarget('target', [match])).toBe(match)
  expect(() => uniqueRetirementTarget('target', [])).toThrow('unknown machine target')
  expect(() => uniqueRetirementTarget('target', [match, { ...match, id: peer }])).toThrow(
    `${id}, ${peer}`,
  )
})

test('a space that cannot be revoked leaves the others revoked and the retry names the key', async () => {
  const f = fixture('revoke:personal')
  const failure = await retireMachine(f.request, f.deps).catch((error: Error) => error.message)
  expect(failure).toContain('personal: interrupted')
  expect(failure).toContain(`--key '${targetKey}'`)
  expect(f.events).toContain('revoke:team')
  expect(f.events).not.toContain('remove')
  expect(f.events).not.toContain('retire')
})

test('a failed refresh still reports the finished retirement', async () => {
  const f = fixture('refresh')
  await expect(retireMachine(f.request, f.deps)).rejects.toThrow('refresh SSH files')
  expect(f.logs.join('\n')).toContain('Retired target')
})

test('a revoked server is reported for manual recovery and retirement completes', async () => {
  const f = fixture()
  const trust = state()
  trust.keys.delete(targetKey)
  trust.revoked.set(targetKey, publicKey)
  await retireMachine(f.request, {
    ...f.deps,
    trust: async () => trust,
    revoke: async () => [],
    resign: async () => {
      throw new Error('must not re-sign a revoked entry')
    },
  })
  expect(f.logs.join('\n')).toContain('Recover it manually')
  expect(f.events.at(-1)).toBe('refresh')
  expect(f.logs.join('\n')).not.toContain(`${PLATFORM_SLUG} ssh add`)
})
