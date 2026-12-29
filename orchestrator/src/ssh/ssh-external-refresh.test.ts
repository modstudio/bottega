import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refreshExternalKeyBlocks } from './ssh-external-refresh.ts'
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
  const bodies: Array<string | null> = []
  const entries: ListedSshHost[] = [own, server]
  const refresh = () =>
    refreshExternalKeyBlocks({
      root,
      entries,
      machineId,
      now: () => time,
      async apply({ body }) {
        bodies.push(body)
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
