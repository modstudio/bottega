// concern: workflow-floor-adapter
/** Gathers the branch of the implement run dispatched from a cursor. Decides nothing. */

import type { Database } from 'bun:sqlite'

/**
 * Reads `run.branch` of the newest implement run bound to the cursor. The column is null for a
 * run whose executor never minted a branch (a read-only or harness-delegated run), so null means
 * no branch is known.
 */
export function readCursorImplementRunBranch(
  cursorRecordId: string,
  database: Database,
): string | null {
  const row = database
    .query<{ branch: string }, [string]>(
      `SELECT branch FROM run
        WHERE cursor_record_id=? AND job='implement' AND branch IS NOT NULL AND TRIM(branch)<>''
        ORDER BY started_at DESC,number DESC LIMIT 1`,
    )
    .get(cursorRecordId)
  return row?.branch.trim() ?? null
}
