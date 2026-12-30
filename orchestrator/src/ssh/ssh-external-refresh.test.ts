import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refreshExternalKeyBlocks } from './ssh-external-refresh.ts'
import {
  blockHash,
  externalBlockStatePath,
  noteExternalKeyBlock,
  readExternalBlockState,
} from './ssh-external-state.ts'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import type { ListedSshHost } from './ssh-list.ts'

const machineId = '10000000-0000-4000-8000-000000000001'
const own = {
  status: 'accepted',
  id: machineId,
  spaceId: machineId,
  machineId,
  name: 'fixture-machine',
  logins: [
    {
      kind: PLATFORM_SLUG,
      user: 'runner',
      allowedMachineIds: 'all',
      default: true,
      approval: 'none',
    },
  ],
  addresses: [{ network: 'public', host: '192.0.2.1', port: 22 }],
  sshPublicKey: 'ssh-ed25519 AAAA',
  hostKey: 'ssh-ed25519 BBBB',
  wakeProvider: null,
  tunnelPublicKeys: [],
  signature: '',
  signedAt: 1,
  signer: '',
} satisfies ListedSshHost
const server = {
  ...own,
  id: '10000000-0000-4000-8000-000000000002',
  machineId: null,
  name: 'fixture-server',
  sshPublicKey: null,
  logins: [{ ...own.logins[0]!, kind: 'external' }],
} satisfies ListedSshHost

test('external refresh retries an unapplied block after one hour, then skips it until the bytes change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-key-refresh-'))
  let time = 1
  const bodies: Array<string | null | undefined> = []
  const entries: ListedSshHost[] = [own, server]
  const refresh = () =>
    refreshExternalKeyBlocks({
      root,
      entries,
      relist: async () => entries,
      machineId,
      trustHead: null,
      now: () => time,
      async apply({ body }) {
        bodies.push(typeof body === 'function' ? await body() : body)
        if (bodies.length === 1) throw new Error('connection\nfailed')
      },
    })
  try {
    expect(await refresh()).toEqual([
      'SSH external refresh runner@fixture-server: connection failed',
    ])
    time += 3_599_999
    expect(await refresh()).toEqual([])
    expect(bodies).toHaveLength(1)
    time++
    expect(await refresh()).toEqual([])
    expect(await refresh()).toEqual([])
    expect(bodies).toHaveLength(2)
    entries[0] = { ...own, sshPublicKey: 'ssh-ed25519 CCCC' }
    expect(await refresh()).toEqual([])
    expect(bodies).toEqual([
      'from="192.0.2.1" ssh-ed25519 AAAA',
      'from="192.0.2.1" ssh-ed25519 AAAA',
      'from="192.0.2.1" ssh-ed25519 CCCC',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refresh shares the caller’s remembered block and reapplies it when the state fails validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-key-state-'))
  const body = 'from="192.0.2.1" ssh-ed25519 AAAA'
  const bodies: Array<string | null | undefined> = []
  const relists: string[] = []
  const refused: ListedSshHost = {
    ...server,
    id: '10000000-0000-4000-8000-000000000003',
    machineId: null,
    name: 'refused-server',
    status: 'refused',
    reason: 'invalid-signature',
  }
  const refresh = () =>
    refreshExternalKeyBlocks({
      root,
      entries: [own, refused, server],
      async relist() {
        relists.push(server.id)
        return [own, refused, server]
      },
      machineId,
      trustHead: null,
      async apply({ body }) {
        bodies.push(typeof body === 'function' ? await body() : body)
      },
    })
  try {
    noteExternalKeyBlock(root, server.id, 'runner', body, null)
    expect(await refresh()).toEqual([])
    expect(bodies).toEqual([])
    expect(relists).toEqual([])

    const path = externalBlockStatePath(root, server.id, 'runner')
    const valid = JSON.parse(readFileSync(path, 'utf8'))
    for (const badState of ['{', JSON.stringify({ ...valid, retryAt: 'invalid' })]) {
      writeFileSync(path, badState)
      expect(await refresh()).toEqual([])
    }
    expect(await refresh()).toEqual([])
    expect(bodies).toEqual([body, body])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('external refresh drops a revoked peer from the authorized keys block', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-revoke-'))
  const peer = {
    ...own,
    id: '10000000-0000-4000-8000-000000000004',
    machineId: '10000000-0000-4000-8000-000000000004',
    name: 'peer',
    sshPublicKey: 'ssh-ed25519 CCCC',
  }
  const bodies: Array<string | null | undefined> = []
  const refresh = (entry: ListedSshHost) =>
    refreshExternalKeyBlocks({
      root,
      machineId,
      trustHead: null,
      entries: [own, server, entry],
      relist: async () => [own, server, entry],
      async apply({ body }) {
        bodies.push(typeof body === 'function' ? await body() : body)
      },
    })
  try {
    await refresh(peer)
    await refresh({ ...peer, status: 'refused', reason: 'signer-revoked' })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain('CCCC')
    expect(bodies[1]).not.toContain('CCCC')
    expect(bodies[1]).toContain('AAAA')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a revocation makes a machine check a server whose keys it believes are current', async () => {
  const root = mkdtempSync(join(tmpdir(), 'external-stale-'))
  let applied = 0
  const refresh = (trustHead: Uint8Array) =>
    refreshExternalKeyBlocks({
      root,
      machineId,
      trustHead,
      entries: [own, server],
      relist: async () => [own, server],
      async apply({ body }) {
        if (typeof body === 'function') await body()
        applied++
      },
    })
  try {
    await refresh(new Uint8Array(32).fill(1))
    await refresh(new Uint8Array(32).fill(1))
    expect(applied).toBe(1)
    await refresh(new Uint8Array(32).fill(2))
    expect(applied).toBe(2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each(['selection changed', 'login removed', 'listing failed'] as const)(
  'external refresh rechecks the listing under the lock when %s',
  async (change) => {
    const root = mkdtempSync(join(tmpdir(), 'external-fresh-'))
    const peer = {
      ...own,
      id: '10000000-0000-4000-8000-000000000004',
      machineId: '10000000-0000-4000-8000-000000000004',
      name: 'fixture-peer',
      sshPublicKey: 'ssh-ed25519 CCCC',
    }
    const initial = [own, peer, server]
    let listed: ListedSshHost[] | undefined
    const applied: string[] = []
    const actions: string[] = []
    try {
      const failures = await refreshExternalKeyBlocks({
        entries: initial,
        machineId,
        root,
        trustHead: null,
        now: () => 1,
        async relist() {
          if (!listed) throw new Error('listing read before lock')
          if (change === 'listing failed') throw new Error('listing unavailable')
          return listed
        },
        apply: (input) =>
          transactKeyBlock({
            ...input,
            async open() {
              listed = [
                own,
                peer,
                {
                  ...server,
                  logins:
                    change === 'login removed'
                      ? [{ ...server.logins[0]!, user: 'backup' }]
                      : [{ ...server.logins[0]!, allowedMachineIds: [machineId] }],
                },
              ]
              return {
                original: '# unmanaged\n',
                async apply(next) {
                  applied.push(next)
                  return next
                },
                async retainRemoval() {
                  throw new Error('unexpected removal')
                },
                async finish(decision) {
                  actions.push(decision)
                },
                async close() {
                  actions.push('close')
                },
              }
            },
            async verify() {},
          }),
      })
      const state = readExternalBlockState(externalBlockStatePath(root, server.id, 'runner'))
      if (change === 'selection changed') {
        expect(failures).toEqual([])
        expect(applied).toHaveLength(1)
        expect(applied[0]).toContain('AAAA')
        expect(applied[0]).not.toContain('CCCC')
        expect(actions).toEqual(['commit', 'close'])
        expect(state).toEqual({ applied: blockHash('from="192.0.2.1" ssh-ed25519 AAAA', null) })
      } else {
        expect(applied).toEqual([])
        if (change === 'login removed') {
          expect(failures).toEqual([])
          expect(actions).toEqual(['restore', 'close'])
          expect(state).toEqual({})
        } else {
          expect(failures).toEqual([
            'SSH external refresh runner@fixture-server: listing unavailable',
          ])
          expect(actions).toEqual(['close'])
          expect(state).toEqual({ retryAt: 3_600_001 })
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
