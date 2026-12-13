// concern: lineage history adapter
/** Records actionable lineage outcomes in the existing monitor history tables. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { nowIso, writableDb, writeTransaction } from '../database/db.ts'
import type { LineageCheck } from './lineage-service.ts'

export type LineageHistoryDependencies = {
  database: typeof writableDb
  warn(message: string): void
}

const lineageHistoryDependencies: LineageHistoryDependencies = {
  database: writableDb,
  warn: console.warn,
}

export function recordLineageDecision(
  input: {
    evidence: string
    target: string
    kind: string
    result: LineageCheck
  },
  dependencies: LineageHistoryDependencies = lineageHistoryDependencies,
): void {
  if (input.result.answer === 'covered') return
  try {
    const database = dependencies.database()
    const invocation = newRecordId()
    const startedAt = nowIso()
    writeTransaction(() => {
      database
        .query(
          `INSERT INTO monitor_invocation
           (record_id,started_at,finished_at,trigger,findings,errors)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(invocation, startedAt, startedAt, 'invoked', 1, 0)
      database
        .query(
          `INSERT INTO monitor_condition
           (record_id,invocation_record_id,kind,subject,condition_since,age_ms,detail,action)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          newRecordId(),
          invocation,
          `lineage-${input.result.answer}`,
          `${input.kind}:${input.evidence}->${input.target}`,
          startedAt,
          input.result.elapsedMs,
          `${input.result.relation}: ${input.result.reason}`,
          input.result.answer === 'cannot-tell'
            ? input.result.establishingCommand
            : `run ${PLATFORM_SLUG} lineage check to inspect the evidence and target`,
        )
    }, database)
  } catch (cause) {
    dependencies.warn(
      `could not record lineage ${input.result.answer} decision: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}
