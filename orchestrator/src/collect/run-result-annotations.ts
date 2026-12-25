// concern: run result annotations
/** Presents stored worker-check and outside-tree residue annotations beside a run result. */

import type { Database } from 'bun:sqlite'
import { presentWorkerCheckResult } from './worker-check-presentation.ts'

type RecordedResidue = { path: string; reason: string }

function recordedResidue(value: string | null): RecordedResidue[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is RecordedResidue =>
          Boolean(
            item &&
              typeof item === 'object' &&
              typeof (item as RecordedResidue).path === 'string' &&
              typeof (item as RecordedResidue).reason === 'string',
          ),
        )
      : []
  } catch {
    return []
  }
}

function recordedChainResidue(database: Database, rootId: string): RecordedResidue[] {
  const rows = database
    .query(
      `SELECT outside_worktree_writes FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY number`,
    )
    .all(rootId, rootId) as { outside_worktree_writes: string | null }[]
  const residue = rows.flatMap((row) => recordedResidue(row.outside_worktree_writes))
  return residue.filter(
    (item, index) =>
      residue.findIndex((other) => other.path === item.path && other.reason === item.reason) ===
      index,
  )
}

export function presentAnnotatedRunResult(
  database: Database,
  row: {
    record_id: string
    review_provenance: string | null
    provenance_status: string | null
    result_member_record_id: string
    reply_head: string | null
    reply_tree: string | null
  },
  present: (value: string) => void,
  presentOutput: () => void,
): void {
  if (row.review_provenance) {
    try {
      const provenance = JSON.parse(row.review_provenance) as {
        could_not_verify?: string[]
        substitutes?: string[]
      }
      present(`PROVENANCE${row.provenance_status ? ` (${row.provenance_status})` : ''}`)
      present(`  could not verify: ${provenance.could_not_verify?.join('; ') || 'none'}`)
      present(`  substitutes: ${provenance.substitutes?.join('; ') || 'none'}`)
    } catch {
      /* a legacy malformed value remains visible in the raw output */
    }
  }
  presentWorkerCheckResult(database, row, present)
  presentOutput()
  for (const item of recordedChainResidue(database, row.record_id))
    present(`left outside its tree: ${item.path} (${item.reason})`)
}
