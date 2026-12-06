// concern: record-snapshots
/** Owns tenant-bound latest orchestrator snapshots. Must not know HTTP or local commands. */

import type { SQL } from 'bun'
import type { MachineRef } from '../../../shared/machine-label.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { bindTenant, type TenantPrincipal } from '../../../shared/record/tenant.ts'
import { RECORD_SNAPSHOTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { recordDate } from '../../../shared/record-timestamp.ts'
import type { SnapshotListCursor } from './record-cursor.ts'
import { recordMachine } from './record-machine.ts'
import { recordPool } from './record-pool.ts'

export { RECORD_SNAPSHOTS_PAGE_LIMIT }

export const SNAPSHOT_KINDS = ['state', 'blockers', 'health', 'jobs', 'agents'] as const
export type SnapshotKind = (typeof SNAPSHOT_KINDS)[number]
type Tenant = { url: string } & TenantPrincipal

export type RecordSnapshot = {
  id: string
  kind: SnapshotKind
  machineId: string
  machine: MachineRef
  payload: unknown
  takenAt: string
}

async function tenant<T>(input: Tenant, work: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return work(tx)
  })
}

export async function upsertRecordSnapshot(
  input: Tenant & { kind: SnapshotKind; machineId: string; payload: unknown },
): Promise<{ takenAt: string }> {
  return tenant(input, async (tx) => {
    const takenAt = new Date().toISOString()
    const rows = await tx`
      INSERT INTO orch_snapshot (id, space_id, kind, machine_id, payload, taken_at)
      VALUES (
        ${newRecordId()}::uuid, ${input.spaceId}::uuid, ${input.kind},
        ${input.machineId}::uuid, ${bindJsonb(tx, input.payload)},
        ${takenAt}::timestamptz
      )
      ON CONFLICT (space_id, kind, machine_id) DO UPDATE SET
        payload=excluded.payload, taken_at=excluded.taken_at
      RETURNING taken_at
    `
    return { takenAt: recordDate(rows[0]!.taken_at).toISOString() }
  })
}

export async function listRecordSnapshots(
  input: Tenant & { limit: number; after: SnapshotListCursor | null },
): Promise<RecordSnapshot[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT s.id, s.kind, s.machine_id, m.short_name AS machine_short_name,
        m.display_name AS machine_display_name, s.payload, s.taken_at
      FROM orch_snapshot s LEFT JOIN machine m ON m.id=s.machine_id
      WHERE s.space_id=${input.spaceId}::uuid
        AND (${input.after?.kind ?? null}::text IS NULL OR (s.kind, s.machine_id) >
          (${input.after?.kind ?? ''}::text, ${input.after?.machineId ?? '00000000-0000-0000-0000-000000000000'}::uuid))
      ORDER BY s.kind, s.machine_id
      LIMIT ${input.limit + 1}
    `
    return rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      kind: String(row.kind) as SnapshotKind,
      machineId: String(row.machine_id),
      machine: recordMachine(row),
      payload: row.payload,
      takenAt: recordDate(row.taken_at).toISOString(),
    }))
  })
}
