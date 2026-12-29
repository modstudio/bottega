import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { Hono } from 'hono'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import { lookupHostedMachineRetirement, retireHostedMachine } from './machine-name-record.ts'
import { identity } from './record-api-identity.fixture.ts'
import { registerRecordSshHostRoutes, SSH_HOSTS_PAGE_SIZE } from './record-api-ssh-host.ts'
import type { RecordIdentity } from './record-auth.ts'
import { listHostedSshHosts, removeHostedSshHost, writeHostedSshHost } from './record-ssh-host.ts'

const contractRoutes = ['GET /v1/ssh/hosts', 'PUT /v1/ssh/hosts', 'DELETE /v1/ssh/hosts'] as const

const entry: SerializedSshHostEntry = {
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
      allowedMachineIds: 'all' as const,
      approval: 'none' as const,
    },
  ],
  sshPublicKey: 'ssh-ed25519 QUFBQQ==',
  hostKey: 'ssh-ed25519 QkJCQg==',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer: '_23456789012345678901-',
  signedAt: 100,
  signature: Buffer.alloc(64).toString('base64url'),
}

function appWith(
  dependencies: Parameters<typeof registerRecordSshHostRoutes>[1],
): Hono<{ Variables: { identity: typeof identity; destinationSpaceId?: string } }> {
  const app = new Hono<{ Variables: { identity: typeof identity; destinationSpaceId?: string } }>()
  app.use('*', async (context, next) => {
    context.set('identity', identity)
    await next()
  })
  registerRecordSshHostRoutes(app, dependencies, {
    scope: () => ({}),
    noSpace: () => new Response('no space', { status: 409 }),
  })
  return app
}

test('SSH host route contract is one capped cursor surface', () => {
  const app = appWith({ recordUrl: 'postgres://record' })
  expect(app.routes.map(({ method, path }) => `${method} ${path}`)).toEqual([
    'ALL /*',
    ...contractRoutes,
  ])
  expect(SSH_HOSTS_PAGE_SIZE).toBe(100)
})

test('list passes the authenticated identity, cap and cursor to the service', async () => {
  let received: Record<string, unknown> | undefined
  const app = appWith({
    recordUrl: 'postgres://record',
    listSshHosts: async (input) => {
      received = input
      return { hosts: [], nextCursor: null }
    },
  })
  const cursor = '01990000-0000-7000-8000-000000000101'
  expect((await app.request(`/v1/ssh/hosts?cursor=${cursor}`)).status).toBe(200)
  expect(received).toMatchObject({ identity, cursor, limit: 100 })
})

test('write validates every SSH-sensitive field before calling the service', async () => {
  let writes = 0
  const app = appWith({
    recordUrl: 'postgres://record',
    writeSshHost: async () => {
      writes += 1
    },
  })
  expect(
    (
      await app.request('/v1/ssh/hosts', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...entry, name: '-oProxyCommand=bad' }),
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await app.request('/v1/ssh/hosts', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry),
      })
    ).status,
  ).toBe(200)
  expect(writes).toBe(1)
})

const actorUrl = process.env.BOTTEGA_RECORD_URL
const adminUrl = process.env.BOTTEGA_TEST_POSTGRES_URL
const postgres = actorUrl && adminUrl ? describe : describe.skip
const pgIds = {
  personal: '01990000-0000-7000-8000-000000003001',
  otherUserSpace: '01990000-0000-7000-8000-000000003002',
  otherSpace: '01990000-0000-7000-8000-000000003003',
  user: '01990000-0000-7000-8000-000000003004',
  otherUser: '01990000-0000-7000-8000-000000003005',
  membership: '01990000-0000-7000-8000-000000003006',
  otherMembership: '01990000-0000-7000-8000-000000003007',
  machine: '01990000-0000-7000-8000-000000003008',
  secondMachine: '01990000-0000-7000-8000-000000003009',
  host: '01990000-0000-7000-8000-000000003010',
  outsideHost: '01990000-0000-7000-8000-000000003011',
  otherSpaceHost: '01990000-0000-7000-8000-000000003012',
  server: '01990000-0000-7000-8000-000000003013',
  claim: '01990000-0000-7000-8000-000000003014',
}
const pgIdentity: RecordIdentity = {
  user: { id: pgIds.user, email: 'ssh-host-user@example.test' },
  activeSpaceId: pgIds.personal,
  personalSpaceId: pgIds.personal,
  memberships: [{ space_id: pgIds.personal, slug: 'ssh-personal-fixture', permission: 'write' }],
}
const pgEntry = (overrides: Partial<SerializedSshHostEntry> = {}): SerializedSshHostEntry => ({
  ...entry,
  id: pgIds.host,
  spaceId: pgIds.personal,
  machineId: pgIds.machine,
  name: 'machine-one',
  addresses: [],
  signedAt: 200,
  ...overrides,
})

postgres('hosted SSH host row policy', () => {
  test('isolates users and spaces, prevents rollback and machine changes, and guards server names', async () => {
    const admin = new SQL(adminUrl!)
    try {
      await admin`INSERT INTO space (id,name,slug,created_at) VALUES
        (${pgIds.personal}::uuid,'SSH personal fixture','ssh-personal-fixture',now()),
        (${pgIds.otherUserSpace}::uuid,'SSH other user fixture','ssh-other-user-fixture',now()),
        (${pgIds.otherSpace}::uuid,'SSH other space fixture','ssh-other-space-fixture',now())`
      await admin`INSERT INTO "user" (id,email,name,personal_space_id,created_at) VALUES
        (${pgIds.user}::uuid,'ssh-host-user@example.test','SSH Host User',${pgIds.personal}::uuid,now()),
        (${pgIds.otherUser}::uuid,'ssh-host-other@example.test','SSH Host Other',${pgIds.otherUserSpace}::uuid,now())`
      await admin`INSERT INTO membership (id,space_id,user_id,role,permission,created_at) VALUES
        (${pgIds.membership}::uuid,${pgIds.personal}::uuid,${pgIds.user}::uuid,'member','write',now()),
        (${pgIds.otherMembership}::uuid,${pgIds.otherUserSpace}::uuid,${pgIds.otherUser}::uuid,'member','write',now())`
      await admin`INSERT INTO machine (id,user_id,name,short_name,registered_at,last_seen) VALUES
        (${pgIds.machine}::uuid,${pgIds.user}::uuid,'machine-one.example','machine-one',now(),now()),
        (${pgIds.secondMachine}::uuid,${pgIds.user}::uuid,'machine-two.example','machine-two',now(),now())`
      await admin`INSERT INTO ssh_host
        (id,space_id,name,machine_id,addresses,logins,ssh_public_key,host_key,tunnel_public_keys,
         wake_provider,signer,signed_at,signature) VALUES
        (${pgIds.outsideHost}::uuid,${pgIds.otherUserSpace}::uuid,'outside-user',NULL,'[]'::jsonb,
         '[]'::jsonb,NULL,'key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)}),
        (${pgIds.otherSpaceHost}::uuid,${pgIds.otherSpace}::uuid,'outside-space',NULL,'[]'::jsonb,
         '[]'::jsonb,NULL,'key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)}),
        (${pgIds.server}::uuid,${pgIds.personal}::uuid,'claimed-server',NULL,'[]'::jsonb,
         '[]'::jsonb,NULL,'key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)})`

      expect(
        (await listHostedSshHosts({ url: actorUrl!, identity: pgIdentity, limit: 100 })).hosts,
      ).toEqual([expect.objectContaining({ id: pgIds.server, sshPublicKey: null })])
      for (const [id, spaceId] of [
        [pgIds.outsideHost, pgIds.otherUserSpace],
        [pgIds.otherSpaceHost, pgIds.otherSpace],
      ]) {
        await expect(
          writeHostedSshHost({
            url: actorUrl!,
            identity: pgIdentity,
            entry: pgEntry({ id, spaceId }),
          }),
        ).rejects.toThrow('personal space')
        await expect(
          removeHostedSshHost({ url: actorUrl!, identity: pgIdentity, id: id! }),
        ).rejects.toThrow('was not found')
      }
      await writeHostedSshHost({ url: actorUrl!, identity: pgIdentity, entry: pgEntry() })
      await expect(
        admin`UPDATE ssh_host SET ssh_public_key = NULL WHERE id = ${pgIds.host}::uuid`,
      ).rejects.toThrow('ssh_host_machine_key_check')
      await expect(
        admin`UPDATE ssh_host SET ssh_public_key = 'key' WHERE id = ${pgIds.server}::uuid`,
      ).rejects.toThrow('ssh_host_machine_key_check')

      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity: pgIdentity,
          entry: pgEntry({ signedAt: 199 }),
        }),
      ).rejects.toThrow('signed time must be later')
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity: pgIdentity,
          entry: pgEntry({ machineId: pgIds.secondMachine, name: 'machine-two', signedAt: 201 }),
        }),
      ).rejects.toThrow('machine identity cannot change')
      await admin`UPDATE machine SET short_name='claimed-server' WHERE id=${pgIds.machine}::uuid`
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity: pgIdentity,
          entry: pgEntry({ name: 'claimed-server', signedAt: 201 }),
        }),
      ).rejects.toThrow('collides with a server')
      const lookup = (target: string, identity = pgIdentity) =>
        lookupHostedMachineRetirement({ url: actorUrl!, identity, target })
      const claimed = { id: pgIds.machine, shortName: 'claimed-server', retired: false }
      await admin`INSERT INTO machine_name_claim (id,space_id,short_name,machine_id,claimed_at) VALUES
        (${pgIds.claim}::uuid,${pgIds.personal}::uuid,'machine-one',${pgIds.machine}::uuid,now())`
      expect(await lookup(pgIds.machine)).toEqual([claimed])
      expect(await lookup('claimed-server')).toEqual([claimed])
      expect(await lookup('machine-one')).toEqual([claimed])
      expect(await lookup('machine-none')).toEqual([])
      const stranger: RecordIdentity = {
        ...pgIdentity,
        user: { id: pgIds.otherUser, email: 'ssh-host-other@example.test' },
        activeSpaceId: pgIds.otherUserSpace,
        personalSpaceId: pgIds.otherUserSpace,
        memberships: [
          { space_id: pgIds.otherUserSpace, slug: 'ssh-other-user-fixture', permission: 'write' },
        ],
      }
      expect(await lookup(pgIds.machine, stranger)).toEqual([])
      const retirement = { url: actorUrl!, machineId: pgIds.machine }
      await expect(retireHostedMachine({ ...retirement, identity: stranger })).rejects.toThrow(
        'unknown machine',
      )
      const first = '2026-12-01T00:00:00.000Z'
      await retireHostedMachine({ ...retirement, identity: pgIdentity, now: first })
      await retireHostedMachine({ ...retirement, identity: pgIdentity })
      const [mine] = await admin`SELECT retired_at FROM machine WHERE id=${pgIds.machine}::uuid`
      const [other] =
        await admin`SELECT retired_at FROM machine WHERE id=${pgIds.secondMachine}::uuid`
      expect(new Date(mine.retired_at).toISOString()).toBe(first)
      expect(other.retired_at).toBeNull()
      expect(await lookup('machine-one')).toEqual([{ ...claimed, retired: true }])
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity: pgIdentity,
          entry: pgEntry({ name: 'claimed-server', signedAt: 201 }),
        }),
      ).rejects.toThrow('SSH host machine is retired')
      expect(
        (await listHostedSshHosts({ url: actorUrl!, identity: pgIdentity, limit: 100 })).hosts,
      ).toContainEqual(expect.objectContaining({ id: pgIds.host }))
    } finally {
      await admin`DELETE FROM ssh_host WHERE space_id IN
        (${pgIds.personal}::uuid,${pgIds.otherUserSpace}::uuid,${pgIds.otherSpace}::uuid)`
      await admin`DELETE FROM machine_name_claim WHERE machine_id IN
        (${pgIds.machine}::uuid,${pgIds.secondMachine}::uuid)`
      await admin`DELETE FROM machine WHERE id IN (${pgIds.machine}::uuid,${pgIds.secondMachine}::uuid)`
      await admin`DELETE FROM membership WHERE id IN
        (${pgIds.membership}::uuid,${pgIds.otherMembership}::uuid)`
      await admin`DELETE FROM "user" WHERE id IN (${pgIds.user}::uuid,${pgIds.otherUser}::uuid)`
      await admin`DELETE FROM space WHERE id IN
        (${pgIds.personal}::uuid,${pgIds.otherUserSpace}::uuid,${pgIds.otherSpace}::uuid)`
      await admin.close()
    }
  })
})
