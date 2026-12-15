import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** Refuse a UUID-key rebuild that would drop or merge an invalid identity. */
function agentPortBaselineIdentityConflicts(database: Database): string[] {
  const conflicts: string[] = []
  const nullNameRecordIds = database
    .query<{ record_id: string }, []>(
      'SELECT record_id FROM agent WHERE name IS NULL ORDER BY record_id',
    )
    .all()
    .map((row) => row.record_id)
  if (nullNameRecordIds.length) {
    conflicts.push(
      `agent.name NULL=${nullNameRecordIds.length} record_ids=${nullNameRecordIds.join(',')}`,
    )
  }
  const rows = database
    .query(
      `SELECT 'agent' table_name, SUM(record_id IS NULL) nulls,
              COUNT(record_id) - COUNT(DISTINCT record_id) duplicates FROM agent
       UNION ALL
       SELECT 'port_baseline' table_name, SUM(record_id IS NULL) nulls,
              COUNT(record_id) - COUNT(DISTINCT record_id) duplicates FROM port_baseline`,
    )
    .all() as { table_name: string; nulls: number | null; duplicates: number }[]
  for (const row of rows) {
    if (row.nulls) conflicts.push(`${row.table_name}.record_id NULL=${row.nulls}`)
    if (row.duplicates) conflicts.push(`${row.table_name}.record_id duplicate=${row.duplicates}`)
  }
  return conflicts
}

/** Run the identity preflight and name the repair before any rebuild starts. */
export function assertAgentPortBaselineIdentities(database: Database): void {
  const conflicts = agentPortBaselineIdentityConflicts(database)
  if (!conflicts.length) return
  throw new RefusalError(
    refusal(
      'database.agent-port-baseline-identities-invalid',
      `refusing agent/port baseline UUID-key migration: rows have invalid identities (${conflicts.join(', ')})`,
      {
        kind: 'edit',
        text: `repair the named identities, then run \`${PLATFORM_SLUG} machine migrate\``,
      },
    ),
  )
}
