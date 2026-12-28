// concern: outbox-dependency
/** Resolves local outbox parent state without knowing how hosted rows are sent. */

import type { Database } from 'bun:sqlite'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { runReferenceBlockReason } from '../run/synthetic-lifecycle-job.ts'
import { isReleasedOutboxPayload } from './outbox-prune-payload.ts'
import { PENDING_OUTBOX_PREDICATE_SQL } from './outbox-read.ts'
import { evidenceReferences } from './record-evidence-references.ts'
import type {
  BlockedOutboxRow,
  OutboxRow,
  ParentDeferredOutboxRow,
  Payload,
  QuarantinedParentHold,
} from './record-sync-types.ts'

type ParentRef = { kind: string; recordId: string; blockedReason?: string }

type ParentState = {
  id: number
  synced_at: string | null
  quarantined_at: string | null
  retired_at: string | null
}

type DeferredParent =
  | { kind: 'run'; recordId: string; status: string }
  | { kind: string; recordId: string; outboxId: number }

export type QuarantinedParentHoldAccumulator = Map<
  number,
  QuarantinedParentHold & { rowIds: Set<number> }
>

type PendingOutboxRowWithPayload = { row: OutboxRow; payload: Payload }

export const PENDING_OUTBOX_ROWS_WITH_PAYLOAD_SQL = `SELECT id,kind,row_id,payload FROM outbox
  WHERE ${PENDING_OUTBOX_PREDICATE_SQL} ORDER BY id`

function pendingOutboxRowsWithPayload(database: Database): PendingOutboxRowWithPayload[] {
  const rows = database.query<OutboxRow, []>(PENDING_OUTBOX_ROWS_WITH_PAYLOAD_SQL).all()
  const parsedRows: PendingOutboxRowWithPayload[] = []
  for (const row of rows) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.payload)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    parsedRows.push({ row, payload: parsed as Payload })
  }
  return parsedRows
}

function parentRowDisposition(
  rows: ParentState[],
): 'missing' | 'ready' | 'pending' | 'quarantined' | 'blocked' {
  const latest = rows[0]
  if (!latest) return 'missing'
  if (rows.some((row) => row.synced_at !== null)) return 'ready'
  if (latest.retired_at !== null) return 'blocked'
  return latest.quarantined_at === null ? 'pending' : 'quarantined'
}

function localParentDependency(database: Database, parent: ParentRef, planned: boolean) {
  const run =
    parent.kind === 'run'
      ? database
          .query<{ status: string; job: string }, [string]>(
            'SELECT status,job FROM run WHERE record_id=?',
          )
          .get(parent.recordId)
      : null
  const reason = runReferenceBlockReason(parent.recordId, run?.job ?? null)
  if (reason !== null) {
    return {
      disposition: 'blocked' as const,
      parentRecordId: parent.recordId,
      cause: 'run-never-sent' as const,
      reason,
    }
  }
  if (planned) return { disposition: 'ready' as const }
  const rows = database
    .query<ParentState, [string, string]>(
      `SELECT id,synced_at,quarantined_at,retired_at FROM outbox
       WHERE kind=? AND row_id=? ORDER BY id DESC`,
    )
    .all(parent.kind, parent.recordId)
  const disposition = parentRowDisposition(rows)
  if (disposition === 'missing') {
    const status = run && !TERMINAL_RUN_STATUS_SET.has(run.status) ? run.status : null
    return status
      ? {
          disposition: 'deferred' as const,
          deferredParent: { kind: 'run' as const, recordId: parent.recordId, status },
        }
      : { disposition: 'ready' as const }
  }
  if (disposition === 'ready') return { disposition }
  if (disposition === 'blocked') return { disposition, parentRecordId: parent.recordId }
  return {
    disposition: 'deferred' as const,
    ...(disposition === 'quarantined'
      ? {
          quarantinedParent: {
            id: rows[0]!.id,
            kind: parent.kind,
            quarantinedAt: rows[0]!.quarantined_at!,
          },
        }
      : {}),
    ...(disposition === 'pending'
      ? {
          deferredParent: {
            kind: parent.kind,
            recordId: parent.recordId,
            outboxId: rows[0]!.id,
          },
        }
      : {}),
  }
}

export const outboxParentIdentityKey = (kind: string, recordId: string): string =>
  `${kind}:${recordId}`

const nullableString = (value: unknown): string | null => (value == null ? null : String(value))

function reviewRunIds(database: Database, reviewRecordId: string): string[] {
  const tables = database
    .query<{ count: number }, []>(
      "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name='review_lens'",
    )
    .get()!.count
  if (!tables) return []
  return database
    .query<{ record_id: string }, [string]>(
      `SELECT DISTINCT run.record_id FROM review
       JOIN review_lens ON review_lens.review_record_id=review.record_id
       JOIN run ON run.record_id=review_lens.run_record_id
       WHERE review.record_id=? AND run.record_id IS NOT NULL`,
    )
    .all(reviewRecordId)
    .map((row) => row.record_id)
}

function lensRun(
  database: Database,
  lensRecordId: string,
): {
  runId: string | null
  unreadable: boolean
} {
  const normalized = database
    .query<{ record_id: string }, [string]>(
      `SELECT run.record_id FROM review_lens
       JOIN run ON run.record_id=review_lens.run_record_id
       WHERE review_lens.record_id=? AND run.record_id IS NOT NULL`,
    )
    .get(lensRecordId)
  if (normalized) return { runId: normalized.record_id, unreadable: false }
  const row = database
    .query<{ payload: string }, [string]>(
      `SELECT payload FROM outbox WHERE kind='review_lens' AND row_id=? ORDER BY id DESC LIMIT 1`,
    )
    .get(lensRecordId)
  if (!row) return { runId: null, unreadable: false }
  if (isReleasedOutboxPayload(row.payload)) return { runId: null, unreadable: false }
  try {
    const payload = JSON.parse(row.payload) as unknown
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { runId: null, unreadable: true }
    }
    return { runId: nullableString((payload as Payload).runId), unreadable: false }
  } catch {
    return { runId: null, unreadable: true }
  }
}

function outboxParentRecordIds(row: OutboxRow, payload: Payload, database: Database): ParentRef[] {
  const hostedParents: ParentRef[] = evidenceReferences(row.kind, payload).map((reference) => ({
    kind: reference.table,
    recordId: reference.id,
  }))
  switch (row.kind) {
    case 'review':
      return [
        ...hostedParents,
        ...reviewRunIds(database, row.row_id).map((recordId) => ({ kind: 'run', recordId })),
      ]
    case 'review_finding': {
      const lensId = nullableString(payload.reviewLensId)
      const lens = lensId ? lensRun(database, lensId) : { runId: null, unreadable: false }
      return [
        ...hostedParents.map((parent) =>
          parent.kind === 'review_lens' && lens.unreadable
            ? {
                ...parent,
                blockedReason: `review_lens parent ${parent.recordId} has an unreadable stored payload and no local normalized run`,
              }
            : parent,
        ),
        { kind: 'run', recordId: lens.runId },
      ].filter((value): value is ParentRef => value.recordId !== null)
    }
    default:
      return hostedParents
  }
}

export function blockedByRetiredParentRows(database: Database): BlockedOutboxRow[] {
  const blocked: BlockedOutboxRow[] = []
  for (const { row, payload } of pendingOutboxRowsWithPayload(database)) {
    const blockedRow = blockedByRetiredParent(row, payload, database)
    if (blockedRow) blocked.push(blockedRow)
  }
  return blocked
}

function outboxDependencyState(
  database: Database,
  parents: readonly ParentRef[],
  plannedParents?: ReadonlyMap<string, readonly number[]>,
): {
  disposition: 'ready' | 'deferred' | 'blocked'
  parentRecordId?: string
  reason?: string
  cause?: BlockedOutboxRow['cause']
  quarantinedParents?: { id: number; kind: string; quarantinedAt: string }[]
  deferredParent?: DeferredParent
} {
  const unique = new Map(
    parents.map((parent) => [outboxParentIdentityKey(parent.kind, parent.recordId), parent]),
  )
  let deferred = false
  let deferredParent: DeferredParent | undefined
  const quarantinedParents: { id: number; kind: string; quarantinedAt: string }[] = []
  for (const parent of unique.values()) {
    const planned =
      plannedParents?.has(outboxParentIdentityKey(parent.kind, parent.recordId)) ?? false
    const dependency = localParentDependency(database, parent, planned)
    if (dependency.disposition === 'ready') continue
    if (dependency.disposition === 'blocked') {
      return { ...dependency, reason: dependency.reason ?? parent.blockedReason }
    }
    deferred = true
    if ('quarantinedParent' in dependency && dependency.quarantinedParent)
      quarantinedParents.push(dependency.quarantinedParent)
    deferredParent ??= dependency.deferredParent
  }
  return {
    disposition: deferred ? 'deferred' : 'ready',
    ...(quarantinedParents.length ? { quarantinedParents } : {}),
    ...(!quarantinedParents.length && deferredParent ? { deferredParent } : {}),
  }
}

function outboxDependency(
  row: OutboxRow,
  payload: Payload,
  database: Database,
  plannedParents?: ReadonlyMap<string, readonly number[]>,
) {
  return outboxDependencyState(
    database,
    outboxParentRecordIds(row, payload, database),
    plannedParents,
  )
}

function blockedByRetiredParent(
  row: OutboxRow,
  payload: Payload,
  database: Database,
): BlockedOutboxRow | null {
  const dependency = outboxDependency(row, payload, database)
  if (dependency.disposition !== 'blocked') return null
  return {
    id: row.id,
    kind: row.kind,
    parentRecordId: dependency.parentRecordId!,
    ...(dependency.reason ? { reason: dependency.reason } : {}),
    ...(dependency.cause ? { cause: dependency.cause } : {}),
  }
}

export function outboxRowBlockedByRetiredParent(
  database: Database,
  rowId: number,
): BlockedOutboxRow | null {
  const row = database
    .query<OutboxRow, [number]>(
      `SELECT id,kind,row_id,payload FROM outbox WHERE id=?
       AND ${PENDING_OUTBOX_PREDICATE_SQL}`,
    )
    .get(rowId)
  if (!row) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(row.payload)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return blockedByRetiredParent(row, parsed as Payload, database)
}

export function deferOutboxRow(
  database: Database,
  row: OutboxRow,
  payload: Payload,
  blocked: BlockedOutboxRow[],
  plannedParents?: ReadonlyMap<string, readonly number[]>,
): boolean {
  const dependency = outboxDependency(row, payload, database, plannedParents)
  if (dependency.disposition === 'ready') return false
  if (dependency.disposition === 'blocked') {
    blocked.push({
      id: row.id,
      kind: row.kind,
      parentRecordId: dependency.parentRecordId!,
      ...(dependency.reason ? { reason: dependency.reason } : {}),
      ...(dependency.cause ? { cause: dependency.cause } : {}),
    })
  }
  return true
}

export function outboxRowWaitsForParent(
  database: Database,
  row: OutboxRow,
  payload: Payload,
  plannedParents?: ReadonlyMap<string, readonly number[]>,
):
  | { disposition: 'ready' }
  | { disposition: 'deferred-unreported' }
  | { disposition: 'deferred'; parentDeferred: ParentDeferredOutboxRow } {
  const dependency = outboxDependency(row, payload, database, plannedParents)
  if (dependency.disposition !== 'deferred') return { disposition: 'ready' }
  const parent = dependency.deferredParent
  if (!parent) return { disposition: 'deferred-unreported' }
  const reason =
    'status' in parent
      ? `waits for run ${parent.recordId}, which is still ${parent.status}; it syncs after that run finishes`
      : `waits for ${parent.kind} ${parent.recordId}, whose outbox row orch:${parent.outboxId} has not synced`
  return {
    disposition: 'deferred',
    parentDeferred: {
      id: row.id,
      kind: row.kind,
      cause: 'status' in parent ? 'live-run' : 'unsynced-parent',
      reason,
    },
  }
}

export function refreshParentDeferredOutboxRows(database: Database): ParentDeferredOutboxRow[] {
  const deferred: ParentDeferredOutboxRow[] = []
  for (const { row, payload } of pendingOutboxRowsWithPayload(database)) {
    const wait = outboxRowWaitsForParent(database, row, payload)
    if (wait.disposition === 'deferred') deferred.push(wait.parentDeferred)
  }
  return deferred
}

export function recordQuarantinedParentsHoldingRow(
  database: Database,
  row: OutboxRow,
  payload: Payload,
  holds: QuarantinedParentHoldAccumulator,
  plannedParents?: ReadonlyMap<string, readonly number[]>,
): void {
  const dependency = outboxDependency(row, payload, database, plannedParents)
  for (const parent of dependency.quarantinedParents ?? []) {
    const hold = holds.get(parent.id) ?? { ...parent, rows: 0, rowIds: new Set<number>() }
    hold.rowIds.add(row.id)
    hold.rows = hold.rowIds.size
    holds.set(parent.id, hold)
  }
}

export function quarantinedParentHoldResult(holds: QuarantinedParentHoldAccumulator): {
  quarantinedParentHolds?: QuarantinedParentHold[]
} {
  if (!holds.size) return {}
  return {
    quarantinedParentHolds: [...holds.values()].map(({ rowIds: _, ...hold }) => hold),
  }
}

export function quarantinedParentHolds(database: Database): QuarantinedParentHold[] {
  const holds: QuarantinedParentHoldAccumulator = new Map()
  for (const { row, payload } of pendingOutboxRowsWithPayload(database)) {
    recordQuarantinedParentsHoldingRow(database, row, payload, holds)
  }
  return quarantinedParentHoldResult(holds).quarantinedParentHolds ?? []
}

export function outboxRowPlannedParentKeys(
  database: Database,
  row: OutboxRow,
  payload: Payload,
  plannedParents: ReadonlyMap<string, readonly number[]>,
): string[] {
  const parents = new Map(
    outboxParentRecordIds(row, payload, database).map((parent) => [
      outboxParentIdentityKey(parent.kind, parent.recordId),
      parent,
    ]),
  )
  return [...parents].flatMap(([key, parent]) =>
    plannedParents.has(key) && outboxDependencyState(database, [parent]).disposition === 'deferred'
      ? [key]
      : [],
  )
}

export function outboxRowIsEligible(database: Database, row: OutboxRow): boolean {
  return Boolean(
    database
      .query<{ id: number }, [number, string]>(
        `SELECT id FROM outbox WHERE id=? AND payload=? AND ${PENDING_OUTBOX_PREDICATE_SQL}`,
      )
      .get(row.id, row.payload),
  )
}

export function markOutboxRowSynced(database: Database, row: OutboxRow, at: string): boolean {
  return Boolean(
    database
      .query(
        `UPDATE outbox SET synced_at=?, last_error=NULL WHERE id=? AND payload=?
         AND ${PENDING_OUTBOX_PREDICATE_SQL}`,
      )
      .run(at, row.id, row.payload).changes,
  )
}
