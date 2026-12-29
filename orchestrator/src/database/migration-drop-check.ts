// concern: migration drop count queries
/** Reads live counts and enforces the drop decision on the current SQLite schema. */

import type { Database } from 'bun:sqlite'
import { refusal, renderRemedy } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import type { MigrationJournalEntry } from './migration-compatibility.ts'
import {
  decideMigrationDrop,
  decideOutstandingDrops,
  entryDropsMayApply,
  type MigrationDropResult,
  migrationDropKey,
} from './migration-drop-decision.ts'

export const MIGRATION_LIVE_ROWS = 'migration.live-rows'

// Ignore comments and quoted tokens when checking for statement separators.
const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[a-z_][a-z_0-9]*|\S/gi

function countLiveRows(database: Database, sql: string): number | null {
  // Only prepare a single SELECT. Query-only also protects the migration's write handle.
  const tokens = sql.match(sqlToken)?.filter((token) => !/^(?:--|\/\*)/.test(token)) ?? []
  if (!/^(?:select|with)$/i.test(tokens[0] ?? '') || tokens.slice(0, -1).includes(';')) return null
  const queryOnly = database.query('PRAGMA query_only').values()[0]?.[0]
  try {
    database.exec('PRAGMA query_only = ON')
    const rows = database.query(sql).values()
    const count = rows[0]?.[0]
    return rows.length === 1 &&
      rows[0]?.length === 1 &&
      typeof count === 'number' &&
      Number.isSafeInteger(count) &&
      count >= 0
      ? count
      : null
  } catch {
    return null
  } finally {
    if (!queryOnly) database.exec('PRAGMA query_only = OFF')
  }
}

export function countMigrationDrops(
  database: Database,
  entries: readonly MigrationJournalEntry[],
): MigrationDropResult[] {
  return entries.flatMap((entry) =>
    (entry.drops ?? []).map((drop) =>
      decideMigrationDrop(
        entry.tag,
        drop,
        'live' in drop ? countLiveRows(database, drop.live) : null,
      ),
    ),
  )
}

export function describeMigrationDrop(drop: MigrationDropResult): string {
  const count = drop.count === null ? 'undecided' : `${drop.count} live rows`
  const remedy = drop.remedy ? ` (cleared by ${renderRemedy(drop.remedy)})` : ''
  return `${drop.migration} ${drop.target}: ${count}${remedy}`
}

/** `passable` says whether an override could clear this refusal; the text offers one only then. */
export function liveRowsRefusal(
  drops: readonly MigrationDropResult[],
  passable: boolean,
): RefusalError {
  return new RefusalError(
    refusal(
      'migration.live-rows',
      `refusing migration drops:\n${drops
        .filter((drop) => drop.state !== 'clear')
        .map(describeMigrationDrop)
        .join('\n')}`,
      {
        kind: 'edit',
        text: passable
          ? `follow the remedies above, then retry. For a known blocked set, ${overrideRemedy(MIGRATION_LIVE_ROWS).text}`
          : 'follow the remedies above, then retry; no override covers this set',
      },
    ),
  )
}

export function dropOverrideSubject(blocked: readonly MigrationDropResult[]): {
  kind: 'migration'
  id: string
} {
  return { kind: 'migration', id: `[${blocked.map(migrationDropKey).join(',')}]` }
}

export type PassDropRefusal = (
  database: Database,
  subject: ReturnType<typeof dropOverrideSubject>,
) => boolean

/** Track the exact drops passed within this transaction. A later uncovered drop still refuses. */
export function migrationDropTransactionCheck(
  database: Database,
  pending: readonly MigrationJournalEntry[],
  pass?: PassDropRefusal,
): (entry: MigrationJournalEntry, index: number) => void {
  const covered = new Set<string>()
  return (entry, index) => {
    if (!entry.drops?.length) return
    const own = countMigrationDrops(database, [entry])
    if (entryDropsMayApply(own, covered)) return
    const later = countMigrationDrops(database, pending.slice(index + 1))
    const { outstanding, passable } = decideOutstandingDrops(own, later, covered)
    if (!passable || !pass?.(database, dropOverrideSubject(passable)))
      throw liveRowsRefusal(outstanding, passable !== null)
    for (const drop of passable) covered.add(migrationDropKey(drop))
  }
}
