// concern: monitor history persistence
/** Owns monitor invocation and condition writes for monitor passes and external observations. */

import { newRecordId } from '../../../shared/record-id.ts'
import { nowIso, writableDb, writeTransaction } from '../database/db.ts'

type MonitorHistoryDatabase = ReturnType<typeof writableDb>

export type AppendedMonitorCondition = {
  kind: string
  subject: string
  since: string | null
  ageMs: number | null
  detail: string
  action: string
  issueKey?: string | null
  severity?: string | null
  ownerSession?: string | null
  deliveredAt?: string | null
}

export function beginMonitorInvocation(
  trigger: 'invoked' | 'backstop',
  startedAt: string,
  database: MonitorHistoryDatabase = writableDb(),
): { database: MonitorHistoryDatabase; invocationRecordId: string; invocationNumber: number } {
  const recordId = newRecordId()
  database
    .query('INSERT INTO monitor_invocation (record_id,started_at,trigger) VALUES (?,?,?)')
    .run(recordId, startedAt, trigger)
  const row = database
    .query<{ record_id: string; number: number }, [string]>(
      'SELECT record_id,number FROM monitor_invocation WHERE record_id=?',
    )
    .get(recordId)
  if (!row) throw new Error('monitor invocation was not inserted')
  return { database, invocationRecordId: row.record_id, invocationNumber: row.number }
}

export function setMonitorInvocationHostLoad(
  database: MonitorHistoryDatabase,
  invocationRecordId: string,
  hostLoad: string,
): void {
  database
    .query('UPDATE monitor_invocation SET host_load=? WHERE record_id=?')
    .run(hostLoad, invocationRecordId)
}

export function finishMonitorInvocation(
  database: MonitorHistoryDatabase,
  invocationRecordId: string,
  findings: number,
  errors: number,
  finishedAt = nowIso(),
): string {
  database
    .query('UPDATE monitor_invocation SET finished_at=?, findings=?, errors=? WHERE record_id=?')
    .run(finishedAt, findings, errors, invocationRecordId)
  return finishedAt
}

export function appendMonitorConditions(
  database: MonitorHistoryDatabase,
  invocationRecordId: string,
  conditions: readonly AppendedMonitorCondition[],
): void {
  const insert = database.query(
    `INSERT INTO monitor_condition
     (record_id,invocation_record_id,kind,subject,condition_since,age_ms,detail,action,issue_key,severity,
      owner_session_id,delivered_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  for (const condition of conditions)
    insert.run(
      newRecordId(),
      invocationRecordId,
      condition.kind,
      condition.subject,
      condition.since,
      condition.ageMs,
      condition.detail,
      condition.action,
      condition.issueKey ?? null,
      condition.severity ?? null,
      condition.ownerSession ?? null,
      condition.deliveredAt ?? null,
    )
}

/** Append an externally observed monitor invocation and all of its conditions atomically. */
export function appendMonitorInvocation(
  input: {
    trigger?: 'invoked' | 'backstop'
    startedAt?: string
    conditions: readonly AppendedMonitorCondition[]
    errors?: number
  },
  dependencies: { database: () => MonitorHistoryDatabase; now: () => string } = {
    database: writableDb,
    now: nowIso,
  },
): void {
  const database = dependencies.database()
  const startedAt = input.startedAt ?? dependencies.now()
  writeTransaction(() => {
    const invocation = beginMonitorInvocation(input.trigger ?? 'invoked', startedAt, database)
    appendMonitorConditions(database, invocation.invocationRecordId, input.conditions)
    finishMonitorInvocation(
      database,
      invocation.invocationRecordId,
      input.conditions.length,
      input.errors ?? 0,
      startedAt,
    )
  }, database)
}
