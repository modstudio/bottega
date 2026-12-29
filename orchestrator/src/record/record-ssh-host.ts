// concern: hosted SSH host service
/** Owns personal-space SSH host queries and writes. Routes only validate and present. */

import type { SQL } from 'bun'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { recordDate } from '../../../shared/record-timestamp.ts'
import {
  type SerializedSshHostEntry,
  serializeSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import type { RecordIdentity } from './record-auth.ts'
import { recordPool } from './record-pool.ts'
import { bindPrincipal } from './record-sync-principal.ts'

const requiredPersonalSpace = (identity: RecordIdentity): string => {
  if (!identity.personalSpaceId) throw new Error('record session has no personal space')
  return identity.personalSpaceId
}

function storedRow(row: Record<string, unknown>): SerializedSshHostEntry {
  return serializeSshHostEntry({
    id: String(row.id),
    spaceId: String(row.space_id),
    machineId: row.machine_id == null ? null : String(row.machine_id),
    name: row.resolved_name == null ? '' : String(row.resolved_name),
    addresses: row.addresses as SerializedSshHostEntry['addresses'],
    logins: row.logins as SerializedSshHostEntry['logins'],
    sshPublicKey: row.ssh_public_key == null ? null : String(row.ssh_public_key),
    hostKey: String(row.host_key),
    tunnelPublicKeys: row.tunnel_public_keys as string[],
    wakeProvider: row.wake_provider == null ? null : String(row.wake_provider),
    signer: String(row.signer),
    signedAt: recordDate(row.signed_at).getTime(),
    signature: new Uint8Array(row.signature as Uint8Array),
  })
}

async function boundPersonalTransaction<T>(
  url: string,
  identity: RecordIdentity,
  work: (tx: SQL, spaceId: string) => Promise<T>,
): Promise<T> {
  const spaceId = requiredPersonalSpace(identity)
  return recordPool(url).begin(async (tx) => {
    await bindPrincipal(tx, { userId: identity.user.id, spaceId })
    return work(tx, spaceId)
  })
}

export async function listHostedSshHosts(input: {
  url: string
  identity: RecordIdentity
  cursor?: string
  limit: number
}): Promise<{ hosts: SerializedSshHostEntry[]; nextCursor: string | null }> {
  return boundPersonalTransaction(input.url, input.identity, async (tx, spaceId) => {
    const rows = await tx`
      SELECT h.*,coalesce(h.name,m.short_name) AS resolved_name
      FROM ssh_host h LEFT JOIN machine m ON m.id=h.machine_id
      WHERE h.space_id=${spaceId}::uuid
        AND (${input.cursor ?? null}::uuid IS NULL OR h.id > ${input.cursor ?? null}::uuid)
      ORDER BY h.id LIMIT ${input.limit + 1}
    `
    const page = rows.slice(0, input.limit).map(storedRow)
    return { hosts: page, nextCursor: rows.length > input.limit ? page.at(-1)!.id : null }
  })
}

async function refuseNameCollision(
  tx: SQL,
  input: { id: string; spaceId: string; userId: string; machineId: string | null; name: string },
): Promise<void> {
  const live = await tx`
    SELECT id FROM machine
    WHERE user_id=${input.userId}::uuid AND retired_at IS NULL AND short_name=${input.name}
      AND (${input.machineId}::uuid IS NULL OR id<>${input.machineId}::uuid)
    LIMIT 1
  `
  if (live.length) throw new Error(`SSH host name ${input.name} collides with a live machine`)
  const server = await tx`
    SELECT id FROM ssh_host
    WHERE space_id=${input.spaceId}::uuid AND name=${input.name} AND id<>${input.id}::uuid
    LIMIT 1
  `
  if (server.length) throw new Error(`SSH host name ${input.name} collides with a server`)
}

export async function writeHostedSshHost(input: {
  url: string
  identity: RecordIdentity
  entry: SerializedSshHostEntry
}): Promise<void> {
  await boundPersonalTransaction(input.url, input.identity, async (tx, spaceId) => {
    if (input.entry.spaceId !== spaceId) throw new Error('SSH host must use the personal space')
    if (input.entry.machineId) {
      const owned = await tx`
        SELECT short_name, retired_at FROM machine
        WHERE id=${input.entry.machineId}::uuid AND user_id=${input.identity.user.id}::uuid FOR UPDATE
      `
      if (!owned.length) throw new Error('SSH host machine is not owned by the signed-in user')
      if (owned[0]!.retired_at != null) throw new Error('SSH host machine is retired')
      if (owned[0]!.short_name !== input.entry.name) {
        throw new Error('SSH host signed name does not match the machine short name')
      }
    }
    await refuseNameCollision(tx, {
      id: input.entry.id,
      spaceId,
      userId: input.identity.user.id,
      machineId: input.entry.machineId,
      name: input.entry.name,
    })
    const written = await tx`
      INSERT INTO ssh_host
        (id,space_id,name,machine_id,addresses,logins,ssh_public_key,host_key,tunnel_public_keys,
         wake_provider,signer,signed_at,signature)
      VALUES
        (${input.entry.id}::uuid,${spaceId}::uuid,${input.entry.machineId ? null : input.entry.name},
         ${input.entry.machineId}::uuid,${bindJsonb(tx, input.entry.addresses)},
         ${bindJsonb(tx, input.entry.logins)},${input.entry.sshPublicKey},${input.entry.hostKey},
         ${bindJsonb(tx, input.entry.tunnelPublicKeys)},${input.entry.wakeProvider},
         ${input.entry.signer},${new Date(input.entry.signedAt).toISOString()}::timestamptz,
         ${Buffer.from(input.entry.signature, 'base64url')})
      ON CONFLICT (id) DO UPDATE SET
        name=excluded.name,addresses=excluded.addresses,
        logins=excluded.logins,ssh_public_key=excluded.ssh_public_key,host_key=excluded.host_key,
        tunnel_public_keys=excluded.tunnel_public_keys,wake_provider=excluded.wake_provider,
        signer=excluded.signer,signed_at=excluded.signed_at,signature=excluded.signature
      WHERE ssh_host.space_id=excluded.space_id
        AND ssh_host.machine_id IS NOT DISTINCT FROM excluded.machine_id
        AND ssh_host.signed_at < excluded.signed_at
      RETURNING id
    `
    if (!written.length) {
      throw new Error(
        'SSH host update refused: signed time must be later and machine identity cannot change',
      )
    }
  })
}

export async function removeHostedSshHost(input: {
  url: string
  identity: RecordIdentity
  id: string
}): Promise<void> {
  await boundPersonalTransaction(input.url, input.identity, async (tx, spaceId) => {
    const removed = await tx`
      DELETE FROM ssh_host WHERE id=${input.id}::uuid AND space_id=${spaceId}::uuid RETURNING id
    `
    if (!removed.length) throw new Error(`SSH host ${input.id} was not found in the personal space`)
  })
}
