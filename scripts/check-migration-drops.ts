// concern: declaration coverage for local SQLite drops
/** Checks that each new drop has one declaration and that each declaration covers a real drop. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Node, parse } from 'sql-parser-cst'
import {
  LAST_LEGACY_DROP_INDEX,
  type MigrationJournalEntry,
} from '../orchestrator/src/database/migration-compatibility.ts'
import {
  MIGRATIONS_FOLDER,
  migrationJournal,
  stripSqlComments,
} from '../orchestrator/src/database/migrations.ts'
import { splitMigrationSource } from '../shared/migration-source.ts'

function name(node: Node): string {
  if (node.type === 'identifier') return node.name.toLowerCase()
  if (node.type === 'member_expr') return name(node.property)
  throw new Error(`cannot identify SQLite migration target in ${node.type}`)
}

const TEMP_SCHEMA = 'temp'

/** The key of a table: its name, prefixed only when it lives in the temporary schema. */
function tableKey(node: Node, temporary = false): string {
  const schema = node.type === 'member_expr' ? name(node.object) : null
  return temporary || schema === TEMP_SCHEMA ? `${TEMP_SCHEMA}.${name(node)}` : name(node)
}

type DropFacts = {
  /** Targets this SQL drops that it did not create. */
  dropped: Set<string>
  /** Dropped tables that stand again at the end, under their own name or the name they had. */
  rebuilt: Set<string>
}

function dropFacts(source: string): DropFacts {
  const created = new Set<string>()
  const dropped = new Set<string>()
  const formerName = new Map<string, string>()
  const sql = stripSqlComments(source)
  if (!sql.trim()) return { dropped, rebuilt: new Set() }

  const dropTable = (node: Node): void => {
    const temporary = `${TEMP_SCHEMA}.${name(node)}`
    // An unqualified name resolves to the temporary table while one stands.
    const key = node.type !== 'member_expr' && created.has(temporary) ? temporary : tableKey(node)
    if (!created.delete(key)) dropped.add(key)
  }
  const alterTable = (statement: Extract<Node, { type: 'alter_table_stmt' }>): void => {
    const table = tableKey(statement.table)
    for (const action of statement.actions.items) {
      if (action.type === 'alter_action_drop_column') dropped.add(`${table}.${name(action.column)}`)
      if (action.type !== 'alter_action_rename') continue
      const next = name(action.newName)
      if (created.delete(table)) created.add(next)
      else formerName.set(next, formerName.get(table) ?? table)
    }
  }
  for (const statement of parse(sql, { dialect: 'sqlite' }).statements) {
    if (statement.type === 'create_table_stmt' && !statement.ifNotExistsKw)
      created.add(tableKey(statement.name, statement.kind !== undefined))
    else if (statement.type === 'drop_table_stmt') statement.tables.items.forEach(dropTable)
    else if (statement.type === 'alter_table_stmt') alterTable(statement)
  }
  const stands = (table: string): boolean => created.has(formerName.get(table) ?? table)
  return { dropped, rebuilt: new Set([...dropped].filter(stands)) }
}

export function migrationDropDeclarationErrors(
  entry: MigrationJournalEntry,
  source: string,
): string[] {
  if (entry.idx <= LAST_LEGACY_DROP_INDEX) return []
  const { ddl, backfill } = splitMigrationSource(source)
  const { dropped: actual, rebuilt } = dropFacts(ddl)
  const declared = new Set(entry.drops?.map((drop) => drop.target.toLowerCase()))
  return [
    ...[...dropFacts(backfill).dropped].map(
      (target) =>
        `${entry.tag} drops ${target} in a backfill block, which runs again after the live-row check; move the drop out of the block`,
    ),
    ...(entry.drops ?? [])
      .filter((drop) => 'rebuilt' in drop && actual.has(drop.target.toLowerCase()))
      .filter((drop) => !rebuilt.has(drop.target.toLowerCase()))
      .map(
        (drop) =>
          `${entry.tag} declares ${drop.target} rebuilt but its SQL does not create it again; declare a live count and remedy`,
      ),
    ...[...actual]
      .filter((target) => !declared.has(target))
      .map(
        (target) =>
          `${entry.tag} drops ${target} without a declaration; add it to drops in the local migration journal`,
      ),
    ...[...declared]
      .filter((target) => !actual.has(target))
      .map(
        (target) =>
          `${entry.tag} declares a drop of ${target} but its SQL does not drop it; correct the declaration`,
      ),
  ]
}

if (import.meta.main) {
  const errors = migrationJournal()
    .filter((entry) => entry.idx > LAST_LEGACY_DROP_INDEX)
    .flatMap((entry) =>
      migrationDropDeclarationErrors(
        entry,
        readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8'),
      ),
    )
  for (const error of errors) console.error(error)
  if (errors.length) process.exitCode = 1
  else console.log('local migration drop declarations: ok')
}
