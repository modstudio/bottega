// concern: migration drop count queries
/** Reads live counts and enforces the drop decision on the current SQLite schema. */

import type { Database } from 'bun:sqlite'
import { refusal, renderRemedy } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import type { MigrationJournalEntry } from './migration-compatibility.ts'
import { decideMigrationDrop, type MigrationDropResult } from './migration-drop-decision.ts'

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

export function liveRowsRefusal(drops: readonly MigrationDropResult[]): RefusalError {
  return new RefusalError(
    refusal(
      'migration.live-rows',
      `refusing migration drops:\n${drops
        .filter((drop) => drop.state !== 'clear')
        .map(describeMigrationDrop)
        .join('\n')}`,
      {
        kind: 'edit',
        text: drops.some((drop) => drop.state === 'blocked')
          ? `follow the remedies above, then retry. For a known blocked set, ${overrideRemedy(MIGRATION_LIVE_ROWS).text}`
          : 'follow the remedies above for the undecided drops, then retry',
      },
    ),
  )
}

function dropKey(drop: MigrationDropResult): string {
  return JSON.stringify([drop.migration, drop.target])
}

export function dropOverrideSubject(blocked: readonly MigrationDropResult[]): {
  kind: 'migration'
  id: string
} {
  return { kind: 'migration', id: `[${blocked.map(dropKey).join(',')}]` }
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
    const checks = countMigrationDrops(database, [entry])
    if (
      checks.every(
        (drop) =>
          drop.state === 'clear' || (covered.has(dropKey(drop)) && drop.state === 'blocked'),
      )
    )
      return

    const outstanding = [
      ...checks,
      ...countMigrationDrops(database, pending.slice(index + 1)),
    ].filter((drop) => drop.state !== 'blocked' || !covered.has(dropKey(drop)))
    const blocked = outstanding.filter((drop) => drop.state === 'blocked')
    if (
      checks.some((drop) => drop.state === 'undecided') ||
      covered.size > 0 ||
      !blocked.length ||
      !pass?.(database, dropOverrideSubject(blocked))
    )
      throw liveRowsRefusal(outstanding)
    for (const drop of blocked) covered.add(dropKey(drop))
  }
}
