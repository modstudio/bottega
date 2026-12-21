import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigClient } from '../../../shared/config-client.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { writeHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import type { TrustLogKey } from '../../../shared/trust-log.ts'
import {
  allSpacesOptionRefusal,
  homeRelaySpace,
  machineApproveAllSpaces,
  otherSpacePlan,
} from './machine-approve-all.ts'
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
  const ports = {
    client: {
      whoami: async () => ({ memberships: spaces }),
    },
    env: {},
    output: (line: string) => void lines.push(line),
  } as unknown as Ports
  return { lines, ports }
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

test('--all-spaces approves the relay space once, then every other space', async () => {
  const { lines, ports } = fixture()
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

test('a relay failure delivers nothing and attempts no other space; an unresolved code names the home space', async () => {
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
  await expect(unresolved).rejects.toThrow(/home space.*machine approve <code> --space <slug>/)
  expect(others).toBe(0)
})

test('one non-relay space is skipped, left unregistered, wrapped only, or added and wrapped', () => {
  const base = { approverTrusted: true, joinerRegistered: true, alreadyListed: false }
  expect(otherSpacePlan(base)).toBe('add-and-wrap')
  expect(otherSpacePlan({ ...base, alreadyListed: true })).toBe('wrap-only')
  expect(otherSpacePlan({ ...base, joinerRegistered: false })).toBe('unregistered')
  expect(otherSpacePlan({ ...base, approverTrusted: false, joinerRegistered: false })).toBe('skip')
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('the relay space is the pinned home space, found among the memberships', async () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-all-'))
  roots.push(root)
  const env = { BOTTEGA_CONFIG_HOME: root }
  const home = '01990000-0000-7000-8000-000000000001'
  const client = (ids: string[]) =>
    ({
      whoami: async () => ({
        memberships: ids.map((id) => ({
          space_id: id,
          slug: `s-${id.slice(-1)}`,
          permission: 'write',
        })),
      }),
    }) as unknown as ConfigClient
  await expect(homeRelaySpace(client([home]), env)).rejects.toThrow(
    /machine config machine init --space <slug>/,
  )
  writeHostedConfigIdentity({ spaceId: home, userId: '01990000-0000-7000-8000-000000000002' }, env)
  expect(await homeRelaySpace(client([home]), env)).toEqual({ spaceId: home, slug: 's-1' })
  await expect(
    homeRelaySpace(client(['01990000-0000-7000-8000-000000000009']), env),
  ).rejects.toThrow(/not a member of this machine's home space/)
})

test('a skipped space is not approved: the command ends nonzero naming it', async () => {
  const { ports } = fixture()
  await expect(
    machineApproveAllSpaces('1-a-b', relay, ports, {
      relay: relayOk,
      other: async (_joiner, selected) =>
        selected.slug === 'c'
          ? { kind: 'skipped', detail: 'this machine is not trusted here' }
          : { kind: 'approved', detail: '' },
    }),
  ).rejects.toThrow(
    /1 other space\(s\) were not approved:\nspace c: skipped: this machine is not trusted here/,
  )
})
