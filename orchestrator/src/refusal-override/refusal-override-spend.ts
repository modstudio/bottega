// concern: refusal-override spend
/** Answers whether an accepted, unspent override exists for a subject and spends it once. Knows the record's spent state; must not know which hook or verb asks. */
import type { Database } from 'bun:sqlite'
import { nowIso, writeTransaction } from '../database/db.ts'
import { enqueueRefusalOverride } from '../record/landing-outbox.ts'

export type RefusalOverrideLookup = { code: string; subjectKind: string; subjectId: string }

const OLDEST_UNSPENT = `SELECT record_id FROM refusal_override
  WHERE code=? AND subject_kind=? AND subject_id=? AND disposition='accepted' AND spent_at IS NULL
  ORDER BY at ASC, record_id ASC LIMIT 1`

/** Reads the oldest accepted, unspent override row for the lookup, or null; any session may use it. */
export function findUnspentRefusalOverride(
  database: Database,
  lookup: RefusalOverrideLookup,
): string | null {
  const row = database
    .query<{ record_id: string }, [string, string, string]>(OLDEST_UNSPENT)
    .get(lookup.code, lookup.subjectKind, lookup.subjectId)
  return row?.record_id ?? null
}

/** Marks the oldest accepted, unspent row spent and queues it for the hosted record in one transaction; returns its id, or null when none exists. */
export function spendRefusalOverride(
  database: Database,
  lookup: RefusalOverrideLookup,
  at: string = nowIso(),
): string | null {
  return writeTransaction(() => {
    const recordId = findUnspentRefusalOverride(database, lookup)
    if (recordId === null) return null
    const changed = database
      .query('UPDATE refusal_override SET spent_at=? WHERE record_id=? AND spent_at IS NULL')
      .run(at, recordId).changes
    if (changed === 0) return null
    enqueueRefusalOverride(database, recordId, at)
    return recordId
  }, database)
}
