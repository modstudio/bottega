// concern: outbox-contention-repair
/** Repairs old contention payloads whose local run is intentionally excluded from sync. */
import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import { rewritePendingOutboxPayloads, rewriteUnsentOutboxPayload } from './outbox-enqueue.ts'
import { retryRepairedOutboxRowInWriteTransaction } from './outbox-quarantine.ts'
import { QUARANTINED_UNRETIRED_OUTBOX_PREDICATE_SQL } from './outbox-read.ts'
import { CONTENDED_RUN_REFERENCE } from './record-evidence-references.ts'
import { recordSyncReferenceRefusal } from './record-sync-decision.ts'

export const QUARANTINED_CONTENTION_SQL = `SELECT id,payload,quarantine_reason
  FROM outbox INDEXED BY outbox_quarantined_live
  WHERE ${QUARANTINED_UNRETIRED_OUTBOX_PREDICATE_SQL} AND kind='contention'
  ORDER BY id`
export const CONTENTION_RUN_JOB_SQL = 'SELECT run.job FROM run WHERE run.record_id=?'

type QuarantinedContention = { id: number; payload: string; quarantine_reason: string | null }

function shouldClearContentionRun(runId: string, job: string | null, refusal?: string): boolean {
  return (
    isSyntheticLifecycleJob(job) &&
    (refusal === undefined ||
      refusal === recordSyncReferenceRefusal({ kind: CONTENDED_RUN_REFERENCE, id: runId }))
  )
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
  const job = database.query<{ job: string }, [string]>(CONTENTION_RUN_JOB_SQL)
  const clearRun = (payload: Record<string, unknown>, refusal?: string): boolean => {
    const runId = payload.runId
    if (
      typeof runId !== 'string' ||
      !shouldClearContentionRun(runId, job.get(runId)?.job ?? null, refusal)
    )
      return false
    payload.runId = null
    return true
  }
  return writeTransaction(() => {
    let repaired = rewritePendingOutboxPayloads(
      database,
      (_kind, payload) => clearRun(payload),
      undefined,
      'contention',
    )
    const rows = database.query<QuarantinedContention, []>(QUARANTINED_CONTENTION_SQL).all()
    for (const row of rows) {
      const payload = parsePayload(row.payload)
      if (!payload || row.quarantine_reason === null || !clearRun(payload, row.quarantine_reason))
        continue
      if (!rewriteUnsentOutboxPayload(database, { ...row, kind: 'contention' }, payload)) continue
      retryRepairedOutboxRowInWriteTransaction(
        database,
        row.id,
        'the contended run is never sent to the hosted record',
        at,
      )
      repaired++
    }
    return repaired
  }, database)
}
