import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import type { TrustLogKey } from '../../../shared/trust-log.ts'
import { allSpacesOptionRefusal, machineApproveAllSpaces } from './machine-approve-all.ts'
import type { Ports } from './machine-join.ts'

const joiner: TrustLogKey = {
  keyId: 'JOINER',
  publicKey: new Uint8Array(32),
  signingPublicKey: new Uint8Array(32),
  label: 'joiner',
}
const spaces = ['a', 'b', 'c', 'd'].map((slug) => ({
  space_id: `id-${slug}`,
  slug,
  permission: 'write',
}))
const relay = { spaceId: 'id-a', slug: 'a' }

function fixture() {
  const lines: string[] = []
  const switched: string[] = []
  const ports = {
    client: {
      whoami: async () => ({ memberships: spaces }),
      setActiveSpace: async (id: string) => void switched.push(id),
    },
    env: {},
    output: (line: string) => void lines.push(line),
  } as unknown as Ports
  return { lines, switched, ports }
}

const relayOk = (async () => ({
  label: 'joiner',
  keyId: 'JOINER',
  anchored: true,
  joiner,
})) as never

test('--all-spaces with --space refuses naming both flags', () => {
  const refusal = allSpacesOptionRefusal({ allSpaces: true, space: 'b' })
  expect(refusal).toContain('--all-spaces')
  expect(refusal).toContain('--space b')
  expect(allSpacesOptionRefusal({ allSpaces: true })).toBeNull()
  expect(allSpacesOptionRefusal({ space: 'b' })).toBeNull()
})

test('--all-spaces approves the relay space once, then every other space without a switch', async () => {
  const { lines, switched, ports } = fixture()
  const visited: string[] = []
  const result = await machineApproveAllSpaces('1-a-b', relay, ports, {
    relay: relayOk,
    other: async (_joiner, selected) => {
      visited.push(selected.slug)
      return { kind: 'approved', detail: '' }
    },
  })
  expect(result).toEqual({ label: 'joiner', keyId: 'JOINER' })
  expect(visited).toEqual(['b', 'c', 'd'])
  expect(switched).toEqual([])
  expect(lines).toEqual(['a', 'b', 'c', 'd'].map((slug) => `space ${slug}: approved`))
})

test('a failing middle space does not stop the others and is listed with its retry command', async () => {
  const { lines, ports } = fixture()
  const visited: string[] = []
  const run = machineApproveAllSpaces('1-a-b', relay, ports, {
    relay: relayOk,
    other: async (_joiner, selected) => {
      visited.push(selected.slug)
      if (selected.slug === 'c') throw new Error('wrap failed')
      if (selected.slug === 'd') return { kind: 'skipped', detail: 'not trusted there' }
      return { kind: 'approved', detail: '' }
    },
  })
  await expect(run).rejects.toThrow(
    /space c: wrap failed; retry with `.*machine config machine trust .* --space c --yes`/,
  )
  expect(visited).toEqual(['b', 'c', 'd'])
  expect(lines).toContain('space c: failed: wrap failed')
  expect(lines).toContain('space d: skipped: not trusted there')
})

test('a relay failure delivers nothing and attempts no other space; an unresolved code names the default space', async () => {
  const { ports } = fixture()
  let others = 0
  const unresolved = machineApproveAllSpaces('1-a-b', relay, ports, {
    relay: (async () => {
      throw new ConfigClientError('response', 'nameplate not found', 404)
    }) as never,
    other: async () => {
      others += 1
      return { kind: 'approved', detail: '' }
    },
  })
  await expect(unresolved).rejects.toThrow(/default space.*machine approve <code> --space a/)
  expect(others).toBe(0)
})
