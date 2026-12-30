// concern: board claim cursor binding
/** Supplies the open-cursor fact used by board claim liveness adapters. */

import type { Database } from 'bun:sqlite'

import { localOpenFlowExists } from '../workflow/current-flow.ts'

export type CursorBindableClaim = {
  project: string
  subject_kind: string
  subject_value: string
  holder_session: string | null
}

export function claimBoundToOpenCursor(row: CursorBindableClaim, database: Database): boolean {
  if (row.subject_kind !== 'task' || !row.holder_session) return false
  return localOpenFlowExists(database, row.project, row.subject_value, row.holder_session)
}
