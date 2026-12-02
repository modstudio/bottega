// concern: record-machine-credentials
/** Owns machine credential names, minting, and direct SQL writes to their API-key rows. */

import type { MachineCredentialWire } from '../../../shared/record-machine-credential.ts'
import { recordPool } from './record-pool.ts'

const MACHINE_CREDENTIAL_PREFIX = 'machine:'

type StoredMachineCredential = Omit<MachineCredentialWire, 'createdAt' | 'lastRequest'> & {
  createdAt: Date
  lastRequest: Date | null
}

type MintedMachineCredential = Pick<MachineCredentialWire, 'id' | 'name' | 'start'> & {
  key: string
}

export function machineCredentialName(machineId: string): string {
  return `${MACHINE_CREDENTIAL_PREFIX}${machineId}`
}

export function machineIdFromCredentialName(name: string | null | undefined): string | null {
  if (!name?.startsWith(MACHINE_CREDENTIAL_PREFIX)) return null
  const machineId = name.slice(MACHINE_CREDENTIAL_PREFIX.length)
  return machineId.length > 0 ? machineId : null
}

export async function mintMachineCredential(
  authDatabaseUrl: string,
  activeSpaceId: string,
  machineId: string,
  headers: Headers,
  createApiKey: (input: {
    headers: Headers
    body: {
      name: string
      metadata: { machineId: string; spaceId: string }
      expiresIn: null
      remaining: null
    }
  }) => Promise<{ id: string; name: string | null; start: string | null; key: string }>,
): Promise<MintedMachineCredential> {
  const name = machineCredentialName(machineId)
  const created = await createApiKey({
    headers,
    body: {
      name,
      metadata: { machineId, spaceId: activeSpaceId },
      expiresIn: null,
      remaining: null,
    },
  })
  await recordPool(authDatabaseUrl)`
    DELETE FROM apikey
    WHERE name=${name}
      AND metadata::jsonb->>'spaceId'=${activeSpaceId}
      AND id<>${created.id}::uuid
  `
  return { id: created.id, name: created.name ?? name, start: created.start, key: created.key }
}

export async function listMachineCredentials(
  authDatabaseUrl: string,
  activeSpaceId: string | null,
): Promise<StoredMachineCredential[]> {
  if (!activeSpaceId) return []
  const rows = await recordPool(authDatabaseUrl)`
    SELECT id, name, start, created_at, last_request
    FROM apikey
    WHERE name LIKE ${`${MACHINE_CREDENTIAL_PREFIX}%`}
      AND metadata::jsonb->>'spaceId'=${activeSpaceId}
    ORDER BY created_at
  `
  return rows.flatMap((row: Record<string, unknown>) => {
    const name = String(row.name)
    const machineId = machineIdFromCredentialName(name)
    return machineId
      ? [
          {
            id: String(row.id),
            name,
            machineId,
            start: row.start == null ? null : String(row.start),
            createdAt: row.created_at as Date,
            lastRequest: (row.last_request as Date | null) ?? null,
          },
        ]
      : []
  })
}

export async function deleteMachineCredential(
  authDatabaseUrl: string,
  activeSpaceId: string | null,
  machineId: string,
): Promise<boolean> {
  if (!activeSpaceId) return false
  const deleted = await recordPool(authDatabaseUrl)`
    DELETE FROM apikey
    WHERE name=${machineCredentialName(machineId)}
      AND metadata::jsonb->>'spaceId'=${activeSpaceId}
    RETURNING id
  `
  return deleted.length > 0
}
