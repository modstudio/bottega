// concern: session run residue measurement
/** Counts one session's recorded run residue by sandbox kind. */

import type { Database } from 'bun:sqlite'

export type SessionRunResidueCount = { sandbox: string; runs: number }

/** Use the run primary-key index to count only the already-resolved session-owned rows. */
export function sessionRunResidueCounts(
  database: Database,
  runIds: readonly string[],
): SessionRunResidueCount[] {
  if (!runIds.length) return []
  return database
    .query(
      `SELECT COALESCE(sandbox,'unrecorded') sandbox,COUNT(*) runs FROM run
       WHERE record_id IN (${runIds.map(() => '?').join(',')})
         AND json_array_length(
           CASE WHEN json_valid(outside_worktree_writes)
                THEN outside_worktree_writes ELSE '[]' END
         )>0
       GROUP BY COALESCE(sandbox,'unrecorded') ORDER BY sandbox`,
    )
    .all(...runIds) as SessionRunResidueCount[]
}

export function formatSessionRunResidueCounts(counts: readonly SessionRunResidueCount[]): string[] {
  return counts.map(
    (residue) => `runs with files left outside their tree: ${residue.sandbox} ${residue.runs}`,
  )
}
