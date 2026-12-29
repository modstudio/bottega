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

function name(node: Node): string {
  if (node.type === 'identifier') return node.name.toLowerCase()
  if (node.type === 'member_expr') return name(node.property)
  throw new Error(`cannot identify SQLite migration target in ${node.type}`)
}

function collectAlterDrops(
  statement: Extract<Node, { type: 'alter_table_stmt' }>,
  created: Set<string>,
  dropped: Set<string>,
): void {
  const table = name(statement.table)
  for (const action of statement.actions.items) {
    if (action.type === 'alter_action_drop_column') dropped.add(`${table}.${name(action.column)}`)
    if (action.type === 'alter_action_rename' && created.delete(table)) {
      created.add(name(action.newName))
    }
  }
}

function droppedTargets(source: string): Set<string> {
  const created = new Set<string>()
  const dropped = new Set<string>()
  const sql = stripSqlComments(source)
  if (!sql.trim()) return dropped
  for (const statement of parse(sql, { dialect: 'sqlite' }).statements) {
    if (statement.type === 'create_table_stmt' && !statement.ifNotExistsKw) {
      created.add(name(statement.name))
    } else if (statement.type === 'drop_table_stmt') {
      for (const table of statement.tables.items.map(name)) {
        if (!created.delete(table)) dropped.add(table)
      }
    } else if (statement.type === 'alter_table_stmt') {
      collectAlterDrops(statement, created, dropped)
    }
  }
  return dropped
}

export function migrationDropDeclarationErrors(
  entry: MigrationJournalEntry,
  source: string,
): string[] {
  if (entry.idx <= LAST_LEGACY_DROP_INDEX) return []
  const actual = droppedTargets(source)
  const declared = new Set(entry.drops?.map((drop) => drop.target.toLowerCase()))
  return [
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
