// concern: outbox-contention-repair
/** Repairs old contention payloads whose local run is intentionally excluded from sync. */
import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import { runReferenceBlockReason } from '../run/synthetic-lifecycle-job.ts'
import {
  rewriteDeliverableOutboxPayloadsOfKind,
  rewriteUnsentOutboxPayload,
} from './outbox-enqueue.ts'
import { retryRepairedOutboxRowInWriteTransaction } from './outbox-quarantine.ts'
import { QUARANTINED_UNRETIRED_OUTBOX_PREDICATE_SQL } from './outbox-read.ts'
import { CONTENDED_RUN_REFERENCE } from './record-evidence-references.ts'
import { recordSyncReferenceRefusal } from './record-sync-decision.ts'

const CONTENTION_KIND = 'contention'
export const QUARANTINED_CONTENTION_SQL = `SELECT id,kind,payload,quarantine_reason
  FROM outbox
  WHERE ${QUARANTINED_UNRETIRED_OUTBOX_PREDICATE_SQL} AND +kind='${CONTENTION_KIND}'
  ORDER BY id`

type QuarantinedContention = {
  id: number
  kind: string
  payload: string
  quarantine_reason: string | null
}

function contentionRunRepairReason(runId: string, job: string | null, refusal?: string) {
  if (
    refusal !== undefined &&
    refusal !== recordSyncReferenceRefusal({ kind: CONTENDED_RUN_REFERENCE, id: runId })
  )
    return null
  return runReferenceBlockReason(runId, job)
}

function parsePayload(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function repairContentionRunReferences(database: Database, at: string): number {
  const clearRun = (payload: Record<string, unknown>, refusal?: string): string | null => {
    const runId = payload.runId
    if (typeof runId !== 'string') return null
    const run = database
      .query<{ job: string }, [string]>('SELECT job FROM run WHERE record_id=?')
      .get(runId)
    const reason = contentionRunRepairReason(runId, run?.job ?? null, refusal)
    if (reason !== null) payload.runId = null
    return reason
  }
  return writeTransaction(() => {
    let repaired = rewriteDeliverableOutboxPayloadsOfKind(
      database,
      CONTENTION_KIND,
      (_kind, payload) => clearRun(payload) !== null,
    )
    const rows = database.query<QuarantinedContention, []>(QUARANTINED_CONTENTION_SQL).all()
    for (const row of rows) {
      const payload = parsePayload(row.payload)
      if (!payload || row.quarantine_reason === null) continue
      const reason = clearRun(payload, row.quarantine_reason)
      if (reason === null || !rewriteUnsentOutboxPayload(database, row, payload)) continue
      retryRepairedOutboxRowInWriteTransaction(database, row.id, reason, at)
      repaired++
    }
    return repaired
  }, database)
}
