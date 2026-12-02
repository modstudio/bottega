// concern: outbox-leftover
/** Identifies, quarantines, lists, and explains revisionless hosted outbox leftovers. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { HostedWriteMode } from './hosted-write-mode.ts'
import { loadOutboxChange } from './outbox-row.ts'
import { type OutboxProcessKind, recordOutboxTrace } from './outbox-trace.ts'
import { GUARDED_REVISION_FIELDS } from './push-contract.ts'

export type OutboxEntry = {
  id: string
  table_name: string
  row_id: string
  operation: 'upsert' | 'delete'
  queued_at: string
  generation: number
  attempts: number
  last_error: string | null
  quarantined_at: string | null
  quarantine_reason: string | null
  routing_space_id: string | null
  routing_project: string | null
  routing_project_record_id: string | null
  fields: string | null
  kept_values: string | null
}

export function isRevisionlessLeftover(table: string, mode: HostedWriteMode): boolean {
  return mode === 'hosted-configured' && table in GUARDED_REVISION_FIELDS
}

export function listHostedOutboxRows(
  database: Database,
  limit: number,
  after: string | null,
): OutboxEntry[] {
  return database
    .query<OutboxEntry, [string, number]>(
      `SELECT * FROM hosted_outbox WHERE id > ? ORDER BY id LIMIT ?`,
    )
    .all(after ?? '', limit)
}

export function quarantineRevisionlessLeftovers(
  database: Database,
  entries: OutboxEntry[],
  mode: HostedWriteMode,
  at: string,
  processKind: OutboxProcessKind,
): { entries: OutboxEntry[]; quarantined: number } {
  const revisionless = entries.filter((entry) => isRevisionlessLeftover(entry.table_name, mode))
  if (!revisionless.length) return { entries, quarantined: 0 }
  let quarantined = 0
  const reason = 'revisionless leftover: redo the edit against current state'
  for (const entry of revisionless) {
    const changed = database
      .query(
        `UPDATE hosted_outbox SET last_error=?,quarantined_at=?,quarantine_reason=?
         WHERE id=? AND generation=? AND quarantined_at IS NULL`,
      )
      .run(reason, at, reason, entry.id, entry.generation).changes
    if (changed === 0) continue
    quarantined++
    recordOutboxTrace(database, {
      table_name: entry.table_name,
      row_id: entry.row_id,
      operation: entry.operation,
      destination_space_id: entry.routing_space_id,
      outcome: 'rejected',
      reason,
      generation: entry.generation,
      process_kind: processKind,
      created_at: at,
    })
  }
  const revisionlessIds = new Set(revisionless.map((entry) => entry.id))
  return {
    entries: entries.filter((entry) => !revisionlessIds.has(entry.id)),
    quarantined,
  }
}

export function revisionlessLeftoverRemedy(database: Database, entry: OutboxEntry): string | null {
  if (!entry.quarantine_reason?.startsWith('revisionless leftover')) return null
  const loaded = loadOutboxChange(database, entry)
  const row =
    loaded?.change.op === 'upsert'
      ? (loaded.change.row as unknown as Record<string, unknown>)
      : null
  const show =
    entry.table_name === 'hub_note'
      ? `${PLATFORM_SLUG} note list --project ${String(row?.project ?? row?.project_name ?? entry.routing_project)}`
      : `${PLATFORM_SLUG} task show ${String(row?.key ?? row?.task_key ?? entry.row_id)}`
  return `${show}; redo the edit, then ${PLATFORM_SLUG} record outbox discard hub:${entry.id}`
}
