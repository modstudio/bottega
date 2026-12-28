import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordIdentity } from './record-auth.ts'
import { listHostedSshHosts, writeHostedSshHost } from './record-ssh-host.ts'

const actorUrl = process.env.BOTTEGA_RECORD_URL
const adminUrl = process.env.BOTTEGA_TEST_POSTGRES_URL
const postgres = actorUrl && adminUrl ? describe : describe.skip

const ids = {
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
}

const identity: RecordIdentity = {
  user: { id: ids.user, email: 'ssh-host-user@example.test' },
  activeSpaceId: ids.personal,
  personalSpaceId: ids.personal,
  memberships: [{ space_id: ids.personal, permission: 'write' }],
}

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: ids.host,
    spaceId: ids.personal,
    machineId: ids.machine,
    name: 'machine-one',
    addresses: [],
    logins: [
      {
        kind: PLATFORM_SLUG,
        user: 'shmuel',
        default: true,
        allowedMachineIds: 'all' as const,
        approval: 'none' as const,
      },
    ],
    sshPublicKey: 'ssh-ed25519 QUFBQQ== machine',
    hostKey: 'ssh-ed25519 QkJCQg== host',
    tunnelPublicKeys: [],
    wakeProvider: null,
    signer: '_23456789012345678901-',
    signedAt: 200,
    signature: Buffer.alloc(64).toString('base64url'),
    ...overrides,
  }
}

postgres('hosted SSH host row policy', () => {
  test('isolates users and spaces, prevents rollback and machine changes, and guards server names', async () => {
    const admin = new SQL(adminUrl!)
    try {
      await admin`INSERT INTO space (id,name,slug,created_at) VALUES
        (${ids.personal}::uuid,'SSH personal fixture','ssh-personal-fixture',now()),
        (${ids.otherUserSpace}::uuid,'SSH other user fixture','ssh-other-user-fixture',now()),
        (${ids.otherSpace}::uuid,'SSH other space fixture','ssh-other-space-fixture',now())`
      await admin`INSERT INTO "user" (id,email,name,personal_space_id,created_at) VALUES
        (${ids.user}::uuid,'ssh-host-user@example.test','SSH Host User',${ids.personal}::uuid,now()),
        (${ids.otherUser}::uuid,'ssh-host-other@example.test','SSH Host Other',${ids.otherUserSpace}::uuid,now())`
      await admin`INSERT INTO membership (id,space_id,user_id,role,permission,created_at) VALUES
        (${ids.membership}::uuid,${ids.personal}::uuid,${ids.user}::uuid,'member','write',now()),
        (${ids.otherMembership}::uuid,${ids.otherUserSpace}::uuid,${ids.otherUser}::uuid,'member','write',now())`
      await admin`INSERT INTO machine (id,user_id,name,short_name,registered_at,last_seen) VALUES
        (${ids.machine}::uuid,${ids.user}::uuid,'machine-one.example','machine-one',now(),now()),
        (${ids.secondMachine}::uuid,${ids.user}::uuid,'machine-two.example','machine-two',now(),now())`

      await admin`INSERT INTO ssh_host
        (id,space_id,name,machine_id,addresses,logins,ssh_public_key,host_key,tunnel_public_keys,
         wake_provider,signer,signed_at,signature) VALUES
        (${ids.outsideHost}::uuid,${ids.otherUserSpace}::uuid,'outside-user',NULL,'[]'::jsonb,
         '[]'::jsonb,'key','key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)}),
        (${ids.otherSpaceHost}::uuid,${ids.otherSpace}::uuid,'outside-space',NULL,'[]'::jsonb,
         '[]'::jsonb,'key','key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)}),
        (${ids.server}::uuid,${ids.personal}::uuid,'claimed-server',NULL,'[]'::jsonb,
         '[]'::jsonb,'key','key','[]'::jsonb,NULL,'signer',now(),${Buffer.alloc(64)})`

      expect((await listHostedSshHosts({ url: actorUrl!, identity, limit: 100 })).hosts).toEqual([
        expect.objectContaining({ id: ids.server }),
      ])
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity,
          entry: entry({ id: ids.outsideHost, spaceId: ids.otherUserSpace }),
        }),
      ).rejects.toThrow('personal space')
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity,
          entry: entry({ id: ids.otherSpaceHost, spaceId: ids.otherSpace }),
        }),
      ).rejects.toThrow('personal space')

      await writeHostedSshHost({ url: actorUrl!, identity, entry: entry() })
      await expect(
        writeHostedSshHost({ url: actorUrl!, identity, entry: entry({ signedAt: 199 }) }),
      ).rejects.toThrow('signed time must be later')
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity,
          entry: entry({ machineId: ids.secondMachine, name: 'machine-two', signedAt: 201 }),
        }),
      ).rejects.toThrow('machine identity cannot change')

      await admin`UPDATE machine SET short_name='claimed-server' WHERE id=${ids.machine}::uuid`
      await expect(
        writeHostedSshHost({
          url: actorUrl!,
          identity,
          entry: entry({ name: 'claimed-server', signedAt: 201 }),
        }),
      ).rejects.toThrow('collides with a server')
    } finally {
      await admin`DELETE FROM ssh_host WHERE space_id IN
        (${ids.personal}::uuid,${ids.otherUserSpace}::uuid,${ids.otherSpace}::uuid)`
      await admin`DELETE FROM machine_name_claim WHERE machine_id IN
        (${ids.machine}::uuid,${ids.secondMachine}::uuid)`
      await admin`DELETE FROM machine WHERE id IN (${ids.machine}::uuid,${ids.secondMachine}::uuid)`
      await admin`DELETE FROM membership WHERE id IN
        (${ids.membership}::uuid,${ids.otherMembership}::uuid)`
      await admin`DELETE FROM "user" WHERE id IN (${ids.user}::uuid,${ids.otherUser}::uuid)`
      await admin`DELETE FROM space WHERE id IN
        (${ids.personal}::uuid,${ids.otherUserSpace}::uuid,${ids.otherSpace}::uuid)`
      await admin.close()
    }
  })
})
