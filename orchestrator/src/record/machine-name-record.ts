// concern: machine-name-record
/** Atomically claims and updates hosted machine names. Must not know CLI presentation. */

import type { SQL } from 'bun'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { recordSpaceAccessDecision } from '../../../shared/record-space-request.ts'
import { decideMachineNameClaim, displayNameRefusal, shortNameRefusal } from './machine-name.ts'
import {
  decideMachineNameResolution,
  type HostedNameMatch,
  MACHINE_NAME_CLAIM_LIMIT,
  type MachineNameResolution,
  type MachineRetirementMatch,
} from './machine-name-resolution.ts'
import type { RecordIdentity } from './record-auth.ts'
import { recordPool } from './record-pool.ts'
import type { RecordPrincipal } from './record-sync-contract.ts'
import {
  MachineNameRefusal,
  RecordSyncRequestRefusal,
  recordSyncMachineOwnershipDecision,
} from './record-sync-decision.ts'
import { bindPrincipal } from './record-sync-principal.ts'

function writableSpaces(identity: RecordIdentity): string[] {
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  return memberships
    .filter(
      (membership) => recordSpaceAccessDecision('write', membership.spaceId, memberships).allowed,
    )
    .map((membership) => membership.spaceId)
}

async function claimInSpace(
  tx: SQL,
  input: { userId: string; spaceId: string; machineId: string; shortName: string; now: string },
): Promise<void> {
  await bindPrincipal(tx, { userId: input.userId, spaceId: input.spaceId })
  const rows = await tx`
    SELECT c.machine_id,c.short_name,coalesce(m.display_name,m.name) AS display_name,m.retired_at
    FROM machine_name_claim c
    JOIN machine m ON m.id=c.machine_id WHERE c.space_id=${input.spaceId}::uuid
  `
  const decision = decideMachineNameClaim(
    rows.map((row: Record<string, unknown>) => ({
      machineId: String(row.machine_id),
      shortName: String(row.short_name),
      displayName: String(row.display_name),
      retired: row.retired_at != null,
    })),
    input.machineId,
    input.shortName,
  )
  if (decision.status === 'refused') throw new MachineNameRefusal(decision.reason)
  if (decision.status === 'claim') {
    const inserted = await tx`
      INSERT INTO machine_name_claim (id,space_id,short_name,machine_id,claimed_at)
      VALUES (${Bun.randomUUIDv7()}::uuid,${input.spaceId}::uuid,${input.shortName},${input.machineId}::uuid,${input.now}::timestamptz)
      ON CONFLICT (space_id,short_name) DO NOTHING RETURNING machine_id
    `
    if (inserted.length === 0) {
      const holder = await tx`
        SELECT c.machine_id,c.short_name,coalesce(m.display_name,m.name) AS display_name,m.retired_at
        FROM machine_name_claim c
        JOIN machine m ON m.id=c.machine_id
        WHERE c.space_id=${input.spaceId}::uuid AND c.short_name=${input.shortName}
      `
      const raced = decideMachineNameClaim(
        holder.map((row: Record<string, unknown>) => ({
          machineId: String(row.machine_id),
          shortName: String(row.short_name),
          displayName: String(row.display_name),
          retired: row.retired_at != null,
        })),
        input.machineId,
        input.shortName,
      )
      if (raced.status === 'refused') throw new MachineNameRefusal(raced.reason)
    }
  }
}

export async function upsertHostedMachine(
  postgres: SQL,
  seenAt: string,
  identity: { id: string; shortName?: string; displayName?: string; name?: string },
  principal: RecordPrincipal,
  claimSpaceIds: readonly string[],
): Promise<void> {
  const shortName = identity.shortName ?? identity.name
  const displayName = identity.displayName ?? identity.name
  if (!shortName || !displayName) throw new Error('machine sync requires short and display names')
  const initialName = identity.name ?? displayName
  await postgres.begin(async (tx) => {
    await bindPrincipal(tx, principal)
    const owned = await tx`
      INSERT INTO machine (id,user_id,name,registered_at,last_seen)
      VALUES (${identity.id}::uuid,${principal.userId}::uuid,${initialName},${seenAt}::timestamptz,
        ${seenAt}::timestamptz)
      ON CONFLICT (id) DO UPDATE SET last_seen=excluded.last_seen
      WHERE machine.user_id=excluded.user_id RETURNING user_id
    `
    if (owned.length === 0) {
      const owners = await tx`SELECT user_id FROM machine WHERE id=${identity.id}::uuid`
      const decision = recordSyncMachineOwnershipDecision(
        identity.id,
        owners[0]?.user_id == null ? null : String(owners[0].user_id),
        principal.userId,
      )
      if (decision.status === 'refused') throw new RecordSyncRequestRefusal(decision.reason)
      throw new Error(`machine ownership changed while registering ${identity.id}`)
    }
  })
  const spaces = [...new Set(claimSpaceIds)]
  if (spaces.length === 0) return
  // A held name in any destination space leaves every claim and the canonical names unset.
  await postgres.begin(async (tx) => {
    for (const spaceId of spaces) {
      await claimInSpace(tx, {
        userId: principal.userId,
        spaceId,
        machineId: identity.id,
        shortName,
        now: seenAt,
      })
    }
    await tx`
      UPDATE machine SET name=${displayName},short_name=${shortName},display_name=${displayName}
      WHERE id=${identity.id}::uuid AND user_id=${principal.userId}::uuid
    `
  })
}

export async function syncHostedMachine(
  postgres: SQL,
  seenAt: string,
  identity: { id: string; shortName?: string; displayName?: string; name?: string },
  principal: RecordPrincipal,
  claimSpaceIds: readonly string[],
): Promise<string | undefined> {
  try {
    await upsertHostedMachine(postgres, seenAt, identity, principal, claimSpaceIds)
  } catch (error) {
    if (error instanceof MachineNameRefusal) return error.message
    throw error
  }
}

export async function renameHostedMachine(input: {
  url: string
  identity: RecordIdentity
  machineId: string
  shortName?: string
  displayName?: string
  now?: string
}): Promise<void> {
  if (!input.shortName && !input.displayName)
    throw new Error('rename requires --short-name or --display-name')
  if (input.shortName) {
    const refusal = shortNameRefusal(input.shortName)
    if (refusal) throw new Error(refusal)
  }
  if (input.displayName) {
    const refusal = displayNameRefusal(input.displayName)
    if (refusal) throw new Error(refusal)
  }
  await recordPool(input.url).begin(async (tx) => {
    const owned =
      await tx`SELECT short_name,display_name FROM machine WHERE id=${input.machineId}::uuid AND user_id=${input.identity.user.id}::uuid FOR UPDATE`
    if (!owned.length)
      throw new Error(`machine ${input.machineId} is not registered to the signed-in user`)
    if (!input.shortName && owned[0]!.short_name == null)
      throw new Error(`machine ${input.machineId} has no hosted short name; pass --short-name`)
    if (!input.displayName && owned[0]!.display_name == null)
      throw new Error(`machine ${input.machineId} has no hosted display name; pass --display-name`)
    const shortName = input.shortName ?? String(owned[0]!.short_name)
    const displayName = input.displayName ?? String(owned[0]!.display_name)
    if (input.shortName) {
      for (const spaceId of writableSpaces(input.identity)) {
        await claimInSpace(tx, {
          userId: input.identity.user.id,
          spaceId,
          machineId: input.machineId,
          shortName,
          now: input.now ?? new Date().toISOString(),
        })
      }
    }
    await tx`UPDATE machine SET short_name=${shortName},display_name=${displayName},name=${displayName} WHERE id=${input.machineId}::uuid AND user_id=${input.identity.user.id}::uuid`
  })
}

/** Reads the non-retired machine names owned by the signed-in user. */
export async function listHostedMachineNames(input: {
  url: string
  identity: RecordIdentity
  cursor?: string
  limit: number
}): Promise<{ names: string[]; nextCursor: string | null }> {
  const pageSize = input.limit
  const rows = await recordPool(input.url)`
    SELECT short_name FROM machine
    WHERE user_id=${input.identity.user.id}::uuid
      AND retired_at IS NULL AND short_name IS NOT NULL
      AND (${input.cursor ?? null}::text IS NULL OR short_name > ${input.cursor ?? null})
    ORDER BY short_name
    LIMIT ${pageSize + 1}
  `
  const names = rows
    .slice(0, pageSize)
    .map((row: Record<string, unknown>) => String(row.short_name))
  return { names, nextCursor: rows.length > pageSize ? names.at(-1)! : null }
}

export async function retireHostedMachine(
  input: {
    url: string
    identity: RecordIdentity
    now?: string
  } & ({ shortName: string } | { machineId: string }),
  postgres = recordPool(input.url),
): Promise<string> {
  return postgres.begin(async (tx) => {
    if ('machineId' in input) {
      const rows =
        await tx`UPDATE machine SET retired_at=COALESCE(retired_at, ${input.now ?? new Date().toISOString()}::timestamptz) WHERE id=${input.machineId}::uuid AND user_id=${input.identity.user.id}::uuid RETURNING id`
      if (!rows.length) throw new Error(`unknown machine ${input.machineId}`)
      return input.machineId
    }
    const ids = new Set<string>()
    for (const spaceId of writableSpaces(input.identity)) {
      await bindPrincipal(tx, { userId: input.identity.user.id, spaceId })
      const rows = await tx`
          SELECT m.id FROM machine m JOIN machine_name_claim c ON c.machine_id=m.id
          WHERE m.user_id=${input.identity.user.id}::uuid AND c.short_name=${input.shortName}
            AND c.space_id=${spaceId}::uuid
        `
      for (const row of rows) ids.add(String(row.id))
    }
    if (ids.size !== 1)
      throw new Error(`no unique joined machine has short name ${input.shortName}`)
    const id = [...ids][0]!
    await tx`UPDATE machine SET retired_at=COALESCE(retired_at, ${input.now ?? new Date().toISOString()}::timestamptz) WHERE id=${id}::uuid AND user_id=${input.identity.user.id}::uuid`
    return id
  })
}

async function readMachineClaims(
  tx: SQL,
  userId: string,
  spaceIds: readonly string[],
  machineId: string,
): Promise<string[]> {
  const names = new Set<string>()
  for (const spaceId of spaceIds) {
    await bindPrincipal(tx, { userId, spaceId })
    const rows: { short_name: string }[] = await tx`
      SELECT short_name FROM machine_name_claim
      WHERE space_id=${spaceId}::uuid AND machine_id=${machineId}::uuid
      ORDER BY claimed_at DESC, short_name
      LIMIT ${MACHINE_NAME_CLAIM_LIMIT}
    `
    for (const row of rows) {
      names.add(row.short_name)
      if (names.size === MACHINE_NAME_CLAIM_LIMIT) return [...names]
    }
  }
  return [...names]
}

export async function resolveHostedMachineName(
  input: { url: string; identity: RecordIdentity; shortName: string },
  postgres = recordPool(input.url),
): Promise<MachineNameResolution> {
  const userId = input.identity.user.id
  const spaceIds = [...new Set(writableSpaces(input.identity))]
  return postgres.begin(async (tx) => {
    const matches = new Map<string, HostedNameMatch>()
    for (const spaceId of spaceIds) {
      await bindPrincipal(tx, { userId, spaceId })
      const rows: HostedNameMatch[] = await tx`
        SELECT m.id,m.short_name,m.retired_at FROM machine m
        JOIN machine_name_claim c ON c.machine_id=m.id
        WHERE m.user_id=${userId}::uuid AND c.space_id=${spaceId}::uuid
          AND c.short_name=${input.shortName}
        LIMIT 1
      `
      const match = rows[0]
      if (match) matches.set(match.id, match)
    }
    const result = decideMachineNameResolution(input.shortName, [...matches.values()])
    if (result.status !== 'found') return result
    return {
      ...result,
      claimedNames: await readMachineClaims(tx, userId, spaceIds, result.machineId),
    }
  })
}

export async function lookupHostedMachineRetirement(
  input: {
    url: string
    identity: RecordIdentity
    target: string
  },
  postgres = recordPool(input.url),
): Promise<MachineRetirementMatch[]> {
  const userId = input.identity.user.id
  const id = hasRecordIdShape(input.target) ? input.target : null
  const direct: HostedNameMatch[] = await postgres`
    SELECT id,short_name,retired_at FROM machine
    WHERE user_id=${userId}::uuid AND (
      (${id}::uuid IS NOT NULL AND id=${id}::uuid) OR
      (${id}::uuid IS NULL AND short_name=${input.target})
    )
    ORDER BY id LIMIT ${MACHINE_NAME_CLAIM_LIMIT + 1}
  `
  const matches = new Map(direct.map((match) => [match.id, match]))
  if (!id)
    await postgres.begin(async (tx) => {
      for (const spaceId of new Set(writableSpaces(input.identity))) {
        if (matches.size > MACHINE_NAME_CLAIM_LIMIT) break
        await bindPrincipal(tx, { userId, spaceId })
        const rows: HostedNameMatch[] = await tx`
        SELECT m.id,m.short_name,m.retired_at FROM machine m
        JOIN machine_name_claim c ON c.machine_id=m.id
        WHERE m.user_id=${userId}::uuid AND c.space_id=${spaceId}::uuid
          AND c.short_name=${input.target}
        LIMIT 1
      `
        const match = rows[0]
        if (match) matches.set(match.id, match)
      }
    })
  if (matches.size > MACHINE_NAME_CLAIM_LIMIT)
    throw new Error('too many machine name matches. Retry machine retire with a machine UUID')
  return [...matches.values()].map((row) => ({
    id: row.id,
    shortName: row.short_name,
    retired: row.retired_at != null,
  }))
}
