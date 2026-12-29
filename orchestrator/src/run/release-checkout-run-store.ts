// concern: local release checkout run lookup

import type { Database } from 'bun:sqlite'
import { RELEASE_TREE_JOB } from './synthetic-lifecycle-job.ts'

export function isReleaseCheckoutRun(database: Database, runId: string): boolean {
  return (
    database.query('SELECT 1 FROM run WHERE record_id=? AND job=?').get(runId, RELEASE_TREE_JOB) !==
    null
  )
}
