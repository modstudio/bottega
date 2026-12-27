// concern: lightweight persisted worker-check omission readers

import type { Database } from 'bun:sqlite'
import { UNCHECKED_EXIT_CODE } from '../../../shared/check-execution.ts'

/** Read every persisted omission for one gate execution in presentation order. */
export function uncheckedChecksForGateExecution(
  executionRecordId: string,
  database: Database,
): readonly { check: string; reason: string }[] {
  return database
    .query<{ check: string; reason: string }, [string, number]>(
      `SELECT check_name AS "check",COALESCE(unchecked_reason,'no reason recorded') AS reason
       FROM check_execution
       WHERE gate_execution_record_id=? AND exit_code=?
       ORDER BY check_name,record_id`,
    )
    .all(executionRecordId, UNCHECKED_EXIT_CODE)
}
