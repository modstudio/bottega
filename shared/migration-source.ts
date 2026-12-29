import { refusal, renderRefusal } from './refusal.ts'

const BACKFILL_UNCLOSED = 'migration backfill blocks must be closed by -- /BACKFILL'

export type MigrationSourceParts = {
  ddl: string
  backfill: string
  backfillBlocks: { sql: string; offset: number }[]
}

/** DDL for hashing and one-time apply; backfill blocks are excluded so they can evolve. */
export function splitMigrationSource(source: string): MigrationSourceParts {
  const opens = source.match(/^[ \t]*--[ \t]*BACKFILL[ \t]*$/gm) ?? []
  const closes = source.match(/^[ \t]*--[ \t]*\/BACKFILL[ \t]*$/gm) ?? []
  if (opens.length !== closes.length) {
    throw new Error(
      renderRefusal(
        refusal(
          'migration.backfill-block-unclosed',
          'refusing to load a migration whose backfill block is not closed',
          {
            kind: 'edit',
            text: `close every backfill block in the migration: ${BACKFILL_UNCLOSED}`,
          },
        ),
      ),
    )
  }
  const backfillBlocks: MigrationSourceParts['backfillBlocks'] = []
  const ddl = source.replace(
    /^[ \t]*--[ \t]*BACKFILL[ \t]*\r?\n([\s\S]*?)^[ \t]*--[ \t]*\/BACKFILL[ \t]*\r?\n?/gm,
    (match, body: string, offset: number) => {
      backfillBlocks.push({ sql: body, offset: offset + match.indexOf(body) })
      return ''
    },
  )
  return { ddl, backfill: backfillBlocks.map(({ sql }) => sql).join('\n'), backfillBlocks }
}

/**
 * Strip SQL comments outside string literals. A regex strip corrupts a quoted
 * '--' or '/*', and the stripped text is what reaches exec, so the walk has to
 * know where strings are. Single-quoted literals with '' escapes are the only
 * string form these journals use.
 */
export function stripSqlComments(source: string): string {
  let result = ''
  let inString = false
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (inString) {
      result += char
      if (char === "'") {
        if (source[i + 1] === "'") result += source[++i]!
        else inString = false
      }
      continue
    }
    if (char === "'") {
      inString = true
      result += char
      continue
    }
    if (char === '-' && source[i + 1] === '-') {
      const end = source.indexOf('\n', i)
      if (end === -1) break
      i = end - 1
      continue
    }
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }
    result += char
  }
  return result
}
