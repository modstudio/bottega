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
  const stored = database
    .query('SELECT outside_worktree_writes FROM run WHERE record_id=?')
    .get(row.record_id) as { outside_worktree_writes: string | null }
  for (const item of recordedResidue(stored.outside_worktree_writes))
    present(`left outside its tree: ${item.path} (${item.reason})`)
}
