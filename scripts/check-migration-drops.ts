// concern: declaration coverage for local SQLite drops
/** Checks that each new drop has one declaration and that each declaration covers a real drop. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Node, parse } from 'sql-parser-cst'
import type { MigrationJournalEntry } from '../orchestrator/src/database/migration-compatibility.ts'
import { MIGRATIONS_FOLDER, migrationJournal } from '../orchestrator/src/database/migrations.ts'
import { splitMigrationSource, stripSqlComments } from '../shared/migration-source.ts'

/** Entries up to this index shipped before drops were declared. */
const LAST_LEGACY_DROP_INDEX = 259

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

/** A select keeps every row of its source only without these; a filtered copy needs a live count. */
const ROW_FILTERS = new Set(['where_clause', 'limit_clause', 'having_clause'])

const filtersRows = (node: Node): boolean =>
  node.type === 'select_stmt' && node.clauses.some((clause) => ROW_FILTERS.has(clause.type))

/** The tables a statement copies whole. A join can still lose rows, which review judges. */
function rowSources(node: unknown, sources: Node[] = [], inFrom = false): Node[] {
  if (Array.isArray(node)) for (const item of node) rowSources(item, sources, inFrom)
  if (!node || typeof node !== 'object' || Array.isArray(node)) return sources
  const { type } = node as Node
  // A column expression looks values up; it does not carry the rows of the table it reads.
  if (type === 'select_clause' || filtersRows(node as Node)) return sources
  if (inFrom && (type === 'identifier' || type === 'member_expr')) sources.push(node as Node)
  else if (type === 'alias') rowSources((node as { expr: unknown }).expr, sources, inFrom)
  else if (type !== 'join_on_specification' && type !== 'join_using_specification')
    for (const value of Object.values(node))
      rowSources(value, sources, type === 'from_clause' || (inFrom && type !== 'select_stmt'))
  return sources
}

type DropFacts = {
  /** Targets this SQL drops that it did not create. */
  dropped: Set<string>
  /** Dropped tables that stand again at the end, under their own name or the name they had, holding their rows. */
  rebuilt: Set<string>
}

/** The tables this SQL created that stand now, each with the older tables its rows came from. */
class StandingTables {
  readonly rowsFrom = new Map<string, Set<string>>()

  /** An unqualified name resolves to the temporary table while one stands. */
  key(node: Node): string {
    const temporary = `${TEMP_SCHEMA}.${name(node)}`
    return node.type !== 'member_expr' && this.rowsFrom.has(temporary) ? temporary : tableKey(node)
  }

  fill(target: string, statement: unknown): void {
    const held = this.rowsFrom.get(target)
    if (!held) return
    for (const source of rowSources(statement).map((node) => this.key(node)))
      for (const origin of this.rowsFrom.get(source) ?? [source]) held.add(origin)
  }

  rename(from: string, to: string): boolean {
    const held = this.rowsFrom.get(from)
    if (held) this.rowsFrom.set(to, held)
    return this.rowsFrom.delete(from)
  }
}

function dropFacts(source: string): DropFacts {
  const standing = new StandingTables()
  const dropped = new Set<string>()
  const formerName = new Map<string, string>()
  const sql = stripSqlComments(source)
  if (!sql.trim()) return { dropped, rebuilt: new Set() }

  const createTable = (statement: Extract<Node, { type: 'create_table_stmt' }>): void => {
    if (statement.ifNotExistsKw) return
    const key = tableKey(statement.name, statement.kind !== undefined)
    standing.rowsFrom.set(key, new Set())
    standing.fill(key, statement)
  }
  const dropTable = (node: Node): void => {
    const key = standing.key(node)
    if (!standing.rowsFrom.delete(key)) dropped.add(key)
  }
  const alterTable = (statement: Extract<Node, { type: 'alter_table_stmt' }>): void => {
    const table = standing.key(statement.table)
    for (const action of statement.actions.items) {
      if (action.type === 'alter_action_drop_column') dropped.add(`${table}.${name(action.column)}`)
      if (action.type !== 'alter_action_rename') continue
      const renamed = name(action.newName)
      const next = table.startsWith(`${TEMP_SCHEMA}.`) ? `${TEMP_SCHEMA}.${renamed}` : renamed
      if (!standing.rename(table, next)) formerName.set(next, formerName.get(table) ?? table)
    }
  }
  const insertRows = (statement: Extract<Node, { type: 'insert_stmt' }>): void => {
    const target = statement.clauses.find((clause) => clause.type === 'insert_clause')?.table
    if (target)
      standing.fill(standing.key(target.type === 'alias' ? target.expr : target), statement)
  }
  for (const statement of parse(sql, { dialect: 'sqlite' }).statements) {
    if (statement.type === 'create_table_stmt') createTable(statement)
    else if (statement.type === 'drop_table_stmt') statement.tables.items.forEach(dropTable)
    else if (statement.type === 'alter_table_stmt') alterTable(statement)
    else if (statement.type === 'insert_stmt') insertRows(statement)
  }
  const holdsItsRows = (table: string): boolean =>
    standing.rowsFrom.get(formerName.get(table) ?? table)?.has(table) ?? false
  return { dropped, rebuilt: new Set([...dropped].filter(holdsItsRows)) }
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
          `${entry.tag} declares ${drop.target} rebuilt but its SQL does not create it again with its rows; declare a live count and remedy`,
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
